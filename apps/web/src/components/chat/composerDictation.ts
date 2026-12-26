import { fitTranscript } from "@t3tools/client-runtime/voice-input";
import type { Editor, EditorEvents } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { type EditorState, NodeSelection, Selection, type Transaction } from "@tiptap/pm/state";
import type { Mappable } from "@tiptap/pm/transform";
import type { EditorView } from "@tiptap/pm/view";
import { diffArrays } from "diff";
import { flushSync } from "react-dom";

import type { DictatedWords, DictatedWordsEditor } from "~/speech/voiceInputSession";

/** A dictated word in the draft, followed through the edits made after it. */
type PlacedWord = { readonly from: number; readonly to: number; readonly text: string };

/** What the draft was given of the words said for one place. */
type Passage = {
  readonly words: readonly PlacedWord[];
  /** Where words that were still being understood belong. Null once that place is deleted. */
  readonly end: number | null;
  readonly locale: string;
};

const isInWord = (left: string, right: string) =>
  /[\p{L}\p{M}\p{N}]$/u.test(left) && /^[\p{L}\p{M}\p{N}]/u.test(right);

/** The text of the line around `pos`. A chip is set apart from words like a bracket. */
export function lineAround(
  doc: ProseMirrorNode,
  pos: number,
): readonly [left: string, right: string] {
  const { parent, parentOffset } = doc.resolve(pos);
  if (!parent.inlineContent) return ["", ""];
  const read = (from: number, to: number, chip: string) =>
    parent.textBetween(from, to, undefined, (node) =>
      node.type.name === "hardBreak" ? "\n" : chip,
    );
  return [read(0, parentOffset, ")"), read(parentOffset, parent.content.size, "(")];
}

/** Puts dictated words at `pos`, spaced from what is around them. */
export function placeWords(tr: Transaction, pos: number, text: string, locale: string): Passage {
  let at = tr.doc.resolve(pos).parent.inlineContent
    ? pos
    : Selection.near(tr.doc.resolve(pos), -1).to;
  // Letters typed right after speaking can have made a word around the place.
  while (isInWord(...lineAround(tr.doc, at))) at += 1;
  const words = fitTranscript(text.replace(/\s+/g, " "), ...lineAround(tr.doc, at), locale);
  if (words) tr.insertText(words, at);
  const placed = [...words.matchAll(/\S+/g)].map((word) => ({
    from: at + word.index,
    to: at + word.index + word[0].length,
    text: word[0],
  }));
  return { words: placed, end: placed.at(-1)?.to ?? at, locale };
}

/** `passage` after an edit to the draft. */
export function followEdit(passage: Passage, mapping: Mappable): Passage {
  const end = passage.end === null ? null : mapping.mapResult(passage.end, -1);
  return {
    locale: passage.locale,
    words: passage.words.map(({ from, to, text }) => ({
      from: mapping.map(from, 1),
      to: mapping.map(to, -1),
      text,
    })),
    end: end === null || end.deletedAcross ? null : end.pos,
  };
}

/**
 * Finishes a passage with the words as they were finally heard. Only words nobody has touched are
 * rewritten, and none at the caret; what the person did to the others stands. `more` words can
 * still come at the caret.
 */
