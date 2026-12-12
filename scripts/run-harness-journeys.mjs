/** Run each registered journey with its workspace's Vitest config and a host-sized worker pool. */
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkWorkers } from "./lib/check-workers.mjs";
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
// Allow 2 GiB per journey fork and leave 1 GiB for the runner and the rest of the host.
const slots = Math.floor((process.availableMemory() / 1024 ** 3 - 1) / 2);
const maxWorkers = override ? Number(override) : Math.max(1, Math.min(checkWorkers, slots));
// Share only compiled code within this run. Each file still gets a fresh process and module state.
using cache = process.env.NODE_V8_COVERAGE ? null : mkdtempDisposableSync(join(tmpdir(), "pi-journeys-"));
const env = cache ? { ...process.env, NODE_COMPILE_CACHE: cache.path } : process.env;
for (const [pkg, files] of groups) {
	const workers = Math.min(files.length, maxWorkers);
	console.log("check:harness-journeys: " + pkg + ", " + files.length + " files, " + workers + " workers");
	const result = spawnSync(process.execPath, [vitest, "run", "--pool=forks", "--maxWorkers=" + workers, ...files], {
		cwd: join(root, "packages", pkg), stdio: "inherit", env,
	});
	if (result.error) throw result.error;
	if (result.signal) {
		process.exitCode = 1;
		process.kill(process.pid, result.signal);
		break;
	}
	if (result.status !== 0) {
		process.exitCode = result.status ?? 1;
		break;
	}
}
