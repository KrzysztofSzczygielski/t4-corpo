// oxlint-disable effecttsgo/node-builtin-import -- native inference and IPC cleanup need killable Promise boundaries outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeSea from "node:sea";
import {
  bindAudioCpp,
  type AudioCppAlignedWord,
  type AudioCppAudio,
  type AudioCppSynthesisRequest,
} from "@t3tools/audio-cpp";
import { supertonicOnThread, supertonicThread } from "./supertonicVoice.ts";
import {
  ENCODE_SLICE_SAMPLES,
  FIRST_SLICE_SAMPLES,
  mp3Kbps,
  pcm16Mono,
  peakLimiter,
  splitAtPunctuation,
  trimSilence,
  wavAudio,
} from "./synthesisAudio.ts";

/** Seconds of finished lines kept for reading them again, or for the first time once prepared. */
const KEPT_LINE_SECONDS = 180;

// Inlined like the dictation worker, so packaged builds need no separate worker artifact.
const entry = `
  const { createRequire, findPackageJSON } = await import("node:module");
  const { readFileSync } = await import("node:fs");
  const { dirname, join } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const bindAudioCpp = ${bindAudioCpp.toString()};
  const supertonicOnThread = ${supertonicOnThread.toString()};
  const pcm16Mono = ${pcm16Mono.toString()};
  const peakLimiter = ${peakLimiter.toString()};
  const mp3Kbps = ${mp3Kbps.toString()};
  const splitAtPunctuation = ${splitAtPunctuation.toString()};
  const trimSilence = ${trimSilence.toString()};
  const wavAudio = ${wavAudio.toString()};
  const clips = new Map();
  // Lines spoken in one piece, by all that shapes their sound; the oldest goes first.
  const kept = new Map();
  const keep = (key, audio) => {
    kept.delete(key);
    kept.set(key, audio);
    const seconds = (entry) => entry.samples.length / entry.channels / entry.sampleRate;
    let total = 0;
    for (const entry of kept.values()) total += seconds(entry);
    for (const [oldest, entry] of kept) {
      if (total <= ${KEPT_LINE_SECONDS} || oldest === key) break;
      kept.delete(oldest);
      total -= seconds(entry);
    }
  };
  const packageJson = (name) => {
    const path = findPackageJSON(name, baseUrl);
    if (!path) throw new Error("The " + name + " package is unavailable.");
    return path;
  };
  let model;
  let aligner;
  let lame;
  const loadKoffi = () => {
    const koffiPath = packageJson("koffi");
    return createRequire(koffiPath)(dirname(koffiPath));
  };
  // Stops the request being answered.
  let cancel = () => {};
  const reply = (message) => process.send({ type: "t3-synthesis-reply", ...message });
  // lamejs returns Int8Array, which the parent would not recognize as audio bytes.
  const chunk = (bytes) => {
    if (bytes.length)
      process.send({
        type: "t3-synthesis-chunk",
        bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length),
      });
  };
  // The engine does one thing at a time, off this thread, in the order it was asked.
  let engine = Promise.resolve();
  const whenFree = (work) => {
    const done = engine.then(work);
    engine = done.catch(() => {});
    return done;
  };
  const making = new Map();
  const keyOf = ({ text, voiceClip, options, language }) =>
    JSON.stringify([text, voiceClip, options, language]);
  // A line made in one piece, freed of the silence around it, and kept.
  const wholeLine = (request) => {
    const key = keyOf(request);
    const ready = kept.get(key);
    if (ready) {
      keep(key, ready);
      return Promise.resolve(ready);
    }
    const started = making.get(key);
    if (started) return started.line;
    let stream;
    let dropped = false;
    const drop = () => {
      dropped = true;
      making.delete(key);
      if (model.stopsMidLine) stream?.close();
    };
    const line = whenFree(async () => {
      if (dropped) return undefined;
      // One dropped too late to be stopped may have been asked for again.
      const made = kept.get(key);
      if (made) return made;
      stream = model.stream(request);
      const parts = [];
      try {
        for (let part = await stream.next(); part; part = await stream.next()) parts.push(part);
      } finally {
        stream.close();
      }
      if (!parts.length) return undefined;
      const samples = new Float32Array(parts.reduce((size, part) => size + part.samples.length, 0));
      let at = 0;
      for (const part of parts) {
        samples.set(part.samples, at);
        at += part.samples.length;
      }
      const { sampleRate, channels } = parts[0];
      const audio = { samples: trimSilence(samples, sampleRate, channels), sampleRate, channels };
      keep(key, audio);
      return audio;
    });
    const entry = { line, drop };
    making.set(key, entry);
    const done = () => {
      if (making.get(key) === entry) making.delete(key);
    };
    // It may fail with nobody waiting for it any more.
    line.then(done, done);
    return line;
  };
  process.on("message", async (message) => {
    if (message.kind === "cancel") {
      cancel();
      return;
    }
    try {
      if (message.kind === "loadAligner") {
        aligner = bindAudioCpp(loadKoffi(), message.libraryPath).loadAligner(message.modelPath, {
          backend: message.backend, threads: message.threads,
        });
        reply({ ok: true, backend: aligner.backend });
      } else if (message.kind === "align") {
        reply({ ok: true, words: aligner.align(message.request) });
      } else if (message.kind === "load") {
        const lamePath = packageJson("@breezystack/lamejs");
        const lameEntry = join(dirname(lamePath), JSON.parse(readFileSync(lamePath, "utf8")).module);
        lame = await import(pathToFileURL(lameEntry).href);
        const { modelPath, supertonic } = message;
        if (supertonic) {
          try {
            const threads = await import("node:worker_threads");
            const data = { baseUrl, modelPath, options: supertonic };
            // Without its voice this process is of no use; the next request starts another.
            const gone = () => process.exit(1);
            model = await supertonicOnThread(threads, ${JSON.stringify(supertonicThread)}, data, gone);
          } catch (error) {
            console.error("Speaking with audio.cpp instead of ONNX Runtime.", error);
          }
        }
        model ??= bindAudioCpp(loadKoffi(), message.libraryPath).loadSpeechModel(modelPath, {
          backend: message.backend, threads: message.threads,
        });
        reply({ ok: true, backend: model.backend, languages: model.languages });
        // Compiles the encoder now, which its first use would otherwise do before any sound.
        const tone = Float32Array.from({ length: 44100 }, (_, at) => 0.4 * Math.sin((at * at) / 6e5));
        const encoder = new lame.Mp3Encoder(1, 44100, mp3Kbps(44100));
        encoder.encodeBuffer(pcm16Mono(peakLimiter(44100, 1).limit(tone), 1));
      } else if (message.kind === "synthesize" || message.kind === "prepare") {
        const heard = message.kind === "synthesize";
        let cancelled = false;
        const stopped = new Promise((resolve) => {
          cancel = () => {
            cancelled = true;
            resolve();
          };
        });
        // One encoder across every part keeps the MP3 a single seamless stream.
        let encoder;
        let limiter;
        let format;
        // The line each part of the audio speaks, so its words can be aligned to that text.
        let span;
        // Speech is encoded slice by slice, the first one short since someone waits to hear it.
        let slice = ${FIRST_SLICE_SAMPLES};
        const emit = async (samples) => {
          const pcm = pcm16Mono(samples, format.channels);
          for (let start = 0; start < pcm.length && !cancelled; ) {
            chunk(encoder.encodeBuffer(pcm.subarray(start, start + slice)));
            // Timing its words takes the server a while, so it gets something to play before that.
            if (start === 0)
              process.send({ type: "t3-synthesis-pcm", pcm, rate: format.sampleRate, span });
            start += slice;
            slice = ${ENCODE_SLICE_SAMPLES};
            // Lets IPC deliver the slice, and a cancel arrive, before the next one.
            await new Promise((resolve) => setImmediate(resolve));
          }
        };
        const { voiceClip, lines, ...options } = message.request;
        if (voiceClip && !clips.has(voiceClip)) clips.set(voiceClip, wavAudio(readFileSync(voiceClip)));
        const voiceAudio = voiceClip && clips.get(voiceClip);
        const requestOf = (text) => ({ ...options, text, ...(voiceAudio && { voiceClip, voiceAudio }) });
        const play = async (audio) => {
          encoder ??= new lame.Mp3Encoder(1, audio.sampleRate, mp3Kbps(audio.sampleRate));
          format ??= { sampleRate: audio.sampleRate, channels: audio.channels };
          limiter ??= peakLimiter(audio.sampleRate, audio.channels);
          await emit(limiter.limit(audio.samples));
        };
        const pending = lines.map(({ text, start, end, pause }) => ({ text, pause, span: { start, end } }));
        // Lines still being made for something else give way, except the one this needs first.
        const needed = lines.map(({ text }) => keyOf(requestOf(text))).find((key) => !kept.has(key));
        for (const [key, { drop }] of making) if (key !== needed) drop();
        while (pending.length && !cancelled) {
          const { text, pause, span: line } = pending.shift();
          span = line;
          let spoke = false;
          try {
            if (pause === undefined) {
              await whenFree(async () => {
                const stream = model.stream(requestOf(text));
                try {
                  while (!cancelled) {
                    const audio = await stream.next();
                    if (!audio) break;
                    spoke = true;
                    await play(audio);
                  }
                } finally {
                  stream.close();
                }
              });
              continue;
            }
            // Cancelled, it answers at once; the line is finished for whoever asks for it next.
            const audio = await Promise.race([wholeLine(requestOf(text)), stopped]);
            if (!audio || !heard) continue;
            // The engine need not wait while this line is encoded.
            const [next] = pending;
            if (next && next.pause !== undefined) void wholeLine(requestOf(next.text));
            spoke = true;
            const { samples, sampleRate, channels } = audio;
            const paused = new Float32Array(samples.length + Math.round(pause * sampleRate) * channels);
            paused.set(samples);
            await play({ ...audio, samples: paused });
          } catch (error) {
            // A line already partly heard cannot be said again without repeating it.
            if (spoke) throw error;
            // Supertonic refuses a character outside its vocabulary, naming it; drop and retry.
            const unknown = /no entry for codepoint (\\d+)/.exec(String(error));
            const skipped = unknown && text.replaceAll(String.fromCodePoint(Number(unknown[1])), " ");
            // Kokoro refuses a stretch over its phoneme limit without splitting it itself.
            const halves = /exceeds \\d+ symbols/.test(String(error)) && splitAtPunctuation(text);
            if (skipped && skipped !== text) {
              if (skipped.trim()) pending.unshift({ text: skipped, pause, span: line });
            } else if (halves) pending.unshift(...halves.map((half) => ({ text: half, pause, span: line })));
            else throw error;
          }
        }
        if (encoder && !cancelled) {
          await emit(limiter.flush());
          chunk(encoder.flush());
        }
        reply({ ok: true });
      }
    } catch (error) {
      reply({ ok: false, error: error instanceof Error ? error.stack ?? error.message : String(error) });
    }
  });
  // Exit teardown under in-flight native inference can crash, so terminate without it.
  process.on("disconnect", () => process.kill(process.pid, "SIGKILL"));
`;

