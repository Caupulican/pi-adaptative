/**
 * What a released plan step asks the fleet for: the dispatch (header line, task words, input digests, write scope,
 * demand) and its placement. Pure code over the plan record and the projection.
 */

import { fileURLToPath } from "node:url";
import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import { renderTaskBrief } from "../comms/comms-records.ts";
import { computeReviewDeltaFiles } from "../delegation/review-loop.ts";
import { type VerifierSubject, verifierBrief, verifierBriefMinBytes } from "../delegation/verifier-brief.ts";
import { isOutcomeFromNewerBuild } from "../delegation/worker-outcome-contract.ts";
import { describeOutcomeForHandoff } from "../delegation/worker-outcome-words.ts";
import { type FleetDispatch, laneSubtreeId } from "../fleet/fleet-types.ts";
import { conversationTurnOrigin } from "../orchestration/attempt-agent-identity.ts";
import { MAX_ORCHESTRATION_DISPATCH_INSTRUCTIONS_LENGTH } from "../orchestration/contracts.ts";
import { planReviewSubjects, type ReviewSubject } from "../orchestration/plan-review-subjects.ts";
import { planNodeRank } from "../orchestration/plan-step-rank.ts";
import {
	attemptModelBinding,
	type TaskRuntimeProjection,
	type TaskRuntimeState,
} from "../orchestration/task-runtime-state.ts";
import { currentTaskOf } from "../orchestration/task-successor.ts";
import type { Placement } from "../placement/placement-types.ts";
import {
	clipBytes,
	type FindingPair,
	openItemsLine,
	type PacketReport,
	PLAN_INPUT_DIGEST_BYTES,
	planNodePacket,
} from "./plan-evidence.ts";
import {
	isCodeSettledJoin,
	type PlanNodeSpec,
	type PlanRecord,
	type PlanRuntimeState,
	planNodeEdges,
	planNodeOrigin,
} from "./plan-graph.ts";
import { needsOwnWorktree } from "./plan-merge.ts";
import { planTaskChain } from "./plan-reducer.ts";
import { planNodeOutcome } from "./plan-view.ts";

/**
 * The line a step that writes in its own worktree lane is given: the lane is what lands, so its work must be committed there
 * before the step reports (an uncommitted lane is refused by the land gate). The worker commits with git in its shell: the
 * lane is its working directory, and an in-process worker is never given the `worktree_sync` tool.
 */
const LANE_COMMIT_WORDS =
	"Your work is in your own worktree lane, not the shared checkout: your working directory is that lane. Before you report, commit every change there with git: `git add` the files you changed, then `git commit`. The land gate refuses a lane with uncommitted changes.";

/** The root-context excerpt an `annotate` exit bakes into a step's brief. */
export const PLAN_ROOT_EXCERPT_BYTES = 2 * 1024;

type DispatchProjection = Pick<TaskRuntimeProjection, "plans" | "tasks" | "attempts" | "agents">;

/** What a released step's dispatch reads beyond the plan record: the claim reports and a reduce step's reviewed findings. */
export interface PlanDispatchEvidence {
	readonly reportOf: PacketReport;
	/** A reduce step's finding pairs its review read as conflicting: the step is told to resolve them. */
	readonly conflictingFindings: readonly FindingPair[];
	/** A reduce step's finding pairs its review left open: the step is told they may conflict. */
	readonly openFindings: readonly FindingPair[];
}

/** The host header every plan step's task starts with, so lanes and ledgers name plan members without the plan. */
export function planDispatchHeader(planId: string, version: number, nodeId: string): string {
	return `[plan ${planId} v${version} | node ${nodeId} | attempt 1]`;
}

/** The fleet idempotency key of one step's spec version: one release per version. */
export function planReleaseKey(planId: string, nodeId: string, version: number): string {
	return `plan:${planId}:${nodeId}:v${version}`;
}

/**
 * The base placement of a released step (X-18): local by default. `placementFor` (`plan-placement.ts`) chooses a linked
 * machine for a read-only step (a must-pin, a pin to a free candidate, or local room at zero) and replaces this base with
 * its own exit. A pinned step that stays local is recorded as `pin_kept_local`, so the trace shows the pin was considered.
 */
export function decidePlacement(node: PlanNodeSpec): { readonly placement: Placement; readonly exit: string } {
	return { placement: { kind: "local_worker" }, exit: node.pin ? "pin_kept_local" : "local_default" };
}

