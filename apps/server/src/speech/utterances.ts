// Both factories are self-contained because the native worker embeds them in Node, Electron and SEA.

type HeardWord = { readonly text: string; readonly t0Ms: number };

type SpeechEvent =
  /** The next stretch of the utterance being said. */
  | { readonly kind: "live"; readonly pcm: Float32Array }
  /** An utterance that ended, whole, after `leadMs` of silence. One that is `cut` may stop in a word. */
  | { readonly kind: "utterance"; readonly pcm: Float32Array; readonly cut: boolean }
  /** What follows belongs to the place of the oldest `move` not yet reported. */
  | { readonly kind: "moved" };

/** Cuts scored audio into utterances, which end at a pause or when their words' place changes. */
export function createSpeechUtterances(config: {
  readonly frameSamples: number;
  readonly leadMs: number;
}) {
  const frame = config.frameSamples;
  const frames = (ms: number) => Math.ceil((ms * 16) / frame);
  const onset = frames(60);
  const prefill = frames(450);
  const pause = frames(450);
  let blocks: { readonly start: number; readonly pcm: Float32Array }[] = [];
  let samples = 0;
  let scored = 0;
  let voicedRun = 0;
  // Frames of the utterance being heard: where its audio starts, its first and its last sound.
  // `first` is -1 between utterances.
  let first = -1;
  let speech = 0;
  let last = 0;
  let given = 0;
  // Speech an earlier utterance holds is never heard again.
  let free = 0;
  const moves: number[] = [];
  const events: SpeechEvent[] = [];

  const read = (from: number, to: number) => {
    const output = new Float32Array(Math.max(0, to - from));
    for (const block of blocks) {
      const left = Math.max(from, block.start);
      const right = Math.min(to, block.start + block.pcm.length);
      if (left < right)
        output.set(block.pcm.subarray(left - block.start, right - block.start), left - from);
    }
    return output;
  };
  const give = () => {
    const to = Math.min(samples, scored * frame);
    if (to > given) events.push({ kind: "live", pcm: read(given, to) });
    given = to;
  };
  const end = () => {
    give();
    const from = Math.max(first, speech - frames(config.leadMs)) * frame;
    const to = (last + 1 + frames(250)) * frame;
    events.push({ kind: "utterance", pcm: read(from, Math.min(samples, to)), cut: samples < to });
    free = last + 1;
    first = -1;
    voicedRun = 0;
  };
  // Someone who moves the caret and speaks at once has begun a word before the click arrives.
  const interrupted = () => first >= 0 && moves.length > 0 && speech < moves[0]! - frames(250);
  const settleMoves = () => {
    while (moves.length > 0 && !interrupted()) {
      moves.shift();
      events.push({ kind: "moved" });
    }
  };

  return {
    /** Adds audio with the speech probability of every frame it completes. */
    add(pcm: Float32Array, probabilities: readonly number[]): SpeechEvent[] {
      if (pcm.length) blocks.push({ start: samples, pcm });
      samples += pcm.length;
      for (const probability of probabilities) {
        const at = scored++;
        const voiced = probability > 0.3;
        if (first >= 0) {
          if (voiced) last = at;
        } else {
          voicedRun = voiced ? voicedRun + 1 : 0;
          if (voicedRun >= onset) {
            speech = at - voicedRun + 1;
            first = Math.max(free, at - prefill);
            given = first * frame;
            last = at;
          }
        }
        // A word being said when the place changed is heard out, within reason.
        const over = interrupted() && (!voiced || at - moves[0]! >= frames(500));
        if (first >= 0 && (over || at - last >= pause)) end();
        settleMoves();
      }
      if (first >= 0) give();
      const keep = (first < 0 ? Math.max(0, scored - prefill - onset) : first) * frame;
      blocks = blocks.filter((block) => block.start + block.pcm.length > keep);
      return events.splice(0);
    },
    /** The words said from now on go somewhere else. */
    move() {
      moves.push(scored);
    },
    /** Ends the utterance being heard, even one too short to have been noticed yet. */
    flush(): SpeechEvent[] {
      if (first < 0 && voicedRun > 0) {
        speech = scored - voicedRun;
        first = Math.max(free, speech - prefill);
        given = first * frame;
        last = scored - 1;
      }
      settleMoves();
      if (first >= 0) end();
      settleMoves();
      return events.splice(0);
    },
  };
}

