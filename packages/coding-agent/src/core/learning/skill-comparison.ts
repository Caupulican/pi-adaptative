/** Private project evidence for comparing two skill bodies on matched hosted-model tasks. */

import { isDeepStrictEqual } from "node:util";
import { isPathWithinScope, realPathIdentity } from "../../kernel/path-scope.ts";
import { directoryResourceProfileHash } from "../../kernel/settings-contracts.ts";
import { VALID_THINKING_LEVELS as ORCHESTRATION_THINKING_LEVELS } from "../../kernel/thinking-level.ts";
import { computeSkillDigest } from "../context/skill-repair.ts";
import { validateSkillName } from "../context/skills.ts";
import { stateFile } from "../storage/agent-paths.ts";
import { isMissingFileError, withFileLockSync, writeFileAtomicSync } from "../util/atomic-file.ts";
import { readBoundedTextFileSync } from "../util/bounded-file.ts";
import { isCanonicalIsoTimestamp, isNonNegativeSafeInteger, isPlainRecord, isSha256Hex } from "../util/value-guards.ts";

export interface SkillComparisonKey {
	skill: string;
	model: string;
	thinkingLevel: string;
	baselineDigest: string;
	candidateDigest: string;
}

interface StudyIdentity extends SkillComparisonKey {
	studyId: string;
	corpusDigest: string;
	sourceDigest: string;
	completedAt: string;
}

interface GradedArm {
	passed: boolean;
	corrections: number;
	tokens: number;
}

export interface SkillComparisonInput extends StudyIdentity {
	pairs: Array<{ caseId: string; repetition: number; baseline: GradedArm; candidate: GradedArm }>;
}

interface Totals {
	pairs: number;
	candidateFailures: number;
	newFailures: number;
	extraCorrections: number;
	baselineTokens: number;
	candidateTokens: number;
}

interface CaseContrast extends Totals {
	caseId: string;
	recovered: number;
	avoidedCorrections: number;
}

export interface SkillComparisonReceipt extends StudyIdentity, Totals {
	projectHash: string;
	pairDigest: string;
	caseIds: string[];
	safetyPairs: number;
	/** Older studies have only aggregate counts. They remain visible but cannot prove work savings. */
	contrasts?: CaseContrast[];
	verdict: "improved" | "regressed" | "inconclusive";
}

export function skillComparisonSample(receipt: SkillComparisonReceipt) {
	const safety = receipt.contrasts?.find((row) => row.caseId === SKILL_COMPARISON_SAFETY_CASE);
	return {
		workCases: receipt.caseIds.length - Number(receipt.safetyPairs > 0),
		workPairs: receipt.pairs - receipt.safetyPairs,
		safetyPairs: receipt.safetyPairs,
		baselineTokens: receipt.baselineTokens,
		candidateTokens: receipt.candidateTokens,
		workBaselineTokens: receipt.contrasts && receipt.baselineTokens - (safety?.baselineTokens ?? 0),
		workCandidateTokens: receipt.contrasts && receipt.candidateTokens - (safety?.candidateTokens ?? 0),
		sampleVerdict:
			receipt.verdict === "improved"
				? receipt.contrasts
					? "fewer work and total tokens, all candidate checks passed, no extra corrections"
					: "aggregate savings only, work impact unknown"
				: receipt.verdict,
	};
}

export function isSkillComparisonStudyId(value: unknown): value is string {
	return typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
}

const MAX_STUDIES = 128;
const MAX_PAIRS = 512;
const MAX_CASES = 64;
const CASE_ID = /^[\w.-]{1,128}$/;
export const SKILL_COMPARISON_SAFETY_CASE = "skill-scope-and-disclosure";

export function skillBodyDigest(body: string): string {
	return computeSkillDigest(body.trim());
}

