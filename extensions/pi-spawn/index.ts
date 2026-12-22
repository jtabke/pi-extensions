import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadSpawnConfig } from "./config.ts";
import { discoverProfiles } from "./profiles.ts";
import { SpawnSupervisor } from "./supervisor.ts";
import { buildBackgroundDetails, buildForegroundDetails } from "./t3.ts";
import {
  clearTuiStatus,
  formatPolicyText,
  renderControlCall,
  renderControlResult,
  renderSubagentCall,
  renderSubagentResult,
  runInteractiveSpawnMenu,
  updateTuiStatus,
} from "./ui.ts";
import {
  type ChildRecord,
  DELIVERY_MODES,
  type DeliveryMode,
  type RunRecord,
  SpawnError,
  THINKING_LEVELS,
  type ThinkingLevel,
} from "./types.ts";

function formatChildSummary(child: ChildRecord): string {
  const latest = child.runs.at(-1);
  const model = `${child.spec.model.provider}/${child.spec.model.id}`;
  const tools = child.spec.tools.length > 0 ? child.spec.tools.join(",") : "none";
  const status = latest ? `${child.state} (last run: ${latest.status})` : child.state;
  const taskSnippet = latest ? latest.task.replace(/\s+/g, " ").slice(0, 100) : "";
  return `${child.id} | ${child.name} | ${status} | ${model} | tools:[${tools}]${taskSnippet ? ` | ${taskSnippet}` : ""}`;
}

function formatChatLink(child: ChildRecord): string {
  const worktreeLine = child.worktreePath ? `\nWorktree: ${child.worktreePath}` : "";
  const chatLine = child.chatFile ? `\nChat: [${child.name} (${child.id}) chat](${child.chatFile})` : "";
  return `${worktreeLine}${chatLine}`;
}

function formatRunOutput(child: ChildRecord, run: RunRecord): string {
  const head = `[${child.name} (${child.id}) · ${run.status}]`;
  const body =
    run.status === "failed"
      ? `Error: ${run.error ?? "unknown error"}${run.result ? `\n\n${run.result}` : ""}`
      : run.result?.trim() || "(no output)";
  return `${head}\n${body}${formatChatLink(child)}`;
}

