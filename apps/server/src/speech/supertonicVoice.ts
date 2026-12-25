// oxlint-disable effecttsgo/node-builtin-import -- The speech worker speaks outside the Effect runtime.
import type * as NodeFS from "node:fs";
import type * as NodePath from "node:path";
import type * as NodeWorkerThreads from "node:worker_threads";
import type { AudioCppAudio, AudioCppModel, AudioCppSynthesisRequest } from "@t3tools/audio-cpp";
import { readAudioGguf } from "./audioGguf.ts";
import { supertonicGraphs } from "./supertonicGraphs.ts";

type OnnxRuntime = Pick<typeof import("onnxruntime-node"), "InferenceSession" | "Tensor">;
type SupertonicOptions = { readonly threads: number; readonly languages: readonly string[] };
/** One that gives up a line soon after its stream is closed. */
type StoppableModel = AudioCppModel & { readonly stopsMidLine: true };

/**
 * Supertonic 3 on ONNX Runtime, from the GGUF packed for audio.cpp. Speech is the same as with
 * audio.cpp, made several times as fast on a CPU, with fewer threads. Self-contained, for the
 * thread it runs on to inline.
 */
export async function loadSupertonic(
  parts: {
    readonly ort: OnnxRuntime;
    readonly fs: typeof NodeFS;
    readonly path: typeof NodePath;
    readonly readAudioGguf: typeof readAudioGguf;
    readonly supertonicGraphs: typeof supertonicGraphs;
  },
  modelPath: string,
  options: SupertonicOptions,
): Promise<StoppableModel> {
  const { ort, fs, path } = parts;
  const { weights, files } = parts.readAudioGguf(fs, modelPath);
  const file = (name: string) => {
    const bytes = files.get(name);
    if (!bytes) throw new Error(`The speech model has no ${name}.`);
    return bytes;
  };
  const json = (name: string) => JSON.parse(file(name).toString("utf8"));
  const { ae, ttl } = json("onnx/tts.json") as {
    ae: { sample_rate: number; base_chunk_size: number };
    ttl: { latent_dim: number; chunk_compress_factor: number };
  };
  const characters = json("onnx/unicode_indexer.json") as readonly number[];
  const graphs = parts.supertonicGraphs(weights, path.basename(modelPath));

  const load = (graph: Uint8Array, threads = options.threads) =>
    ort.InferenceSession.create(graph, {
      executionProviders: ["cpu"],
      intraOpNumThreads: threads,
      interOpNumThreads: 1,
      extra: {
        session: {
          model_external_initializers_file_folder_path: path.dirname(modelPath),
          // Between runs, threads waiting for more work would only slow down the next session's.
          force_spinning_stop: "1",
        },
      },
    });
  const [timing, reading, denoising, sounding] = await Promise.all([
    load(file("onnx/duration_predictor.onnx"), 1),
    load(file("onnx/text_encoder.onnx")),
    load(graphs.denoiser),
    load(graphs.vocoder),
  ]);
  // Forty megabytes the sessions have copies of by now.
  for (const name of files.keys()) if (name.endsWith(".onnx")) files.delete(name);

  const tensor = (values: Float32Array, ...dims: number[]) =>
    new ort.Tensor("float32", values, dims);
  const voices = new Map<
    string,
    { rhythm: InstanceType<typeof ort.Tensor>; style: InstanceType<typeof ort.Tensor> }
  >();
  const voiceOf = (id: string) => {
    const known = voices.get(id);
    if (known) return known;
    const { style_dp, style_ttl } = json(`voice_styles/${id}.json`) as Record<
      "style_dp" | "style_ttl",
      { data: number[][][]; dims: number[] }
    >;
    const style = ({ data, dims }: typeof style_dp) =>
      tensor(Float32Array.from(data.flat(2)), ...dims);
    const voice = { rhythm: style(style_dp), style: style(style_ttl) };
    voices.set(id, voice);
    return voice;
  };

  // The noise audio.cpp starts from: normal numbers as numpy.random.RandomState(1234) draws them.
  const noise = (length: number) => {
    const state = new Uint32Array(624);
    state[0] = 1234;
    for (let index = 1; index < 624; index++) {
      const last = state[index - 1]!;
      state[index] = Math.imul(1_812_433_253, last ^ (last >>> 30)) + index;
    }
    let at = 624;
    const uint32 = () => {
      if (at === 624) {
        for (let index = 0; index < 624; index++) {
          const mixed = (state[index]! & 0x80000000) | (state[(index + 1) % 624]! & 0x7fffffff);
          const twist = mixed & 1 ? 0x9908b0df : 0;
          state[index] = state[(index + 397) % 624]! ^ (mixed >>> 1) ^ twist;
        }
        at = 0;
      }
      let value = state[at++]!;
      value ^= value >>> 11;
      value ^= (value << 7) & 0x9d2c5680;
      value ^= (value << 15) & 0xefc60000;
      return (value ^ (value >>> 18)) >>> 0;
    };
    const uniform = () => ((uint32() >>> 5) * 2 ** 26 + (uint32() >>> 6)) / 2 ** 52 - 1;
    const values = new Float32Array(length + 1);
    for (let index = 0; index < length; index += 2) {
      let x = 0;
      let y = 0;
      let radius = 0;
      while (radius >= 1 || radius === 0) {
        x = uniform();
        y = uniform();
        radius = x * x + y * y;
      }
      const scale = Math.sqrt((-2 * Math.log(radius)) / radius);
      values[index] = y * scale;
      values[index + 1] = x * scale;
    }
    return values.subarray(0, length);
  };

  const speak = async (request: AudioCppSynthesisRequest, stopped: () => boolean) => {
    const {
      language = "na",
      options: { voice_id = "F1", num_inference_steps = "8", speed = "1.05" } = {},
    } = request;
    // As its reference does: one space, one mark where several quotes meet, something to end on.
    const line = request.text
      .normalize("NFKD")
      .replace(/(["'])\1+/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    const ended = /[.!?;:,'")\]}…。」』】〉》›»]$/.test(line) ? line : `${line}.`;
    const ids = Array.from(`<${language}>${ended}</${language}>`, (character) => {
      const code = character.codePointAt(0)!;
      const id = characters[code] ?? -1;
      if (id < 0) throw new Error(`Supertonic has no entry for codepoint ${code}.`);
      return BigInt(id);
    });
    const { rhythm, style } = voiceOf(voice_id);
    const text_ids = new ort.Tensor("int64", BigInt64Array.from(ids), [1, ids.length]);
    const text_mask = tensor(new Float32Array(ids.length).fill(1), 1, 1, ids.length);
    const { duration } = await timing.run({ text_ids, style_dp: rhythm, text_mask });
    const { text_emb: text } = await reading.run({ text_ids, style_ttl: style, text_mask });

    const length = Math.trunc((Number(duration!.data[0]) / Number(speed)) * ae.sample_rate);
    const frames = Math.max(
      1,
      Math.ceil(length / (ae.base_chunk_size * ttl.chunk_compress_factor)),
    );
    const channels = ttl.latent_dim * ttl.chunk_compress_factor;
    let speech = tensor(noise(channels * frames), 1, channels, frames) as InstanceType<
      typeof ort.Tensor
    >;
    const steps = Number(num_inference_steps);
    for (let step = 0; step < steps; step++) {
      if (stopped()) return undefined;
      const feeds = { noise: speech, text: text!, style };
      const at = {
        step: tensor(Float32Array.of(step), 1),
        steps: tensor(Float32Array.of(steps), 1),
      };
      speech = (await denoising.run({ ...feeds, ...at })).speech!;
    }
    if (stopped()) return undefined;
    const { sound } = await sounding.run({ speech });
    const samples = (sound!.data as Float32Array).slice(0, length);
    return { samples, sampleRate: ae.sample_rate, channels: 1 };
  };

  return {
    family: "supertonic",
    backend: "cpu",
    languages: options.languages,
    stopsMidLine: true,
    stream: (request) => {
      let started = false;
      let closed = false;
      return {
        next: async () => {
          if (started || closed) return undefined;
          started = true;
          return speak(request, () => closed);
        },
        close: () => {
          closed = true;
        },
      };
    },
    dispose: () => {
      for (const session of [timing, reading, denoising, sounding]) void session.release();
    },
  };
}

