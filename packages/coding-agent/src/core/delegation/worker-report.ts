/**
 * The completion handshake: how a worker that declares itself done is asked to prove it.
 *
 * When a worker's run would end and it has something the host can check (task requirement ids, commands
 * it ran, files it changed), the host sends one request: submit a report through `submit_report`,
 * citing the host's own records (receipt ids, changed files) as proof. The tool records the report and
 * ends the run through the loop's ordinary tool-batch termination, so the transcript keeps a complete
 * call and result. A text answer without a submitted report follows the existing parsing path and is
 * marked `unstructured_after_request`. An incomplete typed report is retained during bounded correction.
 *
 * The host then checks the report against its receipts in code (`judgeSubmittedReport`): a claimed pass
 * with a failing receipt is contradicted, a requirement with no evidence needs more. The selected last
 * or replacement report is judged against final host evidence; an adverse verdict blocks the claim
 * through normal worker validation. The root still owns lifecycle and independent verification.
 */

import { isAbsolute, resolve } from "node:path";
import { type Static, Type } from "typebox";
import type { AgentTool } from "../../kernel/index.ts";
import type {
	WorkerCommandReceipt,
	WorkerHostVerdict,
	WorkerReportCheck,
	WorkerReportRequirementStatus,
	WorkerSubmittedReport,
} from "../autonomy/contracts.ts";
import type { OrchestrationDelegationLimits } from "../orchestration/contracts.ts";
import { leaderActionSchema, parseLeaderAction } from "../orchestration/leader-action.ts";
import { isVerdictReasonCodeList, REASON_CODE_LIST_CORRECTION } from "../orchestration/verification-verdict.ts";
import { boundedText, quotedSpan } from "../util/bounded-line.ts";
import {
	MAX_WORKER_CLAIM_BLOCKER_CHARS,
	MAX_WORKER_CLAIM_BLOCKERS,
	MAX_WORKER_CLAIM_CHANGED_FILE_CHARS,
	MAX_WORKER_CLAIM_REASON_CODE_CHARS,
	MAX_WORKER_CLAIM_REASON_CODES,
	MAX_WORKER_CLAIM_RECEIPT_FIELD_CHARS,
	MAX_WORKER_REPORT_ENTRIES,
	MAX_WORKER_REPORT_REFS,
	MAX_WORKER_REPORT_TEXT_CHARS,
} from "./worker-claim.ts";
import { delegationLimitsGrantChildren } from "./worker-nested-start.ts";
import {
	LEAF_WORKER_DECLARABLE_BLOCKERS,
	WORKER_DECLARABLE_BLOCKERS,
	type WorkerDeclarableBlocker,
} from "./worker-outcome-contract.ts";
import {
	receiptAlias,
	workerCommandCheckCitation,
	workerCommandEvidence,
	workerCommandOutcome,
} from "./worker-receipts.ts";
import { boundWorkerReportProgress, workerReportProgressSchema } from "./worker-report-progress.ts";

export const SUBMIT_REPORT_TOOL_NAME = "submit_report";

/** Report requests one worker run may receive: the first, and one repair when it did not submit. */
export const MAX_REPORT_REQUESTS = 2;

/** The one request the host sends when a worker's last reply had nothing in it. */
export const EMPTY_REPLY_REQUEST = [
	"REPORT REQUEST",
	"Your last reply was empty: it had no text and no tool call, so the host has nothing to hand to the lead.",
	"Reply now with what you found and did, including anything unfinished or blocked. If you cannot continue, say what stopped you.",
].join("\n");
/** Follow-up turns the host spends on a `needs_more` verdict: one. */
export const MAX_NEEDS_MORE_ROUNDS = 1;

const requirementStatus = Type.Union([
	Type.Literal("met"),
	Type.Literal("partial"),
	Type.Literal("not_met"),
	Type.Literal("not_applicable"),
]);

