// oxlint-disable effecttsgo/node-builtin-import -- The worker copies models with Node's own files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { leanModelCopy } from "./leanModel.ts";

const number = (value: number) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};
const uint32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};
const text = (value: string) => {
  const bytes = Buffer.from(value, "utf8");
  return Buffer.concat([number(bytes.length), bytes]);
};
const array = (type: number, items: number, ...values: Uint8Array[]) =>
  Buffer.concat([uint32(9), uint32(type), number(items), ...values]);

/** Where a tensor's 32-bit floats start among the weights. */
const tensor = (name: string, shape: readonly number[], offset: number) =>
  Buffer.concat([
    text(name),
    uint32(shape.length),
    ...shape.map(number),
    uint32(0),
    number(offset),
  ]);

const SPEC = {
  sources: [
    { format: "safetensors", files: { voice: "model:other/F1.json" } },
    { format: "gguf", files: { voice: "model:voices/F1.json", config: "model:config.json" } },
  ],
};
const WEIGHTS = Buffer.from(Array.from({ length: 640 }, (_, index) => index % 251));

/** A model as audio.cpp packs it, carrying `files`. */
function model(files: Readonly<Record<string, string>>) {
  const contents = Object.values(files).map((content) => Buffer.from(content, "utf8"));
  const offsets = [0];
  for (const content of contents) offsets.push(offsets.at(-1)! + content.length);
  const entries = [
    [text("general.architecture"), uint32(8), text("audiocpp")],
    [text("audiocpp.model_spec.version"), uint32(4), uint32(1)],
    [text("audiocpp.model_spec.json"), uint32(8), text(JSON.stringify(SPEC))],
    [
      text("audiocpp.embedded_files.names"),
      array(8, contents.length, ...Object.keys(files).map(text)),
    ],
    [text("audiocpp.embedded_files.offsets"), array(10, offsets.length, ...offsets.map(number))],
    [text("audiocpp.embedded_files.data"), array(0, offsets.at(-1)!, ...contents)],
    [text("audiocpp.tensor_names"), array(8, 2, text("a"), text("weights/bias"))],
  ];
  const header = Buffer.concat([
    Buffer.from("GGUF"),
    uint32(3),
    number(2),
    number(entries.length),
    ...entries.flat(),
    tensor("a", [128], 0),
    tensor("weights/bias", [4, 8], 512),
  ]);
  return Buffer.concat([header, Buffer.alloc((32 - (header.length % 32)) % 32), WEIGHTS]);
}

const inDirectory = (run: (source: string, directory: string) => void) => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lean-model-"));
  try {
    run(NodePath.join(directory, "model.gguf"), NodePath.join(directory, "lean"));
  } finally {
    NodeFS.rmSync(directory, { recursive: true });
  }
};
const leanCopy = (source: string, directory: string) =>
  leanModelCopy(NodeFS, NodePath, source, directory);

it("copies a model without the files its spec does not name, once for each version of it", () => {
  const used = { "voices/F1.json": '{"głos":1}', "config.json": "{}" };
  const packed = model({
    "demo.wav": "RIFF".repeat(99),
    ...used,
    "img/hero.png": "PNG".repeat(50),
  });
  inDirectory((source, directory) => {
    NodeFS.writeFileSync(source, packed);
    const copy = leanCopy(source, directory);
    expect(NodeFS.readFileSync(copy).equals(model(used))).toBe(true);
    expect(NodeFS.readFileSync(source).equals(packed)).toBe(true);

    NodeFS.writeFileSync(copy, "kept");
    expect(leanCopy(source, directory)).toBe(copy);
    expect(NodeFS.readFileSync(copy, "utf8")).toBe("kept");

    const updated = { ...used, "config.json": '{"version":2}' };
    NodeFS.writeFileSync(source, model({ ...updated, "demo.wav": "RIFF" }));
    const next = leanCopy(source, directory);
    expect(NodeFS.readFileSync(next).equals(model(updated))).toBe(true);
    expect(NodeFS.readdirSync(directory)).toEqual([NodePath.basename(next)]);
  });
});

it("refuses a file that is cut short, is no model, or lacks a file its spec names", () => {
  const whole = model({ "voices/F1.json": "{}", "config.json": "{}" });
  const refused = [
    whole.subarray(0, 300),
    Buffer.from("not a model at all, but long enough"),
    model({ "config.json": "{}", "demo.wav": "RIFF" }),
  ];
  for (const bytes of refused)
    inDirectory((source, directory) => {
      NodeFS.writeFileSync(source, bytes);
      expect(() => leanCopy(source, directory)).toThrow(/^The model file /);
      expect(NodeFS.existsSync(directory)).toBe(false);
    });
});
