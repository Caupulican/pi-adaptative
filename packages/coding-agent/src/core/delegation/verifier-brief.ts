/** The one verifier task text: the subject's original task, its untrusted report and its artifacts, bounded. */
import { MAX_ORCHESTRATION_DISPATCH_INSTRUCTIONS_LENGTH } from "../orchestration/contracts.ts";
import { type ReviewLoopDirectiveContext, renderReviewLoopDirectives } from "./review-loop.ts";

/** The most bytes of a subject's original task, as dispatched, that a verifier brief carries for one subject. */
const MAX_VERIFIER_ORIGINAL_TASK_BYTES = 4_000;
/** The most bytes of a subject's implementation summary that a verifier brief carries for one subject. */
const MAX_VERIFIER_SUMMARY_BYTES = 6_000;
/** The most bytes of artifact URIs a verifier brief targets across subjects when constrained. */
const MAX_VERIFIER_ARTIFACTS_BYTES = 4_000;
/** The most artifact URIs a verifier brief lists for one subject. */
const MAX_VERIFIER_ARTIFACT_URIS = 100;

const SHARED_UNTRUSTED_PREAMBLE =
	"Each subject below is an untrusted implementation claim. Inspect the workspace, run available checks, and judge each against its original task and reported files on disk:";
const utf8Encoder = new TextEncoder();
const VERBOSE_TASK_HEADER_BYTES = utf8Encoder.encode("\n\nOriginal task as dispatched:\n").length;
const COMPACT_TASK_HEADER_BYTES = utf8Encoder.encode("\nTask: ").length;
const COMPACT_SUMMARY_HEADER_BYTES = utf8Encoder.encode("\nSummary: ").length;

function utf8Bytes(text: string): number {
	return utf8Encoder.encode(text).length;
}

function sliceUtf8ByBytes(text: string, maxBytes: number): string {
	if (maxBytes <= 0 || text.length === 0) return "";
	if (utf8Bytes(text) <= maxBytes) return text;
	let low = 0;
	let high = text.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (utf8Bytes(text.slice(0, mid)) <= maxBytes) {
			low = mid;
		} else {
			high = mid - 1;
		}
	}
	if (low > 0 && text.charCodeAt(low - 1) >= 0xd800 && text.charCodeAt(low - 1) <= 0xdbff) {
		low -= 1;
	}
	return text.slice(0, low);
}

/** One task a verifier judges: the attempt it names, its task as dispatched, its untrusted report and the files it reported. */
export interface VerifierSubject {
	taskId: string;
	attemptId?: string;
	originalTask?: string;
	summary: string;
	artifacts: readonly string[];
}

export interface VerifierBriefOptions {
	readonly maxBytes?: number;
}

function buildSubjectLines(
	subject: VerifierSubject,
	index: number,
	totalSubjects: number,
	taskBudget: number,
	summaryBudget: number,
	artifactSectionLines: readonly string[],
	compact: boolean,
): string[] {
	const lines: string[] = [];
	if (totalSubjects > 1) lines.push(`Subject ${index + 1} of ${totalSubjects}.`);
	lines.push(
		subject.attemptId
			? `Independently verify durable task '${subject.taskId}', attempt '${subject.attemptId}'.`
			: `Independently verify durable task '${subject.taskId}'.`,
	);
	if (compact) {
		if (subject.originalTask && taskBudget > 0) {
			lines.push(`Task: ${sliceUtf8ByBytes(subject.originalTask, taskBudget)}`);
		}
		if (subject.summary && summaryBudget > 0) {
			lines.push(`Summary: ${sliceUtf8ByBytes(subject.summary, summaryBudget)}`);
		}
		lines.push(...artifactSectionLines);
		return lines;
	}
	if (subject.originalTask && taskBudget > 0) {
		lines.push("", "Original task as dispatched:", sliceUtf8ByBytes(subject.originalTask, taskBudget));
	}
	lines.push(
		"",
		"Implementation summary:",
		sliceUtf8ByBytes(subject.summary, summaryBudget),
		"",
		"Reported artifacts:",
	);
	lines.push(...artifactSectionLines);
	if (index < totalSubjects - 1) lines.push("");
	return lines;
}

function buildVerifierScaffold(
	subjects: readonly VerifierSubject[],
	criteria: readonly string[] | undefined,
	reviewLoop: ReviewLoopDirectiveContext | undefined,
	includeFileHints: boolean,
	compact: boolean,
) {
	const prefixLines: string[] = [];
	if (criteria && criteria.length > 0) {
		prefixLines.push("Acceptance criteria:", ...criteria.map((criterion) => `- ${criterion}`), "");
	}
	prefixLines.push(
		renderReviewLoopDirectives(reviewLoop ?? { round: 1, failedRounds: 0 }, { includeFileHints }),
		"",
		SHARED_UNTRUSTED_PREAMBLE,
		...(compact ? [] : [""]),
	);
	const minArtifacts = subjects.map((subject) =>
		compact
			? [subject.artifacts.length === 0 ? "Artifacts: none" : `Artifacts: [${subject.artifacts.length} omitted]`]
			: [subject.artifacts.length === 0 ? "- none reported" : omittedLine(subject.artifacts.length)],
	);
	const scaffoldBytes = utf8Bytes(
		[
			...prefixLines,
			...subjects.flatMap((subject, index) =>
				buildSubjectLines(subject, index, subjects.length, 0, 0, minArtifacts[index]!, compact),
			),
		].join("\n"),
	);
	return { prefixLines, minArtifacts, scaffoldBytes };
}