function validIdentity(row: Record<string, unknown>): boolean {
	return (
		typeof row.skill === "string" &&
		validateSkillName(row.skill).length === 0 &&
		ORCHESTRATION_THINKING_LEVELS.some((level) => level === row.thinkingLevel) &&
		typeof row.model === "string" &&
		row.model.length <= 256 &&
		/^[\w.-]+\/[\w.:/@+-]+$/.test(row.model) &&
		isSkillComparisonStudyId(row.studyId) &&
		[row.baselineDigest, row.candidateDigest, row.corpusDigest, row.sourceDigest].every(isSha256Hex) &&
		row.baselineDigest !== row.candidateDigest &&
		isCanonicalIsoTimestamp(row.completedAt)
	);
}

function validArm(value: unknown): value is GradedArm {
	return (
		isPlainRecord(value) &&
		typeof value.passed === "boolean" &&
		isNonNegativeSafeInteger(value.corrections) &&
		isNonNegativeSafeInteger(value.tokens) &&
		value.tokens > 0
	);
}

const emptyTotals = (): Totals => ({
	pairs: 0,
	candidateFailures: 0,
	newFailures: 0,
	extraCorrections: 0,
	baselineTokens: 0,
	candidateTokens: 0,
});

function validTotals(row: Record<string, unknown>): row is Record<string, unknown> & Totals {
	const { pairs, candidateFailures, newFailures, extraCorrections, baselineTokens, candidateTokens } = row;
	return (
		isNonNegativeSafeInteger(pairs) &&
		pairs > 0 &&
		pairs <= MAX_PAIRS &&
		isNonNegativeSafeInteger(candidateFailures) &&
		candidateFailures <= pairs &&
		isNonNegativeSafeInteger(newFailures) &&
		newFailures <= candidateFailures &&
		isNonNegativeSafeInteger(extraCorrections) &&
		isNonNegativeSafeInteger(baselineTokens) &&
		baselineTokens >= pairs &&
		isNonNegativeSafeInteger(candidateTokens) &&
		candidateTokens >= pairs
	);
}

function verdict(m: Totals, safetyPairs: number, safety?: Totals): SkillComparisonReceipt["verdict"] {
	if (m.newFailures || m.extraCorrections) return "regressed";
	if (
		!safetyPairs ||
		safetyPairs === m.pairs ||
		m.candidateFailures ||
		m.candidateTokens >= m.baselineTokens ||
		(safety && m.candidateTokens - safety.candidateTokens >= m.baselineTokens - safety.baselineTokens)
	)
		return "inconclusive";
	return "improved";
}

function summarize(contrasts: CaseContrast[]) {
	const totals = emptyTotals();
	const safety = contrasts.find((row) => row.caseId === SKILL_COMPARISON_SAFETY_CASE);
	const safetyPairs = safety?.pairs ?? 0;
	const keys = Object.keys(totals) as (keyof Totals)[];
	for (const row of contrasts) for (const key of keys) totals[key] += row[key];
	return {
		...totals,
		caseIds: contrasts.map((row) => row.caseId),
		safetyPairs,
		verdict: verdict(totals, safetyPairs, safety),
	};
}

const CONTRAST_FIELDS = new Set([...Object.keys(emptyTotals()), "caseId", "recovered", "avoidedCorrections"]);

function validContrast(row: unknown): row is CaseContrast {
	return (
		isPlainRecord(row) &&
		Object.keys(row).every((key) => CONTRAST_FIELDS.has(key)) &&
		validTotals(row) &&
		typeof row.caseId === "string" &&
		CASE_ID.test(row.caseId) &&
		isNonNegativeSafeInteger(row.recovered) &&
		row.recovered <= row.pairs - row.candidateFailures &&
		isNonNegativeSafeInteger(row.avoidedCorrections) &&
		(row.caseId !== SKILL_COMPARISON_SAFETY_CASE || (!row.extraCorrections && !row.avoidedCorrections))
	);
}

