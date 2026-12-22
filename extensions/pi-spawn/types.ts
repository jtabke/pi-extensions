export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const BUILTIN_TOOL_NAMES = [
  "read",
  "grep",
  "find",
  "ls",
  "edit",
  "write",
  "bash",
] as const;

export type BuiltinToolName = (typeof BUILTIN_TOOL_NAMES)[number];

export const READ_ONLY_BUILTIN_TOOLS = new Set<string>([
  "read",
  "grep",
  "find",
  "ls",
]);

export const FILE_EDIT_BUILTIN_TOOLS = new Set<string>(["edit", "write"]);

export const DELIVERY_MODES = ["steer", "followUp", "interrupt"] as const;
export type DeliveryMode = (typeof DELIVERY_MODES)[number];

export type AgentLifecycleState = "idle" | "running" | "interrupted" | "closed";

export type RunStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export type T3RuntimeMode =
  | "approval-required"
  | "auto-accept-edits"
  | "auto"
  | "full-access";

export interface ModelRef {
  provider: string;
  id: string;
}

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
}

export interface ProfileDefinition {
  name: string;
  description: string;
  model?: string;
  thinking?: ThinkingLevel;
  tools?: string[];
  skills?: string[];
  projectContext?: boolean;
  role: string;
  source: "user" | "project";
  filePath: string;
}

export interface SpawnConfig {
  enabled: boolean;
  toolName: string;
  controlToolName: string;
  /** Operator-authorized delegated tool ceiling. Independent of parent active tools. */
  delegatedTools: string[];
  /** Default child tools when neither launch nor profile specifies `tools`. */
  defaultTools: string[];
  /** Optional model allowlist (exact `provider/id`, `id`, or `provider/*`). */
  allowedModels?: string[];
  defaultModel?: string;
  defaultThinking?: ThinkingLevel;
  maxConcurrent: number;
  maxChildren: number;
  /** Approved Pi extension paths loaded into child sessions (e.g. fast/index.ts). */
  childExtensions: string[];
  /** Whether children may be granted peer/parent messaging tools when requested. */
  allowPeerMessaging: boolean;
  /** Whether background children are allowed to execute mutating tools when T3 is not in full-access. */
  backgroundMutationsInRestrictedMode: boolean;
  /** Emit T3-compatible foreground/background tool details and async widget snapshots. */
  t3Compat: boolean;
  /** Default wait behavior when `wait` is omitted on `subagent`. */
  defaultWait: boolean;
  /** Include project AGENTS.md/context files in children by default. */
  defaultProjectContext: boolean;
  /** Default per-run wall-clock timeout in seconds (0 disables). */
  defaultTimeoutSeconds: number;
  /** Default `bash` tool timeout in seconds for children when omitted (0 disables). */
  defaultBashTimeoutSeconds: number;
}

export interface ResolvedLaunchSpec {
  name: string;
  role?: string;
  profile?: string;
  model: ModelRef;
  thinking?: ThinkingLevel;
  /** Explicit effective built-in tool allowlist (`[]` means strictly zero tools). */
  tools: string[];
  /** Explicit skill names to load, `[]` for none, or `undefined` for none by default. */
  skills?: string[];
  cwd: string;
  projectContext: boolean;
  childExtensions: string[];
  /** True only when explicitly authorized and `tools.length > 0` or explicitly requested. */
  peerMessaging: boolean;
}

export interface RunRecord {
  id: string;
  childId: string;
  task: string;
  status: RunStatus;
  background: boolean;
  toolCallId?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  result?: string;
  error?: string;
  stopReason?: string;
  exitCode?: number;
  lastActivity?: string;
  usage: UsageTotals;
}