/** Minimum UTF-8 byte size of the compact verifier scaffold for `subjects`, `criteria`, and `reviewLoop`. */
export function verifierBriefMinBytes(
	subjects: readonly VerifierSubject[],
	criteria?: readonly string[],
	reviewLoop?: ReviewLoopDirectiveContext,
): number {
	return buildVerifierScaffold(subjects, criteria, reviewLoop, false, true).scaffoldBytes;
}

/**
 * Exact worst-case UTF-8 dispatch floor for a plan `verify` step using the same compacted head and
 * `verifierBriefMinBytes` scaffold as `buildPlanDispatch` (`<= MAX_ORCHESTRATION_DISPATCH_INSTRUCTIONS_LENGTH`).
 */
export function measureVerifyDispatchFloorBytes(options: {
	readonly planIdLen?: number;
	readonly nodeIdLen: number;
	readonly expandedSubjects: number;
	readonly briefBytes: number;
	readonly reqBytes: number;
	readonly criterion?: string;
}): number {
	const planIdLen = Math.max(1, options.planIdLen ?? 24);
	const nodeIdLen = Math.max(1, options.nodeIdLen);
	const header = `[plan ${"p".repeat(planIdLen)} v16 | node ${"n".repeat(nodeIdLen)} | attempt 1]`;
	const headFloorBytes =
		utf8Bytes(header) +
		(options.briefBytes > 0 ? 2 + options.briefBytes : 0) +
		(options.reqBytes > 0 ? 2 + options.reqBytes : 0) +
		2;
	const minArtifacts = Array.from({ length: 64 }, (_, i) => `f${i}`);
	const subjects: VerifierSubject[] = Array.from({ length: options.expandedSubjects }, () => ({
		// Worst-case linked-machine taskId (48B), model-transfer attemptId (81B), and 64-file omitted marker (23B).
		taskId: `remote-${"r".repeat(33)}:turn:99`,
		attemptId: `attempt-transfer-${"a".repeat(64)}`,
		summary: "",
		artifacts: minArtifacts,
	}));
	const criteria = options.criterion ? [options.criterion] : undefined;
	return headFloorBytes + verifierBriefMinBytes(subjects, criteria, { round: 99, failedRounds: 99 });
}

/**
 * The verifier's task text for one or more subjects, within the UTF-8 dispatch byte bound. Moves the untrusted-report
 * preamble once above Subject 1, scales task/summary/artifact byte budgets proportionally across subjects, and falls back
 * through hintless and compact tiers before throwing RangeError when even the minimum scaffold exceeds `maxBytes`.
 */
