import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  type AgentSessionEvent,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionFactory,
  getAgentDir,
  loadSkills,
  type ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  stripFrontmatter,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createChildPolicyExtension } from "./policy.ts";
import {
  addUsage,
  DELIVERY_MODES,
  type DeliveryMode,
  emptyUsage,
  type LiveChildHandle,
  type ResolvedLaunchSpec,
  type RunnerCallbacks,
  type RunOutcome,
  SpawnError,
  type T3RuntimeMode,
  type UsageTotals,
} from "./types.ts";

function extractAssistantText(message: AssistantMessage): string {
  return message.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("");
}

function createPeerMessagingExtension(
  childId: string,
  childName: string,
  callbacks: RunnerCallbacks,
): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name: "peer_list",
      label: "List Peers",
      description: "List sibling subagents in this session with their IDs, names, and states.",
      parameters: Type.Object({}),
      async execute() {
        const peers = (callbacks.listPeers?.(childId) ?? []).filter((p) => p.id !== childId);
        const text =
          peers.length === 0
            ? "No other active subagents."
            : peers
                .map(
                  (p) =>
                    `${p.id} | ${p.name} (${p.state})${p.task ? `: ${p.task.slice(0, 120)}` : ""}`,
                )
                .join("\n");
        return {
          content: [{ type: "text", text }],
          details: { peers },
        };
      },
    });

    pi.registerTool({
      name: "peer_send",
      label: "Message Peer",
      description:
        "Send a message to another subagent by ID. Modes: steer (default), followUp, or interrupt.",
      parameters: Type.Object({
        id: Type.String({ description: "Recipient subagent ID" }),
        message: Type.String({ description: "Message text to deliver" }),
        mode: Type.Optional(
          Type.Unsafe<DeliveryMode>({
            type: "string",
            enum: [...DELIVERY_MODES],
            description: "Delivery mode when recipient is busy: steer, followUp, or interrupt",
          }),
        ),
      }),
      async execute(_toolCallId, params) {
        if (!callbacks.sendPeerMessage) {
          throw new Error("Peer messaging is not enabled.");
        }
        const mode: DeliveryMode =
          params.mode && (DELIVERY_MODES as readonly string[]).includes(params.mode)
            ? params.mode
            : "steer";
        const summary = await callbacks.sendPeerMessage({
          fromChildId: childId,
          fromName: childName,
          toChildId: params.id,
          message: params.message,
          mode,
        });
        return {
          content: [{ type: "text", text: summary }],
          details: { to: params.id, mode },
        };
      },
    });
  };
}

function loadRequestedSkillsText(
  skillNames: readonly string[],
  cwd: string,
  agentDir: string,
  projectTrusted: boolean,
  allowDisableModelInvocation: boolean,
): string | undefined {
  if (skillNames.length === 0) return undefined;
  const loaded = loadSkills({
    cwd: projectTrusted ? cwd : agentDir,
    agentDir,
    skillPaths: [],
    includeDefaults: true,
  });

  const byName = new Map(loaded.skills.map((s) => [s.name.toLowerCase(), s]));
  const missing: string[] = [];
  const blocks: string[] = [];

  for (const name of skillNames) {
    const skill = byName.get(name.toLowerCase());
    if (!skill || (!allowDisableModelInvocation && skill.disableModelInvocation)) {
      missing.push(name);
      continue;
    }
    try {
      const content = stripFrontmatter(readFileSync(skill.filePath, "utf8")).trim();
      blocks.push(`<skill name="${skill.name}">\n${content}\n</skill>`);
    } catch {
      missing.push(name);
    }
  }

  if (missing.length > 0) {
    throw new SpawnError(`Unavailable skill(s): ${missing.join(", ")}.`);
  }

  return blocks.length > 0 ? blocks.join("\n\n") : undefined;
}

function buildAppendSystemPrompts(
  spec: ResolvedLaunchSpec,
  skillsText: string | undefined,
): string[] {
  const parts: string[] = [
    [
      `You are a delegated specialist ("${spec.name}") operating as a child session.`,
      "Focus strictly on your assigned task and return a clear, self-contained final response.",
      spec.tools.length === 0
        ? "You have been launched intentionally with zero tools; reason solely from the supplied context."
        : "",
    ]
      .filter(Boolean)
      .join(" "),
  ];

  if (spec.role?.trim()) {
    parts.push(`## Specialist Role\n\n${spec.role.trim()}`);
  }

  if (skillsText) {
    parts.push(`## Loaded Skills\n\n${skillsText}`);
  }

  return parts;
}

