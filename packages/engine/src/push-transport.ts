import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type DriverKind,
	isPathBlocked,
	type ToolResult,
	type WorkerHandle,
} from "@one-piece/core";

/** Drivers that safely support post-tool_result checkpoint-resume via `interrupt()` + session resume. */
export const CHECKPOINT_RESUME_DRIVERS: ReadonlySet<DriverKind> = new Set<DriverKind>(["agy-acp", "grok-acp"]);

const BOARD_TOOL_NAMES = new Set([
	"board_post",
	"board_publish",
	"post_board",
	"board_edit",
	"board_react",
	"board_search",
	"read_board",
	"search_board",
	"board_visit",
	"read_board_post",
	"board_wait",
	"board_feed",
]);

const QUICK_EPHEMERAL_READ_TOOLS = new Set([
	"read_file",
	"read",
	"view_file",
	"view_file_outline",
	"view_code_item",
	"grep",
	"grep_search",
	"ripgrep",
	"rg",
	"glob",
	"find_by_name",
	"list_dir",
	"ls",
	"stat",
	"cat",
]);

/** Shared lifecycle contract implemented by both Arm B (`PushLedgerController`) and Arm C (`PushFeedController`). */
export interface BoardPushController {
	resolveClaudeHookFile(agentId: string, deniedReadPaths?: readonly string[]): string;
	registerAgent(params: {
		agentId: string;
		handle: WorkerHandle;
		driverKind: DriverKind;
		supportsSteer: boolean;
		supportsResume: boolean;
		hookFile?: string;
		role?: string;
		taskBrief?: string;
		ownedPaths?: readonly string[];
	}): void;
	updateAgentDriver(params: {
		agentId: string;
		driverKind: DriverKind;
		supportsSteer: boolean;
		supportsResume: boolean;
		hookFile?: string;
	}): void;
	onOuterTurnStart(agentId: string, opts?: { hasOutputSchema?: boolean; prompt?: string }): void;
	onOuterTurnEnd(agentId: string): void;
	unregisterAgent(agentId: string): void;
	markSeen(agentId: string, postIds: readonly string[]): void;
	appendMcpPiggyback(agentId: string, toolName: string, out: ToolResult): ToolResult;
	hasPendingCheckpoint(agentId: string): boolean;
	cancelPendingCheckpoint(agentId: string, opts?: { disableForAgent?: boolean }): void;
	commitCheckpointYield(agentId: string): { readonly text: string } | undefined;
	dispose(): void;
}

export function normalizeToolBaseName(raw: string): string {
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed) return "";
	const dunderIdx = trimmed.lastIndexOf("__");
	if (dunderIdx >= 0 && dunderIdx + 2 < trimmed.length) {
		return trimmed.slice(dunderIdx + 2);
	}
	return trimmed;
}

/**
 * Strict allowlist of fast local read-only tools safe to prune if their `tool_result` event
 * is dropped by an ACP driver and the model advances to a later tool wave.
 * Everything else (shell, subagents, web fetch, MCP tools, edits) is NEVER pruned early.
 */
export function isQuickEphemeralReadTool(raw: string): boolean {
	return QUICK_EPHEMERAL_READ_TOOLS.has(normalizeToolBaseName(raw));
}

export function isBoardToolName(raw: string): boolean {
	const base = normalizeToolBaseName(raw);
	if (BOARD_TOOL_NAMES.has(base)) return true;
	for (const name of BOARD_TOOL_NAMES) {
		if (base.endsWith(`_${name}`)) return true;
	}
	return false;
}

export function sanitizeFilename(raw: string): string {
	return raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96) || "agent";
}

export function safeUnlink(path: string): void {
	try {
		unlinkSync(path);
	} catch {
		// Ignore ENOENT / cleanup races.
	}
}

/**
 * Resolve a safe, sandbox-readable drop-file path for Claude `PostToolUse` hook delivery.
 * Falls back to `os.tmpdir()` if any deniedReadPath is an ancestor of `<runDir>/<subDir>`.
 */
export function resolveClaudeHookFilePath(
	runDir: string,
	runId: string,
	agentId: string,
	opts: { subDir: string; tmpPrefix: string; deniedReadPaths?: readonly string[] },
): string {
	let dir = join(runDir, opts.subDir);
	if (isPathBlocked(dir, opts.deniedReadPaths)) {
		dir = join(tmpdir(), opts.tmpPrefix, sanitizeFilename(runId));
	}
	mkdirSync(dir, { recursive: true });
	return join(dir, `${sanitizeFilename(agentId)}.json`);
}