/** The most changed-file references one predecessor's input line names. */
const PLAN_INPUT_FILES = 8;

function inputDigest(projection: DispatchProjection, plan: PlanRuntimeState, nodeId: string): string {
	const outcome = planNodeOutcome(projection, plan, nodeId);
	if (!outcome) return `Input from step ${nodeId}: no result recorded.`;
	const report = outcome.digestRef ? ` Report: ${outcome.digestRef}` : "";
	const joined = plan.nodes[nodeId]?.join ? ` Combined result: ${plan.nodes[nodeId]?.join?.artifact}` : "";
	// The originals travel as references: a receiving step reads the files and the report, not a retold summary.
	const shownFiles = outcome.changedFiles.slice(0, PLAN_INPUT_FILES);
	const moreFiles = outcome.changedFiles.length - shownFiles.length;
	const files =
		shownFiles.length > 0
			? ` Files it changed: ${shownFiles.join(", ")}${moreFiles > 0 ? `, +${moreFiles} more` : ""}.`
			: "";
	return clipBytes(
		`Input from step ${nodeId}: ${describeOutcomeForHandoff(outcome)}.${report}${joined}${files}`,
		PLAN_INPUT_DIGEST_BYTES,
	);
}

/**
 * What a predecessor left open, as one line (its uncovered requirements and its report's open items). It is its own
 * section, placed before the digests: the instructions are clipped from the tail, so an open item is never the part cut.
 */
function openItemsOf(
	projection: DispatchProjection,
	plan: PlanRuntimeState,
	nodeId: string,
	reportOf: PacketReport,
): string[] {
	const packet = planNodePacket(projection, plan, nodeId, reportOf);
	const line = packet ? openItemsLine(packet) : undefined;
	return line === undefined ? [] : [line];
}

/** One sentence naming finding pairs to a reduce step, or nothing when there are none. */
function findingsSentence(label: string, pairs: readonly FindingPair[]): string {
	if (pairs.length === 0) return "";
	const named = pairs.map((pair) => `${pair.cite}: ${pair.summaryA} / ${pair.summaryB}`).join("; ");
	return ` ${label}: ${clipBytes(named, PLAN_INPUT_DIGEST_BYTES)}.`;
}

function joinTaskWords(node: PlanNodeSpec, evidence: PlanDispatchEvidence): string | undefined {
	const members = node.join?.members.join(", ") ?? "";
	if (node.kind === "reduce") {
		const told =
			findingsSentence("These findings conflict", evidence.conflictingFindings) +
			findingsSentence("Possibly conflicting, not settled", evidence.openFindings);
		// The question keeps its own closing mark, so a question mark is not followed by a full stop.
		const criterion = node.join?.criterion;
		const question = criterion ? ` It answers: ${/[.?!]$/.test(criterion) ? criterion : `${criterion}.`}` : "";
		return `Combine the results of steps ${members} into one answer.${question} Name every place the results disagree and resolve it or say why it stays open.${told}`;
	}
	return undefined;
}

/**
 * The verifier's blocks of a verify step's subjects, in record order: each subject's task as dispatched, its report and the files it
 * changed. The subjects are the step's worker results (`planReviewSubjects`).
 */
function reviewSubjectBlocks(
	projection: DispatchProjection,
	plan: PlanRuntimeState,
	subjects: readonly ReviewSubject[],
): VerifierSubject[] {
	return subjects.map((subject) => {
		const outcome = planNodeOutcome(projection, plan, subject.nodeId);
		return {
			taskId: subject.taskId,
			attemptId: subject.attemptId,
			originalTask: projection.attempts[subject.attemptId]?.dispatch.instructions,
			summary: outcome ? describeOutcomeForHandoff(outcome) : "No result was recorded for this step.",
			artifacts: outcome?.changedFiles ?? [],
		};
	});
}

/** Task ids of the predecessors' accepted work, a display mirror only (the plan record stays the authority). */
function dependencyTaskIds(
	projection: DispatchProjection,
	plan: PlanRuntimeState,
	record: PlanRecord,
	node: PlanNodeSpec,
): string[] {
	const byId = new Map(record.nodes.map((entry) => [entry.id, entry]));
	const taskOf = (id: string): string[] => {
		const predecessor = byId.get(id);
		if (predecessor && isCodeSettledJoin(predecessor.kind)) {
			return (predecessor.join?.members ?? []).flatMap(taskOf);
		}
		const release = plan.nodes[id]?.release;
		return release ? [currentTaskOf(projection, release.taskId)] : [];
	};
	return [...new Set(planNodeEdges(node).flatMap(taskOf))];
}

