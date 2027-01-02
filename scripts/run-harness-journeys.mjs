/** Run each registered journey with its workspace's Vitest config and a host-sized worker pool. */
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempDisposableSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { VitestVerificationParser } from "../packages/coding-agent/src/core/util/vitest-verification-parser.ts";
import { checkWorkers } from "./lib/check-workers.mjs";
import { repoRoot as root } from "./lib/cli-flags.mjs";
import { QUALIFIED_VITEST_PATH, journeyShard, regressionPlan } from "./lib/regression-plan.mjs";

const mode = process.argv[2];
if (process.argv.length > 3) throw new Error("Expected at most one suite");
const vitest = join(root, "node_modules", "vitest", "vitest.mjs");
const { composition } = JSON.parse(readFileSync(join(root, "contracts.json"), "utf8"));
const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const plan = regressionPlan(scripts, composition, mode);
const shard = process.env.PI_JOURNEY_SHARD;
const selected = new Set(journeyShard(plan.files, shard, mode));
const groups = new Map();
for (const file of plan.files) {
	const match = QUALIFIED_VITEST_PATH.exec(file);
	if (!match || !statSync(join(root, file), { throwIfNoEntry: false })?.isFile()) throw new Error("Invalid regression path: " + file);
	if (!selected.has(file)) continue;
	const [, pkg, test] = match;
	if (!groups.has(pkg)) groups.set(pkg, []);
	groups.get(pkg).push(test);
}
const override = process.env.PI_JOURNEY_WORKERS;
if (override !== undefined && !/^0*[1-9]\d*$/.test(override)) throw new Error("PI_JOURNEY_WORKERS must be a positive integer");
// Allow 2 GiB per journey fork and leave 1 GiB for the runner and the rest of the host.
const slots = Math.floor((process.availableMemory() / 1024 ** 3 - 1) / 2);
const maxWorkers = override ? Number(override) : Math.max(1, Math.min(checkWorkers, slots));
// Vitest flushes every newly compiled module before acknowledging fork shutdown.
// Share bytecode on Linux only. Avoid the cold cache flush on Windows after repeated worker timeouts.
using cache = process.platform === "linux" && !process.env.NODE_V8_COVERAGE
	? mkdtempDisposableSync(join(tmpdir(), "pi-journeys-"))
	: null;
const env = cache ? { ...process.env, NODE_COMPILE_CACHE: cache.path } : process.env;
for (const args of plan.node) {
	const child = spawnSync(process.execPath, args, { cwd: root, env, stdio: "inherit" });
	if (child.error) throw child.error;
	if (child.signal) {
		process.exitCode = 1;
		process.kill(process.pid, child.signal);
		break;
	}
	if (child.status !== 0) {
		console.error("check:harness-journeys: node failed (exit " + child.status + ")");
		process.exitCode = child.status || 1;
		break;
	}
}
if (!process.exitCode && groups.size) {
	// CLI reporters replace Vitest's defaults. Keep its console evidence and GitHub annotations.
	const timings = env.GITHUB_ACTIONS === "true" && isAbsolute(env.GITHUB_STEP_SUMMARY ?? "");
	const reporters = timings
		? [...(await import("vitest/config")).configDefaults.reporters, "../../scripts/lib/journey-timings.mjs"]
			.map((name) => "--reporter=" + name)
		: [];
	for (const [pkg, files] of groups) {
		const workers = Math.min(files.length, maxWorkers);
		console.log("check:harness-journeys: " + pkg + ", " + files.length + " files, " + workers + " workers");
		const child = spawn(process.execPath, [vitest, "run", "--pool=forks", "--maxWorkers=" + workers, ...reporters, ...files], {
			cwd: join(root, "packages", pkg),
			stdio: ["inherit", "pipe", "pipe"],
			env: timings ? { ...env, PI_JOURNEY_FILE_COUNT: String(files.length) } : env,
		});
		const evidence = new VitestVerificationParser();
		for (const [input, output] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
			input.pipe(output, { end: false });
			createInterface({ input, crlfDelay: Infinity }).on("line", (line) => evidence.observe(line));
		}
		const [status, signal] = await once(child, "close");
		if (signal) {
			process.exitCode = 1;
			process.kill(process.pid, signal);
			break;
		}
		const result = evidence.finish(1, status, files.length);
		if (result !== "passed") {
			console.error("check:harness-journeys: " + pkg + " " + result + " (expected " + files.length + " passing files)");
			process.exitCode = status || 1;
			break;
		}
	}
}
