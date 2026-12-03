import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EventBus, GitWorktreeManager, Redactor } from "@one-piece/core";
import { isSafeReadOnlyCommand, prepareCleanGrokHome, shouldAllowAgyPermission } from "@one-piece/drivers";
import { TriggerEngine } from "@one-piece/engine";
import { SqliteStore } from "@one-piece/store";
import { buildDockerRunArgs } from "../src/docker-runner.ts";
import { EXTERNAL_EVAL_TASKS, getEvalTask } from "../src/tasks/registry.ts";
import {
	extractOmnigrilExitCode,
	isFlakyProMaxResult,
	loadSweBenchProMaxInstance,
	parseProMaxEvalOutput,
} from "../src/tasks/swe-bench-promax/index.ts";

describe("SWE-Bench-ProMax eval task adapter", () => {
	it("registers swe-bench-promax in EXTERNAL_EVAL_TASKS", () => {
		expect(EXTERNAL_EVAL_TASKS.some((t) => t.id === "swe-bench-promax")).toBe(true);
		const task = getEvalTask("swe-bench-promax");
		expect(task.requiresDocker).toBe(true);
		expect(task.family).toBe("coupled-swe");
	});

	it("parses OMNIGRIL_EXIT_CODE accurately and ignores bash xtrace lines", () => {
		const xtraceFail = [
			"+ rc=1",
			"+ echo OMNIGRIL_EXIT_CODE=1",
			"OMNIGRIL_EXIT_CODE=1",
		].join("\n");
		expect(extractOmnigrilExitCode(xtraceFail)).toBe(1);
		expect(parseProMaxEvalOutput(xtraceFail, "", 1, true)).toEqual({
			passed: false,
			reason: "NON_ZERO_EXIT",
			scriptExitCode: 1,
		});

		const passOut = "+ echo OMNIGRIL_EXIT_CODE=0\nOMNIGRIL_EXIT_CODE=0\n";
		expect(parseProMaxEvalOutput(passOut, "", 0, true)).toEqual({
			passed: true,
			reason: "SUCCESS",
			scriptExitCode: 0,
		});

		expect(parseProMaxEvalOutput("", "error: patch failed", 1, false)).toEqual({
			passed: false,
			reason: "APPLY_FAILED",
			scriptExitCode: null,
		});

		const testPatchFail = "OMNIGRIL_TEST_PATCH_APPLY_FAILED=1\nOMNIGRIL_EXIT_CODE=0\n";
		expect(parseProMaxEvalOutput(testPatchFail, "", 0, true)).toEqual({
			passed: false,
			reason: "TEST_PATCH_APPLY_FAILED",
			scriptExitCode: 0,
		});
	});

	it("detects official upstream flaky patterns only on NON_ZERO_EXIT", () => {
		expect(isFlakyProMaxResult("NON_ZERO_EXIT", "err: initialize timeout: Elapsed", "")).toBe(true);
		expect(isFlakyProMaxResult("NON_ZERO_EXIT", "", "timeout: Elapsed(())")).toBe(true);
		expect(isFlakyProMaxResult("APPLY_FAILED", "initialize timeout: Elapsed", "")).toBe(false);
		expect(isFlakyProMaxResult("NON_ZERO_EXIT", "AssertionError: 1 != 2", "")).toBe(false);
	});

	it("builds docker run args with hostname, addHosts, and memorySwap", () => {
		const args = buildDockerRunArgs(
			{
				image: "key4127/refactor-dockerhub:test",
				command: ["bash", "-c", "true"],
				platform: "linux/amd64",
				memoryLimit: "6g",
				memorySwap: "6g",
				hostname: "pmx-abc",
				addHosts: ["pmx-abc:172.17.0.2", "pmx-abc:127.0.0.1"],
			},
			"test-ctr",
		);
		expect(args).toContain("--hostname");
		expect(args).toContain("pmx-abc");
		expect(args).toContain("--memory-swap");
		expect(args.filter((a) => a === "--add-host").length).toBe(2);
	});

	it("loads instances by instanceId, language, and deterministic seed", () => {
		const dir = mkdtempSync(join(tmpdir(), "op-promax-test-"));
		try {
			const dsPath = join(dir, "ds.json");
			const evPath = join(dir, "eval.json");
			writeFileSync(
				dsPath,
				JSON.stringify([
					{
						instance_id: "org__py-1",
						repo: "org/py",
						language: "python",
						problem_statement: "Refactor A",
						base_commit: "111111111111",
						image_name: "img:py1",
						working_dir: "/testbed",
					},
					{
						instance_id: "org__rs-2",
						repo: "org/rs",
						language: "rust",
						problem_statement: "Refactor B",
						base_commit: "222222222222",
						image_name: "img:rs2",
						working_dir: "/testbed",
					},
				]),
			);
			writeFileSync(
				evPath,
				JSON.stringify({
					"org__py-1": { instance_id: "org__py-1", eval_script: "echo OMNIGRIL_EXIT_CODE=0" },
					"org__rs-2": { instance_id: "org__rs-2", eval_script: "echo OMNIGRIL_EXIT_CODE=0" },
				}),
			);
			expect(loadSweBenchProMaxInstance({ dataset: dsPath, eval: evPath, instanceId: "org__rs-2" }, 1).language).toBe("rust");
			expect(loadSweBenchProMaxInstance({ dataset: dsPath, eval: evPath, language: "rust" }, 1).instance_id).toBe("org__rs-2");
			expect(loadSweBenchProMaxInstance({ dataset: dsPath, eval: evPath }, 1).instance_id).toBe("org__py-1");
			expect(loadSweBenchProMaxInstance({ dataset: dsPath, eval: evPath }, 2).instance_id).toBe("org__rs-2");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("mirrors untracked ISSUE.md into linked git worktrees without staging it in commitWip", () => {
		const root = mkdtempSync(join(tmpdir(), "op-wt-issue-"));
		const repoDir = join(root, "repo");
		const runDir = join(root, "run");
		try {
			mkdirSync(repoDir, { recursive: true });
			execFileSync("git", ["init", "-q"], { cwd: repoDir });
			execFileSync("git", ["config", "user.name", "test"], { cwd: repoDir });
			execFileSync("git", ["config", "user.email", "test@local"], { cwd: repoDir });
			writeFileSync(join(repoDir, "a.txt"), "hello\n");
			execFileSync("git", ["add", "-A"], { cwd: repoDir });
			execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
			// Untracked gitignored ISSUE.md & .eval-exec in base repo
			writeFileSync(join(repoDir, "ISSUE.md"), "# Issue body\n");
			writeFileSync(join(repoDir, ".eval-exec"), "#!/bin/sh\necho ok\n", { mode: 0o755 });

			const mgr = new GitWorktreeManager(repoDir, runDir, "run-1");
			const wt = mgr.create("worker-1");
			expect(existsSync(join(wt.path, "ISSUE.md"))).toBe(true);
			expect(readFileSync(join(wt.path, "ISSUE.md"), "utf8")).toBe("# Issue body\n");
			expect(existsSync(join(wt.path, ".eval-exec"))).toBe(true);

			// Modifying a tracked file and calling commitWip must NOT commit ISSUE.md
			writeFileSync(join(wt.path, "a.txt"), "updated\n");
			const sha = mgr.commitWip(wt.path, "edit a.txt");
			expect(sha).toBeTruthy();
			const committedFiles = execFileSync("git", ["show", "--name-only", "--pretty=format:", sha!], {
				cwd: wt.path,
				encoding: "utf8",
			})
				.trim()
				.split("\n")
				.filter(Boolean);
			expect(committedFiles).toEqual(["a.txt"]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not false-trigger mid-turn stall detector when distinct files share a >160-char prefix", () => {
		const dir = mkdtempSync(join(tmpdir(), "op-trig-prefix-"));
		const store = new SqliteStore(join(dir, "trace.db"));
		try {
			const bus = new EventBus(store, new Redactor());
			const stalled: string[] = [];
			const trig = new TriggerEngine({
				runId: "r-prefix",
				bus,
				maxRepeatedToolCalls: 6,
				isInCloseoutReserve: () => false,
				onStall: (agentId, reason) => stalled.push(`${agentId}:${reason}`),
			});
			trig.start();
			const longPrefix = "/Users/example/very/deeply/nested/workspace/directory/path/that/exceeds/one/hundred/and/sixty/characters/before/reaching/the/actual/source/file/inside/worktrees/agt-12345678/";
			expect(longPrefix.length).toBeGreaterThan(170);
			for (let i = 0; i < 8; i++) {
				bus.emit(
					"r-prefix",
					"driver.tool_call",
					{ tool: "read_file", argsPreview: JSON.stringify({ target_file: `${longPrefix}file_${i}.go` }) },
					"agt-1",
				);
			}
			expect(stalled).toEqual([]);
			trig.stop();
		} finally {
			store.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("writes [permission] network deny rules in clean GROK_HOME only when networkOff is true", () => {
		const root = mkdtempSync(join(tmpdir(), "op-grok-netoff-"));
		try {
			const offDir = prepareCleanGrokHome({ baseDir: join(root, "off"), networkOff: true });
			const offToml = readFileSync(join(offDir, "config.toml"), "utf8");
			expect(offToml).toContain("[permission]");
			expect(offToml).toContain('"Bash(*curl *)"');
			expect(offToml).toContain('"Bash(*https://*)"');
			expect(offToml).toContain('"WebFetch(*)"');
			expect(offToml).toContain('"WebSearch(*)"');

			const onDir = prepareCleanGrokHome({ baseDir: join(root, "on"), networkOff: false });
			const onToml = readFileSync(join(onDir, "config.toml"), "utf8");
			expect(onToml).not.toContain("[permission]");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("allows strictly read-only inspection commands in AgyAcpDriver readOnly mode while blocking writes and network", () => {
		expect(isSafeReadOnlyCommand("git ls-files")).toBe(true);
		expect(isSafeReadOnlyCommand("find pkg/cmd/agent-task -maxdepth 4 -type f | sort")).toBe(true);
		expect(isSafeReadOnlyCommand("ls -la packages/forms/ 2>/dev/null || find packages/ -maxdepth 2")).toBe(true);
		expect(isSafeReadOnlyCommand('git grep -l "registerQueue" src/groups/mqb/')).toBe(true);
		expect(isSafeReadOnlyCommand('git grep -l "hostDirectives\\|resolveHostDirectives" packages/core/src/render3')).toBe(true);
		expect(isSafeReadOnlyCommand("rm -rf /tmp/foo")).toBe(false);
		expect(isSafeReadOnlyCommand("echo hi > out.txt")).toBe(false);
		expect(isSafeReadOnlyCommand("find . -delete")).toBe(false);
		expect(isSafeReadOnlyCommand("git checkout main")).toBe(false);
		expect(isSafeReadOnlyCommand("curl https://api.github.com/zen")).toBe(false);
		expect(isSafeReadOnlyCommand("echo $(rm -rf x)")).toBe(false);

		expect(
			shouldAllowAgyPermission(
				{ toolCall: { kind: "execute", rawInput: { CommandLine: "git ls-files" } } },
				{ readOnly: true, networkOff: true },
			),
		).toBe(true);
		expect(
			shouldAllowAgyPermission(
				{ toolCall: { kind: "execute", rawInput: { CommandLine: "rm foo.txt" } } },
				{ readOnly: true, networkOff: true },
			),
		).toBe(false);
		expect(
			shouldAllowAgyPermission(
				{ toolCall: { kind: "execute", rawInput: { CommandLine: "curl https://example.com" } } },
				{ readOnly: false, networkOff: true },
			),
		).toBe(false);
	});
});