/**
 * The third party's origin a step's input carries: that of the first attempt, of any task a predecessor's release placed
 * (through each task's successors, and a code-settled join's members for the join), whose conversation carries a third
 * party's words (`conversationTurnOrigin`). The step reads its predecessors' reports, digests and open items, so it carries
 * what they carry, and a step this taint reached passes it on through its own attempt's dispatch.
 */
export function planStepTurnOrigin(
	projection: DispatchProjection,
	plan: PlanRuntimeState,
	record: PlanRecord,
	node: PlanNodeSpec,
): TurnOriginRecord | undefined {
	const byId = new Map(record.nodes.map((entry) => [entry.id, entry]));
	const inputsOf = (id: string): string[] => {
		const predecessor = byId.get(id);
		return predecessor && isCodeSettledJoin(predecessor.kind)
			? (predecessor.join?.members ?? []).flatMap(inputsOf)
			: [id];
	};
	for (const id of planNodeEdges(node).flatMap(inputsOf)) {
		const release = plan.nodes[id]?.release;
		if (!release) continue;
		for (const taskId of planTaskChain(projection, release.taskId)) {
			for (const attemptId of projection.tasks[taskId]?.attemptIds ?? []) {
				const attempt = projection.attempts[attemptId];
				const origin = attempt ? conversationTurnOrigin(projection, attempt) : undefined;
				if (origin?.thirdParty) return origin;
			}
		}
	}
	return undefined;
}

function verifyTaskVerdictStatus(task: TaskRuntimeState | undefined): "succeeded" | "failed" | undefined {
	if (!task) return undefined;
	const outcome = task.outcome;
	if (outcome && !isOutcomeFromNewerBuild(outcome)) {
		if (outcome.status === "succeeded") return "succeeded";
		if (outcome.status === "failed" || outcome.status === "partial" || outcome.status === "blocked") {
			return "failed";
		}
		return undefined;
	}
	if (task.task.status === "completed") return "succeeded";
	if (task.task.status === "failed") return "failed";
	return undefined;
}

function attemptChangedFiles(attempt: DispatchProjection["attempts"][string] | undefined): string[] {
	const artifacts = attempt?.result?.artifacts;
	if (!artifacts?.length) return [];
	return artifacts.flatMap((artifact) => {
		if (!artifact.artifactId.startsWith("changed-file-") && artifact.kind !== "file") return [];
		if (artifact.uri.startsWith("file:")) {
			try {
				return [fileURLToPath(artifact.uri)];
			} catch {
				return [];
			}
		}
		return [artifact.uri];
	});
}

function reviewedFilesForVerifyTask(projection: DispatchProjection, taskId: string): string[] {
	const task = projection.tasks[taskId];
	if (!task) return [];
	// Prefer the frozen host-captured snapshot/scope when present; never overlay mutable subject outcomes onto it.
	const snapshotFiles: string[] = [];
	let hasSnapshot = false;
	for (const attemptId of task.attemptIds) {
		const attempt = projection.attempts[attemptId];
		let fromAttemptEvidence = false;
		for (const ev of attempt?.result?.evidence ?? []) {
			if (!ev.trusted || ev.evidenceId !== "review-subjects-snapshot" || !ev.metadata) continue;
			hasSnapshot = true;
			fromAttemptEvidence = true;
			if (Array.isArray(ev.metadata.reviewedFiles)) {
				for (const item of ev.metadata.reviewedFiles) {
					if (typeof item === "string" && item.length > 0) snapshotFiles.push(item);
				}
			}
		}
		if (!fromAttemptEvidence && attempt?.dispatch.reviewScope) {
			hasSnapshot = true;
			snapshotFiles.push(...attempt.dispatch.reviewScope.reviewedFiles);
		}
	}
	if (hasSnapshot) return [...new Set(snapshotFiles)];

	const files: string[] = [];
	if (task.outcome && !isOutcomeFromNewerBuild(task.outcome)) {
		files.push(...task.outcome.changedFiles);
	}
	const subjectTaskIds = new Set<string>([
		...(task.task.verificationOfTaskId ? [task.task.verificationOfTaskId] : []),
		...task.task.dependsOn,
	]);
	for (const attemptId of task.attemptIds) {
		const attempt = projection.attempts[attemptId];
		for (const ev of attempt?.result?.evidence ?? []) {
			if (!ev.trusted || ev.evidenceId !== "independent-review" || !ev.metadata) continue;
			if (typeof ev.metadata.subjectTaskId === "string") {
				subjectTaskIds.add(ev.metadata.subjectTaskId);
				if (typeof ev.metadata.subjectAttemptId === "string") {
					files.push(...attemptChangedFiles(projection.attempts[ev.metadata.subjectAttemptId]));
				}
			}
		}
	}
	for (const subjectTaskId of subjectTaskIds) {
		const subject = projection.tasks[subjectTaskId];
		if (subject?.outcome && !isOutcomeFromNewerBuild(subject.outcome)) {
			files.push(...subject.outcome.changedFiles);
			continue;
		}
		const latestAttemptId = subject?.attemptIds[subject.attemptIds.length - 1];
		files.push(...attemptChangedFiles(latestAttemptId ? projection.attempts[latestAttemptId] : undefined));
	}
	if (task.task.verificationOfAttemptId) {
		files.push(...attemptChangedFiles(projection.attempts[task.task.verificationOfAttemptId]));
	}
	return [...new Set(files)];
}

