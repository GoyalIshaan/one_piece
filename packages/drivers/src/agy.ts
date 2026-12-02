import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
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
import { bindTurnCancellation, killProcessTreeNow } from "./supervisor.ts";

/**
 * Antigravity CLI (`agy`) native ACP JSON-RPC 2.0 driver.
 * Drives Gemini 4 Neon/Carbon/Argon/Hydrogen, Gemini 3.8 Flash, Claude 5.5, and GPT-OSS
 * over `agy acp --stdio` with zero workspace config files (MCP servers injected via `session/new`).
 */
export class AgyAcpDriver implements WorkerDriver {
	readonly id: string;
	readonly kind = "agy-acp" as const;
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
		const base = await probeCliBinary(this.id, this.kind, this.config.binary ?? "agy");
		if (!base.ok) return base;
		const agyDir = join(homedir(), ".gemini", "antigravity-cli");
		const hasState = existsSync(join(agyDir, "jetski_state.pbtxt")) || existsSync(join(homedir(), ".gemini", "antigravity"));
		if (!hasState) {
			return { ...base, ok: false, detail: "Not signed in — run 'agy acp --login' or 'agy'" };
		}
		return { ...base, detail: "auth: ~/.gemini/antigravity-cli" };
	}

	async spawn(spec: WorkerSpawnSpec): Promise<WorkerSession> {
		const binary = this.config.binary ?? "agy";
		const env = buildCliEnv([]);
		const args = [
			"acp",
			"--stdio",
			...(this.config.cleanWorkerEnv !== false ? ["--include-default-customizations=false", "--disable-telemetry"] : []),
			...(spec.readOnly ? [] : ["--dangerously-skip-permissions"]),
			...(this.config.extraArgs ?? []),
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
		let resolvedModel: string | undefined = spec.model ?? this.config.model;
		type AgySessionState =
			| { readonly kind: "idle" }
			| { readonly kind: "running"; readonly chunks: string[]; streamedTotalTokens: number }
			| { readonly kind: "closed" };
		let sessionState: AgySessionState = { kind: "idle" };
		const resetToIdle = (): void => {
			if (sessionState.kind !== "closed") sessionState = { kind: "idle" };
		};
		const mcpServer = (spec.mcp?.serverName ?? "swarm").toLowerCase();
		const mcpPrefix = `${mcpServer}__`;
		const isMcpToolName = (name: string) => {
			const lower = name.toLowerCase();
			if (lower.includes(`mcp_${mcpServer}_`) || lower.includes(mcpPrefix)) return true;
			if (spec.mcp?.toolNames?.some((t) => name === t || name.endsWith(`_${t}`) || name.endsWith(`__${t}`))) return true;
			return false;
		};

		const writeMessage = (message: object): void => {
			if (transportError) return;
			if (!child.stdin?.writable || child.killed) {
				failTransport(new Error("agy acp stdin closed"));
				return;
			}
			child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
				if (error) failTransport(error);
			});
		};

		const sendRpc = (method: string, params: Record<string, unknown>): Promise<any> =>
			new Promise((resolve, reject) => {
				if (transportError) return reject(transportError);
				const id = nextId++;
				pending.set(id, { resolve, reject });
				writeMessage({ jsonrpc: "2.0", id, method, params });
			});

		const normalizeTool = (update: any): { name: string; isMcp: boolean; fallbackArgs?: string } => {
			const rawTitle = String(update?.title ?? update?.toolCallId ?? "tool").trim();
			const isMcp = isMcpToolName(rawTitle);
			if (isMcp) return { name: rawTitle, isMcp: true };
			const kind = String(update?.kind ?? "").toLowerCase();
			if (
				kind === "execute" ||
				rawTitle.includes("\n") ||
				rawTitle.includes("&&") ||
				rawTitle.includes("|") ||
				/^(python3?|bash|sh|zsh|git|ls|find|mkdir|rm|cp|mv|cat|pwd|which|sysctl|clang\+\+|gcc|g\+\+|rustc|cargo|node|npm|npx|pytest|[A-Z_]+=)\b/.test(rawTitle)
			) {
				return { name: "bash", isMcp: false, fallbackArgs: rawTitle.slice(0, 240) };
			}
			if (rawTitle.startsWith("File ")) {
				return { name: kind === "edit" ? "edit_file" : "read_file", isMcp: false, fallbackArgs: rawTitle.slice(0, 240) };
			}
			return { name: rawTitle.slice(0, 64), isMcp: false };
		};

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
			if (msg.id !== undefined && msg.method === "session/request_permission") {
				const allowOpt = (msg.params?.options ?? []).find((o: any) => o.kind === "allow_once" || o.kind === "allow_always");
				const outcome = spec.readOnly ? { outcome: "cancelled" } : { outcome: "selected", optionId: allowOpt?.optionId ?? "allow" };
				writeMessage({ jsonrpc: "2.0", id: msg.id, result: { outcome } });
				return;
			}
			if (msg.method === "session/update") {
				const update = msg.params?.update ?? msg.params;
				if (update?.sessionUpdate === "usage_update") {
					const used = Number(update.used ?? 0) || 0;
					if (used > 0 && sessionState.kind === "running") {
						sessionState.streamedTotalTokens += used;
					}
					spec.onActivity?.({ type: "heartbeat", kind: "usage" });
				} else if (update?.sessionUpdate === "agent_thought_chunk") {
					spec.onActivity?.({ type: "heartbeat", kind: "thought" });
				} else if (update?.sessionUpdate === "agent_message_chunk" && typeof update.content?.text === "string") {
					if (sessionState.kind === "running") sessionState.chunks.push(update.content.text);
					spec.onActivity?.({ type: "text", delta: update.content.text });
				} else if (update?.sessionUpdate === "tool_call") {
					const norm = normalizeTool(update);
					const argsRaw = update.rawInput ?? update.arguments ?? update.input;
					const argsPreview = argsRaw !== undefined
						? (typeof argsRaw === "string" ? argsRaw : JSON.stringify(argsRaw)).slice(0, 240)
						: norm.fallbackArgs;
					spec.onActivity?.({ type: "tool_call", name: norm.name, argsPreview, isMcp: norm.isMcp });
				} else if (update?.sessionUpdate === "tool_call_update" && (update.status === "completed" || update.status === "failed")) {
					const norm = normalizeTool(update);
					const outRaw = update.rawOutput ?? update.content;
					const outputPreview = outRaw !== undefined
						? (typeof outRaw === "string" ? outRaw : JSON.stringify(outRaw)).slice(0, 500)
						: undefined;
					spec.onActivity?.({
						type: "tool_result",
						name: norm.name,
						isError: update.status === "failed",
						outputPreview,
						isMcp: norm.isMcp,
					});
				}
			}
		});

		child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
			stderr += chunk;
		});

		child.on("close", (code) => {
			failTransport(new Error(stderr.trim() || `agy acp exited ${code ?? "null"}`));
		});

		try {
			await sendRpc("initialize", { protocolVersion: 1, clientCapabilities: {} });

			const mcpServers = spec.mcp
				? [{ name: spec.mcp.serverName, type: "http", url: spec.mcp.url, headers: [{ name: "Authorization", value: `Bearer ${spec.mcp.token}` }] }]
				: [];
			const sessionMeta = spec.systemPrompt ? { _meta: { antigravity: { systemPrompt: { append: spec.systemPrompt } } } } : {};
			let created: any;
			if (spec.resumeSessionId) {
				try {
					created = await sendRpc("session/load", { sessionId: spec.resumeSessionId, cwd: spec.workspace, mcpServers });
				} catch {
					created = await sendRpc("session/new", { cwd: spec.workspace, mcpServers, ...sessionMeta });
				}
			} else {
				created = await sendRpc("session/new", { cwd: spec.workspace, mcpServers, ...sessionMeta });
			}
			acpSessionId = String(created?.sessionId ?? acpSessionId ?? "");
			const defaultModel = created?.models?.currentModelId ?? created?.models?.availableModels?.[0]?.modelId;
			const requestedModel = spec.model ?? this.config.model;
			if (requestedModel && acpSessionId) {
				try {
					await sendRpc("session/set_model", { sessionId: acpSessionId, modelId: requestedModel });
					resolvedModel = requestedModel;
				} catch {
					if (typeof defaultModel === "string" && defaultModel) resolvedModel = defaultModel;
				}
			} else if (!resolvedModel && typeof defaultModel === "string" && defaultModel) {
				resolvedModel = defaultModel;
			}
			if (acpSessionId) spec.onActivity?.({ type: "session", sessionId: acpSessionId, model: resolvedModel });
		} catch (error) {
			rl.close();
			killProcessTreeNow(child);
			throw error;
		}

		const driverId = this.id;
		let sentSystemFallback = Boolean(spec.systemPrompt);
		return {
			driverId,
			get sessionId() {
				return acpSessionId;
			},
			async runTurn(prompt: string, opts = {}): Promise<WorkerTurnResult> {
				if (sessionState.kind === "closed") {
					throw new Error("AgyAcpDriver session is closed");
				}
				if (sessionState.kind === "running") {
					throw new Error("AgyAcpDriver session already has an active turn in flight");
				}
				const startedAt = Date.now();
				const turn: Extract<AgySessionState, { kind: "running" }> = { kind: "running", chunks: [], streamedTotalTokens: 0 };
				sessionState = turn;
				const text = spec.systemPrompt && !sentSystemFallback ? `${spec.systemPrompt}\n\n${prompt}` : prompt;
				sentSystemFallback = true;
				if (opts.signal?.aborted) {
					resetToIdle();
					return { status: "interrupted", finalText: "", sessionId: acpSessionId, model: resolvedModel, usage: { durationMs: 0 } };
				}
				const cancel = bindTurnCancellation(child, {
					signal: opts.signal,
					timeoutMs: opts.timeoutMs,
					graceMs: 3_000,
					onCancel: () => {
						if (acpSessionId) void sendRpc("session/cancel", { sessionId: acpSessionId }).catch(() => {});
					},
				});
				const fallbackUsage = (durationMs: number): WorkerTurnResult["usage"] =>
					turn.streamedTotalTokens > 0
						? { totalTokens: turn.streamedTotalTokens, durationMs }
						: { durationMs };
				try {
					const res = await sendRpc("session/prompt", { sessionId: acpSessionId, prompt: [{ type: "text", text }] });
					const rawUsage = res?.usage;
					const durationMs = Date.now() - startedAt;
					const usage: WorkerTurnResult["usage"] = rawUsage
						? {
							inputTokens: Number(rawUsage.inputTokens ?? rawUsage.input_tokens ?? 0) || undefined,
							cachedTokens: Number(rawUsage.cachedReadTokens ?? rawUsage.cache_read_input_tokens ?? 0) || undefined,
							cacheWriteTokens: Number(rawUsage.cachedWriteTokens ?? rawUsage.cache_creation_input_tokens ?? 0) || undefined,
							outputTokens: Number(rawUsage.outputTokens ?? rawUsage.output_tokens ?? 0) || undefined,
							reasoningTokens: Number(rawUsage.thoughtTokens ?? rawUsage.reasoningTokens ?? 0) || undefined,
							totalTokens: Number(rawUsage.totalTokens ?? rawUsage.total_tokens ?? 0) || (turn.streamedTotalTokens || undefined),
							cacheReadReported: rawUsage.cachedReadTokens !== undefined || rawUsage.cache_read_input_tokens !== undefined,
							cacheWriteReported: rawUsage.cachedWriteTokens !== undefined || rawUsage.cache_creation_input_tokens !== undefined,
							reasoningReported: rawUsage.thoughtTokens !== undefined || rawUsage.reasoningTokens !== undefined,
							durationMs,
						}
						: fallbackUsage(durationMs);
					const finalText = turn.chunks.join("").trim();
					const wasCancelled = Boolean(opts.signal?.aborted || cancel.wasCancelled());
					// Detect soft-text quota banners emitted by agy-acp as normal assistant replies with 0 tokens
					// (e.g. "⚠ Third-party quota reached. Please switch to Gemini models... Resets in 3h24m9s.").
					if (!wasCancelled && !usage?.totalTokens && finalText.length > 0 && finalText.length <= 500) {
						const softQuota = classifyQuotaError(finalText);
						if (softQuota) {
							return {
								status: "rate_limited",
								finalText,
								sessionId: acpSessionId,
								model: resolvedModel,
								usage,
								quotaError: softQuota,
								error: finalText,
							};
						}
					}
					return {
						status: wasCancelled ? "interrupted" : "completed",
						finalText,
						sessionId: acpSessionId,
						model: resolvedModel,
						usage,
					};
				} catch (error) {
					const raw = `${error instanceof Error ? error.message : String(error)}\n${stderr}`.trim();
					const quota = classifyQuotaError(raw);
					const usage = fallbackUsage(Date.now() - startedAt);
					if (opts.signal?.aborted || cancel.wasCancelled()) {
						return { status: "interrupted", finalText: turn.chunks.join("").trim(), sessionId: acpSessionId, model: resolvedModel, usage };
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
					await sendRpc("session/cancel", { sessionId: acpSessionId }).catch(() => {});
				}
			},
			async close(): Promise<void> {
				sessionState = { kind: "closed" };
				failTransport(new Error("agy acp session closed"));
				rl.close();
				killProcessTreeNow(child);
			},
		};
	}
}