export interface ChildRecord {
  id: string;
  name: string;
  parentSessionId: string;
  spec: ResolvedLaunchSpec;
  sessionId?: string;
  sessionFile?: string;
  /** Live-updating readable Markdown transcript file for easy viewing in T3 / editors. */
  chatFile?: string;
  /** Isolated Git worktree path created by pi-spawn when launched with `worktree: true`. */
  worktreePath?: string;
  /** Source Git repo root owning `worktreePath` (for cleanup on close). */
  worktreeRepoRoot?: string;
  state: AgentLifecycleState;
  createdAt: number;
  updatedAt: number;
  latestRunId?: string;
  runs: RunRecord[];
  usage: UsageTotals;
}

export interface SupervisorStoreData {
  version: 1;
  parentSessionId: string;
  updatedAt: number;
  children: Record<string, ChildRecord>;
}

export interface SpawnRequest {
  id?: string;
  task: string;
  role?: string;
  profile?: string;
  name?: string;
  model?: string;
  thinking?: ThinkingLevel;
  tools?: string[];
  skills?: string[];
  context?: string;
  cwd?: string;
  projectContext?: boolean;
  peerMessaging?: boolean;
  wait?: boolean;
  /** Optional per-run wall-clock timeout in seconds (0 disables). */
  timeoutSeconds?: number;
  /** Launch child in a fresh detached Git worktree at HEAD (for concurrent writers). */
  worktree?: boolean;
}

export interface ProgressSnapshot {
  childId: string;
  runId: string;
  name: string;
  task: string;
  model: string;
  status: RunStatus;
  text: string;
  lastTool?: string;
  error?: string;
  stopReason?: string;
}

export interface ToolApprovalRequest {
  childId: string;
  childName: string;
  toolName: string;
  input: unknown;
  background: boolean;
}

export interface PeerMessageInput {
  fromChildId: string;
  fromName: string;
  toChildId: string;
  message: string;
  mode: DeliveryMode;
}

export interface PeerInfo {
  id: string;
  name: string;
  state: AgentLifecycleState;
  task?: string;
}

export interface RunnerCallbacks {
  onProgress?: (snapshot: ProgressSnapshot) => void;
  onToolEnd?: (event: {
    toolName: string;
    input: unknown;
    result: unknown;
    isError: boolean;
  }) => void;
  onAssistantMessage?: (event: { text: string; errorMessage?: string }) => void;
  onUsage?: (record: {
    provider: string;
    model: string;
    usage: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      totalTokens: number;
      cost: {
        input: number;
        output: number;
        cacheRead: number;
        cacheWrite: number;
        total: number;
      };
    };
  }) => void;
  requestApproval?: (req: ToolApprovalRequest) => Promise<boolean>;
  sendPeerMessage?: (input: PeerMessageInput) => Promise<string>;
  listPeers?: (selfChildId: string) => PeerInfo[];
  onMissingChildExtensions?: (missingPaths: string[]) => void;
}

export interface LiveChildHandle {
  readonly sessionId: string;
  readonly sessionFile: string | undefined;
  readonly activeTools: string[];
  readonly allTools: string[];
  isStreaming(): boolean;
  runPrompt(promptText: string): Promise<RunOutcome>;
  deliverMessage(text: string, mode: DeliveryMode): Promise<{ dropped: number }>;
  cancel(): Promise<void>;
  dispose(): void;
}

export interface RunOutcome {
  status: "completed" | "failed" | "cancelled";
  text: string;
  error?: string;
  stopReason?: string;
  exitCode: number;
  usage: UsageTotals;
}

export function emptyUsage(): UsageTotals {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: 0,
  };
}

export function addUsage(target: UsageTotals, delta: UsageTotals): UsageTotals {
  return {
    input: target.input + delta.input,
    output: target.output + delta.output,
    cacheRead: target.cacheRead + delta.cacheRead,
    cacheWrite: target.cacheWrite + delta.cacheWrite,
    totalTokens: target.totalTokens + delta.totalTokens,
    cost: target.cost + delta.cost,
  };
}

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

export class SpawnError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpawnError";
  }
}