function verifyRoundHistory(
	projection: DispatchProjection,
	plan: PlanRuntimeState,
	nodeId: string,
): { readonly round: number; readonly failedRounds: number; readonly previousReviewedFiles: readonly string[] } {
	const origins = [
		...plan.retired.filter((entry) => entry.nodeId === nodeId).map((entry) => entry.taskId),
		...(plan.nodes[nodeId]?.release ? [plan.nodes[nodeId].release.taskId] : []),
	];
	const seen = new Set<string>();
	const settledTaskIds: string[] = [];
	const settledStatuses: Array<"succeeded" | "failed"> = [];
	for (const origin of origins) {
		for (const taskId of planTaskChain(projection, origin)) {
			if (seen.has(taskId)) continue;
			seen.add(taskId);
			const status = verifyTaskVerdictStatus(projection.tasks[taskId]);
			if (status) {
				settledTaskIds.push(taskId);
				settledStatuses.push(status);
			}
		}
	}
	let failedRounds = 0;
	for (let index = settledStatuses.length - 1; index >= 0; index -= 1) {
		if (settledStatuses[index] === "failed") {
			failedRounds += 1;
			continue;
		}
		break;
	}
	let previousReviewedFiles: string[] = [];
	for (let index = settledTaskIds.length - 1; index >= 0; index -= 1) {
		const files = reviewedFilesForVerifyTask(projection, settledTaskIds[index]!);
		if (files.length > 0) {
			previousReviewedFiles = files;
			break;
		}
	}
	return { round: settledStatuses.length + 1, failedRounds, previousReviewedFiles };
}

/**
 * The dispatch of one released step. Its demand's subtree is the one the fleet queues the lane in
 * (`laneSubtreeId`): a plan step's lane carries no parent agent, so it is charged to the session root's subtree. A
 * prepared dispatch and its queued lane must agree, or a subtree-scoped cancel reaches one and misses the other.
 */
