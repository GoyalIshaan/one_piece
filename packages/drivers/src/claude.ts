import { type ChildProcess, execFile, spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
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
import { normalizeStrictJsonSchema } from "./schema.ts";
import { bindTurnCancellation, killProcessTreeNow } from "./supervisor.ts";

const execFileAsync = promisify(execFile);

const CLEAN_CLAUDE_SETTINGS = JSON.stringify({
	disableAllHooks: true,
	enabledPlugins: {},
});

const CLAUDE_LEDGER_HOOK_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "claude-ledger-hook.mjs");

function shellQuote(arg: string): string {
	return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function buildClaudeSettingsWithLedgerHook(cleanEnv = true): string {
	const command = `[ -f "$ONE_PIECE_LEDGER_HOOK_FILE" ] || exit 0; exec ${shellQuote(process.execPath)} ${shellQuote(CLAUDE_LEDGER_HOOK_SCRIPT)}`;
	return JSON.stringify({
		...(cleanEnv ? { disableAllHooks: false, enabledPlugins: {} } : {}),
		hooks: {
			PostToolUse: [
				{
					matcher: "*",
					hooks: [{ type: "command", command, timeout: 5 }],
				},
			],
		},
	});
}

const CLAUDE_SUPPORTED_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

/**
 * Native Anthropic Claude Code CLI driver (`claude -p --output-format stream-json --verbose`).
 * - Supports consumer Claude Pro/Max subscription auth (`claude auth status`) without touching `agy` quota.
 * - Supports explicit `--model <opus|sonnet|...>` + `--effort <low|medium|high|xhigh|max>`, session `--resume`,
 *   native HTTP MCP via `--strict-mcp-config --mcp-config`, structured `--json-schema`, and offline tool denial.
 */
export class ClaudeCliDriver implements WorkerDriver {
	readonly id: string;
	readonly kind = "claude-cli" as const;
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
		const binary = this.config.binary ?? "claude";
		const base = await probeCliBinary(this.id, this.kind, binary);
		if (!base.ok) return base;
		if (this.config.subscriptionMode === false && process.env.ANTHROPIC_API_KEY) {
			return { ...base, detail: "auth: ANTHROPIC_API_KEY" };
		}
		try {
			const { stdout, stderr } = await execFileAsync(binary, ["auth", "status"], { timeout: 5_000 });
			const raw = (stdout || stderr).trim();
			try {
				const parsed = JSON.parse(raw) as { loggedIn?: boolean; subscriptionType?: string; authMethod?: string };
				if (parsed.loggedIn) {
					return {
						...base,
						ok: true,
						detail: `auth: ${parsed.authMethod ?? "claude.ai"} (${parsed.subscriptionType ?? "subscription"})`,
					};
				}
				return { ...base, ok: false, detail: "Not logged in — run 'claude auth login'" };
			} catch {
				const loggedIn = /loggedIn["']?\s*:\s*true|logged in/i.test(raw);
				return { ...base, ok: loggedIn, detail: raw.slice(0, 160) || (loggedIn ? "logged in" : "Not logged in") };
			}
		} catch (error) {
			return {
				...base,
				ok: false,
				detail: `Auth check failed — run 'claude auth login' (${error instanceof Error ? error.message : String(error)})`,
			};
		}
	}

	async spawn(spec: WorkerSpawnSpec): Promise<WorkerSession> {
		const binary = this.config.binary ?? "claude";
		const extraEnv: Record<string, string> = { ONE_PIECE_RUN_ID: spec.runId };
		if (spec.ledgerHookFile) extraEnv.ONE_PIECE_LEDGER_HOOK_FILE = spec.ledgerHookFile;
		const env = this.config.subscriptionMode === false
			? buildCliEnv([], extraEnv)
			: buildCliEnv(["ANTHROPIC_API_KEY"], extraEnv);
		const claudeSettingsJson = spec.ledgerHookFile
			? buildClaudeSettingsWithLedgerHook(this.config.cleanWorkerEnv !== false)
			: CLEAN_CLAUDE_SETTINGS;
		let currentSessionId = spec.resumeSessionId;
		type HeadlessState =
			| { readonly kind: "idle" }
			| { readonly kind: "running"; readonly child: ChildProcess }
			| { readonly kind: "closed" };
		let sessionState: HeadlessState = { kind: "idle" };
		const resetToIdle = (): void => {
			if (sessionState.kind !== "closed") sessionState = { kind: "idle" };
		};
		const driverId = this.id;
		const config = this.config;
		const mcpServer = (spec.mcp?.serverName ?? "swarm").toLowerCase();
		const isMcpToolName = (name: string): boolean => {
			const lower = name.toLowerCase();
			if (lower.startsWith(`mcp__${mcpServer}__`)) return true;
			return Boolean(spec.mcp?.toolNames?.some((t) => name === t || lower.endsWith(`__${t.toLowerCase()}`)));
		};

		const mcpConfigJson = spec.mcp
			? JSON.stringify({
				mcpServers: {
					[spec.mcp.serverName]: {
						type: "http",
						url: spec.mcp.url,
						headers: { Authorization: `Bearer ${spec.mcp.token}` },
					},
				},
			})
			: undefined;

		return {
			driverId,
			get sessionId() {
				return currentSessionId;
			},
			async runTurn(prompt: string, opts = {}): Promise<WorkerTurnResult> {
				if (sessionState.kind === "closed") {
					throw new Error("ClaudeCliDriver session is closed");
				}
				if (sessionState.kind === "running") {
					throw new Error("ClaudeCliDriver session already has an active turn in flight");
				}
				const startedAt = Date.now();
				const model = spec.model ?? config.model ?? "sonnet";
				const effort = clampReasoningEffort(
					spec.effort ?? config.effort,
					config.supportedEfforts ?? CLAUDE_SUPPORTED_EFFORTS,
				);
				const disallowed: string[] = [];
				if (spec.networkOff) disallowed.push("WebSearch", "WebFetch");
				if (spec.readOnly) disallowed.push("Edit", "Write", "NotebookEdit");

				const args: string[] = [
					"-p",
					"--output-format", "stream-json",
					"--verbose",
					"--model", model,
					...(effort ? ["--effort", effort] : []),
					...(config.cleanWorkerEnv !== false
						? ["--disable-slash-commands", "--settings", claudeSettingsJson]
						: spec.ledgerHookFile
							? ["--settings", claudeSettingsJson]
							: []),
					...(mcpConfigJson ? ["--strict-mcp-config", "--mcp-config", mcpConfigJson] : ["--strict-mcp-config"]),
					...(spec.readOnly
						? ["--permission-mode", "plan"]
						: ["--dangerously-skip-permissions"]),
					...(disallowed.length ? ["--disallowedTools", disallowed.join(",")] : []),
					...(spec.systemPrompt && !currentSessionId ? ["--append-system-prompt", spec.systemPrompt] : []),
					...(currentSessionId ? ["--resume", currentSessionId] : []),
					...(opts.outputSchema ? ["--json-schema", JSON.stringify(normalizeStrictJsonSchema(opts.outputSchema))] : []),
					...(spec.maxTurns ? ["--max-turns", String(spec.maxTurns)] : []),
					...(config.extraArgs ?? []),
					prompt,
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
					const toolNameById = new Map<string, string>();
					let finalResultText: string | undefined;
					let structuredOutput: unknown;
					let stderr = "";
					let rawNonJson = "";
					let streamError = "";
					let hitMaxTurns = false;
					let rateLimitRejectedReason = "";
					let resolvedModel: string | undefined = model;
					let usage: WorkerTurnResult["usage"] = { durationMs: 0 };
					let sawResultUsage = false;
					interface AssistantMsgUsage {
						inputDirect: number;
						cacheRead: number;
						cacheWrite: number;
						outputTokens: number;
						reasoningTokens: number;
						cacheReadReported: boolean;
						cacheWriteReported: boolean;
						reasoningReported: boolean;
					}
					const assistantUsageByMsgId = new Map<string, AssistantMsgUsage>();
					let anonymousUsageSeq = 0;
					let lastEmittedMsgKey: string | undefined;
					const emitAssistantMsgUsage = (key: string): void => {
						const entry = assistantUsageByMsgId.get(key);
						if (!entry) return;
						const inputTokens = entry.inputDirect + entry.cacheRead + entry.cacheWrite;
						const totalTokens = inputTokens + entry.outputTokens;
						if (totalTokens <= 0) return;
						spec.onActivity?.({
							type: "api_usage",
							inputTokens,
							cachedTokens: entry.cacheRead || undefined,
							cacheWriteTokens: entry.cacheWrite || undefined,
							outputTokens: entry.outputTokens,
							reasoningTokens: entry.reasoningTokens || undefined,
							totalTokens,
						});
					};
					const flushLastAssistantMsgUsage = (): void => {
						if (!lastEmittedMsgKey) return;
						emitAssistantMsgUsage(lastEmittedMsgKey);
						lastEmittedMsgKey = undefined;
					};
					const recordAssistantUsage = (msgId: unknown, rawUsage: any): void => {
						if (!rawUsage || typeof rawUsage !== "object") return;
						const key = typeof msgId === "string" && msgId ? msgId : `anon-${++anonymousUsageSeq}`;
						if (lastEmittedMsgKey && lastEmittedMsgKey !== key) {
							emitAssistantMsgUsage(lastEmittedMsgKey);
						}
						lastEmittedMsgKey = key;
						const prev = assistantUsageByMsgId.get(key) ?? {
							inputDirect: 0,
							cacheRead: 0,
							cacheWrite: 0,
							outputTokens: 0,
							reasoningTokens: 0,
							cacheReadReported: false,
							cacheWriteReported: false,
							reasoningReported: false,
						};
						const inputDirect = Number(rawUsage.input_tokens ?? 0) || 0;
						const cacheRead = Number(rawUsage.cache_read_input_tokens ?? 0) || 0;
						const cacheWrite = Number(rawUsage.cache_creation_input_tokens ?? 0) || 0;
						const outputTokens = Number(rawUsage.output_tokens ?? 0) || 0;
						const reasoningTokens = Number(rawUsage.output_tokens_details?.thinking_tokens ?? rawUsage.thinking_tokens ?? 0) || 0;
						assistantUsageByMsgId.set(key, {
							inputDirect: Math.max(prev.inputDirect, inputDirect),
							cacheRead: Math.max(prev.cacheRead, cacheRead),
							cacheWrite: Math.max(prev.cacheWrite, cacheWrite),
							outputTokens: Math.max(prev.outputTokens, outputTokens),
							reasoningTokens: Math.max(prev.reasoningTokens, reasoningTokens),
							cacheReadReported: prev.cacheReadReported || rawUsage.cache_read_input_tokens !== undefined,
							cacheWriteReported: prev.cacheWriteReported || rawUsage.cache_creation_input_tokens !== undefined,
							reasoningReported:
								prev.reasoningReported ||
								rawUsage.output_tokens_details?.thinking_tokens !== undefined ||
								rawUsage.thinking_tokens !== undefined,
						});
					};
					const finalizeUsageFromStream = (): void => {
						flushLastAssistantMsgUsage();
						if (sawResultUsage || assistantUsageByMsgId.size === 0) return;
						let inputDirect = 0;
						let cacheRead = 0;
						let cacheWrite = 0;
						let outputTokens = 0;
						let reasoningTokens = 0;
						let cacheReadReported = false;
						let cacheWriteReported = false;
						let reasoningReported = false;
						for (const entry of assistantUsageByMsgId.values()) {
							inputDirect += entry.inputDirect;
							cacheRead += entry.cacheRead;
							cacheWrite += entry.cacheWrite;
							outputTokens += entry.outputTokens;
							reasoningTokens += entry.reasoningTokens;
							cacheReadReported ||= entry.cacheReadReported;
							cacheWriteReported ||= entry.cacheWriteReported;
							reasoningReported ||= entry.reasoningReported;
						}
						const inputTokens = inputDirect + cacheRead + cacheWrite;
						const totalTokens = inputTokens + outputTokens;
						if (totalTokens > 0) {
							usage = {
								inputTokens,
								cachedTokens: cacheRead || undefined,
								cacheWriteTokens: cacheWrite || undefined,
								outputTokens,
								reasoningTokens: reasoningTokens || undefined,
								totalTokens,
								cacheReadReported,
								cacheWriteReported,
								reasoningReported,
								durationMs: Date.now() - startedAt,
							};
						}
					};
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
						if (typeof ev.session_id === "string" && ev.session_id) {
							currentSessionId = ev.session_id;
						}
						if (ev.type === "system" && ev.subtype === "init") {
							if (typeof ev.model === "string" && ev.model) resolvedModel = ev.model;
							if (currentSessionId) {
								spec.onActivity?.({ type: "session", sessionId: currentSessionId, model: resolvedModel });
							}
							return;
						}
						if (ev.type === "system" && ev.subtype === "compact_boundary") {
							flushLastAssistantMsgUsage();
							spec.onActivity?.({ type: "api_usage", compacted: true });
							return;
						}
						if (ev.type === "rate_limit_event") {
							const info = ev.rate_limit_info;
							if (info?.status === "rejected") {
								const resetAt = info.resetsAt ? ` resetsAt=${info.resetsAt}` : "";
								rateLimitRejectedReason = `Claude rate limit rejected (${info.rateLimitType ?? "window"})${resetAt}`;
							}
							return;
						}
						if (ev.type === "assistant" && ev.message) {
							if (typeof ev.message.model === "string" && ev.message.model) resolvedModel = ev.message.model;
							recordAssistantUsage(ev.message.id, ev.message.usage);
							const blocks = Array.isArray(ev.message.content) ? ev.message.content : [];
							for (const block of blocks) {
								if (!block || typeof block !== "object") continue;
								if (block.type === "thinking") {
									spec.onActivity?.({ type: "heartbeat", kind: "thought" });
								} else if (block.type === "text" && typeof block.text === "string" && block.text) {
									textChunks.push(block.text);
									spec.onActivity?.({ type: "text", delta: block.text });
								} else if (block.type === "tool_use") {
									const name = String(block.name ?? "tool");
									const callId = typeof block.id === "string" && block.id ? block.id : undefined;
									if (callId) toolNameById.set(callId, name);
									const argsPreview = block.input !== undefined
										? (typeof block.input === "string" ? block.input : JSON.stringify(block.input)).slice(0, 1024)
										: undefined;
									spec.onActivity?.({ type: "tool_call", name, callId, argsPreview, isMcp: isMcpToolName(name) });
								}
							}
							return;
						}
						if (ev.type === "user" && ev.message) {
							const blocks = Array.isArray(ev.message.content) ? ev.message.content : [];
							for (const block of blocks) {
								if (block?.type === "tool_result") {
									const callId = typeof block.tool_use_id === "string" && block.tool_use_id ? block.tool_use_id : undefined;
									const name = (callId ? toolNameById.get(callId) : undefined) ?? "tool";
									if (callId) toolNameById.delete(callId);
									const outRaw = block.content;
									const outputPreview = outRaw !== undefined
										? (typeof outRaw === "string" ? outRaw : JSON.stringify(outRaw)).slice(0, 500)
										: undefined;
									spec.onActivity?.({
										type: "tool_result",
										name,
										callId,
										isError: Boolean(block.is_error),
										outputPreview,
										isMcp: isMcpToolName(name),
									});
								}
							}
							return;
						}
						if (ev.type === "result") {
							if (ev.structured_output !== undefined) structuredOutput = ev.structured_output;
							if (typeof ev.result === "string" && ev.result.trim()) finalResultText = ev.result;
							if (spec.maxTurns && ev.subtype === "error_max_turns") {
								hitMaxTurns = true;
							} else if (ev.is_error) {
								streamError = String(ev.result ?? ev.subtype ?? "claude turn failed");
							}
							const u = ev.usage ?? {};
							const muEntries = ev.modelUsage && typeof ev.modelUsage === "object"
								? Object.entries(ev.modelUsage as Record<string, any>)
								: [];
							if (muEntries.length > 0 && !resolvedModel) {
								resolvedModel = muEntries[0]![0];
							}
							const hasModelUsage = muEntries.length > 0;
							const inputDirect = hasModelUsage
								? muEntries.reduce((sum, [, mu]) => sum + (Number(mu?.inputTokens ?? 0) || 0), 0)
								: (Number(u.input_tokens ?? 0) || 0);
							const cacheRead = hasModelUsage
								? muEntries.reduce((sum, [, mu]) => sum + (Number(mu?.cacheReadInputTokens ?? 0) || 0), 0)
								: (Number(u.cache_read_input_tokens ?? 0) || 0);
							const cacheWrite = hasModelUsage
								? muEntries.reduce((sum, [, mu]) => sum + (Number(mu?.cacheCreationInputTokens ?? 0) || 0), 0)
								: (Number(u.cache_creation_input_tokens ?? 0) || 0);
							const outputTokens = hasModelUsage
								? muEntries.reduce((sum, [, mu]) => sum + (Number(mu?.outputTokens ?? 0) || 0), 0)
								: (Number(u.output_tokens ?? 0) || 0);
							const reasoningTokens = hasModelUsage
								? muEntries.reduce((sum, [, mu]) => sum + (Number(mu?.thinkingTokens ?? 0) || 0), 0)
								: (Number(u.output_tokens_details?.thinking_tokens ?? 0) || 0);
							const inputTokens = inputDirect + cacheRead + cacheWrite;
							const totalTokens = inputTokens + outputTokens;
							const usd = typeof ev.total_cost_usd === "number" ? ev.total_cost_usd : undefined;
							if (totalTokens > 0 || hasModelUsage || ev.usage) {
								sawResultUsage = true;
								usage = {
									inputTokens,
									cachedTokens: cacheRead || undefined,
									cacheWriteTokens: cacheWrite || undefined,
									outputTokens,
									reasoningTokens: reasoningTokens || undefined,
									totalTokens,
									usd,
									cacheReadReported:
										(hasModelUsage && muEntries.some(([, mu]) => mu?.cacheReadInputTokens !== undefined)) ||
										u.cache_read_input_tokens !== undefined,
									cacheWriteReported:
										(hasModelUsage && muEntries.some(([, mu]) => mu?.cacheCreationInputTokens !== undefined)) ||
										u.cache_creation_input_tokens !== undefined,
									reasoningReported:
										(hasModelUsage && muEntries.some(([, mu]) => mu?.thinkingTokens !== undefined)) ||
										u.output_tokens_details?.thinking_tokens !== undefined,
									durationMs: Number(ev.duration_ms ?? 0) || (Date.now() - startedAt),
								};
							}
						}
					});

					child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
						stderr += chunk;
					});

					child.once("error", (err) => {
						cancel.dispose();
						rl.close();
						finalizeUsageFromStream();
						resetToIdle();
						if (!usage?.durationMs) {
							usage = { ...(usage ?? {}), durationMs: Date.now() - startedAt };
						}
						resolve({
							status: "failed",
							finalText: "",
							sessionId: currentSessionId,
							model: resolvedModel,
							usage,
							error: err.message,
						});
					});

					child.once("close", (code) => {
						const wasCancelled = cancel.wasCancelled();
						cancel.dispose();
						rl.close();
						finalizeUsageFromStream();
						resetToIdle();
						if (!usage?.durationMs) {
							usage = { ...(usage ?? {}), durationMs: Date.now() - startedAt };
						}
						const finalText = structuredOutput !== undefined
							? JSON.stringify(structuredOutput)
							: (finalResultText ?? textChunks.join("")).trim();
						if (wasCancelled) {
							resolve({ status: "interrupted", finalText, sessionId: currentSessionId, model: resolvedModel, usage });
							return;
						}
						if (hitMaxTurns) {
							resolve({ status: "yielded", finalText, sessionId: currentSessionId, model: resolvedModel, usage });
							return;
						}
						const combinedErr = [rateLimitRejectedReason, streamError, stderr.trim(), rawNonJson.trim()].filter(Boolean).join("\n");
						const quota = classifyQuotaError(combinedErr);
						if ((code !== 0 || Boolean(streamError) || Boolean(rateLimitRejectedReason)) && quota) {
							resolve({ status: "rate_limited", finalText, sessionId: currentSessionId, model: resolvedModel, usage, quotaError: quota, error: combinedErr });
							return;
						}
						if (code !== 0 || streamError) {
							resolve({ status: "failed", finalText, sessionId: currentSessionId, model: resolvedModel, usage, error: combinedErr || `claude exited ${code}` });
							return;
						}
						resolve({ status: "completed", finalText, sessionId: currentSessionId, model: resolvedModel, usage });
					});
				});
			},
			async close(): Promise<void> {
				if (sessionState.kind === "running") {
					killProcessTreeNow(sessionState.child);
				}
				sessionState = { kind: "closed" };
			},
		};
	}
}
