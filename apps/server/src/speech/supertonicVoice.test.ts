// oxlint-disable effecttsgo/node-builtin-import -- The voice reads its model with Node's own files.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import { describe, expect, it } from "vite-plus/test";
import { readAudioGguf } from "./audioGguf.ts";
import { supertonicGraphs } from "./supertonicGraphs.ts";
import { loadSupertonic, supertonicOnThread } from "./supertonicVoice.ts";

type Runtime = typeof import("onnxruntime-node");
const ort: Runtime = NodeModule.createRequire(import.meta.url)("onnxruntime-node");

const RATE = 8000;
const CHANNELS = 16;
const TEXT = 6;
const STYLE = 4;
const TOKENS = 3;
const TIME = 4;
const VALUES = 2;
const PACKED = 2;
const LATENT = VALUES * PACKED;
const HOP = 8;

/** A Supertonic small enough to make up: the dimensions of each weight, by its name. */
function shapes() {
  const all: Record<string, readonly number[]> = {};
  const linear = (name: string, dims: readonly number[], bias: number) => {
    all[`${name}.weight`] = dims;
    all[`${name}.bias`] = [bias];
  };
  const convNext = (name: string, mixer: string, kernel: number) => {
    linear(`${name}.${mixer}`, [CHANNELS, 1, kernel], CHANNELS);
    linear(`${name}.norm.norm`, [CHANNELS], CHANNELS);
    linear(`${name}.pwconv1`, [CHANNELS * 2, CHANNELS, 1], CHANNELS * 2);
    linear(`${name}.pwconv2`, [CHANNELS, CHANNELS * 2, 1], CHANNELS);
    all[`${name}.gamma`] = [1, CHANNELS, 1];
  };
  const estimator = "weights/vector_estimator.vector_estimator.";
  const field = `${estimator}tts.ttl.vector_field.`;
  all[`${field}proj_in.net.weight`] = [CHANNELS, LATENT, 1];
  all[`${field}proj_out.net.weight`] = [LATENT, CHANNELS, 1];
  linear(`${field}time_encoder.mlp.0.linear`, [TIME * 2, TIME], TIME * 2);
  linear(`${field}time_encoder.mlp.2.linear`, [TIME, TIME * 2], TIME);
  for (const first of [0, 6, 12, 18]) {
    const block = (offset: number) => `${field}main_blocks.${first + offset}`;
    for (const index of [0, 1, 2, 3]) convNext(`${block(0)}.convnext.${index}`, "dwconv", 5);
    linear(`${block(1)}.linear.linear`, [TIME, CHANNELS], CHANNELS);
    convNext(`${block(2)}.convnext.0`, "dwconv", 5);
    linear(`${block(3)}.attn.W_query.linear`, [CHANNELS, CHANNELS], CHANNELS);
    linear(`${block(3)}.attn.W_key.linear`, [TEXT, CHANNELS], CHANNELS);
    linear(`${block(3)}.attn.W_value.linear`, [TEXT, CHANNELS], CHANNELS);
    linear(`${block(3)}.attn.out_fc.linear`, [CHANNELS, CHANNELS], CHANNELS);
    linear(`${block(3)}.norm.norm`, [CHANNELS], CHANNELS);
    convNext(`${block(4)}.convnext.0`, "dwconv", 5);
    linear(`${block(5)}.attention.W_query.linear`, [CHANNELS, STYLE], STYLE);
    linear(`${block(5)}.attention.W_key.linear`, [STYLE, STYLE], STYLE);
    linear(`${block(5)}.attention.W_value.linear`, [STYLE, STYLE], STYLE);
    linear(`${block(5)}.attention.out_fc.linear`, [STYLE, CHANNELS], CHANNELS);
    linear(`${block(5)}.norm.norm`, [CHANNELS], CHANNELS);
  }
  all[`${field}main_blocks.3.attn.theta`] = [1, 1, 1];
  for (const index of [0, 1, 2, 3])
    convNext(`${field}last_convnext.convnext.${index}`, "dwconv", 5);
  all[`${estimator}Expand_output_0`] = [1, TOKENS, STYLE];
  all[`${estimator}tts.ttl.uncond_masker.style_key_special_token`] = [1, TOKENS, STYLE];
  all[`${estimator}tts.ttl.uncond_masker.style_value_special_token`] = [1, TOKENS, STYLE];
  all[`${estimator}tts.ttl.uncond_masker.text_special_token`] = [1, TEXT, 1];

  const vocoder = "weights/vocoder.tts.";
  const decoder = `${vocoder}ae.decoder.`;
  all[`${vocoder}ttl.normalizer.scale`] = [1];
  all[`${vocoder}ae.latent_mean`] = [1, VALUES, 1];
  all[`${vocoder}ae.latent_std`] = [1, VALUES, 1];
  linear(`${decoder}embed.net`, [CHANNELS, VALUES, 7], CHANNELS);
  for (let index = 0; index < 10; index++) convNext(`${decoder}convnext.${index}`, "dwconv.net", 7);
  for (const part of ["weight", "bias", "running_mean", "running_var"])
    all[`${decoder}final_norm.norm.${part}`] = [CHANNELS];
  linear(`${decoder}head.layer1.net`, [CHANNELS * 2, CHANNELS, 3], CHANNELS * 2);
  all[`${decoder}head.act.weight`] = [1, 1];
  all[`${decoder}head.layer2.weight`] = [HOP, CHANNELS * 2, 1];
  return all;
}