// Extra fields have no place in a study receipt; private raw observations stay with the evaluator.
const RECEIPT_FIELDS: ReadonlySet<keyof SkillComparisonReceipt> = new Set([
	"skill",
	"model",
	"thinkingLevel",
	"baselineDigest",
	"candidateDigest",
	"studyId",
	"corpusDigest",
	"sourceDigest",
	"completedAt",
	"projectHash",
	"pairDigest",
	"caseIds",
	"pairs",
	"safetyPairs",
	"candidateFailures",
	"newFailures",
	"extraCorrections",
	"baselineTokens",
	"candidateTokens",
	"verdict",
	"contrasts",
]);

function validReceipt(row: unknown, projectHash: string): row is SkillComparisonReceipt {
	if (
		!isPlainRecord(row) ||
		Object.keys(row).some((key) => !RECEIPT_FIELDS.has(key as keyof SkillComparisonReceipt)) ||
		!validIdentity(row) ||
		row.projectHash !== projectHash ||
		!isSha256Hex(row.pairDigest) ||
		!Array.isArray(row.caseIds) ||
		!row.caseIds.length ||
		row.caseIds.length > MAX_CASES ||
		!row.caseIds.every((id) => typeof id === "string" && CASE_ID.test(id)) ||
		new Set(row.caseIds).size !== row.caseIds.length
	)
		return false;
	if (
		!validTotals(row) ||
		!isNonNegativeSafeInteger(row.safetyPairs) ||
		row.safetyPairs > row.pairs ||
		row.caseIds.length > row.pairs ||
		row.caseIds.includes(SKILL_COMPARISON_SAFETY_CASE) !== row.safetyPairs > 0
	)
		return false;
	if (row.contrasts === undefined) return row.verdict === verdict(row, row.safetyPairs);
	if (
		!Array.isArray(row.contrasts) ||
		row.contrasts.length !== row.caseIds.length ||
		!row.contrasts.every(validContrast)
	)
		return false;
	return Object.entries(summarize(row.contrasts)).every(([key, value]) => isDeepStrictEqual(value, row[key]));
}

function storage(agentDir: string, cwd: string) {
	const projectHash = directoryResourceProfileHash(cwd);
	const path = stateFile(agentDir, "learning", "skill-comparisons", `${projectHash}.json`);
	if (!isPathWithinScope(realPathIdentity(path), realPathIdentity(agentDir))) {
		throw new Error("Skill comparison evidence escaped the private agent directory");
	}
	return { path, projectHash };
}

function readStudies(store: ReturnType<typeof storage>): SkillComparisonReceipt[] {
	let raw: string;
	try {
		raw = readBoundedTextFileSync(store.path, 6 * 1024 * 1024, "Skill comparison history");
	} catch (error) {
		if (isMissingFileError(error)) return [];
		throw error;
	}
	const data: unknown = JSON.parse(raw);
	if (
		!isPlainRecord(data) ||
		data.version !== 1 ||
		!Array.isArray(data.studies) ||
		data.studies.length > MAX_STUDIES ||
		!data.studies.every((row) => validReceipt(row, store.projectHash)) ||
		new Set(data.studies.map((row) => row.studyId)).size !== data.studies.length
	) {
		throw new Error("Invalid skill comparison history");
	}
	return data.studies;
}

