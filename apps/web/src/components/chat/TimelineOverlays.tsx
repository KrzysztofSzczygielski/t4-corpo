import { T } from "gt-react";
import { ChevronDownIcon, PaperclipIcon, Volume2Icon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { splitTransferredFiles } from "./workspaceFileDrop";

/**
 * Files dropped anywhere here are attached. With `onReadAloud`, for a single document, the upper
 * half takes it to be read aloud instead, and nothing of it goes to the chat.
 */
export function WorkspaceFileDropOverlay(props: { readonly onReadAloud?: (file: File) => void }) {
  const [isOverReading, setIsOverReading] = useState(false);
  const { onReadAloud } = props;
  if (onReadAloud)
    return (
      <div
        className="pointer-events-none absolute inset-2 z-40 flex flex-col gap-2"
        data-chat-workspace-drop-overlay="true"
      >
        <div
          className={cn(DROP_AREA, "pointer-events-auto", isOverReading && DROP_AREA_OVER)}
          data-read-aloud-drop="true"
          onDragEnter={() => setIsOverReading(true)}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null))
              setIsOverReading(false);
          }}
          onDrop={(event) => {
            const [file] = splitTransferredFiles(event.dataTransfer).files;
            if (!file) return;
            // The canvas around this would attach it.
            event.preventDefault();
            event.stopPropagation();
            onReadAloud(file);
          }}
        >
          <div className={DROP_LABEL}>
            <Volume2Icon className="size-4 text-primary" aria-hidden="true" />
            <T>Drop to read aloud</T>
          </div>
        </div>
        <div className={cn(DROP_AREA, !isOverReading && DROP_AREA_OVER)}>
          <div className={DROP_LABEL}>
            <PaperclipIcon className="size-4 text-primary" aria-hidden="true" />
            <T>Drop files to attach</T>
          </div>
        </div>
      </div>
    );
  return (
    <div
      className="pointer-events-none absolute inset-2 z-40 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary/60 bg-primary/[0.035]"
      data-chat-workspace-drop-overlay="true"
    >
      <div
        role="status"
        className="flex items-center gap-2 rounded-full border border-primary/25 bg-background/95 px-4 py-2.5 text-sm font-medium text-foreground shadow-lg"
      >
        <PaperclipIcon className="size-4 text-primary" aria-hidden="true" />
        <T>Drop files to attach</T>
      </div>
    </div>
  );
}

const DROP_AREA =
  "flex flex-1 items-center justify-center rounded-2xl border-2 border-dashed border-primary/30 bg-background/80";
const DROP_AREA_OVER = "border-primary bg-accent";
const DROP_LABEL =
  "pointer-events-none flex items-center gap-2 rounded-full border border-primary/25 bg-background/95 px-4 py-2.5 text-sm font-medium text-foreground shadow-lg";

/**
 * Sits `bottom` pixels up, clear of the composer and its attached banners. The summary names
 * what waits at the end of the timeline, which is out of view while it shows.
 */
export function ScrollToEndButton(props: {
  readonly bottom: number;
  readonly summary: string | null;
  readonly onScrollToEnd: () => void;
}) {
  return (
    <div
      className="chat-scroll-to-bottom pointer-events-none absolute z-30 flex justify-center py-1.5"
      style={{ bottom: props.bottom }}
    >
      <Button
        data-scroll-to-end="true"
        onPointerDown={(event) => event.preventDefault()}
        onClick={props.onScrollToEnd}
        className="pointer-events-auto"
        size="xs"
        variant="glass"
      >
        <ChevronDownIcon className="size-3.5" />
        <T>Scroll to end</T>
        {props.summary === null ? null : (
          <span className="text-muted-foreground">
            <span aria-hidden>· </span>
            {props.summary}
          </span>
        )}
      </Button>
    </div>
  );
}
