import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  BUILTIN_TOOL_NAMES,
  isThinkingLevel,
  type SpawnConfig,
  type T3RuntimeMode,
} from "./types.ts";

export const SETTINGS_KEY = "piSpawn";

export const DEFAULT_CONFIG: SpawnConfig = {
  enabled: true,
  toolName: "subagent",
  controlToolName: "subagent_control",
  delegatedTools: [...BUILTIN_TOOL_NAMES],
  defaultTools: ["read", "grep", "find", "ls"],
  allowedModels: undefined,
  defaultModel: undefined,
  defaultThinking: undefined,
  maxConcurrent: 6,
  maxChildren: 64,
  childExtensions: [],
  allowPeerMessaging: true,
  backgroundMutationsInRestrictedMode: false,
  t3Compat: true,
  defaultWait: false,
  defaultProjectContext: true,
  defaultTimeoutSeconds: 900,
  defaultBashTimeoutSeconds: 300,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function expandHomePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function readJsonObject(filePath: string): Record<string, unknown> | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (!value.every((item) => typeof item === "string")) return undefined;
  return [...new Set(value.map((item) => item.trim()).filter(Boolean))];
}

function readPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1
    ? value
    : undefined;
}

function readNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : undefined;
}

function mergeSection(
  base: SpawnConfig,
  raw: Record<string, unknown> | undefined,
  allowPrivilegedOverrides: boolean,
): SpawnConfig {
  if (!raw) return base;
  const next: SpawnConfig = { ...base };

  if (typeof raw.enabled === "boolean") next.enabled = raw.enabled;
  if (typeof raw.toolName === "string" && raw.toolName.trim()) {
    next.toolName = raw.toolName.trim();
  }
  if (typeof raw.controlToolName === "string" && raw.controlToolName.trim()) {
    next.controlToolName = raw.controlToolName.trim();
  }

  // Only operator-level (global or explicitly trusted) config may widen ceilings or load extensions.
  if (allowPrivilegedOverrides) {
    const delegated = readStringArray(raw.delegatedTools);
    if (delegated !== undefined) next.delegatedTools = delegated;

    const allowedModels = readStringArray(raw.allowedModels);
    if (allowedModels !== undefined) next.allowedModels = allowedModels;

    const childExts = readStringArray(raw.childExtensions);
    if (childExts !== undefined) {
      next.childExtensions = childExts.map((p) => resolve(expandHomePath(p)));
    }

    if (typeof raw.allowPeerMessaging === "boolean") {
      next.allowPeerMessaging = raw.allowPeerMessaging;
    }
    if (typeof raw.backgroundMutationsInRestrictedMode === "boolean") {
      next.backgroundMutationsInRestrictedMode = raw.backgroundMutationsInRestrictedMode;
    }
  } else {
    // Untrusted project settings may only tighten ceilings, never widen them.
    const delegated = readStringArray(raw.delegatedTools);
    if (delegated !== undefined) {
      const allowed = new Set(base.delegatedTools);
      next.delegatedTools = delegated.filter((tool) => allowed.has(tool));
    }
  }

  const defaults = readStringArray(raw.defaultTools);
  if (defaults !== undefined) next.defaultTools = defaults;

  if (typeof raw.defaultModel === "string" && raw.defaultModel.trim()) {
    next.defaultModel = raw.defaultModel.trim();
  }
  if (isThinkingLevel(raw.defaultThinking)) {
    next.defaultThinking = raw.defaultThinking;
  }

  const maxConcurrent = readPositiveInt(raw.maxConcurrent);
  if (maxConcurrent !== undefined) {
    next.maxConcurrent = allowPrivilegedOverrides
      ? maxConcurrent
      : Math.min(base.maxConcurrent, maxConcurrent);
  }
  const maxChildren = readPositiveInt(raw.maxChildren);
  if (maxChildren !== undefined) {
    next.maxChildren = allowPrivilegedOverrides
      ? maxChildren
      : Math.min(base.maxChildren, maxChildren);
  }

  if (typeof raw.t3Compat === "boolean") next.t3Compat = raw.t3Compat;
  if (typeof raw.defaultWait === "boolean") next.defaultWait = raw.defaultWait;
  if (typeof raw.defaultProjectContext === "boolean") {
    next.defaultProjectContext = raw.defaultProjectContext;
  }

  const defaultTimeout = readNonNegativeInt(raw.defaultTimeoutSeconds);
  if (defaultTimeout !== undefined) {
    if (allowPrivilegedOverrides) {
      next.defaultTimeoutSeconds = defaultTimeout;
    } else if (defaultTimeout > 0) {
      next.defaultTimeoutSeconds =
        base.defaultTimeoutSeconds > 0
          ? Math.min(base.defaultTimeoutSeconds, defaultTimeout)
          : defaultTimeout;
    }
  }

  const defaultBashTimeout = readNonNegativeInt(raw.defaultBashTimeoutSeconds);
  if (defaultBashTimeout !== undefined) {
    if (allowPrivilegedOverrides) {
      next.defaultBashTimeoutSeconds = defaultBashTimeout;
    } else if (defaultBashTimeout > 0) {
      next.defaultBashTimeoutSeconds =
        base.defaultBashTimeoutSeconds > 0
          ? Math.min(base.defaultBashTimeoutSeconds, defaultBashTimeout)
          : defaultBashTimeout;
    }
  }

  return next;
}

export interface LoadConfigOptions {
  agentDir?: string;
  cwd?: string;
  projectTrusted?: boolean;
  overrides?: Partial<SpawnConfig>;
}

export function loadSpawnConfig(options: LoadConfigOptions = {}): SpawnConfig {
  const agentDir = options.agentDir ?? getAgentDir();
  const globalSettings = readJsonObject(join(agentDir, "settings.json"));
  const globalSection = isRecord(globalSettings?.[SETTINGS_KEY])
    ? (globalSettings[SETTINGS_KEY] as Record<string, unknown>)
    : undefined;

  let config = mergeSection(DEFAULT_CONFIG, globalSection, true);

  if (options.cwd) {
    const projectSettings = readJsonObject(join(options.cwd, ".pi", "settings.json"));
    const projectSection = isRecord(projectSettings?.[SETTINGS_KEY])
      ? (projectSettings[SETTINGS_KEY] as Record<string, unknown>)
      : undefined;
    if (projectSection) {
      config = mergeSection(config, projectSection, options.projectTrusted === true);
    }
  }

  if (options.overrides) {
    config = { ...config, ...options.overrides };
  }

  return config;
}

export function readT3RuntimeMode(
  env: Record<string, string | undefined> = process.env,
): T3RuntimeMode | undefined {
  const raw = env.T3_PI_RUNTIME_MODE?.trim();
  if (
    raw === "approval-required" ||
    raw === "auto-accept-edits" ||
    raw === "auto" ||
    raw === "full-access"
  ) {
    return raw;
  }
  return undefined;
}
