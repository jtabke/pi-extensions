import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ChildRecord, DeliveryMode, RunRecord } from "./types.ts";

export interface ChatLogEvent {
  timestamp: number;
  kind: "task" | "tool" | "assistant" | "message" | "status";
  title: string;
  body: string;
  isError?: boolean;
}

function formatTime(ts: number): string {
  try {
    return new Date(ts).toISOString().replace("T", " ").slice(0, 19);
  } catch {
    return String(ts);
  }
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m${rem > 0 ? `${rem}s` : ""}`;
}

function truncateBlock(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n\n... (truncated ${trimmed.length - maxChars} chars)`;
}

export function formatToolInputSummary(input: unknown): string {
  if (input === undefined || input === null) return "";
  if (typeof input === "string") return truncateBlock(input, 400);
  try {
    return truncateBlock(JSON.stringify(input, null, 2), 600);
  } catch {
    return String(input);
  }
}

export function formatToolResultText(result: unknown): string {
  if (result === undefined || result === null) return "";
  if (typeof result === "string") return truncateBlock(result, 1600);
  if (typeof result === "object") {
    const content = (result as { content?: unknown }).content;
    if (Array.isArray(content)) {
      const text = content
        .filter(
          (b): b is { type: "text"; text: string } =>
            typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string",
        )
        .map((b) => b.text)
        .join("\n");
      if (text.trim()) return truncateBlock(text, 1600);
    }
    try {
      return truncateBlock(JSON.stringify(result, null, 2), 1600);
    } catch {
      return String(result);
    }
  }
  return String(result);
}

/**
 * Maintains live-updating readable Markdown chat transcripts per child under
 * `<agentDir>/pi-spawn/chats/<childId>.md` so operators in T3 Code or Pi TUI
 * can click straight into any child's full conversation and tool activity.
 */
export class ChildChatLogger {
  private readonly chatsDir: string | undefined;
  private readonly eventsByChild = new Map<string, ChatLogEvent[]>();

  constructor(chatsDir: string | undefined) {
    this.chatsDir = chatsDir;
  }

  chatFileFor(childId: string): string | undefined {
    if (!this.chatsDir) return undefined;
    return join(this.chatsDir, `${childId}.md`);
  }

  private getEvents(childId: string): ChatLogEvent[] {
    let list = this.eventsByChild.get(childId);
    if (!list) {
      list = [];
      this.eventsByChild.set(childId, list);
    }
    return list;
  }

  recordTask(child: ChildRecord, run: RunRecord, promptText: string): void {
    const runNum = child.runs.length;
    this.getEvents(child.id).push({
      timestamp: run.startedAt ?? Date.now(),
      kind: "task",
      title: `Task (Run #${runNum})`,
      body: promptText.trim(),
    });
    this.write(child);
  }

  recordMessage(
    child: ChildRecord,
    mode: DeliveryMode,
    text: string,
    sourceLabel = "Message",
  ): void {
    this.getEvents(child.id).push({
      timestamp: Date.now(),
      kind: "message",
      title: `${sourceLabel} (${mode})`,
      body: text.trim(),
    });
    this.write(child);
  }

  recordToolCall(
    child: ChildRecord,
    toolName: string,
    input: unknown,
    result: unknown,
    isError: boolean,
  ): void {
    const inText = formatToolInputSummary(input);
    const outText = formatToolResultText(result);
    const parts: string[] = [];
    if (inText) parts.push(`**Input:**\n\`\`\`json\n${inText}\n\`\`\``);
    if (outText) parts.push(`**Output${isError ? " (error)" : ""}:**\n\`\`\`\n${outText}\n\`\`\``);
    this.getEvents(child.id).push({
      timestamp: Date.now(),
      kind: "tool",
      title: `Tool: \`${toolName}\`${isError ? " (error)" : ""}`,
      body: parts.join("\n\n") || "(no output)",
      isError,
    });
    this.write(child);
  }

  recordAssistant(child: ChildRecord, text: string, errorMessage?: string): void {
    const body = errorMessage
      ? `Error: ${errorMessage}${text.trim() ? `\n\n${text.trim()}` : ""}`
      : text.trim();
    if (!body) return;
    this.getEvents(child.id).push({
      timestamp: Date.now(),
      kind: "assistant",
      title: errorMessage ? "Assistant (error)" : "Assistant",
      body,
      isError: Boolean(errorMessage),
    });
    this.write(child);
  }

