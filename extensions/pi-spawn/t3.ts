import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ChildRecord, RunRecord, RunStatus } from "./types.ts";

export const T3_ASYNC_WIDGET_KEY = "subagent-async";
export const T3_ASYNC_WIDGET_PREFIX = "PI_SUBAGENT_ASYNC_JSON:";

export type T3AsyncState =
  | "queued"
  | "running"
  | "paused"
  | "complete"
  | "failed"
  | "stopped";

export interface T3ForegroundResultItem {
  agent: string;
  task: string;
  step: number;
  model: string;
  finished: boolean;
  exitCode: number;
  stopReason: string;
  messages: Array<{
    role: "assistant";
    content: Array<{ type: "text"; text: string }>;
  }>;
  errorMessage?: string;
  sessionFile?: string;
}

export interface T3ForegroundDetails {
  childId: string;
  runId: string;
  status: RunStatus;
  results: T3ForegroundResultItem[];
}

export interface T3BackgroundDetails {
  childId: string;
  runId: string;
  status: RunStatus;
  /** T3 PiAdapter requires `results` to be an array to recognize `asyncId`. */
  results: [];
  asyncId: string;
}

export interface T3AsyncSnapshotRun {
  id: string;
  state: T3AsyncState;
  children: Array<{
    kind: "step";
    id: string;
    agent: string;
    model: string;
    state: T3AsyncState;
    task?: string;
    progressText?: string;
    sessionFile?: string;
  }>;
}

export interface T3AsyncSnapshot {
  runs: T3AsyncSnapshotRun[];
}

export function mapRunStatusToT3AsyncState(status: RunStatus): T3AsyncState {
  switch (status) {
    case "queued":
      return "queued";
    case "running":
      return "running";
    case "completed":
      return "complete";
    case "failed":
      return "failed";
    case "cancelled":
    case "interrupted":
      return "stopped";
  }
}

export function buildForegroundDetails(
  child: ChildRecord,
  run: RunRecord,
  finished: boolean,
  liveText?: string,
): T3ForegroundDetails {
  const model = `${child.spec.model.provider}/${child.spec.model.id}`;
  const text = liveText ?? run.result ?? "";
  const stopReason =
    run.stopReason ??
    (run.status === "cancelled" || run.status === "interrupted"
      ? "aborted"
      : run.status === "failed"
        ? "error"
        : "stop");
  const exitCode = run.exitCode ?? (run.status === "completed" ? 0 : finished ? 1 : 0);

  return {
    childId: child.id,
    runId: run.id,
    status: run.status,
    results: [
      {
        agent: child.name,
        task: run.task,
        step: 0,
        model,
        finished,
        exitCode,
        stopReason,
        messages: text
          ? [{ role: "assistant", content: [{ type: "text", text }] }]
          : [],
        ...(run.error ? { errorMessage: run.error } : {}),
        ...(child.sessionFile ? { sessionFile: child.sessionFile } : {}),
      },
    ],
  };
}

export function buildBackgroundDetails(
  child: ChildRecord,
  run: RunRecord,
): T3BackgroundDetails {
  return {
    childId: child.id,
    runId: run.id,
    status: run.status,
    results: [],
    asyncId: run.id,
  };
}

/**
 * Thin T3 Code presentation adapter.
 *
 * Maintains the set of tracked background runs so terminal states are always
 * explicitly emitted to T3's `subagent-async` widget before pruning, preventing
 * T3's `hasPendingBackgroundWork` from getting stuck open.
 */
export class T3AsyncPresenter {
  private readonly enabled: boolean;
  private readonly tracked = new Map<string, T3AsyncSnapshotRun>();

  constructor(enabled: boolean) {
    this.enabled = enabled;
  }

  track(child: ChildRecord, run: RunRecord): void {
    if (!this.enabled || !run.background) return;
    const state = mapRunStatusToT3AsyncState(run.status);
    this.tracked.set(run.id, {
      id: run.id,
      state,
      children: [
        {
          kind: "step",
          id: child.id,
          agent: child.name,
          model: `${child.spec.model.provider}/${child.spec.model.id}`,
          state,
          task: run.task,
          ...(run.lastActivity ? { progressText: run.lastActivity } : {}),
          ...(child.sessionFile ? { sessionFile: child.sessionFile } : {}),
        },
      ],
    });
  }

  snapshot(): T3AsyncSnapshot {
    return { runs: [...this.tracked.values()] };
  }

  publish(ctx: ExtensionContext | undefined): void {
    // Only RPC hosts (e.g. T3 Code) parse the raw PI_SUBAGENT_ASYNC_JSON widget.
    // Never emit it in Pi's terminal TUI, where it would render as a raw JSON wall.
    if (!this.enabled || !ctx?.hasUI || ctx.mode !== "rpc") return;
    if (this.tracked.size === 0) return;

    const payload = `${T3_ASYNC_WIDGET_PREFIX}${JSON.stringify(this.snapshot())}`;
    try {
      ctx.ui.setWidget(T3_ASYNC_WIDGET_KEY, [payload]);
    } catch {
      // Session UI may have been replaced during shutdown/switch.
    }

    // Keep terminal runs only for one publish cycle once no longer active so the widget stays bounded.
    for (const [id, entry] of this.tracked.entries()) {
      if (entry.state !== "queued" && entry.state !== "running" && entry.state !== "paused") {
        this.tracked.delete(id);
      }
    }
  }

  clear(ctx: ExtensionContext | undefined): void {
    this.tracked.clear();
    if (!this.enabled || !ctx?.hasUI || ctx.mode !== "rpc") return;
    try {
      ctx.ui.setWidget(T3_ASYNC_WIDGET_KEY, undefined);
    } catch {
      // Ignore stale UI context.
    }
  }
}
