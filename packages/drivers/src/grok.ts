import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
	clampReasoningEffort,
	type DriverCapabilities,
	type DriverConfig,
	type DriverHealth,
	seatbeltReadDenyCommand,
	type WorkerDriver,
	type WorkerSession,
	type WorkerSpawnSpec,
	type WorkerTurnResult,
} from "@one-piece/core";
import { buildCliEnv, classifyQuotaError, probeCliBinary } from "./classify.ts";
import { prepareCleanGrokHome } from "./cli-home.ts";
import { normalizeStrictJsonSchema } from "./schema.ts";
import { bindTurnCancellation, killProcessTreeNow } from "./supervisor.ts";

function resolveWorkerGrokHome(
	cleanWorkerEnv: boolean | undefined,
	resumeSessionId: string | undefined,
	networkOff: boolean | undefined,
): {
	grokHome?: string;
	cleanup: () => void;
} {
	if (!networkOff && (cleanWorkerEnv === false || process.env.GROK_HOME)) {
		return { cleanup: () => {} };
	}
	if (resumeSessionId) {
		return { grokHome: prepareCleanGrokHome({ networkOff }), cleanup: () => {} };
	}
	let tempDir: string | undefined = mkdtempSync(join(tmpdir(), "onepiece-grok-home-"));
	return {
		grokHome: prepareCleanGrokHome({ baseDir: tempDir, networkOff }),
		cleanup: () => {
			if (!tempDir) return;
			try {
				rmSync(tempDir, { recursive: true, force: true });
			} catch {
				// Best-effort temp GROK_HOME cleanup.
			}
			tempDir = undefined;
		},
	};
}

function writeGrokMcpConfig(spec: WorkerSpawnSpec): void {
	if (!spec.mcp) return;
	const dir = join(spec.workspace, ".grok");
	mkdirSync(dir, { recursive: true });
	const toml = [
		`[mcp_servers.${spec.mcp.serverName}]`,
		`url = ${JSON.stringify(spec.mcp.url)}`,
		`enabled = true`,
		``,
		`[mcp_servers.${spec.mcp.serverName}.headers]`,
		`Authorization = ${JSON.stringify(`Bearer ${spec.mcp.token}`)}`,
		``,
	].join("\n");
	writeFileSync(join(dir, "config.toml"), toml, "utf8");
}

/**
 * Official xAI Grok Build CLI driver (`grok 0.2.87+`).
 * Disables competing built-in machinery (`--no-subagents --no-plan --no-memory`)
 * so Grok operates as a crisp, bounded leaf worker wired to one_piece's MCP bus.
 */
export class GrokCliDriver implements WorkerDriver {
	readonly id: string;
	readonly kind = "grok-cli" as const;
	readonly capabilities: DriverCapabilities = {
		supportsSteer: false,
		supportsResume: true,
		supportsOutputSchema: true,
		supportsMcpHttp: true,
	};
	private readonly config: DriverConfig;

	constructor(config: DriverConfig) {
		this.id = config.id;
		this.config = config;
	}

	async healthCheck(): Promise<DriverHealth> {
		const base = await probeCliBinary(this.id, this.kind, this.config.binary ?? "grok");
		if (!base.ok) return base;
		const hasAuth = existsSync(join(homedir(), ".grok", "auth.json")) ||
			(this.config.subscriptionMode === false && Boolean(process.env.XAI_API_KEY || process.env.GROK_CODE_XAI_API_KEY));
		if (!hasAuth) {
			return { ...base, ok: false, detail: "Not logged in — run 'grok login'" };
		}
		const verMatch = /(\d+)\.(\d+)\.(\d+)/.exec(base.version ?? "");
		if (verMatch && Number(verMatch[1]) === 0) {
			return { ...base, ok: false, detail: `Outdated Grok CLI (${verMatch[0]} < 1.0.13) — run 'grok update'` };
		}
		return { ...base, detail: "auth: ~/.grok/auth.json" };
	}

