import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { isThinkingLevel, type ProfileDefinition, SpawnError } from "./types.ts";

function parseStringList(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    return [...new Set(trimmed.split(",").map((s) => s.trim()).filter(Boolean))];
  }
  if (Array.isArray(raw) && raw.every((item) => typeof item === "string")) {
    return [...new Set(raw.map((s) => s.trim()).filter(Boolean))];
  }
  return undefined;
}

function loadProfilesFromDir(
  dir: string,
  source: "user" | "project",
  out: Map<string, ProfileDefinition>,
): void {
  if (!existsSync(dir)) return;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }

  for (const entry of entries.sort()) {
    if (extname(entry).toLowerCase() !== ".md") continue;
    const filePath = join(dir, entry);
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch {
      continue;
    }

    let frontmatter: Record<string, unknown> = {};
    let body = raw;
    try {
      const parsed = parseFrontmatter<Record<string, unknown>>(raw);
      frontmatter = parsed.frontmatter ?? {};
      body = parsed.body ?? "";
    } catch {
      continue;
    }

    const name =
      typeof frontmatter.name === "string" && frontmatter.name.trim()
        ? frontmatter.name.trim()
        : basename(entry, extname(entry));
    const description =
      typeof frontmatter.description === "string" && frontmatter.description.trim()
        ? frontmatter.description.trim()
        : `Specialist profile "${name}"`;

    const profile: ProfileDefinition = {
      name,
      description,
      role: body.trim(),
      source,
      filePath,
      ...(typeof frontmatter.model === "string" && frontmatter.model.trim()
        ? { model: frontmatter.model.trim() }
        : {}),
      ...(isThinkingLevel(frontmatter.thinking) ? { thinking: frontmatter.thinking } : {}),
      ...(frontmatter.tools !== undefined ? { tools: parseStringList(frontmatter.tools) } : {}),
      ...(frontmatter.skills !== undefined ? { skills: parseStringList(frontmatter.skills) } : {}),
      ...(typeof frontmatter.projectContext === "boolean"
        ? { projectContext: frontmatter.projectContext }
        : {}),
    };

    out.set(name.toLowerCase(), profile);
  }
}

export interface DiscoverProfilesOptions {
  agentDir?: string;
  cwd?: string;
  projectTrusted?: boolean;
}

export function discoverProfiles(options: DiscoverProfilesOptions = {}): ProfileDefinition[] {
  const agentDir = options.agentDir ?? getAgentDir();
  const byName = new Map<string, ProfileDefinition>();

  loadProfilesFromDir(join(agentDir, "agents"), "user", byName);
  if (options.cwd && options.projectTrusted) {
    loadProfilesFromDir(join(options.cwd, ".pi", "agents"), "project", byName);
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function resolveProfile(
  name: string | undefined,
  options: DiscoverProfilesOptions = {},
): ProfileDefinition | undefined {
  const trimmed = name?.trim();
  if (!trimmed) return undefined;
  const profiles = discoverProfiles(options);
  const found = profiles.find((p) => p.name.toLowerCase() === trimmed.toLowerCase());
  if (!found) {
    const names = profiles.map((p) => p.name);
    throw new SpawnError(
      `Unknown profile "${trimmed}". Available profiles: ${names.length > 0 ? names.join(", ") : "none"}. ` +
        `Note: profiles are optional—omit "profile" and pass inline "role" + "task" instead.`,
    );
  }
  return found;
}