export function settleWords(state: EditorState, passage: Passage, heard: string, more: boolean) {
  const { doc, selection } = state;
  const { words, end, locale } = passage;
  const tr = state.tr;
  if (words.length === 0) {
    // They appear like words that were being said there, so an undo takes them back alone.
    if (end !== null && heard.trim()) placeWords(closeHistory(tr), end, heard, locale);
    return tr;
  }
  const last = words.at(-1)!;
  const [left] = lineAround(doc, words[0]!.from);
  const [, right] = lineAround(doc, end ?? last.to);
  // The sentence goes on at a caret right after the passage, unless the words had an end already.
  const goesOn =
    more &&
    !/[.!?…]$/.test(last.text) &&
    selection.empty &&
    selection.from >= last.to &&
    selection.from <= doc.resolve(last.to).end() &&
    !doc.textBetween(last.to, selection.from, "\n", "\uFFFC").trim();
  const final = fitTranscript(
    heard.replace(/\s+/g, " "),
    left,
    goesOn ? "a" : right,
    locale,
  ).trim();
  // Speech this long is not taken back because the last hearing of it brought nothing.
  if (!final && words.length > 2) return tr;

  const isWhole = ({ from, to, text }: PlacedWord) =>
    to - from === text.length &&
    doc.textBetween(from, to, "\n", "\uFFFC") === text &&
    !isInWord(lineAround(doc, from)[0], text) &&
    !isInWord(text, lineAround(doc, to)[1]);
  const isUntouched = (word: PlacedWord) =>
    isWhole(word) && (selection.to < word.from || selection.from > word.to);
  const rewrite = (from: number, to: number, text: string) => {
    const $from = tr.doc.resolve(from);
    if (!text) return tr.delete(from, to);
    const marks = (from === to ? $from.marks() : $from.marksAcross(tr.doc.resolve(to))) ?? [];
    return tr.replaceWith(from, to, doc.type.schema.text(text, marks));
  };

  const changes: { from: number; to: number; words: string[] }[] = [];
  let at = 0;
  let isOpen = false;
  for (const { value, added, removed } of diffArrays(
    words.map((word) => word.text),
    final.split(" ").filter(Boolean),
  )) {
    if (!added && !removed) {
      at += value.length;
      isOpen = false;
      continue;
    }
    if (!isOpen) changes.push({ from: at, to: at, words: [] });
    isOpen = true;
    const change = changes.at(-1)!;
    if (added) change.words.push(...value);
    else change.to = at += value.length;
  }

  // From the last to the first, so the positions of the others stay as they were.
  for (const change of changes.toReversed()) {
    const count = change.to - change.from;
    // As many words as before stand for them one by one, whichever of them was touched.
    const pairs =
      count === change.words.length
        ? change.words
            .map((word, index) => ({
              from: change.from + index,
              to: change.from + index + 1,
              words: [word],
            }))
            .toReversed()
        : [change];
    for (const { from, to, words: said } of pairs) {
      const text = said.join(" ");
      const next = words[from];
      const previous = words[from - 1];
      if (to > from) {
        const [first, final] = [words[from]!, words[to - 1]!];
        const span = words.slice(from, to);
        const mark = text.startsWith(first.text) ? text.slice(first.text.length) : "";
        if (first === final && /^\p{P}+$/u.test(mark)) {
          // Punctuation after a word changes nothing for someone who is in it.
          if (isWhole(first)) tr.insertText(mark, first.to);
          continue;
        }
        if (
          !span.every(isUntouched) ||
          doc.textBetween(first.from, final.to, "\n", "\uFFFC") !==
            span.map((word) => word.text).join(" ")
        )
          continue;
        const spaceBefore = !text && /\s$/.test(lineAround(doc, first.from)[0]);
        const spaceAfter = !text && !spaceBefore && /^\s/.test(lineAround(doc, final.to)[1]);
        rewrite(first.from - Number(spaceBefore), final.to + Number(spaceAfter), text);
      } else if (next) {
        const joined = !previous || (isUntouched(previous) && next.from - previous.to === 1);
        if (joined && isUntouched(next)) rewrite(next.from, next.to, `${text} ${next.text}`);
      } else if (isUntouched(last)) {
        // Rewritten together with the last word, so that an undo of the passage takes both.
        rewrite(last.from, last.to, `${last.text} ${text}`);
      } else if (end !== null && words.some((word) => word.to > word.from)) {
        // Someone who corrects the end of what they said is still in front of these words.
        const caret = selection.empty && selection.from === end ? end : null;
        placeWords(tr, end, text, locale);
        if (caret !== null) tr.setSelection(Selection.near(tr.doc.resolve(caret), -1));
      }
    }
  }
  if (tr.docChanged) tr.setStoredMarks(state.storedMarks);
  return tr.setMeta("addToHistory", false);
}

/** Keys that change the draft or move its caret. What Enter and Tab do is up to the composer. */
function isEditingKey(event: KeyboardEvent): boolean {
  const { key } = event;
  if (/^(?:Arrow\w+|Page\w+|Home|End|Backspace|Delete)$/.test(key)) return true;
  if (event.isComposing || event.keyCode === 229) return true;
  if ((event.ctrlKey || event.metaKey) && !event.getModifierState("AltGraph"))
    return /^[azyxv]$/i.test(key);
  return key.length === 1;
}

/** Whether the browser has moved the caret and the editor is yet to be told. */
function isCaretAhead(view: EditorView): boolean {
  const { anchorNode, anchorOffset, focusNode, focusOffset } =
    view.dom.ownerDocument.getSelection() ?? {};
  if (!anchorNode || !focusNode || !view.dom.contains(anchorNode) || !view.dom.contains(focusNode))
    return false;
  const { anchor, head } = view.state.selection;
  return (
    view.posAtDOM(anchorNode, anchorOffset ?? 0) !== anchor ||
    view.posAtDOM(focusNode, focusOffset ?? 0) !== head
  );
}