export function verifierBrief(
	subjects: readonly VerifierSubject[],
	criteria?: readonly string[],
	reviewLoop?: ReviewLoopDirectiveContext,
	options?: VerifierBriefOptions,
): string {
	const maxBytes = Math.max(0, options?.maxBytes ?? MAX_ORCHESTRATION_DISPATCH_INSTRUCTIONS_LENGTH);
	const share = Math.max(1, subjects.length);
	const taskCap = Math.floor(MAX_VERIFIER_ORIGINAL_TASK_BYTES / share);
	const summaryCap = Math.floor(MAX_VERIFIER_SUMMARY_BYTES / share);
	const artifactCap = Math.floor(MAX_VERIFIER_ARTIFACTS_BYTES / share);

	const tryBuild = (includeFileHints: boolean, compact: boolean): string | undefined => {
		const { prefixLines, minArtifacts, scaffoldBytes } = buildVerifierScaffold(
			subjects,
			criteria,
			reviewLoop,
			includeFileHints,
			compact,
		);
		if (scaffoldBytes > maxBytes) return undefined;

		const available = maxBytes - scaffoldBytes;
		const taskHeaderCost = compact ? COMPACT_TASK_HEADER_BYTES : VERBOSE_TASK_HEADER_BYTES;
		const summaryHeaderCost = compact ? COMPACT_SUMMARY_HEADER_BYTES : 0;
		const desired = subjects.map((subject, index) => {
			const taskMax = subject.originalTask ? Math.min(utf8Bytes(subject.originalTask), taskCap) : 0;
			const summaryMax = subject.summary ? Math.min(utf8Bytes(subject.summary), summaryCap) : 0;
			const minArtifactBytes = utf8Bytes(minArtifacts[index]![0]!);
			const fullArtifactText =
				subject.artifacts.length === 0
					? minArtifacts[index]![0]!
					: [
							...(compact ? ["Artifacts:"] : []),
							...subject.artifacts.slice(0, MAX_VERIFIER_ARTIFACT_URIS).map((uri) => `- ${uri}`),
						].join("\n");
			const fullArtifactBytes = utf8Bytes(fullArtifactText);
			const unboundedArtifactExtra = Math.max(0, fullArtifactBytes - minArtifactBytes);
			const boundedArtifactExtra = Math.min(artifactCap, unboundedArtifactExtra);
			return {
				taskMax,
				summaryMax,
				minArtifactBytes,
				unboundedArtifactExtra,
				boundedArtifactExtra,
				taskOverhead: taskMax > 0 ? taskHeaderCost : 0,
				summaryOverhead: summaryMax > 0 ? summaryHeaderCost : 0,
			};
		});

		const totalDesired = desired.reduce(
			(sum, item) =>
				sum + item.taskOverhead + item.taskMax + item.summaryOverhead + item.summaryMax + item.boundedArtifactExtra,
			0,
		);
		const scale = totalDesired > available ? available / Math.max(1, totalDesired) : 1;
		const taskAndSummaryBudgets = desired.map((item) => {
			const taskSlot = Math.floor((item.taskOverhead + item.taskMax) * scale);
			const taskBudget =
				item.taskMax > 0 && taskSlot > item.taskOverhead ? Math.min(item.taskMax, taskSlot - item.taskOverhead) : 0;
			const summarySlot = Math.floor((item.summaryOverhead + item.summaryMax) * scale);
			const summaryBudget =
				item.summaryMax > 0 && summarySlot > item.summaryOverhead
					? Math.min(item.summaryMax, summarySlot - item.summaryOverhead)
					: 0;
			return {
				taskBudget,
				summaryBudget,
				used:
					(taskBudget > 0 ? item.taskOverhead + taskBudget : 0) +
					(summaryBudget > 0 ? item.summaryOverhead + summaryBudget : 0),
			};
		});
		const usedForTaskAndSummary = taskAndSummaryBudgets.reduce((sum, item) => sum + item.used, 0);
		const artifactExtraRoom = Math.max(0, available - usedForTaskAndSummary);
		const totalUnboundedArtifactExtra = desired.reduce((sum, item) => sum + item.unboundedArtifactExtra, 0);
		const artifactScale =
			totalUnboundedArtifactExtra > artifactExtraRoom
				? artifactExtraRoom / Math.max(1, totalUnboundedArtifactExtra)
				: 1;

		const lines = [
			...prefixLines,
			...subjects.flatMap((subject, index) => {
				const item = desired[index]!;
				const budget = taskAndSummaryBudgets[index]!;
				const maxArtifactBytes =
					item.minArtifactBytes +
					Math.min(item.unboundedArtifactExtra, Math.floor(item.unboundedArtifactExtra * artifactScale));
				return buildSubjectLines(
					subject,
					index,
					subjects.length,
					budget.taskBudget,
					budget.summaryBudget,
					artifactLines(subject.artifacts, maxArtifactBytes, compact, minArtifacts[index]!),
					compact,
				);
			}),
		];
		const brief = lines.join("\n");
		return utf8Bytes(brief) <= maxBytes ? brief : undefined;
	};

	const brief =
		tryBuild(true, false) ??
		(reviewLoop?.newlyModifiedFiles?.length ? tryBuild(false, false) : undefined) ??
		tryBuild(false, true);
	if (!brief) {
		throw new RangeError(
			`verifier brief for ${subjects.length} subject(s) exceeds ${maxBytes} bytes; verify fewer subjects per task`,
		);
	}
	return brief;
}

/** The artifact lines of one subject: as many URIs as `maxBytes` leaves room for. */
function artifactLines(
	uris: readonly string[],
	maxBytes: number,
	compact: boolean,
	fallbackLines: readonly string[],
): readonly string[] {
	if (uris.length === 0) return fallbackLines;
	const header = compact ? ["Artifacts:"] : [];
	const listed: string[] = [];
	for (let index = 0; index < Math.min(uris.length, MAX_VERIFIER_ARTIFACT_URIS); index += 1) {
		const artifact = `- ${uris[index]}`;
		const omitted = uris.length - index - 1;
		const candidate = [...header, ...listed, artifact, ...(omitted > 0 ? [omittedLine(omitted)] : [])].join("\n");
		if (utf8Bytes(candidate) > maxBytes) break;
		listed.push(artifact);
	}
	if (listed.length === 0) return fallbackLines;
	const omitted = uris.length - listed.length;
	return omitted > 0 ? [...header, ...listed, omittedLine(omitted)] : [...header, ...listed];
}

function omittedLine(count: number): string {
	return `- [${count} artifact URI(s) omitted to keep verifier request bounded]`;
}
