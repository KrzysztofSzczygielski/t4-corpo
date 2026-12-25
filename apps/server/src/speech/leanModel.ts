// oxlint-disable effecttsgo/node-builtin-import -- The speech worker copies models outside the Effect runtime.
import type * as NodeFS from "node:fs";
import type * as NodePath from "node:path";

/**
 * The copy in `directory` of `source`, a GGUF packed for audio.cpp, without the files it carries
 * that its model spec never names, such as demo recordings; made when there is none yet. With
 * Supertonic's 54 MB of them the engine takes nine seconds to load, without them one, and the
 * speech is the same to the last bit. Self-contained, for the speech worker to inline.
 */
export function leanModelCopy(
  fs: typeof NodeFS,
  path: typeof NodePath,
  source: string,
  directory: string,
) {
  const { size, mtimeMs } = fs.statSync(source);
  const copy = path.join(directory, `${size}-${Math.round(mtimeMs)}.gguf`);
  if (fs.existsSync(copy)) return copy;
  // Holds the copy of an earlier version, or one that was never finished.
  fs.rmSync(directory, { recursive: true, force: true });

  const STRING = 8;
  const ARRAY = 9;
  /** Bytes per value of each GGUF type, by its number; strings and arrays carry their length. */
  const SIZES = [1, 1, 2, 2, 4, 4, 4, 1, 0, 0, 8, 8, 8];
  const EMBEDDED = "audiocpp.embedded_files.";

  const input = fs.openSync(source, "r");
  try {
    const read = (from: number, length: number) => {
      if (from + length > size) throw new Error("The model file ends early.");
      const bytes = Buffer.alloc(length);
      fs.readSync(input, bytes, 0, length, from);
      return bytes;
    };
    let at = 0;
    const take = (length: number) => {
      at += length;
      return read(at - length, length);
    };
    const uint32 = () => take(4).readUInt32LE();
    const uint64 = () => Number(take(8).readBigUInt64LE());
    const string = () => take(uint64()).toString("utf8");

    if (take(4).toString("latin1") !== "GGUF") throw new Error("The model file is not a GGUF.");
    take(4);
    const tensors = uint64();
    const count = uint64();
    const entries = new Map<
      string,
      { from: number; to: number; strings: string[]; items: number; values: number }
    >();
    for (let index = 0; index < count; index++) {
      const from = at;
      const key = string();
      const type = uint32();
      const strings: string[] = [];
      let items = 1;
      let values = at;
      if (type === STRING) strings.push(string());
      else if (type === ARRAY) {
        const itemType = uint32();
        items = uint64();
        values = at;
        if (itemType === STRING) for (let item = 0; item < items; item++) strings.push(string());
        else at += items * SIZES[itemType]!;
      } else at += SIZES[type]!;
      entries.set(key, { from, to: at, strings, items, values });
    }
    const infos = at;
    for (let index = 0; index < tensors; index++) {
      string();
      const dimensions = uint32();
      at += dimensions * 8 + 12;
    }

    const entry = (key: string) => {
      const found = entries.get(key);
      if (!found) throw new Error(`The model file has no ${key}.`);
      return found;
    };
    const aligned = (size: number) => {
      const alignment = entries.has("general.alignment")
        ? read(entry("general.alignment").values, 4).readUInt32LE()
        : 32;
      return Math.ceil(size / alignment) * alignment;
    };
    const spec = JSON.parse(entry("audiocpp.model_spec.json").strings[0]!) as {
      sources: ReadonlyArray<{ format: string; files: Record<string, string> }>;
    };
    const named = Object.values(spec.sources.find(({ format }) => format === "gguf")!.files);
    const used = new Set(named.map((file) => file.replace(/^model:/, "")));
    const names = entry(`${EMBEDDED}names`);
    const offsets = entry(`${EMBEDDED}offsets`);
    const data = entry(`${EMBEDDED}data`);
    const table = read(offsets.values, offsets.items * 8);
    const offset = (index: number) => Number(table.readBigUInt64LE(index * 8));
    const kept = names.strings.flatMap((name, index) =>
      used.has(name)
        ? [{ name, bytes: read(data.values + offset(index), offset(index + 1) - offset(index)) }]
        : [],
    );
    if (kept.length !== used.size) throw new Error("The model file lacks files its spec names.");

    const number = (value: number) => {
      const bytes = Buffer.alloc(8);
      bytes.writeBigUInt64LE(BigInt(value));
      return bytes;
    };
    const text = (value: string) => {
      const bytes = Buffer.from(value, "utf8");
      return Buffer.concat([number(bytes.length), bytes]);
    };
    const starts = [0];
    for (const { bytes } of kept) starts.push(starts.at(-1)! + bytes.length);
    // An array starts with its key, its own type and the type of its items, all kept as they are.
    const array = (key: string, items: number, values: readonly Uint8Array[]) => {
      const { from, values: begin } = entry(key);
      return Buffer.concat([read(from, begin - from - 8), number(items), ...values]);
    };
    const replaced = new Map([
      [
        `${EMBEDDED}names`,
        array(
          `${EMBEDDED}names`,
          kept.length,
          kept.map((file) => text(file.name)),
        ),
      ],
      [`${EMBEDDED}offsets`, array(`${EMBEDDED}offsets`, starts.length, starts.map(number))],
      [
        `${EMBEDDED}data`,
        array(
          `${EMBEDDED}data`,
          starts.at(-1)!,
          kept.map((file) => file.bytes),
        ),
      ],
    ]);
    const header = Buffer.concat([
      read(0, 24),
      ...[...entries].map(([key, { from, to }]) => replaced.get(key) ?? read(from, to - from)),
      read(infos, at - infos),
    ]);

    fs.mkdirSync(directory, { recursive: true });
    const output = fs.openSync(`${copy}.part`, "w", 0o600);
    try {
      fs.writeSync(
        output,
        Buffer.concat([header, Buffer.alloc(aligned(header.length) - header.length)]),
      );
      const block = Buffer.alloc(8 * 1024 * 1024);
      for (let from = aligned(at); from < size;) {
        const length = fs.readSync(input, block, 0, block.length, from);
        fs.writeSync(output, block, 0, length);
        from += length;
      }
      fs.fsyncSync(output);
    } finally {
      fs.closeSync(output);
    }
    fs.renameSync(`${copy}.part`, copy);
    return copy;
  } finally {
    fs.closeSync(input);
  }
}
