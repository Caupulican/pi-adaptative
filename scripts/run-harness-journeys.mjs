/** Run the composed harness journeys and their focused contracts in forks sized for the host. */
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { join } from "node:path";
import { repoRoot as root } from "./lib/cli-flags.mjs";

const codingAgentDir = join(root, "packages", "coding-agent");
const vitestBin = join(root, "node_modules", "vitest", "vitest.mjs");
const { composition } = JSON.parse(readFileSync(join(root, "contracts.json"), "utf8"));
if (!Array.isArray(composition) || !composition.length) throw new Error("Missing composition contracts");
const JOURNEY_FILES = [
	"test/harness-interactions.test.ts",
	"test/harness-interactions-standalone-off.test.ts",
	"test/harness-interactions-orchestration.test.ts",
	"test/harness-interactions-plans-fleet.test.ts",
	...composition.map((file) => {
		if (!/^packages\/coding-agent\/test\/[a-z0-9-]+\.test\.ts$/.test(file)) throw new Error(`Invalid composition contract: ${file}`);
		return file.slice("packages/coding-agent/".length);
	}),
];

const args = process.argv.slice(2);
if (args.length > 0) {
	console.error(`check:harness-journeys: unexpected arguments: ${args.join(" ")}`);
	process.exit(1);
}

const required = [vitestBin, ...JOURNEY_FILES.map((file) => join(codingAgentDir, file))];
const missing = required.filter((path) => {
	try {
		return !statSync(path).isFile();
	} catch {
		return true;
	}
});
if (missing.length > 0) {
	for (const path of missing) console.error(`check:harness-journeys: missing ${path}`);
	process.exit(1);
}

const cpus = availableParallelism();
const totalMemGiB = totalmem() / 1024 ** 3;
const ramCap = Math.max(1, Math.floor(totalMemGiB / 3));
let maxWorkers = Math.min(4, JOURNEY_FILES.length, cpus <= 1 ? 1 : cpus, ramCap);
const override = process.env.PI_JOURNEY_WORKERS;
if (override !== undefined) {
	if (!/^0*[1-9]\d*$/.test(override)) {
		console.error("check:harness-journeys: PI_JOURNEY_WORKERS must be a positive integer");
		process.exit(1);
	}
	maxWorkers = Math.min(JOURNEY_FILES.length, Number(override));
}

console.log(
	`check:harness-journeys: running ${JOURNEY_FILES.length} shards with --pool=forks --maxWorkers=${maxWorkers} (cpus=${cpus}, totalMemGiB=${totalMemGiB.toFixed(1)})`,
);
const result = spawnSync(
	process.execPath,
	[vitestBin, "run", "--pool=forks", `--maxWorkers=${maxWorkers}`, ...JOURNEY_FILES],
	{ cwd: codingAgentDir, stdio: "inherit" },
);
if (result.error) {
	console.error(`check:harness-journeys: ${result.error.message}`);
	process.exit(1);
}
if (result.signal) {
	process.exitCode = 1;
	process.kill(process.pid, result.signal);
} else {
	process.exit(result.status ?? 1);
}
