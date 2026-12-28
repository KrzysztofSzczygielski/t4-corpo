import { expect, it, vi } from "vite-plus/test";
import {
  DEFAULT_READ_ALOUD_SETTINGS,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  EnvironmentId,
} from "@t3tools/contracts";
import { readAloudTapAtShown } from "@t3tools/shared/read-aloud";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { PrimaryConnectionTarget, type PreparedConnection } from "./connection/model.ts";
import {
  createEnvironmentReadAloud,
  createReadAloudController,
  createReadAloudWarmup,
  createTimedWords,
  readAloudButtonAction,
  type SpeechPlayback,
  type SpokenWord,
} from "./readAloud.ts";

function deferred<A>() {
  let resolve: (value: A) => void = () => {};
  const promise = new Promise<A>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("stops obsolete requests before they can play and owns only the newest message", async () => {
  const old = deferred<SpeechPlayback>();
  const started = deferred<void>();
  const finished = deferred<void>();
  const stop = vi.fn();
  const obsoletePlay = vi.fn(async () => {});
  const prepare = vi.fn(async (text: string) =>
    text === "first"
      ? old.promise
      : {
          play: async () => {
            started.resolve();
          },
          pause: () => {},
          stop,
          finished: finished.promise,
        },
  );
  const controller = createReadAloudController(prepare);
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" as const };
  const first = controller.start("1", "first", settings);
  const second = controller.start("2", "second", settings);
  await started.promise;
  old.resolve({ play: obsoletePlay, pause: () => {}, stop, finished: Promise.resolve() });
  await first;
  expect(obsoletePlay).not.toHaveBeenCalled();
  expect(controller.getSnapshot().id).toBe("2");
  finished.resolve();
  await second;
  expect(controller.getSnapshot().status).toBe("idle");
  expect(stop).toHaveBeenCalledTimes(2);
});

it("keeps the newest reply playing when an older reply's math finishes loading", async () => {
  const math = deferred<(tex: string) => string>();
  const started = deferred<void>();
  const heard: string[] = [];
  const controller = createReadAloudController(
    async (text) => {
      const finished = deferred<void>();
      return {
        play: async () => {
          heard.push(text);
          if (text === "Second reply.") started.resolve();
          else finished.resolve();
        },
        pause: () => {},
        stop: () => finished.resolve(),
        finished: finished.promise,
      };
    },
    undefined,
    (markdown) => (markdown.includes("$x$") ? math.promise : undefined),
  );
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" as const };
  const first = controller.start("1", "First formula: $x$.", settings);
  const second = controller.start("2", "Second reply.", settings);
  await started.promise;
  try {
    math.resolve((tex) => tex);
    await first;
    expect(controller.getSnapshot()).toMatchObject({ id: "2", status: "playing" });
    expect(heard).toEqual(["Second reply."]);
  } finally {
    controller.stop();
    await Promise.all([first, second]);
  }
});

it("pauses without recursive audio-focus callbacks and ignores failures after cancellation", async () => {
  const started = deferred<void>();
  const finished = deferred<void>();
  let controller: ReturnType<typeof createReadAloudController>;
  const pause = vi.fn(() => controller.pause());
  controller = createReadAloudController(async () => ({
    play: async () => {
      started.resolve();
    },
    pause,
    stop: () => finished.resolve(),
    finished: finished.promise,
  }));
  const run = controller.start("1", "reply", {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await started.promise;
  await controller.resume();
  controller.pause();
  expect(pause).toHaveBeenCalledTimes(1);
  expect(controller.getSnapshot().status).toBe("paused");
  controller.stop();
  await run;
  expect(controller.getSnapshot().status).toBe("idle");
});

it.each(["prepare", "play"])("keeps a pause requested during %s", async (phase) => {
  const preparing = deferred<void>();
  const playing = deferred<void>();
  const release = deferred<void>();
  const finished = deferred<void>();
  const pauseApplied = deferred<void>();
  const pause = vi.fn(() => pauseApplied.resolve());
  const play = vi.fn(async () => {
    playing.resolve();
    if (phase === "play") await release.promise;
  });
  const controller = createReadAloudController(async () => {
    preparing.resolve();
    if (phase === "prepare") await release.promise;
    return { play, pause, stop: () => finished.resolve(), finished: finished.promise };
  });
  const run = controller.start("1", "reply", {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await (phase === "prepare" ? preparing.promise : playing.promise);
  controller.pause();
  expect(controller.getSnapshot().status).toBe("paused");
  release.resolve();
  if (phase === "play") await pauseApplied.promise;
  await controller.resume();
  await playing.promise;
  controller.stop();
  await run;
});

it("keeps a pause and a speed change across chunk boundaries", async () => {
  const started = deferred<void>();
  const finished = deferred<void>();
  const nextPrepared = deferred<void>();
  const speeds: number[] = [];
  const prepare = vi.fn(async (_text: string, settings: { readonly speed: number }) => {
    speeds.push(settings.speed);
    if (prepare.mock.calls.length > 1) nextPrepared.resolve();
    return {
      play: async () => started.resolve(),
      pause: () => {},
      stop: () => {},
      finished: finished.promise,
      setSpeed: () => {},
    };
  });
  const controller = createReadAloudController(prepare);
  const run = controller.start("1", "word ".repeat(1000), {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await started.promise;
  await controller.resume();
  await controller.setSpeed(1.5);
  finished.resolve();
  controller.pause();
  await nextPrepared.promise;
  expect(controller.getSnapshot().status).toBe("paused");
  expect(speeds).toEqual([DEFAULT_READ_ALOUD_SETTINGS.speed, 1.5]);
  controller.stop();
  await run;
});

it("does not treat chunk disposal as a pause", async () => {
  const started = deferred<void>();
  const finished = deferred<void>();
  const nextPrepared = deferred<void>();
  let controller: ReturnType<typeof createReadAloudController>;
  const prepare = vi.fn(async () => {
    if (prepare.mock.calls.length > 1) nextPrepared.resolve();
    return {
      play: async () => started.resolve(),
      pause: () => {},
      stop: () => controller.pause(),
      finished: finished.promise,
    };
  });
  controller = createReadAloudController(prepare);
  const run = controller.start("1", "word ".repeat(1000), {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await started.promise;
  finished.resolve();
  await nextPrepared.promise;
  expect(controller.getSnapshot().status).toBe("loading");
  controller.stop();
  await run;
  expect(controller.getSnapshot().status).toBe("idle");
});

it("keeps a new pause while resume activates playback", async () => {
  const playing = deferred<void>();
  const resuming = deferred<void>();
  const activated = deferred<void>();
  const finished = deferred<void>();
  const play = vi.fn(async () => {
    if (play.mock.calls.length === 1) return;
    else {
      resuming.resolve();
      await activated.promise;
    }
  });
  const controller = createReadAloudController(async () => ({
    play,
    pause: () => {},
    stop: () => finished.resolve(),
    finished: finished.promise,
  }));
  const unsubscribe = controller.subscribe(() => {
    if (controller.getSnapshot().status === "playing") playing.resolve();
  });
  const run = controller.start("resume", "reply", {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await playing.promise;
  controller.pause();
  const resume = controller.resume();
  await resuming.promise;
  try {
    expect(controller.getSnapshot().status).toBe("loading");
    controller.pause();
    activated.resolve();
    await resume;
    expect(controller.getSnapshot().status).toBe("paused");
  } finally {
    activated.resolve();
    controller.stop();
    await resume;
    await run;
    unsubscribe();
  }
});

it("keeps a reading paused or resumed as it is when a speed change reads it again", async () => {
  const maths: Array<ReturnType<typeof deferred<(tex: string) => string>>> = [];
  const started = deferred<void>();
  const controller = createReadAloudController(
    async () => {
      const finished = deferred<void>();
      return {
        play: async () => started.resolve(),
        pause: () => {},
        stop: () => finished.resolve(),
        finished: finished.promise,
      };
    },
    undefined,
    () => {
      const math = deferred<(tex: string) => string>();
      maths.push(math);
      return math.promise;
    },
  );
  // The first status a restarted reading shows, published as it replaces the old reading.
  const restarted = () => {
    const status = deferred<string>();
    let released = false;
    const unsubscribe = controller.subscribe(() => {
      const next = controller.getSnapshot().status;
      if (next === "idle") released = true;
      else if (released) {
        unsubscribe();
        status.resolve(next);
      }
    });
    return status.promise;
  };
  const run = controller.start("1", "Formula $x$ here.", {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  maths[0]!.resolve((tex) => tex);
  await started.promise;
  controller.pause();

  const pausedRestart = restarted();
  const paused = controller.setSpeed(1.5);
  expect(await pausedRestart).toBe("paused");

  // A resume while the new reading gets its speech wins over the pause it started from.
  const resumed = controller.setSpeed(2);
  await controller.resume();
  await vi.waitFor(() => expect(controller.getSnapshot().status).toBe("playing"));
  // The same reply keeps the words it was started with.
  expect(maths).toHaveLength(1);
  controller.stop();
  await Promise.all([run, paused, resumed]);
});

it("warms each local model once per interval, and again after a failed request", async () => {
  let now = 0;
  const failed = deferred<void>();
  const warm = vi.fn(async (_environment: EnvironmentId, model: string) => {
    if (model === "broken") {
      failed.resolve();
      throw new Error("offline");
    }
  });
  const warmup = createReadAloudWarmup(warm, () => now);
  const environmentId = EnvironmentId.make("env");
  const local = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "local" as const, environmentId };
  warmup(local);
  warmup(local);
  warmup({ ...local, provider: "xai" });
  warmup({ ...local, environmentId: null });
  expect(warm.mock.calls).toEqual([[environmentId, local.model]]);
  now = 4 * 60_000;
  warmup(local);
  warmup({ ...local, model: "broken" });
  await failed.promise;
  await Promise.resolve();
  warmup({ ...local, model: "broken" });
  expect(warm.mock.calls.map(([, model]) => model)).toEqual([
    local.model,
    local.model,
    "broken",
    "broken",
  ]);
});

it("highlights the spoken word by its markdown range, across chunks, while highlighting is on", async () => {
  const markdown = `Intro **bold** words.\n\n${"filler ".repeat(520)}\n\nLast \`code\` part.`;
  const emit: Array<(word: SpokenWord | null) => void> = [];
  // The intro, the filler up to the limit, and the rest.
  const finished = [deferred<void>(), deferred<void>(), deferred<void>()];
  const playing = [deferred<void>(), deferred<void>(), deferred<void>()];
  const texts: string[] = [];
  const controller = createReadAloudController(async (text) => {
    const index = texts.push(text) - 1;
    return {
      play: async () => playing[index]?.resolve(),
      pause: () => {},
      stop: () => {},
      finished: finished[index]?.promise ?? Promise.resolve(),
      words: (listener) => {
        emit[index] = listener;
        return () => {
          // oxlint-disable-next-line typescript/no-array-delete -- unsubscribing must leave a hole at this index so later chunks keep theirs and the final filter(Boolean) counts live listeners
          delete emit[index];
        };
      },
    };
  });
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" as const };
  const run = controller.start("1", markdown, settings);
  await playing[0]?.promise;
  const bold = texts[0]!.indexOf("bold");
  emit[0]?.({ start: bold, end: bold + 4 });
  expect(controller.getHighlight()).toMatchObject({
    id: "1",
    word: { start: markdown.indexOf("bold"), end: markdown.indexOf("bold") + 4 },
    block: { start: 0, first: { text: "Intro" }, last: { text: "words." } },
  });
  finished[0]?.resolve();
  await playing[1]?.promise;
  expect(controller.getHighlight()).toBeNull();
  finished[1]?.resolve();
  await playing[2]?.promise;
  const code = texts[2]!.indexOf("code");
  emit[2]?.({ start: code, end: code + 4 });
  expect(controller.getHighlight()?.word).toMatchObject({
    start: markdown.indexOf("code"),
    cue: { text: "code", occurrence: 0 },
  });
  controller.stop();
  expect(controller.getHighlight()).toBeNull();
  expect(emit.filter(Boolean)).toHaveLength(0);
  await run;
});

it("marks the first sentence from the click, before any sound, and its words only once heard", async () => {
  const markdown = "First sentence. Second one.";
  const prepared = deferred<SpeechPlayback>();
  const finished = deferred<void>();
  let emit: ((word: SpokenWord | null) => void) | undefined;
  const playing = deferred<void>();
  const controller = createReadAloudController(() => prepared.promise);
  const run = controller.start("1", markdown, {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "local",
  });
  expect(controller.getSnapshot().status).toBe("loading");
  expect(controller.getHighlight()).toMatchObject({
    id: "1",
    spoken: false,
    sentence: { first: { text: "First" }, last: { text: "sentence." } },
  });
  prepared.resolve({
    play: async () => playing.resolve(),
    pause: () => {},
    stop: () => finished.resolve(),
    finished: finished.promise,
    words: (listener) => {
      emit = listener;
      return () => {};
    },
  });
  await playing.promise;
  emit?.({ start: 0, end: 5 });
  expect(controller.getHighlight()).toMatchObject({ spoken: true, word: { start: 0, end: 5 } });
  controller.stop();
  await run;
});

it("has only a local voice make the opening of a reply ahead", async () => {
  const makeAhead = vi.fn();
  const controller = createReadAloudController(
    async () => {
      throw new Error("Nothing is read.");
    },
    undefined,
    undefined,
    makeAhead,
  );
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "local" as const };
  await controller.makeAhead("A **bold** reply.\n\n```sh\nls\n```", settings);
  expect(makeAhead).toHaveBeenCalledExactlyOnceWith("A bold reply.", settings);
  // Cloud voices charge for what they make, heard or not.
  await controller.makeAhead("Another reply.", { ...settings, provider: "openrouter" });
  await controller.makeAhead("Another reply.", { ...settings, provider: "system" });
  expect(makeAhead).toHaveBeenCalledTimes(1);
  expect(controller.getSnapshot().status).toBe("idle");
});

it("asks an environment again for its voices, and for the same opening, only after a few minutes", async () => {
  const environmentId = EnvironmentId.make("speech");
  const httpBaseUrl = "https://environment.example.test";
  const socketUrl = "wss://environment.example.test";
  const prepared: PreparedConnection = {
    environmentId,
    label: "Speech",
    httpBaseUrl,
    socketUrl,
    httpAuthorization: null,
    target: new PrimaryConnectionTarget({
      environmentId,
      label: "Speech",
      httpBaseUrl,
      wsBaseUrl: socketUrl,
    }),
  };
  let time = 0;
  let error: string | undefined;
  const asked: string[] = [];
  const running: Promise<unknown>[] = [];
  const client = HttpClient.make((request) => {
    const path = new URL(request.url).pathname.replace("/api/voice/synthesis/local/", "");
    asked.push(path);
    const catalog = { ...EMPTY_SPEECH_SYNTHESIS_CATALOG, defaultModel: "voice" };
    const answer =
      path === "prepare"
        ? new Response(null, { status: 204 })
        : Response.json(
            path === "stream" ? { token: "stream" } : { ...catalog, ...(error ? { error } : {}) },
          );
    return Effect.succeed(HttpClientResponse.fromWeb(request, answer));
  });
  const environment = createEnvironmentReadAloud({
    connection: () => prepared,
    run: (effect) => {
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- Clients hand this controller a runner of promises, as here.
      const done = Effect.runPromise(
        effect.pipe(Effect.provideService(HttpClient.HttpClient, client)),
      );
      running.push(done);
      return done;
    },
    now: () => time,
  });
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "local" as const, environmentId };
  const read = () => environment.start("Hello.", settings, new AbortController().signal, undefined);
  const requests = async (act: () => unknown) => {
    await act();
    await Promise.all(running.splice(0));
    return asked.splice(0).toSorted();
  };

  expect(await requests(() => environment.makeAhead("Hello.", settings))).toEqual([
    "models",
    "prepare",
  ]);
  expect(await requests(() => environment.makeAhead("Hello.", settings))).toEqual([]);
  expect(await requests(read)).toEqual(["stream"]);
  expect(await requests(() => environment.makeAhead("Another.", settings))).toEqual(["prepare"]);

  time = 5 * 60_000;
  expect(await requests(() => environment.makeAhead("Another.", settings))).toEqual([
    "models",
    "prepare",
  ]);

  // A list that says why nothing can be read is asked for again as soon as someone tries.
  time = 10 * 60_000;
  error = "No voice is installed.";
  await expect(read()).rejects.toThrow(error);
  expect(asked.splice(0)).toEqual(["models"]);
  error = undefined;
  expect(await requests(read)).toEqual(["models", "stream"]);
});

it("starts at the block a user picks, keeps its markdown offsets, and ignores a place after the last block", async () => {
  const markdown = "First paragraph.\n\nSecond **bold** one.\n\n```sh\nls\n```";
  const texts: string[] = [];
  let emit: ((word: SpokenWord | null) => void) | undefined;
  const playing = deferred<void>();
  const finished = deferred<void>();
  const controller = createReadAloudController(async (text) => {
    texts.push(text);
    return {
      play: async () => playing.resolve(),
      pause: () => {},
      stop: () => finished.resolve(),
      finished: finished.promise,
      words: (listener) => {
        emit = listener;
        return () => {
          emit = undefined;
        };
      },
    };
  });
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" as const };
  const run = controller.start("1", markdown, settings, markdown.indexOf("bold"));
  await playing.promise;
  expect(texts).toEqual(["Second bold one."]);
  emit?.({ start: 7, end: 11 });
  expect(controller.getHighlight()).toMatchObject({
    word: { start: markdown.indexOf("bold"), end: markdown.indexOf("bold") + 4 },
    block: { start: markdown.indexOf("Second"), first: { text: "Second" } },
  });

  // Only the reply being read jumps, and a skipped code block holds nothing to read.
  expect(controller.isReading("1")).toBe(true);
  expect(controller.jump("2", 0)).toBeNull();
  await controller.jump("1", markdown.indexOf("ls"));
  expect(texts).toHaveLength(1);
  expect(controller.getSnapshot()).toMatchObject({ id: "1", status: "playing" });

  // A jump reads the same reply again with the same settings, from the block picked.
  const jumped = controller.jump("1", 0);
  await run;
  await vi.waitFor(() =>
    expect(texts).toEqual(["Second bold one.", "First paragraph.\nSecond bold one."]),
  );
  controller.stop();
  await jumped;
  expect(controller.isReading("1")).toBe(false);
  expect(controller.jump("1", 0)).toBeNull();
});

it("seeks to a picked word in the audio when its time is known, else reads from that word", async () => {
  const markdown = "First paragraph here.\n\nSecond **bold** one.";
  const texts: string[] = [];
  const froms: Array<number | undefined> = [];
  const seeks: number[] = [];
  const speeds: number[] = [];
  let seekable = true;
  const prepared: Array<ReturnType<typeof deferred<void>>> = [];
  const controller = createReadAloudController(async (text, _settings, _signal, from) => {
    texts.push(text);
    froms.push(from);
    const finished = deferred<void>();
    prepared.push(finished);
    return {
      play: async () => {},
      pause: () => {},
      stop: () => finished.resolve(),
      finished: finished.promise,
      seek: (at) => {
        seeks.push(at);
        return seekable;
      },
      setSpeed: (speed) => speeds.push(speed),
    };
  });
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "local" as const };
  void controller.start("1", markdown, settings);
  await vi.waitFor(() => expect(controller.getSnapshot().status).toBe("playing"));
  expect(controller.seek("2", 0)).toBeNull();

  // "bold" sits at offset 29 of the spoken text "First paragraph here.\nSecond bold one."
  await controller.seek("1", markdown.indexOf("old"));
  expect(seeks).toEqual(["First paragraph here.\nSecond ".length]);
  expect(texts).toHaveLength(1);

  // A word whose time has not arrived is read again: from its sentence's start for context, with
  // the audio starting at the word itself.
  seekable = false;
  void controller.seek("1", markdown.indexOf("one"));
  await vi.waitFor(() => expect(texts).toEqual([texts[0], "Second bold one."]));
  expect(froms).toEqual([undefined, "Second bold ".length]);

  // The lead-in is not in that audio, so a word in it is read again rather than sought.
  seekable = true;
  seeks.length = 0;
  void controller.seek("1", markdown.indexOf("Second"));
  await vi.waitFor(() => expect(texts).toHaveLength(3));
  expect(seeks).toEqual([]);
  expect(froms[2]).toBeUndefined();

  // Speed changes go to the player, and later readings keep them.
  await controller.setSpeed(1.25);
  expect(speeds).toEqual([1.25]);
  controller.stop();
  expect(controller.setSpeed(1.5)).toBeNull();

  // A tap in unspaced Chinese or Japanese reads from the tapped word's sentence, not the paragraph.
  seekable = false;
  for (const [cjk, tapped, sentence] of [
    ["测试通过了。现在可以合并。", "合并", "现在可以合并。"],
    ["「成功！」次に進みます。", "進み", "次に進みます。"],
    ["「『成功！』」次に進みます。", "進み", "次に進みます。"],
    ['"成功！""次に進みます。"', "進み", '"次に進みます。"'],
  ] as const) {
    void controller.start(cjk, cjk, settings);
    await vi.waitFor(() => expect(controller.getSnapshot().status).toBe("playing"));
    const from = readAloudTapAtShown(cjk, cjk, cjk.indexOf(tapped))?.from;
    void controller.seek(cjk, from ?? -1);
    await vi.waitFor(() => expect(texts.at(-1)).toBe(sentence));
    controller.stop();
  }
});

it("steps between sentences, keeps a pause, and counts quick steps from where the last one went", async () => {
  const markdown =
    "One is short. Two is np. a somewhat longer sentence to read.\n\n- Three.\n- Four.";
  const texts: string[] = [];
  const seeks: number[] = [];
  let seekable = true;
  let say: (word: SpokenWord | null) => void = () => {};
  const controller = createReadAloudController(async (text) => {
    texts.push(text);
    const finished = deferred<void>();
    return {
      play: async () => {},
      pause: () => {},
      stop: () => finished.resolve(),
      finished: finished.promise,
      words: (listener) => {
        say = listener;
        return () => {};
      },
      seek: (at) => {
        if (seekable) seeks.push(at);
        return seekable;
      },
    };
  });
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "local" as const };
  expect(controller.step("next")).toBeNull();
  void controller.start("1", markdown, settings);
  await vi.waitFor(() => expect(controller.getSnapshot().status).toBe("playing"));
  const spoken = texts[0]!;
  const at = (word: string) => ({
    start: spoken.indexOf(word),
    end: spoken.indexOf(word) + word.length,
  });
  const shown = () => {
    const word = controller.getHighlight()?.word;
    return word && markdown.slice(word.start, word.end);
  };

  say(at("One"));
  void controller.step("next");
  expect(seeks).toEqual([at("Two").start]);
  expect(shown()).toBe("Two");
  // The sound still on its way out does not pull the light back, nor count for the next step.
  say(at("short."));
  expect(shown()).toBe("Two");
  void controller.step("next");
  expect(seeks.at(-1)).toBe(at("Three").start);
  void controller.step("back");
  expect(seeks.at(-1)).toBe(at("Two").start);

  // Well into a sentence, back repeats it first.
  say(at("Two"));
  say(at("read."));
  void controller.step("back");
  expect(seeks.at(-1)).toBe(at("Two").start);
  void controller.step("back");
  void controller.step("back");
  expect(seeks.at(-1)).toBe(0);

  // A sentence whose time has not arrived is read again from there, still paused.
  controller.pause();
  seekable = false;
  void controller.step("next");
  await vi.waitFor(() => expect(texts).toHaveLength(2));
  expect(texts[1]).toBe(spoken.slice(at("Two").start));
  expect(controller.getSnapshot().status).toBe("paused");
  expect(shown()).toBe("Two");

  // The last sentence has none after it.
  void controller.step("next");
  await vi.waitFor(() => expect(texts).toHaveLength(3));
  void controller.step("next");
  await vi.waitFor(() => expect(texts).toHaveLength(4));
  expect(texts[3]).toBe("Four.");
  expect(controller.step("next")).toBeNull();
  expect(controller.getSnapshot()).toMatchObject({ id: "1", status: "paused" });
  controller.stop();
});

it("reads a speed change made while speech is prepared from where that speech starts", async () => {
  const calls: Array<{ text: string; speed: number; from: number | undefined }> = [];
  const prepared: Array<ReturnType<typeof deferred<SpeechPlayback>>> = [];
  const controller = createReadAloudController((text, settings, _signal, from) => {
    calls.push({ text, speed: settings.speed, from });
    const ready = deferred<SpeechPlayback>();
    prepared.push(ready);
    return ready.promise;
  });
  let emit: ((word: SpokenWord | null) => void) | undefined;
  const play = (index: number) => {
    const finished = deferred<void>();
    prepared[index]!.resolve({
      play: async () => {},
      pause: () => {},
      stop: () => finished.resolve(),
      finished: finished.promise,
      words: (listener) => {
        emit = listener;
        return () => {};
      },
    });
  };
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "local" as const };
  const runs: Array<Promise<void> | null> = [];
  const first = "The first reply reads on for a good while before it stops.";
  runs.push(controller.start("1", first, settings));
  play(0);
  await vi.waitFor(() => expect(controller.getSnapshot().status).toBe("playing"));
  emit?.({ start: first.indexOf("before"), end: first.indexOf("before") + 6 });
  controller.stop();

  // A shorter reply than where the last one stopped still restarts at the new speed.
  const second = "Short one.\n\nSecond part.";
  runs.push(controller.start("2", second, settings));
  expect(controller.getSnapshot().status).toBe("loading");
  runs.push(controller.setSpeed(1.25));
  await vi.waitFor(() => expect(calls).toHaveLength(3));
  expect(calls[2]).toEqual({ text: "Short one.\nSecond part.", speed: 1.25, from: undefined });

  // A jump keeps its place when the speed changes before its speech is ready.
  play(2);
  await vi.waitFor(() => expect(controller.getSnapshot().status).toBe("playing"));
  runs.push(controller.jump("2", second.indexOf("Second")));
  await vi.waitFor(() => expect(calls).toHaveLength(4));
  runs.push(controller.setSpeed(1.5));
  await vi.waitFor(() => expect(calls).toHaveLength(5));
  expect(calls[4]).toEqual({ text: "Second part.", speed: 1.5, from: undefined });
  controller.stop();
  prepared.forEach((_, index) => play(index));
  await Promise.all(runs);
});

it("follows the environment's word timings on the audio clock and estimates them when there are none", async () => {
  vi.useFakeTimers();
  try {
    const requestedLevels: Array<number | undefined> = [];
    let seconds = 0;
    const clock = () => ({ seconds, rate: 2, playing: true });
    const words = [
      { start: 0, end: 3, startSeconds: 0, endSeconds: 1 },
      { start: 4, end: 7, startSeconds: 1, endSeconds: 2 },
    ];
    const provider = createTimedWords({
      text: "one two",
      load: async (_after, levelsAfter) => {
        requestedLevels.push(levelsAfter);
        return { words, done: true };
      },
      clock,
      levels: true,
    });
    const heard: Array<SpokenWord | null> = [];
    provider.subscribe((word) => heard.push(word));
    await vi.advanceTimersByTimeAsync(0);
    expect(heard).toEqual([{ start: 0, end: 3 }]);
    seconds = 1;
    // At 2× the next word starts after half a second of wall time, less a little slack.
    await vi.advanceTimersByTimeAsync(469);
    expect(heard).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(heard).toEqual([
      { start: 0, end: 3 },
      { start: 4, end: 7 },
    ]);
    // A seek that lands a few milliseconds short of a word, as MP3 seeks do, is on that word.
    seconds = 0.5;
    provider.refresh();
    seconds = 0.98;
    provider.refresh();
    expect(heard.at(-1)).toEqual({ start: 4, end: 7 });
    expect(provider.secondsAt(5)).toBe(1);
    provider.stop();

    // One timing spans unspaced Chinese sentences; seeking into the second reads again instead.
    const cjk = "测试通过了。现在可以合并。";
    const unspaced = createTimedWords({
      text: cjk,
      load: async () => ({
        words: [{ start: 0, end: cjk.length, startSeconds: 0, endSeconds: 3 }],
        done: true,
      }),
      clock,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(unspaced.secondsAt(0)).toBe(0);
    const tapped = readAloudTapAtShown(cjk, cjk, cjk.indexOf("合并"))?.from ?? -1;
    expect(unspaced.secondsAt(tapped)).toBeUndefined();
    unspaced.stop();

    seconds = 2.5;
    const estimated = createTimedWords({
      text: "one two three.",
      load: async (_after, levelsAfter) => {
        requestedLevels.push(levelsAfter);
        return { words: [], done: true, durationSeconds: 3 };
      },
      clock,
    });
    const guessed: Array<SpokenWord | null> = [];
    estimated.subscribe((word) => guessed.push(word));
    await vi.advanceTimersByTimeAsync(0);
    expect(requestedLevels).toEqual([0, undefined]);
    expect(guessed).toEqual([{ start: 8, end: 14 }]);
    // Estimated times only highlight; a seek reads again from the word instead of guessing.
    expect(estimated.secondsAt(4)).toBeUndefined();
    estimated.stop();
  } finally {
    vi.useRealTimers();
  }
});

it("lights a word too short to see together with the next one, at the speed it is heard", async () => {
  vi.useFakeTimers();
  try {
    const text = "towar w hurtowni. A tak";
    const times = [0, 0.5, 0.65, 1.4, 1.55];
    const words = [...text.matchAll(/\S+/g)].map((match, index) => ({
      start: match.index,
      end: match.index + match[0].length,
      startSeconds: times[index]!,
      endSeconds: times[index + 1] ?? 2,
    }));
    for (const [rate, expected] of [
      [1, ["towar", "w", "hurtowni.", "A", "tak"]],
      [2, ["towar", "w hurtowni.", "A tak"]],
    ] as const) {
      let seconds = 0;
      const timed = createTimedWords({
        text,
        load: async () => ({ words, done: true }),
        clock: () => ({ seconds, rate, playing: false }),
      });
      const heard: string[] = [];
      timed.subscribe((word) => {
        if (word) heard.push(text.slice(word.start, word.end));
      });
      await vi.advanceTimersByTimeAsync(0);
      for (; seconds < 2; seconds += 0.01) timed.refresh();
      expect(heard).toEqual(expected);
      timed.stop();
    }
  } finally {
    vi.useRealTimers();
  }
});

it("toggles a reply's reading: read, cancel while speech is made, stop, and resume", async () => {
  let made = deferred<void>();
  const play = vi.fn(async () => {});
  const controller = createReadAloudController(async () => {
    await made.promise;
    const finished = deferred<void>();
    return { play, pause: () => {}, stop: () => finished.resolve(), finished: finished.promise };
  });
  const until = (status: string) =>
    new Promise<void>((resolve) => {
      if (controller.getSnapshot().status === status) return resolve();
      const unsubscribe = controller.subscribe(() => {
        if (controller.getSnapshot().status !== status) return;
        unsubscribe();
        resolve();
      });
    });
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" as const };
  expect(readAloudButtonAction(controller.getSnapshot(), "1")).toBe("read");
  const reading = controller.toggle("1", "reply", settings);
  await until("loading");
  expect(readAloudButtonAction(controller.getSnapshot(), "1")).toBe("cancel");
  expect(readAloudButtonAction(controller.getSnapshot(), "2")).toBe("read");
  await controller.toggle("1", "reply", settings);
  expect(controller.getSnapshot().status).toBe("idle");
  made.resolve();
  await reading;
  expect(play).not.toHaveBeenCalled();

  made = deferred<void>();
  made.resolve();
  void controller.toggle("1", "reply", settings);
  await until("playing");
  expect(readAloudButtonAction(controller.getSnapshot(), "1")).toBe("stop");
  controller.pause();
  expect(readAloudButtonAction(controller.getSnapshot(), "1")).toBe("resume");
  await controller.toggle("1", "reply", settings);
  expect(controller.getSnapshot().status).toBe("playing");
  await controller.toggle("1", "reply", settings);
  expect(controller.getSnapshot().status).toBe("idle");
});

/** A controller whose replies play until `finish`, with the texts it played and what it pauses. */
function automaticReading() {
  const settings = {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system" as "system" | "off",
    automatic: true,
  };
  const heard: string[] = [];
  let playing = deferred<void>();
  const controller = createReadAloudController(
    async (text) => {
      if (text === "Broken.") throw new Error("No voice");
      const finished = deferred<void>();
      return {
        play: async () => {
          heard.push(text);
          playing = finished;
        },
        pause: () => {},
        stop: () => finished.resolve(),
        finished: finished.promise,
      };
    },
    undefined,
    (markdown) => (markdown.includes("$x$") ? Promise.resolve((tex: string) => tex) : undefined),
  );
  const status = () => {
    const { id, status } = controller.getSnapshot();
    return id === null ? status : `${id} ${status}`;
  };
  return {
    controller,
    settings,
    heard,
    status,
    comes: (id: string, text: string) => controller.readNext(id, text, () => settings),
    finish: async () => {
      playing.resolve();
      await vi.waitFor(() => expect(status()).not.toContain("loading"));
    },
  };
}

it("reads replies that come by themselves in turn, and none after a stop or a failure", async () => {
  const { controller, settings, heard, status, comes, finish } = automaticReading();
  const all = [
    comes("a:1", "Formula $x$."),
    comes("a:2", "Second."),
    comes("a:3", "Third."),
    comes("a:4", "Fourth."),
  ];
  await vi.waitFor(() => expect(status()).toBe("a:1 playing"));
  await finish();
  await vi.waitFor(() => expect(status()).toBe("a:2 playing"));
  expect(controller.isUnasked("a:2")).toBe(true);
  // Asked for by hand, the third is read now, and not again when its turn comes.
  void controller.start("a:3", "Third.", settings);
  await vi.waitFor(() => expect(status()).toBe("a:3 playing"));
  expect(controller.isUnasked("a:3")).toBe(false);
  await finish();
  await vi.waitFor(() => expect(status()).toBe("a:4 playing"));
  void comes("a:5", "Fifth.");
  controller.stop();
  await Promise.all(all);
  expect(status()).toBe("idle");
  expect(controller.isReadOut()).toBe(false);

  const failing = [comes("a:6", "Broken."), comes("a:7", "Seventh.")];
  await Promise.all(failing);
  expect(controller.getSnapshot()).toEqual({ id: "a:6", status: "error", error: "No voice" });

  // Turned off while one waits for its turn, that one stays unread.
  void comes("a:8", "Eighth.");
  const last = comes("a:9", "Ninth.");
  await vi.waitFor(() => expect(status()).toBe("a:8 playing"));
  settings.automatic = false;
  await finish();
  await last;
  // Neither is one that comes while no voice is chosen, or that says nothing.
  Object.assign(settings, { automatic: true, provider: "off" });
  await comes("a:10", "Tenth.");
  settings.provider = "system";
  await comes("a:11", " \n");
  expect(heard).toEqual(["Formula x.", "Second.", "Third.", "Fourth.", "Eighth."]);
});

it("reads nothing while someone speaks, and then the newest reply instead of the one they spoke over", async () => {
  const { controller, heard, status, comes, finish } = automaticReading();
  void comes("a:1", "First.");
  await vi.waitFor(() => expect(status()).toBe("a:1 playing"));
  controller.setQuiet(true);
  expect(status()).toBe("a:1 paused");
  void comes("a:2", "Second.");
  await Promise.resolve();
  expect(status()).toBe("a:1 paused");
  controller.setQuiet(false);
  await vi.waitFor(() => expect(status()).toBe("a:2 playing"));

  // Paused by hand, a reading keeps its place until it is resumed and over.
  controller.pause();
  void comes("a:3", "Third.");
  controller.setQuiet(true);
  controller.setQuiet(false);
  expect(status()).toBe("a:2 paused");
  await controller.resume();
  await finish();
  await vi.waitFor(() => expect(status()).toBe("a:3 playing"));

  // A thread that is left takes its replies along, and only its own.
  void comes("b:4", "Fourth.");
  void comes("a:5", "Fifth.");
  controller.leave((id) => id.startsWith("a:"));
  await vi.waitFor(() => expect(status()).toBe("b:4 playing"));
  await finish();
  await vi.waitFor(() => expect(status()).toBe("idle"));
  expect(controller.isReadOut()).toBe(true);
  expect(heard).toEqual(["First.", "Second.", "Second.", "Third.", "Fourth."]);
});
