import { READ_ALOUD_HIGHLIGHT_DELAY, READ_ALOUD_SPEEDS } from "@t3tools/contracts";
import type { ReadAloudState } from "@t3tools/client-runtime/read-aloud";
import { useEffect, useState, useSyncExternalStore } from "react";
import { useGT } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BotMessageSquareIcon,
  HighlighterIcon,
  MinusIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  SkipBackIcon,
  SkipForwardIcon,
  SquareIcon,
} from "lucide-react";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { readAloudController } from "../../speech/readAloud";
import { automaticHighlightDelay } from "../../speech/readAloudDelay";
import {
  readAloudAway,
  returnToReadAloud,
  subscribeReadAloudAway,
} from "../../speech/readAloudHighlight";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerBanner } from "./ComposerBanner";
import { VoiceWaveform } from "./VoiceInputPill";

/** The ids of documents, which are read in a window of their own, start with this. */
export const DOCUMENT_READING = "document:";

const isActive = ({ status }: ReadAloudState) =>
  status === "loading" || status === "playing" || status === "paused";

/** Tucked above the composer while a reply is read. */
export function ReadAloudBar() {
  const state = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  if (!isActive(state) || state.id?.startsWith(DOCUMENT_READING)) return null;
  return (
    <ComposerBanner.Attachment className="transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none">
      <ReadAloudPlayer />
    </ComposerBanner.Attachment>
  );
}