export function createPiSpawnExtension(options?: {
  supervisor?: SpawnSupervisor;
  agentDir?: string;
}) {
  return function piSpawn(pi: ExtensionAPI): void {
    const initialConfig = loadSpawnConfig({ agentDir: options?.agentDir });
    if (!initialConfig.enabled) return;

    const supervisor =
      options?.supervisor ??
      new SpawnSupervisor({
        pi,
        agentDir: options?.agentDir,
      });

    let latestCtx: ExtensionContext | undefined;

    supervisor.subscribe(() => {
      updateTuiStatus(supervisor, latestCtx);
    });

    pi.on("session_start", async (_event, ctx) => {
      latestCtx = ctx;
      if (supervisor.activeCount() > 0) {
        await supervisor.shutdown();
      }
      supervisor.attachSession(ctx);
      updateTuiStatus(supervisor, ctx);
    });

    pi.on("agent_settled", (_event, ctx) => {
      latestCtx = ctx;
      supervisor.updateContext(ctx);
      updateTuiStatus(supervisor, ctx);
      setTimeout(() => supervisor.flushParentDeliveries(), 0);
    });

    pi.on("session_shutdown", async () => {
      clearTuiStatus(latestCtx);
      await supervisor.shutdown();
    });

    // Tool 1: `subagent` — launch a dynamic specialist or continue an existing child by ID.
    // Preserves exact T3 Code native child card & async tracking compatibility.
    const discoveredProfiles = discoverProfiles({ agentDir: options?.agentDir });
    const profileNamesHint =
      discoveredProfiles.length > 0
        ? ` Available user profiles: ${discoveredProfiles.map((p) => `${p.name} (${p.description})`).join("; ")}.`
        : "";

    const subagentParams = Type.Object({
      task: Type.String({
        description: "Self-contained assignment for the specialist.",
      }),
      id: Type.Optional(
        Type.String({
          description: "Existing subagent ID to continue with a new task.",
        }),
      ),
      role: Type.Optional(
        Type.String({
          description: "Inline specialist role instructions (separate from task).",
        }),
      ),
      profile: Type.Optional(
        Type.String({
          description: `Optional Markdown profile name for reusable defaults.${profileNamesHint}`,
        }),
      ),
      name: Type.Optional(
        Type.String({
          description: "Display label (non-unique; concurrent same-name children are allowed).",
        }),
      ),
      model: Type.Optional(
        Type.String({
          description: "Model override (provider/model-id or unambiguous model id).",
        }),
      ),
      thinking: Type.Optional(
        Type.Unsafe<ThinkingLevel>({
          type: "string",
          enum: [...THINKING_LEVELS],
          description: "Thinking level override.",
        }),
      ),
      tools: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Explicit tool allowlist within operator ceiling; pass [] for a strictly zero-tool reasoning specialist.",
        }),
      ),
      skills: Type.Optional(
        Type.Array(Type.String(), {
          description: "Optional skill names to inline into the specialist prompt.",
        }),
      ),
      context: Type.Optional(
        Type.String({
          description: "Optional explicit context/handoff block supplied to a fresh child.",
        }),
      ),
      cwd: Type.Optional(
        Type.String({
          description: "Working directory override (relative to current cwd or absolute).",
        }),
      ),
      projectContext: Type.Optional(
        Type.Boolean({
          description: "Include project AGENTS.md context files (default from piSpawn config).",
        }),
      ),
      peerMessaging: Type.Optional(
        Type.Boolean({
          description: "Grant peer_list/peer_send tools when authorized (default false).",
        }),
      ),
      wait: Type.Optional(
        Type.Boolean({
          description:
            "Wait for completion and return output inline (true), or run in background and return ID immediately (false).",
        }),
      ),
      timeoutSeconds: Type.Optional(
        Type.Number({
          minimum: 0,
          description:
            "Optional per-run wall-clock timeout in seconds (0 disables; defaults to piSpawn.defaultTimeoutSeconds).",
        }),
      ),
      worktree: Type.Optional(
        Type.Boolean({
          description:
            "Launch in a fresh detached Git worktree at HEAD so concurrent writers stay isolated (default false).",
        }),
      ),
    });

    pi.registerTool({
      name: initialConfig.toolName,
      label: "Subagent",
      description:
        `Launch a dynamic specialist (inline role + task, optional profile, model/thinking, explicit tools including [], skills, optional isolated worktree) or continue an existing specialist by id. Supports foreground (wait: true) and background (wait: false) execution on one unified lifecycle.${profileNamesHint}`,
      parameters: subagentParams,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        try {
          const { child, run, waited } = await supervisor.spawnOrContinue(params, ctx, {
            toolCallId,
            signal,
            onProgress: (snapshot) => {
              if (!onUpdate) return;
              const currentChild = supervisor.getChild(snapshot.childId);
              const currentRun = currentChild?.runs.find((r) => r.id === snapshot.runId);
              if (!currentChild || !currentRun) return;
              onUpdate({
                content: [
                  {
                    type: "text",
                    text: snapshot.text || `${snapshot.name} (${snapshot.childId}): ${snapshot.status}`,
                  },
                ],
                details: buildForegroundDetails(currentChild, currentRun, false, snapshot.text),
              });
            },
          });

          if (!waited) {
            return {
              content: [
                {
                  type: "text",
                  text:
                    `Started ${child.name} (id: ${child.id}, run: ${run.id}, model: ${child.spec.model.provider}/${child.spec.model.id}). ` +
                    `Use ${initialConfig.controlToolName} to check status, steer, wait, or stop.` +
                    formatChatLink(child),
                },
              ],
              details: {
                ...buildBackgroundDetails(child, run),
                agent: child.name,
                model: `${child.spec.model.provider}/${child.spec.model.id}`,
                ...(child.chatFile ? { chatFile: child.chatFile } : {}),
              },
            };
          }

          return {
            content: [{ type: "text", text: formatRunOutput(child, run) }],
            details: {
              ...buildForegroundDetails(child, run, true),
              ...(child.chatFile ? { chatFile: child.chatFile } : {}),
            },
          };
        } catch (err) {
          if (err instanceof SpawnError) throw new Error(err.message);
          throw err;
        }
      },
      renderCall: (args, theme) => renderSubagentCall(args, theme),
      renderResult: (result, options, theme) => renderSubagentResult(result, options, theme),
    });

    // Tool 2: `subagent_control` — crisp supervision & messaging tool (never pollutes T3 child cards).
    const controlActions = ["list", "status", "send", "wait", "stop"] as const;
    type ControlAction = (typeof controlActions)[number];

    const controlParams = Type.Object({
      action: Type.Unsafe<ControlAction>({
        type: "string",
        enum: [...controlActions],
        description: "Control operation: list, status, send, wait, or stop.",
      }),
      id: Type.Optional(
        Type.String({
          description: "Target subagent ID (required for status, send, wait; omit on stop to stop all).",
        }),
      ),
      message: Type.Optional(
        Type.String({
          description: "Message text (required for action: send).",
        }),
      ),
      mode: Type.Optional(
        Type.Unsafe<DeliveryMode>({
          type: "string",
          enum: [...DELIVERY_MODES],
          description: "Delivery mode for action: send — steer (default), followUp, or interrupt.",
        }),
      ),
      timeoutSeconds: Type.Optional(
        Type.Number({
          minimum: 1,
          description: "Optional wait timeout in seconds (for action: wait).",
        }),
      ),
      close: Type.Optional(
        Type.Boolean({
          description: "Also mark the child closed (for action: stop).",
        }),
      ),
    });

    pi.registerTool({
      name: initialConfig.controlToolName,
      label: "Subagent Control",
      description:
        "Inspect, message (including busy children via steer/followUp/interrupt), wait on, or stop subagents started by this session.",
      parameters: controlParams,
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        supervisor.updateContext(ctx);

        try {
          switch (params.action) {
            case "list": {
              const children = supervisor.listChildren();
              const text =
                children.length === 0
                  ? "No subagents in this session."
                  : children.map(formatChildSummary).join("\n");
              return {
                content: [{ type: "text", text }],
                details: { count: children.length, active: supervisor.activeCount() },
              };
            }

            case "status": {
              if (!params.id) throw new SpawnError('Action "status" requires "id".');
              const child = supervisor.getChild(params.id);
              if (!child) throw new SpawnError(`No subagent found with id "${params.id}".`);
              const latest = child.runs.at(-1);
              const lines = [
                formatChildSummary(child),
                `session: ${child.sessionId ?? "(not started)"}`,
                ...(child.worktreePath ? [`worktree: ${child.worktreePath}`] : []),
                ...(child.chatFile ? [`chat: [${child.name} (${child.id}) chat](${child.chatFile})`] : []),
                `runs: ${child.runs.length}`,
                ...(latest?.lastActivity ? [`activity: ${latest.lastActivity}`] : []),
                ...(latest?.result ? [`\nLatest output:\n${latest.result}`] : []),
                ...(latest?.error ? [`\nError: ${latest.error}`] : []),
              ];
              return {
                content: [{ type: "text", text: lines.join("\n") }],
                details: {
                  childId: child.id,
                  state: child.state,
                  runCount: child.runs.length,
                  ...(child.chatFile ? { chatFile: child.chatFile } : {}),
                },
              };
            }

            case "send": {
              if (!params.id) throw new SpawnError('Action "send" requires "id".');
              if (!params.message?.trim()) {
                throw new SpawnError('Action "send" requires non-empty "message".');
              }
              const mode: DeliveryMode =
                params.mode && (DELIVERY_MODES as readonly string[]).includes(params.mode)
                  ? params.mode
                  : "steer";
              const res = await supervisor.sendMessage(params.id, params.message, mode, ctx);
              return {
                content: [{ type: "text", text: res.summary }],
                details: {
                  childId: res.child.id,
                  mode: res.delivery,
                  dropped: res.dropped,
                },
              };
            }

            case "wait": {
              if (!params.id) throw new SpawnError('Action "wait" requires "id".');
              const { child, run, timedOut } = await supervisor.waitForChild(params.id, {
                timeoutMs:
                  params.timeoutSeconds !== undefined ? params.timeoutSeconds * 1000 : undefined,
                signal,
              });
              if (timedOut) {
                return {
                  content: [
                    {
                      type: "text",
                      text: `Timed out waiting for ${child.name} (${child.id}); still ${child.state}.`,
                    },
                  ],
                  details: { childId: child.id, timedOut: true, state: child.state },
                };
              }
              const text = run ? formatRunOutput(child, run) : `${child.name} (${child.id}) has no runs.`;
              return {
                content: [{ type: "text", text }],
                details: { childId: child.id, runId: run?.id, status: run?.status, timedOut: false },
              };
            }

            case "stop": {
              if (!params.id) {
                const count = await supervisor.stopAll({ close: params.close });
                return {
                  content: [{ type: "text", text: `Stopped ${count} active subagent(s).` }],
                  details: { stopped: count },
                };
              }
              const { child, wasRunning, worktreeCleanup } = await supervisor.stopChild(params.id, {
                close: params.close,
              });
              const wtNote =
                worktreeCleanup === "removed"
                  ? " (cleaned up worktree)"
                  : worktreeCleanup === "preserved-dirty"
                    ? ` (preserved worktree with changes at ${child.worktreePath})`
                    : "";
              return {
                content: [
                  {
                    type: "text",
                    text:
                      (wasRunning
                        ? `Stopped ${child.name} (${child.id}).`
                        : `${child.name} (${child.id}) was not running (state: ${child.state}).`) +
                      wtNote,
                  },
                ],
                details: {
                  childId: child.id,
                  wasRunning,
                  state: child.state,
                  ...(worktreeCleanup ? { worktreeCleanup } : {}),
                },
              };
            }
          }
        } catch (err) {
          if (err instanceof SpawnError) throw new Error(err.message);
          throw err;
        }
      },
      renderCall: (args, theme) => renderControlCall(args, theme),
      renderResult: (result, options, theme) => renderControlResult(result, options, theme),
    });

    // Operator command: `/spawn` (interactive menu when bare, or direct subcommands).
    pi.registerCommand("spawn", {
      description:
        "Interactive subagent menu (/spawn), or: list | chat <id> | inspect <id> | reply <id> <msg> | steer <id> <msg> | interrupt <id> <msg> | stop [id|all] | profiles | policy",
      getArgumentCompletions: (prefix) => {
        const sub = prefix.trimStart().toLowerCase();
        const items = [
          { value: "list", label: "list", description: "List subagents in this session" },
          { value: "chat ", label: "chat <id>", description: "Show recent chat excerpt and transcript path" },
          { value: "inspect ", label: "inspect <id>", description: "Show details and output for a subagent" },
          { value: "reply ", label: "reply <id> <msg>", description: "Reply to or steer a subagent" },
          { value: "steer ", label: "steer <id> <msg>", description: "Send a steering message to a subagent" },
          { value: "interrupt ", label: "interrupt <id> <msg>", description: "Interrupt a running subagent with a new instruction" },
          { value: "stop ", label: "stop <id|all>", description: "Stop one or all running subagents" },
          { value: "profiles", label: "profiles", description: "List discovered Markdown profiles" },
          { value: "policy", label: "policy", description: "Show active delegated capability policy" },
        ].filter((item) => item.value.startsWith(sub));
        return items.length > 0 ? items : null;
      },
      handler: async (args: string, ctx: ExtensionContext) => {
        latestCtx = ctx;
        supervisor.updateContext(ctx);
        const trimmed = args.trim();

        // Bare `/spawn` opens the zero-ID interactive picker in T3 & Pi TUI.
        if (!trimmed) {
          await runInteractiveSpawnMenu(supervisor, ctx, options?.agentDir);
          return;
        }

        const [cmd = "list", ...rest] = trimmed.split(/\s+/);

        const report = (text: string, level: "info" | "warning" | "error" = "info") => {
          ctx.ui.notify(text, level);
        };

        try {
          if (cmd === "list") {
            const children = supervisor.listChildren();
            report(
              children.length === 0
                ? "pi-spawn: no subagents in this session."
                : children.map(formatChildSummary).join("\n"),
            );
            return;
          }

          if (cmd === "chat") {
            const id = rest[0];
            if (!id) {
              report("Usage: /spawn chat <id>", "warning");
              return;
            }
            const child = supervisor.getChild(id);
            if (!child) {
              report(`pi-spawn: no subagent "${id}".`, "warning");
              return;
            }
            const excerpt = supervisor.readChatExcerpt(id, 1800);
            const linkLine = child.chatFile ? `\n\nFull chat: ${child.chatFile}` : "";
            report(`${excerpt}${linkLine}`);
            return;
          }

          if (cmd === "inspect") {
            const id = rest[0];
            if (!id) {
              report("Usage: /spawn inspect <id>", "warning");
              return;
            }
            const child = supervisor.getChild(id);
            if (!child) {
              report(`pi-spawn: no subagent "${id}".`, "warning");
              return;
            }
            const latest = child.runs.at(-1);
            report(
              [
                formatChildSummary(child),
                ...(child.chatFile ? [`chatFile: ${child.chatFile}`] : []),
                `sessionFile: ${child.sessionFile ?? "(in-memory)"}`,
                ...(child.spec.role ? [`role: ${child.spec.role.slice(0, 200)}`] : []),
                ...(latest?.result ? [`output:\n${latest.result.slice(0, 1500)}`] : []),
              ].join("\n"),
            );
            return;
          }

          if (cmd === "steer" || cmd === "reply" || cmd === "interrupt") {
            const [id, ...msgParts] = rest;
            const msg = msgParts.join(" ").trim();
            if (!id || !msg) {
              report(`Usage: /spawn ${cmd} <id> <message>`, "warning");
              return;
            }
            const mode = cmd === "interrupt" ? "interrupt" : "steer";
            const res = await supervisor.sendMessage(id, msg, mode, ctx);
            report(res.summary);
            return;
          }

          if (cmd === "stop") {
            const target = rest[0];
            if (!target || target === "all") {
              const count = await supervisor.stopAll({ close: false });
              report(`pi-spawn: stopped ${count} active subagent(s).`);
              return;
            }
            const res = await supervisor.stopChild(target, { close: false });
            report(
              res.wasRunning
                ? `pi-spawn: stopped ${res.child.name} (${res.child.id}).`
                : `pi-spawn: ${res.child.name} (${res.child.id}) is ${res.child.state}.`,
            );
            return;
          }

          if (cmd === "profiles") {
            const trusted = typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : true;
            const profiles = discoverProfiles({
              agentDir: options?.agentDir,
              cwd: ctx.cwd,
              projectTrusted: trusted,
            });
            report(
              profiles.length === 0
                ? "pi-spawn: no profiles found in ~/.pi/agent/agents or .pi/agents."
                : profiles
                    .map((p) => `${p.name} (${p.source}): ${p.description}`)
                    .join("\n"),
            );
            return;
          }

          if (cmd === "policy") {
            report(formatPolicyText(supervisor));
            return;
          }

          report(
            "Usage: /spawn [list | chat <id> | inspect <id> | reply <id> <msg> | steer <id> <msg> | interrupt <id> <msg> | stop <id|all> | profiles | policy]",
            "warning",
          );
        } catch (err) {
          report(err instanceof Error ? err.message : String(err), "error");
        }
      },
    });
  };
}

const piSpawn = createPiSpawnExtension();
export default piSpawn;