export function buildPlanDispatch(
	projection: DispatchProjection,
	plan: PlanRuntimeState,
	record: PlanRecord,
	node: PlanNodeSpec,
	criticalPath: ReadonlySet<string>,
	evidence: PlanDispatchEvidence,
): FleetDispatch {
	const subjects = node.kind === "verify" ? planReviewSubjects(projection, plan, record, node) : [];
	const anchor = subjects[0];
	// Where the anchor's worker worked: the execution directory its contract pins (a worktree lane, or the shared checkout).
	const subjectDirectory = anchor
		? projection.attempts[anchor.attemptId]?.dispatch.executionContract?.worker.authority.cwd
		: undefined;
	const words = joinTaskWords(node, evidence);
	const isolation = needsOwnWorktree(record, node.id) ? "worktree" : "shared";
	// Every released step carries the same head in the same order. The tail is the review's brief (every subject, its report
	// and files, so the predecessors' input digests stay out of it) or, for any other step, the predecessors' input digests.
	const head = [
		planDispatchHeader(record.planId, node.since, node.id),
		`Plan: ${record.title}`,
		`Task: ${node.intent}`,
		...(isolation === "worktree" ? [LANE_COMMIT_WORDS] : []),
		...(words ? [words] : []),
		...(node.brief ? [renderTaskBrief(node.brief)] : []),
		...(node.requirementIds.length > 0 ? [`Requirements this step proves: ${node.requirementIds.join(", ")}`] : []),
		...planNodeEdges(node).flatMap((id) => openItemsOf(projection, plan, id, evidence.reportOf)),
	];
	const subjectBlocks = anchor ? reviewSubjectBlocks(projection, plan, subjects) : [];
	const verifyLoop = anchor ? verifyRoundHistory(projection, plan, node.id) : undefined;
	const currentSubjectArtifacts = [...new Set(subjectBlocks.flatMap((subject) => subject.artifacts))];
	const newlyModifiedFiles =
		verifyLoop && verifyLoop.round > 1
			? computeReviewDeltaFiles(currentSubjectArtifacts, verifyLoop.previousReviewedFiles)
			: undefined;
	const verifyCriteria = node.join?.criterion ? [node.join.criterion] : undefined;
	const verifyDirectiveContext = anchor
		? {
				round: verifyLoop?.round ?? 1,
				failedRounds: verifyLoop?.failedRounds ?? 0,
				...(newlyModifiedFiles && newlyModifiedFiles.length > 0 ? { newlyModifiedFiles } : {}),
			}
		: undefined;
	const rawHeadBytes = Buffer.byteLength(`${head.join("\n\n")}\n\n`, "utf8");
	let effectiveHead = head;
	if (anchor) {
		const minBodyBytes = verifierBriefMinBytes(subjectBlocks, verifyCriteria, verifyDirectiveContext);
		if (rawHeadBytes + minBodyBytes > MAX_ORCHESTRATION_DISPATCH_INSTRUCTIONS_LENGTH) {
			const header = planDispatchHeader(record.planId, node.since, node.id);
			const briefSections = node.brief ? [renderTaskBrief(node.brief)] : [];
			const reqSections =
				node.requirementIds.length > 0 ? [`Requirements this step proves: ${node.requirementIds.join(", ")}`] : [];
			const preservedBytes = Buffer.byteLength(
				`${[header, ...briefSections, ...reqSections].join("\n\n")}\n\n`,
				"utf8",
			);
			const maxHeadBytes = Math.max(0, MAX_ORCHESTRATION_DISPATCH_INSTRUCTIONS_LENGTH - minBodyBytes);
			let budget = Math.max(0, maxHeadBytes - preservedBytes);
			const optionalAfterHeader: string[] = [];
			const addClipped = (section: string) => {
				if (budget <= 5) return;
				const clipped = clipBytes(section, budget - 2);
				if (!clipped) return;
				optionalAfterHeader.push(clipped);
				budget -= Buffer.byteLength(`${clipped}\n\n`, "utf8");
			};
			addClipped(`Task: ${node.intent}`);
			addClipped(`Plan: ${record.title}`);
			if (isolation === "worktree") addClipped(LANE_COMMIT_WORDS);
			if (words) addClipped(words);
			for (const line of planNodeEdges(node).flatMap((id) => openItemsOf(projection, plan, id, evidence.reportOf))) {
				addClipped(line);
			}
			effectiveHead = [header, ...optionalAfterHeader, ...briefSections, ...reqSections];
		}
	}
	const headBytes = Buffer.byteLength(`${effectiveHead.join("\n\n")}\n\n`, "utf8");
	const tail = anchor
		? [
				verifierBrief(subjectBlocks, verifyCriteria, verifyDirectiveContext, {
					maxBytes: Math.max(0, MAX_ORCHESTRATION_DISPATCH_INSTRUCTIONS_LENGTH - headBytes),
				}),
			]
		: planNodeEdges(node).map((id) => inputDigest(projection, plan, id));
	const sections = [...effectiveHead, ...tail];
	const subjectModels = [
		...new Map(
			subjects.flatMap((subject) => {
				const attempt = projection.attempts[subject.attemptId];
				const binding = attempt ? attemptModelBinding(attempt) : undefined;
				return binding
					? ([
							[
								`${binding.provider}/${binding.modelId}`,
								{ provider: binding.provider, modelId: binding.modelId },
							],
						] as const)
					: [];
			}),
		).values(),
	];
	const rank = planNodeRank(node, criticalPath);
	const writeScope = node.kind === "verify" ? [] : node.writeScope;
	const receiptOrigin = planNodeOrigin(record, node);
	const turnOrigin = planStepTurnOrigin(projection, plan, record, node);
	return {
		idempotencyKey: planReleaseKey(record.planId, node.id, node.since),
		demand: {
			nodeId: node.id,
			objectiveId: record.objectiveId,
			subtreeId: laneSubtreeId(undefined),
			priority: rank.priority,
			onCriticalPath: rank.criticalPath,
			writes: writeScope.length > 0,
			heavy: node.effort === "deep",
		},
		instructions: clipBytes(sections.join("\n\n"), MAX_ORCHESTRATION_DISPATCH_INSTRUCTIONS_LENGTH),
		...(node.brief ? { brief: node.brief } : {}),
		writeScope,
		isolation,
		requirementIds: node.requirementIds,
		dependsOnTaskIds: dependencyTaskIds(projection, plan, record, node),
		thinking: node.effort === "deep" ? "raise_one" : "inherit",
		plan: { planId: record.planId, version: node.since, nodeId: node.id },
		...(receiptOrigin ? { receiptOrigin } : {}),
		...(turnOrigin ? { turnOrigin } : {}),
		...(anchor
			? {
					verification: {
						subjectTaskId: anchor.taskId,
						subjectAttemptId: anchor.attemptId,
						...(subjectDirectory ? { directory: subjectDirectory } : {}),
						reviewedSubjectTasks: subjects.map((subject) => ({
							taskId: subject.taskId,
							attemptId: subject.attemptId,
						})),
						reviewedFiles: currentSubjectArtifacts,
						...(subjectModels.length > 0 ? { subjectModels } : {}),
					},
				}
			: {}),
	};
}