	async spawn(spec: WorkerSpawnSpec): Promise<WorkerSession> {
		writeGrokMcpConfig(spec);
		const binary = this.config.binary ?? "grok";
		const extraEnv: Record<string, string> = { ONE_PIECE_RUN_ID: spec.runId };
		const grokHome = resolveWorkerGrokHome(this.config.cleanWorkerEnv, spec.resumeSessionId, spec.networkOff);
		if (grokHome.grokHome) extraEnv.GROK_HOME = grokHome.grokHome;
		const env = this.config.subscriptionMode === false
			? buildCliEnv([], extraEnv)
			: buildCliEnv(["XAI_API_KEY", "GROK_CODE_XAI_API_KEY"], extraEnv);
		let currentSessionId = spec.resumeSessionId;
		type CliSessionState =
			| { readonly kind: "idle" }
			| { readonly kind: "running"; readonly child: ChildProcess }
			| { readonly kind: "closed" };
		let sessionState: CliSessionState = { kind: "idle" };
		const resetToIdle = (): void => {
			if (sessionState.kind !== "closed") sessionState = { kind: "idle" };
		};
		const driverId = this.id;
		const config = this.config;

		return {
			driverId,
			get sessionId() {
				return currentSessionId;
			},
			async runTurn(prompt: string, opts = {}): Promise<WorkerTurnResult> {
				if (sessionState.kind === "closed") {
					throw new Error("GrokCliDriver session is closed");
				}
				if (sessionState.kind === "running") {
					throw new Error("GrokCliDriver session already has an active turn in flight");
				}
				const startedAt = Date.now();
				const model = spec.model ?? config.model;
				const effort = clampReasoningEffort(spec.effort ?? config.effort, config.supportedEfforts);
				const args = [
					"-p", prompt,
					"--cwd", spec.workspace,
					"--no-subagents",
					"--no-memory",
					"--disable-web-search",
					...(spec.readOnly ? ["--permission-mode", "plan"] : ["--no-plan", "--always-approve"]),
					...(opts.outputSchema
						? ["--json-schema", JSON.stringify(normalizeStrictJsonSchema(opts.outputSchema))]
						: ["--output-format", "streaming-json"]),
					...(model ? ["-m", model] : []),
					...(effort ? ["--reasoning-effort", effort] : []),
					...(spec.maxTurns ? ["--max-turns", String(spec.maxTurns)] : []),
					...(spec.systemPrompt ? ["--rules", spec.systemPrompt] : []),
					...(currentSessionId ? ["-r", currentSessionId] : []),
					...(config.extraArgs ?? []),
				];

				return new Promise<WorkerTurnResult>((resolve) => {
					const [spawnBin, ...spawnArgs] = seatbeltReadDenyCommand([binary, ...args], spec.deniedReadPaths ?? []);
					const child = spawn(spawnBin!, spawnArgs, {
						cwd: spec.workspace,
						env,
						stdio: ["ignore", "pipe", "pipe"],
						detached: true,
					});
					sessionState = { kind: "running", child };

					const textChunks: string[] = [];
					let stderr = "";
					let rawNonJson = "";
					let streamError = "";
					let resolvedModel: string | undefined = model;
					let usage: WorkerTurnResult["usage"] = { durationMs: 0 };
					const cancel = bindTurnCancellation(child, { signal: opts.signal, timeoutMs: opts.timeoutMs });

					const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
					rl.on("line", (line) => {
						const trimmed = line.trim();
						if (!trimmed) return;
						let ev: any;
						try {
							ev = JSON.parse(trimmed);
						} catch {
							rawNonJson += `${trimmed}\n`;
							return;
						}
						if (typeof ev.model === "string" && ev.model) resolvedModel = ev.model;
						if (!resolvedModel && ev.modelUsage && typeof ev.modelUsage === "object") {
							const firstModel = Object.keys(ev.modelUsage as Record<string, unknown>)[0];
							if (firstModel) resolvedModel = firstModel;
						}
						const sid = typeof ev.sessionId === "string" ? ev.sessionId : typeof ev.session_id === "string" ? ev.session_id : undefined;
						if (sid) {
							currentSessionId = sid;
							spec.onActivity?.({ type: "session", sessionId: sid, model: resolvedModel });
						}
						if (ev.type === "assistant" || ev.type === "message" || ev.type === "text") {
							const text = extractText(ev);
							if (text) {
								textChunks.push(text);
								spec.onActivity?.({ type: "text", delta: text });
							}
						} else if (ev.type === "tool_use" || ev.type === "tool_call") {
							const toolName = String(ev.name ?? ev.tool ?? ev.toolName ?? "tool");
							const isMcp = Boolean(spec.mcp?.toolNames?.includes(toolName)) || toolName.startsWith(`${spec.mcp?.serverName ?? "swarm"}__`);
							const argsRaw = ev.input ?? ev.arguments ?? ev.args;
							const argsPreview = argsRaw !== undefined
								? (typeof argsRaw === "string" ? argsRaw : JSON.stringify(argsRaw)).slice(0, 240)
								: undefined;
							spec.onActivity?.({ type: "tool_call", name: toolName, argsPreview, isMcp });
						} else if (ev.type === "tool_result") {
							const toolName = String(ev.name ?? ev.tool ?? ev.toolName ?? "tool");
							const isMcp = Boolean(spec.mcp?.toolNames?.includes(toolName)) || toolName.startsWith(`${spec.mcp?.serverName ?? "swarm"}__`);
							const outRaw = ev.content ?? ev.output ?? ev.result ?? ev.error;
							const outputPreview = outRaw !== undefined
								? (typeof outRaw === "string" ? outRaw : JSON.stringify(outRaw)).slice(0, 500)
								: undefined;
							spec.onActivity?.({ type: "tool_result", name: toolName, isError: Boolean(ev.is_error ?? ev.isError), outputPreview, isMcp });
						} else if (ev.type === "result" || ev.type === "end" || ev.type === "usage") {
							const resText = extractText(ev);
							if (resText && !textChunks.length) textChunks.push(resText);
							if (ev.is_error || ev.error) streamError += `${String(ev.error ?? resText)}\n`;
							if (ev.usage) {
								usage = {
									inputTokens: Number(ev.usage.input_tokens ?? ev.usage.prompt_tokens ?? 0) || undefined,
									cachedTokens: Number(ev.usage.cached_tokens ?? ev.usage.cache_read_input_tokens ?? 0) || undefined,
									cacheWriteTokens: Number(ev.usage.cache_creation_input_tokens ?? 0) || undefined,
									outputTokens: Number(ev.usage.output_tokens ?? ev.usage.completion_tokens ?? 0) || undefined,
									reasoningTokens: Number(ev.usage.reasoning_tokens ?? 0) || undefined,
									totalTokens: Number(ev.usage.total_tokens ?? 0) || undefined,
									usd: typeof ev.total_cost_usd === "number" ? ev.total_cost_usd : undefined,
									durationMs: Date.now() - startedAt,
								};
							}
						} else if (ev.type === "error") {
							streamError += `${String(ev.error?.message ?? ev.message ?? ev.data ?? JSON.stringify(ev))}\n`;
						} else if (opts.outputSchema && ev && typeof ev === "object" && !ev.type) {
							// `--json-schema` emits raw JSON object in `--output-format json` mode.
							textChunks.push(trimmed);
						}
					});

					child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
						stderr += chunk;
					});

					child.on("close", (code) => {
						resetToIdle();
						rl.close();
						cancel.dispose();

						const durationMs = Date.now() - startedAt;
						usage = { ...usage, durationMs };
						const combinedErr = [streamError, stderr, rawNonJson].filter(Boolean).join("\n").trim();
						const finalText = textChunks.join("").trim() || (code === 0 ? rawNonJson.trim() : "");

						if (opts.signal?.aborted || cancel.wasCancelled()) {
							resolve({ status: "interrupted", finalText, sessionId: currentSessionId, model: resolvedModel, usage });
							return;
						}
						const quota = code !== 0 || streamError ? classifyQuotaError(combinedErr) : undefined;
						if (quota) {
							resolve({ status: "rate_limited", finalText, sessionId: currentSessionId, model: resolvedModel, usage, quotaError: quota, error: combinedErr });
							return;
						}
						if (code !== 0 || streamError) {
							resolve({ status: "failed", finalText, sessionId: currentSessionId, model: resolvedModel, usage, error: combinedErr || `grok exited ${code}` });
							return;
						}
						resolve({ status: "completed", finalText, sessionId: currentSessionId, model: resolvedModel, usage });
					});
				});
			},
			async interrupt(): Promise<void> {
				if (sessionState.kind === "running") killProcessTreeNow(sessionState.child);
			},
			async close(): Promise<void> {
				const prev = sessionState;
				sessionState = { kind: "closed" };
				if (prev.kind === "running") killProcessTreeNow(prev.child);
				grokHome.cleanup();
			},
		};
	}
}