export interface OpenSessionOptions {
  childId: string;
  runId: string;
  task: string;
  spec: ResolvedLaunchSpec;
  sessionFile?: string;
  transcriptDir?: string;
  agentDir?: string;
  projectTrusted: boolean;
  runtimeMode: T3RuntimeMode | undefined;
  isBackground: () => boolean;
  backgroundMutationsInRestrictedMode: boolean;
  defaultBashTimeoutSeconds?: number;
  /** True when skills came from a user-authored profile rather than a model tool call. */
  skillsFromProfile?: boolean;
  modelRegistry?: ModelRegistry;
  callbacks: RunnerCallbacks;
}

export interface SdkRunnerOptions {
  agentDir?: string;
  /** Optional pre-configured ModelRuntime (primarily for offline tests). */
  modelRuntime?: ModelRuntime;
  /** Optional hook invoked right after createAgentSession (e.g. attach synthetic stream in tests). */
  configureSession?: (session: AgentSession, childId: string) => void;
}

/**
 * Shared in-process Pi SDK runner.
 *
 * Uses Pi's public `createAgentSession()` + `DefaultResourceLoader` directly:
 * - Zero RPC subprocess fleet (Pi's built-in `bash` already kills process trees on AbortSignal).
 * - Native Pi JSONL child sessions (`SessionManager.create` / `SessionManager.open`).
 * - Native Pi extension loading (`additionalExtensionPaths`) so extensions like `fast/index.ts`
 *   work in children without a custom hook bridge.
 */
export class SdkSessionRunner {
  private readonly agentDir: string;
  private readonly injectedRuntime?: ModelRuntime;
  private sharedRuntime?: Promise<ModelRuntime>;
  private readonly configureSession?: (session: AgentSession, childId: string) => void;

  constructor(options: SdkRunnerOptions = {}) {
    this.agentDir = options.agentDir ?? getAgentDir();
    this.injectedRuntime = options.modelRuntime;
    this.configureSession = options.configureSession;
  }

  private async getModelRuntime(modelRegistry?: ModelRegistry): Promise<ModelRuntime> {
    if (this.injectedRuntime) return this.injectedRuntime;

    // Prefer the parent's ModelRuntime if exposed, so dynamically registered providers
    // (such as ollama-auto-models) and in-memory OAuth state stay consistent.
    const candidate = (modelRegistry as unknown as { runtime?: unknown } | undefined)?.runtime;
    if (
      candidate &&
      typeof candidate === "object" &&
      typeof (candidate as ModelRuntime).streamSimple === "function" &&
      typeof (candidate as ModelRuntime).getModel === "function"
    ) {
      return candidate as ModelRuntime;
    }

    this.sharedRuntime ??= ModelRuntime.create({
      authPath: join(this.agentDir, "auth.json"),
      modelsPath: join(this.agentDir, "models.json"),
      modelsStorePath: join(this.agentDir, "models-store.json"),
    });
    return this.sharedRuntime;
  }

  private resolveSdkModel(
    runtime: ModelRuntime,
    ref: { provider: string; id: string },
    modelRegistry?: ModelRegistry,
  ): Model<Api> {
    const fromRuntime = runtime.getModel(ref.provider, ref.id);
    if (fromRuntime) return fromRuntime;

    const fromRegistry = modelRegistry?.find(ref.provider, ref.id);
    if (fromRegistry) return fromRegistry;

    throw new SpawnError(
      `Model "${ref.provider}/${ref.id}" could not be resolved in child ModelRuntime.`,
    );
  }