/** Build a plan step dispatch, translating RangeError over the 16 KiB floor into an actionable replan reason. */
export function tryBuildPlanDispatch(
	projection: DispatchProjection,
	plan: PlanRuntimeState,
	record: PlanRecord,
	node: PlanNodeSpec,
	criticalPath: ReadonlySet<string>,
	evidence: PlanDispatchEvidence,
): { readonly ok: true; readonly dispatch: FleetDispatch } | { readonly ok: false; readonly reason: string } {
	try {
		return { ok: true, dispatch: buildPlanDispatch(projection, plan, record, node, criticalPath, evidence) };
	} catch (error) {
		if (error instanceof RangeError) {
			return {
				ok: false,
				reason: `step "${node.id}" verify dispatch exceeds ${MAX_ORCHESTRATION_DISPATCH_INSTRUCTIONS_LENGTH} UTF-8 bytes; split verification across fewer steps or shorten brief/question`,
			};
		}
		throw error;
	}
}

function messageText(message: unknown): string | undefined {
	if (!message || typeof message !== "object") return undefined;
	const { role, content } = message as { role?: unknown; content?: unknown };
	if (role !== "user" && role !== "assistant") return undefined;
	if (typeof content === "string") return content.trim() ? `${role}: ${content.trim()}` : undefined;
	if (!Array.isArray(content)) return undefined;
	const text = content
		.flatMap((part) =>
			part && typeof part === "object" && (part as { type?: unknown }).type === "text"
				? [(part as { text?: unknown }).text]
				: [],
		)
		.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
		.join("\n")
		.trim();
	return text ? `${role}: ${text}` : undefined;
}

/**
 * The `annotate` exit's excerpt: the root's last two plain-text user/assistant turns on the current branch, at most
 * 2 KiB, newest last. Tool calls and results are not plain turns and are skipped.
 */
export function rootTurnsExcerpt(entries: readonly unknown[]): string | undefined {
	const turns: string[] = [];
	for (let index = entries.length - 1; index >= 0 && turns.length < 2; index -= 1) {
		const entry = entries[index] as { type?: unknown; message?: unknown } | undefined;
		const text = entry?.type === "message" ? messageText(entry.message) : undefined;
		if (text) turns.unshift(text);
	}
	return turns.length > 0 ? clipBytes(turns.join("\n\n"), PLAN_ROOT_EXCERPT_BYTES) : undefined;
}

/** The root's latest plain-text user turn on the current branch, at most `maxBytes`: the request a plan answers. */
export function lastUserRequest(entries: readonly unknown[], maxBytes: number): string | undefined {
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index] as { type?: unknown; message?: unknown } | undefined;
		const text = entry?.type === "message" ? messageText(entry.message) : undefined;
		if (text?.startsWith("user: ")) return clipBytes(text.slice("user: ".length), maxBytes);
	}
	return undefined;
}
