import type { Editor } from "@tiptap/core";
import { createRef, useState, useSyncExternalStore } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "../ComposerPromptEditorTiptap";
import { ComposerDictation } from "./composerDictation";
import { createLiveTranscriptSlot, LiveTranscriptWords } from "./ComposerSpeechButton";

/** A recording as its editor sees it: words heard for one place after another. */
class Recording {
  readonly dictation = new ComposerDictation();
  readonly slot = createLiveTranscriptSlot();
  passages = 0;
  holds = 0;
  private heard = "";
  private shown = "";
  held = false;
  private readonly listeners = new Set<() => void>();

  constructor() {
    this.dictation.connect({
      hold: () => {
        if (this.held) return null;
        this.held = true;
        this.holds += 1;
        const text = this.shown;
        this.show("");
        return { passage: this.passages, text, locale: "pl" };
      },
      release: (changed) => {
        if (!this.held) return;
        this.held = false;
        if (changed) {
          this.passages += 1;
          this.heard = "";
        }
        this.hear(this.heard);
      },
      rebase: () => {},
    });
  }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly getShown = () => this.shown;

  hear(text: string) {
    this.heard = text;
    if (this.held) return;
    if (!this.shown && text) this.dictation.begin();
    this.show(text);
  }

  /** The recording has ended with `text` as the finished words of the last place. */
  finish(text: string) {
    if (this.held) this.dictation.settle(this.passages, text);
    this.dictation.flush(!this.held);
  }

  private show(text: string) {
    this.shown = text;
    for (const listener of this.listeners) listener();
  }
}

function Composer(props: { recording: Recording; value: string; cursor: number; live: boolean }) {
  const { recording, live } = props;
  const [draft, setDraft] = useState({ value: props.value, cursor: props.cursor });
  const [editorRef] = useState(() => createRef<ComposerPromptEditorHandle>());
  const shown = useSyncExternalStore(recording.subscribe, recording.getShown);
  return (
    <>
      <ComposerPromptEditorTiptap
        editorRef={editorRef}
        value={draft.value}
        cursor={draft.cursor}
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        onChange={(value, cursor) => setDraft({ value, cursor })}
        onPaste={() => {}}
        caretSlot={live ? recording.slot : null}
        dictation={live ? recording.dictation : null}
      />
      <LiveTranscriptWords
        preview={shown ? { committed: shown, tentative: "" } : null}
        recording
        slot={recording.slot}
      />
    </>
  );
}

async function dictateInto(value: string, cursor = value.length) {
  await using stack = new AsyncDisposableStack();
  const recording = new Recording();
  const view = (live: boolean) => (
    <Composer recording={recording} value={value} cursor={cursor} live={live} />
  );
  const container = document.createElement("div");
  container.style.padding = "40px";
  const screen = stack.use(await render(view(true), { container }));
  const { editor } = screen.container.querySelector<HTMLElement & { editor: Editor }>(".tiptap")!;
  await userEvent.click(editor.view.dom);
  await act(() => editor.commands.setTextSelection(cursor + 1));
  /** Waits until the last key or click has had its effect. */
  const rest = () => vi.waitFor(() => expect(recording.held).toBe(false));
  await rest();
  recording.passages = recording.holds = 0;
  const environment = stack.move();
  /** What is on the screen, with the spaces drawn around the words being said. */
  const shown = () => {
    const { slot } = recording;
    const space = (side: "::before" | "::after") =>
      getComputedStyle(slot, side).content === '" "' ? "_" : "";
    return editor.view.dom.innerText
      .replace(slot.innerText, () => `${space("::before")}[${slot.innerText}]${space("::after")}`)
      .replaceAll("\n\n", "\n")
      .trimEnd();
  };
  /** Where `word` is drawn, whether it is text or still being said. */
  const place = (word: string, side: "start" | "middle" | "end") => {
    const box = editor.view.dom.getBoundingClientRect();
    const walker = document.createTreeWalker(editor.view.dom, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      const start = node.data.indexOf(word);
      if (start === -1) continue;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + word.length);
      const { left, right, top, bottom } = range.getBoundingClientRect();
      const x = side === "start" ? left + 1 : side === "end" ? right - 1 : (left + right) / 2;
      return { position: { x: x - box.left, y: (top + bottom) / 2 - box.top } };
    }
    throw new Error(`"${word}" is not shown`);
  };
  return {
    [Symbol.asyncDispose]: () => environment.disposeAsync(),
    editor,
    recording,
    shown,
    draft: () => editor.state.doc.textBetween(0, editor.state.doc.content.size, "\n", "\n"),
    beforeCaret: () => editor.state.doc.textBetween(0, editor.state.selection.from, "\n", "\n"),
    hear: (text: string) => act(() => recording.hear(text)),
    settle: (passage: number, text: string) => act(() => recording.dictation.settle(passage, text)),
    click: async (word: string, side: "start" | "middle" | "end" = "middle") => {
      await userEvent.click(editor.view.dom, place(word, side));
      await rest();
    },
    doubleClick: async (word: string) => {
      await userEvent.dblClick(editor.view.dom, place(word, "middle"));
      await rest();
    },
    press: async (keys: string) => {
      await userEvent.keyboard(keys);
      await rest();
    },
    stop: () => screen.rerender(view(false)),
  };
}

