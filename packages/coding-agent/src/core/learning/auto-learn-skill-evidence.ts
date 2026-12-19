/** Preparation and exact private evidence requirements for automatic skill body revisions. */
import { accessSync, constants, realpathSync } from "node:fs";
import { join } from "node:path";
import { isPathWithinScope } from "../../kernel/path-scope.ts";
import { isValidThinkingLevel } from "../../kernel/thinking-level.ts";
import { boundedRedactedDiagnosticText, cleanRedactBound } from "../security/secret-text.ts";
import { wrapUntrustedText } from "../security/untrusted-boundary.ts";
import { getDirectoryResourceProfileInfo } from "../settings/settings-rules.ts";
import type { SkillInspectResult, SkillInspectSuccess } from "../skill-repair.ts";
import { CONFIG_DIR_NAME } from "../storage/runtime-config.ts";
import { isPlainRecord, isSha256Hex } from "../util/value-guards.ts";
import type { AutoLearnHandoffStore } from "./auto-learn-handoff-store.ts";
import type { AutoLearnHandoffRecord, AutoLearnProposalSet } from "./auto-learn-proposals.ts";
import {
	isSkillComparisonStudyId,
	lookupSkillComparison,
	preferredSkillComparisons,
	skillBodyDigest,
	skillComparisonSample,
} from "./skill-comparison.ts";

export interface AutoLearnSkillContext {
	agentDir: string;
	cwd: string;
	model: string;
	thinkingLevel: string;
}

export function activeAutoLearnSkillContext(
	agentDir: string,
	cwd: string,
	model: { provider: string; id: string } | undefined,
	thinkingLevel: string,
): AutoLearnSkillContext | undefined {
	return model ? { agentDir, cwd, model: `${model.provider}/${model.id}`, thinkingLevel } : undefined;
}

export interface AutoLearnSkillEvidence {
	projectHash: string;
	model: string;
	/** Missing on legacy handoffs, which cannot authorize measured pruning. */
	thinkingLevel?: string;
	baselineDigest: string;
	candidateDigest: string;
	baselineVersion: string;
	preparedAt?: "learner_launch" | "application_review";
	/** The host supplied competing alternatives or prior experiments. Neither certifies a new body. */
	comparisonRequired?: true;
	studyId?: string;
}

export function isAutoLearnSkillEvidence(value: unknown): value is AutoLearnSkillEvidence {
	if (!isPlainRecord(value)) return false;
	return (
		typeof value.projectHash === "string" &&
		/^[a-f0-9]{16}$/.test(value.projectHash) &&
		typeof value.model === "string" &&
		value.model.length > 0 &&
		value.model.length <= 256 &&
		(value.comparisonRequired === undefined || value.comparisonRequired === true) &&
		(value.thinkingLevel === undefined || isValidThinkingLevel(value.thinkingLevel)) &&
		typeof value.baselineVersion === "string" &&
		value.baselineVersion.length > 0 &&
		value.baselineVersion.length <= 256 &&
		(value.preparedAt === undefined ||
			value.preparedAt === "learner_launch" ||
			value.preparedAt === "application_review") &&
		[value.baselineDigest, value.candidateDigest].every(isSha256Hex) &&
		(value.studyId === undefined || isSkillComparisonStudyId(value.studyId))
	);
}

export function prepareAutoLearnSkillEvidence(
	context: AutoLearnSkillContext,
	baseline: SkillInspectSuccess,
	candidate: string,
): AutoLearnSkillEvidence {
	return {
		projectHash: getDirectoryResourceProfileInfo(context.cwd, context.agentDir).hash,
		model: context.model,
		thinkingLevel: context.thinkingLevel,
		baselineDigest: skillBodyDigest(baseline.body),
		candidateDigest: skillBodyDigest(candidate),
		baselineVersion: baseline.version,
		preparedAt: "application_review",
	};
}

function sameBaseline(a: AutoLearnSkillBaselines[string], b: AutoLearnSkillBaselines[string]): boolean {
	return (
		a.projectHash === b.projectHash &&
		a.model === b.model &&
		a.thinkingLevel === b.thinkingLevel &&
		a.baselineDigest === b.baselineDigest &&
		a.baselineVersion === b.baselineVersion
	);
}