function extractText(ev: any): string {
	if (typeof ev.data === "string") return ev.data;
	if (typeof ev.text === "string") return ev.text;
	if (typeof ev.content === "string") return ev.content;
	if (typeof ev.result === "string") return ev.result;
	if (typeof ev.delta === "string") return ev.delta;
	if (Array.isArray(ev.message?.content)) {
		return ev.message.content
			.filter((b: any) => b?.type === "text" && typeof b.text === "string")
			.map((b: any) => b.text)
			.join("");
	}
	return "";
}

/**
 * Official xAI Grok Build ACP JSON-RPC 2.0 driver (`grok agent stdio`, Grok 1.0+).
 * Injects one_piece's local HTTP MCP bus directly in `session/new` (avoiding folder-trust
 * blocks on fresh git worktrees) and disables competing subagent/memory machinery via
 * `GROK_SUBAGENTS=0` / `GROK_MEMORY=0`.
 */
export class GrokAcpDriver implements WorkerDriver {
	readonly id: string;
	readonly kind = "grok-acp" as const;
	readonly capabilities: DriverCapabilities = {
		supportsSteer: false,
		supportsResume: true,
		supportsOutputSchema: false,
		supportsMcpHttp: true,
	};
	private readonly config: DriverConfig;

	constructor(config: DriverConfig) {
		this.id = config.id;
		this.config = config;
	}

