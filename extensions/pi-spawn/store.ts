import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ChildRecord, SupervisorStoreData } from "./types.ts";

function sanitizePathSegment(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
  return cleaned || "default";
}

export class SupervisorStore {
  readonly parentSessionId: string;
  readonly persistent: boolean;
  readonly storeFile: string | undefined;
  readonly transcriptDir: string | undefined;
  readonly chatsDir: string | undefined;

  private data: SupervisorStoreData;

  constructor(options: {
    parentSessionId: string;
    persistent: boolean;
    agentDir?: string;
  }) {
    this.parentSessionId = options.parentSessionId;
    this.persistent = options.persistent;
    const baseDir = join(options.agentDir ?? getAgentDir(), "pi-spawn");
    const key = sanitizePathSegment(options.parentSessionId);

    if (this.persistent) {
      this.storeFile = join(baseDir, "sessions", `${key}.json`);
      this.transcriptDir = join(baseDir, "transcripts", key);
      this.chatsDir = join(baseDir, "chats");
    }

    this.data = this.loadAndReconcile();
  }

  private loadAndReconcile(): SupervisorStoreData {
    const empty: SupervisorStoreData = {
      version: 1,
      parentSessionId: this.parentSessionId,
      updatedAt: Date.now(),
      children: {},
    };

    if (!this.storeFile || !existsSync(this.storeFile)) {
      return empty;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.storeFile, "utf8"));
    } catch {
      return empty;
    }

    if (
      typeof parsed !== "object" ||
      parsed === null ||
      (parsed as Partial<SupervisorStoreData>).version !== 1 ||
      typeof (parsed as Partial<SupervisorStoreData>).children !== "object" ||
      (parsed as Partial<SupervisorStoreData>).children === null
    ) {
      return empty;
    }

    const loaded = parsed as SupervisorStoreData;
    const now = Date.now();
    let changed = false;

    // Honest crash/restart reconciliation: any previously active run is now interrupted.
    for (const child of Object.values(loaded.children)) {
      if (child.state === "running") {
        child.state = "interrupted";
        child.updatedAt = now;
        changed = true;
      }
      for (const run of child.runs) {
        if (run.status === "running" || run.status === "queued") {
          run.status = "interrupted";
          run.finishedAt = now;
          run.error = run.error ?? "Parent session ended or restarted before run settled.";
          changed = true;
        }
      }
    }

    this.data = loaded;
    if (changed) {
      this.save();
    }
    return loaded;
  }

  ensureTranscriptDir(): string | undefined {
    if (!this.transcriptDir) return undefined;
    mkdirSync(this.transcriptDir, { recursive: true });
    return this.transcriptDir;
  }

  getChild(id: string): ChildRecord | undefined {
    return this.data.children[id];
  }

  listChildren(): ChildRecord[] {
    return Object.values(this.data.children).sort((a, b) => a.createdAt - b.createdAt);
  }

  putChild(child: ChildRecord): void {
    this.data.children[child.id] = child;
    this.data.updatedAt = Date.now();
    this.save();
  }

  save(): void {
    if (!this.storeFile) return;
    mkdirSync(dirname(this.storeFile), { recursive: true });
    const tmp = `${this.storeFile}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, "utf8");
      renameSync(tmp, this.storeFile);
    } finally {
      if (existsSync(tmp)) {
        try {
          unlinkSync(tmp);
        } catch {
          // Best-effort cleanup.
        }
      }
    }
  }
}