export async function runLocalSynthesisWorker() {
  if (!process.send) throw new Error("Speech workers require an IPC channel.");
  const run = new Function("baseUrl", `return (async () => {${entry}})();`) as (
    baseUrl: string,
  ) => Promise<void>;
  await run(import.meta.url);
}

// Its source goes through stdin: a Windows command line holds 32,767 characters, fewer than it has.
const workerProgram = (): { readonly args: readonly string[]; readonly source?: string } =>
  NodeSea.isSea()
    ? { args: ["__speech-worker", "synthesis"] }
    : {
        args: ["--input-type=module", "-"],
        source: `const baseUrl = ${JSON.stringify(import.meta.url)};${entry}`,
      };

type Reply = {
  readonly type: "t3-synthesis-reply";
  readonly ok: boolean;
  readonly error?: string;
  readonly backend?: string;
  readonly languages?: unknown;
  readonly words?: unknown;
};

/** UTF-16 offsets of the request text that a part of the audio speaks. */
export type SpeechSpan = { readonly start: number; readonly end: number };

export type LocalSynthesisModel = Awaited<ReturnType<typeof loadLocalSynthesisModel>>;
export type LocalAlignmentModel = Awaited<ReturnType<typeof loadLocalAlignmentModel>>;

export type LocalSynthesisRequest = Omit<AudioCppSynthesisRequest, "voiceAudio" | "text"> & {
  /** The text in lines, each spoken in one pass and tagged with where it sits in the request. */
  readonly lines: ReadonlyArray<
    SpeechSpan & {
      readonly text: string;
      /**
       * Seconds of silence after the line, in place of what the model leaves around it. Such a
       * line arrives as one part and is kept, so speaking it again takes no synthesis.
       */
      readonly pause?: number;
    }
  >;
  /** A 16-bit PCM WAV of the speaker a voice-cloning model imitates. */
  readonly voiceClip?: string;
};

