// oxlint-disable effecttsgo/node-builtin-import -- The speech worker reads models outside the Effect runtime.
import type * as NodeFS from "node:fs";

/** Where one of a model's weights lies in its file, in bytes. */
export type ModelWeight = {
  readonly dims: readonly number[];
  /** Kept as 16-bit floats rather than 32-bit ones. */
  readonly half: boolean;
  readonly offset: number;
  readonly length: number;
};

/**
 * Reads a GGUF packed for audio.cpp: where its float weights lie, by the names their network gave
 * them, and the files it carries. Self-contained, for the speech worker to inline.
 */
export function readAudioGguf(fs: typeof NodeFS, file: string) {
  const UINT32 = 4;
  const STRING = 8;
  const ARRAY = 9;
  /** Bytes per value of each metadata type, by its number; strings and arrays carry their length. */
  const SIZES = [1, 1, 2, 2, 4, 4, 4, 1, 0, 0, 8, 8, 8];
  const WINDOW = 1024 * 1024;

  const input = fs.openSync(file, "r");
  try {
    const { size } = fs.fstatSync(input);
    const read = (from: number, length: number) => {
      if (from + length > size) throw new Error("The model file ends early.");
      const bytes = Buffer.alloc(length);
      fs.readSync(input, bytes, 0, length, from);
      return bytes;
    };
    // Thousands of short values are read one after another, so the file is read a window at a time.
    let at = 0;
    let start = 0;
    let window = read(0, Math.min(size, WINDOW));
    const take = (length: number) => {
      if (at < start || at + length > start + window.length) {
        start = at;
        window = read(at, Math.max(length, Math.min(size - at, WINDOW)));
      }
      at += length;
      return at - length - start;
    };
    const uint32 = () => {
      const from = take(4);
      return window.readUInt32LE(from);
    };
    const uint64 = () => {
      const from = take(8);
      return Number(window.readBigUInt64LE(from));
    };
    const string = () => {
      const length = uint64();
      const from = take(length);
      return window.toString("utf8", from, from + length);
    };

    if (uint32() !== 0x46554747) throw new Error("The model file is not a GGUF.");
    uint32();
    const tensorCount = uint64();
    const keyCount = uint64();
    const strings = new Map<string, readonly string[]>();
    const values = new Map<string, { offset: number; count: number; type: number }>();
    for (let index = 0; index < keyCount; index++) {
      const key = string();
      let type = uint32();
      let count = 1;
      if (type === ARRAY) {
        type = uint32();
        count = uint64();
      }
      if (type === STRING) strings.set(key, Array.from({ length: count }, string));
      else {
        values.set(key, { offset: at, count, type });
        at += count * SIZES[type]!;
      }
    }
    const found = <Value>(entries: ReadonlyMap<string, Value>, key: string) => {
      const value = entries.get(key);
      if (value === undefined) throw new Error(`The model file has no ${key}.`);
      return value;
    };
    const numbers = (key: string) => {
      const { offset, count, type } = found(values, key);
      const bytes = read(offset, count * SIZES[type]!);
      return Array.from({ length: count }, (_, index) =>
        SIZES[type] === 8
          ? Number(bytes.readBigUInt64LE(index * 8))
          : type === UINT32
            ? bytes.readUInt32LE(index * 4)
            : bytes.readInt32LE(index * 4),
      );
    };

    const tensors = Array.from({ length: tensorCount }, () => {
      string();
      let count = 1;
      for (let left = uint32(); left > 0; left--) count *= uint64();
      return { count, type: uint32(), offset: uint64() };
    });
    const alignment = values.has("general.alignment") ? numbers("general.alignment")[0]! : 32;
    const data = Math.ceil(at / alignment) * alignment;
    // GGUF names are too short for some networks, so the packer keeps the real ones apart.
    const names = found(strings, "audiocpp.tensor_names");
    const ranks = numbers("audiocpp.tensor_ranks");
    const shapes = numbers("audiocpp.tensor_shapes");
    const weights = new Map<string, ModelWeight>();
    let shape = 0;
    for (const [index, { count, type, offset }] of tensors.entries()) {
      const dims = shapes.slice(shape, (shape += ranks[index]!));
      if (type > 1) continue;
      const half = type === 1;
      const length = count * (half ? 2 : 4);
      weights.set(names[index]!, { dims, half, offset: data + offset, length });
    }

    const embedded = "audiocpp.embedded_files.";
    const paths = found(strings, `${embedded}names`);
    const offsets = numbers(`${embedded}offsets`);
    const contents = found(values, `${embedded}data`);
    /** The bytes of each wanted file the model carries, by its path. */
    const files = (wanted: (path: string) => boolean) =>
      new Map(
        paths.flatMap((path, index) => {
          const from = offsets[index]!;
          const to = offsets[index + 1] ?? contents.count;
          return wanted(path) ? [[path, read(contents.offset + from, to - from)] as const] : [];
        }),
      );
    return { weights, files: files((path) => /^onnx\/|^voice_styles\//.test(path)) };
  } finally {
    fs.closeSync(input);
  }
}
