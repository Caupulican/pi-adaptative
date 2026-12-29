#!/usr/bin/env node
/**
 * Parallel CI runner for root `check:static`. Reads `scripts["check:static"]` from root `package.json`,
 * partitions every command into four concurrent lanes without dropping or duplicating any entry, buffers
 * output per lane, and exits non-zero if any lane fails.
 *
 *   node scripts/run-ci-static-check.mjs [--explore]
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { buildNodeBinEnv, repoRoot as root, runBufferedProcess } from "./lib/cli-flags.mjs";

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== "--explore")) {
	console.error("usage: node scripts/run-ci-static-check.mjs [--explore]");
	process.exit(2);
}
const explore = args[0] === "--explore";

function readStaticCommands() {
	const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	const script = packageJson.scripts?.["check:static"];
	if (typeof script !== "string" || !script.trim()) {
		throw new Error('Missing scripts["check:static"] in root package.json');
	}
	const commands = script.split(" && ").map((command) => command.trim());
	if (commands.some((command) => !command)) {
		throw new Error('Empty command segment in scripts["check:static"]');
	}
	return commands;
}

function takeExactlyOne(commands, usedIndices, matcher, label) {
	const matches = [];
	for (let i = 0; i < commands.length; i++) {
		if (!usedIndices.has(i) && matcher(commands[i])) matches.push(i);
	}
	if (matches.length !== 1) {
		throw new Error(`Expected exactly 1 ${label} command in check:static, found ${matches.length}`);
	}
	usedIndices.add(matches[0]);
	return commands[matches[0]];
}

function buildLanes(commands) {
	const used = new Set();
	const modelCommand = takeExactlyOne(
		commands,
		used,
		(command) => /\bcheck-machine-models\.mjs\b/u.test(command),
		"machine-model",
	);
	const biomeCommand = takeExactlyOne(commands, used, (command) => /^biome check\b/u.test(command), "biome check");
	const typesCommand = takeExactlyOne(
		commands,
		used,
		(command) => command === "node --run check:types",
		"check:types",
	);
	const clonesCommand = takeExactlyOne(
		commands,
		used,
		(command) => command === "node scripts/check-production-clones.mjs",
		"check-production-clones",
	);
	const remaining = [];
	for (let i = 0; i < commands.length; i++) {
		if (!used.has(i)) {
			used.add(i);
			remaining.push(commands[i]);
		}
	}
	const modelWithFlag =
		explore && !/\s--explore(?:\s|$)/u.test(modelCommand) ? `${modelCommand} --explore` : modelCommand;
	const lanes = [
		{ name: "Lane 1 (machine models)", commands: [modelWithFlag] },
		{ name: "Lane 2 (biome + types)", commands: [biomeCommand, typesCommand] },
		{ name: "Lane 3 (production clones)", commands: [clonesCommand] },
		{ name: "Lane 4 (static ratchets)", commands: remaining },
	];
	const assignedCount = lanes.reduce((sum, lane) => sum + lane.commands.length, 0);
	if (used.size !== commands.length || assignedCount !== commands.length) {
		throw new Error(`Lane assignment mismatch: assigned ${assignedCount}/${commands.length} commands`);
	}
	return lanes;
}

function runCommand(command, env) {
	return runBufferedProcess(command, undefined, { cwd: root, env, shell: true });
}

async function runLane(lane, env) {
	const started = performance.now();
	const chunks = [];
	for (const command of lane.commands) {
		const result = await runCommand(command, env);
		const output = `${result.stdout}${result.stderr}`.trimEnd();
		if (output) chunks.push(`$ ${command}\n${output}`);
		if (!result.ok) {
			const reason = result.error
				? result.error
				: result.signal
					? `signal ${result.signal}`
					: `exit ${result.exitCode}`;
			if (!output) chunks.push(`$ ${command}`);
			chunks.push(`FAILED (${reason})`);
			return {
				name: lane.name,
				ok: false,
				exitCode: result.exitCode || 1,
				elapsedMs: performance.now() - started,
				output: chunks.join("\n"),
			};
		}
	}
	return {
		name: lane.name,
		ok: true,
		exitCode: 0,
		elapsedMs: performance.now() - started,
		output: chunks.join("\n"),
	};
}

const started = performance.now();
const env = buildNodeBinEnv(root);
const commands = readStaticCommands();
const lanes = buildLanes(commands);
const results = await Promise.all(lanes.map((lane) => runLane(lane, env)));

let failed = false;
for (const result of results) {
	const status = result.ok ? "PASS" : "FAIL";
	const seconds = (result.elapsedMs / 1000).toFixed(2);
	console.log(`\n=== ${result.name}: ${status} (${seconds}s) ===`);
	if (result.output) {
		if (result.ok) console.log(result.output);
		else console.error(result.output);
	}
	if (!result.ok) failed = true;
}

const totalSeconds = ((performance.now() - started) / 1000).toFixed(2);
console.log(`\ncheck:static (${results.length} lanes): ${failed ? "FAILED" : "PASSED"} in ${totalSeconds}s`);
if (failed) process.exitCode = 1;