function submitReportSchema(blockerCodes: readonly WorkerDeclarableBlocker[]) {
	return Type.Object(
		{
			status: Type.Union([Type.Literal("completed"), Type.Literal("blocked")], {
				description: "completed when the task is done; blocked when something outside your grant stops it.",
			}),
			summary: Type.String({ minLength: 1, description: "What you did or concluded, in a few sentences." }),
			requirements: Type.Optional(
				Type.Array(
					Type.Object(
						{
							id: Type.String({
								description: "A task requirement id, exactly as listed in the report request.",
							}),
							status: requirementStatus,
							evidence: Type.Optional(
								Type.Array(Type.String(), {
									description:
										"What shows it: stable receipt names (c-...) of commands you ran, changed file paths, or finding ids.",
								}),
							),
							note: Type.Optional(Type.String()),
						},
						{ additionalProperties: false },
					),
					{ description: "One entry per task requirement id." },
				),
			),
			checks: Type.Optional(
				Type.Array(
					Type.Object(
						{
							command: Type.Optional(
								Type.String({
									minLength: 1,
									description:
										"Omit when citing receiptId. Otherwise give the exact command or code, preserving whitespace; for run_process use executable/args JSON.",
								}),
							),
							receiptId: Type.Optional(
								Type.String({
									minLength: 1,
									maxLength: MAX_WORKER_CLAIM_RECEIPT_FIELD_CHARS,
									description:
										"Copy the host receipt ID (c-...) from your command result. With receiptId, give result and omit command.",
								}),
							),
							result: Type.Union([Type.Literal("passed"), Type.Literal("failed"), Type.Literal("not_run")]),
							note: Type.Optional(Type.String()),
						},
						{ additionalProperties: false },
					),
					{
						description:
							"For command checks, copy the checks entry from the tool result. For file tools only, use checks: []. Put edits and writes in changes and describe reads or searches in the summary.",
						maxItems: MAX_WORKER_REPORT_ENTRIES,
					},
				),
			),
			changes: Type.Optional(
				Type.Array(
					Type.Object(
						{
							file: Type.String({
								description:
									"Use the exact path from your successful edit or the host's changed-file list. Relative paths resolve from the worker's working directory, including after a shell command used cd.",
							}),
							what: Type.String(),
							serves: Type.Optional(
								Type.Array(Type.String(), { description: "Requirement ids this change serves." }),
							),
						},
						{ additionalProperties: false },
					),
					{ description: "Each file you changed and what the change does." },
				),
			),
			assumptions: Type.Optional(Type.Array(Type.String())),
			regressions: Type.Optional(Type.Array(Type.String(), { description: "Behavior this change could break." })),
			remaining: Type.Optional(Type.Array(Type.String(), { description: "What is not done yet." })),
			blockers: Type.Optional(Type.Array(Type.String())),
			blockerCode: Type.Optional(
				Type.Union(
					blockerCodes.map((code) => Type.Literal(code)),
					{
						description:
							"With a blocker only: missing_input (an input you need was not given), dependency_wrong (something the task depends on is wrong), needs_owner_decision (only the owner can choose), scope_denied (the work needs files or tools outside your grant), owner_authority_required (the current authority does not cover the action), external_unavailable (an outside service is down).",
					},
				),
			),
			inconclusive: Type.Optional(
				Type.Array(Type.String(), { description: "Findings you could not settle: what is missing." }),
			),
			inconclusiveRequirements: Type.Optional(
				Type.Array(
					Type.Object(
						{
							requirementId: Type.String({
								description:
									"The requirement id this unsettled item belongs to, exactly as listed in the report request.",
							}),
							item: Type.String({ description: "What is still unsettled for it and what is missing." }),
						},
						{ additionalProperties: false },
					),
					{
						description:
							"Unsettled items that belong to one requirement. Each names that requirement, so the host keeps it open instead of asking the owner.",
					},
				),
			),
			findings: Type.Optional(
				Type.Array(
					Type.Object(
						{ summary: Type.String(), confidence: Type.Optional(Type.Number()) },
						{ additionalProperties: false },
					),
				),
			),
			verdict: Type.Optional(
				Type.Union([Type.Literal("accepted"), Type.Literal("rejected")], {
					description: "Verifier workers only: whether the subject's evidence proves it.",
				}),
			),
			reasonCodes: Type.Optional(
				Type.Array(Type.String(), {
					description:
						"Verifier workers only: at least one short stable code for the verdict (what the checks showed, or what failed).",
				}),
			),
			ownerUpdate: Type.Optional(
				Type.Union([Type.Literal("needed"), Type.Literal("none")], {
					description:
						"none when the result needs no attention from the owner now: nothing failed, changed or needs a decision (for example a scheduled check that found nothing new). needed otherwise; omit when unsure.",
				}),
			),
			conditionMet: Type.Optional(
				Type.Boolean({
					description:
						"Only for a routine run whose brief names the end the owner stated: true when this run found that end reached (the host then removes the routine), false when not. Omit otherwise.",
				}),
			),
		},
		{ additionalProperties: false },
	);
}

/** The same report with the bounded `progress` section: only a routine's run is offered it (see `reportCapabilitiesOf`). */
function submitReportSchemaWithProgress(blockerCodes: readonly WorkerDeclarableBlocker[]) {
	const base = submitReportSchema(blockerCodes);
	return Type.Object(
		{ ...base.properties, progress: Type.Optional(workerReportProgressSchema) },
		{ additionalProperties: false },
	);
}

/**
 * The typed flags a worker's report schema depends on, read from its durable contract: a delegation runtime (granted
 * children) may declare `needs_root_answer`, a leaf may not; a routine's run may send the `progress` section, no other
 * worker may. The live tool, the recovery check and the tool factory all take their schema from `submitReportParametersFor`,
 * so the three cannot disagree.
 */
export interface WorkerReportCapabilities {
	readonly rootAnswer: boolean;
	readonly progress: boolean;
	readonly leaderActions?: boolean;
}

/** The report capabilities of a compiled worker contract, as the nested-start rule and the routine progress rule read them. */
export function reportCapabilitiesOf(
	worker:
		| {
				profile: {
					delegationLimits?: OrchestrationDelegationLimits;
					reportsProgress?: boolean;
					reportsLeaderActions?: true;
				};
		  }
		| undefined,
): WorkerReportCapabilities {
	return {
		rootAnswer: delegationLimitsGrantChildren(worker?.profile.delegationLimits),
		progress: worker?.profile.reportsProgress === true,
		...(worker?.profile.reportsLeaderActions === true ? { leaderActions: true } : {}),
	};
}

const LEAF_SUBMIT_REPORT_PARAMETERS = submitReportSchema(LEAF_WORKER_DECLARABLE_BLOCKERS);
const LEAF_PROGRESS_SUBMIT_REPORT_PARAMETERS = submitReportSchemaWithProgress(LEAF_WORKER_DECLARABLE_BLOCKERS);
const RUNTIME_SUBMIT_REPORT_PARAMETERS = submitReportSchema(WORKER_DECLARABLE_BLOCKERS);
const RUNTIME_PROGRESS_SUBMIT_REPORT_PARAMETERS = submitReportSchemaWithProgress(WORKER_DECLARABLE_BLOCKERS);
const LEADER_SUBMIT_REPORT_PARAMETERS = [
	LEAF_SUBMIT_REPORT_PARAMETERS,
	LEAF_PROGRESS_SUBMIT_REPORT_PARAMETERS,
	RUNTIME_SUBMIT_REPORT_PARAMETERS,
	RUNTIME_PROGRESS_SUBMIT_REPORT_PARAMETERS,
].map((base) =>
	Type.Object(
		{ ...base.properties, leaderAction: Type.Optional(leaderActionSchema) },
		{ additionalProperties: false },
	),
);
export type SubmitReportParameters =
	| typeof LEAF_SUBMIT_REPORT_PARAMETERS
	| typeof LEAF_PROGRESS_SUBMIT_REPORT_PARAMETERS
	| typeof RUNTIME_SUBMIT_REPORT_PARAMETERS
	| typeof RUNTIME_PROGRESS_SUBMIT_REPORT_PARAMETERS
	| (typeof LEADER_SUBMIT_REPORT_PARAMETERS)[number];

