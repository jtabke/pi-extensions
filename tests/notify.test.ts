import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendBoundedLog } from "../extensions/notify/index.ts";

const tempDir = mkdtempSync(join(tmpdir(), "pi-notify-test-"));

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe("notify bounded log", () => {
  test("trims oldest lines cleanly when log exceeds maxBytes", () => {
    const logPath = join(tempDir, "notify-debug.log");
    for (let i = 1; i <= 80; i++) {
      appendBoundedLog(logPath, `2026-12-21T00:00:00.000Z entry-${String(i).padStart(3, "0")} payload\n`, 1024, 512);
    }

    const size = statSync(logPath).size;
    expect(size).toBeLessThanOrEqual(1024);

    const content = readFileSync(logPath, "utf8");
    const lines = content.trim().split("\n");
    expect(lines.at(-1)).toContain("entry-080");
    expect(lines[0]).toMatch(/^2026-12-21T00:00:00\.000Z entry-\d{3} payload$/);
    expect(content).not.toContain("entry-001");
  });
});
