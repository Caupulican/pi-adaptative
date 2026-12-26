import { type Static, Type } from "typebox";
import type { AgentTool } from "../../kernel/index.ts";
import {
	DEFAULT_BOUNDED_SKILL_AUDIT_LIMITS,
	DEFAULT_WORKER_SKILL_AUDIT_MAX_COMPARISON_PAIRS,
	DEFAULT_WORKER_SKILL_AUDIT_MAX_DRAFT_FIELD_CHARS,
	DEFAULT_WORKER_SKILL_AUDIT_MAX_SKILLS,
	jaccard,
	tokenize,
} from "../../kernel/tool-contracts/tool-helper-contracts.ts";
import { stripAnsi } from "../../utils/ansi.ts";
import { loadSkills, type Skill } from "../context/skills.ts";
import {
	registerToolSurfaceAdapters,
	type SkillAuditReport,
	type SkillAuditRunOptions,
	type SkillAuditToolOptions,
	type SkillSummary,
} from "../execution/runtime-ports.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import { scanContextFileThreats, stripInvisibleUnicode } from "../security/context-threat-scanner.ts";
import { cleanRedactBound } from "../security/secret-text.ts";
import { stripResourceProfileBlocks } from "../settings/resource-profile-blocks.ts";
import { getAgentDir } from "../storage/runtime-config.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

const DUPLICATE_THRESHOLD = 0.55;

export {
	DEFAULT_BOUNDED_SKILL_AUDIT_LIMITS,
	DEFAULT_WORKER_SKILL_AUDIT_MAX_COMPARISON_PAIRS,
	DEFAULT_WORKER_SKILL_AUDIT_MAX_DRAFT_FIELD_CHARS,
	DEFAULT_WORKER_SKILL_AUDIT_MAX_SKILLS,
	jaccard,
	type SkillAuditReport,
	type SkillAuditRunOptions,
	type SkillAuditToolOptions,
	type SkillSummary,
	tokenize,
};

export function safeAuditLabel(raw: string): string {
	return cleanRedactBound(stripAnsi(raw), 120);
}

export function draftSecurityWarnings(
	report: Pick<SkillAuditReport, "compartmentWarnings">,
): SkillAuditReport["compartmentWarnings"] {
	return report.compartmentWarnings.filter((w) => w.path === "[draft]");
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw new Error("Operation aborted");
}

