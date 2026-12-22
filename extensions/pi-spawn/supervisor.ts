import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ChildChatLogger } from "./chat-log.ts";
import { loadSpawnConfig, readT3RuntimeMode } from "./config.ts";
import { resolveChildModel, resolveEffectiveTools } from "./policy.ts";
import { resolveProfile } from "./profiles.ts";
import { SdkSessionRunner } from "./runner.ts";
import { SupervisorStore } from "./store.ts";
import { T3AsyncPresenter } from "./t3.ts";
import {
  addUsage,
  type ChildRecord,
  type DeliveryMode,
  emptyUsage,
  isThinkingLevel,
  type LiveChildHandle,
  type PeerInfo,
  type ProgressSnapshot,
  type ResolvedLaunchSpec,
  type RunRecord,
  type SpawnConfig,
  SpawnError,
  type SpawnRequest,
  type T3RuntimeMode,
  type ToolApprovalRequest,
} from "./types.ts";

function shortId(prefix: string): string {
  return `${prefix}_${randomBytes(3).toString("hex")}`;
}

function resolveWorkingDir(baseCwd: string, requested?: string): string {
  const cwd = resolve(baseCwd, requested ?? ".");
  let stat;
  try {
    stat = statSync(cwd);
  } catch {
    throw new SpawnError(`Working directory not found: ${cwd}`);
  }
  if (!stat.isDirectory()) {
    throw new SpawnError(`Working directory is not a directory: ${cwd}`);
  }
  return cwd;
}

