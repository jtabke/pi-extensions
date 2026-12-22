import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collapseCarriageReturns,
  createToolErgonomicsExtension,
  formatEditDiffSnippet,
  truncateHeadTail,
} from "../extensions/tool-ergonomics/index.ts";

const tempDir = mkdtempSync(join(tmpdir(), "pi-tool-ergonomics-test-"));

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function setupExtension(options = {}) {
  const handlers = new Map<string, Function>();
  const ext = createToolErgonomicsExtension(options);
  ext({
    on: (name: string, fn: Function) => handlers.set(name, fn),
  } as any);
  return handlers;
}

describe("tool-ergonomics helpers", () => {
  test("collapseCarriageReturns keeps final progress frame per line", () => {
    const raw = "Downloading 10%\rDownloading 50%\rDownloading 100%\nDone\r\nNext line";
    expect(collapseCarriageReturns(raw)).toBe("Downloading 100%\nDone\nNext line");
  });

  test("truncateHeadTail keeps 1/3 head and 2/3 tail on line boundaries", () => {
    const lines = Array.from({ length: 200 }, (_, i) => `line-${String(i + 1).padStart(3, "0")} payload-text`);
    const text = lines.join("\n") + "\n";
    const shaped = truncateHeadTail(text, 600, "/tmp/full.log");
    expect(shaped.truncated).toBe(true);
    expect(shaped.text).toContain("line-001 payload-text");
    expect(shaped.text).toContain("line-200 payload-text");
    expect(shaped.text).toContain("Full output (200 lines): /tmp/full.log");
    expect(shaped.text).toContain("grep -n PATTERN /tmp/full.log");
  });

  test("formatEditDiffSnippet caps oversized diffs", () => {
    const big = "x".repeat(500);
    const out = formatEditDiffSnippet(big, 100);
    expect(out.length).toBeLessThan(200);
    expect(out).toContain("diff truncated");
  });
});

describe("tool-ergonomics hooks", () => {
  test("injects default bash timeout only when omitted", () => {
    const handlers = setupExtension({ defaultBashTimeoutSeconds: 180 });
    const toolCall = handlers.get("tool_call")!;

    const missingTimeout: Record<string, unknown> = { command: "echo hi" };
    toolCall({ toolName: "bash", input: missingTimeout });
    expect(missingTimeout.timeout).toBe(180);

    const explicitTimeout: Record<string, unknown> = { command: "echo hi", timeout: 45 };
    toolCall({ toolName: "bash", input: explicitTimeout });
    expect(explicitTimeout.timeout).toBe(45);

    const readInput: Record<string, unknown> = { path: "a.txt" };
    toolCall({ toolName: "read", input: readInput });
    expect(readInput.timeout).toBeUndefined();
  });

  test("appends edit diff snippet and preserves structuredContent", () => {
    const handlers = setupExtension({ maxEditDiffChars: 500 });
    const toolResult = handlers.get("tool_result")!;

    const structured = { ok: true };
    const res = toolResult({
      toolName: "edit",
      isError: false,
      content: [{ type: "text", text: "Successfully replaced 1 block(s) in app.ts." }],
      details: { diff: " 10 -const a = 1;\n 10 +const a = 2;" },
      structuredContent: structured,
    });

    expect(res).toBeDefined();
    expect(res.content[0].text).toContain("Successfully replaced 1 block(s) in app.ts.");
    expect(res.content[0].text).toContain("Changed lines (- old, + new):");
    expect(res.content[0].text).toContain("+const a = 2;");
    expect(res.structuredContent).toBe(structured);

    // Does not double-append if called again.
    const second = toolResult({
      toolName: "edit",
      isError: false,
      content: res.content,
      details: { diff: " 10 -const a = 1;\n 10 +const a = 2;" },
    });
    expect(second).toBeUndefined();
  });

  test("shapes truncated bash output as head+tail from fullOutputPath and preserves exit status", () => {
    const fullPath = join(tempDir, "bash-out.log");
    const lines = [
      "FIRST_ERROR: missing config.yaml",
      ...Array.from({ length: 180 }, (_, i) => `progress ${i}%\rstep ${i} ok`),
      "FINAL_ERROR: test suite failed",
    ];
    writeFileSync(fullPath, lines.join("\n") + "\n", "utf8");

    const handlers = setupExtension({ maxBashChars: 600 });
    const toolResult = handlers.get("tool_result")!;
    const structured = { exit_code: 1 };

    const res = toolResult({
      toolName: "bash",
      isError: true,
      content: [
        {
          type: "text",
          text: "[Showing lines 150-182]\nFINAL_ERROR: test suite failed\n\nCommand exited with code 1",
        },
      ],
      details: { truncation: { truncated: true }, fullOutputPath: fullPath },
      structuredContent: structured,
    });

    expect(res).toBeDefined();
    const text: string = res.content[0].text;
    expect(text).toContain("FIRST_ERROR: missing config.yaml");
    expect(text).toContain("FINAL_ERROR: test suite failed");
    expect(text).not.toContain("\r");
    expect(text).toContain("Command exited with code 1");
    expect(res.structuredContent).toBe(structured);
  });

  test("collapses carriage returns on non-truncated bash output", () => {
    const handlers = setupExtension();
    const toolResult = handlers.get("tool_result")!;
    const res = toolResult({
      toolName: "bash",
      isError: false,
      content: [{ type: "text", text: "10%\r50%\r100%\ndone\n" }],
      details: {},
    });
    expect(res.content[0].text).toBe("100%\ndone\n");
  });
});
