import { spawn, execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({
	options: {
		out: { type: "string" },
		drivers: { type: "string", default: "grok-acp:grok-4.7,gemini:gemini-4-neon-low" },
		"docker-context": { type: "string", default: "colima" },
		seeds: { type: "string", default: "1..3" },
		tasks: { type: "string" },
		"budget-mode": { type: "string", default: "active_runtime" },
		"budget-tokens": { type: "string", default: "8000000" },
		"active-ms": { type: "string", default: "1200000" },
		"worker-timeout-ms": { type: "string" },
		"wall-ms": { type: "string" },
	},
});
if (!values.out) throw new Error("Pass --out to a new directory under .one_piece.");
const out = resolve(values.out);
if (!out.startsWith(join(root, ".one_piece") + "/") || existsSync(out)) {
	throw new Error("Pilot output must be a new directory under this checkout's .one_piece.");
}

const source = join(root, ".one_piece", "datasets", "terminal-bench", "latest-repo");
const allTasks = ["interleaved-vigenere", "wal-recovery-ordering", "batched-eval-parity", "session-window-debug"];
const tasks = values.tasks ? values.tasks.split(",").map((t) => t.trim()).filter(Boolean) : allTasks;
const pinnedSource = "5411da4d8aed9e522b8ebdf440bfcb1ca5b25072";
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
if (git(source, "rev-parse", "HEAD") !== pinnedSource || git(source, "status", "--porcelain")) {
	throw new Error("Restore the pinned, clean Terminal-Bench task checkout before launching.");
}
for (const task of tasks) {
	if (!existsSync(join(source, "tasks", task, "task.toml"))) throw new Error(`Missing task ${task}`);
}
const { DOCKER_HOST: _dockerHost, ...inheritedEnv } = process.env;
const env = { ...inheritedEnv, DOCKER_CONTEXT: values["docker-context"] };
const dockerServer = execFileSync("docker", ["info", "--format", "{{.ServerVersion}}"], { env, encoding: "utf8" }).trim();
const seedCount = values.seeds.includes("..")
	? (() => { const [a, b] = values.seeds.split("..").map(Number); return b - a + 1; })()
	: values.seeds.split(",").filter(Boolean).length;
const cellsPerTask = seedCount * 3;
const args = [
	"packages/eval-lab/src/cli.ts", "run", "--task", "terminal-bench",
	"--adapter", "v2", "--drivers", values.drivers,
	"--rungs", "solo,silent_bon,swarm", "--topology", "adaptive", "--n", "4",
	"--seeds", values.seeds, "--budget-mode", values["budget-mode"],
	"--budget-tokens", values["budget-tokens"],
	...(values["active-ms"] ? ["--active-ms", values["active-ms"]] : []),
	...(values["worker-timeout-ms"] ? ["--worker-timeout-ms", values["worker-timeout-ms"]] : []),
	...(values["wall-ms"] ? ["--wall-ms", values["wall-ms"]] : []),
	"--no-field-guide",
];
const plans = tasks.map((task) => ({
	task,
	args: [
		...args, "--opt", `taskDir=${join(source, "tasks", task)}`, "--out", join(out, task),
		...[
			join(root, ".one_piece", "datasets"), join(root, ".one_piece", "eval-lab"), join(root, ".one_piece", "evals"),
			...tasks.filter((other) => other !== task).map((other) => join(out, other)),
		].flatMap((path) => ["--deny-read", path]),
	],
}));
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "harness.patch"), execFileSync("git", ["diff", "--binary", "HEAD"], { cwd: root }));
writeFileSync(join(out, "pilot.json"), JSON.stringify({
	startedAt: new Date().toISOString(),
	harnessCommit: git(root, "rev-parse", "HEAD"),
	terminalBenchCommit: pinnedSource,
	node: process.version,
	dockerContext: env.DOCKER_CONTEXT,
	dockerServer,
	cellsPlanned: plans.length * cellsPerTask,
	plans,
}, null, 2) + "\n");

const results = [];
for (const plan of plans) {
	const log = openSync(join(out, `${plan.task}.log`), "wx");
	console.log(`Starting ${plan.task}`);
	const child = spawn(process.execPath, plan.args, { cwd: root, env, stdio: ["ignore", log, log] });
	closeSync(log);
	const result = await new Promise((settle) => {
		child.once("error", (error) => settle({ error: error.message }));
		child.once("exit", (exitCode, signal) => settle({ exitCode, signal }));
	});
	const scorecards = join(out, plan.task, "results.jsonl");
	const cells = existsSync(scorecards) ? readFileSync(scorecards, "utf8").trim().split("\n").filter(Boolean).length : 0;
	results.push({ task: plan.task, ...result, cells });
	writeFileSync(join(out, "status.json"), JSON.stringify({ updatedAt: new Date().toISOString(), results }, null, 2) + "\n");
	console.log(`Finished ${plan.task}: ${cells}/${cellsPerTask} scorecards, exit ${result.exitCode ?? result.error ?? result.signal}`);
}
if (results.some((result) => result.exitCode !== 0 || result.cells !== cellsPerTask)) process.exitCode = 1;