/** Audit existing skills for overlap and compare against a draft skill. */
export function runSkillAudit(
	cwd: string,
	draftSkill?: { name?: string; description?: string; body?: string },
	providedSkills?: readonly Skill[],
	redactPath?: (path: string) => string,
	runOptions?: SkillAuditRunOptions,
): SkillAuditReport {
	throwIfAborted(runOptions?.signal);
	const maxDraftFieldChars = runOptions?.maxDraftFieldChars;
	if (draftSkill && maxDraftFieldChars !== undefined) {
		for (const [field, value] of [
			["draftName", draftSkill.name],
			["draftDescription", draftSkill.description],
			["draftBody", draftSkill.body],
		] as const) {
			if (value !== undefined && value.length > maxDraftFieldChars)
				throw new Error(`skill_audit_draft_too_large:${field}`);
		}
	}
	const skillsResult = providedSkills
		? { skills: providedSkills }
		: loadSkills({ cwd, agentDir: getAgentDir(), skillPaths: [], includeDefaults: true });
	const maxSkills = runOptions?.maxSkills;
	const sourceSkills =
		maxSkills === undefined
			? skillsResult.skills
			: skillsResult.skills.slice(0, Math.max(0, maxSkills - (draftSkill ? 1 : 0)));
	let truncated = sourceSkills.length < skillsResult.skills.length;
	const compartmentWarnings: SkillAuditReport["compartmentWarnings"] = [];
	const scanText = (skill: string, path: string, text: string, normalizedBody?: string): void => {
		const { cleaned, removed } = stripInvisibleUnicode(text);
		if (removed > 0) compartmentWarnings.push({ skill, path, reason: "contains invisible/bidi Unicode characters" });
		const threats = new Set(scanContextFileThreats(cleaned, "strict"));
		if (normalizedBody) for (const threat of scanContextFileThreats(normalizedBody, "strict")) threats.add(threat);
		for (const threat of threats) compartmentWarnings.push({ skill, path, reason: `security threat: ${threat}` });
	};
	const skills: SkillSummary[] = sourceSkills.map((skill: Skill) => {
		const path = redactPath?.(skill.filePath) ?? skill.filePath;
		scanText(skill.name, path, `${skill.name}\n${skill.description}`);
		return {
			name: skill.name,
			description: skill.description,
			path,
			scope: skill.sourceInfo.scope ?? "unknown",
			keywords: tokenize(`${skill.name} ${skill.description}`),
		};
	});
	if (draftSkill) {
		throwIfAborted(runOptions?.signal);
		const draftName = draftSkill.name || "draft-skill";
		const draftDesc = draftSkill.description || "";
		const draftBody = draftSkill.body || "";
		const normalizedBody = stripInvisibleUnicode(stripResourceProfileBlocks(draftBody)).cleaned;
		scanText(draftName, "[draft]", `${draftName}\n${draftDesc}\n${draftBody}`, normalizedBody);
		skills.push({
			name: draftName,
			description: draftDesc,
			path: "[draft]",
			scope: "draft",
			keywords: tokenize(`${draftName} ${draftDesc} ${draftBody}`),
		});
	}
	const nearDuplicates: SkillAuditReport["nearDuplicates"] = [];
	let comparisonPairs = 0;
	comparisonLoop: for (let i = 0; i < skills.length; i++) {
		throwIfAborted(runOptions?.signal);
		for (let j = i + 1; j < skills.length; j++) {
			throwIfAborted(runOptions?.signal);
			if (
				runOptions?.maxComparisonPairs !== undefined &&
				comparisonPairs >= Math.max(0, runOptions.maxComparisonPairs)
			) {
				truncated = true;
				break comparisonLoop;
			}
			comparisonPairs++;
			const similarity = jaccard(skills[i].keywords, skills[j].keywords);
			if (similarity >= DUPLICATE_THRESHOLD) {
				const reason =
					similarity >= 0.9
						? "90%+ keyword overlap; merge/refine before adding another skill"
						: "high trigger/workflow overlap; review for dedup or compartmentalization";
				nearDuplicates.push({
					a: skills[i].path,
					b: skills[j].path,
					similarity: Number(similarity.toFixed(3)),
					reason,
				});
			}
		}
	}
	nearDuplicates.sort((a, b) => b.similarity - a.similarity);
	const byName = new Map<string, string[]>();
	for (const skill of skills) byName.set(skill.name, [...(byName.get(skill.name) ?? []), skill.path]);
	const nameCollisions = [...byName.entries()]
		.filter(([, paths]) => paths.length > 1)
		.map(([name, paths]) => ({ name, paths }));
	const recommendations: string[] = [];
	if (draftSkill && nearDuplicates.length > 0) {
		const draftNearDupes = nearDuplicates.filter((d) => d.a === "[draft]" || d.b === "[draft]");
		if (draftNearDupes.length > 0)
			recommendations.push(
				`Draft skill has ${draftNearDupes.length} similar existing skill(s). Consider merging or refining the trigger/scope.`,
			);
	}
	if (nameCollisions.length > 0)
		recommendations.push(
			`Found ${nameCollisions.length} skill name collision(s). Resolve naming conflicts before deployment.`,
		);
	if (compartmentWarnings.length > 0)
		recommendations.push(
			`Found ${compartmentWarnings.length} security/compartment warning(s). Review flagged skills before loading.`,
		);
	return {
		generatedAt: new Date().toISOString(),
		skills: skills.filter((s) => s.path !== "[draft]"),
		nearDuplicates,
		compartmentWarnings,
		nameCollisions,
		...(truncated ? { truncated: true } : {}),
		recommendations,
	};
}

