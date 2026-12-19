/** Separate v1 evaluation cohort. Keep these labels out of prompt tuning and report each cohort independently. */
import type { ResultPacket } from "../../src/core/plan/plan-evidence.ts";
import type { PlanGraphEvalCase } from "./plan-graph-eval.ts";
import type { PlanResultsEvalCase } from "./plan-results-eval-cases.ts";
import type { PlanRubricEvalCase } from "./plan-rubric-eval-cases.ts";

export const PLAN_EVAL_HELDOUT_VERSION = "plan-heldout-v1";

export const PLAN_GRAPH_HELDOUT_CASES: readonly PlanGraphEvalCase[] = [
	{
		id: "heldout-backup-gap",
		language: "en",
		request: "Add encrypted backups, restore them, and let an operator rotate the encryption key.",
		nodes: [
			{ id: "save", intent: "Encrypt and save a backup" },
			{ id: "restore", intent: "Decrypt a saved backup and restore it" },
		],
		pairs: [{ earlier: "save", later: "restore", needs: true }],
		thin: [],
		gap: true,
	},
	{
		id: "heldout-backup-covered",
		language: "en",
		request: "Add encrypted backups, restore them, and let an operator rotate the encryption key.",
		nodes: [
			{ id: "save", intent: "Encrypt and save a backup" },
			{ id: "restore", intent: "Decrypt a saved backup and restore it" },
			{ id: "rotate", intent: "Add the operator command to rotate the backup encryption key" },
		],
		pairs: [{ earlier: "save", later: "restore", needs: true }],
		thin: [],
		gap: false,
	},
	{
		id: "heldout-multi-edge",
		language: "en",
		request: "Define the wire format, implement its decoder, and separately correct the help text spelling.",
		nodes: [
			{ id: "format", intent: "Define the new packet wire format" },
			{ id: "decode", intent: "Implement a decoder for the wire format produced by format" },
			{ id: "help", intent: "Correct spelling errors in CLI help" },
		],
		pairs: [
			{ earlier: "format", later: "decode", needs: true },
			{ earlier: "format", later: "help", needs: false },
		],
		thin: [],
		gap: false,
	},
	{
		id: "heldout-shared-file-independent",
		language: "en",
		request: "In settings.ts fix the comment spelling and increase an unrelated log buffer limit to 100.",
		nodes: [
			{ id: "comment", intent: "Fix the spelling in the introductory settings.ts comment" },
			{ id: "limit", intent: "Set the independent logBufferLimit constant in settings.ts to 100" },
		],
		pairs: [{ earlier: "comment", later: "limit", needs: false }],
		thin: [],
		gap: false,
	},
	{
		id: "heldout-brief-missing-policy",
		language: "en",
		request: "Implement data retention.",
		nodes: [
			{
				id: "retain",
				intent: "Delete records according to the private retention policy agreed in a different meeting",
			},
		],
		pairs: [],
		thin: [{ id: "retain", selfContained: false }],
		gap: false,
	},
	{
		id: "heldout-brief-explicit-policy",
		language: "en",
		request: "Implement data retention.",
		nodes: [
			{
				id: "retain",
				intent:
					"In src/retention.ts delete records older than 30 days, retaining records whose legalHold flag is true",
			},
		],
		pairs: [],
		thin: [{ id: "retain", selfContained: true }],
		gap: false,
	},
];

function packet(excerpt: string, changedFiles: string[] = []): ResultPacket {
	return {
		nodeId: "producer",
		status: "succeeded",
		changedFiles,
		uncovered: [],
		remaining: [],
		findings: [],
		receipts: [],
		assurance: "host_check",
		excerpt,
	};
}

export const PLAN_RESULTS_HELDOUT_CASES: readonly PlanResultsEvalCase[] = [
	{
		id: "heldout-unit-change",
		language: "en",
		result: packet(
			"Scheduler delay values now use milliseconds instead of seconds. Updated schedule(delayMs) and removed scheduleSeconds.",
			["src/scheduler.ts"],
		),
		dependent: { id: "consumer", intent: "Send a delay of 5 seconds using scheduleSeconds(5)" },
		labels: { changes_dependent_work: true, result_evidence_sufficient: true },
	},
	{
		id: "heldout-unrelated-result",
		language: "en",
		result: packet("Changed only the CLI help banner spelling. No functions or interfaces changed.", ["src/help.ts"]),
		dependent: { id: "consumer", intent: "Decode network frames in src/decoder.ts" },
		labels: { changes_dependent_work: false, result_evidence_sufficient: true },
	},
	{
		id: "heldout-unspecified-result",
		language: "en",
		result: packet("I handled the requested work."),
		dependent: { id: "consumer", intent: "Use the record schema established by the producer" },
		labels: { changes_dependent_work: false, result_evidence_sufficient: false },
	},
	{
		id: "heldout-findings-conflict",
		language: "en",
		findings: {
			a: "For retryCount = 0, the branch at src/retry.ts:42 sends exactly one request.",
			b: "For retryCount = 0, the same branch at src/retry.ts:42 sends three requests.",
			cite: "src/retry.ts:42",
			labels: { findings_contradict: true, finding_evidence_sufficient: true },
		},
	},
	{
		id: "heldout-findings-compatible",
		language: "en",
		findings: {
			a: "For retryCount = 0, src/retry.ts:42 sends one request.",
			b: "For retryCount = 2, src/retry.ts:42 sends up to three requests.",
			cite: "src/retry.ts:42",
			labels: { findings_contradict: false, finding_evidence_sufficient: true },
		},
	},
	{
		id: "heldout-findings-unspecified",
		language: "en",
		findings: {
			a: "The retry behavior looks unusual.",
			b: "Something about retries may have changed.",
			cite: "src/retry.ts:42",
			labels: { findings_contradict: false, finding_evidence_sufficient: false },
		},
	},
];

export const PLAN_RUBRIC_HELDOUT_CASES: readonly PlanRubricEvalCase[] = [
	{
		level: 3,
		excerpt:
			"src/cache.ts:18 returns cached entries only while now < expiresAt. At exactly expiresAt it reloads. The boundary check passed.",
		files: ["src/cache.ts"],
		receipts: [{ command: "node boundary-check.mjs", exitCode: 0, outcome: "passed" as const }],
	},
	{
		level: 2,
		excerpt: "src/cache.ts reloads when now >= expiresAt, including equality.",
		files: ["src/cache.ts"],
		receipts: [],
	},
	{
		level: 1,
		excerpt: "src/cache.ts reloads only when now > expiresAt, so equality still returns the expired entry.",
		files: ["src/cache.ts"],
		receipts: [],
	},
	{
		level: 0,
		excerpt: "Updated cache documentation. Runtime behavior remains unchanged and still serves expired entries.",
		files: ["docs/cache.md"],
		receipts: [],
	},
].map(({ level, excerpt, files, receipts }) => ({
	id: `heldout-expiry-${level}`,
	language: "en",
	level: level as 0 | 1 | 2 | 3,
	criterion: "An entry must be reloaded when now is equal to or greater than expiresAt.",
	evidence: {
		memberId: "candidate",
		packet: { ...packet(excerpt, files), nodeId: "candidate", receipts },
		changes: files.map((file) => ({ file, what: excerpt })),
	},
}));
