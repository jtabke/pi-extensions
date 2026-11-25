import {
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const LUNA_MODEL_ID = "gpt-6-luna";
// Only offer Ultrafast where advertised by the Codex subscription catalog.
const ULTRAFAST_MODEL_ID = "gpt-6.2-sol";
const CONFIG_PATH = join(getAgentDir(), "extensions", "fast.json");
const LEGACY_CONFIG_PATH = join(getAgentDir(), "extensions", "luna-fast.json");

type Payload = Record<string, unknown>;

type FastMode = "off" | "on" | "ultrafast";

type FastConfig = {
	enabledModels: Set<string>;
	ultrafast: boolean;
};

function getMode(config: FastConfig, modelId: string | undefined): FastMode {
	if (!modelId || !config.enabledModels.has(modelId)) return "off";
	return modelId === ULTRAFAST_MODEL_ID && config.ultrafast ? "ultrafast" : "on";
}

function isPayload(value: unknown): value is Payload {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEligible(ctx: ExtensionContext, model = ctx.model): boolean {
	return (
		model?.provider === "openai" &&
		model.api === "openai-responses" &&
		ctx.modelRegistry.isUsingOAuth(model)
	);
}

function migrateLegacyConfig(): void {
	if (existsSync(CONFIG_PATH) || !existsSync(LEGACY_CONFIG_PATH)) return;

	try {
		mkdirSync(dirname(CONFIG_PATH), { recursive: true });
		renameSync(LEGACY_CONFIG_PATH, CONFIG_PATH);
	} catch (error) {
		console.error(`Warning: Could not migrate ${LEGACY_CONFIG_PATH} to ${CONFIG_PATH}: ${error}`);
	}
}

function readConfig(): FastConfig {
	const fallback: FastConfig = {
		enabledModels: new Set([LUNA_MODEL_ID]),
		ultrafast: false,
	};
	const configPath = existsSync(CONFIG_PATH) ? CONFIG_PATH : LEGACY_CONFIG_PATH;
	if (!existsSync(configPath)) return fallback;

	try {
		const config = JSON.parse(readFileSync(configPath, "utf-8")) as unknown;
		if (typeof config === "object" && config !== null) {
			let enabledModels = fallback.enabledModels;
			if (
				"enabledModels" in config &&
				Array.isArray(config.enabledModels) &&
				config.enabledModels.every((model) => typeof model === "string")
			) {
				enabledModels = new Set(config.enabledModels);
			} else if ("enabled" in config && typeof config.enabled === "boolean") {
				// Preserve the original Luna-only configuration format.
				enabledModels = config.enabled ? new Set([LUNA_MODEL_ID]) : new Set();
			}

			return {
				enabledModels,
				ultrafast: "ultrafast" in config && config.ultrafast === true,
			};
		}
	} catch (error) {
		console.error(`Warning: Could not read ${configPath}: ${error}`);
	}

	return fallback;
}

function writeConfig(config: FastConfig): void {
	mkdirSync(dirname(CONFIG_PATH), { recursive: true });
	const temporaryPath = `${CONFIG_PATH}.${process.pid}.${Date.now()}.tmp`;
	const serialized = {
		enabledModels: [...config.enabledModels].sort(),
		...(getMode(config, ULTRAFAST_MODEL_ID) === "ultrafast" ? { ultrafast: true } : {}),
	};

	try {
		writeFileSync(temporaryPath, `${JSON.stringify(serialized, null, 2)}\n`, "utf-8");
		renameSync(temporaryPath, CONFIG_PATH);
	} finally {
		if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
	}
}

function setMode(modelId: string, mode: FastMode): void {
	const config = readConfig();
	if (mode === "off") config.enabledModels.delete(modelId);
	else config.enabledModels.add(modelId);
	if (modelId === ULTRAFAST_MODEL_ID) config.ultrafast = mode === "ultrafast";
	writeConfig(config);
}

function modeLabel(mode: FastMode): string {
	return mode === "on" ? "Fast" : mode === "ultrafast" ? "Ultrafast" : "Default";
}

function updateStatus(ctx: ExtensionContext, model = ctx.model): void {
	if (!ctx.hasUI) return;
	if (!isEligible(ctx, model)) {
		ctx.ui.setStatus("fast", undefined);
		return;
	}
	const mode = getMode(readConfig(), model?.id);
	if (ctx.mode !== "tui") {
		ctx.ui.setStatus("fast", mode === "off" ? undefined : modeLabel(mode));
		return;
	}
	const color = mode === "off" ? "dim" : mode === "on" ? "accent" : "warning";
	ctx.ui.setStatus("fast", ctx.ui.theme.fg(color, modeLabel(mode)));
}

async function pickSpeed(ctx: ExtensionContext, modelId: string, modelName: string, available: boolean): Promise<void> {
	const current = getMode(readConfig(), modelId);
	const modes: FastMode[] = ["off"];
	if (available) {
		modes.push("on");
		if (modelId === ULTRAFAST_MODEL_ID) modes.push("ultrafast");
	}
	// Focus the current speed so accepting the first option doesn't change it.
	const choices = modes.includes(current) ? [current, ...modes.filter((mode) => mode !== current)] : modes;
	const labels = choices.map((mode) => `${mode === current ? "✓ " : ""}${modeLabel(mode)}${mode === "ultrafast" ? " · higher usage" : ""}`);
	const choice = await ctx.ui.select(
		`Speed for ${modelName} · saved across sessions${available ? "" : " · unavailable (reset only)"}`,
		labels,
	);
	const mode = choice === undefined ? undefined : choices[labels.indexOf(choice)];
	if (mode === undefined || mode === current) return;
	setMode(modelId, mode);
	updateStatus(ctx);
	ctx.ui.notify(`${modelName} speed set to ${modeLabel(mode)}.`, "info");
}

async function pickModelSpeed(ctx: ExtensionContext, filter: string): Promise<void> {
	const search = filter || await ctx.ui.input("Find a model by name or ID (Enter for all)", "e.g. 6.2 sol");
	if (search === undefined) return;
	const config = readConfig();
	const available = new Map(ctx.modelRegistry.getAvailable()
		.filter((model) => isEligible(ctx, model)).map((model) => [model.id, model.name]));
	// Saved models remain resettable even if authentication or availability changes.
	const ids = [...new Set([...available.keys(), ...config.enabledModels])].sort().filter((id) => {
		const text = `${id} ${available.get(id) ?? ""}`.toLowerCase();
		return search.toLowerCase().trim().split(/\s+/).every((word) => text.includes(word));
	});
	if (ids.length === 0) {
		ctx.ui.notify("No matching Fast settings.", "info");
		return;
	}
	const labels = ids.map((id) => `${id} · ${modeLabel(getMode(config, id))}${available.has(id) ? "" : " (unavailable)"}`);
	const choice = ids.length === 1 ? labels[0] : await ctx.ui.select("Choose a model to edit", labels);
	const modelId = choice === undefined ? undefined : ids[labels.indexOf(choice)];
	if (modelId !== undefined) await pickSpeed(ctx, modelId, available.get(modelId) ?? modelId, available.has(modelId));
}

export default function fast(pi: ExtensionAPI): void {
	migrateLegacyConfig();

	pi.on("session_start", (_event, ctx) => updateStatus(ctx));
	pi.on("model_select", (event, ctx) => updateStatus(ctx, event.model));

	pi.on("before_provider_request", (event, ctx) => {
		const model = ctx.model;
		if (!model || !isEligible(ctx) || !isPayload(event.payload)) return;
		if (event.payload.model !== model.id || "service_tier" in event.payload) return;
		const mode = getMode(readConfig(), model.id);
		if (mode === "off") return;

		return {
			...event.payload,
			service_tier: mode === "ultrafast" ? "ultrafast" : "priority",
		};
	});

	pi.registerCommand("fast", {
		description: "Pick a speed, or use on, off, ultrafast, or status for the current model",
		getArgumentCompletions: (prefix) => {
			const matches = [
				{ value: "on", label: "on", description: "Select Fast for the current model" },
				{ value: "off", label: "off", description: "Reset the current model to Default" },
				{ value: "ultrafast", label: "ultrafast", description: "Select Ultrafast for GPT-6.2 Sol" },
				{ value: "status", label: "status", description: "Show the saved speed for the current model" },
				{ value: "models", label: "models", description: "Find and edit another model" },
			].filter(({ value }) => value.startsWith(prefix.trimStart().toLowerCase()));
			return matches.length ? matches : null;
		},
		handler: async (args, ctx) => {
			const input = args.trim();
			const parts = input.toLowerCase().split(/\s+/).filter(Boolean);
			if (parts[0] === "subagents" || parts[0] === "all") {
				ctx.ui.notify("Use /fast models to set a speed per model. Subagents that load this extension share those settings.", "warning");
				return;
			}
			if (!input || parts[0] === "models") {
				if (!ctx.hasUI) {
					ctx.ui.notify("Use /fast on|off|ultrafast|status without a UI.", "warning");
					return;
				}
				if (parts[0] === "models") {
					await pickModelSpeed(ctx, input.slice("models".length).trim());
				} else if (ctx.model && isEligible(ctx)) {
					await pickSpeed(ctx, ctx.model.id, ctx.model.name, true);
				} else {
					ctx.ui.notify("The current model or authentication does not support this Fast mode. Use /fast models to manage other models.", "warning");
				}
				return;
			}
			const luna = parts[0] === "luna";
			const action = luna ? parts[1] ?? "on" : parts[0];
			if (
				parts.length > (luna ? 2 : 1) ||
				(luna && action === "ultrafast") ||
				(action !== "on" && action !== "off" && action !== "status" && action !== "ultrafast")
			) {
				ctx.ui.notify("Usage: /fast [on | off | status | ultrafast] | /fast models [filter] | /fast luna [on | off | status]", "warning");
				return;
			}

			const modelId = luna ? LUNA_MODEL_ID : ctx.model?.id;
			const modelName = luna ? "Luna" : ctx.model?.name ?? "Current model";
			const eligible = modelId !== undefined && (luna || isEligible(ctx));

			if (action === "status") {
				const label = eligible ? modeLabel(getMode(readConfig(), modelId)) : "unsupported";
				ctx.ui.notify(`Saved speed for ${modelName}: ${label}.`, "info");
				return;
			}

			if (!eligible) {
				ctx.ui.notify("The current model or authentication does not support this Fast mode.", "warning");
				return;
			}
			if (action === "ultrafast" && modelId !== ULTRAFAST_MODEL_ID) {
				ctx.ui.notify("Ultrafast is only supported for GPT-6.2 Sol.", "warning");
				return;
			}
			setMode(modelId, action);
			updateStatus(ctx);
			ctx.ui.notify(`${modelName} speed set to ${modeLabel(action)}.`, "info");
		},
	});
}
