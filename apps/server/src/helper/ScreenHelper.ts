import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as HelperModel from "./HelperModel.ts";

const EXECUTABLE = "t4-screen-helper.exe";
/** Above the program's own limit, plus the time a person may take over an approval. */
const REPLY_TIMEOUT = "10 minutes";

export const ScreenTaskStatus = Schema.Literals(["done", "stuck", "stopped", "declined"]);

const Reply = Schema.Struct({
  status: ScreenTaskStatus,
  answer: Schema.String,
  window: Schema.optional(Schema.String),
  inputTokens: Schema.Number,
  cachedTokens: Schema.Number,
  outputTokens: Schema.Number,
  actions: Schema.Number,
});
const decodeReply = Schema.decodeUnknownOption(Schema.fromJsonString(Reply));
const encodeRequest = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export interface ScreenTask {
  readonly task: string;
  readonly mode: "show" | "do";
  readonly app?: string | undefined;
}

/** Runs the Windows program that reads the window in front, draws on it and operates it. */
export class ScreenHelper extends Context.Service<
  ScreenHelper,
  {
    readonly run: (task: ScreenTask) => Effect.Effect<typeof Reply.Type, OrchestratorMcpFailure>;
  }
>()("t3/helper/ScreenHelper") {}

/** Where the program is, or none on other systems and in builds without it. */
export const findExecutable = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) !== "win32") return Option.none<string>();
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const candidates = [
    environment.T4_SCREEN_HELPER_PATH,
    // The packaged server runs on the app's own executable, beside its resources.
    path.join(path.dirname(process.execPath), "resources", "screen-helper", EXECUTABLE),
    path.resolve(import.meta.dirname, "../../../../native/screen-helper/dist", EXECUTABLE),
    path.resolve(import.meta.dirname, "../../../native/screen-helper/dist", EXECUTABLE),
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    if (yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
      return Option.some(candidate);
    }
  }
  return Option.none<string>();
});

const failed = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

export const make = Effect.fn("ScreenHelper.make")(function* (executable: string) {
  const model = yield* HelperModel.HelperModel;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const layerScope = yield* Scope.Scope;
  // There is one screen and one mouse.
  const turn = yield* Semaphore.make(1);
  // The last program lives on while its drawings show.
  const shown = yield* Ref.make<Option.Option<Scope.Closeable>>(Option.none());
  const clearShown = Ref.getAndSet(shown, Option.none()).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (scope) => Scope.close(scope, Exit.void),
      }),
    ),
  );

  const start = Effect.fn("ScreenHelper.start")(function* (task: ScreenTask) {
    const { binaryPath, environment } = yield* model.cli;
    const workingDirectory = yield* model.workingDirectory;
    const replies = yield* Queue.unbounded<Option.Option<typeof Reply.Type>>();
    const child = yield* spawner
      .spawn(
        ChildProcess.make(executable, [], {
          cwd: workingDirectory,
          env: environment,
          stdin: {
            stream: Stream.make(
              `${encodeRequest({
                task: task.task,
                mode: task.mode,
                app: task.app,
                claudePath: binaryPath,
                model: HelperModel.HELPER_MODEL,
                workingDirectory,
                callerPids: [process.pid, process.ppid],
              })}\n`,
            ).pipe(Stream.encodeText),
          },
          forceKillAfter: "1 second",
        }),
      )
      .pipe(
        Effect.mapError((cause) => failed(`The screen helper did not start: ${cause.message}`)),
      );
    yield* child.stderr.pipe(Stream.runDrain, Effect.ignore, Effect.forkScoped);
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => {
        const reply = decodeReply(line);
        return Option.isSome(reply) ? Queue.offer(replies, reply) : Effect.void;
      }),
      Effect.ignore,
      Effect.ensuring(Queue.offer(replies, Option.none())),
      Effect.forkScoped,
    );
    const reply = yield* Queue.take(replies).pipe(
      Effect.timeoutOrElse({
        duration: REPLY_TIMEOUT,
        orElse: () => Effect.fail(failed("The screen helper took too long.")),
      }),
    );
    return yield* Effect.fromOption(reply).pipe(
      Effect.mapError(() => failed("The screen helper stopped.")),
    );
  });

  const run = Effect.fn("ScreenHelper.run")(function* (task: ScreenTask) {
    yield* clearShown;
    const scope = yield* Scope.fork(layerScope);
    const reply = yield* start(task).pipe(
      Scope.provide(scope),
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) ? Ref.set(shown, Option.some(scope)) : Scope.close(scope, exit),
      ),
    );
    const { inputTokens, cachedTokens, outputTokens, actions } = reply;
    yield* Effect.logInfo("Screen helper finished").pipe(
      Effect.annotateLogs({ inputTokens, cachedTokens, outputTokens, actions }),
    );
    return reply;
  }, turn.withPermits(1));

  return ScreenHelper.of({ run });
});

export const layer = (executable: string) => Layer.effect(ScreenHelper, make(executable));
