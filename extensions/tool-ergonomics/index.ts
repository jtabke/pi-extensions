/**
 * Tool Ergonomics Extension
 *
 * Non-invasive Pi hooks (no system-prompt override, no tool replacement) inspired by
 * Harness Leaderboard / Oppi findings that are not yet built into Pi:
 *
 * 1. `edit` results include a capped diff snippet in the text returned to the model
 *    (reusing `details.diff` that Pi already computes), reducing unnecessary re-reads.
 * 2. `bash` calls receive a default timeout (default 300s, `PI_BASH_DEFAULT_TIMEOUT`,
 *    `0` to disable) when the model omits `timeout`.
 * 3. `bash` results collapse `\r` progress-bar frames and, when Pi truncated output to
 *    a temp file, shape the text as 1/3 head + 2/3 tail so both the first and last
 *    errors remain visible while keeping Pi's live streaming and renderers intact.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";

export const DEFAULT_BASH_TIMEOUT_SECONDS = 300;
export const DEFAULT_MAX_BASH_CHARS = 12_000;
export const DEFAULT_MAX_EDIT_DIFF_CHARS = 3_000;
const FULL_READ_THRESHOLD_BYTES = 512 * 1024;
const LARGE_FILE_HEAD_BYTES = 64 * 1024;
const LARGE_FILE_TAIL_BYTES = 128 * 1024;

export interface ToolErgonomicsOptions {
  /** Default timeout in seconds injected when `bash` omits `timeout`. `0` disables. */
  defaultBashTimeoutSeconds?: number;
  /** Max characters kept for head+tail bash output when Pi truncates to a file. */
  maxBashChars?: number;
  /** Max characters of `edit` diff appended to tool result text. */
  maxEditDiffChars?: number;
}

function readEnvNonNegativeNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/** Keep what a terminal would display: text after the last `\r` on each line. */
export function collapseCarriageReturns(text: string): string {
  if (!text.includes("\r")) return text;
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const parts = line.split("\r");
      for (let i = parts.length - 1; i >= 0; i--) {
        if (parts[i] !== "") return parts[i]!;
      }
      return "";
    })
    .join("\n");
}

function countLines(text: string): number {
  if (text === "") return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

/**
 * Shape long text into 1/3 head + 2/3 tail on line boundaries so both the first
 * and last errors remain visible, with a marker pointing to the full log file.
 */
export function truncateHeadTail(
  text: string,
  limit = DEFAULT_MAX_BASH_CHARS,
  fullPath?: string,
): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  const headBudget = Math.floor(limit / 3);
  const tailBudget = limit - headBudget;

  let headEnd = text.lastIndexOf("\n", headBudget);
  if (headEnd < headBudget / 2) headEnd = headBudget;
  else headEnd += 1;

  let tailStart = text.indexOf("\n", text.length - tailBudget);
  if (tailStart === -1 || tailStart - (text.length - tailBudget) > tailBudget / 2) {
    tailStart = text.length - tailBudget;
  } else {
    tailStart += 1;
  }

  const head = text.slice(0, headEnd);
  const tail = text.slice(tailStart);
  const firstOmitted = countLines(head) + (head.endsWith("\n") || head === "" ? 1 : 0);
  const totalLines = countLines(text);
  const lastOmitted =
    totalLines -
    countLines(tail) +
    (tail.startsWith("\n") ? 0 : text[tailStart - 1] === "\n" ? 0 : 1);
  const omittedChars = tailStart - headEnd;
  const where = fullPath
    ? ` Full output (${totalLines} lines): ${fullPath}. Search with grep -n PATTERN ${fullPath} or sed -n 'START,ENDp' ${fullPath}.`
    : "";
  const marker = `${head.endsWith("\n") ? "" : "\n"}[... ${omittedChars} chars omitted (lines ${firstOmitted}-${Math.max(firstOmitted, lastOmitted)} of ${totalLines}).${where} ...]\n`;
  return { text: head + marker + tail, truncated: true };
}