	async healthCheck(): Promise<DriverHealth> {
		const base = await probeCliBinary(this.id, this.kind, this.config.binary ?? "grok");
		if (!base.ok) return base;
		const hasAuth = existsSync(join(homedir(), ".grok", "auth.json")) ||
			(this.config.subscriptionMode === false && Boolean(process.env.XAI_API_KEY || process.env.GROK_CODE_XAI_API_KEY));
		if (!hasAuth) {
			return { ...base, ok: false, detail: "Not logged in — run 'grok login'" };
		}
		const verMatch = /(\d+)\.(\d+)\.(\d+)/.exec(base.version ?? "");
		if (verMatch && Number(verMatch[1]) === 0) {
			return { ...base, ok: false, detail: `Outdated Grok CLI (${verMatch[0]} < 1.0.13) — run 'grok update'` };
		}
		return { ...base, detail: "auth: ~/.grok/auth.json (ACP)" };
	}

	async spawn(spec: WorkerSpawnSpec): Promise<WorkerSession> {
		const binary = this.config.binary ?? "grok";
		const extraEnv: Record<string, string> = { GROK_SUBAGENTS: "0", GROK_MEMORY: "0", ONE_PIECE_RUN_ID: spec.runId };
		const grokHome = resolveWorkerGrokHome(this.config.cleanWorkerEnv, spec.resumeSessionId, spec.networkOff);
		if (grokHome.grokHome) extraEnv.GROK_HOME = grokHome.grokHome;
		const cleanupTempGrokHome = grokHome.cleanup;
		const env = this.config.subscriptionMode === false
			? buildCliEnv([], extraEnv)
			: buildCliEnv(["XAI_API_KEY", "GROK_CODE_XAI_API_KEY"], extraEnv);
		const model = spec.model ?? this.config.model;
		const effort = clampReasoningEffort(spec.effort ?? this.config.effort, this.config.supportedEfforts);
		const args = [
			"--disable-web-search",
			"agent",
			"--no-leader",
			...(spec.readOnly ? [] : ["--always-approve"]),
			...(model ? ["-m", model] : []),
			...(effort ? ["--reasoning-effort", effort] : []),
			...(this.config.extraArgs ?? []),
			"stdio",
		];

		const [spawnBin, ...spawnArgs] = seatbeltReadDenyCommand([binary, ...args], spec.deniedReadPaths ?? []);
		const child = spawn(spawnBin!, spawnArgs, {
			cwd: spec.workspace,
			env,
			stdio: ["pipe", "pipe", "pipe"],
			detached: true,
		});

		let nextId = 1;
		const pending = new Map<number, { resolve: (val: any) => void; reject: (err: Error) => void }>();
		let transportError: Error | undefined;
		const failTransport = (error: Error): void => {
			if (transportError) return;
			transportError = error;
			for (const waiter of pending.values()) waiter.reject(error);
			pending.clear();
		};
		child.stdin?.on("error", failTransport);
		child.once("error", failTransport);
		let stderr = "";
		let acpSessionId: string | undefined = spec.resumeSessionId;
		let resolvedModel: string | undefined = model;
		type GrokAcpSessionState =
			| { readonly kind: "idle" }
			| {
				readonly kind: "running";
				readonly chunks: string[];
				yieldRequested?: boolean;
				usage?: WorkerTurnResult["usage"];
				streamedUsage?: {
					inputTokens: number;
					cachedTokens: number;
					cacheWriteTokens: number;
					outputTokens: number;
					reasoningTokens: number;
					totalTokens: number;
					cacheReadReported: boolean;
					cacheWriteReported: boolean;
					reasoningReported: boolean;
				};
			}
			| { readonly kind: "closed" };
		let sessionState: GrokAcpSessionState = { kind: "idle" };
		const resetToIdle = (): void => {
			if (sessionState.kind !== "closed") sessionState = { kind: "idle" };
		};
		const mcpPrefix = `${spec.mcp?.serverName ?? "swarm"}__`;
		const isMcpToolName = (name: string) =>
			Boolean(spec.mcp?.toolNames?.includes(name)) ||
			name.startsWith(mcpPrefix) ||
			(name.includes("__") && Boolean(spec.mcp?.toolNames?.includes(name.slice(name.indexOf("__") + 2))));

		const writeMessage = (message: object): void => {
			if (transportError) return;
			if (!child.stdin?.writable || child.killed) {
				failTransport(new Error("grok agent stdio stdin closed"));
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

		const toolNameByCallId = new Map<string, string>();
		let mcpInitStarted = false;
		let mcpServerSettled = false;
		let mcpServerError: Error | undefined;
		let resolveMcpReady: (() => void) | undefined;
		let rejectMcpReady: ((err: Error) => void) | undefined;
		const mcpReadyPromise = new Promise<void>((resolve, reject) => {
			resolveMcpReady = resolve;
			rejectMcpReady = reject;
		});
		// Prevent unhandled rejection if MCP fails before spawn awaits it or after spawn completes.
		mcpReadyPromise.catch(() => {});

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
			if (msg.method === "_x.ai/mcp/init_progress" && spec.mcp) {
				mcpInitStarted = true;
				return;
			}
			if (msg.method === "_x.ai/mcp/server_status" && spec.mcp && msg.params?.name === spec.mcp.serverName) {
				const status = String(msg.params?.status ?? "");
				if (status === "ready" || status === "connected") {
					mcpServerSettled = true;
					resolveMcpReady?.();
				} else if (status === "unavailable" || status === "failed" || status === "error") {
					const detail = String(msg.params?.detail ?? msg.params?.reason ?? status);
					const err = new Error(`Grok ACP MCP server "${spec.mcp.serverName}" ${status}: ${detail}`);
					mcpServerSettled = true;
					mcpServerError = err;
					spec.onActivity?.({ type: "error", message: err.message });
					rejectMcpReady?.(err);
				}
				return;
			}
			if (msg.method === "_x.ai/mcp_initialized" && spec.mcp && !mcpServerSettled) {
				const count = Number(msg.params?.mcpToolCount ?? -1);
				if (count > 0) {
					mcpServerSettled = true;
					resolveMcpReady?.();
				}
				return;
			}
			if (msg.id !== undefined && msg.method === "session/request_permission") {
				const allowOpt = (msg.params?.options ?? []).find((o: any) => o.kind === "allow_once" || o.kind === "allow_always");
				const outcome = spec.readOnly ? { outcome: "cancelled" } : { outcome: "selected", optionId: allowOpt?.optionId ?? "allow" };
				writeMessage({ jsonrpc: "2.0", id: msg.id, result: { outcome } });
				return;
			}
			if (msg.method === "_x.ai/session_notification") {
				const u = msg.params?.update;
				if (u?.sessionUpdate === "model_changed" && typeof u.model_id === "string") {
					resolvedModel = u.model_id;
				} else if (u?.sessionUpdate === "response_completed" && u.usage && sessionState.kind === "running") {
					const raw = u.usage;
					const uncachedIn = Number(raw.input_tokens ?? raw.inputTokens ?? 0) || 0;
					const cachedRead = Number(raw.cache_read_input_tokens ?? raw.cachedReadTokens ?? 0) || 0;
					const cacheWrite = Number(raw.cache_creation_input_tokens ?? raw.cacheCreationTokens ?? 0) || 0;
					const outTok = Number(raw.output_tokens ?? raw.outputTokens ?? 0) || 0;
					const reasonTok = Number(raw.reasoning_tokens ?? raw.reasoningTokens ?? 0) || 0;
					// In Grok `response_completed`, `input_tokens` is uncached input; total input matches `turn_completed.inputTokens`.
					const stepInput = uncachedIn + cachedRead + cacheWrite;
					const stepTotal = Number(raw.total_tokens ?? raw.totalTokens ?? 0) || (stepInput + outTok);
					const prev = sessionState.streamedUsage ?? {
						inputTokens: 0,
						cachedTokens: 0,
						cacheWriteTokens: 0,
						outputTokens: 0,
						reasoningTokens: 0,
						totalTokens: 0,
						cacheReadReported: false,
						cacheWriteReported: false,
						reasoningReported: false,
					};
					sessionState.streamedUsage = {
						inputTokens: prev.inputTokens + stepInput,
						cachedTokens: prev.cachedTokens + cachedRead,
						cacheWriteTokens: prev.cacheWriteTokens + cacheWrite,
						outputTokens: prev.outputTokens + outTok,
						reasoningTokens: prev.reasoningTokens + reasonTok,
						totalTokens: prev.totalTokens + stepTotal,
						cacheReadReported: prev.cacheReadReported || raw.cache_read_input_tokens !== undefined || raw.cachedReadTokens !== undefined,
						cacheWriteReported: prev.cacheWriteReported || raw.cache_creation_input_tokens !== undefined || raw.cacheCreationTokens !== undefined,
						reasoningReported: prev.reasoningReported || raw.reasoning_tokens !== undefined || raw.reasoningTokens !== undefined,
					};
					spec.onActivity?.({ type: "heartbeat", kind: "usage" });
				} else if (u?.sessionUpdate === "turn_completed" && u.usage) {
					const raw = u.usage;
					if (sessionState.kind === "running") {
						const inTok = Number(raw.inputTokens ?? raw.input_tokens ?? 0) || undefined;
						const outTok = Number(raw.outputTokens ?? raw.output_tokens ?? 0) || undefined;
						sessionState.usage = {
							inputTokens: inTok,
							cachedTokens: Number(raw.cachedReadTokens ?? raw.cache_read_input_tokens ?? 0) || undefined,
							cacheWriteTokens: Number(raw.cacheCreationTokens ?? raw.cache_creation_input_tokens ?? 0) || undefined,
							outputTokens: outTok,
							reasoningTokens: Number(raw.reasoningTokens ?? raw.reasoning_tokens ?? 0) || undefined,
							totalTokens: Number(raw.totalTokens ?? raw.total_tokens ?? 0) || ((inTok ?? 0) + (outTok ?? 0) || undefined),
							cacheReadReported: raw.cachedReadTokens !== undefined || raw.cache_read_input_tokens !== undefined,
							cacheWriteReported: raw.cacheCreationTokens !== undefined || raw.cache_creation_input_tokens !== undefined,
							reasoningReported: raw.reasoningTokens !== undefined || raw.reasoning_tokens !== undefined,
							durationMs: 0,
						};
					}
				}
				return;
			}
			if (msg.method === "session/update") {
				const update = msg.params?.update ?? msg.params;
				if (update?.sessionUpdate === "agent_thought_chunk") {
					spec.onActivity?.({ type: "heartbeat", kind: "thought" });
				} else if (update?.sessionUpdate === "agent_message_chunk" && typeof update.content?.text === "string") {
					if (sessionState.kind === "running") sessionState.chunks.push(update.content.text);
					spec.onActivity?.({ type: "text", delta: update.content.text });
				} else if (update?.sessionUpdate === "tool_call") {
					const rawName = update.rawInput?.tool_name ?? update.title ?? update.toolCallId ?? "tool";
					const toolName = String(rawName);
					const callId = typeof update.toolCallId === "string" && update.toolCallId ? update.toolCallId : undefined;
					if (callId) {
						toolNameByCallId.set(callId, toolName);
					}
					const rawArgs = update.rawInput?.tool_input ?? update.rawInput;
					const argsPreview = rawArgs !== undefined
						? (typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs)).slice(0, 1024)
						: undefined;
					spec.onActivity?.({ type: "tool_call", name: toolName, callId, argsPreview, isMcp: isMcpToolName(toolName) });
				} else if (
					update?.sessionUpdate === "tool_call_update" &&
					(update.status === "completed" || update.status === "failed" || update.status === "cancelled")
				) {
					const callId = typeof update.toolCallId === "string" && update.toolCallId ? update.toolCallId : undefined;
					const mappedName = callId ? toolNameByCallId.get(callId) : undefined;
					const toolName = String(update.rawOutput?.tool_name ?? mappedName ?? update.title ?? callId ?? "tool");
					if (callId) toolNameByCallId.delete(callId);
					const outRaw = update.rawOutput?.output?.OkayOutput ?? update.rawOutput ?? update.content;
					const outputPreview = outRaw !== undefined
						? (typeof outRaw === "string" ? outRaw : JSON.stringify(outRaw)).slice(0, 500)
						: undefined;
					spec.onActivity?.({
						type: "tool_result",
						name: toolName,
						callId,
						isError: update.status === "failed" || update.status === "cancelled",
						outputPreview,
						isMcp: update.rawOutput?.type === "MCP" || isMcpToolName(toolName),
					});
				}
			}
		});