/** What the reading is doing, how loud, how fast, and the ways through it. */
export function ReadAloudPlayer(props: { readonly forDocument?: boolean }) {
  const view = useOwnerWindow();
  const gt = useGT();
  const speedFormat = new Intl.NumberFormat(useFormattingLocale());
  const state = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  const away = useSyncExternalStore(subscribeReadAloudAway, readAloudAway);
  const settings = useClientSettings((value) => value.readAloud);
  const shown = isActive(state);
  const [level, setLevel] = useState(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Follows the playing audio's loudness, which only the player reports.
  useEffect(() => (shown ? readAloudController.subscribeLevel(setLevel) : undefined), [shown]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Holds a document listener that pauses reading when a page video or audio starts.
  useEffect(() => {
    if (!shown) return;
    // Media events do not bubble, so only a capture listener hears every page video start.
    // The read-aloud audio is never in the document, so it does not pause itself.
    const pauseForMedia = () => readAloudController.pause();
    view.document.addEventListener("play", pauseForMedia, true);
    return () => view.document.removeEventListener("play", pauseForMedia, true);
  }, [shown, view]);
  if (!shown) return null;
  const paused = state.status === "paused";
  const toggle = paused ? gt`Resume reading` : gt`Pause reading`;
  return (
    <ComposerBanner.Root
      role="toolbar"
      aria-label={gt`Read aloud`}
      detached={props.forDocument ?? false}
    >
      <ComposerBanner.Row>
        <ComposerBanner.Content className="gap-1.5">
          {/* Trimmed to its capitals, so centering lines the letters up with the icon, not the line box. */}
          <span className="min-w-0 truncate py-1 font-medium [text-box:trim-both_cap_alphabetic]">
            {state.status === "loading"
              ? gt`Preparing to read`
              : paused
                ? gt`Paused`
                : gt`Reading aloud`}
          </span>
        </ComposerBanner.Content>
        <ComposerBanner.Actions className="flex-nowrap">
          {away ? (
            <Badge
              variant="info"
              size="control"
              render={<button type="button" onClick={returnToReadAloud} />}
            >
              {away === "above" ? <ArrowUpIcon /> : <ArrowDownIcon />}
              {gt`Jump to current`}
            </Badge>
          ) : null}
          <div className="flex w-12 items-center">
            <VoiceWaveform level={paused ? 0 : level} />
          </div>
          {props.forDocument ? null : (
            <BarButton
              label={gt`Read replies automatically`}
              pressed={settings.automatic}
              onClick={() =>
                void updateClientSettings({
                  readAloud: { ...settings, automatic: !settings.automatic },
                })
              }
            >
              <BotMessageSquareIcon />
            </BarButton>
          )}
          {settings.provider === "system" ? null : <HighlightTiming />}
          {/* As wide as the widest speed, so picking one never moves the waveform. */}
          <div className="flex w-18 justify-end">
            <Select
              value={String(settings.speed)}
              onValueChange={(value) => {
                const speed = Number(value);
                void updateClientSettings({ readAloud: { ...settings, speed } });
                void readAloudController.setSpeed(speed);
              }}
            >
              <SelectTrigger size="compact" variant="ghost" aria-label={gt`Read-aloud speed`}>
                <SelectValue>{speedFormat.format(settings.speed)}×</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {READ_ALOUD_SPEEDS.map((speed) => (
                  <SelectItem key={speed} value={String(speed)}>
                    {speedFormat.format(speed)}×
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          <BarButton
            label={gt`Previous sentence`}
            onClick={() => void readAloudController.step("back")}
          >
            <SkipBackIcon className="fill-current" />
          </BarButton>
          <BarButton
            label={toggle}
            onClick={() =>
              paused ? void readAloudController.resume() : readAloudController.pause()
            }
          >
            {paused ? (
              <PlayIcon className="fill-current" />
            ) : (
              <PauseIcon className="fill-current" />
            )}
          </BarButton>
          <BarButton
            label={gt`Next sentence`}
            onClick={() => void readAloudController.step("next")}
          >
            <SkipForwardIcon className="fill-current" />
          </BarButton>
          <BarButton label={gt`Stop reading`} onClick={() => readAloudController.stop()}>
            <SquareIcon className="fill-current" />
          </BarButton>
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
    </ComposerBanner.Root>
  );
}

/** Moves the highlight against the sound, for outputs that play later than the player knows. */
function HighlightTiming() {
  const gt = useGT();
  const settings = useClientSettings((value) => value.readAloud);
  const locale = useFormattingLocale();
  const { min, max, step } = READ_ALOUD_HIGHLIGHT_DELAY;
  const delay = settings.highlightDelay ?? automaticHighlightDelay();
  const change = (highlightDelay: number | null) =>
    void updateClientSettings({ readAloud: { ...settings, highlightDelay } });
  const shift = (by: number) => change(Math.min(max, Math.max(min, delay + by)));
  const seconds = new Intl.NumberFormat(locale, {
    style: "unit",
    unit: "second",
    unitDisplay: "narrow",
    minimumFractionDigits: 2,
    signDisplay: "exceptZero",
  });
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button type="button" size="icon-xs" variant="ghost" aria-label={gt`Highlight timing`} />
        }
      >
        <HighlighterIcon />
      </PopoverTrigger>
      <PopoverPopup side="top" align="end" width="sm" padding="compact">
        <div className="flex flex-col gap-2 text-xs">
          <p className="font-medium">{gt`Highlight timing`}</p>
          <p className="text-muted-foreground">
            {gt`If the highlight runs ahead of the voice, press plus until they match. Remote Desktop and Bluetooth play sound late.`}
          </p>
          <div className="flex items-center gap-1">
            <BarButton label={gt`Highlight earlier`} onClick={() => shift(-step)}>
              <MinusIcon />
            </BarButton>
            <span className="min-w-14 whitespace-nowrap text-center tabular-nums">
              {seconds.format(delay / 1000)}
            </span>
            <BarButton label={gt`Highlight later`} onClick={() => shift(step)}>
              <PlusIcon />
            </BarButton>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="ms-auto"
              disabled={settings.highlightDelay === null}
              onClick={() => change(null)}
            >
              {gt`Automatic`}
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function BarButton(props: {
  readonly label: string;
  /** For a button that turns something on and off. */
  readonly pressed?: boolean;
  readonly onClick: () => void;
  readonly children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant={props.pressed ? "secondary" : "ghost"}
            aria-label={props.label}
            aria-pressed={props.pressed}
            onClick={props.onClick}
          >
            {props.children}
          </Button>
        }
      />
      <TooltipPopup>{props.label}</TooltipPopup>
    </Tooltip>
  );
}
