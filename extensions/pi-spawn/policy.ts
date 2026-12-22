import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
  BUILTIN_TOOL_NAMES,
  FILE_EDIT_BUILTIN_TOOLS,
  READ_ONLY_BUILTIN_TOOLS,
  type ModelRef,
  type SpawnConfig,
  SpawnError,
  type T3RuntimeMode,
  type ToolApprovalRequest,
} from "./types.ts";

const KNOWN_BUILTIN_SET = new Set<string>(BUILTIN_TOOL_NAMES);

export const CHILD_PEER_TOOLS = ["peer_list", "peer_send"] as const;
const CHILD_PEER_TOOL_SET = new Set<string>(CHILD_PEER_TOOLS);

/**
 * Resolve the effective child tool list strictly from the operator's delegated
 * capability ceiling and the launch/profile request.
 *
 * The parent's active tools are NEVER an input here, so a delegation-only
 * parent (`activeTools: ["subagent"]`) can still launch authorized editing
 * children while unauthorized requests are explicitly rejected.
 */
export function resolveEffectiveTools(
  requested: readonly string[] | undefined,
  profileTools: readonly string[] | undefined,
  config: Pick<SpawnConfig, "delegatedTools" | "defaultTools">,
): string[] {
  const ceiling = new Set(config.delegatedTools);

  // Explicit `tools: []` means strictly zero tools.
  const source = requested ?? profileTools;
  if (source !== undefined) {
    const normalized = [...new Set(source.map((t) => t.trim()).filter(Boolean))];
    const unknown = normalized.filter((tool) => !KNOWN_BUILTIN_SET.has(tool));
    if (unknown.length > 0) {
      throw new SpawnError(
        `Unknown tool(s): ${unknown.join(", ")}. Known tools: ${BUILTIN_TOOL_NAMES.join(", ")}.`,
      );
    }
    const denied = normalized.filter((tool) => !ceiling.has(tool));
    if (denied.length > 0) {
      throw new SpawnError(
        `Tool(s) not permitted by delegated capability ceiling: ${denied.join(", ")}. ` +
          `Authorized delegated tools: ${config.delegatedTools.length > 0 ? config.delegatedTools.join(", ") : "(none)"}.`,
      );
    }
    return normalized;
  }

  // Default tools are clipped to the operator ceiling.
  return config.defaultTools.filter((tool) => KNOWN_BUILTIN_SET.has(tool) && ceiling.has(tool));
}

function modelMatchesPattern(model: ModelRef, pattern: string): boolean {
  const normalized = pattern.trim().toLowerCase();
  if (!normalized || normalized === "*") return true;
  const full = `${model.provider}/${model.id}`.toLowerCase();
  const id = model.id.toLowerCase();
  if (normalized.endsWith("/*")) {
    const prefix = normalized.slice(0, -1);
    return full.startsWith(prefix);
  }
  return full === normalized || id === normalized;
}

export function resolveChildModel(
  requestedPattern: string | undefined,
  availableModels: readonly Model<Api>[],
  fallbackModel: ModelRef | undefined,
  config: Pick<SpawnConfig, "allowedModels" | "defaultModel">,
): ModelRef {
  const pattern = requestedPattern?.trim() || config.defaultModel?.trim();
  let resolved: ModelRef | undefined;

  if (!pattern) {
    resolved = fallbackModel;
    if (!resolved) {
      const first = availableModels[0];
      if (!first) {
        throw new SpawnError("No model available for subagent launch.");
      }
      resolved = { provider: first.provider, id: first.id };
    }
  } else {
    const lower = pattern.toLowerCase();
    // Exact `provider/id` match first.
    const exactFull = availableModels.find(
      (m) => `${m.provider}/${m.id}`.toLowerCase() === lower,
    );
    if (exactFull) {
      resolved = { provider: exactFull.provider, id: exactFull.id };
    } else {
      // Exact model id match (unambiguous or prefer fallback provider).
      const exactId = availableModels.filter((m) => m.id.toLowerCase() === lower);
      if (exactId.length === 1) {
        resolved = { provider: exactId[0]!.provider, id: exactId[0]!.id };
      } else if (exactId.length > 1) {
        const preferred = fallbackModel
          ? exactId.find((m) => m.provider === fallbackModel.provider)
          : undefined;
        if (preferred) {
          resolved = { provider: preferred.provider, id: preferred.id };
        } else {
          throw new SpawnError(
            `Ambiguous model "${pattern}". Matches: ${exactId.map((m) => `${m.provider}/${m.id}`).join(", ")}. Specify provider/model.`,
          );
        }
      } else {
        // Substring match if unambiguous.
        const partial = availableModels.filter(
          (m) =>
            m.id.toLowerCase().includes(lower) ||
            `${m.provider}/${m.id}`.toLowerCase().includes(lower),
        );
        if (partial.length === 1) {
          resolved = { provider: partial[0]!.provider, id: partial[0]!.id };
        } else if (partial.length > 1) {
          throw new SpawnError(
            `Ambiguous model "${pattern}". Matches: ${partial.slice(0, 6).map((m) => `${m.provider}/${m.id}`).join(", ")}.`,
          );
        } else {
          throw new SpawnError(`Model "${pattern}" is not available.`);
        }
      }
    }
  }

  if (config.allowedModels && config.allowedModels.length > 0) {
    const allowed = config.allowedModels.some((rule) => modelMatchesPattern(resolved!, rule));
    if (!allowed) {
      throw new SpawnError(
        `Model "${resolved.provider}/${resolved.id}" is not permitted by piSpawn.allowedModels.`,
      );
    }
  }

  return resolved;
}