function readHeadTailFromFile(filePath: string, limit: number): string | undefined {
  if (!existsSync(filePath)) return undefined;
  let size: number;
  try {
    size = statSync(filePath).size;
  } catch {
    return undefined;
  }

  if (size <= FULL_READ_THRESHOLD_BYTES) {
    try {
      const cleaned = collapseCarriageReturns(readFileSync(filePath, "utf8"));
      return truncateHeadTail(cleaned, limit, filePath).text;
    } catch {
      return undefined;
    }
  }

  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const headLen = Math.min(LARGE_FILE_HEAD_BYTES, size);
    const tailLen = Math.min(LARGE_FILE_TAIL_BYTES, Math.max(0, size - headLen));
    const headBuf = Buffer.alloc(headLen);
    const tailBuf = Buffer.alloc(tailLen);
    readSync(fd, headBuf, 0, headLen, 0);
    if (tailLen > 0) readSync(fd, tailBuf, 0, tailLen, size - tailLen);

    const headRaw = collapseCarriageReturns(headBuf.toString("utf8"));
    const tailRaw = collapseCarriageReturns(tailBuf.toString("utf8"));

    const headBudget = Math.floor(limit / 3);
    const tailBudget = limit - headBudget;

    let headEnd = headRaw.lastIndexOf("\n", headBudget);
    if (headEnd < headBudget / 2) headEnd = Math.min(headBudget, headRaw.length);
    else headEnd += 1;

    const tailSliceStart = Math.max(0, tailRaw.length - tailBudget);
    let tailStart = tailRaw.indexOf("\n", tailSliceStart);
    if (tailStart === -1 || tailStart - tailSliceStart > tailBudget / 2) {
      tailStart = tailSliceStart;
    } else {
      tailStart += 1;
    }

    const head = headRaw.slice(0, headEnd);
    const tail = tailRaw.slice(tailStart);
    const sizeKb = (size / 1024).toFixed(1);
    const marker = `${head.endsWith("\n") ? "" : "\n"}[... output truncated (${sizeKb} KB total). Full output: ${filePath}. Search with grep -n PATTERN ${filePath} or sed -n 'START,ENDp' ${filePath}. ...]\n`;
    return head + marker + tail;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function extractTrailingStatus(text: string): string | undefined {
  const lines = text.trimEnd().split("\n");
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 4); i--) {
    const line = lines[i]?.trim();
    if (!line) continue;
    if (
      /^Command exited with code \d+/i.test(line) ||
      /^Command timed out after /i.test(line) ||
      /^Command aborted/i.test(line)
    ) {
      return line;
    }
  }
  return undefined;
}

export function formatEditDiffSnippet(
  diff: string,
  maxChars = DEFAULT_MAX_EDIT_DIFF_CHARS,
): string {
  const trimmed = diff.trimEnd();
  if (!trimmed) return "";
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n[... diff truncated; read the file to see the rest]`;
}

export function createToolErgonomicsExtension(options: ToolErgonomicsOptions = {}) {
  const defaultBashTimeoutSeconds =
    options.defaultBashTimeoutSeconds ??
    readEnvNonNegativeNumber("PI_BASH_DEFAULT_TIMEOUT", DEFAULT_BASH_TIMEOUT_SECONDS);
  const maxBashChars =
    options.maxBashChars ??
    readEnvNonNegativeNumber("PI_BASH_MAX_OUTPUT_CHARS", DEFAULT_MAX_BASH_CHARS);
  const maxEditDiffChars = options.maxEditDiffChars ?? DEFAULT_MAX_EDIT_DIFF_CHARS;

  return function toolErgonomics(pi: ExtensionAPI): void {
    // 1. Default bash timeout when omitted by the model.
    if (defaultBashTimeoutSeconds > 0) {
      pi.on("tool_call", (event) => {
        if (event.toolName !== "bash") return;
        const input = event.input as Record<string, unknown> | undefined;
        if (input && typeof input === "object" && input.timeout === undefined) {
          input.timeout = defaultBashTimeoutSeconds;
        }
      });
    }

    // 2. Enrich `edit` results with diff snippet; clean `\r` & shape head+tail on `bash`.
    pi.on("tool_result", (event) => {
      // Preserve structuredContent whenever we replace content so programmatic callers
      // (such as codemode scripts) keep receiving machine-readable outputs.
      const structured =
        event.structuredContent !== undefined
          ? { structuredContent: event.structuredContent }
          : {};

      if (event.toolName === "edit" && !event.isError) {
        const details = event.details as { diff?: unknown } | undefined;
        const rawDiff = typeof details?.diff === "string" ? details.diff : "";
        const snippet = formatEditDiffSnippet(rawDiff, maxEditDiffChars);
        if (!snippet) return;

        const textIndex = event.content.findIndex((b) => b.type === "text");
        if (textIndex === -1) return;
        const block = event.content[textIndex] as { type: "text"; text: string };
        if (block.text.includes("Changed lines (- old, + new):")) return;

        const nextContent = [...event.content];
        nextContent[textIndex] = {
          type: "text",
          text: `${block.text}\n\nChanged lines (- old, + new):\n${snippet}`,
        };
        return { content: nextContent, ...structured };
      }

      if (event.toolName === "bash") {
        const details = event.details as
          | { truncation?: { truncated?: boolean }; fullOutputPath?: string }
          | undefined;
        const textIndex = event.content.findIndex((b) => b.type === "text");
        if (textIndex === -1) return;
        const originalText = (event.content[textIndex] as { type: "text"; text: string }).text;

        if (details?.truncation?.truncated && typeof details.fullOutputPath === "string") {
          const shaped = readHeadTailFromFile(details.fullOutputPath, maxBashChars);
          if (shaped !== undefined) {
            const status = extractTrailingStatus(originalText);
            const finalText =
              status && !shaped.trimEnd().endsWith(status)
                ? `${shaped.trimEnd()}\n\n${status}`
                : shaped;
            const nextContent = [...event.content];
            nextContent[textIndex] = { type: "text", text: finalText };
            return { content: nextContent, ...structured };
          }
        }

        if (originalText.includes("\r")) {
          const cleaned = collapseCarriageReturns(originalText);
          if (cleaned !== originalText) {
            const nextContent = [...event.content];
            nextContent[textIndex] = { type: "text", text: cleaned };
            return { content: nextContent, ...structured };
          }
        }
      }

      return;
    });
  };
}

const toolErgonomics = createToolErgonomicsExtension();
export default toolErgonomics;