/** The submit_report schema a worker with these capabilities may send. */
export function submitReportParametersFor(capabilities: WorkerReportCapabilities): SubmitReportParameters {
	if (capabilities.leaderActions)
		return LEADER_SUBMIT_REPORT_PARAMETERS[(capabilities.rootAnswer ? 2 : 0) + (capabilities.progress ? 1 : 0)]!;
	if (capabilities.rootAnswer) {
		return capabilities.progress ? RUNTIME_PROGRESS_SUBMIT_REPORT_PARAMETERS : RUNTIME_SUBMIT_REPORT_PARAMETERS;
	}
	return capabilities.progress ? LEAF_PROGRESS_SUBMIT_REPORT_PARAMETERS : LEAF_SUBMIT_REPORT_PARAMETERS;
}

/** The widest argument shape: every variant's arguments are assignable to it, and `progress` is read as optional. */
export type SubmitReportArguments = Static<typeof RUNTIME_PROGRESS_SUBMIT_REPORT_PARAMETERS> & {
	leaderAction?: Static<typeof leaderActionSchema>;
};

/** The report as the host keeps it: the envelope every claim carries plus the structured sections. */
export interface SubmittedWorkerReport {
	readonly status: "completed" | "blocked";
	readonly summary: string;
	readonly blockers: readonly string[];
	readonly inconclusive: readonly string[];
	readonly findings: readonly { summary: string; confidence: number }[];
	readonly verdict?: "accepted" | "rejected";
	readonly reasonCodes: readonly string[];
	readonly report: WorkerSubmittedReport;
}

/** Where the tool leaves what the worker submitted, read by the executor when the run ends. */
export interface WorkerReportCapture {
	submittedCallId?: string;
	endCarrierCallId?: string;
	submitted?: SubmittedWorkerReport;
}

export interface WorkerReportContext {
	/** The task's requirement ids; empty when the task carries none. */
	readonly requirementIds: readonly string[];
	/** Whether the worker may change files (a report then explains its changes). */
	readonly writeCapable: boolean;
	/** A verifier-profile worker, whose report carries a verdict. */
	readonly verifier: boolean;
}

function clipped(values: readonly string[] | undefined, maximumCount: number, maximumChars: number): string[] {
	const result: string[] = [];
	const seen = new Set<string>();
	for (const raw of values ?? []) {
		const value = raw.trim();
		if (!value || seen.has(value)) continue;
		seen.add(value);
		result.push(boundedText(value, maximumChars));
		if (result.length >= maximumCount) break;
	}
	return result;
}

/**
 * The refusal a report's reason codes meet, or undefined when they are a valid list. The one rule for the live tool and the
 * recovery check: a refused call is a tool error, and a persisted call that meets it is not a recovered report.
 */
export function reasonCodesRefusal(reasonCodes: readonly string[] | undefined): string | undefined {
	return reasonCodes === undefined || isVerdictReasonCodeList(reasonCodes)
		? undefined
		: `submit_report.reasonCodes: ${REASON_CODE_LIST_CORRECTION}`;
}