it("lets a dictated word be deleted and said again while the recording goes on", async () => {
  await using composer = await dictateInto("");
  await composer.hear("Spotkanie mamy we wtorek o ósmej");
  expect(composer.draft()).toBe("");

  await composer.doubleClick("wtorek");
  expect(composer.draft()).toBe("Spotkanie mamy we wtorek o ósmej");
  await composer.press("{Backspace}");
  expect(composer.draft()).toMatch(/^Spotkanie mamy we {1,2}o ósmej$/);
  await composer.hear("czwartek");
  expect(composer.shown()).toBe("Spotkanie mamy we [czwartek]_o ósmej");

  // The next key makes them text, with one space on either side.
  await composer.press("{End}");
  expect(composer.draft()).toBe("Spotkanie mamy we czwartek o ósmej");
  await composer.hear("rano");
  expect(composer.shown()).toBe("Spotkanie mamy we czwartek o ósmej_[rano]");
});

it("keeps the words being said together when nothing moves the caret", async () => {
  await using composer = await dictateInto("Notatka:");
  await composer.hear("Zadzwonić do biura");
  const words = [...composer.recording.slot.querySelectorAll("[data-voice-word]")];
  // Past the end of the words, where the caret already is, nothing is even redrawn.
  const { dom } = composer.editor.view;
  await userEvent.click(dom, { position: { x: dom.clientWidth - 5, y: 15 } });
  expect(composer.shown()).toBe("Notatka:_[Zadzwonić do biura]");
  expect(composer.recording.holds).toBe(0);
  expect([...composer.recording.slot.querySelectorAll("[data-voice-word]")]).toEqual(words);

  await composer.click("biura", "end");
  await composer.press("{End}");
  expect(composer.shown()).toBe("Notatka:_[Zadzwonić do biura]");
  expect(composer.draft()).toBe("Notatka:");
  expect(composer.recording.holds).toBe(2);
  expect(composer.recording.passages).toBe(0);
  await composer.press("{Control>}z{/Control}");
  expect(composer.draft()).toBe("Notatka:");
});

it("types, erases and breaks the line after the words being said", async () => {
  await using composer = await dictateInto("");
  await composer.hear("Jutro o ósmej");
  await composer.press("{Backspace}");
  expect(composer.draft()).toBe("Jutro o ósme");
  await composer.press("j!");
  expect(composer.draft()).toBe("Jutro o ósmej!");
  await composer.hear("Będę");
  await composer.press("{Shift>}{Enter}{/Shift}");
  expect(composer.draft()).toBe("Jutro o ósmej! Będę\n");
  await composer.hear("Pozdrawiam");
  expect(composer.shown()).toBe("Jutro o ósmej! Będę\n[Pozdrawiam]");
  await composer.press("{ArrowLeft}");
  expect(composer.draft()).toBe("Jutro o ósmej! Będę\nPozdrawiam");
  expect(composer.beforeCaret()).toBe("Jutro o ósmej! Będę\nPozdrawia");
});

it("replaces a selected word with the ones said over it", async () => {
  await using composer = await dictateInto("Spotkanie we wtorek o ósmej");
  await composer.doubleClick("wtorek");
  expect(composer.draft()).toBe("Spotkanie we wtorek o ósmej");
  await composer.hear("czwartek");
  expect(composer.shown()).toBe("Spotkanie we [czwartek]_o ósmej");
  await composer.press("{End}");
  expect(composer.draft()).toBe("Spotkanie we czwartek o ósmej");
});

it("corrects the words nobody touched once they are heard in full", async () => {
  await using composer = await dictateInto("");
  await composer.hear("Spotkanie mamy we wtorek o usmej");
  await composer.doubleClick("wtorek");
  await composer.press("{Backspace}");
  await composer.hear("czwar");
  const { passages } = composer.recording;
  await composer.settle(0, "Spotkanie mamy we wtorek o ósmej rano.");
  await vi.waitFor(() =>
    expect(composer.draft()).toMatch(/^Spotkanie mamy we {1,2}o ósmej rano\.$/),
  );
  expect(composer.shown()).toBe("Spotkanie mamy we [czwar]_o ósmej rano.");
  await composer.press("{End}");
  await composer.settle(passages, "czwartek.");
  expect(composer.draft()).toBe("Spotkanie mamy we czwartek o ósmej rano.");
});

it("undoes what was said at one place in one step", async () => {
  await using composer = await dictateInto("Notatka:");
  await composer.hear("jutro o ósmej");
  await composer.press("{Home}");
  expect(composer.draft()).toBe("Notatka: jutro o ósmej");
  await composer.hear("Ważna");
  await composer.press("{ArrowRight}");
  expect(composer.draft()).toBe("Ważna Notatka: jutro o ósmej");
  await composer.settle(0, "jutro o ósmej");
  await composer.settle(1, "Ważna");
  await composer.press("{Control>}z{/Control}");
  expect(composer.draft()).toBe("Notatka: jutro o ósmej");
  await composer.press("{Control>}z{/Control}");
  expect(composer.draft()).toBe("Notatka:");
});

it("has every word in the draft when the recording ends in the middle of a click", async () => {
  await using composer = await dictateInto("");
  await composer.hear("Spotkanie w biurze");
  const { dom } = composer.editor.view;
  await act(() =>
    dom.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, buttons: 1 })),
  );
  expect(composer.draft()).toBe("Spotkanie w biurze");
  await act(() => composer.recording.finish("Spotkanie w biurze."));
  expect(composer.draft()).toBe("Spotkanie w biurze.");
  await composer.stop();
  expect(composer.draft()).toBe("Spotkanie w biurze.");
});

it("goes on with the next words after an edit in a window that draws no frames", async () => {
  await using composer = await dictateInto("");
  await composer.hear("Spotkanie we wtorek");
  // What a covered or minimized window does.
  const frames = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(0);
  try {
    await composer.press("{Control>}{Backspace}{/Control}");
    expect(composer.draft().trimEnd()).toBe("Spotkanie we");
    await composer.hear("czwartek");
    expect(composer.recording.passages).toBe(1);
    expect(composer.recording.getShown()).toBe("czwartek");
  } finally {
    frames.mockRestore();
  }
});
