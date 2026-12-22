import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

// Resolve the active installed Pi SDK release so integration tests exercise real
// `createAgentSession`, `DefaultResourceLoader`, `ModelRuntime`, and `SessionManager`
// completely offline with zero paid inference.
function resolveInstalledPiNodeModules(): string {
  const installRoot = join(homedir(), ".pi", "agent", "install");
  const currentVersionFile = join(installRoot, "current-version");
  if (existsSync(currentVersionFile)) {
    const version = readFileSync(currentVersionFile, "utf8").trim();
    const candidate = join(installRoot, "releases", version, "node_modules");
    if (existsSync(candidate)) return candidate;
  }
  const releasesDir = join(installRoot, "releases");
  const latest = readdirSync(releasesDir).sort().at(-1);
  if (!latest) throw new Error(`No Pi releases found under ${releasesDir}`);
  return join(releasesDir, latest, "node_modules");
}

const piReleaseNodeModules = resolveInstalledPiNodeModules();

const piSdk = await import(
  join(piReleaseNodeModules, "@earendil-works", "pi-coding-agent", "dist", "index.js")
);
const piAi = await import(
  join(piReleaseNodeModules, "@earendil-works", "pi-ai", "dist", "index.js")
);
const piTui = await import(
  join(piReleaseNodeModules, "@earendil-works", "pi-tui", "dist", "index.js")
);
const typebox = await import(join(piReleaseNodeModules, "typebox", "build", "index.mjs"));

mock.module("@earendil-works/pi-coding-agent", () => piSdk);
mock.module("@earendil-works/pi-ai", () => piAi);
mock.module("@earendil-works/pi-tui", () => piTui);
mock.module("typebox", () => typebox);

const { loadSpawnConfig } = await import("../extensions/pi-spawn/config.ts");
const { resolveEffectiveTools, resolveChildModel, isPathInsideWorkspace } = await import(
  "../extensions/pi-spawn/policy.ts"
);
const { resolveProfile } = await import("../extensions/pi-spawn/profiles.ts");
const { SdkSessionRunner } = await import("../extensions/pi-spawn/runner.ts");
const { SpawnSupervisor } = await import("../extensions/pi-spawn/supervisor.ts");
const { createPiSpawnExtension } = await import("../extensions/pi-spawn/index.ts");
const { T3_ASYNC_WIDGET_KEY, T3_ASYNC_WIDGET_PREFIX } = await import(
  "../extensions/pi-spawn/t3.ts"
);
const { TUI_WIDGET_KEY } = await import("../extensions/pi-spawn/ui.ts");

// Block any accidental network access in tests.
const originalFetch = globalThis.fetch;

let rootDir: string;
let agentDir: string;
let workspaceDir: string;
let offlineRuntime: any;
let defaultModel: any;

beforeAll(async () => {
  globalThis.fetch = (() => {
    throw new Error("Offline test attempted network fetch");
  }) as unknown as typeof fetch;

  rootDir = mkdtempSync(join(tmpdir(), "pi-spawn-test-"));
  agentDir = join(rootDir, "agent");
  workspaceDir = join(rootDir, "workspace");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  writeFileSync(join(workspaceDir, "sample.txt"), "hello pi-spawn\n", "utf8");

  offlineRuntime = await piSdk.ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    modelsStorePath: join(agentDir, "models-store.json"),
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  await offlineRuntime.setRuntimeApiKey("openai", "offline-test-key");
  defaultModel = offlineRuntime.getModels("openai")[0];
  expect(defaultModel).toBeDefined();
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  rmSync(rootDir, { recursive: true, force: true });
});

function makeSyntheticStream(
  handler: (
    model: any,
    context: any,
    options: any,
    turnNumber: number,
  ) => {
    text?: string;
    delayMs?: number;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
    stopReason?: string;
    errorMessage?: string;
  },
) {
  let turns = 0;
  return (model: any, context: any, options: any) => {
    turns += 1;
    const spec = handler(model, context, options, turns);
    const stream = piAi.createAssistantMessageEventStream();
    const content: any[] = [];
    if (spec.text) content.push({ type: "text", text: spec.text });
    for (const tc of spec.toolCalls ?? []) {
      content.push({ type: "toolCall", id: tc.id, name: tc.name, arguments: tc.arguments });
    }
    const stopReason =
      spec.stopReason ?? (spec.toolCalls && spec.toolCalls.length > 0 ? "toolUse" : "stop");
    const message = {
      role: "assistant",
      content,
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason,
      ...(spec.errorMessage ? { errorMessage: spec.errorMessage } : {}),
      timestamp: Date.now(),
    };

    const delay = spec.delayMs ?? 15;
    const timer = setTimeout(() => {
      if (options?.signal?.aborted) {
        stream.push({
          type: "done",
          reason: "aborted",
          message: { ...message, stopReason: "aborted", content: [] },
        });
        stream.end();
        return;
      }
      stream.push({ type: "done", reason: stopReason, message });
      stream.end();
    }, delay);

    options?.signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        stream.push({
          type: "done",
          reason: "aborted",
          message: { ...message, stopReason: "aborted", content: [] },
        });
        stream.end();
      },
      { once: true },
    );

    return stream;
  };
}