const skillAuditSchema = Type.Object({
	draftName: Type.Optional(Type.String()),
	draftDescription: Type.Optional(Type.String()),
	draftBody: Type.Optional(Type.String({ description: "compared only together with draftName or draftDescription" })),
});

export type SkillAuditInput = Static<typeof skillAuditSchema>;

export interface SkillAuditToolDetails {
	reportPath?: string;
}

export function createSkillAuditToolDefinition(
	cwd: string,
	_options?: SkillAuditToolOptions,
): ToolDefinition<typeof skillAuditSchema, SkillAuditReport> {
	const options = _options;
	return {
		name: "skill_audit",
		label: "Skill Audit",
		readOnly: true,
		description:
			"Report skills whose names or descriptions overlap (keyword similarity of 55% or more) and name collisions, across installed skills and, when draftName or draftDescription is given, a draft. Read-only.",
		promptSnippet: "Find overlapping skills",
		parameters: skillAuditSchema,
		async execute(
			_toolCallId,
			{ draftName, draftDescription, draftBody }: SkillAuditInput,
			signal?: AbortSignal,
			_onUpdate?,
			_ctx?,
		): Promise<{
			content: Array<{ type: "text"; text: string }>;
			details: SkillAuditReport;
		}> {
			const draftSkill =
				draftName || draftDescription
					? { name: draftName, description: draftDescription, body: draftBody }
					: undefined;
			const report = runSkillAudit(cwd, draftSkill, options?.getSkills?.(), options?.redactPath, {
				signal,
				maxSkills: options?.maxSkills,
				maxComparisonPairs: options?.maxComparisonPairs,
				maxDraftFieldChars: options?.maxDraftFieldChars,
			});
			const lines: string[] = [
				`Skill audit: ${report.skills.length} skill(s), ${report.nearDuplicates.length} overlap warning(s).`,
			];
			if (report.nearDuplicates.length > 0) {
				lines.push("\nTop overlap warnings:");
				for (const item of report.nearDuplicates.slice(0, 8)) {
					const aName = safeAuditLabel(item.a.split("/").pop() || item.a);
					const bName = safeAuditLabel(item.b.split("/").pop() || item.b);
					lines.push(`- ${(item.similarity * 100).toFixed(1)}%: ${aName} ↔ ${bName} — ${item.reason}`);
				}
			}
			if (report.nameCollisions.length > 0) {
				lines.push("\nName collisions:");
				for (const item of report.nameCollisions.slice(0, 8))
					lines.push(`- ${safeAuditLabel(item.name)}: ${item.paths.length} paths`);
			}
			if (report.compartmentWarnings.length > 0) {
				lines.push("\nSecurity / compartment warnings:");
				for (const item of report.compartmentWarnings.slice(0, 8))
					lines.push(`- ${safeAuditLabel(item.skill)} (${safeAuditLabel(item.path)}): ${item.reason}`);
			}
			if (report.recommendations && report.recommendations.length > 0) {
				lines.push("\nRecommendations:");
				for (const rec of report.recommendations) lines.push(`- ${rec}`);
			}
			if (
				report.nearDuplicates.length === 0 &&
				report.nameCollisions.length === 0 &&
				report.compartmentWarnings.length === 0
			)
				lines.push("\nNo overlaps detected. This skill appears to be unique.");
			return { content: [{ type: "text", text: lines.join("\n") }], details: report };
		},
	};
}

export function createSkillAuditTool(cwd: string, options?: SkillAuditToolOptions): AgentTool<typeof skillAuditSchema> {
	return wrapToolDefinition(createSkillAuditToolDefinition(cwd, options));
}

registerToolSurfaceAdapters({ runSkillAudit });