/** What the thread of `supertonicOnThread` runs. Inline, as packaged builds have no file for it. */
export const supertonicThread = `(async () => {
  const { parentPort, workerData } = await import("node:worker_threads");
  const { createRequire } = await import("node:module");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const readAudioGguf = ${readAudioGguf.toString()};
  const supertonicGraphs = ${supertonicGraphs.toString()};
  const loadSupertonic = ${loadSupertonic.toString()};
  const ort = createRequire(workerData.baseUrl)("onnxruntime-node");
  ort.env.logLevel = "error";
  const parts = { ort, fs, path, readAudioGguf, supertonicGraphs };
  const model = await loadSupertonic(parts, workerData.modelPath, workerData.options);
  let stream;
  parentPort.on("message", async (request) => {
    // Until a line is answered, all that comes is word to stop making it.
    stream?.close();
    if (!request) return;
    stream = model.stream(request);
    try {
      const audio = await stream.next();
      parentPort.postMessage({ audio }, audio && [audio.samples.buffer]);
    } catch (error) {
      parentPort.postMessage({ error });
    }
  });
  parentPort.postMessage({ languages: model.languages });
})();`;

/**
 * `loadSupertonic` on a thread of its own, since its engine blocks the one it runs on. `gone` is
 * called when that thread ends, and the model with it. Self-contained, for the speech worker to
 * inline.
 */
export async function supertonicOnThread(
  threads: typeof NodeWorkerThreads,
  source: string,
  workerData: {
    readonly baseUrl: string;
    readonly modelPath: string;
    readonly options: SupertonicOptions;
  },
  gone: () => void,
): Promise<StoppableModel> {
  type Reply = {
    readonly error?: Error;
    readonly languages?: readonly string[];
    readonly audio?: AudioCppAudio;
  };
  const thread = new threads.Worker(source, { eval: true, workerData });
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a thread has no origin.
  const tell = (message: AudioCppSynthesisRequest | null) => thread.postMessage(message);
  let answer = Promise.withResolvers<Reply>();
  thread.on("message", (reply: Reply) => {
    if (reply.error) answer.reject(reply.error);
    else answer.resolve(reply);
  });
  thread.on("error", (error) => answer.reject(error));
  const { languages = [] } = await answer.promise;
  thread.on("exit", gone);
  return {
    family: "supertonic",
    backend: "cpu",
    languages,
    stopsMidLine: true,
    stream: (request) => {
      let state: "new" | "speaking" | "ended" = "new";
      return {
        next: async () => {
          if (state !== "new") return undefined;
          state = "speaking";
          answer = Promise.withResolvers();
          tell(request);
          const { audio } = await answer.promise.finally(() => {
            state = "ended";
          });
          return audio;
        },
        close: () => {
          if (state === "speaking") tell(null);
          state = "ended";
        },
      };
    },
    dispose: () => void thread.terminate(),
  };
}