/** Bound the report and fill receipt-only citations from this attempt's recorded commands. */
export function submittedReportFromArguments(
	args: SubmitReportArguments,
	capabilities: WorkerReportCapabilities,
	receipts: readonly WorkerCommandReceipt[] = [],
): SubmittedWorkerReport {
	// The one place submitted arguments become a report (the live tool and the recovery check both call it): a worker whose
	// compiled contract does not grant `progress` is refused here, whatever schema the call was checked against.
	if (args.progress !== undefined && !capabilities.progress)
		throw new Error("submit_report.progress is not granted to this worker; send the report without it.");
	const leaderAction = args.leaderAction === undefined ? undefined : parseLeaderAction(args.leaderAction);
	if (args.leaderAction !== undefined && (!capabilities.leaderActions || !leaderAction || args.status !== "completed"))
		throw new Error("submit_report.leaderAction requires a completed authorized leader report and a valid action.");
	const reasonCodeRefusal = reasonCodesRefusal(args.reasonCodes);
	if (reasonCodeRefusal) throw new Error(reasonCodeRefusal);
	if ((args.checks?.length ?? 0) > MAX_WORKER_REPORT_ENTRIES)
		throw new Error(`submit_report.checks accepts at most ${MAX_WORKER_REPORT_ENTRIES} entries.`);
	const indexedReceipts = args.checks?.some(({ receiptId }) => receiptId !== undefined)
		? receiptIndex(receipts)
		: undefined;
	const text = (value: string | undefined): string | undefined => {
		const trimmed = value?.trim();
		return trimmed ? boundedText(trimmed, MAX_WORKER_REPORT_TEXT_CHARS) : undefined;
	};
	// A requirement-bound item keeps its id; its text also joins the free list the parent reads, so nothing is hidden.
	const inconclusiveRequirements = (args.inconclusiveRequirements ?? [])
		.slice(0, MAX_WORKER_REPORT_ENTRIES)
		.flatMap((entry) => {
			const requirementId = entry.requirementId.trim().slice(0, MAX_WORKER_CLAIM_RECEIPT_FIELD_CHARS);
			const item = text(entry.item);
			return requirementId && item ? [{ requirementId, item }] : [];
		});
	const refs = (values: readonly string[] | undefined) =>
		clipped(values, MAX_WORKER_REPORT_REFS, MAX_WORKER_CLAIM_RECEIPT_FIELD_CHARS);
	const progress = args.progress ? boundWorkerReportProgress(args.progress) : undefined;
	return {
		status: args.status,
		summary: boundedText(args.summary.trim(), MAX_WORKER_REPORT_TEXT_CHARS * 4),
		blockers: clipped(args.blockers, MAX_WORKER_CLAIM_BLOCKERS, MAX_WORKER_CLAIM_BLOCKER_CHARS),
		inconclusive: clipped(
			[...(args.inconclusive ?? []), ...inconclusiveRequirements.map((entry) => entry.item)],
			MAX_WORKER_CLAIM_BLOCKERS,
			MAX_WORKER_CLAIM_BLOCKER_CHARS,
		),
		findings: (args.findings ?? []).slice(0, MAX_WORKER_REPORT_ENTRIES).flatMap((finding) => {
			const summary = text(finding.summary);
			if (!summary) return [];
			const confidence =
				typeof finding.confidence === "number" && Number.isFinite(finding.confidence)
					? Math.min(1, Math.max(0, finding.confidence))
					: 0.5;
			return [{ summary, confidence }];
		}),
		...(args.verdict ? { verdict: args.verdict } : {}),
		reasonCodes: clipped(args.reasonCodes, MAX_WORKER_CLAIM_REASON_CODES, MAX_WORKER_CLAIM_REASON_CODE_CHARS),
		report: {
			...(inconclusiveRequirements.length > 0 ? { inconclusiveRequirements } : {}),
			requirements: (args.requirements ?? []).slice(0, MAX_WORKER_REPORT_ENTRIES).flatMap((entry) => {
				const id = entry.id.trim().slice(0, MAX_WORKER_CLAIM_RECEIPT_FIELD_CHARS);
				if (!id) return [];
				const note = text(entry.note);
				return [
					{
						id,
						status: entry.status as WorkerReportRequirementStatus,
						evidence: refs(entry.evidence),
						...(note ? { note } : {}),
					},
				];
			}),
			checks: (args.checks ?? []).map((check) => {
				const receiptId = check.receiptId?.trim();
				if (
					(check.receiptId !== undefined &&
						(!receiptId || receiptId.length > MAX_WORKER_CLAIM_RECEIPT_FIELD_CHARS)) ||
					(!receiptId && check.command !== undefined && !check.command.trim()) ||
					(check.command === undefined && !receiptId)
				)
					throw new Error("Each submit_report check needs a host receiptId or exact command.");
				const cited = receiptId ? indexedReceipts?.get(receiptId) : undefined;
				// With an ID, only this attempt's recorded command may appear as proof. A worker's
				// redundant display text cannot change the command the parent reads or judges.
				const command = receiptId
					? {
							command: cited?.command ?? "Command unavailable for cited receipt",
							...(cited?.commandDigest ? { commandDigest: cited.commandDigest } : {}),
						}
					: workerCommandEvidence(check.command!);
				const note = text(check.note);
				return {
					...command,
					...(receiptId ? { receiptId } : {}),
					result: check.result,
					...(note ? { note } : {}),
				};
			}),
			changes: (args.changes ?? []).slice(0, MAX_WORKER_REPORT_ENTRIES).flatMap((change) => {
				const file = boundedText(change.file.trim(), MAX_WORKER_CLAIM_CHANGED_FILE_CHARS, { path: true });
				const what = text(change.what);
				if (!file || !what) return [];
				return [{ file, what, ...(change.serves?.length ? { serves: refs(change.serves) } : {}) }];
			}),
			assumptions: clipped(args.assumptions, MAX_WORKER_REPORT_ENTRIES, MAX_WORKER_REPORT_TEXT_CHARS),
			regressions: clipped(args.regressions, MAX_WORKER_REPORT_ENTRIES, MAX_WORKER_REPORT_TEXT_CHARS),
			remaining: clipped(args.remaining, MAX_WORKER_REPORT_ENTRIES, MAX_WORKER_REPORT_TEXT_CHARS),
			...(args.ownerUpdate === "none" ? { ownerUpdate: "none" as const } : {}),
			...(args.conditionMet === true ? { conditionMet: true as const } : {}),
			...(args.blockerCode ? { blockerCode: args.blockerCode } : {}),
			...(progress ? { progress } : {}),
			...(leaderAction ? { leaderAction } : {}),
		},
	};
}

/**
 * The per-attempt report tool. It has no side effect beyond recording the arguments and ends the run
 * after its result; it is not part of the worker's granted tool surface, so the grant, the gateway and
 * the operation gate never see it, and the executor admits it by name.
 */