  recordRunEnd(child: ChildRecord, run: RunRecord): void {
    const elapsed =
      run.startedAt && run.finishedAt ? formatDuration(run.finishedAt - run.startedAt) : undefined;
    const summaryParts = [
      `Status: **${run.status}**`,
      ...(elapsed ? [`Duration: ${elapsed}`] : []),
      ...(run.usage.totalTokens > 0 ? [`Tokens: ${run.usage.totalTokens}`] : []),
      ...(run.error ? [`Error: ${run.error}`] : []),
    ];
    this.getEvents(child.id).push({
      timestamp: run.finishedAt ?? Date.now(),
      kind: "status",
      title: `Run ${run.id} ${run.status}`,
      body: summaryParts.join(" · "),
      isError: run.status === "failed",
    });
    this.write(child);
  }

  write(child: ChildRecord): string | undefined {
    const filePath = child.chatFile ?? this.chatFileFor(child.id);
    if (!filePath) return undefined;

    const latest = child.runs.at(-1);
    const tools = child.spec.tools.length > 0 ? child.spec.tools.join(", ") : "(none)";
    const model = `${child.spec.model.provider}/${child.spec.model.id}`;
    const elapsed =
      latest?.startedAt !== undefined
        ? formatDuration((latest.finishedAt ?? Date.now()) - latest.startedAt)
        : undefined;

    const headerLines = [
      `# ${child.name} (\`${child.id}\`)`,
      "",
      `- **State:** ${child.state}${latest ? ` (latest run: ${latest.status})` : ""}`,
      `- **Model:** \`${model}\`${child.spec.thinking ? ` · thinking: \`${child.spec.thinking}\`` : ""}`,
      `- **Tools:** ${tools}${child.spec.peerMessaging ? " + peer messaging" : ""}`,
      `- **Working directory:** \`${child.spec.cwd}\`${child.worktreePath ? " (isolated worktree)" : ""}`,
      `- **Runs:** ${child.runs.length}${elapsed ? ` · **Latest duration:** ${elapsed}` : ""}`,
      ...(child.usage.totalTokens > 0
        ? [
            `- **Usage:** ${child.usage.totalTokens} tokens${child.usage.cost > 0 ? ` ($${child.usage.cost.toFixed(4)})` : ""}`,
          ]
        : []),
      ...(child.sessionFile ? [`- **Pi session:** \`${child.sessionFile}\``] : []),
      "",
    ];

    if (child.spec.role?.trim()) {
      headerLines.push("## Specialist Role", "", child.spec.role.trim(), "");
    }

    const events = this.eventsByChild.get(child.id) ?? [];
    const bodyLines: string[] = ["## Transcript", ""];
    if (events.length === 0 && child.runs.length > 0) {
      // Fallback reconstruction when reopened across restarts without in-memory events.
      for (const [idx, run] of child.runs.entries()) {
        bodyLines.push(`### Task (Run #${idx + 1} · ${formatTime(run.createdAt)})`, "", run.task, "");
        if (run.result?.trim()) {
          bodyLines.push("### Assistant", "", run.result.trim(), "");
        }
        if (run.error) {
          bodyLines.push(`> **Error (${run.status}):** ${run.error}`, "");
        }
      }
    } else {
      for (const ev of events) {
        const heading = ev.kind === "tool" ? "####" : "###";
        bodyLines.push(`${heading} ${ev.title} · \`${formatTime(ev.timestamp)}\``, "", ev.body, "");
      }
    }

    const markdown = `${headerLines.join("\n")}\n${bodyLines.join("\n")}\n`;
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(tmp, markdown, "utf8");
      renameSync(tmp, filePath);
    } finally {
      if (existsSync(tmp)) {
        try {
          unlinkSync(tmp);
        } catch {
          // Best-effort cleanup.
        }
      }
    }
    return filePath;
  }

  readExcerpt(child: ChildRecord, maxChars = 1800): string {
    const filePath = child.chatFile ?? this.chatFileFor(child.id);
    if (filePath && existsSync(filePath)) {
      try {
        const raw = readFileSync(filePath, "utf8").trim();
        if (raw.length <= maxChars) return raw;
        return `...(earlier turns omitted — open ${filePath} for full transcript)\n\n${raw.slice(-maxChars)}`;
      } catch {
        // Fall through to in-memory summary.
      }
    }
    const latest = child.runs.at(-1);
    if (!latest) return `${child.name} (${child.id}) has no turns yet.`;
    return `Task: ${latest.task}\n\n${latest.result?.trim() || latest.error || "(running...)"}`;
  }
}