		child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
			stderr += chunk;
		});

		child.on("close", (code) => {
			failTransport(new Error(stderr.trim() || `grok agent stdio exited ${code ?? "null"}`));
		});

		try {
			await sendRpc("initialize", { protocolVersion: 1, clientCapabilities: {} });
			const mcpServers = spec.mcp
				? [{ name: spec.mcp.serverName, type: "http", url: spec.mcp.url, headers: [{ name: "Authorization", value: `Bearer ${spec.mcp.token}` }] }]
				: [];

			let created: any;
			if (spec.resumeSessionId) {
				try {
					created = await sendRpc("session/load", { sessionId: spec.resumeSessionId, cwd: spec.workspace, mcpServers });
				} catch {
					created = await sendRpc("session/new", { cwd: spec.workspace, mcpServers });
				}
			} else {
				created = await sendRpc("session/new", { cwd: spec.workspace, mcpServers });
			}
			acpSessionId = String(created?.sessionId ?? acpSessionId ?? "");
			if (typeof created?.models?.currentModelId === "string" && created.models.currentModelId) {
				resolvedModel = created.models.currentModelId;
			}
			if (acpSessionId) spec.onActivity?.({ type: "session", sessionId: acpSessionId, model: resolvedModel });
			if (model && acpSessionId && model !== resolvedModel) {
				await sendRpc("session/set_model", { sessionId: acpSessionId, modelId: model }).catch(() => {});
			}
			// If Grok signaled MCP initialization for our swarm server, wait briefly for handshake completion so
			// a broken MCP connection fails fast at spawn instead of running a blind worker with 0 swarm tools.
			if (spec.mcp && (mcpInitStarted || mcpServerError)) {
				if (mcpServerError) throw mcpServerError;
				if (!mcpServerSettled) {
					let timer: ReturnType<typeof setTimeout> | undefined;
					await Promise.race([
						mcpReadyPromise,
						new Promise<void>((resolve) => {
							timer = setTimeout(resolve, 5_000);
							timer.unref?.();
						}),
					]);
					if (timer) clearTimeout(timer);
					if (mcpServerError) throw mcpServerError;
				}
			}
		} catch (error) {
			rl.close();
			killProcessTreeNow(child);
			cleanupTempGrokHome();
			throw error;
		}

		const driverId = this.id;
		let sentSystemPrompt = false;
		return {
			driverId,
			get sessionId() {
				return acpSessionId;
			},
			async runTurn(prompt: string, opts = {}): Promise<WorkerTurnResult> {
				if (sessionState.kind === "closed") {
					throw new Error("GrokAcpDriver session is closed");
				}
				if (sessionState.kind === "running") {
					throw new Error("GrokAcpDriver session already has an active turn in flight");
				}
				const startedAt = Date.now();
				const turn: Extract<GrokAcpSessionState, { kind: "running" }> = { kind: "running", chunks: [] };
				sessionState = turn;
				const text = spec.systemPrompt && !sentSystemPrompt ? `${spec.systemPrompt}\n\n${prompt}` : prompt;
				sentSystemPrompt = true;
				if (opts.signal?.aborted) {
					resetToIdle();
					return { status: "interrupted", finalText: "", sessionId: acpSessionId, model: resolvedModel, usage: { durationMs: 0 } };
				}
				const cancel = bindTurnCancellation(child, {
					signal: opts.signal,
					timeoutMs: opts.timeoutMs,
					graceMs: 3_000,
					onCancel: () => {
						if (acpSessionId) sendNotification("session/cancel", { sessionId: acpSessionId });
					},
				});
				const formatStreamedUsage = (durationMs: number): WorkerTurnResult["usage"] | undefined => {
					const s = turn.streamedUsage;
					if (!s || s.totalTokens <= 0) return undefined;
					return {
						inputTokens: s.inputTokens || undefined,
						cachedTokens: s.cachedTokens || undefined,
						cacheWriteTokens: s.cacheWriteTokens || undefined,
						outputTokens: s.outputTokens || undefined,
						reasoningTokens: s.reasoningTokens || undefined,
						totalTokens: s.totalTokens || undefined,
						cacheReadReported: s.cacheReadReported,
						cacheWriteReported: s.cacheWriteReported,
						reasoningReported: s.reasoningReported,
						durationMs,
					};
				};
				try {
					const res = await sendRpc("session/prompt", { sessionId: acpSessionId, prompt: [{ type: "text", text }] });
					const meta = res?._meta;
					const metaTurnUsage = meta?.usage;
					if (typeof meta?.modelId === "string" && meta.modelId) resolvedModel = meta.modelId;
					const durationMs = Date.now() - startedAt;
					const usage: WorkerTurnResult["usage"] = turn.usage
						? { ...turn.usage, durationMs }
						: metaTurnUsage
							? {
								inputTokens: Number(metaTurnUsage.inputTokens ?? metaTurnUsage.input_tokens ?? 0) || undefined,
								cachedTokens: Number(metaTurnUsage.cachedReadTokens ?? metaTurnUsage.cache_read_input_tokens ?? 0) || undefined,
								cacheWriteTokens: Number(metaTurnUsage.cacheCreationTokens ?? metaTurnUsage.cache_creation_input_tokens ?? 0) || undefined,
								outputTokens: Number(metaTurnUsage.outputTokens ?? metaTurnUsage.output_tokens ?? 0) || undefined,
								reasoningTokens: Number(metaTurnUsage.reasoningTokens ?? metaTurnUsage.reasoning_tokens ?? 0) || undefined,
								totalTokens: Number(metaTurnUsage.totalTokens ?? metaTurnUsage.total_tokens ?? 0) || undefined,
								cacheReadReported: metaTurnUsage.cachedReadTokens !== undefined || metaTurnUsage.cache_read_input_tokens !== undefined,
								cacheWriteReported: metaTurnUsage.cacheCreationTokens !== undefined || metaTurnUsage.cache_creation_input_tokens !== undefined,
								reasoningReported: metaTurnUsage.reasoningTokens !== undefined || metaTurnUsage.reasoning_tokens !== undefined,
								durationMs,
							}
							: formatStreamedUsage(durationMs) ?? {
								inputTokens: Number(meta?.inputTokens ?? 0) || undefined,
								cachedTokens: Number(meta?.cachedReadTokens ?? 0) || undefined,
								outputTokens: Number(meta?.outputTokens ?? 0) || undefined,
								reasoningTokens: Number(meta?.reasoningTokens ?? 0) || undefined,
								totalTokens: Number(meta?.totalTokens ?? 0) || undefined,
								cacheReadReported: meta?.cachedReadTokens !== undefined,
								reasoningReported: meta?.reasoningTokens !== undefined,
								durationMs,
							};
					const wasCancelled = Boolean(opts.signal?.aborted || cancel.wasCancelled());
					const wasYielded = !wasCancelled && (res?.stopReason === "cancelled" || Boolean(turn.yieldRequested));
					return {
						status: wasCancelled ? "interrupted" : wasYielded ? "yielded" : "completed",
						finalText: turn.chunks.join("").trim(),
						sessionId: acpSessionId,
						model: resolvedModel,
						usage,
					};
				} catch (error) {
					const raw = `${error instanceof Error ? error.message : String(error)}\n${stderr}`.trim();
					const quota = classifyQuotaError(raw);
					const durationMs = Date.now() - startedAt;
					const usage = turn.usage
						? { ...turn.usage, durationMs }
						: formatStreamedUsage(durationMs) ?? { durationMs };
					if (opts.signal?.aborted || cancel.wasCancelled()) {
						return { status: "interrupted", finalText: turn.chunks.join("").trim(), sessionId: acpSessionId, model: resolvedModel, usage };
					}
					if (turn.yieldRequested && !transportError && !child.killed && child.exitCode === null) {
						return { status: "yielded", finalText: turn.chunks.join("").trim(), sessionId: acpSessionId, model: resolvedModel, usage };
					}
					if (quota) {
						return { status: "rate_limited", finalText: turn.chunks.join("").trim(), sessionId: acpSessionId, model: resolvedModel, usage, quotaError: quota, error: raw };
					}
					return { status: "failed", finalText: turn.chunks.join("").trim(), sessionId: acpSessionId, model: resolvedModel, usage, error: raw };
				} finally {
					cancel.dispose();
					resetToIdle();
				}
			},
			async interrupt(): Promise<void> {
				if (sessionState.kind === "running" && acpSessionId) {
					sessionState.yieldRequested = true;
					sendNotification("session/cancel", { sessionId: acpSessionId });
				}
			},
			async close(): Promise<void> {
				sessionState = { kind: "closed" };
				failTransport(new Error("grok agent stdio session closed"));
				rl.close();
				killProcessTreeNow(child);
				cleanupTempGrokHome();
			},
		};
	}
}