function createChildWorktree(
  baseCwd: string,
  childId: string,
  agentDir: string | undefined,
  persistent: boolean,
): { worktreePath: string; repoRoot: string } {
  let repoRoot: string;
  try {
    repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: baseCwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    throw new SpawnError(`worktree: true requires a Git repository (cwd: ${baseCwd}).`);
  }

  try {
    execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    throw new SpawnError(`worktree: true requires at least one commit (HEAD) in ${repoRoot}.`);
  }

  const worktreesBase = persistent
    ? join(agentDir ?? getAgentDir(), "pi-spawn", "worktrees")
    : join(tmpdir(), "pi-spawn-worktrees");
  mkdirSync(worktreesBase, { recursive: true });
  const worktreePath = join(worktreesBase, childId);

  try {
    execFileSync("git", ["worktree", "add", "--detach", worktreePath, "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SpawnError(`Failed to create Git worktree at ${worktreePath}: ${detail}`);
  }

  return { worktreePath, repoRoot };
}

function cleanupChildWorktree(child: ChildRecord): "removed" | "preserved-dirty" | undefined {
  if (!child.worktreePath || !existsSync(child.worktreePath)) return undefined;
  try {
    const status = execFileSync("git", ["status", "--porcelain"], {
      cwd: child.worktreePath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (status.length > 0) {
      return "preserved-dirty";
    }
    const repoRoot = child.worktreeRepoRoot ?? child.worktreePath;
    execFileSync("git", ["worktree", "remove", child.worktreePath], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return "removed";
  } catch {
    return "preserved-dirty";
  }
}

function summarizeInputForApproval(input: unknown): string {
  if (typeof input !== "object" || input === null) return String(input ?? "");
  const record = input as Record<string, unknown>;
  if (typeof record.command === "string") return record.command.slice(0, 240);
  if (typeof record.path === "string") return record.path;
  if (typeof record.file_path === "string") return record.file_path;
  try {
    return JSON.stringify(input).slice(0, 240);
  } catch {
    return "(unserializable input)";
  }
}

interface ActiveRunEntry {
  childId: string;
  runId: string;
  handle: LiveChildHandle;
  promise: Promise<RunRecord>;
  isBackground: boolean;
  /** Suppresses completion delivery when interrupted for replacement or claimed by wait(). */
  suppressDelivery: boolean;
  progressListeners: Set<(snapshot: ProgressSnapshot) => void>;
}

interface PendingParentDelivery {
  childId: string;
  runId: string;
  content: string;
  details: Record<string, unknown>;
}

export interface SupervisorOptions {
  pi?: Pick<ExtensionAPI, "sendMessage" | "appendUsage">;
  agentDir?: string;
  configOverrides?: Partial<SpawnConfig>;
  runtimeMode?: T3RuntimeMode;
  runner?: SdkSessionRunner;
}

export class SpawnSupervisor {
  private readonly pi?: Pick<ExtensionAPI, "sendMessage" | "appendUsage">;
  private readonly agentDir?: string;
  private readonly configOverrides?: Partial<SpawnConfig>;
  private readonly runtimeModeOverride?: T3RuntimeMode;
  private readonly runner: SdkSessionRunner;

  private ctx?: ExtensionContext;
  private store?: SupervisorStore;
  private chatLogger: ChildChatLogger = new ChildChatLogger(undefined);
  private config: SpawnConfig;
  private t3: T3AsyncPresenter;

  private readonly activeRuns = new Map<string, ActiveRunEntry>();
  private readonly pendingDeliveries: PendingParentDelivery[] = [];
  private readonly stateListeners = new Set<() => void>();
  private readonly warnedMissingExtensions = new Set<string>();
  private disposed = false;

  constructor(options: SupervisorOptions = {}) {
    this.pi = options.pi;
    this.agentDir = options.agentDir;
    this.configOverrides = options.configOverrides;
    this.runtimeModeOverride = options.runtimeMode;
    this.runner = options.runner ?? new SdkSessionRunner({ agentDir: options.agentDir });
    this.config = loadSpawnConfig({
      agentDir: this.agentDir,
      overrides: this.configOverrides,
    });
    this.t3 = new T3AsyncPresenter(this.config.t3Compat);
  }

  getConfig(): SpawnConfig {
    return this.config;
  }

  getRuntimeMode(): T3RuntimeMode | undefined {
    return this.runtimeModeOverride ?? readT3RuntimeMode();
  }

  getT3Presenter(): T3AsyncPresenter {
    return this.t3;
  }

  attachSession(ctx: ExtensionContext): void {
    this.disposed = false;
    this.ctx = ctx;
    const projectTrusted =
      typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : true;
    this.config = loadSpawnConfig({
      agentDir: this.agentDir,
      cwd: ctx.cwd,
      projectTrusted,
      overrides: this.configOverrides,
    });
    this.t3 = new T3AsyncPresenter(this.config.t3Compat);

    const parentSessionId = ctx.sessionManager.getSessionId();
    const persistent = ctx.sessionManager.getSessionFile() !== undefined;
    this.store = new SupervisorStore({
      parentSessionId,
      persistent,
      agentDir: this.agentDir,
    });
    this.chatLogger = new ChildChatLogger(this.store.chatsDir);
    this.notifyStateChange();
  }

  subscribe(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  private notifyStateChange(): void {
    for (const listener of [...this.stateListeners]) {
      try {
        listener();
      } catch {
        // Ignore UI listener errors.
      }
    }
  }

  readChatExcerpt(childId: string, maxChars = 1800): string {
    const child = this.getChild(childId);
    if (!child) throw new SpawnError(`No subagent found with id "${childId}".`);
    return this.chatLogger.readExcerpt(child, maxChars);
  }

  updateContext(ctx: ExtensionContext): void {
    this.ctx = ctx;
    if (!this.store) {
      this.attachSession(ctx);
    }
  }

  private ensureReady(ctx?: ExtensionContext): {
    ctx: ExtensionContext;
    store: SupervisorStore;
  } {
    if (ctx) this.updateContext(ctx);
    if (!this.ctx || !this.store) {
      throw new SpawnError("pi-spawn supervisor is not attached to a Pi session.");
    }
    return { ctx: this.ctx, store: this.store };
  }

  listChildren(): ChildRecord[] {
    return this.store ? this.store.listChildren() : [];
  }

  getChild(id: string): ChildRecord | undefined {
    return this.store?.getChild(id);
  }

  activeCount(): number {
    return this.activeRuns.size;
  }

  private buildTaskPrompt(task: string, context?: string): string {
    const trimmedTask = task.trim();
    const trimmedContext = context?.trim();
    if (!trimmedContext) return trimmedTask;
    return `## Context\n\n${trimmedContext}\n\n## Task\n\n${trimmedTask}`;
  }

  /**
   * Launch a new specialist OR continue an existing child by `id`.
   * Foreground (`wait: true`) and background (`wait: false`) share one lifecycle.
   */
  async spawnOrContinue(
    request: SpawnRequest,
    ctx: ExtensionContext,
    options: {
      toolCallId?: string;
      signal?: AbortSignal;
      onProgress?: (snapshot: ProgressSnapshot) => void;
    } = {},
  ): Promise<{ child: ChildRecord; run: RunRecord; waited: boolean }> {
    const { store } = this.ensureReady(ctx);
    const task = request.task.trim();
    if (!task) {
      throw new SpawnError("Task must not be empty.");
    }

    const wait = request.wait ?? this.config.defaultWait;
    let child: ChildRecord;
    let skillsFromProfile = false;

    if (request.id) {
      const existing = store.getChild(request.id);
      if (!existing) {
        throw new SpawnError(`No subagent found with id "${request.id}".`);
      }
      if (this.activeRuns.has(existing.id)) {
        throw new SpawnError(
          `Subagent "${existing.id}" (${existing.name}) is currently running. ` +
            `Use ${this.config.controlToolName} with action "send" (steer/followUp/interrupt) or "wait".`,
        );
      }
      // Revalidate capability policy on resume/continue in case operator tightened ceilings.
      resolveEffectiveTools(existing.spec.tools, undefined, this.config);
      child = existing;
    } else {
      const existingCount = store.listChildren().length;
      if (existingCount >= this.config.maxChildren) {
        throw new SpawnError(
          `Maximum subagents per session (${this.config.maxChildren}) reached.`,
        );
      }

      const projectTrusted =
        typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : true;
      const baseCwd = resolveWorkingDir(ctx.cwd, request.cwd);
      const childId = shortId("ag");
      let cwd = baseCwd;
      let worktreePath: string | undefined;
      let worktreeRepoRoot: string | undefined;
      if (request.worktree === true) {
        const wt = createChildWorktree(baseCwd, childId, this.agentDir, store.persistent);
        cwd = wt.worktreePath;
        worktreePath = wt.worktreePath;
        worktreeRepoRoot = wt.repoRoot;
      }

      const profile = resolveProfile(request.profile, {
        agentDir: this.agentDir,
        cwd,
        projectTrusted,
      });

      const tools = resolveEffectiveTools(request.tools, profile?.tools, this.config);

      const fallbackModel = ctx.model
        ? { provider: ctx.model.provider, id: ctx.model.id }
        : undefined;
      const availableModels = ctx.modelRegistry.getAvailable();
      const model = resolveChildModel(
        request.model ?? profile?.model,
        availableModels,
        fallbackModel,
        this.config,
      );

      const thinking = request.thinking ?? profile?.thinking ?? this.config.defaultThinking;
      if (thinking !== undefined && !isThinkingLevel(thinking)) {
        throw new SpawnError(`Invalid thinking level: "${String(thinking)}".`);
      }

      const roleParts = [profile?.role, request.role?.trim()].filter(
        (part): part is string => Boolean(part && part.trim()),
      );
      const role = roleParts.length > 0 ? roleParts.join("\n\n") : undefined;

      skillsFromProfile = request.skills === undefined && profile?.skills !== undefined;
      const skills = request.skills ?? profile?.skills;

      // Strict zero-tool guarantee: `tools: []` never injects peer tools unless explicitly opted in.
      const peerMessaging =
        request.peerMessaging === true
          ? this.config.allowPeerMessaging
          : false;
      if (request.peerMessaging === true && !this.config.allowPeerMessaging) {
        throw new SpawnError("Peer messaging is disabled by piSpawn.allowPeerMessaging.");
      }

      const displayName =
        request.name?.trim() || profile?.name || "specialist";

      const spec: ResolvedLaunchSpec = {
        name: displayName,
        ...(role ? { role } : {}),
        ...(profile ? { profile: profile.name } : {}),
        model,
        ...(thinking ? { thinking } : {}),
        tools,
        ...(skills !== undefined ? { skills } : {}),
        cwd,
        projectContext:
          request.projectContext ??
          profile?.projectContext ??
          this.config.defaultProjectContext,
        childExtensions: [...this.config.childExtensions],
        peerMessaging,
      };

      const now = Date.now();
      child = {
        id: childId,
        name: displayName,
        parentSessionId: store.parentSessionId,
        spec,
        ...(worktreePath ? { worktreePath, worktreeRepoRoot } : {}),
        state: "idle",
        createdAt: now,
        updatedAt: now,
        runs: [],
        usage: emptyUsage(),
      };
      store.putChild(child);
    }

    if (
      request.timeoutSeconds !== undefined &&
      (!Number.isFinite(request.timeoutSeconds) || request.timeoutSeconds < 0)
    ) {
      throw new SpawnError("timeoutSeconds must be a non-negative number.");
    }

    const promptText = this.buildTaskPrompt(task, request.context);
    const active = await this.startRun(child, task, promptText, {
      background: !wait,
      toolCallId: options.toolCallId,
      skillsFromProfile,
      timeoutSeconds: request.timeoutSeconds,
      onProgress: options.onProgress,
    });

    if (!wait) {
      const run = child.runs.find((r) => r.id === active.runId)!;
      return { child, run, waited: false };
    }

    // Foreground wait shares the exact same run entry; aborting the foreground tool call cancels the run.
    const onAbort = () => {
      void this.stopChild(child.id, { close: false });
    };
    if (options.signal) {
      if (options.signal.aborted) {
        await this.stopChild(child.id, { close: false });
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    try {
      active.suppressDelivery = true;
      const settledRun = await active.promise;
      return { child, run: settledRun, waited: true };
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  private async startRun(
    child: ChildRecord,
    taskSummary: string,
    promptText: string,
    options: {
      background: boolean;
      toolCallId?: string;
      skillsFromProfile?: boolean;
      timeoutSeconds?: number;
      onProgress?: (snapshot: ProgressSnapshot) => void;
    },
  ): Promise<ActiveRunEntry> {
    const { ctx, store } = this.ensureReady();

    if (this.activeRuns.size >= this.config.maxConcurrent) {
      throw new SpawnError(
        `Maximum concurrent subagents (${this.config.maxConcurrent}) reached. ` +
          `Wait for or stop a running subagent first.`,
      );
    }

    const runId = shortId("run");
    const now = Date.now();
    const run: RunRecord = {
      id: runId,
      childId: child.id,
      task: taskSummary,
      status: "running",
      background: options.background,
      toolCallId: options.toolCallId,
      createdAt: now,
      startedAt: now,
      usage: emptyUsage(),
    };

    child.runs.push(run);
    child.latestRunId = runId;
    child.state = "running";
    child.updatedAt = now;
    if (!child.chatFile) {
      child.chatFile = this.chatLogger.chatFileFor(child.id);
    }
    store.putChild(child);
    this.chatLogger.recordTask(child, run, promptText);
    this.notifyStateChange();

    const progressListeners = new Set<(snapshot: ProgressSnapshot) => void>();
    if (options.onProgress) progressListeners.add(options.onProgress);

    const projectTrusted =
      typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : true;
    const runtimeMode = this.getRuntimeMode();

    let isBackground = options.background;
    let handle: LiveChildHandle;
    try {
      handle = await this.runner.openSession({
        childId: child.id,
        runId,
        task: taskSummary,
        spec: child.spec,
        sessionFile: child.sessionFile,
        transcriptDir: store.ensureTranscriptDir(),
        agentDir: this.agentDir,
        projectTrusted,
        runtimeMode,
        isBackground: () => isBackground,
        backgroundMutationsInRestrictedMode: this.config.backgroundMutationsInRestrictedMode,
        defaultBashTimeoutSeconds: this.config.defaultBashTimeoutSeconds,
        skillsFromProfile: options.skillsFromProfile,
        modelRegistry: ctx.modelRegistry,
        callbacks: {
          onMissingChildExtensions: (missingPaths) => {
            const unseen = missingPaths.filter((p) => !this.warnedMissingExtensions.has(p));
            if (unseen.length === 0) return;
            for (const p of unseen) this.warnedMissingExtensions.add(p);
            const msg = `pi-spawn: configured childExtensions path(s) not found (skipped): ${unseen.join(", ")}`;
            if (this.ctx?.hasUI) {
              this.ctx.ui.notify(msg, "warning");
            } else {
              console.warn(msg);
            }
          },
          onProgress: (snapshot) => {
            const prevActivity = run.lastActivity;
            run.lastActivity = snapshot.lastTool
              ? `using ${snapshot.lastTool}`
              : snapshot.text
                ? snapshot.text.slice(-160)
                : snapshot.status;
            if (snapshot.lastTool && run.lastActivity !== prevActivity) {
              this.notifyStateChange();
            }
            for (const listener of progressListeners) {
              try {
                listener(snapshot);
              } catch {
                // Ignore progress callback failures.
              }
            }
          },
          onToolEnd: (ev) => {
            this.chatLogger.recordToolCall(child, ev.toolName, ev.input, ev.result, ev.isError);
          },
          onAssistantMessage: (ev) => {
            this.chatLogger.recordAssistant(child, ev.text, ev.errorMessage);
          },
          onUsage: (record) => {
            try {
              this.pi?.appendUsage?.({
                kind: "subagent",
                provider: record.provider,
                model: record.model,
                usage: record.usage,
                note: `${child.name} (${child.id})`,
              });
            } catch {
              // Best-effort usage forwarding.
            }
          },
          requestApproval: async (req: ToolApprovalRequest) => {
            const currentCtx = this.ctx;
            if (!currentCtx?.hasUI) return false;
            return currentCtx.ui.confirm(
              `Allow ${req.toolName} for subagent "${req.childName}" (${req.childId})?`,
              summarizeInputForApproval(req.input),
            );
          },
          listPeers: (selfChildId: string): PeerInfo[] =>
            this.listChildren()
              .filter((c) => c.id !== selfChildId && c.state !== "closed")
              .map((c) => ({
                id: c.id,
                name: c.name,
                state: c.state,
                task: c.runs.at(-1)?.task,
              })),
          sendPeerMessage: async (peer) => {
            const res = await this.sendMessage(
              peer.toChildId,
              `[from ${peer.fromName} (${peer.fromChildId})]\n${peer.message}`,
              peer.mode,
            );
            return res.summary;
          },
        },
      });
    } catch (err) {
      run.status = "failed";
      run.finishedAt = Date.now();
      run.error = err instanceof Error ? err.message : String(err);
      run.exitCode = 1;
      child.state = "idle";
      child.updatedAt = run.finishedAt;
      store.putChild(child);
      this.chatLogger.recordRunEnd(child, run);
      this.notifyStateChange();
      throw err;
    }

    child.sessionId = handle.sessionId;
    child.sessionFile = handle.sessionFile;
    store.putChild(child);

    if (options.background) {
      this.t3.track(child, run);
      this.t3.publish(this.ctx);
    }

    const activeEntry: ActiveRunEntry = {
      childId: child.id,
      runId,
      handle,
      promise: Promise.resolve(run),
      isBackground,
      suppressDelivery: !options.background,
      progressListeners,
    };

    const effectiveTimeoutSeconds =
      options.timeoutSeconds ?? this.config.defaultTimeoutSeconds;
    let runTimedOut = false;
    let runTimer: ReturnType<typeof setTimeout> | undefined;
    if (effectiveTimeoutSeconds > 0) {
      runTimer = setTimeout(() => {
        runTimedOut = true;
        void handle.cancel();
      }, effectiveTimeoutSeconds * 1000);
    }

    const runPromise = handle
      .runPrompt(promptText)
      .then((outcome) => {
        if (runTimer) {
          clearTimeout(runTimer);
          runTimer = undefined;
        }
        run.status = runTimedOut ? "failed" : outcome.status;
        run.finishedAt = Date.now();
        run.result = outcome.text;
        run.error = runTimedOut
          ? `Subagent run timed out after ${effectiveTimeoutSeconds}s.`
          : outcome.error;
        run.stopReason = runTimedOut ? "timeout" : outcome.stopReason;
        run.exitCode = runTimedOut ? 1 : outcome.exitCode;
        run.usage = outcome.usage;

        child.usage = addUsage(child.usage, outcome.usage);
        if (child.state !== "closed") {
          child.state =
            runTimedOut || outcome.status === "cancelled" ? "interrupted" : "idle";
        }
        child.updatedAt = run.finishedAt;
        store.putChild(child);
        this.chatLogger.recordRunEnd(child, run);
        return run;
      })
      .finally(() => {
        if (runTimer) {
          clearTimeout(runTimer);
          runTimer = undefined;
        }
        if (this.activeRuns.get(child.id) === activeEntry) {
          this.activeRuns.delete(child.id);
        }
        handle.dispose();

        if (run.background) {
          this.t3.track(child, run);
          this.t3.publish(this.ctx);
        }

        this.notifyStateChange();

        if (!activeEntry.suppressDelivery && !this.disposed) {
          this.enqueueParentDelivery(child, run);
        }
      });

    activeEntry.promise = runPromise;
    this.activeRuns.set(child.id, activeEntry);
    return activeEntry;
  }

  /**
   * Deliver a message to a child (busy OR idle/interrupted).
   * - Busy + steer/followUp: delivers directly into the active Pi session.
   * - Busy + interrupt: clears queue, aborts active run without spurious parent failure,
   *   and starts a fresh run with the replacement message on the same child session.
   * - Idle/interrupted/closed: reopens the persisted Pi session and starts a new background run.
   */
  async sendMessage(
    childId: string,
    message: string,
    mode: DeliveryMode = "steer",
    ctx?: ExtensionContext,
  ): Promise<{ child: ChildRecord; delivery: DeliveryMode; dropped: number; summary: string }> {
    const { store } = this.ensureReady(ctx);
    const trimmed = message.trim();
    if (!trimmed) {
      throw new SpawnError("Message must not be empty.");
    }
    const child = store.getChild(childId);
    if (!child) {
      throw new SpawnError(`No subagent found with id "${childId}".`);
    }

    const active = this.activeRuns.get(childId);
    if (active && active.handle.isStreaming()) {
      if (mode === "interrupt") {
        active.suppressDelivery = true;
        this.chatLogger.recordMessage(child, "interrupt", trimmed);
        const { dropped } = await active.handle.deliverMessage(trimmed, "interrupt");
        await active.promise.catch(() => {});
        await this.startRun(child, trimmed, trimmed, { background: true });
        return {
          child,
          delivery: "interrupt",
          dropped,
          summary:
            `Interrupted ${child.name} (${child.id})` +
            (dropped > 0 ? ` (dropped ${dropped} queued message${dropped === 1 ? "" : "s"})` : "") +
            ` and started replacement turn.`,
        };
      }

      const { dropped } = await active.handle.deliverMessage(trimmed, mode);
      this.chatLogger.recordMessage(child, mode, trimmed);
      return {
        child,
        delivery: mode,
        dropped,
        summary:
          mode === "steer"
            ? `Steered running ${child.name} (${child.id}).`
            : `Queued follow-up for running ${child.name} (${child.id}).`,
      };
    }

    // Idle, interrupted, or previously closed: reopen session and start a background run.
    if (child.state === "closed") {
      child.state = "idle";
      store.putChild(child);
    }
    await this.startRun(child, trimmed, trimmed, { background: true });
    return {
      child,
      delivery: mode,
      dropped: 0,
      summary: `Delivered message to ${child.name} (${child.id}) and started new turn.`,
    };
  }

  async waitForChild(
    childId: string,
    options: {
      timeoutMs?: number;
      signal?: AbortSignal;
      onProgress?: (snapshot: ProgressSnapshot) => void;
    } = {},
  ): Promise<{ child: ChildRecord; run: RunRecord | undefined; timedOut: boolean }> {
    const { store } = this.ensureReady();
    const child = store.getChild(childId);
    if (!child) {
      throw new SpawnError(`No subagent found with id "${childId}".`);
    }

    // Claim any pending undelivered completion for this child so the parent doesn't get duplicates.
    this.claimPendingDeliveries(childId);

    const active = this.activeRuns.get(childId);
    if (!active) {
      return { child, run: child.runs.at(-1), timedOut: false };
    }

    if (options.onProgress) active.progressListeners.add(options.onProgress);

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    try {
      const racers: Array<Promise<"done" | "timeout" | "aborted">> = [
        active.promise.then(() => "done" as const),
      ];

      if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
        racers.push(
          new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => resolve("timeout"), options.timeoutMs);
          }),
        );
      }

      if (options.signal) {
        racers.push(
          new Promise<"aborted">((resolve) => {
            if (options.signal!.aborted) {
              resolve("aborted");
              return;
            }
            onAbort = () => resolve("aborted");
            options.signal!.addEventListener("abort", onAbort, { once: true });
          }),
        );
      }

      const outcome = await Promise.race(racers);
      if (outcome === "done") {
        active.suppressDelivery = true;
        this.claimPendingDeliveries(childId);
        return { child, run: child.runs.at(-1), timedOut: false };
      }

      // Timeout or wait abort: leave the child running in background.
      return { child, run: child.runs.at(-1), timedOut: outcome === "timeout" };
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort && options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
      if (options.onProgress) active.progressListeners.delete(options.onProgress);
    }
  }

  async stopChild(
    childId: string,
    options: { close?: boolean } = {},
  ): Promise<{
    child: ChildRecord;
    wasRunning: boolean;
    worktreeCleanup?: "removed" | "preserved-dirty";
  }> {
    const { store } = this.ensureReady();
    const child = store.getChild(childId);
    if (!child) {
      throw new SpawnError(`No subagent found with id "${childId}".`);
    }

    const active = this.activeRuns.get(childId);
    let wasRunning = false;
    if (active) {
      wasRunning = true;
      active.suppressDelivery = true;
      await active.handle.cancel();
      await active.promise.catch(() => {});
    }

    let worktreeCleanup: "removed" | "preserved-dirty" | undefined;
    if (options.close) {
      worktreeCleanup = cleanupChildWorktree(child);
      if (worktreeCleanup === "removed") {
        delete child.worktreePath;
        delete child.worktreeRepoRoot;
      }
      child.state = "closed";
      child.updatedAt = Date.now();
      store.putChild(child);
      this.chatLogger.write(child);
    }

    this.notifyStateChange();
    return { child, wasRunning, ...(worktreeCleanup ? { worktreeCleanup } : {}) };
  }

  async stopAll(options: { close?: boolean } = {}): Promise<number> {
    const ids = [...this.activeRuns.keys()];
    await Promise.allSettled(ids.map((id) => this.stopChild(id, options)));
    return ids.length;
  }

  private enqueueParentDelivery(child: ChildRecord, run: RunRecord): void {
    const header = `[subagent ${child.name} (${child.id}) ${run.status}]`;
    const body =
      run.status === "failed"
        ? `Error: ${run.error ?? "unknown error"}${run.result ? `\n\nPartial output:\n${run.result}` : ""}`
        : run.result?.trim() || "(no output)";
    const chatLink = child.chatFile ? `\n\nChat: [${child.name} (${child.id}) chat](${child.chatFile})` : "";

    this.pendingDeliveries.push({
      childId: child.id,
      runId: run.id,
      content: `${header}\n${body}${chatLink}`,
      details: {
        childId: child.id,
        runId: run.id,
        name: child.name,
        status: run.status,
        ...(child.chatFile ? { chatFile: child.chatFile } : {}),
      },
    });

    this.flushParentDeliveries();
  }

  private claimPendingDeliveries(childId: string): void {
    for (let i = this.pendingDeliveries.length - 1; i >= 0; i--) {
      if (this.pendingDeliveries[i]!.childId === childId) {
        this.pendingDeliveries.splice(i, 1);
      }
    }
  }

  flushParentDeliveries(): void {
    if (this.disposed || this.pendingDeliveries.length === 0) return;
    const ctx = this.ctx;
    if (!ctx || !this.pi?.sendMessage) return;

    let idle = false;
    try {
      idle = ctx.isIdle() && !ctx.hasPendingMessages();
    } catch {
      return;
    }
    if (!idle) return;

    const batch = this.pendingDeliveries.splice(0, this.pendingDeliveries.length);
    batch.forEach((item, index) => {
      const wake = index === batch.length - 1;
      try {
        this.pi!.sendMessage(
          {
            customType: "pi-spawn:result",
            content: item.content,
            display: true,
            details: item.details,
          },
          wake ? { triggerTurn: true } : undefined,
        );
      } catch {
        // Requeue on transient failure.
        this.pendingDeliveries.push(item);
      }
    });
  }

  async shutdown(): Promise<void> {
    this.disposed = true;
    this.pendingDeliveries.length = 0;
    await this.stopAll({ close: false });
    this.t3.clear(this.ctx);
  }
}
