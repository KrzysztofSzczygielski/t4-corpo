import type { ModelWeight } from "./audioGguf.ts";

/**
 * The two networks of Supertonic 3 that its GGUF carries as weights only, as ONNX graphs that read
 * the weights in place from `file`, a name in the working directory. `denoiser` takes a line one
 * step from noise to speech; `vocoder` turns the result into sound. Each speaks a single line, so
 * nothing is padded or masked. Self-contained, for the speech worker to inline.
 */
export function supertonicGraphs(weights: ReadonlyMap<string, ModelWeight>, file: string) {
  type Bytes = Uint8Array | readonly Bytes[];
  type Attributes = Readonly<Record<string, number | string | readonly number[]>>;

  // Protocol buffers, by the field numbers of onnx.proto.
  const FLOAT = 1;
  const INT64 = 7;
  const FLOAT16 = 10;
  const varint = (value: number | bigint) => {
    const bytes: number[] = [];
    let rest = BigInt.asUintN(64, BigInt(value));
    for (; rest > 127n; rest >>= 7n) bytes.push(Number(rest & 127n) | 128);
    return Uint8Array.of(...bytes, Number(rest));
  };
  const join = (parts: Bytes): Uint8Array =>
    parts instanceof Uint8Array ? parts : Buffer.concat(parts.map(join));
  const raw = (values: Float32Array | BigInt64Array) => new Uint8Array(values.buffer);
  const integer = (field: number, value: number | bigint) => [varint(field << 3), varint(value)];
  const message = (field: number, ...parts: Bytes[]) => {
    const bytes = join(parts);
    return [varint((field << 3) | 2), varint(bytes.length), bytes];
  };
  const text = (field: number, value: string) => message(field, Buffer.from(value));

  /** A graph over the weights whose names start with `prefix`. Its values go by name. */
  const graph = (prefix: string) => {
    const nodes: Bytes[] = [];
    const constants: Bytes[] = [];
    const reused = new Map<string, string>();
    let names = 0;
    const once = (key: string, make: () => string) => {
      const name = reused.get(key) ?? make();
      reused.set(key, name);
      return name;
    };
    const constant = (dims: readonly number[], type: number, ...content: Bytes[]) => {
      const name = `c${names++}`;
      const shape = dims.map((dim) => integer(1, dim));
      constants.push(message(5, shape, integer(2, type), text(8, name), content));
      return name;
    };
    const integers = (...values: number[]) =>
      once(`integers ${values}`, () =>
        constant([values.length], INT64, message(9, raw(BigInt64Array.from(values, BigInt)))),
      );
    const numbers = (...values: number[]) =>
      once(`numbers ${values}`, () =>
        constant([values.length], FLOAT, message(9, raw(Float32Array.from(values)))),
      );
    const attribute = ([name, value]: [string, Attributes[string]]) => {
      if (typeof value === "string")
        return message(5, text(1, name), text(4, value), integer(20, 3));
      if (typeof value !== "number")
        return message(
          5,
          text(1, name),
          value.map((item) => integer(8, item)),
          integer(20, 7),
        );
      if (Number.isInteger(value))
        return message(5, text(1, name), integer(3, value), integer(20, 2));
      return message(
        5,
        text(1, name),
        varint((2 << 3) | 5),
        raw(Float32Array.of(value)),
        integer(20, 1),
      );
    };
    const split = (
      parts: number,
      type: string,
      inputs: readonly string[],
      attributes: Attributes = {},
    ) => {
      const outputs = Array.from({ length: parts }, () => `v${names++}`);
      nodes.push(
        message(
          1,
          inputs.map((name) => text(1, name)),
          outputs.map((name) => text(2, name)),
          text(4, type),
          Object.entries(attributes).map(attribute),
        ),
      );
      return outputs;
    };
    const op = (type: string, inputs: readonly string[], attributes?: Attributes) =>
      split(1, type, inputs, attributes)[0]!;
    const find = (name: string) => {
      const weight = weights.get(prefix + name);
      if (!weight) throw new Error(`The speech model has no weight ${prefix}${name}.`);
      return weight;
    };
    const dims = (name: string) => find(name).dims;
    const weight = (name: string, shape = dims(name)) =>
      once(`weight ${name}`, () => {
        const { half, offset, length } = find(name);
        const place = { location: file, offset: String(offset), length: String(length) };
        const stored = constant(
          shape,
          half ? FLOAT16 : FLOAT,
          Object.entries(place).map(([key, value]) => message(13, text(1, key), text(2, value))),
          integer(14, 1),
        );
        return half ? op("Cast", [stored], { to: FLOAT }) : stored;
      });
    /** The finished model; a dimension given by name may differ from line to line. */
    const model = (
      inputs: Readonly<Record<string, ReadonlyArray<number | string>>>,
      output: string,
      result: string,
    ) => {
      nodes.push(message(1, text(1, result), text(2, output), text(4, "Identity")));
      const tensors = Object.entries(inputs).map(([name, shape]) => {
        const sizes = shape.map((size) =>
          message(1, typeof size === "string" ? text(2, size) : integer(1, size)),
        );
        return message(
          11,
          text(1, name),
          message(2, message(1, integer(1, FLOAT), message(2, sizes))),
        );
      });
      const described = message(12, text(1, output), message(2, message(1, integer(1, FLOAT))));
      const body = message(7, nodes, text(2, output), constants, tensors, described);
      return join([integer(1, 9), body, message(8, text(1, ""), integer(2, 20))]);
    };

    /** `x` times a weight kept as [to, from], or as [from, to] when `flipped`, plus any bias. */
    const dense = (x: string, name: string, { flipped = false, bias = true } = {}) =>
      op(
        "Gemm",
        [
          x,
          weight(`${name}.weight`, dims(`${name}.weight`).slice(0, 2)),
          ...(bias ? [weight(`${name}.bias`)] : []),
        ],
        { transB: flipped ? 0 : 1 },
      );
    const norm = (x: string, name: string) =>
      op(
        "LayerNormalization",
        [x, weight(`${name}.norm.norm.weight`), weight(`${name}.norm.norm.bias`)],
        {
          axis: -1,
          epsilon: 1e-6,
        },
      );
    /** Frames next to each other mixed, over [lines, channels, time] with its edges repeated. */
    const conv = (x: string, name: string, { dilation = 1, causal = true, apart = false } = {}) => {
      const [channels, , kernel] = dims(`${name}.weight`) as [number, number, number];
      const reach = (kernel - 1) * dilation;
      const before = causal ? reach : reach / 2;
      const padded = op("Pad", [x, integers(0, 0, before, 0, 0, reach - before)], { mode: "edge" });
      return op("Conv", [padded, weight(`${name}.weight`), weight(`${name}.bias`)], {
        group: apart ? channels : 1,
        dilations: [dilation],
      });
    };
    /** Between [lines × time, channels], which most of the work runs on, and [lines, channels, time]. */
    const byTime = (x: string, channels: number) =>
      op("Reshape", [op("Transpose", [x], { perm: [0, 2, 1] }), integers(-1, channels)]);
    const byChannel = (x: string, channels: number, lines: number) =>
      op("Transpose", [op("Reshape", [x, integers(lines, -1, channels)])], { perm: [0, 2, 1] });
    const convNext = (
      x: string,
      name: string,
      mixer: string,
      { lines, ...options }: { lines: number; dilation: number; causal: boolean },
    ) => {
      const [channels] = dims(`${name}.gamma`).slice(1) as [number];
      const mixed = conv(byChannel(x, channels, lines), `${name}.${mixer}`, {
        ...options,
        apart: true,
      });
      const wide = dense(norm(byTime(mixed, channels), name), `${name}.pwconv1`);
      const change = dense(op("Gelu", [wide]), `${name}.pwconv2`);
      return op("Add", [x, op("Mul", [change, weight(`${name}.gamma`, [channels])])]);
    };
    return {
      op,
      split,
      weight,
      dims,
      integers,
      numbers,
      model,
      dense,
      norm,
      conv,
      byTime,
      byChannel,
      convNext,
    };
  };

  const denoiser = () => {
    const net = graph("weights/vector_estimator.vector_estimator.");
    const { op, split, weight, dims, integers, numbers, dense, norm } = net;
    const field = "tts.ttl.vector_field.";
    const unguided = "tts.ttl.uncond_masker.";
    // Every step is made twice, with the text and the voice and without, to lean on the difference.
    const lines = 2;
    const GUIDANCE = 4;
    const ATTENTION_SCALE = 1 / 16;
    const TEXT_HEADS = 8;
    const STYLE_HEADS = 2;
    const [channels, latent] = dims(`${field}proj_in.net.weight`) as [number, number, number];
    const turns = weight(
      `${field}main_blocks.3.attn.theta`,
      dims(`${field}main_blocks.3.attn.theta`).slice(1),
    );

    const pair = (guided: string, plain: string, size: number) =>
      op("Reshape", [op("Concat", [guided, plain], { axis: 0 }), integers(-1, size)]);
    const heads = (x: string, count: number, size: number, perm = [0, 2, 1, 3]) =>
      op("Transpose", [op("Reshape", [x, integers(lines, -1, count, size / count)])], { perm });
    const attend = (query: string, key: string, value: string, size: number) => {
      const scores = op("Mul", [op("MatMul", [query, key]), numbers(ATTENTION_SCALE)]);
      const heard = op("MatMul", [op("Softmax", [scores], { axis: -1 }), value]);
      return op("Reshape", [op("Transpose", [heard], { perm: [0, 2, 1, 3] }), integers(-1, size)]);
    };
    // Text and speech are both laid from 0 to 1, so each place in one looks at its like in the other.
    const places = (input: string) => {
      const length = op("Shape", [input], { start: 2, end: 3 });
      const count = op("Range", [
        op("Squeeze", [integers(0)]),
        op("Squeeze", [length]),
        op("Squeeze", [integers(1)]),
      ]);
      const place = op("Div", [
        op("Cast", [count], { to: FLOAT }),
        op("Cast", [length], { to: FLOAT }),
      ]);
      const angle = op("Mul", [op("Unsqueeze", [place, integers(1)]), turns]);
      return { cos: op("Cos", [angle]), sin: op("Sin", [angle]) };
    };
    const rotate = (x: string, { cos, sin }: { cos: string; sin: string }) => {
      const [left, right] = split(2, "Split", [x], { axis: 3, num_outputs: 2 }) as [string, string];
      const times = (a: string, b: string) => op("Mul", [a, b]);
      const turned = op("Sub", [times(left, cos), times(right, sin)]);
      return op("Concat", [turned, op("Add", [times(left, sin), times(right, cos)])], { axis: 3 });
    };

    const progress = op("Div", [op("Mul", ["step", numbers(1000)]), "steps"]);
    const clock = `${field}time_encoder.mlp`;
    const waves = dims(`${clock}.0.linear.weight`)[1]! / 2;
    const pace = Array.from({ length: waves }, (_, wave) => 1e4 ** (-wave / (waves - 1)));
    const phase = op("Mul", [progress, numbers(...pace)]);
    const encoded = op("Concat", [op("Sin", [phase]), op("Cos", [phase])], { axis: 0 });
    const hidden = dense(op("Unsqueeze", [encoded, integers(0)]), `${clock}.0.linear`);
    const time = dense(op("Mish", [hidden]), `${clock}.2.linear`);

    const [, textSize] = dims(`${unguided}text_special_token`) as [number, number, number];
    const said = op("Transpose", ["text"], { perm: [0, 2, 1] });
    const unsaid = op("Expand", [
      weight(`${unguided}text_special_token`, [1, 1, textSize]),
      op("Shape", [said]),
    ]);
    const texts = pair(said, unsaid, textSize);
    const [, , styleSize] = dims("Expand_output_0") as [number, number, number];
    const styleKeys = pair(
      weight("Expand_output_0"),
      weight(`${unguided}style_key_special_token`),
      styleSize,
    );
    const styles = pair("style", weight(`${unguided}style_value_special_token`), styleSize);
    const speechPlaces = places("noise");
    const textPlaces = places("text");

    const noise = op("Transpose", ["noise"], { perm: [0, 2, 1] });
    let x = dense(pair(noise, noise, latent), `${field}proj_in.net`, { bias: false });
    const mix = (name: string, dilation = 1) => {
      x = net.convNext(x, field + name, "dwconv", { lines, dilation, causal: false });
    };
    const flipped = { flipped: true };
    for (const block of [0, 6, 12, 18].map(
      (first) => (offset: number) => `main_blocks.${first + offset}`,
    )) {
      for (const [index, dilation] of [1, 2, 4, 8].entries())
        mix(`${block(0)}.convnext.${index}`, dilation);
      x = op("Add", [x, dense(time, `${field}${block(1)}.linear.linear`, flipped)]);
      mix(`${block(2)}.convnext.0`);

      const reading = `${field}${block(3)}.attn`;
      const readers = (from: string, part: string, perm?: number[]) =>
        heads(dense(from, `${reading}.${part}.linear`, flipped), TEXT_HEADS, channels, perm);
      const words = op("Transpose", [rotate(readers(texts, "W_key"), textPlaces)], {
        perm: [0, 1, 3, 2],
      });
      const read = attend(
        rotate(readers(x, "W_query"), speechPlaces),
        words,
        readers(texts, "W_value"),
        channels,
      );
      x = norm(op("Add", [x, dense(read, `${reading}.out_fc.linear`, flipped)]), field + block(3));
      mix(`${block(4)}.convnext.0`);

      const styling = `${field}${block(5)}.attention`;
      const styled = (from: string, part: string) =>
        dense(from, `${styling}.${part}.linear`, flipped);
      const manner = attend(
        heads(styled(x, "W_query"), STYLE_HEADS, styleSize),
        heads(op("Tanh", [styled(styleKeys, "W_key")]), STYLE_HEADS, styleSize, [0, 2, 3, 1]),
        heads(styled(styles, "W_value"), STYLE_HEADS, styleSize),
        styleSize,
      );
      x = norm(op("Add", [x, styled(manner, "out_fc")]), field + block(5));
    }
    for (const index of [0, 1, 2, 3]) mix(`last_convnext.convnext.${index}`);

    const both = op("Reshape", [
      dense(x, `${field}proj_out.net`, { bias: false }),
      integers(lines, -1, latent),
    ]);
    const [guided, plain] = split(2, "Split", [both], { axis: 0, num_outputs: 2 }) as [
      string,
      string,
    ];
    const change = op("Sub", [
      op("Mul", [guided, numbers(GUIDANCE)]),
      op("Mul", [plain, numbers(GUIDANCE - 1)]),
    ]);
    const next = op("Add", [noise, op("Div", [change, "steps"])]);
    return net.model(
      {
        noise: [1, latent, "frames"],
        text: [1, textSize, "characters"],
        style: [1, dims("Expand_output_0")[1]!, styleSize],
        step: [1],
        steps: [1],
      },
      "speech",
      op("Transpose", [next], { perm: [0, 2, 1] }),
    );
  };

  const vocoder = () => {
    const net = graph("weights/vocoder.tts.");
    const { op, weight, dims, integers, dense } = net;
    const decoder = "ae.decoder.";
    const [channels, values] = dims(`${decoder}embed.net.weight`) as [number, number, number];
    const latent = weights.get(
      "weights/vector_estimator.vector_estimator.tts.ttl.vector_field.proj_out.net.weight",
    )!.dims[0]!;
    // Each frame of speech packs several frames of sound.
    const scaled = op("Div", ["speech", weight("ttl.normalizer.scale")]);
    const packed = op("Reshape", [scaled, integers(1, values, latent / values, -1)]);
    const unpacked = op("Transpose", [packed], { perm: [0, 1, 3, 2] });
    const sound = op("Add", [
      op("Mul", [op("Reshape", [unpacked, integers(1, values, -1)]), weight("ae.latent_std")]),
      weight("ae.latent_mean"),
    ]);
    let x = net.byTime(net.conv(sound, `${decoder}embed.net`), channels);
    for (const [index, dilation] of [1, 2, 4, 1, 2, 4, 1, 1, 1, 1].entries())
      x = net.convNext(x, `${decoder}convnext.${index}`, "dwconv.net", {
        lines: 1,
        dilation,
        causal: true,
      });
    const batchNorm = ["weight", "bias", "running_mean", "running_var"];
    x = op(
      "BatchNormalization",
      [x, ...batchNorm.map((name) => weight(`${decoder}final_norm.norm.${name}`))],
      { epsilon: 1e-5 },
    );
    const head = `${decoder}head.`;
    const wide = net.conv(net.byChannel(x, channels, 1), `${head}layer1.net`);
    const shaped = op("PRelu", [
      net.byTime(wide, dims(`${head}layer1.net.weight`)[0]!),
      weight(`${head}act.weight`),
    ]);
    const samples = dense(shaped, `${head}layer2`, { bias: false });
    return net.model(
      { speech: [1, latent, "frames"] },
      "sound",
      op("Reshape", [samples, integers(-1)]),
    );
  };

  return { denoiser: denoiser(), vocoder: vocoder() };
}
