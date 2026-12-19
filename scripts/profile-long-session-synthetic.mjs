#!/usr/bin/env node
/**
 * On-demand deterministic synthetic long-session growth trace generator.
 *
 * Emits synthetic profile and pressure reports in the exact text format consumed by
 * `scripts/report-long-session-growth.mjs`, plus an optional `--json` summary payload.
 * Uses zero network/LLM calls and O(1) memory per decile (10 deciles total).
 * Intentionally NOT wired into `check:static` or test suites.
 *
 * Usage:
 *   node scripts/profile-long-session-synthetic.mjs [options]
 *
 * Options:
 *   --turns <n>            Synthetic turn count (default: 200, range: 40..20000)
 *   --seed <n>             Deterministic PRNG seed (default: 42, integer)
 *   --growth-slope <x>     Relative decile-10 drift vs warm baseline (default: 0, range: -0.5..10)
 *   --out-dir <dir>        Write host-session-profile.txt and host-session-pressure.txt into <dir>
 *   --out-profile <path>   Write the profile report text to <path>
 *   --out-pressure <path>  Write the pressure report text to <path>
 *   --json                 Print structured JSON summary and generated texts to stdout
 *   -h, --help             Show this help and exit
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const DECILES = 10;
const MIN_TURNS = 40;
const MAX_TURNS = 20_000;
const MIN_SLOPE = -0.5;
const MAX_SLOPE = 10;

const TOOL_BASELINES = [
	{ name: "read", callsPerTurn: 0.6, warmMs: 1.2, coldBoostMs: 0.5, jitterMs: 0.12 },
	{ name: "edit", callsPerTurn: 0.4, warmMs: 2.1, coldBoostMs: 0.7, jitterMs: 0.18 },
	{ name: "bash", callsPerTurn: 0.3, warmMs: 5.4, coldBoostMs: 1.6, jitterMs: 0.35 },
];

function parseArgs(argv) {
	const opts = {
		turns: 200,
		seed: 42,
		growthSlope: 0,
		outDir: undefined,
		outProfile: undefined,
		outPressure: undefined,
		json: false,
		help: false,
	};
	const requireValue = (flag, index) => {
		const value = argv[index + 1];
		if (value === undefined || value.startsWith("--")) {
			throw new Error(`missing value for ${flag}`);
		}
		return value;
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "-h" || arg === "--help") {
			opts.help = true;
		} else if (arg === "--json") {
			opts.json = true;
		} else if (arg === "--turns") {
			opts.turns = Number(requireValue(arg, i++));
		} else if (arg === "--seed") {
			opts.seed = Number(requireValue(arg, i++));
		} else if (arg === "--growth-slope") {
			opts.growthSlope = Number(requireValue(arg, i++));
		} else if (arg === "--out-dir") {
			opts.outDir = requireValue(arg, i++);
		} else if (arg === "--out-profile") {
			opts.outProfile = requireValue(arg, i++);
		} else if (arg === "--out-pressure") {
			opts.outPressure = requireValue(arg, i++);
		} else {
			throw new Error(`unknown argument: ${arg}`);
		}
	}
	if (!Number.isSafeInteger(opts.turns) || opts.turns < MIN_TURNS || opts.turns > MAX_TURNS) {
		throw new Error(`--turns must be an integer between ${MIN_TURNS} and ${MAX_TURNS}`);
	}
	if (!Number.isSafeInteger(opts.seed)) {
		throw new Error("--seed must be a safe integer");
	}
	if (!Number.isFinite(opts.growthSlope) || opts.growthSlope < MIN_SLOPE || opts.growthSlope > MAX_SLOPE) {
		throw new Error(`--growth-slope must be a finite number between ${MIN_SLOPE} and ${MAX_SLOPE}`);
	}
	return opts;
}

function createMulberry32(seed) {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
	};
}

function buildDecileSeries(rand, warm, coldBoost, jitter, growthSlope) {
	const deciles = [];
	for (let i = 0; i < DECILES; i++) {
		const progress = i / (DECILES - 1);
		const cold = i === 0 ? coldBoost : 0;
		const drift = warm * growthSlope * progress;
		const noise = (rand() * 2 - 1) * jitter;
		deciles.push(Number(Math.max(0.1, warm + cold + drift + noise).toFixed(2)));
	}
	return deciles;
}

function formatDeciles(values, digits = 1) {
	return values.map((v) => v.toFixed(digits)).join(" ");
}

function generateSyntheticTrace(opts) {
	const rand = createMulberry32(opts.seed);
	const preRequest = buildDecileSeries(rand, 4.2, 1.5, 0.25, opts.growthSlope);
	const tools = TOOL_BASELINES.map((tool) => ({
		name: tool.name,
		n: Math.max(MIN_TURNS, Math.round(opts.turns * tool.callsPerTurn)),
		deciles: buildDecileSeries(rand, tool.warmMs, tool.coldBoostMs, tool.jitterMs, opts.growthSlope),
	}));

	const pressureRows = [];
	for (let i = 0; i < DECILES; i++) {
		const progress = i / (DECILES - 1);
		const cold = i === 0 ? -4 : 0;
		const driftRss = 112 * opts.growthSlope * progress;
		const driftHeap = 56 * opts.growthSlope * progress;
		const rssMB = Number(Math.max(16, 112 + cold + driftRss + (rand() * 2 - 1) * 1.8).toFixed(1));
		const heapUsedMB = Number(Math.max(8, 56 + cold * 0.5 + driftHeap + (rand() * 2 - 1) * 1.2).toFixed(1));
		const heapTotalMB = Number((heapUsedMB * 1.35 + 8).toFixed(1));
		const externalMB = Number((4.5 + progress * 0.6 * Math.max(0, opts.growthSlope)).toFixed(1));
		const arrayBuffersMB = Number((1.2 + rand() * 0.2).toFixed(1));
		const entries = Math.round(((i + 1) / DECILES) * opts.turns);
		const retainedBytes = Math.round(heapUsedMB * 1024 * 1024);
		pressureRows.push({
			decile: i + 1,
			rssMB,
			heapUsedMB,
			heapTotalMB,
			externalMB,
			arrayBuffersMB,
			entries,
			retainedBytes,
		});
	}

	const rssPeakMB = Math.max(...pressureRows.map((row) => row.rssMB));
	const heapUsedPeakMB = Math.max(...pressureRows.map((row) => row.heapUsedMB));
	const profileLines = [
		`turns=${opts.turns} seed=${opts.seed} growthSlope=${opts.growthSlope} mode=synthetic`,
		`host pre-request ms by decile: ${formatDeciles(preRequest, 1)} (n=${opts.turns})`,
		...tools.map(
			(tool) => `tool ${tool.name} n=${String(tool.n).padStart(4)} ms by decile: ${formatDeciles(tool.deciles, 1)}`,
		),
	];
	const pressureLines = [
		"decile  rssMB  heapUsedMB  heapTotalMB  externalMB  arrayBuffersMB  entries  retainedBytes",
		...pressureRows.map(
			(row) =>
				`${String(row.decile).padStart(2)} ${row.rssMB.toFixed(1).padStart(6)} ${row.heapUsedMB.toFixed(1).padStart(10)} ${row.heapTotalMB.toFixed(1).padStart(11)} ${row.externalMB.toFixed(1).padStart(10)} ${row.arrayBuffersMB.toFixed(1).padStart(14)} ${String(row.entries).padStart(7)} ${String(row.retainedBytes).padStart(13)}`,
		),
		`totals: rssPeakMB=${rssPeakMB.toFixed(1)} heapUsedPeakMB=${heapUsedPeakMB.toFixed(1)} entries=${opts.turns} mode=synthetic`,
	];

	return {
		summary: {
			turns: opts.turns,
			seed: opts.seed,
			growthSlope: opts.growthSlope,
			mode: "synthetic",
			profile: {
				preRequest: { n: opts.turns, deciles: preRequest },
				tools,
			},
			pressure: {
				deciles: pressureRows,
				totals: { rssPeakMB, heapUsedPeakMB, entries: opts.turns },
			},
		},
		profileText: `${profileLines.join("\n")}\n`,
		pressureText: `${pressureLines.join("\n")}\n`,
	};
}

function printHelp() {
	process.stdout.write(
		[
			"Usage: node scripts/profile-long-session-synthetic.mjs [options]",
			"",
			"Generate deterministic synthetic host-session-profile.txt and host-session-pressure.txt",
			"reports formatted for scripts/report-long-session-growth.mjs.",
			"",
			"Options:",
			`  --turns <n>            Synthetic turn count (default: 200, range: ${MIN_TURNS}..${MAX_TURNS})`,
			"  --seed <n>             Deterministic PRNG seed (default: 42)",
			`  --growth-slope <x>     Relative decile-10 drift vs warm baseline (default: 0, range: ${MIN_SLOPE}..${MAX_SLOPE})`,
			"  --out-dir <dir>        Write host-session-profile.txt and host-session-pressure.txt into <dir>",
			"  --out-profile <path>   Write the profile report text to <path>",
			"  --out-pressure <path>  Write the pressure report text to <path>",
			"  --json                 Print structured JSON summary and generated texts to stdout",
			"  -h, --help             Show this help and exit",
			"",
		].join("\n"),
	);
}

let opts;
try {
	opts = parseArgs(process.argv.slice(2));
} catch (error) {
	console.error(`profile-long-session-synthetic: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(2);
}

if (opts.help) {
	printHelp();
	process.exit(0);
}

const trace = generateSyntheticTrace(opts);
const profilePath = opts.outProfile ?? (opts.outDir ? join(opts.outDir, "host-session-profile.txt") : undefined);
const pressurePath = opts.outPressure ?? (opts.outDir ? join(opts.outDir, "host-session-pressure.txt") : undefined);
if (opts.outDir) mkdirSync(opts.outDir, { recursive: true });
if (profilePath) writeFileSync(profilePath, trace.profileText, "utf8");
if (pressurePath) writeFileSync(pressurePath, trace.pressureText, "utf8");

if (opts.json) {
	process.stdout.write(
		`${JSON.stringify({ ...trace.summary, profileText: trace.profileText, pressureText: trace.pressureText }, null, 2)}\n`,
	);
} else if (!profilePath && !pressurePath) {
	process.stdout.write(`${trace.profileText}\n${trace.pressureText}`);
} else {
	const written = [profilePath, pressurePath].filter(Boolean);
	process.stdout.write(`wrote ${written.join(", ")}\n`);
}