export function createSubmitReportTool(
	capture: WorkerReportCapture,
	capabilities: WorkerReportCapabilities,
	receipts: readonly WorkerCommandReceipt[],
): AgentTool<SubmitReportParameters> {
	return {
		name: SUBMIT_REPORT_TOOL_NAME,
		label: "Submit report",
		readOnly: true,
		description:
			"Submit your final report: what you did, the status of each task requirement with its evidence, the command checks you ran (copy the host's receipt citation, or use checks: [] for file tools only), the files you changed, what remains. Calling it ends your task. A plain text answer is also accepted, but it cannot be checked against the host's records.",
		parameters: submitReportParametersFor(capabilities),
		execute: async (toolCallId, params) => {
			capture.submitted = submittedReportFromArguments(params, capabilities, receipts);
			capture.submittedCallId = toolCallId;
			capture.endCarrierCallId = undefined;
			return {
				content: [{ type: "text", text: "Report received." }],
				details: { requirements: capture.submitted.report.requirements.length },
				terminate: true,
				handoff: true,
			};
		},
	};
}

/** Whether the host has anything to check a report against: if not, a plain answer is enough. */
export function reportWorthRequesting(input: {
	context: WorkerReportContext;
	receipts: readonly WorkerCommandReceipt[];
	changedFiles: readonly string[];
}): boolean {
	return input.context.requirementIds.length > 0 || input.receipts.length > 0 || input.changedFiles.length > 0;
}

/** Receipts by id and by alias, for resolving what a report cites. */
function receiptIndex(receipts: readonly WorkerCommandReceipt[]): Map<string, WorkerCommandReceipt | undefined> {
	const index = new Map<string, WorkerCommandReceipt | undefined>();
	for (const receipt of receipts) {
		for (const ref of [receipt.id, receiptAlias(receipt)]) {
			if (index.has(ref) && index.get(ref) !== receipt) index.set(ref, undefined);
			else index.set(ref, receipt);
		}
	}
	return index;
}

/** What the host's receipts and recorded changes say about one evidence reference a requirement cites. */
type EvidenceAdjudication =
	| { kind: "passed" | "incomplete" | "unknown" }
	| { kind: "failed"; receipt: WorkerCommandReceipt };

type CheckEvidence =
	| { kind: "missing" | "ambiguous" | "unavailable" | "mismatch" | "incomplete" }
	| { kind: "resolved"; receipt: WorkerCommandReceipt; outcome: "passed" | "failed" };

/**
 * A check that names no receipt is the host's own record of the very same command: receipts and checks carry the digest
 * of the exact command, so equal digests identify it (the latest run when it ran more than once). A check with no
 * exact match stays without a receipt and is reported as such.
 */
function citedByCommand(check: WorkerReportCheck, receipts: readonly WorkerCommandReceipt[]): WorkerReportCheck {
	if (check.receiptId || !check.commandDigest) return check;
	const latest = receipts.filter((receipt) => receipt.commandDigest === check.commandDigest).at(-1);
	return latest ? { ...check, receiptId: receiptAlias(latest) } : check;
}

function resolveCheckEvidence(
	check: WorkerReportCheck,
	receipts: ReadonlyMap<string, WorkerCommandReceipt | undefined>,
): CheckEvidence {
	if (!check.receiptId || !receipts.has(check.receiptId)) return { kind: "missing" };
	const receipt = receipts.get(check.receiptId);
	if (!receipt) return { kind: "ambiguous" };
	if (!receipt.commandDigest || !check.commandDigest) return { kind: "unavailable" };
	if (receipt.commandDigest !== check.commandDigest) return { kind: "mismatch" };
	const outcome = workerCommandOutcome(receipt);
	return outcome ? { kind: "resolved", receipt, outcome } : { kind: "incomplete" };
}

/**
 * The host's own reading of one reported check: the finished receipt it resolves to (the receipt the check names, or the latest
 * receipt of the same command when it names none) and that receipt's outcome. Undefined when no finished host receipt matches
 * the check. Proof sheets read checks through this, so they judge a check exactly as the host's delivery verdict does.
 */
export function resolvedCheckReceipt(
	check: WorkerReportCheck,
	receipts: readonly WorkerCommandReceipt[],
): { readonly receipt: WorkerCommandReceipt; readonly outcome: "passed" | "failed" } | undefined {
	const evidence = resolveCheckEvidence(citedByCommand(check, receipts), receiptIndex(receipts));
	return evidence.kind === "resolved" ? { receipt: evidence.receipt, outcome: evidence.outcome } : undefined;
}

function receiptLine(receipt: WorkerCommandReceipt): string {
	const exit = receipt.exitCode !== undefined ? `exit ${receipt.exitCode}` : "exit outcome unavailable";
	const outcome = receipt.isError ? `error, ${exit}` : exit;
	const citation = workerCommandCheckCitation(receipt);
	return `- ${receiptAlias(receipt)} ${receipt.tool}: ${quotedSpan(receipt.command)} -> ${outcome}${citation ? `; checks entry: ${citation}` : ""}`;
}

function recordedChangesLine(files: readonly string[]): string {
	return `Files the host recorded as changed: ${files.slice(0, 40).map(quotedSpan).join(", ")}${files.length > 40 ? ", ..." : ""}. List each under changes with what changed and which requirement it serves.`;
}

/** The request the worker receives when it declares itself done: what to report and how to prove it. */
export function buildReportRequest(input: {
	context: WorkerReportContext;
	receipts: readonly WorkerCommandReceipt[];
	changedFiles: readonly string[];
	/** Set on the second request, after the worker answered in text. */
	repeat?: boolean;
}): string {
	const { context, receipts, changedFiles } = input;
	const lines = [
		"REPORT REQUEST",
		input.repeat
			? "You answered in text. Submit the same report with the submit_report tool so the host can check it against its records; if you cannot, a short text answer stays acceptable."
			: "You declared the task done. Submit your report with the submit_report tool so the host can check it against its records. A plain text answer is also accepted, but it cannot be checked.",
	];
	if (context.requirementIds.length > 0) {
		lines.push(
			`Task requirement ids: ${context.requirementIds.join(", ")}. Give each one an entry: met, partial, not_met or not_applicable, with the evidence you rely on (receipt names, changed file paths).`,
		);
	}
	if (receipts.length > 0) {
		lines.push(
			"Commands the host recorded. Copy each relevant checks entry as shown, with receiptId and result. Leave command out when citing a receipt:",
		);
		lines.push(...receipts.slice(-24).map(receiptLine));
	} else lines.push("No command receipts were recorded for this attempt. Use checks: [] if you only used file tools.");
	if (changedFiles.length > 0) lines.push(recordedChangesLine(changedFiles));
	lines.push(
		"Say what remains, what you assumed and what could regress. If something is still unproven, run the check now, then report. If you cannot finish, submit status blocked with the blocker.",
	);
	return lines.join("\n");
}