const number = (value: number) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};
const uint32 = (value: number) => Buffer.from(Uint32Array.of(value).buffer);
const text = (value: string) => {
  const bytes = Buffer.from(value, "utf8");
  return Buffer.concat([number(bytes.length), bytes]);
};
const array = (type: number, items: number, ...values: Uint8Array[]) =>
  Buffer.concat([uint32(9), uint32(type), number(items), ...values]);

const FILES = {
  "README.md": "Not needed to speak.",
  "onnx/tts.json": JSON.stringify({
    ae: { sample_rate: RATE, base_chunk_size: HOP },
    ttl: { latent_dim: VALUES, chunk_compress_factor: PACKED },
  }),
  "onnx/unicode_indexer.json": JSON.stringify(
    Array.from({ length: 128 }, (_, code) => (code < 32 ? -1 : code - 32)),
  ),
  "onnx/duration_predictor.onnx": "duration",
  "onnx/text_encoder.onnx": "text",
  "voice_styles/F1.json": JSON.stringify({
    style_dp: { data: [[[0.5, 1]]], dims: [1, 1, 2] },
    style_ttl: {
      data: [Array.from({ length: TOKENS }, (_, token) => Array(STYLE).fill(token / 4))],
      dims: [1, TOKENS, STYLE],
    },
  }),
};

/** The made-up model as audio.cpp packs it, every other weight as 16-bit floats. */
function packed() {
  const weights = Object.entries(shapes());
  const contents = Object.values(FILES).map((content) => Buffer.from(content, "utf8"));
  const offsets = [0];
  for (const content of contents) offsets.push(offsets.at(-1)! + content.length);
  const data: Buffer[] = [];
  let at = 0;
  let seed = 7;
  const tensors = weights.map(([name, dims], index) => {
    const count = dims.reduce((product, dim) => product * dim, 1);
    // Sixteenths, which 16-bit floats hold exactly.
    const least = name.endsWith("running_var") ? 1 : -0.5;
    const values = Array.from({ length: count }, () => {
      seed = (seed * 75 + 74) % 65537;
      return least + (seed % 16) / 16;
    });
    const half = index % 2 === 1;
    const bytes = half
      ? Buffer.from(Uint16Array.from(values, halfFloat).buffer)
      : Buffer.from(Float32Array.from(values).buffer);
    const offset = at;
    data.push(bytes, Buffer.alloc((32 - (bytes.length % 32)) % 32));
    at += Math.ceil(bytes.length / 32) * 32;
    return Buffer.concat([
      text(`t${index}`),
      uint32(1),
      number(count),
      uint32(half ? 1 : 0),
      number(offset),
    ]);
  });
  const entries = [
    [text("general.architecture"), uint32(8), text("audiocpp")],
    [
      text("audiocpp.embedded_files.names"),
      array(8, contents.length, ...Object.keys(FILES).map(text)),
    ],
    [text("audiocpp.embedded_files.offsets"), array(10, offsets.length, ...offsets.map(number))],
    [text("audiocpp.embedded_files.data"), array(0, offsets.at(-1)!, ...contents)],
    [
      text("audiocpp.tensor_names"),
      array(8, weights.length, ...weights.map(([name]) => text(name))),
    ],
    [
      text("audiocpp.tensor_ranks"),
      array(4, weights.length, ...weights.map(([, dims]) => uint32(dims.length))),
    ],
    [
      text("audiocpp.tensor_shapes"),
      array(
        10,
        weights.flatMap(([, dims]) => dims).length,
        ...weights.flatMap(([, dims]) => dims.map(number)),
      ),
    ],
  ];
  const header = Buffer.concat([
    Buffer.from("GGUF"),
    uint32(3),
    number(weights.length),
    number(entries.length),
    ...entries.flat(),
    ...tensors,
  ]);
  return Buffer.concat([header, Buffer.alloc((32 - (header.length % 32)) % 32), ...data]);
}