function resolveCanonicalPath(targetPath: string): string {
  const abs = resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch {
    // Walk up until an existing parent can be canonicalized.
    let current = abs;
    const missing: string[] = [];
    while (true) {
      const parent = dirname(current);
      if (parent === current) return abs;
      missing.unshift(relative(parent, current));
      current = parent;
      try {
        lstatSync(current);
        return resolve(realpathSync(current), ...missing);
      } catch {
        // Keep walking up.
      }
    }
  }
}

export function isPathInsideWorkspace(rawPath: string, workspaceCwd: string): boolean {
  const trimmed = rawPath.replace(/^@/, "").trim();
  if (!trimmed) return false;
  const candidate = isAbsolute(trimmed) ? trimmed : resolve(workspaceCwd, trimmed);
  const canonicalRoot = resolveCanonicalPath(workspaceCwd);
  const canonicalTarget = resolveCanonicalPath(candidate);
  const rel = relative(canonicalRoot, canonicalTarget);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function extractTargetPath(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const record = input as Record<string, unknown>;
  const path = record.path ?? record.file_path;
  return typeof path === "string" ? path : undefined;
}

export interface ChildToolPolicyOptions {
  childId: string;
  childName: string;
  cwd: string;
  allowedTools: readonly string[];
  allowPeerTools: boolean;
  runtimeMode: T3RuntimeMode | undefined;
  background: () => boolean;
  backgroundMutationsInRestrictedMode: boolean;
  defaultBashTimeoutSeconds?: number;
  requestApproval?: (req: ToolApprovalRequest) => Promise<boolean>;
}

/**
 * Runtime defense-in-depth `tool_call` extension factory attached to every child
 * session. Enforces:
 * 1. Exact effective tool allowlist (even if an extension tried to add a tool).
 * 2. T3 runtime-mode boundaries (`approval-required`, `auto-accept-edits`),
 *    closing the permission bypass present in subprocess and pi-durable children.
 */
export function createChildPolicyExtension(options: ChildToolPolicyOptions): ExtensionFactory {
  const allowed = new Set<string>(options.allowedTools);
  if (options.allowPeerTools) {
    for (const tool of CHILD_PEER_TOOLS) allowed.add(tool);
  }

  return (pi) => {
    pi.on("tool_call", async (event) => {
      const toolName = event.toolName;

      // 1. Hard capability allowlist check.
      if (!allowed.has(toolName)) {
        return {
          block: true,
          reason: `Tool "${toolName}" is not authorized for child "${options.childName}" (${options.childId}).`,
        };
      }

      // 1b. Inject default bash timeout when omitted so hung commands cannot leak slots.
      if (
        toolName === "bash" &&
        options.defaultBashTimeoutSeconds &&
        options.defaultBashTimeoutSeconds > 0 &&
        typeof event.input === "object" &&
        event.input !== null &&
        !Array.isArray(event.input)
      ) {
        const input = event.input as Record<string, unknown>;
        if (input.timeout === undefined) {
          input.timeout = options.defaultBashTimeoutSeconds;
        }
      }

      // 2. Peer tools & read-only built-in tools never need T3 approval.
      if (READ_ONLY_BUILTIN_TOOLS.has(toolName) || CHILD_PEER_TOOL_SET.has(toolName)) {
        return;
      }

      // 3. T3 runtime-mode enforcement.
      const mode = options.runtimeMode;
      if (!mode || mode === "full-access" || mode === "auto") {
        return;
      }

      if (mode === "auto-accept-edits" && FILE_EDIT_BUILTIN_TOOLS.has(toolName)) {
        const targetPath = extractTargetPath(event.input);
        if (targetPath && isPathInsideWorkspace(targetPath, options.cwd)) {
          return;
        }
      }

      const isBackground = options.background();
      if (isBackground && !options.backgroundMutationsInRestrictedMode) {
        return {
          block: true,
          reason:
            `Tool "${toolName}" is blocked for background child "${options.childName}" ` +
            `under T3 runtime mode "${mode}". Re-run with wait: true for interactive approval, ` +
            `switch T3 to full-access, or enable piSpawn.backgroundMutationsInRestrictedMode.`,
        };
      }

      if (options.requestApproval) {
        const approved = await options.requestApproval({
          childId: options.childId,
          childName: options.childName,
          toolName,
          input: event.input,
          background: isBackground,
        });
        if (!approved) {
          return {
            block: true,
            reason: `Tool "${toolName}" for child "${options.childName}" was declined.`,
          };
        }
        return;
      }

      return {
        block: true,
        reason: `Tool "${toolName}" requires operator approval under T3 runtime mode "${mode}", but no approval UI is available.`,
      };
    });
  };
}