/** Reasons that name proof a worker can still supply or a claim it can still correct. */
const ACTIONABLE_REASON_CODES: ReadonlySet<string> = new Set([
	"check_without_receipt",
	"check_unknown_receipt",
	"check_contradicted_by_receipt",
	"check_ambiguous_receipt",
	"check_command_unavailable",
	"check_command_mismatch",
	"check_incomplete_receipt",
	"change_not_recorded",
	"unreported_changes",
	"requirement_missing",
	"requirement_id_unknown",
	"requirement_without_evidence",
	"requirement_unknown_evidence",
	"requirement_evidence_failed",
	"requirement_evidence_incomplete",
	"requirement_not_applicable_without_reason",
	"verifier_without_verdict",
	"verifier_without_reason_codes",
]);

/** Reasons a worker answers only by citing what the host recorded: a requirement's evidence names a receipt or a changed file. */
const RECORD_CITATION_REASON_CODES: ReadonlySet<string> = new Set([
	"requirement_without_evidence",
	"requirement_unknown_evidence",
	"requirement_evidence_incomplete",
]);

/**
 * Whether a verdict is worth one more worker turn. Only missing or contradicted proof is: a requirement
 * the worker honestly reports as partial or not met has nothing left to prove, and pressing it for more
 * would push a truthful report toward a different one. That verdict still reaches the root as it is.
 */
export function worthAFollowUpTurn(verdict: WorkerHostVerdict): boolean {
	return (
		(verdict.verdict === "needs_more" || verdict.verdict === "rejected") &&
		verdict.reasonCodes.some((code) => ACTIONABLE_REASON_CODES.has(code))
	);
}

/** The follow-up the host sends once when its checks find named proof missing. */
export function buildNeedsMoreRequest(
	verdict: WorkerHostVerdict,
	receipts: readonly WorkerCommandReceipt[] = [],
	changedFiles: readonly string[] = [],
): string {
	// Show exact receipt citations the worker can use without repeating command text or rerunning a recorded check.
	const citesRecord = verdict.reasonCodes.some(
		(code) => code.startsWith("check_") || RECORD_CITATION_REASON_CODES.has(code),
	);
	const recorded =
		receipts.length > 0 && citesRecord
			? [
					"Commands the host recorded. Copy the relevant checks entry, leaving command out. Use its receiptId in requirement evidence if it supports that requirement:",
					...receipts.slice(-12).map(receiptLine),
				]
			: [];
	const repairChanges = verdict.reasonCodes.some(
		(code) => code === "change_not_recorded" || code === "unreported_changes",
	);
	const pathGuidance = changedFiles.length
		? "Copy the listed path into changes.file for the edit you made. Correct the report without repeating that edit."
		: "This attempt has no recorded file changes. Leave changes empty and describe any inspected work or uncertain changes in the summary.";
	return [
		"REPORT REVIEW",
		"The host checked your report against its records and found:",
		...verdict.missing.map((line) => `- ${line}`),
		...(repairChanges && changedFiles.length ? [recordedChangesLine(changedFiles)] : []),
		...(repairChanges ? [pathGuidance] : []),
		...recorded,
		"Run what is missing or correct the report, then submit it again with submit_report. Finished work stays status completed: only submit blocked for something that actually stopped you. If a requirement cannot be met, say so in the report and mark it not_met; that is accepted.",
	].join("\n");
}

function verdict(
	kind: WorkerHostVerdict["verdict"],
	parts: {
		covered?: readonly string[];
		missing?: readonly string[];
		reasonCodes: readonly string[];
		allRequirementsCovered?: boolean;
	},
	now: () => string,
): WorkerHostVerdict {
	return {
		verdict: kind,
		coveredRequirementIds: [...(parts.covered ?? [])],
		...(parts.allRequirementsCovered !== undefined ? { allRequirementsCovered: parts.allRequirementsCovered } : {}),
		// A claim keeps a missing line of at most MAX_WORKER_REPORT_TEXT_CHARS and rejects a longer one, so each is bounded
		// here: a line quotes a path, a list of paths or a worker's note, any of which can reach that bound alone.
		missing: [...(parts.missing ?? [])]
			.slice(0, MAX_WORKER_REPORT_ENTRIES)
			.map((line) => boundedText(line, MAX_WORKER_REPORT_TEXT_CHARS)),
		reasonCodes: [...new Set(parts.reasonCodes)].slice(0, MAX_WORKER_CLAIM_REASON_CODES),
		judgedBy: "code",
		at: now(),
	};
}

/**
 * Check a submitted report against the host's records, in code. Contradicted claims reject; named
 * proof that is missing needs more; otherwise the report is accepted. Nothing here reads the worker's
 * prose: a check passes only if its receipt says so, a changed file only if the host recorded it.
 */