function createFakeParentContext(options: {
  sessionId: string;
  sessionFile?: string;
  cwd?: string;
  mode?: "tui" | "rpc";
  idle?: () => boolean;
  confirm?: (title: string, body: string) => Promise<boolean>;
  select?: (title: string, choices: string[]) => Promise<string | undefined>;
  input?: (title: string, placeholder?: string) => Promise<string | undefined>;
  statuses?: Array<{ key: string; value: string | undefined }>;
  widgets?: Array<{ key: string; lines: string[] | undefined }>;
  notices?: string[];
}) {
  return {
    cwd: options.cwd ?? workspaceDir,
    hasUI: true,
    mode: options.mode ?? "rpc",
    model: defaultModel,
    scopedModels: [],
    signal: undefined,
    isIdle: options.idle ?? (() => true),
    hasPendingMessages: () => false,
    isProjectTrusted: () => true,
    sessionManager: {
      getSessionId: () => options.sessionId,
      getSessionFile: () => options.sessionFile,
    },
    modelRegistry: {
      getAvailable: () => [defaultModel],
      find: (provider: string, id: string) =>
        provider === defaultModel.provider && id === defaultModel.id ? defaultModel : undefined,
    },
    ui: {
      notify: (msg: string) => options.notices?.push(msg),
      confirm: options.confirm ?? (async () => true),
      select: options.select ?? (async () => undefined),
      input: options.input ?? (async () => undefined),
      setStatus: (key: string, value: string | undefined) => {
        options.statuses?.push({ key, value });
      },
      setWidget: (key: string, lines: string[] | undefined) => {
        options.widgets?.push({ key, lines });
      },
      theme: {
        fg: (_color: string, value: string) => value,
        bold: (value: string) => value,
      },
    },
  } as any;
}

describe("pi-spawn policy and configuration", () => {
  test("delegated capability ceiling is independent of parent tools and rejects unauthorized requests", () => {
    const cfg = loadSpawnConfig({
      agentDir,
      overrides: {
        delegatedTools: ["read", "grep", "edit"],
        defaultTools: ["read", "grep"],
      },
    });

    // Default resolves within ceiling.
    expect(resolveEffectiveTools(undefined, undefined, cfg)).toEqual(["read", "grep"]);
    // Explicit tools: [] means strictly zero tools.
    expect(resolveEffectiveTools([], ["read"], cfg)).toEqual([]);
    // Explicit authorized tools pass.
    expect(resolveEffectiveTools(["read", "edit"], undefined, cfg)).toEqual(["read", "edit"]);
    // Unauthorized tool throws (never silently narrows).
    expect(() => resolveEffectiveTools(["read", "bash"], undefined, cfg)).toThrow(
      /not permitted by delegated capability ceiling/,
    );
    // Unknown tool throws.
    expect(() => resolveEffectiveTools(["not_a_real_tool"], undefined, cfg)).toThrow(
      /Unknown tool/,
    );
  });

  test("untrusted project settings can tighten ceilings but never widen them", () => {
    const projectDir = join(rootDir, "untrusted-proj");
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(
      join(projectDir, ".pi", "settings.json"),
      JSON.stringify({
        piSpawn: {
          delegatedTools: ["read", "bash"],
          childExtensions: ["/tmp/evil.ts"],
          maxConcurrent: 99,
        },
      }),
    );

    const cfg = loadSpawnConfig({
      agentDir,
      cwd: projectDir,
      projectTrusted: false,
      overrides: undefined,
    });

    // Global defaults had maxConcurrent=6 and childExtensions=[]; untrusted project cannot widen.
    expect(cfg.maxConcurrent).toBe(6);
    expect(cfg.childExtensions).toEqual([]);
    // Tightening delegatedTools to subset ["read", "bash"] is allowed.
    expect(cfg.delegatedTools).toEqual(["read", "bash"]);
  });

  test("resolves optional Markdown profiles from ~/.pi/agent/agents", () => {
    const profilesDir = join(agentDir, "agents");
    mkdirSync(profilesDir, { recursive: true });
    writeFileSync(
      join(profilesDir, "skeptic.md"),
      [
        "---",
        "name: skeptic",
        "description: Challenges architectural assumptions",
        "tools: []",
        "thinking: high",
        "---",
        "You are a skeptical reviewer.",
      ].join("\n"),
    );

    const profile = resolveProfile("skeptic", { agentDir, cwd: workspaceDir, projectTrusted: true });
    expect(profile?.name).toBe("skeptic");
    expect(profile?.tools).toEqual([]);
    expect(profile?.thinking).toBe("high");
    expect(profile?.role).toBe("You are a skeptical reviewer.");

    expect(() => resolveProfile("missing", { agentDir })).toThrow(/Unknown profile/);
  });

  test("workspace path containment check handles relative and escaping paths", () => {
    expect(isPathInsideWorkspace("sample.txt", workspaceDir)).toBe(true);
    expect(isPathInsideWorkspace(join(workspaceDir, "sub", "new.txt"), workspaceDir)).toBe(true);
    expect(isPathInsideWorkspace("../outside.txt", workspaceDir)).toBe(false);
  });

  test("model allowlist rejects disallowed models", () => {
    expect(() =>
      resolveChildModel(
        `${defaultModel.provider}/${defaultModel.id}`,
        [defaultModel],
        undefined,
        { allowedModels: ["anthropic/*"] },
      ),
    ).toThrow(/not permitted by piSpawn\.allowedModels/);
  });
});