  async openSession(options: OpenSessionOptions): Promise<LiveChildHandle> {
    const agentDir = options.agentDir ?? this.agentDir;
    const runtime = await this.getModelRuntime(options.modelRegistry);
    const model = this.resolveSdkModel(runtime, options.spec.model, options.modelRegistry);

    const skillsText =
      options.spec.skills && options.spec.skills.length > 0
        ? loadRequestedSkillsText(
            options.spec.skills,
            options.spec.cwd,
            agentDir,
            options.projectTrusted,
            options.skillsFromProfile === true,
          )
        : undefined;

    const settingsManager = SettingsManager.inMemory(
      {},
      { projectTrusted: options.projectTrusted },
    );

    const extensionFactories: ExtensionFactory[] = [
      createChildPolicyExtension({
        childId: options.childId,
        childName: options.spec.name,
        cwd: options.spec.cwd,
        allowedTools: options.spec.tools,
        allowPeerTools: options.spec.peerMessaging,
        runtimeMode: options.runtimeMode,
        background: options.isBackground,
        backgroundMutationsInRestrictedMode: options.backgroundMutationsInRestrictedMode,
        defaultBashTimeoutSeconds: options.defaultBashTimeoutSeconds,
        requestApproval: options.callbacks.requestApproval,
      }),
    ];

    if (options.spec.peerMessaging) {
      extensionFactories.push(
        createPeerMessagingExtension(options.childId, options.spec.name, options.callbacks),
      );
    }

    const missingChildExtensions: string[] = [];
    const validChildExtensions: string[] = [];
    for (const extPath of options.spec.childExtensions) {
      if (existsSync(extPath)) validChildExtensions.push(extPath);
      else missingChildExtensions.push(extPath);
    }
    if (missingChildExtensions.length > 0) {
      options.callbacks.onMissingChildExtensions?.(missingChildExtensions);
    }
    const appendSystemPrompt = buildAppendSystemPrompts(options.spec, skillsText);

    const resourceLoader = new DefaultResourceLoader({
      cwd: options.spec.cwd,
      agentDir,
      settingsManager,
      noExtensions: true,
      disabledBuiltinExtensions: ["mcp", "codemode", "tool-search"],
      additionalExtensionPaths: validChildExtensions,
      extensionFactories,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: !options.spec.projectContext,
      appendSystemPrompt,
    });
    await resourceLoader.reload();

    const sessionManager =
      options.sessionFile && existsSync(options.sessionFile)
        ? SessionManager.open(options.sessionFile)
        : options.transcriptDir
          ? SessionManager.create(options.spec.cwd, options.transcriptDir)
          : SessionManager.inMemory(options.spec.cwd);

    const effectiveToolSelection = options.spec.peerMessaging
      ? [...options.spec.tools, "peer_list", "peer_send"]
      : [...options.spec.tools];

    const { session } = await createAgentSession({
      cwd: options.spec.cwd,
      agentDir,
      modelRuntime: runtime,
      model,
      ...(options.spec.thinking ? { thinkingLevel: options.spec.thinking } : {}),
      tools: effectiveToolSelection,
      ...(effectiveToolSelection.length === 0 ? { noTools: "all" as const } : {}),
      settingsManager,
      resourceLoader,
      sessionManager,
    });

    await session.bindExtensions({});
    this.configureSession?.(session, options.childId);

    const activeTools = session.getActiveToolNames();
    const allTools = session.getAllTools().map((t) => t.name);

    return new SdkChildHandle(session, activeTools, allTools, options);
  }
}

class SdkChildHandle implements LiveChildHandle {
  readonly sessionId: string;
  readonly sessionFile: string | undefined;
  readonly activeTools: string[];
  readonly allTools: string[];

  private readonly session: AgentSession;
  private readonly options: OpenSessionOptions;
  private disposed = false;
  private cancelling = false;

  constructor(
    session: AgentSession,
    activeTools: string[],
    allTools: string[],
    options: OpenSessionOptions,
  ) {
    this.session = session;
    this.sessionId = session.sessionId;
    this.sessionFile = session.sessionFile;
    this.activeTools = activeTools;
    this.allTools = allTools;
    this.options = options;
  }

  isStreaming(): boolean {
    return !this.disposed && this.session.isStreaming;
  }

