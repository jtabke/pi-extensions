import type {
  AgentToolResult,
  ExtensionContext,
  Theme,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { discoverProfiles } from "./profiles.ts";
import type { SpawnSupervisor } from "./supervisor.ts";
import type { ChildRecord } from "./types.ts";

export const TUI_STATUS_KEY = "pi-spawn";
export const TUI_WIDGET_KEY = "pi-spawn-active";
const MAX_TUI_WIDGET_ROWS = 4;

function formatElapsed(ms: number): string {
  if (ms < 1000) return "<1s";
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m${rem > 0 ? `${rem}s` : ""}`;
}

function stateGlyph(child: ChildRecord): string {
  const latest = child.runs.at(-1);
  if (child.state === "running") return "●";
  if (latest?.status === "failed") return "✗";
  if (child.state === "interrupted" || latest?.status === "cancelled") return "×";
  if (child.state === "closed") return "○";
  return "✓";
}

function shortModel(child: ChildRecord): string {
  return child.spec.model.id;
}

export function formatChildPickerRow(child: ChildRecord): string {
  const latest = child.runs.at(-1);
  const elapsed =
    latest?.startedAt !== undefined
      ? formatElapsed((latest.finishedAt ?? Date.now()) - latest.startedAt)
      : undefined;
  const activity =
    child.state === "running" && latest?.lastActivity
      ? latest.lastActivity.replace(/\s+/g, " ").slice(0, 32)
      : latest?.status && latest.status !== "completed"
        ? latest.status
        : child.state;
  const parts = [
    `${stateGlyph(child)} ${child.name} (${child.id})`,
    activity,
    ...(elapsed ? [elapsed] : []),
    shortModel(child),
    `${child.runs.length} run${child.runs.length === 1 ? "" : "s"}`,
  ];
  return parts.join(" · ");
}

export function formatPolicyText(supervisor: SpawnSupervisor): string {
  const cfg = supervisor.getConfig();
  const mode = supervisor.getRuntimeMode() ?? "(not in T3)";
  return [
    `tool: ${cfg.toolName} / ${cfg.controlToolName}`,
    `delegatedTools ceiling: [${cfg.delegatedTools.join(", ")}]`,
    `defaultTools: [${cfg.defaultTools.join(", ")}]`,
    `allowedModels: ${cfg.allowedModels ? cfg.allowedModels.join(", ") : "(all available)"}`,
    `maxConcurrent: ${cfg.maxConcurrent}, maxChildren: ${cfg.maxChildren}`,
    `timeouts: run=${cfg.defaultTimeoutSeconds > 0 ? `${cfg.defaultTimeoutSeconds}s` : "off"}, bash=${cfg.defaultBashTimeoutSeconds > 0 ? `${cfg.defaultBashTimeoutSeconds}s` : "off"}`,
    `childExtensions: ${cfg.childExtensions.length > 0 ? cfg.childExtensions.join(", ") : "(none)"}`,
    `T3 runtime mode: ${mode}, t3Compat: ${cfg.t3Compat}`,
  ].join("\n");
}

function compactTaskPreview(task: string | undefined, maxChars = 52): string {
  if (!task) return "";
  const single = task.replace(/\s+/g, " ").trim();
  if (!single) return "";
  return single.length > maxChars ? `${single.slice(0, maxChars - 1)}…` : single;
}

function formatActiveWidgetRow(child: ChildRecord, theme: Theme): string {
  const latest = child.runs.at(-1);
  const elapsed =
    latest?.startedAt !== undefined ? formatElapsed(Date.now() - latest.startedAt) : undefined;
  const rawActivity = latest?.lastActivity;
  const isToolActivity = Boolean(rawActivity?.startsWith("using "));
  const activity = isToolActivity ? rawActivity! : rawActivity ? "working" : "starting";
  const taskPreview = compactTaskPreview(latest?.task, 52);

  const head =
    theme.fg("accent", `● ${child.name}`) +
    theme.fg("dim", ` (${child.id}) · ${shortModel(child)}`);
  const statusPart = isToolActivity
    ? theme.fg("warning", ` · ${activity}`)
    : theme.fg("dim", ` · ${activity}`);
  const elapsedPart = elapsed ? theme.fg("dim", ` · ${elapsed}`) : "";
  const taskPart = taskPreview ? theme.fg("muted", ` — ${taskPreview}`) : "";
  return `${head}${statusPart}${elapsedPart}${taskPart}`;
}

/**
 * Compact live status bar and running-subagents widget shown ONLY in Pi's
 * terminal TUI (`ctx.mode === "tui"`). Both hide automatically when idle and
 * are never emitted in RPC/T3 mode so they cannot interfere with T3's
 * `subagent-async` widget.
 */
export function updateTuiStatus(
  supervisor: SpawnSupervisor,
  ctx: ExtensionContext | undefined,
): void {
  if (!ctx?.hasUI || ctx.mode !== "tui") return;
  const children = supervisor.listChildren();
  if (children.length === 0) {
    try {
      ctx.ui.setStatus(TUI_STATUS_KEY, undefined);
      ctx.ui.setWidget(TUI_WIDGET_KEY, undefined);
    } catch {
      // Ignore stale UI context.
    }
    return;
  }

  const running = children.filter((c) => c.state === "running");
  const idle = children.length - running.length;

  let text: string;
  if (running.length > 0) {
    const brief = running
      .slice(0, 3)
      .map((c) => {
        const act = c.runs.at(-1)?.lastActivity;
        const tool = act?.startsWith("using ") ? ` · ${act.slice(6)}` : "";
        return `${c.name}${tool}`;
      })
      .join(", ");
    const extra = running.length > 3 ? ` +${running.length - 3}` : "";
    const idlePart = idle > 0 ? ` · ${idle} idle` : "";
    text = `pi-spawn: ${running.length} running (${brief}${extra})${idlePart} · /spawn`;
  } else {
    text = `pi-spawn: ${children.length} idle · /spawn`;
  }

  try {
    const color = running.length > 0 ? "accent" : "dim";
    ctx.ui.setStatus(TUI_STATUS_KEY, ctx.ui.theme.fg(color, text));

    if (running.length > 0) {
      const lines = running
        .slice(0, MAX_TUI_WIDGET_ROWS)
        .map((child) => formatActiveWidgetRow(child, ctx.ui.theme));
      if (running.length > MAX_TUI_WIDGET_ROWS) {
        lines.push(
          ctx.ui.theme.fg(
            "dim",
            `  … +${running.length - MAX_TUI_WIDGET_ROWS} more running · /spawn`,
          ),
        );
      }
      ctx.ui.setWidget(TUI_WIDGET_KEY, lines);
    } else {
      ctx.ui.setWidget(TUI_WIDGET_KEY, undefined);
    }
  } catch {
    // Ignore stale UI context.
  }
}

export function clearTuiStatus(ctx: ExtensionContext | undefined): void {
  if (!ctx?.hasUI || ctx.mode !== "tui") return;
  try {
    ctx.ui.setStatus(TUI_STATUS_KEY, undefined);
    ctx.ui.setWidget(TUI_WIDGET_KEY, undefined);
  } catch {
    // Ignore stale UI context.
  }
}

/**
 * Zero-ID interactive `/spawn` command center using Pi's `select` + `input`
 * dialogs, which work natively in both T3 Code and Pi's terminal TUI.
 */
export async function runInteractiveSpawnMenu(
  supervisor: SpawnSupervisor,
  ctx: ExtensionContext,
  agentDir?: string,
): Promise<void> {
  if (!ctx.hasUI) {
    const children = supervisor.listChildren();
    ctx.ui.notify(
      children.length === 0
        ? "pi-spawn: no subagents in this session."
        : children.map(formatChildPickerRow).join("\n"),
      "info",
    );
    return;
  }

  while (true) {
    const children = supervisor
      .listChildren()
      .sort((a, b) => {
        if (a.state === "running" && b.state !== "running") return -1;
        if (b.state === "running" && a.state !== "running") return 1;
        return b.updatedAt - a.updatedAt;
      });
    const runningCount = children.filter((c) => c.state === "running").length;

    const options: string[] = [];
    const childByOption = new Map<string, ChildRecord>();

    for (const child of children) {
      const label = formatChildPickerRow(child);
      options.push(label);
      childByOption.set(label, child);
    }

    const stopAllLabel = `Stop all running (${runningCount})`;
    const policyLabel = "Show active policy";
    const profilesLabel = "List discovered profiles";

    if (runningCount > 0) options.push(stopAllLabel);
    options.push(policyLabel, profilesLabel);

    const title =
      children.length === 0
        ? "pi-spawn · no subagents yet"
        : `pi-spawn · ${children.length} subagent${children.length === 1 ? "" : "s"}${runningCount > 0 ? ` (${runningCount} running)` : ""}`;

    const picked = await ctx.ui.select(title, options);
    if (picked === undefined) return;

    if (picked === stopAllLabel) {
      const stopped = await supervisor.stopAll({ close: false });
      ctx.ui.notify(`pi-spawn: stopped ${stopped} active subagent(s).`, "info");
      continue;
    }

    if (picked === policyLabel) {
      ctx.ui.notify(formatPolicyText(supervisor), "info");
      continue;
    }

    if (picked === profilesLabel) {
      const trusted = typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : true;
      const profiles = discoverProfiles({ agentDir, cwd: ctx.cwd, projectTrusted: trusted });
      ctx.ui.notify(
        profiles.length === 0
          ? "pi-spawn: no profiles found in ~/.pi/agent/agents or .pi/agents."
          : profiles.map((p) => `${p.name} (${p.source}): ${p.description}`).join("\n"),
        "info",
      );
      continue;
    }

    const chosen = childByOption.get(picked);
    if (!chosen) return;

    const shouldContinue = await runChildActionMenu(supervisor, ctx, chosen.id);
    if (!shouldContinue) return;
  }
}

async function runChildActionMenu(
  supervisor: SpawnSupervisor,
  ctx: ExtensionContext,
  childId: string,
): Promise<boolean> {
  while (true) {
    const child = supervisor.getChild(childId);
    if (!child) {
      ctx.ui.notify(`pi-spawn: subagent "${childId}" no longer exists.`, "warning");
      return true;
    }

    const isRunning = child.state === "running";
    const viewChatLabel = child.chatFile
      ? "View chat excerpt (+ transcript path)"
      : "View chat excerpt";
    const steerLabel = "Steer (join next step)";
    const followUpLabel = "Queue follow-up (after current turn)";
    const interruptLabel = "Interrupt & redirect";
    const replyLabel = "Reply / continue chat";
    const stopLabel = "Stop running child";
    const backLabel = "← Back to subagents";

    const actions = isRunning
      ? [viewChatLabel, steerLabel, followUpLabel, interruptLabel, stopLabel, backLabel]
      : [viewChatLabel, replyLabel, backLabel];

    const action = await ctx.ui.select(formatChildPickerRow(child), actions);
    if (action === undefined) return false;
    if (action === backLabel) return true;

    if (action === viewChatLabel) {
      const excerpt = supervisor.readChatExcerpt(child.id, 1800);
      const linkLine = child.chatFile ? `\n\nFull chat: ${child.chatFile}` : "";
      ctx.ui.notify(`${excerpt}${linkLine}`, "info");
      continue;
    }

    if (action === stopLabel) {
      const res = await supervisor.stopChild(child.id, { close: false });
      ctx.ui.notify(
        res.wasRunning
          ? `pi-spawn: stopped ${res.child.name} (${res.child.id}).`
          : `pi-spawn: ${res.child.name} (${res.child.id}) is ${res.child.state}.`,
        "info",
      );
      continue;
    }

    if (
      action === steerLabel ||
      action === followUpLabel ||
      action === interruptLabel ||
      action === replyLabel
    ) {
      const mode =
        action === followUpLabel
          ? "followUp"
          : action === interruptLabel
            ? "interrupt"
            : "steer";
      const promptTitle =
        action === interruptLabel
          ? `Interrupt ${child.name} (${child.id}) with new instruction`
          : action === followUpLabel
            ? `Queue follow-up for ${child.name} (${child.id})`
            : action === steerLabel
              ? `Steer ${child.name} (${child.id})`
              : `Reply to ${child.name} (${child.id})`;

      const message = await ctx.ui.input(promptTitle, "Type message for subagent...");
      if (!message?.trim()) continue;

      const res = await supervisor.sendMessage(child.id, message.trim(), mode, ctx);
      ctx.ui.notify(res.summary, "info");
      return false;
    }
  }
}

function firstTextBlock(result: AgentToolResult<unknown>): string {
  const blocks = result.content ?? [];
  for (const block of blocks) {
    if (block.type === "text" && typeof block.text === "string") {
      return block.text;
    }
  }
  return "";
}

function oneLinePreview(text: string, maxChars = 110): string {
  const line =
    text
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith("Chat: [")) ?? "";
  return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
}

export function renderSubagentCall(
  args: {
    name?: string;
    profile?: string;
    id?: string;
    model?: string;
    tools?: string[];
    wait?: boolean;
    task?: string;
  },
  theme: Theme,
): Text {
  const target = args.id
    ? `continue ${args.id}`
    : args.name || args.profile || "specialist";
  const modelPart = args.model ? ` · ${args.model}` : "";
  const toolsPart =
    args.tools !== undefined
      ? ` · tools:[${args.tools.length > 0 ? args.tools.join(",") : "none"}]`
      : "";
  const modePart = args.wait === true ? " · fg" : args.wait === false ? " · bg" : "";
  const taskPart = args.task ? ` — "${oneLinePreview(args.task, 70)}"` : "";

  const header =
    theme.fg("toolTitle", theme.bold("subagent ")) +
    theme.fg("accent", target) +
    theme.fg("dim", `${modelPart}${toolsPart}${modePart}`) +
    theme.fg("muted", taskPart);
  return new Text(header, 0, 0);
}

export function renderSubagentResult(
  result: AgentToolResult<unknown>,
  options: ToolRenderResultOptions,
  theme: Theme,
): Text {
  const text = firstTextBlock(result);
  const details = (result.details ?? {}) as {
    childId?: string;
    status?: string;
    asyncId?: string;
    agent?: string;
    model?: string;
    chatFile?: string;
    results?: Array<{ agent?: string; model?: string; finished?: boolean; exitCode?: number }>;
  };

  if (options.expanded) {
    return new Text(text || "(no output)", 0, 0);
  }

  const fgItem = details.results?.[0];
  const isAsync = typeof details.asyncId === "string";
  const status = details.status ?? (options.isPartial ? "running" : "completed");

  const badge =
    status === "failed"
      ? theme.fg("error", "✗ failed")
      : status === "cancelled" || status === "interrupted"
        ? theme.fg("warning", `× ${status}`)
        : options.isPartial || isAsync || status === "running"
          ? theme.fg("accent", isAsync ? "● background" : "● running")
          : theme.fg("success", "✓ done");

  const agentName = fgItem?.agent ?? details.agent;
  const label = agentName
    ? `${agentName}${details.childId ? ` (${details.childId})` : ""}`
    : details.childId ?? "subagent";
  const modelName = fgItem?.model ?? details.model;
  const modelPart = modelName ? theme.fg("dim", ` · ${modelName}`) : "";
  const preview = oneLinePreview(text, 100);
  const chatHint = details.chatFile ? `\n${theme.fg("dim", `chat: ${details.chatFile}`)}` : "";

  const line =
    `${badge} ${theme.fg("text", label)}${modelPart}` +
    (preview ? `\n${theme.fg("muted", preview)}` : "") +
    chatHint;
  return new Text(line, 0, 0);
}

export function renderControlCall(
  args: { action?: string; id?: string; mode?: string },
  theme: Theme,
): Text {
  const parts = [
    theme.fg("toolTitle", theme.bold("subagent_control ")),
    theme.fg("accent", args.action ?? "list"),
    ...(args.id ? [theme.fg("muted", ` ${args.id}`)] : []),
    ...(args.mode ? [theme.fg("dim", ` (${args.mode})`)] : []),
  ];
  return new Text(parts.join(""), 0, 0);
}

export function renderControlResult(
  result: AgentToolResult<unknown>,
  options: ToolRenderResultOptions,
  theme: Theme,
): Text {
  const text = firstTextBlock(result);
  if (options.expanded) {
    return new Text(text || "(no output)", 0, 0);
  }
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  const preview =
    lines.length <= 3
      ? lines.join("\n")
      : `${lines.slice(0, 2).join("\n")}\n${theme.fg("dim", `… +${lines.length - 2} more lines`)}`;
  return new Text(preview || "(empty)", 0, 0);
}
