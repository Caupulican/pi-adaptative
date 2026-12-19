import { readdirSync, readFileSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { repoRoot as root } from "./lib/cli-flags.mjs";
import { countLines } from "./lib/ratchet-files.mjs";

// Owner-approved headroom until the next coordinator refactor. Responsibility guards still apply.
export const COORDINATOR_MAX_LINES = 8_000;

export const boundaries = [
	{
		path: "packages/coding-agent/src/core/agent-session.ts",
		maxLines: 6_000,
		required: [
			'from "./agent-session-composition.ts"',
			'from "./agent-session-contracts.ts"',
			'from "./extension-binding-controller.ts"',
			'from "./goals/goal-session-controller.ts"',
			'from "./human-input-controller.ts"',
			'from "./prompt-submission-controller.ts"',
			'from "./queued-input-persistence-controller.ts"',
			'from "./session-cache-controller.ts"',
			'from "./session-edge-intent-controller.ts"',
			'from "./execution/session-semantic-plane-controller.ts"',
			'from "./session-unsettled-ladder-controller.ts"',
		],
		forbidden: [
			"new GoalLoopController(",
			"appendGoalStateSnapshot(",
			"beginHumanInputRequest(",
			"export interface AgentSessionConfig",
			"function parseSkillBlock(",
			"private _bindExtensionCore(",
			"private _applyExtensionBindings(",
			"runner.bindCore(",
			"new CacheObservationRecorder(",
			"new SemanticPlaneHealthRecorder(",
			"new AnswerClaimChecker(",
			"new OwnerPolicyQueue(",
			"class SubmissionPreflightAborted",
			"private async _promptUnserialized(",
		],
	},
	{
		path: "packages/coding-agent/src/modes/interactive/interactive-mode.ts",
		required: [
			'from "./interactive-event-controller.ts"',
			'from "./loaded-resources-view.ts"',
			"this.events.handle(",
			"renderLoadedResources(",
		],
		forbidden: [
			"switch (event.type)",
			"createCompactionSummaryMessage(",
			"buildScopeGroups(",
			"formatDiagnostics(",
		],
	},
	{
		path: "packages/coding-agent/src/core/delegation/worker-attempt-executor.ts",
		// Durable callback, transcript, and checkpoint ordering remains here; reservation epochs and
		// provider-usage reconciliation must stay in the extracted protocol below this bounded ceiling.
		required: ['from "./worker-provider-turn-protocol.ts"'],
		forbidden: [
			"class WorkerCompletionProtocolError",
			"class WorkerProviderTurnProtocol",
			"class WorkerProviderReservationFence",
			"function positiveProviderUsageDelta(",
			"function recordSupplementalProviderUsage(",
		],
	},
	{
		path: "packages/coding-agent/src/core/delegation/worker-tree-budget-coordinator.ts",
		required: ['from "../orchestration/attempt-usage.ts"'],
		forbidden: ["const EMPTY_ATTEMPT_USAGE", "function gatewayUsage(", "function mergeUsage("],
	},
	{
		// Which supervision answer is adverse is declared once, as each decision's `direction` in
		// steering/programs.ts; the engine bands every answer against it and the supervisor reads the band
		// through `isAdverseAnswer`. It never re-derives cutoffs or directions from a probability.
		path: "packages/coding-agent/src/core/supervision/worker-semantic-supervisor.ts",
		required: ["isAdverseAnswer"],
		forbidden: ["evaluateNoul(", "noulBand(", "noulFromAnswer("],
	},
];

const GOAL_STATUS_COMPARISON_RE = /((?:[A-Za-z_$][\w$]*)(?:\?\.[A-Za-z_$][\w$]*|\.[A-Za-z_$][\w$]*)*)\??\.status\s*(===|!==)\s*"active"/g;
const GOAL_STATUS_NON_GOAL_BASES = new Set([
	"modelpinpolicy",
]);

function* goalStatusFiles(dir, goals = resolve(dir, "core/goals")) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = resolve(dir, entry.name);
		if (entry.isSymbolicLink() ? statSync(full).isDirectory() : entry.isDirectory()) {
			if (full === goals || entry.name === "test" || entry.name === "node_modules") continue;
			yield* goalStatusFiles(full, goals);
		} else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
			yield full;
		}
	}
}

export function checkCoordinatorBoundaries(options = {}) {
	const baseRoot = options.root ?? root;
	const maxLines = options.maxLines ?? COORDINATOR_MAX_LINES;
	const boundaryList = options.boundaries ?? boundaries;
	const failures = [];

	for (const boundary of boundaryList) {
		const targetPath = resolve(baseRoot, boundary.path);
		const source = readFileSync(targetPath, "utf8");
		const lineCount = countLines(source);
		const ceiling = boundary.maxLines ?? maxLines;
		if (lineCount > ceiling) {
			failures.push(`${boundary.path}: ${lineCount} lines exceeds coordinator ceiling ${ceiling}`);
		}
		for (const marker of boundary.required ?? []) {
			if (!source.includes(marker)) failures.push(`${boundary.path}: missing extracted-owner marker ${JSON.stringify(marker)}`);
		}
		for (const marker of boundary.forbidden ?? []) {
			if (source.includes(marker)) failures.push(`${boundary.path}: reclaimed extracted responsibility ${JSON.stringify(marker)}`);
		}
	}

	if (!options.skipGoalStatusScan) {
		const scanRoot = options.scanRoot ?? resolve(baseRoot, "packages/coding-agent/src");
		for (const file of goalStatusFiles(scanRoot)) {
			const source = readFileSync(file, "utf8");
			if (!source.includes("GoalState")) continue;
			const lines = source.split(/\r?\n/);
			for (let i = 0; i < lines.length; i++) {
				for (const match of lines[i].matchAll(GOAL_STATUS_COMPARISON_RE)) {
					const base = match[1].split(/[^\w$]+/).filter(Boolean).pop() ?? "";
					if (GOAL_STATUS_NON_GOAL_BASES.has(base.toLowerCase())) continue;
					failures.push(
						`${relative(baseRoot, file)}:${i + 1}: inline goal-status-vs-"active" comparison outside core/goals/ — call isGoalExecutionActive() from core/goals/goal-state.ts instead (or add a traced, principled entry to GOAL_STATUS_NON_GOAL_BASES in this script if it is genuinely not GoalState)`,
					);
				}
			}
		}
	}

	return { failures };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const { failures } = checkCoordinatorBoundaries();
	if (failures.length > 0) {
		console.error("Coordinator boundary check failed:");
		for (const failure of failures) console.error(`- ${failure}`);
		process.exitCode = 1;
	}
}
