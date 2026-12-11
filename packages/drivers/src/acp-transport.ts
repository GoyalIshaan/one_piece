import type { ChildProcess } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import type { WorkerSpawnSpec, WorkerTurnResult } from "@one-piece/core";
import { killProcessTreeNow } from "./supervisor.ts";

export interface AcpJsonRpcTransport {
	readonly rl: Interface;
	readonly sendRpc: (method: string, params: Record<string, unknown>) => Promise<any>;
	readonly sendNotification: (method: string, params: Record<string, unknown>) => void;
	readonly writeMessage: (message: object) => void;
	readonly failTransport: (error: Error) => void;
	readonly hasTransportError: () => boolean;
	readonly getStderr: () => string;
	readonly close: (reason: string) => void;
}

/**
 * Shared NDJSON JSON-RPC 2.0 transport over stdio for ACP drivers (`agy-acp`, `grok-acp`, `gemini-acp`).
 * Owns request/response correlation, stdin/process error teardown, stderr buffering, and clean shutdown.
 */
export function createAcpJsonRpcTransport(
	child: ChildProcess,
	label: string,
	onMessage: (msg: any, transport: { writeMessage: (m: object) => void }) => void,
): AcpJsonRpcTransport {
	let nextId = 1;
	const pending = new Map<number, { resolve: (val: any) => void; reject: (err: Error) => void }>();
	let transportError: Error | undefined;
	let stderr = "";

	const failTransport = (error: Error): void => {
		if (transportError) return;
		transportError = error;
		for (const waiter of pending.values()) waiter.reject(error);
		pending.clear();
	};

	child.stdin?.on("error", failTransport);
	child.once("error", failTransport);

	const writeMessage = (message: object): void => {
		if (transportError) return;
		if (!child.stdin?.writable || child.killed) {
			failTransport(new Error(`${label} stdin closed`));
			return;
		}
		child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
			if (error) failTransport(error);
		});
	};

	const sendNotification = (method: string, params: Record<string, unknown>): void => {
		writeMessage({ jsonrpc: "2.0", method, params });
	};

	const sendRpc = (method: string, params: Record<string, unknown>): Promise<any> =>
		new Promise((resolve, reject) => {
			if (transportError) return reject(transportError);
			const id = nextId++;
			pending.set(id, { resolve, reject });
			writeMessage({ jsonrpc: "2.0", id, method, params });
		});

	const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
	rl.on("line", (line) => {
		const trimmed = line.trim();
		if (!trimmed) return;
		let msg: any;
		try {
			msg = JSON.parse(trimmed);
		} catch {
			stderr += `${trimmed}\n`;
			return;
		}
		if (msg.id !== undefined && msg.method === undefined) {
			const waiter = pending.get(Number(msg.id));
			if (waiter) {
				pending.delete(Number(msg.id));
				if (msg.error) waiter.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
				else waiter.resolve(msg.result);
			}
			return;
		}
		onMessage(msg, { writeMessage });
	});

	child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
	});

	child.on("close", (code) => {
		failTransport(new Error(stderr.trim() || `${label} exited ${code ?? "null"}`));
	});

	return {
		rl,
		sendRpc,
		sendNotification,
		writeMessage,
		failTransport,
		hasTransportError: () => Boolean(transportError),
		getStderr: () => stderr,
		close(reason: string): void {
			failTransport(new Error(reason));
			rl.close();
			killProcessTreeNow(child);
		},
	};
}

/** Build the standard ACP `mcpServers` payload from `WorkerSpawnSpec.mcp`. */
export function buildAcpMcpServers(mcp: WorkerSpawnSpec["mcp"]): Array<Record<string, unknown>> {
	if (!mcp) return [];
	return [
		{
			name: mcp.serverName,
			type: "http",
			url: mcp.url,
			headers: [{ name: "Authorization", value: `Bearer ${mcp.token}` }],
		},
	];
}

/** Check whether a reported tool name belongs to the configured swarm MCP server. */
export function isSwarmMcpToolName(name: string, mcp: WorkerSpawnSpec["mcp"]): boolean {
	const mcpServer = (mcp?.serverName ?? "swarm").toLowerCase();
	const lower = name.toLowerCase();
	if (lower.includes(`mcp_${mcpServer}_`) || lower.includes(`${mcpServer}__`)) return true;
	if (mcp?.toolNames?.some((t) => name === t || name.endsWith(`_${t}`) || name.endsWith(`__${t}`))) return true;
	return false;
}

/** Normalize snake_case / camelCase ACP usage payloads into `WorkerTurnResult["usage"]`. */
export function normalizeAcpUsage(
	raw: any,
	durationMs: number,
	fallbackTotalTokens?: number,
): WorkerTurnResult["usage"] {
	const inputTokens = Number(raw.inputTokens ?? raw.input_tokens ?? 0) || undefined;
	const cachedTokens = Number(raw.cachedReadTokens ?? raw.cache_read_input_tokens ?? 0) || undefined;
	const cacheWriteTokens =
		Number(raw.cachedWriteTokens ?? raw.cacheCreationTokens ?? raw.cache_creation_input_tokens ?? 0) || undefined;
	const outputTokens = Number(raw.outputTokens ?? raw.output_tokens ?? 0) || undefined;
	const reasoningTokens = Number(raw.thoughtTokens ?? raw.reasoningTokens ?? raw.reasoning_tokens ?? 0) || undefined;
	const totalTokens =
		Number(raw.totalTokens ?? raw.total_tokens ?? 0) ||
		(fallbackTotalTokens && fallbackTotalTokens > 0 ? fallbackTotalTokens : undefined);
	return {
		inputTokens,
		cachedTokens,
		cacheWriteTokens,
		outputTokens,
		reasoningTokens,
		totalTokens,
		cacheReadReported: raw.cachedReadTokens !== undefined || raw.cache_read_input_tokens !== undefined,
		cacheWriteReported:
			raw.cachedWriteTokens !== undefined ||
			raw.cacheCreationTokens !== undefined ||
			raw.cache_creation_input_tokens !== undefined,
		reasoningReported:
			raw.thoughtTokens !== undefined || raw.reasoningTokens !== undefined || raw.reasoning_tokens !== undefined,
		durationMs,
	};
}