/**
 * Writes down finished utterances. Each is heard once more, whole, after the end of the one before
 * it: that tells a pause inside a sentence from one between two. Words said into the middle of a
 * sentence are heard after the words in front of them, when those were said in this recording too.
 */
export function createSpeechTranscript(
  run: (pcm: Float32Array) => Promise<readonly HeardWord[]>,
  config: {
    readonly leadMs: number;
    /** Hearing a longer utterance again would hold up the words after it. */
    readonly longestMs: number;
  },
) {
  const SENTENCE_END = /[.!?…]+["”»')\]]*$/u;
  const PUNCTUATION = /[\p{P}\p{S}]+$/u;
  const contextMs = 3_000;
  const rememberedMs = 120_000;
  const bare = (word: string) => word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const bareWords = (words: string) => words.split(/\s+/).map(bare).filter(Boolean);
  const written = (words: readonly HeardWord[]) => words.map((word) => word.text.trim()).join(" ");
  let text = "";
  let before = "";
  let startsWithName: boolean | undefined;
  let context: Float32Array | undefined;
  // What was heard again in this recording, the newest last.
  let past: { readonly pcm: Float32Array; readonly words: readonly HeardWord[] }[] = [];

  const join = (left: Float32Array, right: Float32Array) => {
    const output = new Float32Array(left.length + right.length);
    output.set(left);
    output.set(right, left.length);
    return output;
  };
  /**
   * Speech that stops in a word makes the model go on with words that nobody said. In silence after
   * it they come later than any real one, of which a short one is given a time up to 200 ms late.
   */
  const hearCut = async (pcm: Float32Array) =>
    (await run(join(pcm, new Float32Array(640 * 16)))).filter(
      (word) => word.t0Ms < pcm.length / 16 + 240,
    );
  /** The quietest moment between two times, so that a cut there falls between words. */
  const quietest = (pcm: Float32Array, fromMs: number, toMs: number) => {
    let found = Math.max(0, Math.min(pcm.length, Math.round((fromMs + toMs) * 8)));
    let least = Infinity;
    const until = Math.min(pcm.length - 480, toMs * 16);
    for (let at = Math.max(0, Math.round(fromMs * 16)); at < until; at += 80) {
      let energy = 0;
      for (let i = at; i < at + 480; i++) energy += pcm[i]! * pcm[i]!;
      if (energy < least) {
        least = energy;
        found = at + 240;
      }
    }
    return found;
  };
  /** The last `contextMs` of `pcm`. */
  const ending = (pcm: Float32Array) => {
    const beyond = pcm.length / 16 - contextMs;
    return beyond > 0 ? pcm.slice(quietest(pcm, beyond - 250, beyond + 250)) : pcm;
  };
  /**
   * The sound of the words in front of the place, up to the last of them. Words not said in this
   * recording leave the start of another sentence, which the new words can follow as well.
   */
  const recall = () => {
    const wanted = bareWords(before);
    let same = 0;
    let heard = past.at(-1)!;
    let at = Math.max(
      0,
      heard.words.findLastIndex((word) => word.t0Ms < config.leadMs + 1_200),
    );
    for (const candidate of past.toReversed()) {
      for (let last = candidate.words.length - 1; last >= 0; last--) {
        let count = 0;
        while (
          count < wanted.length &&
          count <= last &&
          bare(candidate.words[last - count]!.text) === wanted.at(-1 - count)
        )
          count++;
        if (count > same) {
          same = count;
          heard = candidate;
          at = last;
        }
      }
    }
    const next = heard.words[at + 1];
    // A word starts some 250 ms before the time it is given. Its first sound must stay out: it
    // would become part of the new word, while the end of a short word before it is no loss.
    const end = next ? (next.t0Ms - 330) * 16 : heard.pcm.length - 3_200;
    return { pcm: ending(heard.pcm.subarray(0, end)), last: bare(heard.words[at]!.text) };
  };
  /** Rewrites the end of `text` now that the words after it are known. */
  const mend = (reheard: string) => {
    const kept = text.split(" ");
    const tail = kept.pop()!;
    // Heard with less before it, a sentence that ended keeps the mark it already has.
    const marked = SENTENCE_END.test(reheard) && SENTENCE_END.test(tail) ? tail : reheard;
    // A word the pause cut in two is whole now.
    const word = bare(tail) && bare(reheard).startsWith(bare(tail)) ? reheard : tail;
    kept.push(word.replace(PUNCTUATION, "") + (marked.match(PUNCTUATION)?.[0] ?? ""));
    text = kept.join(" ");
  };
  const remember = (pcm: Float32Array, words: readonly HeardWord[]) => {
    if (words.length) past.push({ pcm, words });
    let kept = 0;
    past = past
      .toReversed()
      .filter((heard) => (kept += heard.pcm.length / 16) <= rememberedMs)
      .toReversed();
  };
  const isLong = (spoken: Float32Array) => spoken.length > config.longestMs * 16;
  /** Everything said for the current place; a name keeps its capital wherever it is put. */
  const passage = () => ({ text, ...(startsWithName === undefined ? {} : { startsWithName }) });

  return {
    passage,
    isLong,
    /** `live` is what was understood while the utterance was being said. */
    async add(spoken: Float32Array, live: string, cut = false) {
      const long = isLong(spoken);
      const hear = cut && !long ? hearCut : run;
      const inside = !text && before !== "";
      let said = long ? live.trim() : "";
      const lead = inside
        ? past.length > 0 && recall()
        : context && text !== "" && { pcm: context, last: undefined };
      if (lead) {
        const gap = inside ? 100 : config.leadMs;
        const start = spoken.subarray(
          (config.leadMs - gap) * 16,
          long ? quietest(spoken, contextMs - 250, contextMs + 250) : undefined,
        );
        const words = await hear(join(lead.pcm, start));
        const seam = lead.pcm.length / 16 + (inside ? gap + 80 : gap - 50);
        let split = words.findIndex((word) => word.t0Ms >= seam);
        // Without a pause a short word can be given a time after the new ones started.
        const last = words.findLastIndex(
          (word) => bare(word.text) === lead.last && word.t0Ms < seam + 200,
        );
        if (split >= 0) split = Math.max(split, last + 1);
        const heard = split < 0 ? [] : words.slice(split);
        const expected = bareWords(live).length;
        if (split > 0 && heard.length && (long || heard.length >= Math.ceil(expected * 0.6))) {
          const previous = words[split - 1]!.text.trim();
          const first = heard[0]!.text.trim();
          const capital = /^\p{Lu}/u.test(first);
          if (!inside) mend(previous);
          else if (!capital || !SENTENCE_END.test(previous)) startsWithName = capital;
          if (!long) {
            said = written(heard);
            const offset = lead.pcm.length / 16 + gap - config.leadMs;
            remember(
              spoken,
              heard.map((word) => ({ text: word.text, t0Ms: word.t0Ms - offset })),
            );
          } else if (bare(first) === bare(said.split(" ", 1)[0]!))
            said = said.replace(/^\S+/u, first);
        }
      }
      if (!said) {
        const alone = await hear(spoken);
        remember(spoken, alone);
        said = written(alone) || live.trim();
        if (!said) return;
        if (text && !SENTENCE_END.test(text)) text = `${text.replace(PUNCTUATION, "")}.`;
      }
      text = text ? `${text} ${said}` : said;
      context = ending(context && !long ? join(context, spoken) : spoken);
    },
    /** Ends the passage. The next one goes on with `sentence`, the open one in front of it. */
    next(sentence = "") {
      const ended = passage();
      text = "";
      startsWithName = context = undefined;
      before = sentence;
      return ended;
    },
  };
}
