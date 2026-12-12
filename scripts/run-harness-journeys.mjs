/** Run each registered journey with its workspace's Vitest config and a host-sized worker pool. */
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { join } from "node:path";
import { repoRoot as root } from "./lib/cli-flags.mjs";

if (process.argv.length > 2) throw new Error("check:harness-journeys takes no arguments");
const vitest = join(root, "node_modules", "vitest", "vitest.mjs");
const { composition } = JSON.parse(readFileSync(join(root, "contracts.json"), "utf8"));
if (!Array.isArray(composition) || !composition.length) throw new Error("Missing composition contracts");
const groups = new Map();
for (const file of composition) {
	const match = /^packages\/(coding-agent|ai|tui)\/(test\/[a-z0-9-]+\.test\.ts)$/.exec(file);
	if (!match || !statSync(join(root, file), { throwIfNoEntry: false })?.isFile()) throw new Error("Invalid composition contract: " + file);
	const [, pkg, test] = match;
	if (!groups.has(pkg)) groups.set(pkg, []);
	groups.get(pkg).push(test);
}

const override = process.env.PI_JOURNEY_WORKERS;
if (override !== undefined && !/^0*[1-9]\d*$/.test(override)) throw new Error("PI_JOURNEY_WORKERS must be a positive integer");
const ramCap = Math.max(1, Math.floor(totalmem() / (3 * 1024 ** 3)));
const maxWorkers = override ? Number(override) : Math.min(4, availableParallelism(), ramCap);
for (const [pkg, files] of groups) {
	const workers = Math.min(files.length, maxWorkers);
	console.log("check:harness-journeys: " + pkg + ", " + files.length + " files, " + workers + " workers");
	const result = spawnSync(process.execPath, [vitest, "run", "--pool=forks", "--maxWorkers=" + workers, ...files], {
		cwd: join(root, "packages", pkg), stdio: "inherit",
	});
	if (result.error) throw result.error;
	if (result.signal) {
		process.exitCode = 1;
		process.kill(process.pid, result.signal);
		break;
	}
	if (result.status !== 0) process.exit(result.status ?? 1);
}
