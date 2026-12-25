// oxlint-disable effecttsgo/global-timers -- imperative WebSocket callbacks own and clear their response deadline.
import { msg } from "gt-i18n";
import { translatableError } from "../errors/translatable.ts";
import {
  SPEECH_STREAM_MAX_CHUNK_BYTES,
  SPEECH_STREAM_MAX_CONTEXT_CHARS,
  type SpeechAudioEncoding,
  SpeechStreamEvent,
  type SpeechStreamText,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { encodeSpeechPcm16 } from "@t3tools/shared/speech";

const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(SpeechStreamEvent));

/** Audio stays bounded while the environment acknowledges a small send window. */
export function openSpeechStream(input: {
  readonly url: string;
  readonly options: SpeechTranscriptionOptions;
  /** PCM16 only when the environment's speech status advertises `supportsStreamPcm16`. */
  readonly audioEncoding?: SpeechAudioEncoding;
  /** False asks the environment to acknowledge audio without transcript text. */
  readonly partialText?: boolean;
  /** The text in front of the first words, only for an environment that reads `move`. */
  readonly before?: string;
  readonly signal: AbortSignal;
  readonly canSend: () => boolean;
  /** What was said since the last `move`, as understood so far. */
  readonly onText: (text: SpeechStreamText) => void;
  /** The finished words of a place that `move` left: one call for each move, in order. */
  readonly onPassage?: ((text: string) => void) | undefined;
  readonly onError: (error: Error) => void;
  readonly createSocket?: (url: string) => WebSocket;
}) {
  input.signal.throwIfAborted();
  const socket = (input.createSocket ?? ((url) => new WebSocket(url)))(input.url);
  let resolveFinal!: (text: string) => void;
  let rejectFinal!: (error: Error) => void;
  const final = new Promise<string>((resolve, reject) => {
    resolveFinal = resolve;
    rejectFinal = reject;
  });
  // A capture failure can precede stop(), when nobody is awaiting the final result yet.
  void final.catch(() => undefined);
  // Buffer raw sub-chunks and coalesce once at send time to avoid O(n^2) tail reallocations.
  // A string is the command between the audio around it.
  let pending: (Uint8Array | string)[] = [];
  const inFlight: number[] = [];
  let finishing = false;
  let finishSent = false;
  let closed = false;
  let isReady = false;
  let revision = -1;
  // Until a move is answered, live text can still hold the words from before it.
  let unanswered = 0;
  let isFirstPassage = input.before !== undefined;
  let timer: ReturnType<typeof setTimeout>;
  const cleanup = () => {
    clearTimeout(timer);
    input.signal.removeEventListener("abort", abort);
    pending = [];
  };
  /** The audio before the next command, as much as one frame holds. */
  const takeChunk = (): Uint8Array<ArrayBuffer> => {
    let size = 0;
    for (const chunk of pending) {
      if (typeof chunk === "string" || size >= SPEECH_STREAM_MAX_CHUNK_BYTES) break;
      size = Math.min(size + chunk.byteLength, SPEECH_STREAM_MAX_CHUNK_BYTES);
    }
    const first = pending[0] as Uint8Array;
    if (
      first.byteLength === size &&
      first.byteOffset === 0 &&
      size === first.buffer.byteLength &&
      first.buffer instanceof ArrayBuffer
    ) {
      pending.shift();
      return first as Uint8Array<ArrayBuffer>;
    }
    const out = new Uint8Array(size);
    let written = 0;
    while (written < size) {
      const head = pending[0] as Uint8Array;
      const take = Math.min(head.byteLength, size - written);
      out.set(head.subarray(0, take), written);
      written += take;
      if (take === head.byteLength) pending.shift();
      else pending[0] = head.subarray(take);
    }
    return out;
  };
  const fail = (error: Error, notify = true) => {
    if (closed) return;
    closed = true;
    cleanup();
    rejectFinal(error);
    socket.close();
    if (notify) input.onError(error);
  };
  const armTimeout = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () => fail(translatableError(msg("Live transcription stopped responding."))),
      120_000,
    );
  };
  const abort = () => fail(translatableError(msg("Voice transcription was cancelled.")), false);
  const pump = () => {
    if (!isReady || closed || finishSent) return;
    if (!input.canSend()) return fail(translatableError(msg("Voice consent was revoked.")));
    while (pending.length > 0) {
      const next = pending[0]!;
      if (typeof next === "string") {
        pending.shift();
        socket.send(next);
        continue;
      }
      if (inFlight.length >= 2) break;
      const chunk = takeChunk();
      inFlight.push(chunk.byteLength);
      socket.send(chunk);
      armTimeout();
    }
    // The environment handles frames in order, so finish follows the last audio at once
    // instead of a round trip later.
    if (finishing && pending.length === 0) {
      finishSent = true;
      socket.send(JSON.stringify({ type: "finish" }));
      armTimeout();
    }
  };
  const move = (before: string) => {
    unanswered += 1;
    pending.push(
      JSON.stringify({ type: "move", before: before.slice(-SPEECH_STREAM_MAX_CONTEXT_CHARS) }),
    );
  };
  const takePassages = (passages: readonly string[] = []) => {
    for (const passage of passages) {
      if (unanswered === 0) throw translatableError(msg("Unexpected speech stream response."));
      unanswered -= 1;
      // Nothing was said before the first place, which only told the environment where it is.
      if (isFirstPassage) isFirstPassage = false;
      else input.onPassage?.(passage);
    }
  };
  if (input.before !== undefined) move(input.before);
  socket.addEventListener("open", () => {
    if (!input.canSend()) return fail(translatableError(msg("Voice consent was revoked.")));
    if (!closed)
      socket.send(
        JSON.stringify({
          type: "start",
          options: input.options,
          ...(input.audioEncoding === "pcm16" ? { audioEncoding: "pcm16" } : {}),
          ...(input.partialText === false ? { partialText: false } : {}),
        }),
      );
  });
  socket.addEventListener("message", (event) => {
    if (closed) return;
    if (!input.canSend()) return fail(translatableError(msg("Voice consent was revoked.")));
    try {
      const message = decodeEvent(event.data);
      switch (message.type) {
        case "ready":
          if (isReady) throw translatableError(msg("Unexpected speech stream response."));
          isReady = true;
          clearTimeout(timer);
          pump();
          break;
        case "update":
          if (!inFlight.length || message.revision < revision)
            throw translatableError(msg("Unexpected speech stream response."));
          revision = message.revision;
          inFlight.shift();
          clearTimeout(timer);
          takePassages(message.passages);
          if (message.text && unanswered === 0) input.onText(message.text);
          pump();
          if (inFlight.length || finishSent) armTimeout();
          break;
        case "finished":
          if (!finishSent) throw translatableError(msg("Unexpected speech stream response."));
          takePassages(message.passages);
          closed = true;
          cleanup();
          resolveFinal(message.text);
          socket.close();
          break;
        case "error":
          fail(new Error(message.message));
      }
    } catch (error) {
      fail(
        error instanceof Error ? error : translatableError(msg("Invalid speech stream response.")),
      );
    }
  });
  socket.addEventListener("close", () =>
    fail(translatableError(msg("The voice connection closed. Please record again."))),
  );
  socket.addEventListener("error", () =>
    fail(translatableError(msg("Could not connect to live transcription."))),
  );
  input.signal.addEventListener("abort", abort, { once: true });
  armTimeout();
  if (input.signal.aborted) abort();
  return {
    feed: (pcm: Float32Array) => {
      if (closed || finishing) return;
      const bytes =
        input.audioEncoding === "pcm16"
          ? encodeSpeechPcm16(pcm)
          : new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength).slice();
      if (bytes.byteLength > 0) pending.push(bytes);
      try {
        pump();
      } catch {
        fail(translatableError(msg("Could not send microphone audio.")));
      }
    },
    /** The words said from now on go after `before`; only where `supportsStreamMoves` is set. */
    move: (before: string) => {
      if (closed || finishing) return;
      // Sent with the audio after it, which is also what answers it.
      move(before);
    },
    finish: () => {
      finishing = true;
      try {
        pump();
      } catch {
        fail(translatableError(msg("Could not finish live transcription.")));
      }
      return final;
    },
    cancel: abort,
  };
}