/** The bits of a multiple of 1/16 under 1 as a 16-bit float. */
function halfFloat(value: number) {
  if (value === 0) return 0;
  const exponent = Math.floor(Math.log2(Math.abs(value)));
  const fraction = Math.abs(value) / 2 ** exponent - 1;
  return (value < 0 ? 0x8000 : 0) | ((exponent + 15) << 10) | (fraction * 1024);
}

/** The made-up model in a folder of its own, gone once the test is done with it. */
function modelFile() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "supertonic-"));
  const file = NodePath.join(directory, "model.gguf");
  NodeFS.writeFileSync(file, packed());
  return { file, [Symbol.dispose]: () => NodeFS.rmSync(directory, { recursive: true }) };
}

/**
 * The voice of `file`, with stand-ins for the networks that its text goes through: speech lasts
 * `seconds`, and `onStep` hears the noise each step starts from.
 */
async function voice(file: string, seconds: number, onStep = (_noise: Float32Array) => {}) {
  let said = "";
  const readers: Record<string, (length: number) => object> = {
    duration: () => ({ duration: new ort.Tensor("float32", [seconds], [1]) }),
    text: (length) => ({
      text_emb: new ort.Tensor("float32", new Float32Array(TEXT * length).fill(0.25), [
        1,
        TEXT,
        length,
      ]),
    }),
  };
  const create = async (graph: Uint8Array, options: object) => {
    const reader = readers[Buffer.from(graph).toString("latin1")];
    if (reader)
      return {
        run: async ({ text_ids }: { text_ids: { data: BigInt64Array } }) => {
          said = String.fromCharCode(...Array.from(text_ids.data, (id) => Number(id) + 32));
          return reader(text_ids.data.length);
        },
        release: async () => {},
      };
    const session = await ort.InferenceSession.create(graph, options);
    return {
      run: (feeds: Record<string, InstanceType<Runtime["Tensor"]>>) => {
        if (feeds.noise) onStep(feeds.noise.data as Float32Array);
        return session.run(feeds);
      },
      release: () => session.release(),
    };
  };
  const runtime = { Tensor: ort.Tensor, InferenceSession: { create } } as unknown as Runtime;
  const parts = { ort: runtime, fs: NodeFS, path: NodePath, readAudioGguf, supertonicGraphs };
  const model = await loadSupertonic(parts, file, { threads: 1, languages: ["pl"] });
  const speak = (text: string) =>
    model.stream({ text, language: "pl", options: { voice_id: "F1", num_inference_steps: "2" } });
  return { speak, said: () => said, [Symbol.dispose]: () => model.dispose() };
}

const expectClose = (values: Float32Array, expected: readonly number[], digits: number) => {
  expect(values).toHaveLength(expected.length);
  for (const [index, value] of expected.entries()) expect(values[index]).toBeCloseTo(value, digits);
};

