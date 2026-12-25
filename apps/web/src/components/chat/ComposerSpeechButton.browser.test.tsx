import { createRef } from "react";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { ComposerPromptEditorTiptap } from "../ComposerPromptEditorTiptap";
import { createLiveTranscriptSlot, LiveTranscriptWords } from "./ComposerSpeechButton";

it("shows heard words in the draft, in its own type, and keeps the newest in view", async () => {
  const slot = createLiveTranscriptSlot();
  const view = (committed: string, tentative = "") => (
    <>
      <ComposerPromptEditorTiptap
        editorRef={createRef()}
        value="Draft."
        cursor={6}
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        onChange={() => {}}
        onPaste={() => {}}
        caretSlot={slot}
      />
      <LiveTranscriptWords preview={{ committed, tentative }} recording slot={slot} />
    </>
  );
  await using screen = await render(view(" Hello", " wor"));
  const editor = screen.container.querySelector<HTMLElement>(".composer-tiptap")!;
  const [first, second, caret] = slot.children;
  expect(editor.querySelector("p")?.textContent).toBe("Draft.Hello wor");
  expect([first?.textContent, second?.textContent, caret?.textContent]).toEqual([
    "Hello",
    " wor",
    "",
  ]);
  expect(getComputedStyle(slot, "::before").content).toBe('" "');
  const type = (element: Element) => {
    const { fontFamily, fontSize, lineHeight } = getComputedStyle(element);
    return { fontFamily, fontSize, lineHeight };
  };
  expect(type(first!)).toEqual(type(editor.querySelector("p")!));
  expect(getComputedStyle(first!).color).not.toBe(getComputedStyle(second!).color);
  // Words heard before this editor showed them, as after a visit to another thread, do not wait.
  const delays = () =>
    [...slot.children].slice(0, -1).map((word) => getComputedStyle(word).animationDelay);
  expect(delays()).toEqual(["0s", "0s"]);

  await screen.rerender(view(" Hello world and six more words after it"));
  expect(delays()).toEqual(["0s", "0s", "0s", "0.06s", "0.12s", "0.18s", "0.24s", "0.24s"]);
  // Words the editor took for a moment and gave back have been shown already.
  const animations = () =>
    [...slot.children].slice(0, -1).map((word) => getComputedStyle(word).animationName);
  await screen.rerender(view(""));
  await screen.rerender(view(" Hello world and six more words after it now"));
  expect(animations()).toEqual([...Array(8).fill("none"), "voice-word-in"]);
  await screen.rerender(view(""));
  await screen.rerender(view(" Elsewhere"));
  expect(animations()).toEqual(["voice-word-in"]);

  await screen.rerender(view(" word".repeat(600)));
  expect(editor.scrollTop).toBeGreaterThan(0);
  expect(slot.lastElementChild!.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    editor.getBoundingClientRect().bottom,
  );
});