export function judgeSubmittedReport(input: {
	submitted: SubmittedWorkerReport;
	context: WorkerReportContext;
	receipts: readonly WorkerCommandReceipt[];
	changedFiles: readonly string[];
	/** The worker's working directory: a path is the same file whether it was spelled absolute or relative. */
	cwd: string;
	now?: () => string;
}): WorkerHostVerdict {
	const now = input.now ?? (() => new Date().toISOString());
	const { submitted, context } = input;
	if (submitted.status === "blocked" || submitted.blockers.length > 0) {
		return verdict("blocked", { reasonCodes: ["worker_reported_blocker"] }, now);
	}
	const receipts = receiptIndex(input.receipts);
	const spelled = (file: string): string => (isAbsolute(file) ? resolve(file) : resolve(input.cwd, file));
	const changed = new Set(input.changedFiles.map(spelled));
	const contradicted: string[] = [];
	const missing: string[] = [];
	const reasons: string[] = [];

	for (const reported of submitted.report.checks) {
		if (reported.result === "not_run") continue;
		const check = citedByCommand(reported, input.receipts);
		const evidence = resolveCheckEvidence(check, receipts);
		if (!check.receiptId) {
			missing.push(
				`check ${quotedSpan(check.command)} is reported ${check.result} but matches no command the host recorded. If it was a file read or a search, take it out of checks and keep it in the summary; if it was a command, cite the matching receipt below or run it if there is no receipt`,
			);
			reasons.push("check_without_receipt");
		} else if (evidence.kind === "missing") {
			missing.push(
				`check ${quotedSpan(check.command)} cites receipt ${check.receiptId}, which the host has no record of`,
			);
			reasons.push("check_unknown_receipt");
		} else if (evidence.kind === "ambiguous") {
			missing.push(`check ${quotedSpan(check.command)} cites ambiguous receipt ${check.receiptId}`);
			reasons.push("check_ambiguous_receipt");
		} else if (evidence.kind === "unavailable") {
			missing.push(`check ${quotedSpan(check.command)} lacks exact command identity evidence`);
			reasons.push("check_command_unavailable");
		} else if (evidence.kind === "mismatch") {
			contradicted.push(
				`check ${quotedSpan(check.command)} does not match the command in receipt ${check.receiptId}`,
			);
			reasons.push("check_command_mismatch");
		} else if (evidence.kind === "incomplete") {
			missing.push(`check ${quotedSpan(check.command)} has no explicit exit outcome in receipt ${check.receiptId}`);
			reasons.push("check_incomplete_receipt");
		} else if (evidence.kind === "resolved" && evidence.outcome !== check.result) {
			contradicted.push(
				`check ${quotedSpan(check.command)} is reported ${check.result} but receipt ${evidence.receipt.id} shows ${evidence.outcome}`,
			);
			reasons.push("check_contradicted_by_receipt");
		}
	}
	for (const change of submitted.report.changes) {
		if (!changed.has(spelled(change.file))) {
			contradicted.push(`change to ${quotedSpan(change.file)} is reported but the host recorded no change to it`);
			reasons.push("change_not_recorded");
		}
	}
	if (context.writeCapable) {
		const reported = new Set(submitted.report.changes.map((change) => spelled(change.file)));
		const unreported = input.changedFiles.filter((file) => !reported.has(spelled(file)));
		if (unreported.length > 0) {
			missing.push(`changed files with no explanation: ${unreported.slice(0, 12).map(quotedSpan).join(", ")}`);
			reasons.push("unreported_changes");
		}
	}

	// One adjudicated-evidence rule for a requirement: a cited receipt counts only when the host's own record of
	// it shows a pass, and a cited file only when the host recorded that change. The worker's `checks` list plays no
	// part: a command it left out of `checks` is judged here by its receipt all the same.
	const adjudicate = (ref: string): EvidenceAdjudication => {
		if (receipts.has(ref)) {
			const receipt = receipts.get(ref);
			if (!receipt) return { kind: "unknown" };
			const outcome = workerCommandOutcome(receipt);
			return outcome === "passed"
				? { kind: "passed" }
				: outcome === "failed"
					? { kind: "failed", receipt }
					: { kind: "incomplete" };
		}
		return changed.has(spelled(ref)) ? { kind: "passed" } : { kind: "unknown" };
	};
	const entries = new Map(submitted.report.requirements.map((entry) => [entry.id, entry]));
	const covered: string[] = [];
	for (const id of context.requirementIds) {
		const entry = entries.get(id);
		if (!entry) {
			missing.push(`requirement ${id} has no entry`);
			reasons.push("requirement_missing");
		} else if (entry.status === "met") {
			const adjudications = entry.evidence.map((ref) => ({ ref, result: adjudicate(ref) }));
			const failed = adjudications.filter(
				(item): item is { ref: string; result: { kind: "failed"; receipt: WorkerCommandReceipt } } =>
					item.result.kind === "failed",
			);
			if (entry.evidence.length === 0) {
				missing.push(`requirement ${id} is reported met with no evidence`);
				reasons.push("requirement_without_evidence");
			} else if (failed.length > 0) {
				contradicted.push(
					`requirement ${id} is reported met but cites receipt ${failed[0]!.ref} (${quotedSpan(failed[0]!.result.receipt.command)}), which the host recorded as failed`,
				);
				reasons.push("requirement_evidence_failed");
			} else if (adjudications.some((item) => item.result.kind === "passed")) {
				covered.push(id);
			} else if (adjudications.some((item) => item.result.kind === "incomplete")) {
				missing.push(`requirement ${id} cites a receipt with no explicit exit outcome`);
				reasons.push("requirement_evidence_incomplete");
			} else {
				missing.push(
					`requirement ${id} cites evidence the host has no record of: ${entry.evidence.slice(0, 6).map(quotedSpan).join(", ")}`,
				);
				reasons.push("requirement_unknown_evidence");
			}
		} else if (entry.status === "partial" || entry.status === "not_met") {
			missing.push(`requirement ${id} is ${entry.status}${entry.note ? `: ${entry.note}` : ""}`);
			reasons.push(`requirement_${entry.status}`);
		} else if (!entry.note?.trim()) {
			// Not applicable is the worker's own claim and the host cannot check it: it needs a stated reason, and even with
			// one it resolves the requirement without covering it, so no coverage rests on it.
			missing.push(`requirement ${id} is reported not_applicable with no reason`);
			reasons.push("requirement_not_applicable_without_reason");
		}
	}
	const allRequirementsCovered =
		context.requirementIds.length > 0 && context.requirementIds.every((id) => covered.includes(id));
	// An entry for an id the task never declared covers nothing and usually means a mistyped id whose real requirement
	// is also reported missing above: it is named so the worker can correct or remove it. A task with no declared ids
	// has nothing to compare against.
	if (context.requirementIds.length > 0) {
		const unknownIds = [
			...new Set(
				submitted.report.requirements.map((entry) => entry.id).filter((id) => !context.requirementIds.includes(id)),
			),
		];
		if (unknownIds.length > 0) {
			missing.push(
				`requirement ${unknownIds.slice(0, 6).map(quotedSpan).join(", ")} is not one of this task's requirement ids (${context.requirementIds.join(", ")}). Correct the id or remove the entry`,
			);
			reasons.push("requirement_id_unknown");
		}
	}
	if (context.verifier && !submitted.verdict) {
		missing.push("a verifier's report carries a verdict (accepted or rejected)");
		reasons.push("verifier_without_verdict");
	} else if (context.verifier && submitted.reasonCodes.length === 0) {
		// A verdict without a reason code ends the run as an invalid verifier result: the review asks for it while it can be given.
		missing.push("a verifier's report names at least one reason code for its verdict (reasonCodes)");
		reasons.push("verifier_without_reason_codes");
	}

	if (contradicted.length > 0) {
		return verdict(
			"rejected",
			{ covered, missing: [...contradicted, ...missing], reasonCodes: reasons, allRequirementsCovered },
			now,
		);
	}
	if (missing.length > 0) {
		return verdict("needs_more", { covered, missing, reasonCodes: reasons, allRequirementsCovered }, now);
	}
	return verdict("accepted", { covered, reasonCodes: ["report_matches_receipts"], allRequirementsCovered }, now);
}

