import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

/** Long enough that a run of typed or dictated words is checked once, at its end. */
const SETTLE_MS = 400;

/**
 * Chromium underlines misspellings only after the user edits the field itself. ProseMirror writes
 * dictated and pasted text into the page, which does not count, and results that arrive while the
 * text still changes are dropped. Inserting nothing counts as an edit and changes neither the
 * document nor the caret.
 */
function recheckSpelling(view: EditorView): boolean {
  const { ownerDocument } = view.dom;
  if (
    !view.editable ||
    view.composing ||
    !view.hasFocus() ||
    // Inserting nothing over a selection would delete it.
    !view.state.selection.empty ||
    ownerDocument.getSelection()?.isCollapsed !== true
  ) {
    return false;
  }
  ownerDocument.execCommand("insertHTML", false, "");
  return true;
}

export const ComposerSpellCheckExtension = Extension.create({
  name: "composer-spell-check",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("composer-spell-check"),
        view: (view) => {
          let stale = view.state.doc.content.size > 2;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const schedule = () => {
            clearTimeout(timer);
            if (!stale) return;
            timer = setTimeout(() => {
              if (recheckSpelling(view)) stale = false;
            }, SETTLE_MS);
          };
          view.dom.addEventListener("focus", schedule);
          return {
            update: (_view, previous) => {
              const changed = !previous.doc.eq(view.state.doc);
              stale ||= changed;
              // A caret move retries what a selection or a lost focus put off.
              if (changed || !previous.selection.eq(view.state.selection)) schedule();
            },
            destroy: () => {
              clearTimeout(timer);
              view.dom.removeEventListener("focus", schedule);
            },
          };
        },
      }),
    ];
  },
});