/** Whether a press lands right after the words drawn at the caret, which leaves it where it is. */
function isAfterWords(view: EditorView, { clientX, clientY }: PointerEvent): boolean {
  const words = view.dom.querySelector("[data-chat-composer-live-transcript]");
  const end = words && [...words.getClientRects()].at(-1);
  if (!end || clientY < end.top) return false;
  const isRtl = getComputedStyle(words).direction === "rtl";
  if (clientY <= end.bottom && (isRtl ? clientX > end.left : clientX < end.right)) return false;
  const { empty, head } = view.state.selection;
  return empty && view.posAtCoords({ left: clientX, top: clientY })?.pos === head;
}

/** Longer than a double click takes. Text that moved in between would put it on another word. */
const POINTER_REST_MS = 500;
/** The editor is told of a caret within a frame or two. It ignores some, such as on a chip. */
const CARET_WAIT_MS = 200;
/** A covered or minimized window draws no frames, and the words said there must not wait for them. */
const NO_FRAMES_MS = CARET_WAIT_MS + 50;

/**
 * Lets the draft be edited while words are said into it. The words heard so far are only drawn at
 * the caret, until a key or a click makes them text. The next words then go where the caret is
 * left, and the finished ones correct the text already there.
 */
export class ComposerDictation implements DictatedWordsEditor {
  private words: DictatedWords | null = null;
  private editor: Editor | null = null;
  private isControlled = () => false;
  private readonly passages = new Map<number, Passage>();
  private late: { readonly passage: number; readonly text: string }[] = [];
  /** The words made text by a key or click whose effect is not known yet. */
  private touched: {
    readonly passage: number;
    readonly before: EditorState;
    /** Null when the draft had already changed, so there is no going back. */
    readonly placed: EditorState | null;
  } | null = null;
  private touchedAt = 0;
  private last: EditorState | null = null;
  private own = false;
  private pressed = false;
  private restUntil = 0;
  private restTimer: ReturnType<typeof setTimeout> | undefined;
  private frame = 0;
  private frameTimer: ReturnType<typeof setTimeout> | undefined;

  readonly connect = (words: DictatedWords): void => {
    this.words = words;
  };

  /** Follows `editor` while its draft is being dictated into. */
  attach(editor: Editor, isControlled: () => boolean): () => void {
    this.editor = editor;
    this.isControlled = isControlled;
    this.last = editor.state;
    const { dom } = editor.view;
    const view = dom.ownerDocument.defaultView ?? window;
    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    dom.addEventListener(
      "pointerdown",
      (event) => {
        this.rest();
        if (!isAfterWords(editor.view, event)) this.touch();
        // A context menu keeps the release of its button to itself.
        this.pressed = event.button === 0;
      },
      options,
    );
    dom.addEventListener("keydown", (event) => isEditingKey(event) && this.touch(), options);
    for (const type of ["beforeinput", "compositionstart", "paste", "cut", "drop"])
      dom.addEventListener(type, () => this.touch(), options);
    dom.addEventListener("compositionend", this.finishSoon, options);
    const release = (event: Event) => {
      if (!this.pressed || (event instanceof view.PointerEvent && event.buttons & 1)) return;
      this.pressed = false;
      this.rest();
      this.finishSoon();
    };
    for (const type of ["pointerup", "pointercancel", "pointermove", "blur"])
      view.addEventListener(type, release, options);
    editor.on("transaction", this.follow);
    return () => {
      listeners.abort();
      editor.off("transaction", this.follow);
      this.cancelFinish();
      if (this.touched) this.words?.release(true);
      this.flush(false);
      this.touched = this.editor = this.last = null;
      this.pressed = false;
      this.passages.clear();
    };
  }

  readonly begin = (): void => {
    const { editor } = this;
    if (!editor || editor.state.selection.empty) return;
    // A click on a chip selects it, but does not ask for it to be replaced.
    if (editor.state.selection instanceof NodeSelection) return;
    this.dispatch(closeHistory(editor.state.tr).deleteSelection());
    this.words?.rebase();
  };

  readonly settle = (passage: number, text: string): void => {
    this.late.push({ passage, text });
    this.settleLate();
  };

  readonly flush = (more: boolean): void => {
    this.settleLate(true, more);
  };