/** A body comparison cannot authorize changes to triggers or a skill shared with other projects. */
export function evaluateAutoLearnSkillEvidence(
	context: AutoLearnSkillContext | undefined,
	baseline: SkillInspectSuccess,
	candidate: { body: string; description?: string; skillEvidence?: AutoLearnSkillEvidence },
	reviewedSkillComparison = false,
	competing = false,
): { evidence?: AutoLearnSkillEvidence; hold?: string; canonicalFile?: string } {
	const shorter = Buffer.byteLength(candidate.body.trim()) < Buffer.byteLength(baseline.body.trim());
	if (!context)
		return competing || candidate.skillEvidence || shorter ? { hold: "skill_comparison_scope_unavailable" } : {};
	const current = prepareAutoLearnSkillEvidence(context, baseline, candidate.body);
	const prepared = candidate.skillEvidence;
	if (prepared && (!sameBaseline(prepared, current) || prepared.candidateDigest !== current.candidateDigest))
		return { evidence: prepared, hold: "stale_source" };
	current.preparedAt = prepared?.preparedAt ?? "application_review";
	// The prompt is a sample. Exact evidence still counts when it arrived later or was omitted.
	let receipt: ReturnType<typeof lookupSkillComparison>;
	try {
		receipt = lookupSkillComparison(context.agentDir, context.cwd, {
			skill: baseline.name,
			model: context.model,
			thinkingLevel: context.thinkingLevel,
			baselineDigest: current.baselineDigest,
			candidateDigest: current.candidateDigest,
			studyId: reviewedSkillComparison ? prepared?.studyId : undefined,
		});
	} catch {
		return { evidence: current, hold: "skill_comparison_unavailable" };
	}
	if (receipt || competing || prepared?.comparisonRequired || prepared?.studyId) current.comparisonRequired = true;
	if (!current.comparisonRequired && !shorter) return { evidence: current };
	if (candidate.description !== undefined && candidate.description.trim() !== baseline.description.trim())
		return { evidence: current, hold: "skill_comparison_description_changed" };
	let canonicalFile: string;
	try {
		// The loader's project default is relative to cwd, including a nested working directory.
		const project = realpathSync(context.cwd);
		const lexicalRoot = join(context.cwd, CONFIG_DIR_NAME, "skills");
		const root = realpathSync(lexicalRoot);
		const file = realpathSync(baseline.filePath);
		canonicalFile = file;
		if (
			!isPathWithinScope(root, project) ||
			!isPathWithinScope(file, root) ||
			!isPathWithinScope(baseline.filePath, lexicalRoot)
		)
			return { evidence: current, hold: "skill_comparison_project_scope" };
		accessSync(file, constants.W_OK);
	} catch {
		return { evidence: current, hold: "skill_comparison_project_scope" };
	}
	if (!receipt) return { evidence: current, hold: "skill_comparison_required" };
	const evidence = { ...current, studyId: receipt.studyId };
	if (receipt.verdict !== "improved") return { evidence, hold: `skill_comparison_${receipt.verdict}` };
	if (!receipt.contrasts) return { evidence, hold: "skill_comparison_required" };
	return reviewedSkillComparison && prepared?.studyId === receipt.studyId
		? { evidence, canonicalFile }
		: { evidence, hold: "skill_comparison_review" };
}

export type AutoLearnSkillBaselines = Record<string, Omit<AutoLearnSkillEvidence, "candidateDigest">>;
export const MAX_AUTO_LEARN_SKILL_BASELINES = 24;

export function isAutoLearnSkillBaselines(value: unknown): value is AutoLearnSkillBaselines {
	return (
		isPlainRecord(value) &&
		Object.keys(value).length <= MAX_AUTO_LEARN_SKILL_BASELINES &&
		Object.values(value).every(
			(baseline) =>
				isPlainRecord(baseline) &&
				isAutoLearnSkillEvidence({ ...baseline, candidateDigest: baseline.baselineDigest }),
		)
	);
}

function captureAutoLearnSkillBaselines(
	context: AutoLearnSkillContext | undefined,
	vault: { getLoadedSkillNames(): readonly string[]; inspect(name: string): SkillInspectResult },
): AutoLearnSkillBaselines {
	const baselines: AutoLearnSkillBaselines = Object.create(null);
	if (!context) return baselines;
	for (const name of vault.getLoadedSkillNames().slice(-MAX_AUTO_LEARN_SKILL_BASELINES)) {
		const inspected = vault.inspect(name);
		if (!inspected.ok) continue;
		const { candidateDigest: _candidate, ...baseline } = prepareAutoLearnSkillEvidence(
			context,
			inspected,
			inspected.body,
		);
		baselines[name] = { ...baseline, preparedAt: "learner_launch" };
	}
	return baselines;
}

/** Host-captured launch baselines take precedence over learner-authored freshness claims. */
export function bindAutoLearnSkillBaselines(set: AutoLearnProposalSet, baselines: AutoLearnSkillBaselines): void {
	for (const update of set.skillUpdates) {
		const baseline = Object.hasOwn(baselines, update.name) ? baselines[update.name] : undefined;
		if (!baseline) continue;
		update.skillEvidence = { ...baseline, candidateDigest: skillBodyDigest(update.body) };
	}
}

