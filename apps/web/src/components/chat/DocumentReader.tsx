import { useGT } from "gt-react";
import { Volume2Icon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { cn } from "~/lib/utils";
import { useClientSettings } from "../../hooks/useSettings";
import {
  documentMarkdown,
  readDocumentText,
  type DocumentBlock,
  type DocumentText,
} from "../../speech/documentText";
import { readAloudController } from "../../speech/readAloud";
import {
  clearReadAloudHover,
  hoverReadAloudWord,
  jumpReadAloudOnClick,
  readAloudHighlightRoot,
} from "../../speech/readAloudHighlight";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import { DOCUMENT_READING, ReadAloudPlayer } from "./ReadAloudBar";
import { toastReadAloudError } from "./ReadAloudButton";

type Content =
  | { readonly status: "opening" }
  | {
      readonly status: "failed";
      readonly reason: Extract<DocumentText, { failed: string }>["failed"];
    }
  | ({
      readonly status: "open";
      readonly blocks: ReadonlyArray<DocumentBlock>;
    } & ReturnType<typeof documentMarkdown>);

let opened = 0;

/** A Word or PDF file's text in a window, read aloud from the start. Closing it ends the reading. */
export default function DocumentReader(props: {
  readonly file: File;
  readonly onClose: () => void;
}) {
  const { file, onClose } = props;
  const gt = useGT();
  const settings = useClientSettings((value) => value.readAloud);
  const [id] = useState(() => `${DOCUMENT_READING}${++opened}`);
  const [content, setContent] = useState<Content>({ status: "opening" });
  const scroller = useRef<HTMLDivElement>(null);
  const state = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  // A document can be confidential, so only a voice on the user's own environment gets its text.
  const canRead = settings.provider === "local";
  const read = (markdown: string) => {
    if (!canRead) return;
    void readAloudController
      .start(id, markdown, settings)
      .then(() => toastReadAloudError(id, gt`Could not read aloud`));
  };
  const readFromStart = useEffectEvent(read);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reads the dropped file, which only answers asynchronously, and ends its reading with the window.
  useEffect(() => {
    let isClosed = false;
    void readDocumentText(file).then((result) => {
      if (isClosed) return;
      setContent(
        "failed" in result
          ? { status: "failed", reason: result.failed }
          : { status: "open", blocks: result.blocks, ...documentMarkdown(result.blocks) },
      );
    });
    return () => {
      isClosed = true;
      readAloudController.leave((other) => other === id);
    };
  }, [file, id]);
  const markdown = content.status === "open" ? content.markdown : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Starts the read-aloud player once the text it highlights is on screen.
  useEffect(() => {
    if (markdown !== null) readFromStart(markdown);
  }, [markdown]);
  const isReading = state.id === id && readAloudController.isReading(id);

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup className="flex h-full max-w-3xl flex-col" initialFocus={scroller}>
        <div className="border-b pe-10">
          <DialogHeader>
            <DialogTitle>{file.name}</DialogTitle>
          </DialogHeader>
        </div>
        <div
          ref={scroller}
          tabIndex={-1}
          data-read-aloud-scroll="true"
          className="min-h-0 flex-1 overflow-y-auto px-8 py-6 outline-none"
        >
          {content.status === "opening" ? (
            <p role="status" className="flex items-center gap-2 text-muted-foreground text-sm">
              <Spinner className="size-4" />
              {gt`Opening the document`}
            </p>
          ) : content.status === "failed" ? (
            <p role="alert" className="text-sm">
              {content.reason === "empty"
                ? gt`This document has no text to read. It is most likely a scan, which is only pictures.`
                : content.reason === "password"
                  ? gt`This document is locked with a password. Save a copy without one and drop that here.`
                  : content.reason === "type"
                    ? gt`Only Word (.docx) and PDF files can be read aloud. Save an older .doc file as .docx first.`
                    : gt`This document could not be opened. It may be damaged.`}
            </p>
          ) : (
            <div
              ref={readAloudHighlightRoot(id)}
              className="flex select-text flex-col gap-3 text-base leading-relaxed"
              onMouseMove={(event) => hoverReadAloudWord(id, event.nativeEvent)}
              onMouseLeave={() => clearReadAloudHover(id)}
              onClick={(event) => {
                const jump = jumpReadAloudOnClick(id, content.markdown, event.nativeEvent);
                if (jump) void jump.then(() => toastReadAloudError(id, gt`Could not read aloud`));
              }}
            >
              <DocumentBlocks blocks={content.blocks} ranges={content.ranges} />
            </div>
          )}
        </div>
        <div className="flex min-h-14 items-center justify-center border-t px-4 py-2">
          {isReading ? (
            <div className="w-full">
              <ReadAloudPlayer forDocument />
            </div>
          ) : content.status === "open" && !canRead ? (
            <p className="text-muted-foreground text-sm">
              {gt`Documents are read only by a local voice. Choose one in Settings → Voice.`}
            </p>
          ) : content.status === "open" ? (
            <Button size="sm" onClick={() => read(content.markdown)}>
              <Volume2Icon />
              {gt`Read aloud`}
            </Button>
          ) : null}
        </div>
      </DialogPopup>
    </Dialog>
  );
}

/** Blocks are drawn this many together, and only near the view: a book has thousands of them. */
const GROUP = 30;

/** Each block carries its place in the markdown that is read, for the highlight to find it. */
function DocumentBlocks(props: {
  readonly blocks: ReadonlyArray<DocumentBlock>;
  readonly ranges: ReadonlyArray<{ readonly start: number; readonly end: number }>;
}) {
  const { blocks, ranges } = props;
  return Array.from({ length: Math.ceil(blocks.length / GROUP) }, (_, group) => (
    <div
      key={ranges[group * GROUP]?.start}
      className="flex flex-col gap-3"
      style={{ contentVisibility: "auto", containIntrinsicSize: `auto ${GROUP * 64}px` }}
    >
      {blocks.slice(group * GROUP, (group + 1) * GROUP).map(({ kind, text }, index) => {
        const range = ranges[group * GROUP + index];
        const Tag = kind === "heading" ? "h3" : "p";
        return (
          <Tag
            key={range?.start}
            data-speech-start={range?.start}
            data-speech-end={range?.end}
            className={cn(
              kind === "heading" && "mt-3 font-semibold text-lg",
              kind === "bullet" && "ms-5 list-item list-disc",
            )}
          >
            {text}
          </Tag>
        );
      })}
    </div>
  ));
}
