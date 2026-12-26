/**
 * The full static gate (`npm run check`). The checks only read the tree and none needs another's result, so they run
 * side by side, at most `checkWorkers` at a time. Each check's output is printed whole when it ends, every check runs
 * even after one fails, and any failure fails the gate.
 *
 *   node scripts/run-static-checks.mjs [--explore]     --explore is passed to the machine-model check (CI)
 */
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { checkWorkers } from "./lib/check-workers.mjs";
import { repoRoot } from "./lib/cli-flags.mjs";

const MACHINE_MODELS = "node --conditions=pi-source scripts/check-machine-models.mjs --check";

/** Longest first, so a long check does not start last and run alone. */
export const STATIC_CHECKS = [
	MACHINE_MODELS,
	"biome check --error-on-warnings .",
	"node scripts/check-production-clones.mjs",
	"node scripts/check-component-layers.mjs",
	"node --run check:types",
	"node scripts/check-pinned-deps.mjs",
	"node scripts/check-ts-relative-imports.mjs",
	"node --conditions=pi-source scripts/check-browser-smoke.mjs",
	"node scripts/check-coordinator-boundaries.mjs",
	"node scripts/check-kernel-layer.mjs",
	"node scripts/check-comms-text-parsing.mjs",
	"node scripts/check-sealed-directives.mjs",
	"node scripts/check-contract-doctrine.mjs",
	"node scripts/check-changelog-immutable.mjs",
	"node scripts/architecture-map.mjs --check",
	"node scripts/vocabulary-map.mjs --check",
	"node scripts/check-outbox-sites.mjs",
	"node scripts/check-header-comments.mjs",
	"node scripts/check-source-comments.mjs",
	"node scripts/check-file-size.mjs",
	"node scripts/check-legacy-markers.mjs",
	"node scripts/check-doctrine-enforcement.mjs",
	"node scripts/check-bundled-skills.mjs",
];

function runCheck(command) {
	const started = performance.now();
	return new Promise((resolve) => {
		const chunks = [];
		// A shell resolves `biome` from the PATH npm prepares, on Windows as well.
		const child = spawn(command, { cwd: repoRoot, shell: true, stdio: ["ignore", "pipe", "pipe"] });
		child.stdout.on("data", (chunk) => chunks.push(chunk));
		child.stderr.on("data", (chunk) => chunks.push(chunk));
		child.on("error", (error) => chunks.push(Buffer.from(`${error.message}\n`)));
		child.on("close", (status, signal) => {
			const passed = status === 0;
			const seconds = ((performance.now() - started) / 1000).toFixed(1);
			process.stdout.write(`\n> ${command}\n`);
			process.stdout.write(Buffer.concat(chunks));
			process.stdout.write(`check:static: ${passed ? "passed" : `FAILED (${signal ?? `exit ${status}`})`} in ${seconds}s: ${command}\n`);
			resolve(passed);
		});
	});
}

async function main(args) {
	if (args.some((arg) => arg !== "--explore")) throw new Error("Usage: node scripts/run-static-checks.mjs [--explore]");
	const queue = STATIC_CHECKS.map((command) => command === MACHINE_MODELS ? [command, ...args].join(" ") : command);
	const failed = [];
	await Promise.all(Array.from({ length: checkWorkers }, async () => {
		for (let command = queue.shift(); command !== undefined; command = queue.shift()) {
			if (!(await runCheck(command))) failed.push(command);
		}
	}));
	if (failed.length === 0) return;
	console.error(`\ncheck:static: ${failed.length} of ${STATIC_CHECKS.length} checks failed:\n${failed.map((command) => `  ${command}`).join("\n")}`);
	process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