export function writeClaudeHookDropFile(hookFile: string, deliveryId: string, text: string, now: number): boolean {
	try {
		const tmpPath = `${hookFile}.tmp.${process.pid}.${now}`;
		writeFileSync(tmpPath, JSON.stringify({ deliveryId, text }), "utf8");
		renameSync(tmpPath, hookFile);
		return true;
	} catch {
		// Best-effort atomic drop-file write; never disrupt worker execution.
		return false;
	}
}

export function consumeClaudeHookAck(hookFile: string, expectedDeliveryId: string): boolean {
	const ackPath = `${hookFile}.ack`;
	if (!existsSync(ackPath)) return false;
	try {
		const ackId = readFileSync(ackPath, "utf8").trim();
		if (ackId !== expectedDeliveryId) return false;
		safeUnlink(ackPath);
		return true;
	} catch {
		return false;
	}
}

export function cleanupClaudeHookFiles(hookFile: string | undefined): void {
	if (!hookFile) return;
	safeUnlink(hookFile);
	safeUnlink(`${hookFile}.ack`);
}

/** Shared per-agent tool-flight and wave state used for safe ACP checkpoint gating. */
export interface ToolFlightState {
	readonly inFlightTools: Map<string, { canPrune: boolean; wave: number }>;
	inFlightAnonymousCount: number;
	toolWave: number;
	sawResultInCurrentWave: boolean;
}

export function createToolFlightState(): ToolFlightState {
	return {
		inFlightTools: new Map<string, { canPrune: boolean; wave: number }>(),
		inFlightAnonymousCount: 0,
		toolWave: 0,
		sawResultInCurrentWave: false,
	};
}

export function resetToolFlightState(state: ToolFlightState): void {
	state.inFlightTools.clear();
	state.inFlightAnonymousCount = 0;
	state.toolWave = 0;
	state.sawResultInCurrentWave = false;
}

export function inFlightToolCount(state: ToolFlightState): number {
	return state.inFlightTools.size + state.inFlightAnonymousCount;
}

export function recordToolCallFlight(
	state: ToolFlightState,
	data: Record<string, unknown>,
): { tool: string; isMcp: boolean } {
	const tool = typeof data.tool === "string" ? data.tool : "";
	const callId = typeof data.callId === "string" && data.callId ? data.callId : undefined;
	const isMcp = data.isMcp === true;

	// Strict allowlist cleanup: once the model receives a tool_result and enters a new wave,
	// prune ONLY unmatched fast read-only local tools (read_file, grep, glob, ...) from earlier waves.
	if (state.sawResultInCurrentWave) {
		state.toolWave += 1;
		state.sawResultInCurrentWave = false;
		for (const [oldId, meta] of [...state.inFlightTools.entries()]) {
			if (meta.canPrune && meta.wave < state.toolWave) {
				state.inFlightTools.delete(oldId);
			}
		}
	}

	if (callId) {
		state.inFlightTools.set(callId, { canPrune: !isMcp && isQuickEphemeralReadTool(tool), wave: state.toolWave });
	} else {
		state.inFlightAnonymousCount += 1;
	}
	return { tool, isMcp };
}

export function recordToolResultFlight(state: ToolFlightState, data: Record<string, unknown>): void {
	const callId = typeof data.callId === "string" && data.callId ? data.callId : undefined;
	if (callId) {
		state.inFlightTools.delete(callId);
	} else if (state.inFlightAnonymousCount > 0) {
		state.inFlightAnonymousCount -= 1;
	}
	state.sawResultInCurrentWave = true;
}

export function canUseCheckpointResume(entry: {
	checkpointDisabled: boolean;
	driverKind: DriverKind;
	supportsResume: boolean;
	handle: WorkerHandle;
}, allowCheckpointResume: boolean): boolean {
	return Boolean(
		allowCheckpointResume &&
			!entry.checkpointDisabled &&
			CHECKPOINT_RESUME_DRIVERS.has(entry.driverKind) &&
			entry.supportsResume &&
			entry.handle.interrupt &&
			entry.handle.session.sessionId,
	);
}