type WorkerOptions = {
  readonly libraryPath: string;
  /** Falls back to the CPU when the backend has no device here. */
  readonly backend: string;
  readonly modelPath: string;
  /** Set for Supertonic 3, which then runs on ONNX Runtime, or on the library when that fails. */
  readonly supertonic?: { readonly threads: number; readonly languages: readonly string[] };
  /** Extra environment for the worker, such as where a model's eSpeak data lives. */
  readonly env?: Readonly<Record<string, string>>;
  readonly threads: number;
  readonly signal: AbortSignal;
};

/** An isolated worker process that answers one request at a time; aborting `signal` kills it. */
function startWorker(options: WorkerOptions) {
  options.signal.throwIfAborted();
  const { args, source } = workerProgram();
  const child = NodeChildProcess.spawn(process.execPath, args, {
    stdio: [source === undefined ? "ignore" : "pipe", "ignore", "inherit", "ipc"],
    serialization: "advanced",
    // The engine's errors are kept on the thread they happened on, so there is only one.
    env: { ...process.env, ...options.env, ELECTRON_RUN_AS_NODE: "1", UV_THREADPOOL_SIZE: "1" },
  });
  // A process gone before it read its source says so by exiting.
  child.stdin?.on("error", () => {}).end(source);
  let alive = true;
  let pending: ReturnType<typeof Promise.withResolvers<Reply>> | undefined;
  const receivers: {
    bytes?: ((bytes: Uint8Array) => void) | undefined;
    pcm?: ((pcm: Int16Array, rate: number, span: SpeechSpan) => void) | undefined;
  } = {};
  const exited = Promise.withResolvers<void>();
  const fail = (error: Error) => {
    alive = false;
    pending?.reject(error);
    pending = undefined;
  };
  child.on("error", (error) => {
    fail(error);
    exited.resolve();
  });
  child.on("exit", (code, exitSignal) => {
    fail(new Error(`Speech process exited (${exitSignal ?? code}).`));
    options.signal.removeEventListener("abort", stop);
    exited.resolve();
  });
  child.on("message", (message: unknown) => {
    if (typeof message !== "object" || message === null || !("type" in message)) return;
    if (message.type === "t3-synthesis-chunk") {
      if ("bytes" in message && message.bytes instanceof Uint8Array)
        receivers.bytes?.(message.bytes);
      return;
    }
    if (message.type === "t3-synthesis-pcm") {
      if (
        "pcm" in message &&
        message.pcm instanceof Int16Array &&
        "rate" in message &&
        typeof message.rate === "number" &&
        "span" in message &&
        typeof message.span === "object" &&
        message.span !== null &&
        "start" in message.span &&
        typeof message.span.start === "number" &&
        "end" in message.span &&
        typeof message.span.end === "number"
      )
        receivers.pcm?.(message.pcm, message.rate, {
          start: message.span.start,
          end: message.span.end,
        });
      return;
    }
    if (message.type !== "t3-synthesis-reply") return;
    const reply = message as Reply;
    const request = pending;
    pending = undefined;
    if (reply.ok) request?.resolve(reply);
    else request?.reject(new Error(reply.error ?? "The speech process failed."));
  });
  function stop() {
    fail(new Error("Speech process stopped."));
    // Never call native dispose while inference is active. The OS owns cleanup of the isolated process.
    child.kill("SIGKILL");
  }
  options.signal.addEventListener("abort", stop, { once: true });
  const send = (message: object) => {
    if (!alive) return Promise.reject(new Error("Speech process stopped."));
    if (pending) return Promise.reject(new Error("Speech process is busy."));
    const request = Promise.withResolvers<Reply>();
    pending = request;
    child.send(message, (error) => {
      if (error) {
        request.reject(error);
        if (pending === request) pending = undefined;
      }
    });
    return request.promise;
  };
  const dispose = async () => {
    stop();
    await exited.promise;
  };
  const load = async (kind: "load" | "loadAligner") => {
    try {
      return await send({
        kind,
        libraryPath: options.libraryPath,
        backend: options.backend,
        modelPath: options.modelPath,
        supertonic: options.supertonic,
        threads: options.threads,
      });
    } catch (error) {
      await dispose();
      throw error;
    }
  };
  return {
    child,
    receivers,
    send,
    load,
    dispose,
    isAlive: () => alive,
  };
}