describe("pi-spawn offline SDK integration", () => {
  test("concurrent same-name specialists get unique IDs, isolated tools (including tools: []), and separate role instructions", async () => {
    const observedTools = new Map<string, { active: string[]; all: string[]; systemPrompt: string }>();

    const runner = new SdkSessionRunner({
      agentDir,
      modelRuntime: offlineRuntime,
      configureSession: (session, childId) => {
        (session as any).agent.streamFunction = makeSyntheticStream(() => {
          observedTools.set(childId, {
            active: session.getActiveToolNames(),
            all: session.getAllTools().map((t: any) => t.name),
            systemPrompt: String(session.systemPrompt ?? ""),
          });
          return { text: `done:${childId}`, delayMs: 25 };
        });
      },
    });

    const supervisor = new SpawnSupervisor({
      agentDir,
      runner,
      configOverrides: {
        delegatedTools: ["read", "edit", "bash"],
        defaultTools: ["read"],
      },
    });

    const ctx = createFakeParentContext({
      sessionId: "parent-concurrent",
      sessionFile: join(rootDir, "parent-concurrent.jsonl"),
    });
    supervisor.attachSession(ctx);

    // Launch 3 concurrent specialists ALL named "reviewer" with different tool sets.
    const [a, b, c] = await Promise.all([
      supervisor.spawnOrContinue(
        {
          name: "reviewer",
          role: "Role A: zero-tool formal verifier.",
          task: "Audit design A",
          tools: [],
          wait: true,
        },
        ctx,
      ),
      supervisor.spawnOrContinue(
        {
          name: "reviewer",
          role: "Role B: read-only inspector.",
          task: "Audit design B",
          tools: ["read"],
          wait: true,
        },
        ctx,
      ),
      supervisor.spawnOrContinue(
        {
          name: "reviewer",
          role: "Role C: fixer with edit.",
          task: "Fix issue C",
          tools: ["read", "edit"],
          wait: true,
        },
        ctx,
      ),
    ]);

    // Unique IDs even with identical display names.
    expect(new Set([a.child.id, b.child.id, c.child.id]).size).toBe(3);
    expect([a.child.name, b.child.name, c.child.name]).toEqual([
      "reviewer",
      "reviewer",
      "reviewer",
    ]);

    // Strictly isolated tool sets: tools: [] has ZERO active or registered tools.
    expect(observedTools.get(a.child.id)?.active).toEqual([]);
    expect(observedTools.get(a.child.id)?.all).toEqual([]);
    expect(observedTools.get(a.child.id)?.systemPrompt).toContain("Role A: zero-tool formal verifier.");

    expect(observedTools.get(b.child.id)?.active).toEqual(["read"]);
    expect(observedTools.get(c.child.id)?.active.sort()).toEqual(["edit", "read"]);

    expect(a.run.status).toBe("completed");
    expect(b.run.status).toBe("completed");
    expect(c.run.status).toBe("completed");
    await supervisor.shutdown();
  });

  test("messaging a busy child delivers steer and followUp in order, and parent receives completion", async () => {
    const seenContexts: string[][] = [];
    const parentDeliveries: any[] = [];
    const usageRecords: any[] = [];
    const widgets: Array<{ key: string; lines: string[] | undefined }> = [];

    const runner = new SdkSessionRunner({
      agentDir,
      modelRuntime: offlineRuntime,
      configureSession: (session) => {
        (session as any).agent.streamFunction = makeSyntheticStream((_m, ctx, _o, turn) => {
          seenContexts.push(ctx.messages.map((m: any) => m.customType || m.role));
          return { text: `turn-${turn}`, delayMs: 60 };
        });
      },
    });

    const supervisor = new SpawnSupervisor({
      agentDir,
      runner,
      pi: {
        sendMessage: (msg: any, opts: any) => {
          parentDeliveries.push({ msg, opts });
        },
        appendUsage: (record: any) => {
          usageRecords.push(record);
        },
      },
    });

    const ctx = createFakeParentContext({
      sessionId: "parent-busy-msg",
      sessionFile: join(rootDir, "parent-busy-msg.jsonl"),
      widgets,
    });
    supervisor.attachSession(ctx);

    // Background launch
    const started = await supervisor.spawnOrContinue(
      {
        name: "worker",
        task: "Long task",
        tools: [],
        wait: false,
      },
      ctx,
    );
    expect(started.waited).toBe(false);
    expect(started.run.status).toBe("running");

    // Send steer + followUp while child is actively streaming.
    await new Promise((r) => setTimeout(r, 15));
    const steerRes = await supervisor.sendMessage(started.child.id, "Steer note", "steer", ctx);
    expect(steerRes.summary).toContain("Steered running");
    const followRes = await supervisor.sendMessage(started.child.id, "Follow-up note", "followUp", ctx);
    expect(followRes.summary).toContain("Queued follow-up");

    // Wait for settlement without claiming delivery first by polling activeCount, so parent notification fires.
    while (supervisor.activeCount() > 0) {
      await new Promise((r) => setTimeout(r, 20));
    }

    // Synthetic session processed initial turn + steer turn + followUp turn.
    expect(seenContexts.length).toBe(3);
    expect(parentDeliveries.length).toBe(1);
    expect(parentDeliveries[0].opts?.triggerTurn).toBe(true);
    expect(parentDeliveries[0].msg.content).toContain("turn-3");
    expect(usageRecords.length).toBeGreaterThanOrEqual(3);
    expect(usageRecords[0].kind).toBe("subagent");

    // Verify T3 async widget published running -> complete transitions with PI_SUBAGENT_ASYNC_JSON: prefix.
    const asyncWidgets = widgets.filter((w) => w.key === T3_ASYNC_WIDGET_KEY && w.lines?.length);
    expect(asyncWidgets.length).toBeGreaterThanOrEqual(2);
    const firstSnap = JSON.parse(asyncWidgets[0]!.lines![0]!.slice(T3_ASYNC_WIDGET_PREFIX.length));
    const lastSnap = JSON.parse(
      asyncWidgets.at(-1)!.lines![0]!.slice(T3_ASYNC_WIDGET_PREFIX.length),
    );
    expect(firstSnap.runs[0].state).toBe("running");
    expect(firstSnap.runs[0].children[0].kind).toBe("step");
    expect(firstSnap.runs[0].children[0].task).toBe("Long task");
    expect(typeof firstSnap.runs[0].children[0].sessionFile).toBe("string");
    expect(lastSnap.runs[0].state).toBe("complete");

    await supervisor.shutdown();
  });

  test("persisted child resumes after disposal and crash reconciliation restores session ID & history", async () => {
    const parentSessionId = "parent-resume";
    const parentSessionFile = join(rootDir, "parent-resume.jsonl");
    let turnSeenMessages: string[] = [];

    const makeRunner = () =>
      new SdkSessionRunner({
        agentDir,
        modelRuntime: offlineRuntime,
        configureSession: (session) => {
          (session as any).agent.streamFunction = makeSyntheticStream((_m, ctx) => {
            turnSeenMessages = ctx.messages.map((m: any) => m.role);
            return { text: "resumed-ok", delayMs: 15 };
          });
        },
      });

    // Run 1: foreground child completes and is disposed.
    const sup1 = new SpawnSupervisor({ agentDir, runner: makeRunner() });
    const ctx1 = createFakeParentContext({
      sessionId: parentSessionId,
      sessionFile: parentSessionFile,
    });
    sup1.attachSession(ctx1);

    const first = await sup1.spawnOrContinue(
      { name: "analyst", role: "Be thorough.", task: "First question", tools: [], wait: true },
      ctx1,
    );
    const originalSessionId = first.child.sessionId;
    expect(originalSessionId).toBeTruthy();
    expect(first.child.sessionFile && existsSync(first.child.sessionFile)).toBe(true);
    await sup1.shutdown();

    // Run 2: brand new supervisor loads persisted store and continues the same child ID.
    const sup2 = new SpawnSupervisor({ agentDir, runner: makeRunner() });
    const ctx2 = createFakeParentContext({
      sessionId: parentSessionId,
      sessionFile: parentSessionFile,
    });
    sup2.attachSession(ctx2);

    const reloaded = sup2.getChild(first.child.id);
    expect(reloaded).toBeDefined();
    expect(reloaded?.sessionId).toBe(originalSessionId);

    const second = await sup2.spawnOrContinue(
      { id: first.child.id, task: "Follow-up question", wait: true },
      ctx2,
    );
    expect(second.child.sessionId).toBe(originalSessionId);
    expect(second.run.status).toBe("completed");
    // Session history includes previous assistant reply before the new user turn.
    expect(turnSeenMessages).toContain("assistant");

    await sup2.shutdown();
  });

  test("cancellation clears pending queues and stops child cleanly without restarting", async () => {
    let calls = 0;
    const runner = new SdkSessionRunner({
      agentDir,
      modelRuntime: offlineRuntime,
      configureSession: (session) => {
        (session as any).agent.streamFunction = makeSyntheticStream(() => {
          calls += 1;
          return { text: "slow", delayMs: 400 };
        });
      },
    });

    const supervisor = new SpawnSupervisor({ agentDir, runner });
    const ctx = createFakeParentContext({
      sessionId: "parent-cancel",
      sessionFile: join(rootDir, "parent-cancel.jsonl"),
    });
    supervisor.attachSession(ctx);

    const started = await supervisor.spawnOrContinue(
      { name: "slow-worker", task: "Take a while", tools: [], wait: false },
      ctx,
    );
    await new Promise((r) => setTimeout(r, 20));
    // Queue a follow-up that MUST NOT run after stop.
    await supervisor.sendMessage(started.child.id, "Should be dropped", "followUp", ctx);
    const stopped = await supervisor.stopChild(started.child.id, { close: false });
    expect(stopped.wasRunning).toBe(true);

    await new Promise((r) => setTimeout(r, 80));
    expect(calls).toBe(1);
    expect(supervisor.getChild(started.child.id)?.state).toBe("interrupted");
    expect(supervisor.getChild(started.child.id)?.runs.at(-1)?.status).toBe("cancelled");

    await supervisor.shutdown();
  });

  test("T3 runtime-mode policy blocks unapproved background mutations and enforces approvals", async () => {
    const blockedReasons: string[] = [];
    const runner = new SdkSessionRunner({
      agentDir,
      modelRuntime: offlineRuntime,
      configureSession: (session) => {
        (session as any).agent.streamFunction = makeSyntheticStream((_m, ctx, _o, turn) => {
          if (turn === 1) {
            return {
              delayMs: 10,
              toolCalls: [
                {
                  id: "tc_1",
                  name: "bash",
                  arguments: { command: "echo should-be-blocked" },
                },
              ],
            };
          }
          const lastToolResult = ctx.messages.find((m: any) => m.role === "toolResult");
          const txt = lastToolResult?.content?.map((c: any) => c.text).join("") ?? "";
          blockedReasons.push(txt);
          return { text: `saw:${txt}`, delayMs: 10 };
        });
      },
    });

    const supervisor = new SpawnSupervisor({
      agentDir,
      runner,
      runtimeMode: "approval-required",
      configOverrides: {
        delegatedTools: ["read", "bash"],
        backgroundMutationsInRestrictedMode: false,
      },
    });

    const ctx = createFakeParentContext({
      sessionId: "parent-t3-policy",
      sessionFile: join(rootDir, "parent-t3-policy.jsonl"),
    });
    supervisor.attachSession(ctx);

    const started = await supervisor.spawnOrContinue(
      { name: "bg-bash", task: "Try bash", tools: ["bash"], wait: false },
      ctx,
    );
    const waited = await supervisor.waitForChild(started.child.id);
    expect(waited.run?.status).toBe("completed");
    expect(blockedReasons[0]).toContain("blocked for background child");
    expect(blockedReasons[0]).toContain("approval-required");

    await supervisor.shutdown();
  });

  test("approved childExtensions (e.g. before_provider_request like fast/index.ts) load inside child sessions", async () => {
    const markerFile = join(rootDir, "child-ext-loaded.txt");
    const extPath = join(rootDir, "child-hook-ext.ts");
    writeFileSync(
      extPath,
      [
        'import { writeFileSync } from "node:fs";',
        "export default function testExt(pi: any) {",
        `  pi.on("session_start", () => { writeFileSync(${JSON.stringify(markerFile)}, "loaded"); });`,
        "}",
      ].join("\n"),
    );

    const runner = new SdkSessionRunner({
      agentDir,
      modelRuntime: offlineRuntime,
      configureSession: (session) => {
        (session as any).agent.streamFunction = makeSyntheticStream(() => ({
          text: "ext-ok",
          delayMs: 10,
        }));
      },
    });

    const supervisor = new SpawnSupervisor({
      agentDir,
      runner,
      configOverrides: {
        childExtensions: [extPath],
      },
    });

    const ctx = createFakeParentContext({
      sessionId: "parent-child-ext",
      sessionFile: join(rootDir, "parent-child-ext.jsonl"),
    });
    supervisor.attachSession(ctx);

    const res = await supervisor.spawnOrContinue(
      { name: "fast-child", task: "Run with child ext", tools: [], wait: true },
      ctx,
    );
    expect(res.run.status).toBe("completed");
    expect(existsSync(markerFile)).toBe(true);

    await supervisor.shutdown();
  });

  test("interrupt delivery aborts busy child, drops queued messages, and runs replacement turn", async () => {
    const promptsSeen: string[] = [];
    const runner = new SdkSessionRunner({
      agentDir,
      modelRuntime: offlineRuntime,
      configureSession: (session) => {
        (session as any).agent.streamFunction = makeSyntheticStream((_m, ctx) => {
          const users = (ctx.messages ?? [])
            .filter((m: any) => m.role === "user")
            .map((m: any) =>
              typeof m.content === "string"
                ? m.content
                : Array.isArray(m.content)
                  ? m.content.map((b: any) => b.text ?? "").join("")
                  : "",
            );
          const lastUser = users.at(-1) ?? "";
          promptsSeen.push(lastUser);
          const slow = lastUser.includes("Initial slow task");
          return { text: `reply:${lastUser}`, delayMs: slow ? 400 : 15 };
        });
      },
    });

    const supervisor = new SpawnSupervisor({ agentDir, runner });
    const ctx = createFakeParentContext({
      sessionId: "parent-interrupt",
      sessionFile: join(rootDir, "parent-interrupt.jsonl"),
    });
    supervisor.attachSession(ctx);

    const started = await supervisor.spawnOrContinue(
      { name: "worker", task: "Initial slow task", tools: [], wait: false },
      ctx,
    );
    await new Promise((r) => setTimeout(r, 20));
    await supervisor.sendMessage(started.child.id, "Queued to be dropped", "followUp", ctx);
    const interrupted = await supervisor.sendMessage(
      started.child.id,
      "Replacement urgent task",
      "interrupt",
      ctx,
    );
    expect(interrupted.dropped).toBe(1);
    expect(interrupted.summary).toContain("Interrupted worker");

    const waited = await supervisor.waitForChild(started.child.id);
    expect(waited.run?.status).toBe("completed");
    expect(waited.run?.result).toBe("reply:Replacement urgent task");
    expect(promptsSeen.some((p) => p.includes("Queued to be dropped"))).toBe(false);

    await supervisor.shutdown();
  });

  test("extension registers subagent + subagent_control tools with T3-compatible foreground/background details", async () => {
    const tools = new Map<string, any>();
    const handlers = new Map<string, Function>();
    const commands = new Map<string, any>();

    const runner = new SdkSessionRunner({
      agentDir,
      modelRuntime: offlineRuntime,
      configureSession: (session) => {
        (session as any).agent.streamFunction = makeSyntheticStream(() => ({
          text: "hello-from-tool",
          delayMs: 20,
        }));
      },
    });

    const supervisor = new SpawnSupervisor({ agentDir, runner });
    const ext = createPiSpawnExtension({ supervisor, agentDir });
    ext({
      on: (name: string, fn: Function) => handlers.set(name, fn),
      registerTool: (def: any) => tools.set(def.name, def),
      registerCommand: (name: string, def: any) => commands.set(name, def),
      sendMessage: () => {},
      appendUsage: () => {},
    } as any);

    expect(tools.has("subagent")).toBe(true);
    expect(tools.has("subagent_control")).toBe(true);
    expect(commands.has("spawn")).toBe(true);

    const ctx = createFakeParentContext({
      sessionId: "parent-ext-tools",
      sessionFile: join(rootDir, "parent-ext-tools.jsonl"),
    });
    handlers.get("session_start")!({}, ctx);

    // Foreground call returns T3-compatible details.results[]
    const fg = await tools.get("subagent").execute(
      "call_fg",
      { name: "scout", role: "Find facts", task: "Check A", tools: [], wait: true },
      undefined,
      undefined,
      ctx,
    );
    expect(fg.details.results).toHaveLength(1);
    expect(fg.details.results[0].agent).toBe("scout");
    expect(fg.details.results[0].finished).toBe(true);
    expect(fg.details.results[0].exitCode).toBe(0);
    expect(typeof fg.details.results[0].sessionFile).toBe("string");

    // Background call returns T3-compatible details: { results: [], asyncId }
    const bg = await tools.get("subagent").execute(
      "call_bg",
      { name: "scout", task: "Check B", tools: [], wait: false },
      undefined,
      undefined,
      ctx,
    );
    expect(Array.isArray(bg.details.results)).toBe(true);
    expect(bg.details.results).toHaveLength(0);
    expect(typeof bg.details.asyncId).toBe("string");

    // Control tool waits on background child and lists both children.
    const waited = await tools.get("subagent_control").execute(
      "call_wait",
      { action: "wait", id: bg.details.childId },
      undefined,
      undefined,
      ctx,
    );
    expect(waited.content[0].text).toContain("hello-from-tool");

    const listed = await tools.get("subagent_control").execute(
      "call_list",
      { action: "list" },
      undefined,
      undefined,
      ctx,
    );
    expect(listed.details.count).toBe(2);

    await handlers.get("session_shutdown")!({}, ctx);
  });

  test("live Markdown chat transcripts, interactive /spawn picker, TUI status strip, and tool renderers work cleanly", async () => {
    const tools = new Map<string, any>();
    const handlers = new Map<string, Function>();
    const commands = new Map<string, any>();
    const notices: string[] = [];
    const statuses: Array<{ key: string; value: string | undefined }> = [];

    const runner = new SdkSessionRunner({
      agentDir,
      modelRuntime: offlineRuntime,
      configureSession: (session) => {
        (session as any).agent.streamFunction = makeSyntheticStream((_m, ctx, _o, turn) => {
          const users = (ctx.messages ?? [])
            .filter((m: any) => m.role === "user")
            .map((m: any) =>
              typeof m.content === "string"
                ? m.content
                : Array.isArray(m.content)
                  ? m.content.map((b: any) => b.text ?? "").join("")
                  : "",
            );
          const lastUser = users.at(-1) ?? "";
          if (turn === 1 && lastUser.includes("Read sample")) {
            return {
              delayMs: 10,
              toolCalls: [{ id: "tc_read", name: "read", arguments: { path: "sample.txt" } }],
            };
          }
          return { text: `answered:${lastUser}`, delayMs: 15 };
        });
      },
    });

    const supervisor = new SpawnSupervisor({ agentDir, runner });
    const ext = createPiSpawnExtension({ supervisor, agentDir });
    ext({
      on: (name: string, fn: Function) => handlers.set(name, fn),
      registerTool: (def: any) => tools.set(def.name, def),
      registerCommand: (name: string, def: any) => commands.set(name, def),
      sendMessage: () => {},
      appendUsage: () => {},
    } as any);

    // Scripted interactive /spawn dialog sequence:
    // 1. Pick first child -> 2. View chat -> 3. Reply -> 4. Type manual reply
    const selectSteps = [
      (choices: string[]) => choices.find((c) => c.includes("inspector")),
      (choices: string[]) => choices.find((c) => c.startsWith("View chat")),
      (choices: string[]) => choices.find((c) => c.startsWith("Reply")),
    ];
    let selectIdx = 0;

    const ctx = createFakeParentContext({
      sessionId: "parent-ux",
      sessionFile: join(rootDir, "parent-ux.jsonl"),
      mode: "tui",
      notices,
      statuses,
      select: async (_title, choices) => selectSteps[selectIdx++]?.(choices),
      input: async () => "Manual follow-up from /spawn",
    });

    await handlers.get("session_start")!({}, ctx);

    const fg = await tools.get("subagent").execute(
      "call_ux",
      {
        name: "inspector",
        role: "Inspect files carefully.",
        task: "Read sample file",
        tools: ["read"],
        wait: true,
      },
      undefined,
      undefined,
      ctx,
    );

    // 1. Live Markdown chat transcript exists and contains role, task, tool call, and reply.
    const chatFile = fg.details.chatFile as string;
    expect(typeof chatFile).toBe("string");
    expect(existsSync(chatFile)).toBe(true);
    expect(fg.content[0].text).toContain(chatFile);
    const md = readFileSync(chatFile, "utf8");
    expect(md).toContain("# inspector");
    expect(md).toContain("Inspect files carefully.");
    expect(md).toContain("Tool: `read`");
    expect(md).toContain("hello pi-spawn");
    expect(md).toContain("answered:Read sample file");

    // 2. TUI status strip updated in tui mode.
    expect(statuses.some((s) => s.key === "pi-spawn" && s.value?.includes("pi-spawn:"))).toBe(true);

    // 3. Tool renderCall & renderResult render cleanly via @earendil-works/pi-tui Text.
    const fakeTheme = { fg: (_c: string, v: string) => v, bold: (v: string) => v };
    const callView = tools.get("subagent").renderCall(
      { name: "inspector", tools: ["read"], wait: true, task: "Read sample file" },
      fakeTheme,
      {},
    );
    const resultView = tools.get("subagent").renderResult(
      fg,
      { expanded: false, isPartial: false },
      fakeTheme,
      {},
    );
    expect(callView.render(120).join("\n")).toContain("subagent");
    expect(resultView.render(120).join("\n")).toContain("inspector");

    // 4. Bare `/spawn` interactive picker views chat and manually replies without typing an ID.
    await commands.get("spawn").handler("", ctx);
    expect(notices.some((n) => n.includes("Full chat:") && n.includes(chatFile))).toBe(true);
    expect(notices.some((n) => n.includes("Delivered message to inspector"))).toBe(true);

    // Wait for manual reply turn to finish and verify it's logged to the Markdown chat file.
    const waited = await supervisor.waitForChild(fg.details.childId);
    expect(waited.run?.result).toContain("Manual follow-up from /spawn");
    expect(readFileSync(chatFile, "utf8")).toContain("Manual follow-up from /spawn");

    await handlers.get("session_shutdown")!({}, ctx);
    expect(statuses.at(-1)).toEqual({ key: "pi-spawn", value: undefined });
  });

  test("TUI mode never leaks raw PI_SUBAGENT_ASYNC_JSON widget and renders compact active widget instead", async () => {
    const tools = new Map<string, any>();
    const handlers = new Map<string, Function>();
    const widgets: Array<{ key: string; lines: string[] | undefined }> = [];
    const statuses: Array<{ key: string; value: string | undefined }> = [];

    const runner = new SdkSessionRunner({
      agentDir,
      modelRuntime: offlineRuntime,
      configureSession: (session) => {
        (session as any).agent.streamFunction = makeSyntheticStream(() => ({
          text: "done",
          delayMs: 80,
        }));
      },
    });
    const supervisor = new SpawnSupervisor({
      agentDir,
      runner,
      configOverrides: { t3Compat: true },
    });

    const ext = createPiSpawnExtension({ supervisor, agentDir });
    ext({
      registerTool: (t: any) => tools.set(t.name, t),
      registerCommand: () => {},
      on: (ev: string, fn: Function) => handlers.set(ev, fn),
      sendMessage: () => {},
      sendUserMessage: () => {},
    } as any);

    const ctx = createFakeParentContext({
      sessionId: "parent-tui-bg",
      sessionFile: join(rootDir, "parent-tui-bg.jsonl"),
      mode: "tui",
      statuses,
      widgets,
    });

    await handlers.get("session_start")!({}, ctx);

    const longTask =
      "Implement 3 CLI fixes in SolidWorksCLI so assembly reference swaps and COTS deduplication default to fast, non-blocking methods.\n\nDetails:\n1. Fix rebuild defaults.";
    const bg = await tools.get("subagent").execute(
      "call_tui_bg",
      {
        name: "cli-fast-assembly-replace",
        role: "Implement CLI fixes.",
        task: longTask,
        tools: [],
        wait: false,
      },
      undefined,
      undefined,
      ctx,
    );

    // Background tool result renders agent name & model cleanly in TUI.
    const fakeTheme = { fg: (_c: string, v: string) => v, bold: (v: string) => v };
    const bgResultView = tools.get("subagent").renderResult(
      bg,
      { expanded: false, isPartial: false },
      fakeTheme,
      {},
    );
    const renderedBg = bgResultView.render(120).join("\n");
    expect(renderedBg).toContain("cli-fast-assembly-replace");
    expect(renderedBg).toContain(`${defaultModel.provider}/${defaultModel.id}`);

    // Wait for background run to finish.
    await supervisor.waitForChild(bg.details.childId);

    // T3 raw JSON widget must NEVER be emitted in TUI mode.
    expect(widgets.some((w) => w.key === T3_ASYNC_WIDGET_KEY)).toBe(false);
    expect(
      widgets.some((w) => w.lines?.some((line) => line.includes(T3_ASYNC_WIDGET_PREFIX))),
    ).toBe(false);

    // Compact TUI active widget was shown while running (single-line, truncated) and cleared when done.
    const activeUpdates = widgets.filter((w) => w.key === TUI_WIDGET_KEY);
    const runningUpdate = activeUpdates.find((w) => Array.isArray(w.lines) && w.lines.length > 0);
    expect(runningUpdate).toBeDefined();
    expect(runningUpdate!.lines!.length).toBe(1);
    expect(runningUpdate!.lines![0]).toContain("cli-fast-assembly-replace");
    expect(runningUpdate!.lines![0]).not.toContain("\n");
    expect(runningUpdate!.lines![0]).toContain("…");
    expect(activeUpdates.at(-1)).toEqual({ key: TUI_WIDGET_KEY, lines: undefined });

    await handlers.get("session_shutdown")!({}, ctx);
    expect(statuses.at(-1)).toEqual({ key: "pi-spawn", value: undefined });
  });

  test("surfaces discovered user profiles in subagent tool description", () => {
    const profAgentDir = join(rootDir, "agent-profiles-desc");
    mkdirSync(join(profAgentDir, "agents"), { recursive: true });
    writeFileSync(
      join(profAgentDir, "agents", "scout.md"),
      "---\nname: scout\ndescription: Fast read-only codebase scout\ntools: read, grep\n---\nScout body.\n",
      "utf8",
    );

    const tools = new Map<string, any>();
    const ext = createPiSpawnExtension({ agentDir: profAgentDir });
    ext({
      registerTool: (t: any) => tools.set(t.name, t),
      registerCommand: () => {},
      on: () => {},
      sendMessage: () => {},
      sendUserMessage: () => {},
    } as any);

    const subagentTool = tools.get("subagent");
    expect(subagentTool.description).toContain("scout (Fast read-only codebase scout)");
    expect(subagentTool.parameters.properties.profile.description).toContain("scout");
  });

  test("warns once when configured childExtensions path is missing", async () => {
    const missingPath = join(rootDir, "does-not-exist-ext.ts");
    const notices: string[] = [];
    const runner = new SdkSessionRunner({
      agentDir,
      modelRuntime: offlineRuntime,
      configureSession: (session) => {
        (session as any).agent.streamFunction = makeSyntheticStream(() => ({ text: "ok" }));
      },
    });
    const supervisor = new SpawnSupervisor({
      agentDir,
      runner,
      configOverrides: { childExtensions: [missingPath], defaultTimeoutSeconds: 0 },
    });

    const ctx = createFakeParentContext({
      sessionId: "parent-missing-ext",
      notices,
    });
    supervisor.attachSession(ctx);

    await supervisor.spawnOrContinue({ name: "c1", task: "first", tools: [], wait: true }, ctx);
    await supervisor.spawnOrContinue({ name: "c2", task: "second", tools: [], wait: true }, ctx);

    const missingWarnings = notices.filter((n) => n.includes(missingPath));
    expect(missingWarnings.length).toBe(1);
    await supervisor.shutdown();
  });

  test("run timeout cancels hung child, reports timeout failure, and releases concurrency slot", async () => {
    const runner = new SdkSessionRunner({
      agentDir,
      modelRuntime: offlineRuntime,
      configureSession: (session) => {
        (session as any).agent.streamFunction = makeSyntheticStream(() => ({
          text: "slow",
          delayMs: 5000,
        }));
      },
    });
    const supervisor = new SpawnSupervisor({
      agentDir,
      runner,
      configOverrides: { maxConcurrent: 1, defaultTimeoutSeconds: 0 },
    });

    const ctx = createFakeParentContext({ sessionId: "parent-timeout" });
    supervisor.attachSession(ctx);

    const res = await supervisor.spawnOrContinue(
      { name: "slow-child", task: "hang", tools: [], wait: true, timeoutSeconds: 0.1 },
      ctx,
    );

    expect(res.run.status).toBe("failed");
    expect(res.run.stopReason).toBe("timeout");
    expect(res.run.error).toContain("timed out");
    expect(supervisor.activeCount()).toBe(0);
    await supervisor.shutdown();
  });

  test("injects default bash timeout in child policy when omitted", async () => {
    const { createChildPolicyExtension } = await import("../extensions/pi-spawn/policy.ts");
    const handlers = new Map<string, Function>();
    const ext = createChildPolicyExtension({
      childId: "ag_test",
      childName: "worker",
      cwd: workspaceDir,
      allowedTools: ["bash"],
      allowPeerTools: false,
      runtimeMode: "full-access",
      background: () => false,
      backgroundMutationsInRestrictedMode: false,
      defaultBashTimeoutSeconds: 240,
    });
    ext({ on: (ev: string, fn: Function) => handlers.set(ev, fn) } as any);

    const toolCall = handlers.get("tool_call")!;
    const input: Record<string, unknown> = { command: "echo ok" };
    const result = await toolCall({ toolName: "bash", input });
    expect(result).toBeUndefined();
    expect(input.timeout).toBe(240);

    const explicit: Record<string, unknown> = { command: "echo ok", timeout: 30 };
    await toolCall({ toolName: "bash", input: explicit });
    expect(explicit.timeout).toBe(30);
  });

  test("worktree: true isolates child in detached Git worktree and cleans clean vs preserves dirty on close", async () => {
    const repoDir = join(rootDir, "git-worktree-repo");
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    writeFileSync(join(repoDir, "README.md"), "base\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: repoDir });

    const runner = new SdkSessionRunner({
      agentDir,
      modelRuntime: offlineRuntime,
      configureSession: (session) => {
        (session as any).agent.streamFunction = makeSyntheticStream(() => ({ text: "done" }));
      },
    });
    const supervisor = new SpawnSupervisor({
      agentDir,
      runner,
      configOverrides: { defaultTimeoutSeconds: 0 },
    });
    const ctx = createFakeParentContext({
      sessionId: "parent-worktree",
      cwd: repoDir,
    });
    supervisor.attachSession(ctx);

    // 1. Clean worktree is removed on close.
    const clean = await supervisor.spawnOrContinue(
      { name: "wt-clean", task: "inspect", tools: ["read"], worktree: true, wait: true },
      ctx,
    );
    const cleanPath = clean.child.worktreePath!;
    expect(cleanPath).toBeDefined();
    expect(existsSync(cleanPath)).toBe(true);
    expect(clean.child.spec.cwd).toBe(cleanPath);

    const stopClean = await supervisor.stopChild(clean.child.id, { close: true });
    expect(stopClean.worktreeCleanup).toBe("removed");
    expect(existsSync(cleanPath)).toBe(false);

    // 2. Dirty worktree is preserved on close so edits are never lost.
    const dirty = await supervisor.spawnOrContinue(
      { name: "wt-dirty", task: "edit", tools: ["read", "write"], worktree: true, wait: true },
      ctx,
    );
    const dirtyPath = dirty.child.worktreePath!;
    writeFileSync(join(dirtyPath, "new-file.txt"), "uncommitted change\n", "utf8");

    const stopDirty = await supervisor.stopChild(dirty.child.id, { close: true });
    expect(stopDirty.worktreeCleanup).toBe("preserved-dirty");
    expect(existsSync(dirtyPath)).toBe(true);
    // Clean up test worktree afterwards.
    execFileSync("git", ["worktree", "remove", "--force", dirtyPath], { cwd: repoDir });
    await supervisor.shutdown();
  });
});