/** Freeze the evidence shown to the learner with the baselines used on completion and resume. */
export function captureAutoLearnSkillHistory(
	context: AutoLearnSkillContext | undefined,
	vault: Parameters<typeof captureAutoLearnSkillBaselines>[1],
	handoffs: AutoLearnHandoffStore,
	directory: string,
	sessionId: string,
): { baselines: AutoLearnSkillBaselines; history: string } {
	const baselines = captureAutoLearnSkillBaselines(context, vault);
	if (!context) return { baselines, history: "" };
	let history = "";
	let records: AutoLearnHandoffRecord[] = [];
	try {
		records = handoffs.recentSkillOutcomes(directory, sessionId);
	} catch {
		history = "\n\nPrior native skill edit history could not be read.";
	}
	const projectHash = getDirectoryResourceProfileInfo(context.cwd, context.agentDir).hash;
	const entries = records.flatMap((record) =>
		record.entries
			.filter((entry) => entry.kind === "skill_update" && entry.skillEvidence?.projectHash === projectHash)
			.map((entry) => ({ runId: record.runId, entry })),
	);
	for (const { entry } of entries) {
		const baseline = entry.subject && baselines[entry.subject];
		const evidence = entry.skillEvidence;
		if (baseline && entry.outcome === "proposed" && evidence?.comparisonRequired && sameBaseline(evidence, baseline))
			baseline.comparisonRequired = true;
	}
	const attempts = entries.slice(0, 12).map(({ runId, entry }) => ({
		runId,
		skill: entry.subject,
		disposition: entry.outcome,
		reason: entry.reasonCode,
		model: entry.skillEvidence!.model,
		thinkingLevel: entry.skillEvidence!.thinkingLevel,
		rationale: boundedRedactedDiagnosticText(entry.rationale ?? ""),
		predictedEffect: boundedRedactedDiagnosticText(entry.predictedEffect ?? ""),
		candidateDigest: entry.skillEvidence!.candidateDigest,
		studyId: entry.skillEvidence!.studyId,
	}));
	if (attempts.length)
		history += `\n\nEarlier skill proposals in this session. Predictions and adoption do not establish measured benefit.\n${wrapUntrustedText(JSON.stringify(attempts), "auto-learn-skill-history")}`;
	try {
		const rows = preferredSkillComparisons(context.agentDir, context.cwd)
			.filter((row) => {
				const current = baselines[row.skill]?.baselineDigest;
				return (
					row.model === context.model &&
					row.thinkingLevel === context.thinkingLevel &&
					(current === row.baselineDigest || current === row.candidateDigest)
				);
			})
			.slice(0, 8)
			.map((row) => {
				const baseline = baselines[row.skill]!;
				baseline.comparisonRequired = true;
				const proposal = entries.find(
					({ entry }) =>
						entry.subject === row.skill &&
						entry.skillEvidence?.model === row.model &&
						entry.skillEvidence.thinkingLevel === row.thinkingLevel &&
						entry.skillEvidence.baselineDigest === row.baselineDigest &&
						entry.skillEvidence.candidateDigest === row.candidateDigest &&
						entry.suggestion &&
						skillBodyDigest(entry.suggestion.body) === row.candidateDigest,
				)?.entry.suggestion;
				return {
					skill: row.skill,
					studyId: row.studyId,
					...skillComparisonSample(row),
					current: baseline.baselineDigest === row.baselineDigest ? "baseline" : "candidate",
					candidateDigest: row.candidateDigest,
					candidateExcerpt: proposal && cleanRedactBound(proposal.body, 1024, { lines: true }),
					group:
						row.contrasts &&
						skillBodyDigest(
							JSON.stringify([
								row.skill,
								row.baselineDigest,
								row.sourceDigest,
								row.corpusDigest,
								row.contrasts.map((c) => [c.caseId, c.pairs]),
							]),
						),
					cases: (row.contrasts ?? row.caseIds).slice(0, 8),
					otherCases: Math.max(0, row.caseIds.length - 8),
					newFailures: row.newFailures,
					extraCorrections: row.extraCorrections,
				};
			});
		if (rows.length)
			history += `\n\nMatched comparisons for loaded skills on the active project, model and reasoning level. Compare alternatives only within one group (same baseline, evaluator and workload). Totals include safety. Results cover the sampled cases only.\n${wrapUntrustedText(JSON.stringify(rows), "auto-learn-skill-comparisons")}`;
	} catch {
		history += "\n\nPrior skill comparisons could not be read. No measured benefit is established.";
	}
	return { baselines, history };
}