  private settleLate(now = false, more = true): void {
    clearTimeout(this.restTimer);
    const { editor } = this;
    if (this.late.length === 0) return;
    if (editor && !now) {
      if (this.touched || this.pressed || editor.view.composing) return;
      const wait = this.restUntil - performance.now();
      if (wait > 0) {
        this.restTimer = setTimeout(() => this.settleLate(), wait);
        return;
      }
    }
    for (const { passage, text } of this.late.splice(0)) {
      const placed = this.passages.get(passage);
      this.passages.delete(passage);
      if (this.touched?.passage === passage) this.touched = null;
      if (!editor || !placed) continue;
      const tr = settleWords(editor.state, placed, text, more);
      if (tr.docChanged) this.dispatch(tr);
    }
    this.words?.rebase();
  }

  /** Makes the words heard so far text, right before the draft is edited or its caret moved. */
  touch(): void {
    const { editor, words } = this;
    if (!editor || !words) return;
    this.touchedAt = performance.now();
    this.finishSoon();
    if (this.touched) return;
    // Drawn words go in the same frame in which the text takes their place.
    const held = flushSync(() => words.hold());
    if (!held) return;
    const before = editor.state;
    const tr = closeHistory(before.tr);
    const placed = placeWords(tr, before.selection.to, held.text, held.locale);
    if (tr.docChanged) {
      this.dispatch(tr);
      this.dispatch(closeHistory(editor.state.tr));
    }
    this.passages.set(held.passage, placed);
    this.touched = { passage: held.passage, before, placed: editor.state };
  }

  private cancelFinish(): void {
    cancelAnimationFrame(this.frame);
    clearTimeout(this.frameTimer);
  }

  /** What a key or a click does to the draft is there two frames later. */
  private readonly finishSoon = (): void => {
    this.cancelFinish();
    const finish = () => {
      this.cancelFinish();
      this.finishTouch();
    };
    this.frame = requestAnimationFrame(() => {
      this.frame = requestAnimationFrame(finish);
    });
    this.frameTimer = setTimeout(finish, NO_FRAMES_MS);
  };

  private finishTouch(): void {
    const { editor, words, touched } = this;
    if (!editor || this.pressed) return;
    const isLate = performance.now() - this.touchedAt > CARET_WAIT_MS;
    if (editor.view.composing || (!isLate && isCaretAhead(editor.view))) return this.finishSoon();
    if (touched && words) {
      const { before, placed, passage } = touched;
      const { doc, selection } = editor.state;
      const changed = !placed || !doc.eq(placed.doc) || !selection.eq(placed.selection);
      this.touched = null;
      flushSync(() => {
        // A click where the words were already going does not cut the one being said.
        if (!changed) this.passages.delete(passage);
        if (!changed && placed !== before) {
          editor.view.updateState(before);
          editor.emit("selectionUpdate", { editor, transaction: before.tr });
        }
        words.release(changed);
      });
      this.last = editor.state;
    }
    this.settleLate();
  }

  private readonly follow = ({
    transaction,
    appendedTransactions,
  }: EditorEvents["transaction"]): void => {
    const { editor, words, last } = this;
    if (!editor || !last) return;
    let place = last.selection.to;
    for (const edit of [transaction, ...appendedTransactions]) {
      if (!edit.docChanged) continue;
      place = edit.mapping.map(place, -1);
      for (const [passage, placed] of this.passages)
        this.passages.set(passage, followEdit(placed, edit.mapping));
    }
    const { state } = editor;
    this.last = state;
    if (this.own || (state.doc.eq(last.doc) && state.selection.eq(last.selection))) return;
    if (this.isControlled()) {
      // The composer put the caret somewhere, and the words drawn there went along.
      requestAnimationFrame(() => words?.rebase());
      return;
    }
    // Changed by something no key or click announced, such as a new line or a chosen mention.
    const held = !this.touched && words ? flushSync(() => words.hold()) : null;
    if (held) {
      const tr = closeHistory(state.tr);
      const placed = placeWords(tr, place, held.text, held.locale);
      if (tr.docChanged) this.dispatch(tr);
      this.passages.set(held.passage, placed);
      this.touched = { passage: held.passage, before: state, placed: null };
    }
    this.finishSoon();
  };

  private rest(): void {
    this.restUntil = performance.now() + POINTER_REST_MS;
  }

  private dispatch(tr: Transaction): void {
    this.own = true;
    try {
      this.editor?.view.dispatch(tr);
    } finally {
      this.own = false;
    }
  }
}