/** Loads a speech model in an isolated process; aborting `signal` kills it, even mid-synthesis. */
export async function loadLocalSynthesisModel(options: WorkerOptions) {
  const worker = startWorker(options);
  const loaded = await worker.load("load");
  return {
    backend: loaded.backend ?? "unknown",
    languages: Array.isArray(loaded.languages)
      ? loaded.languages.filter((language): language is string => typeof language === "string")
      : [],
    get alive() {
      return worker.isAlive();
    },
    /**
     * Delivers MP3 as each line is synthesized, and the mono PCM each part was encoded from with
     * the line it speaks; resolves once the stream ends or is cancelled.
     */
    stream: async (
      request: LocalSynthesisRequest,
      onAudio: (bytes: Uint8Array) => void,
      onPcm?: (pcm: Int16Array, rate: number, span: SpeechSpan) => void,
    ) => {
      worker.receivers.bytes = onAudio;
      worker.receivers.pcm = onPcm;
      try {
        await worker.send({ kind: "synthesize", request });
      } finally {
        worker.receivers.bytes = undefined;
        worker.receivers.pcm = undefined;
      }
    },
    /** Makes lines that have a pause ahead of the `stream` call that will speak them. */
    prepare: (request: LocalSynthesisRequest) => worker.send({ kind: "prepare", request }),
    /**
     * Ends the pending `stream` or `prepare` call: at once when its lines have pauses, the one in
     * progress being finished and kept, and otherwise after the part in progress.
     */
    cancel: () => {
      if (worker.isAlive()) worker.child.send({ kind: "cancel" });
    },
    dispose: worker.dispose,
  };
}

/** Loads a forced aligner in an isolated process; aborting `signal` kills it. */
export async function loadLocalAlignmentModel(options: WorkerOptions) {
  const worker = startWorker(options);
  const loaded = await worker.load("loadAligner");
  return {
    backend: loaded.backend ?? "unknown",
    get alive() {
      return worker.isAlive();
    },
    align: async (request: {
      readonly audio: AudioCppAudio;
      readonly text: string;
      readonly language: string;
      readonly options?: Readonly<Record<string, string>>;
    }) => {
      const reply = await worker.send({ kind: "align", request });
      return (Array.isArray(reply.words) ? reply.words : []) as ReadonlyArray<AudioCppAlignedWord>;
    },
    dispose: worker.dispose,
  };
}