describe("loadSupertonic", () => {
  it("speaks a line with the weights in its model file", async () => {
    using model = modelFile();
    const noise: Float32Array[] = [];
    using loaded = await voice(model.file, 0.0212, (values) => noise.push(values));
    const stream = loaded.speak(' Tak  "" mowi ');
    const line = await stream.next();
    expect(loaded.said()).toBe('<pl>Tak " mowi.</pl>');
    expect(line).toMatchObject({ sampleRate: RATE, channels: 1 });
    expect(line!.samples).toHaveLength(161);
    expect(await stream.next()).toBeUndefined();
    // The first numbers numpy.random.RandomState(1234).randn draws.
    expectClose(noise[0]!.slice(0, 4), [0.471435, -1.190976, 1.432707, -0.312652], 5);
    expect(noise).toHaveLength(2);
    // From when the same graphs, given the real weights, spoke like audio.cpp does.
    expectClose(line!.samples.slice(0, 4), [0.141, -0.416, 0.676, -0.469], 2);
    expectClose(line!.samples.slice(-4), [-1.623, 0.659, -0.767, 0.118], 2);
  });

  it("stops in the middle of a line once its stream is closed", async () => {
    using model = modelFile();
    let steps = 0;
    using loaded = await voice(model.file, 0.02, () => {
      steps++;
      stream.close();
    });
    const stream = loaded.speak("Tak");
    expect(await stream.next()).toBeUndefined();
    expect(steps).toBe(1);
  });

  it("names a character it cannot say, so that the rest can be said without it", async () => {
    using model = modelFile();
    using loaded = await voice(model.file, 0.02);
    await expect(loaded.speak("Tak \u4e2d").next()).rejects.toThrow("no entry for codepoint 20013");
  });
});

describe("supertonicOnThread", () => {
  // Answers as `supertonicThread` does; it keeps at "Long" until told to stop.
  const source = `
    const { parentPort, workerData } = require("node:worker_threads");
    if (workerData.modelPath !== "model.gguf") throw new Error("No such model.");
    parentPort.on("message", (request) => {
      if (request?.text === "Long") return;
      if (request?.text === "\u4e2d") return parentPort.postMessage({ error: new Error("No 20013.") });
      const audio = { samples: new Float32Array(3), sampleRate: 8000, channels: 1 };
      parentPort.postMessage({ audio: request ? audio : undefined });
    });
    parentPort.postMessage({ languages: workerData.options.languages });`;
  const load = (modelPath: string, gone = () => {}) => {
    const options = { threads: 1, languages: ["pl"] };
    return supertonicOnThread(
      NodeWorkerThreads,
      source,
      { baseUrl: import.meta.url, modelPath, options },
      gone,
    );
  };

  it("speaks, says what it cannot, stops when closed, and tells when its thread is gone", async () => {
    const gone = Promise.withResolvers<void>();
    const model = await load("model.gguf", gone.resolve);
    expect(model.languages).toEqual(["pl"]);
    const line = model.stream({ text: "Tak" });
    expect((await line.next())?.samples).toHaveLength(3);
    expect(await line.next()).toBeUndefined();
    line.close();
    await expect(model.stream({ text: "\u4e2d" }).next()).rejects.toThrow("No 20013.");
    const long = model.stream({ text: "Long" });
    const stopped = long.next();
    long.close();
    expect(await stopped).toBeUndefined();
    expect((await model.stream({ text: "Nie" }).next())?.samples).toHaveLength(3);
    model.dispose();
    await gone.promise;
  });

  it("fails to load when its thread does", async () => {
    await expect(load("other.gguf")).rejects.toThrow("No such model.");
  });
});

describe("readAudioGguf", () => {
  it("refuses a file that is cut short or is no model", () => {
    using model = modelFile();
    const whole = NodeFS.readFileSync(model.file);
    for (const bytes of [
      whole.subarray(0, 300),
      Buffer.from("no model at all, just long enough"),
    ]) {
      NodeFS.writeFileSync(model.file, bytes);
      expect(() => readAudioGguf(NodeFS, model.file)).toThrow(/^The model file /);
    }
  });
});
