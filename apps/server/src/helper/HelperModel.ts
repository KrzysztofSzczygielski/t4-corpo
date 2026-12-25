import { OrchestratorMcpFailure } from "@t3tools/contracts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import { hasClaudeManagedMcpConfig } from "../provider/Drivers/ClaudeHome.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";

/** The cheapest Claude reads a page or a window well enough; the chat's own model steps in when it doesn't. */
export const HELPER_MODEL = "claude-haiku-5-5";
const ANSWER_TIMEOUT = "60 seconds";

export interface HelperUsage {
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly outputTokens: number;
}

export const NO_USAGE: HelperUsage = { inputTokens: 0, cachedTokens: 0, outputTokens: 0 };

export interface HelperAnswer {
  readonly text: string;
  readonly usage: HelperUsage;
}

export interface HelperConversation {
  readonly ask: (message: string) => Effect.Effect<HelperAnswer, OrchestratorMcpFailure>;
}

export interface HelperCli {
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
}

export class HelperModel extends Context.Service<
  HelperModel,
  {
    /** A conversation with the small model. It ends with the scope. */
    readonly open: (
      systemPrompt: string,
    ) => Effect.Effect<HelperConversation, OrchestratorMcpFailure, Scope.Scope>;
    /** The Claude Code the helpers run on: its first enabled, signed-in instance. */
    readonly cli: Effect.Effect<HelperCli, OrchestratorMcpFailure>;
    /** An empty folder, so no project's instructions reach a helper. */
    readonly workingDirectory: Effect.Effect<string, OrchestratorMcpFailure>;
  }
>()("t3/helper/HelperModel") {}

const unavailable = (message: string) =>
  new OrchestratorMcpFailure({ code: "provider_unavailable", message });

const Tokens = Schema.optional(Schema.NullOr(Schema.Number));
const ResultLine = Schema.Struct({
  type: Schema.Literal("result"),
  is_error: Schema.optional(Schema.Boolean),
  result: Schema.optional(Schema.String),
  usage: Schema.optional(
    Schema.Struct({
      input_tokens: Tokens,
      cache_creation_input_tokens: Tokens,
      cache_read_input_tokens: Tokens,
      output_tokens: Tokens,
    }),
  ),
});
const decodeResultLine = Schema.decodeUnknownOption(Schema.fromJsonString(ResultLine));
const encodeLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;

  const cli = Effect.gen(function* () {
    for (const instance of yield* registry.listInstances) {
      if (!instance.enabled || instance.helperCli === undefined) continue;
      const snapshot = yield* instance.snapshot.getSnapshot;
      if (snapshot.installed && snapshot.auth.status !== "unauthenticated") {
        return instance.helperCli;
      }
    }
    return yield* unavailable(
      "The helper needs Claude Code, installed and signed in on this computer. Do the work yourself with the other tools.",
    );
  });

  const workingDirectory = Effect.gen(function* () {
    const directory = path.join(config.providerStatusCacheDir, "claude-helper");
    yield* fileSystem.makeDirectory(directory, { recursive: true });
    return directory;
  }).pipe(Effect.mapError((cause) => unavailable(`The helper has no folder: ${cause.message}`)));

  const open = Effect.fn("HelperModel.open")(function* (systemPrompt: string) {
    const { binaryPath, environment } = yield* cli;
    const cwd = yield* workingDirectory;
    const managedMcpConfig = yield* hasClaudeManagedMcpConfig().pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
    );
    const command = yield* resolveSpawnCommand(
      binaryPath,
      [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--model",
        HELPER_MODEL,
        "--effort",
        "low",
        "--tools",
        "",
        ...(managedMcpConfig ? [] : ["--strict-mcp-config"]),
        "--setting-sources",
        "",
        "--disable-slash-commands",
        "--no-session-persistence",
        "--permission-mode",
        "dontAsk",
        "--system-prompt",
        systemPrompt,
      ],
      { env: environment },
    );
    const input = yield* Queue.unbounded<string>();
    const answers = yield* Queue.unbounded<Option.Option<typeof ResultLine.Type>>();
    const child = yield* spawner
      .spawn(
        ChildProcess.make(command.command, command.args, {
          cwd,
          env: environment,
          shell: command.shell,
          stdin: { stream: Stream.fromQueue(input).pipe(Stream.encodeText) },
          forceKillAfter: "1 second",
        }),
      )
      .pipe(Effect.mapError((cause) => unavailable(`The helper did not start: ${cause.message}`)));
    yield* child.stderr.pipe(Stream.runDrain, Effect.ignore, Effect.forkScoped);
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => {
        const result = decodeResultLine(line);
        return Option.isSome(result) ? Queue.offer(answers, result) : Effect.void;
      }),
      Effect.ignore,
      // Its end answers whoever still waits.
      Effect.ensuring(Queue.offer(answers, Option.none())),
      Effect.forkScoped,
    );
    const ask = Effect.fn("HelperModel.ask")(function* (message: string) {
      yield* Queue.offer(
        input,
        `${encodeLine({
          type: "user",
          message: { role: "user", content: [{ type: "text", text: message }] },
          parent_tool_use_id: null,
        })}\n`,
      );
      const answer = yield* Queue.take(answers).pipe(
        Effect.timeoutOrElse({
          duration: ANSWER_TIMEOUT,
          orElse: () => Effect.fail(unavailable("The helper took too long to answer.")),
        }),
      );
      if (Option.isNone(answer)) return yield* unavailable("The helper stopped.");
      const { is_error, result = "", usage } = answer.value;
      if (is_error === true)
        return yield* unavailable(`The helper failed: ${result.slice(0, 300)}`);
      return {
        text: result,
        usage: {
          inputTokens: (usage?.input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0),
          cachedTokens: usage?.cache_read_input_tokens ?? 0,
          outputTokens: usage?.output_tokens ?? 0,
        },
      };
    });
    return { ask };
  });

  return HelperModel.of({ open, cli, workingDirectory });
});

export const layer = Layer.effect(HelperModel, make);
