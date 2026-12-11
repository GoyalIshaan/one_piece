import type { DriverConfig, ReasoningEffort } from "@one-piece/core";
import { createDriver } from "./index.ts";
import { DriverQuotaRouter } from "./quota-router.ts";

/**
 * Single source of truth for CLI & eval-lab driver presets.
 */
export const DRIVER_PRESETS: Record<string, DriverConfig> = {
	codex: { id: "codex", kind: "codex-app-server", maxConcurrent: 2, subscriptionMode: true },
	"codex-exec": { id: "codex-exec", kind: "codex-exec", maxConcurrent: 2, subscriptionMode: true },
	"claude-cli": { id: "claude-cli", kind: "claude-cli", model: "sonnet", maxConcurrent: 2, subscriptionMode: true },
	claude: {
		id: "claude",
		kind: "agy-acp",
		model: "claude-sonnet-5-5-medium",
		modelPrefix: "claude-sonnet-5-5",
		orchestratorModel: "claude-sonnet-5-5-low",
		maxConcurrent: 2,
		subscriptionMode: true,
	},
	agy: {
		id: "agy",
		kind: "agy-acp",
		model: "gemini-4-neon-medium",
		modelPrefix: "gemini-4-neon",
		orchestratorModel: "gemini-4-neon-low",
		maxConcurrent: 2,
		subscriptionMode: true,
	},
	gemini: {
		id: "gemini",
		kind: "agy-acp",
		model: "gemini-4-neon-medium",
		modelPrefix: "gemini-4-neon",
		orchestratorModel: "gemini-4-neon-low",
		maxConcurrent: 2,
		subscriptionMode: true,
	},
	"gemini-acp": {
		id: "gemini-acp",
		kind: "gemini-acp",
		orchestratorModel: "gemini-3.5-flash",
		maxConcurrent: 2,
		subscriptionMode: true,
	},
	"gemini-cli": {
		id: "gemini-cli",
		kind: "gemini-cli",
		orchestratorModel: "gemini-3.5-flash",
		maxConcurrent: 2,
		subscriptionMode: true,
	},
	"gemini-legacy": {
		id: "gemini-cli",
		kind: "gemini-cli",
		orchestratorModel: "gemini-3.5-flash",
		maxConcurrent: 2,
		subscriptionMode: true,
	},
	grok: { id: "grok", kind: "grok-acp", maxConcurrent: 2, subscriptionMode: true },
	"grok-cli": { id: "grok-cli", kind: "grok-cli", maxConcurrent: 2, subscriptionMode: true },
	sim: { id: "sim", kind: "pi-in-process", provider: "sim", maxConcurrent: 8, subscriptionMode: false },
	openrouter: { id: "openrouter", kind: "pi-in-process", provider: "openrouter", maxConcurrent: 4, subscriptionMode: false },
	openai: { id: "openai", kind: "pi-in-process", provider: "openai", maxConcurrent: 4, subscriptionMode: false },
};

const DRIVER_ALIASES: Record<string, string> = {
	"codex-app-server": "codex",
	"agy-acp": "agy",
	"grok-acp": "grok",
};

/**
 * Parse a driver spec string like `codex`, `claude-cli`, `codex:gpt-6.2-astra@high`,
 * or `gemini@low` into a concrete `DriverConfig` from `DRIVER_PRESETS`.
 */
export function parseCliDriverSpec(raw: string): DriverConfig {
	const trimmed = raw.trim();
	const atIdx = trimmed.lastIndexOf("@");
	const withoutEffort = atIdx > 0 ? trimmed.slice(0, atIdx) : trimmed;
	const effortRaw = atIdx > 0 ? (trimmed.slice(atIdx + 1).trim().toLowerCase() as ReasoningEffort) : undefined;
	const colonIdx = withoutEffort.indexOf(":");
	const rawId = (colonIdx > 0 ? withoutEffort.slice(0, colonIdx) : withoutEffort).toLowerCase();
	const model = colonIdx > 0 ? withoutEffort.slice(colonIdx + 1).trim() || undefined : undefined;

	const canonicalKey = DRIVER_ALIASES[rawId] ?? rawId;
	const preset = DRIVER_PRESETS[canonicalKey];
	if (!preset) {
		throw new Error(`Unknown driver "${raw}". Known presets: ${Object.keys(DRIVER_PRESETS).join(", ")}`);
	}
	const cfg: DriverConfig = structuredClone(preset);
	if (model) {
		cfg.model = model;
		delete cfg.modelPrefix;
	}
	if (effortRaw) {
		cfg.effort = effortRaw;
	}
	return cfg;
}

/**
 * Construct a `DriverQuotaRouter` from CLI driver spec strings (`codex`, `claude-cli`,
 * `gemini:gemini-4-neon-high`, `codex:gpt-6.2-astra@high`, etc.).
 */
export function createCliDriverRouter(
	driverSpecs: readonly string[],
	opts: { concurrencyMode?: "physics" | "fixed" } = {},
): DriverQuotaRouter {
	const configs = driverSpecs.map(parseCliDriverSpec);
	const entries = configs.map((config) => ({ driver: createDriver(config), config }));
	const ids = configs.map((c) => c.id);
	return new DriverQuotaRouter({
		drivers: entries,
		roles: { default: ids, worker: ids, planner: ids, reviewer: ids, refinery: ids },
		concurrencyMode: opts.concurrencyMode ?? "fixed",
	});
}