/**
 * Whether an accepted report may receive the one optional initiative pass: the work is finished and
 * accepted, the host recorded changed files, the worker named a concrete regression risk, nothing
 * remains open, and no verifier, routine run or leader bears the report.
 */
export function reportOffersInitiativePass(input: {
	submitted: SubmittedWorkerReport;
	verdict: WorkerHostVerdict;
	context: WorkerReportContext;
	capabilities: WorkerReportCapabilities;
	changedFiles: readonly string[];
	role?: string;
}): boolean {
	const { submitted, verdict: hostVerdict, context, capabilities, changedFiles, role } = input;
	return (
		hostVerdict.verdict === "accepted" &&
		submitted.status === "completed" &&
		submitted.blockers.length === 0 &&
		submitted.report.remaining.length === 0 &&
		submitted.report.regressions.some((risk) => risk.trim().length > 0) &&
		changedFiles.length > 0 &&
		!context.verifier &&
		role !== "verifier" &&
		!capabilities.progress &&
		!capabilities.leaderActions
	);
}

/**
 * Unique host receipts cited by resolved checks. Keep identity and outcome until the transcript
 * reader reaches each invocation; aggregate counts would duplicate tests and lose execution order.
 */
export function hostVerifiedChecks(claim: {
	readonly report?: WorkerSubmittedReport;
	readonly commandReceipts?: readonly WorkerCommandReceipt[];
}): readonly WorkerCommandReceipt[] | undefined {
	if (!claim.report || !claim.commandReceipts) return undefined;
	const receipts = receiptIndex(claim.commandReceipts);
	const verified: WorkerCommandReceipt[] = [];
	const counted = new Set<string>();
	for (const reported of claim.report.checks) {
		if (reported.result === "not_run") continue;
		const evidence = resolveCheckEvidence(citedByCommand(reported, claim.commandReceipts), receipts);
		if (evidence.kind !== "resolved" || counted.has(evidence.receipt.id)) continue;
		counted.add(evidence.receipt.id);
		verified.push(evidence.receipt);
	}
	return verified.length > 0 ? verified : undefined;
}

/**
 * What System One's claim check reads for a claim: the summary, plus every statement a submitted report
 * makes about its requirements and changes. The check already judges a worker's stated claims against the
 * worker's own tool results; a structured report adds claims it should see, and no second judge is built.
 */
export function workerReportClaimText(claim: {
	readonly summary: string;
	readonly report?: WorkerSubmittedReport;
}): string {
	const report = claim.report;
	if (!report) return claim.summary;
	const lines = [claim.summary];
	for (const requirement of report.requirements) {
		lines.push(
			`Requirement ${requirement.id} is ${requirement.status.replace("_", " ")}${requirement.note ? `: ${requirement.note}` : "."}`,
		);
	}
	for (const change of report.changes) lines.push(`Changed ${quotedSpan(change.file)}: ${change.what}`);
	for (const check of report.checks) {
		if (check.note) lines.push(`Check ${quotedSpan(check.command)} ${check.result.replace("_", " ")}: ${check.note}`);
	}
	return boundedText(lines.join("\n"), 16_000);
}