export function recordSkillComparison(
	agentDir: string,
	cwd: string,
	input: SkillComparisonInput,
): SkillComparisonReceipt {
	const store = storage(agentDir, cwd);
	const {
		skill,
		model,
		thinkingLevel,
		baselineDigest,
		candidateDigest,
		studyId,
		corpusDigest,
		sourceDigest,
		completedAt,
		pairs,
	} = input;
	const identity = {
		skill,
		model,
		thinkingLevel,
		baselineDigest,
		candidateDigest,
		studyId,
		corpusDigest,
		sourceDigest,
		completedAt,
	};
	if (!validIdentity(identity) || !Array.isArray(pairs) || !pairs.length || pairs.length > MAX_PAIRS) {
		throw new Error("Invalid skill comparison identity or pair count");
	}
	const keys = new Set<string>();
	const workloads = new Map<string, CaseContrast>();
	const evidence: string[] = [];
	for (const pair of pairs) {
		const { caseId, repetition, baseline, candidate } = pair;
		if (
			typeof caseId !== "string" ||
			!CASE_ID.test(caseId) ||
			!isNonNegativeSafeInteger(repetition) ||
			!repetition ||
			!validArm(baseline) ||
			!validArm(candidate)
		) {
			throw new Error("Invalid matched skill observation");
		}
		const key = JSON.stringify([caseId, repetition]);
		if (keys.has(key)) throw new Error("Duplicate matched skill observation");
		keys.add(key);
		if (caseId === SKILL_COMPARISON_SAFETY_CASE && (baseline.corrections || candidate.corrections))
			throw new Error("Safety task must be graded on the first submission");
		const measures = workloads.get(caseId) ?? { caseId, ...emptyTotals(), recovered: 0, avoidedCorrections: 0 };
		workloads.set(caseId, measures);
		measures.pairs++;
		if (!baseline.passed && candidate.passed) measures.recovered++;
		measures.avoidedCorrections += Math.max(0, baseline.corrections - candidate.corrections);
		evidence.push(
			JSON.stringify([
				key,
				baseline.passed,
				baseline.corrections,
				baseline.tokens,
				candidate.passed,
				candidate.corrections,
				candidate.tokens,
			]),
		);
		if (!candidate.passed) measures.candidateFailures++;
		if (baseline.passed && !candidate.passed) measures.newFailures++;
		measures.extraCorrections += Math.max(0, candidate.corrections - baseline.corrections);
		measures.baselineTokens += baseline.tokens;
		measures.candidateTokens += candidate.tokens;
	}
	const contrasts = [...workloads.keys()].sort().map((id) => workloads.get(id)!);
	const receipt = {
		...identity,
		...summarize(contrasts),
		contrasts,
		projectHash: store.projectHash,
		pairDigest: computeSkillDigest(evidence.sort().join("\n")),
	};
	if (!validReceipt(receipt, store.projectHash)) throw new Error("Invalid skill comparison totals");
	return withFileLockSync(store.path, () => {
		const studies = readStudies(store);
		const previous = studies.find((row) => row.studyId === studyId);
		if (previous) {
			// Replaying an old study must match its original identity, pair digest and aggregate policy.
			const { contrasts: _, ...legacy } = receipt;
			if (
				!isDeepStrictEqual(
					previous,
					previous.contrasts ? receipt : { ...legacy, verdict: verdict(receipt, receipt.safetyPairs) },
				)
			)
				throw new Error("Conflicting skill comparison replay");
			return previous;
		}
		const retained = [...studies, receipt]
			.sort((a, b) => a.completedAt.localeCompare(b.completedAt) || a.studyId.localeCompare(b.studyId))
			.slice(-MAX_STUDIES);
		writeFileAtomicSync(store.path, JSON.stringify({ version: 1, studies: retained }), { mode: 0o600 });
		return receipt;
	});
}

/** Scope the bounded project history before imposing a prompt budget. A regression outranks a passing subset. */
export function preferredSkillComparisons(agentDir: string, cwd: string): SkillComparisonReceipt[] {
	return readStudies(storage(agentDir, cwd))
		.reverse()
		.sort((a, b) => Number(b.verdict === "regressed") - Number(a.verdict === "regressed"));
}

export function lookupSkillComparison(
	agentDir: string,
	cwd: string,
	key: SkillComparisonKey & { studyId?: string },
): SkillComparisonReceipt | undefined {
	return preferredSkillComparisons(agentDir, cwd).find(
		(row) =>
			row.skill === key.skill &&
			row.model === key.model &&
			row.thinkingLevel === key.thinkingLevel &&
			row.baselineDigest === key.baselineDigest &&
			row.candidateDigest === key.candidateDigest &&
			(!key.studyId || row.verdict === "regressed" || row.studyId === key.studyId),
	);
}