  async runPrompt(promptText: string): Promise<RunOutcome> {
    if (this.disposed) {
      throw new SpawnError("Child session has already been disposed.");
    }
    this.cancelling = false;

    let lastText = "";
    let lastError: string | undefined;
    let lastStopReason: string | undefined;
    let lastTool: string | undefined;
    let settledAborted = false;
    let totalUsage: UsageTotals = emptyUsage();
    let settled = false;
    let resolveSettled: (() => void) | undefined;
    const toolArgsById = new Map<string, unknown>();

    const settledPromise = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });

    const emitProgress = (status: "running" | "completed" | "failed" | "cancelled") => {
      this.options.callbacks.onProgress?.({
        childId: this.options.childId,
        runId: this.options.runId,
        name: this.options.spec.name,
        task: this.options.task,
        model: `${this.options.spec.model.provider}/${this.options.spec.model.id}`,
        status,
        text: lastText,
        lastTool,
        error: lastError,
        stopReason: lastStopReason,
      });
    };

    const unsubscribe = this.session.subscribe((event: AgentSessionEvent) => {
      if (event.type === "tool_execution_start") {
        lastTool = event.toolName;
        toolArgsById.set(event.toolCallId, event.args);
        emitProgress("running");
        return;
      }

      if (event.type === "tool_execution_end") {
        const input = toolArgsById.get(event.toolCallId);
        toolArgsById.delete(event.toolCallId);
        this.options.callbacks.onToolEnd?.({
          toolName: event.toolName,
          input,
          result: event.result,
          isError: event.isError,
        });
        return;
      }

      if (event.type === "message_update") {
        const assistantEvent = event.assistantMessageEvent;
        if (assistantEvent.type === "text_delta") {
          lastText += assistantEvent.delta;
          emitProgress("running");
        }
        return;
      }

      if (event.type === "message_end") {
        const msg = event.message;
        if (msg.role === "assistant") {
          const text = extractAssistantText(msg);
          if (text) lastText = text;
          lastStopReason = msg.stopReason;
          if (msg.errorMessage) lastError = msg.errorMessage;
          this.options.callbacks.onAssistantMessage?.({
            text,
            errorMessage: msg.errorMessage,
          });
          if (msg.usage) {
            const delta: UsageTotals = {
              input: msg.usage.input ?? 0,
              output: msg.usage.output ?? 0,
              cacheRead: msg.usage.cacheRead ?? 0,
              cacheWrite: msg.usage.cacheWrite ?? 0,
              totalTokens: msg.usage.totalTokens ?? 0,
              cost: msg.usage.cost?.total ?? 0,
            };
            totalUsage = addUsage(totalUsage, delta);
            this.options.callbacks.onUsage?.({
              provider: msg.provider,
              model: msg.model,
              usage: msg.usage,
            });
          }
          emitProgress("running");
        }
        return;
      }

      if (event.type === "agent_settled") {
        settledAborted = event.aborted;
        if (!settled) {
          settled = true;
          resolveSettled?.();
        }
      }
    });

    try {
      await this.session.prompt(promptText);
      await this.session.waitForIdle();
      if (!settled) {
        // Guard against any edge case where prompt resolves right before agent_settled fires.
        await Promise.race([
          settledPromise,
          new Promise<void>((resolve) => setTimeout(resolve, 250)),
        ]);
      }

      const wasCancelled =
        this.cancelling || settledAborted || lastStopReason === "aborted";
      const failed = !wasCancelled && (lastStopReason === "error" || Boolean(lastError));

      const status: RunOutcome["status"] = wasCancelled
        ? "cancelled"
        : failed
          ? "failed"
          : "completed";

      emitProgress(status);

      return {
        status,
        text: lastText,
        error: lastError,
        stopReason: lastStopReason ?? (wasCancelled ? "aborted" : "stop"),
        exitCode: status === "completed" ? 0 : 1,
        usage: totalUsage,
      };
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      const status: RunOutcome["status"] = this.cancelling ? "cancelled" : "failed";
      lastError = errorMessage;
      emitProgress(status);
      return {
        status,
        text: lastText,
        error: errorMessage,
        stopReason: status === "cancelled" ? "aborted" : "error",
        exitCode: 1,
        usage: totalUsage,
      };
    } finally {
      unsubscribe();
    }
  }

  async deliverMessage(text: string, mode: DeliveryMode): Promise<{ dropped: number }> {
    if (this.disposed) {
      throw new SpawnError("Cannot deliver message to a disposed child session.");
    }
    if (this.cancelling) {
      throw new SpawnError("Child session is currently cancelling.");
    }

    if (mode === "interrupt") {
      const cleared = this.session.clearQueue();
      const dropped = cleared.steering.length + cleared.followUp.length;
      await this.session.abort();
      await this.session.waitForIdle();
      return { dropped };
    }

    if (mode === "steer") {
      await this.session.steer(text, undefined, { source: "extension" });
      return { dropped: 0 };
    }

    await this.session.followUp(text, undefined, { source: "extension" });
    return { dropped: 0 };
  }

  async cancel(): Promise<void> {
    if (this.disposed) return;
    this.cancelling = true;
    // Clear pending queues first so abort cannot immediately kick off queued follow-ups.
    this.session.clearQueue();
    try {
      await this.session.abort();
    } catch {
      // Ignore abort errors during teardown.
    }
    try {
      await this.session.waitForIdle();
    } catch {
      // Ignore wait errors during teardown.
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.session.dispose();
    } catch {
      // Best-effort cleanup.
    }
  }
}
