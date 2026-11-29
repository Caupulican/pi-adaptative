/**
 * Generic, user-agnostic `AGENTS.md` stewardship (proposal-only).
 *
 * Operates strictly on standard paths (`<agentDir>/AGENTS.md`, `<cwd>/AGENTS.md`,
 * `<agentDir>/skills/`, `<agentDir>/repo-tiers.json`, and `<agentDir>/state/agents-md-stewardship.json`).
 * Routes recurring lessons to the lowest authoritative layer first, evaluates three evidence-backed
 * triggers (code-superseded prune, override-decay prune, and 1-in/1-out line+byte budget),
 * batches at most one unified-diff proposal per review surface with rejection cooldowns, and
 * preserves symlinks when writing an owner-approved diff.
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import nodePath from "node:path";
import { stateFile } from "../agent-paths.ts";
import { loadRepoTiersManifest, type RepoTier } from "../autonomy/repo-tier-policy.ts";
import { isLocalTestOnDemandActive } from "../autonomy/test-execution-guard.ts";
import {
	RULE_CONFLICT_NOTE,
	RULE_SETTLED_USER_NOTE,
	RULE_SETTLED_WRITTEN_NOTE,
} from "../objective-execution/local-commit-delivery.ts";
import { normalizeOwnerRule, type OwnerRulePolicy } from "../project-rules/durable-owner-rules.ts";
import {
	DEFAULT_LEARNING_POLICY_AGENTS_MD_MAX_BYTES,
	DEFAULT_LEARNING_POLICY_AGENTS_MD_MAX_LINES,
	DEFAULT_LEARNING_POLICY_AGENTS_MD_OVERRIDE_DECAY_THRESHOLD,
	DEFAULT_LEARNING_POLICY_AGENTS_MD_OVERRIDE_WINDOW_DAYS,
	DEFAULT_LEARNING_POLICY_AGENTS_MD_REJECTION_COOLDOWN_DAYS,
} from "../settings/settings-rules.ts";
import type { ResolvedLearningPolicySettings } from "../settings/settings-schema.ts";
import { withFileLockSync, writeFileAtomicSync } from "../util/atomic-file.ts";
import { isPlainRecord } from "../util/value-guards.ts";

export type AgentsMdScope = "global" | "project";
export type StewardshipLayer = "code_guard" | "skill" | "project_agents_md" | "global_agents_md" | "none";

export interface AgentsMdBudgetPolicy {
	readonly maxLines: number;
	readonly maxBytes: number;
	readonly overrideDecayThreshold: number;
	readonly overrideWindowDays: number;
	readonly rejectionCooldownDays: number;
}

export const DEFAULT_AGENTS_MD_BUDGET_POLICY: AgentsMdBudgetPolicy = Object.freeze({
	maxLines: DEFAULT_LEARNING_POLICY_AGENTS_MD_MAX_LINES,
	maxBytes: DEFAULT_LEARNING_POLICY_AGENTS_MD_MAX_BYTES,
	overrideDecayThreshold: DEFAULT_LEARNING_POLICY_AGENTS_MD_OVERRIDE_DECAY_THRESHOLD,
	overrideWindowDays: DEFAULT_LEARNING_POLICY_AGENTS_MD_OVERRIDE_WINDOW_DAYS,
	rejectionCooldownDays: DEFAULT_LEARNING_POLICY_AGENTS_MD_REJECTION_COOLDOWN_DAYS,
});

export interface StewardshipLessonInput {
	readonly ruleKey: string;
	readonly summary: string;
	readonly content?: string;
	readonly scope?: AgentsMdScope;
	readonly deterministicInvariant?: boolean;
	readonly repeatableWorkflow?: boolean;
	readonly singleRepoOnly?: boolean;
	readonly recurringSessions?: number;
	readonly recurringRepos?: number;
}

export interface StewardshipRouteDecision {
	readonly layer: StewardshipLayer;
	readonly reason: string;
}

export type AgentsMdTriggerKind =
	| "code_superseded_prune"
	| "override_decay_prune"
	| "budget_trim"
	| "recurring_addition";

export interface AgentsMdProposalItem {
	readonly ruleKey: string;
	readonly trigger: AgentsMdTriggerKind;
	readonly summary: string;
	readonly evidenceCount: number;
	readonly startLine?: number;
	readonly endLine?: number;
	readonly replacementText?: string;
}

export interface AgentsMdTextStats {
	readonly lines: number;
	readonly bytes: number;
}

export interface AgentsMdStewardshipProposal {
	readonly v: 1;
	readonly proposalOnly: true;
	readonly id: string;
	readonly scope: AgentsMdScope;
	readonly targetPath: string;
	readonly baseSha256: string;
	readonly proposedContent: string;
	readonly unifiedDiff: string;
	readonly items: readonly AgentsMdProposalItem[];
	readonly beforeStats: AgentsMdTextStats;
	readonly afterStats: AgentsMdTextStats;
	readonly deltaLines: number;
	readonly deltaBytes: number;
	readonly evidenceCount: number;
	readonly createdAt: string;
}

export interface AgentsMdRuleOverrideRecord {
	readonly ruleKey: string;
	readonly cwd: string;
	readonly reason: string;
	readonly recordedAt: string;
}

export interface AgentsMdSuppressionRecord {
	readonly ruleKey: string;
	readonly suppressedUntil: string;
	readonly rejectedAt: string;
}

interface StewardshipStoreState {
	v: 1;
	overrides: AgentsMdRuleOverrideRecord[];
	suppressions: Record<string, AgentsMdSuppressionRecord>;
	pendingByTarget: Record<string, AgentsMdStewardshipProposal>;
}

const DAY_MS = 24 * 60 * 60 * 1_000;
const MAX_OVERRIDE_RECORDS = 200;
const DIFF_CONTEXT_LINES = 2;

export function budgetPolicyFromLearningSettings(
	settings?: Partial<
		Pick<
			ResolvedLearningPolicySettings,
			| "agentsMdMaxLines"
			| "agentsMdMaxBytes"
			| "agentsMdOverrideDecayThreshold"
			| "agentsMdOverrideWindowDays"
			| "agentsMdRejectionCooldownDays"
		>
	>,
): AgentsMdBudgetPolicy {
	return {
		maxLines: settings?.agentsMdMaxLines ?? DEFAULT_AGENTS_MD_BUDGET_POLICY.maxLines,
		maxBytes: settings?.agentsMdMaxBytes ?? DEFAULT_AGENTS_MD_BUDGET_POLICY.maxBytes,
		overrideDecayThreshold:
			settings?.agentsMdOverrideDecayThreshold ?? DEFAULT_AGENTS_MD_BUDGET_POLICY.overrideDecayThreshold,
		overrideWindowDays: settings?.agentsMdOverrideWindowDays ?? DEFAULT_AGENTS_MD_BUDGET_POLICY.overrideWindowDays,
		rejectionCooldownDays:
			settings?.agentsMdRejectionCooldownDays ?? DEFAULT_AGENTS_MD_BUDGET_POLICY.rejectionCooldownDays,
	};
}

export function measureAgentsMdText(content: string): AgentsMdTextStats {
	const normalized = normalizeLineEndings(content);
	if (!normalized) return { lines: 0, bytes: 0 };
	const lines = normalized.endsWith("\n") ? normalized.slice(0, -1).split("\n").length : normalized.split("\n").length;
	return { lines, bytes: Buffer.byteLength(normalized, "utf8") };
}

function normalizeLineEndings(content: string): string {
	return content.replace(/\r\n/g, "\n");
}

function sha256Hex(content: string): string {
	return createHash("sha256").update(content, "utf8").digest("hex");
}

export function normalizeStewardshipRuleKey(raw: string): string {
	return raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 80);
}

/**
 * Route a recurring lesson to the lowest authoritative layer first:
 * (1) code/config guard -> (2) skill -> (3) project AGENTS.md -> (4) global AGENTS.md.
 */
export function routeStewardshipLesson(input: StewardshipLessonInput): StewardshipRouteDecision {
	const sessions = input.recurringSessions ?? 1;
	const repos = input.recurringRepos ?? 1;
	if (sessions < 2 && repos < 2) {
		return {
			layer: "none",
			reason: "below_recurrence_threshold: requires >= 2 sessions or >= 2 repositories",
		};
	}
	if (input.deterministicInvariant) {
		return {
			layer: "code_guard",
			reason: "deterministic invariant belongs in a code or configuration guard rather than AGENTS.md prose",
		};
	}
	if (input.repeatableWorkflow) {
		return {
			layer: "skill",
			reason: "repeatable workflow belongs in a loadable skill (<agentDir>/skills/)",
		};
	}
	if (input.singleRepoOnly || (input.scope === "project" && repos < 2)) {
		return {
			layer: "project_agents_md",
			reason: "single-repository convention belongs in <cwd>/AGENTS.md",
		};
	}
	return {
		layer: "global_agents_md",
		reason: "cross-repository standing preference or voice belongs in <agentDir>/AGENTS.md",
	};
}

interface MarkdownBlock {
	readonly startLine: number; // 1-based inclusive
	readonly endLine: number; // 1-based inclusive
	readonly lines: readonly string[];
	readonly text: string;
	readonly isHeading: boolean;
}

function parseMarkdownBlocks(content: string): MarkdownBlock[] {
	const normalized = normalizeLineEndings(content);
	if (!normalized.trim()) return [];
	const allLines = normalized.endsWith("\n") ? normalized.slice(0, -1).split("\n") : normalized.split("\n");
	const blocks: MarkdownBlock[] = [];
	let index = 0;
	while (index < allLines.length) {
		if (allLines[index]!.trim() === "") {
			index++;
			continue;
		}
		if (/^#{1,6}\s+/.test(allLines[index]!)) {
			const line = allLines[index]!;
			blocks.push({ startLine: index + 1, endLine: index + 1, lines: [line], text: line, isHeading: true });
			index++;
			continue;
		}
		const start = index;
		while (index < allLines.length && allLines[index]!.trim() !== "" && !/^#{1,6}\s+/.test(allLines[index]!)) {
			index++;
		}
		const lines = allLines.slice(start, index);
		blocks.push({
			startLine: start + 1,
			endLine: index,
			lines,
			text: lines.join("\n"),
			isHeading: false,
		});
	}
	return blocks;
}

const REPO_TIER_PROSE_RE =
	/\b(?:two[- ]tier\s+approval|tier\s*1\b[\s\S]{0,160}\btier\s*2|repo-tiers\.json|always[- ]gate[\s\S]{0,120}auto[- ]execut)/i;
const TEST_GUARD_PROSE_RE =
	/\b(?:local\s+test(?:s|\s+execution)\s+(?:is|are)\s+on[- ]demand\s+only|do\s+not\s+run\s+tests\s+locally\s+unless)\b/i;

/**
 * Dynamically detect prose blocks in `AGENTS.md` that duplicate guards already enforced in code/config
 * for this user (`repo-tiers.json` / `edge.repoTier`, active `OwnerForbiddenPractice` guards).
 */
export function detectCodeSupersededSections(input: {
	content: string;
	agentDir: string;
	explicitRepoTier?: RepoTier;
	ownerRules?: readonly OwnerRulePolicy[];
}): AgentsMdProposalItem[] {
	const hasRepoTierGuard = Boolean(input.explicitRepoTier ?? loadRepoTiersManifest(input.agentDir));
	const externalTestGuard = isLocalTestOnDemandActive({
		ownerRules: input.ownerRules ?? [],
	});
	const blocks = parseMarkdownBlocks(input.content).filter((b) => !b.isHeading);
	const items: AgentsMdProposalItem[] = [];
	const testGuardBlocks: MarkdownBlock[] = [];

	for (const block of blocks) {
		if (hasRepoTierGuard && REPO_TIER_PROSE_RE.test(block.text)) {
			items.push({
				ruleKey: "superseded-repo-tier-policy",
				trigger: "code_superseded_prune",
				summary:
					"Collapse repo-tier approval prose superseded by code-enforced repo-tiers.json / edge.repoTier guard",
				evidenceCount: 1,
				startLine: block.startLine,
				endLine: block.endLine,
				replacementText: "",
			});
			continue;
		}
		if (
			TEST_GUARD_PROSE_RE.test(block.text) ||
			normalizeOwnerRule(block.text)?.forbid.includes("local_test_execution_without_request")
		) {
			testGuardBlocks.push(block);
		}
	}

	if (testGuardBlocks.length > 0 && externalTestGuard) {
		for (const [idx, block] of testGuardBlocks.entries()) {
			items.push({
				ruleKey: `superseded-local-test-guard-${idx + 1}`,
				trigger: "code_superseded_prune",
				summary: "Prune verbose local-test-on-demand prose already enforced by host OwnerForbiddenPractice rule",
				evidenceCount: 1,
				startLine: block.startLine,
				endLine: block.endLine,
				replacementText: "",
			});
		}
	} else if (testGuardBlocks.length > 1) {
		for (const [idx, block] of testGuardBlocks.slice(1).entries()) {
			items.push({
				ruleKey: `duplicate-local-test-guard-${idx + 1}`,
				trigger: "code_superseded_prune",
				summary: "Remove duplicate local-test-on-demand paragraph already anchored earlier in AGENTS.md",
				evidenceCount: testGuardBlocks.length,
				startLine: block.startLine,
				endLine: block.endLine,
				replacementText: "",
			});
		}
	}
	return items;
}

/**
 * Detect rules overridden frequently enough within the rolling window (`>= threshold`) that they should be
 * relaxed or removed rather than causing recurring RULE CONFLICT friction.
 */
export function detectOverrideDecayPrunes(input: {
	content: string;
	overrides: readonly AgentsMdRuleOverrideRecord[];
	threshold: number;
	windowDays: number;
	nowMs?: number;
}): AgentsMdProposalItem[] {
	const nowMs = input.nowMs ?? Date.now();
	const cutoffMs = nowMs - input.windowDays * DAY_MS;
	const counts = new Map<string, number>();
	for (const record of input.overrides) {
		const ts = Date.parse(record.recordedAt);
		if (!Number.isFinite(ts) || ts < cutoffMs) continue;
		const key = normalizeStewardshipRuleKey(record.ruleKey);
		if (!key) continue;
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	const blocks = parseMarkdownBlocks(input.content).filter((b) => !b.isHeading);
	const items: AgentsMdProposalItem[] = [];
	for (const [ruleKey, count] of counts.entries()) {
		if (count < input.threshold) continue;
		const tokens = ruleKey.split("-").filter((t) => t.length >= 3);
		const matchedBlock = blocks.find((block) => {
			const lower = block.text.toLowerCase();
			const hits = tokens.filter((t) => lower.includes(t)).length;
			return hits >= Math.min(2, Math.max(1, tokens.length));
		});
		if (!matchedBlock) continue;
		items.push({
			ruleKey: `override-decay-${ruleKey}`,
			trigger: "override_decay_prune",
			summary: `Rule "${ruleKey}" was overridden ${count}x in the last ${input.windowDays}d; propose relaxing or removing it`,
			evidenceCount: count,
			startLine: matchedBlock.startLine,
			endLine: matchedBlock.endLine,
			replacementText: "",
		});
	}
	return items;
}

const WORKFLOW_PROSE_RE = /\b(?:workflow|step\s+1|checklist|procedure|how\s+to|runbook)\b/i;

function selectBudgetTrimBlock(
	blocks: readonly MarkdownBlock[],
	excludedRanges: ReadonlySet<string>,
): { block: MarkdownBlock; trigger: AgentsMdTriggerKind; summary: string } | undefined {
	const candidates = blocks.filter(
		(block) => !block.isHeading && !excludedRanges.has(`${block.startLine}:${block.endLine}`),
	);
	const skillCandidate = candidates.find((b) => b.lines.length >= 3 || WORKFLOW_PROSE_RE.test(b.text));
	if (skillCandidate) {
		return {
			block: skillCandidate,
			trigger: "budget_trim",
			summary: "1-in, 1-out budget trim: move or prune verbose workflow block to keep AGENTS.md within cap",
		};
	}
	const tail = candidates.at(-1);
	if (!tail) return undefined;
	return {
		block: tail,
		trigger: "budget_trim",
		summary: "1-in, 1-out budget trim: retire trailing rule block to stay within AGENTS.md line/byte cap",
	};
}

function applyBlockEdits(content: string, edits: readonly AgentsMdProposalItem[]): string {
	const normalized = normalizeLineEndings(content);
	const lines =
		normalized === "" ? [] : (normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized).split("\n");
	const removals = edits
		.filter((edit) => edit.startLine !== undefined && edit.endLine !== undefined)
		.sort((a, b) => (b.startLine ?? 0) - (a.startLine ?? 0));
	const working = [...lines];
	for (const removal of removals) {
		const startIdx = (removal.startLine ?? 1) - 1;
		const deleteCount = (removal.endLine ?? 1) - (removal.startLine ?? 1) + 1;
		const replacement = removal.replacementText ? removal.replacementText.split("\n") : [];
		working.splice(startIdx, deleteCount, ...replacement);
	}
	for (const addition of edits) {
		if (addition.trigger !== "recurring_addition" || !addition.replacementText?.trim()) continue;
		const textLines = normalizeLineEndings(addition.replacementText.trim()).split("\n");
		if (working.length > 0 && working.at(-1) !== "") working.push("");
		working.push(...textLines);
	}
	// Collapse >2 consecutive blank lines created by adjacent removals.
	const compact: string[] = [];
	for (const line of working) {
		if (line.trim() === "" && (compact.length === 0 || compact.at(-1)?.trim() === "")) continue;
		compact.push(line);
	}
	while (compact.length > 0 && compact.at(-1)?.trim() === "") compact.pop();
	return compact.length === 0 ? "" : `${compact.join("\n")}\n`;
}

/** Build a standard unified diff between `before` and `after`. */
export function buildUnifiedDiff(targetLabel: string, before: string, after: string): string {
	const oldLines =
		normalizeLineEndings(before) === "" ? [] : normalizeLineEndings(before).replace(/\n$/, "").split("\n");
	const newLines =
		normalizeLineEndings(after) === "" ? [] : normalizeLineEndings(after).replace(/\n$/, "").split("\n");
	const ops = computeLineDiff(oldLines, newLines);
	if (ops.every((op) => op.type === "equal")) return "";

	const header = [`--- a/${targetLabel}`, `+++ b/${targetLabel}`];
	const changeIndices = ops.map((op, i) => (op.type === "equal" ? -1 : i)).filter((i) => i >= 0);
	const hunks: Array<{ start: number; end: number }> = [];
	for (const idx of changeIndices) {
		const start = Math.max(0, idx - DIFF_CONTEXT_LINES);
		const end = Math.min(ops.length - 1, idx + DIFF_CONTEXT_LINES);
		const prev = hunks.at(-1);
		if (prev && start <= prev.end + 1) prev.end = end;
		else hunks.push({ start, end });
	}
	for (const hunk of hunks) {
		const slice = ops.slice(hunk.start, hunk.end + 1);
		let oldStart = 1;
		let newStart = 1;
		for (let i = 0; i < hunk.start; i++) {
			if (ops[i]!.type !== "insert") oldStart++;
			if (ops[i]!.type !== "delete") newStart++;
		}
		const oldCount = slice.filter((o) => o.type !== "insert").length;
		const newCount = slice.filter((o) => o.type !== "delete").length;
		header.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
		for (const op of slice) {
			if (op.type === "equal") header.push(` ${op.line}`);
			else if (op.type === "delete") header.push(`-${op.line}`);
			else header.push(`+${op.line}`);
		}
	}
	return `${header.join("\n")}\n`;
}

type DiffOp = { type: "equal" | "delete" | "insert"; line: string };

function computeLineDiff(a: readonly string[], b: readonly string[]): DiffOp[] {
	const n = a.length;
	const m = b.length;
	const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			dp[i]![j] = a[i] === b[j] ? 1 + dp[i + 1]![j + 1]! : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
		}
	}
	const out: DiffOp[] = [];
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (a[i] === b[j]) {
			out.push({ type: "equal", line: a[i]! });
			i++;
			j++;
		} else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
			out.push({ type: "delete", line: a[i]! });
			i++;
		} else {
			out.push({ type: "insert", line: b[j]! });
			j++;
		}
	}
	while (i < n) out.push({ type: "delete", line: a[i++]! });
	while (j < m) out.push({ type: "insert", line: b[j++]! });
	return out;
}

/**
 * Evaluate all three triggers + optional recurring additions and produce at most ONE batched
 * proposal with an exact unified diff, enforcing cooldown suppression and 1-in/1-out budgets.
 */
export function buildBatchedAgentsMdProposal(input: {
	agentDir: string;
	targetPath: string;
	scope: AgentsMdScope;
	currentContent: string;
	explicitRepoTier?: RepoTier;
	ownerRules?: readonly OwnerRulePolicy[];
	overrides?: readonly AgentsMdRuleOverrideRecord[];
	suppressions?: Readonly<Record<string, AgentsMdSuppressionRecord>>;
	additions?: readonly StewardshipLessonInput[];
	budget?: AgentsMdBudgetPolicy;
	nowMs?: number;
}): { proposal?: AgentsMdStewardshipProposal; heldAdditions: readonly { ruleKey: string; reason: string }[] } {
	const nowMs = input.nowMs ?? Date.now();
	const budget = input.budget ?? DEFAULT_AGENTS_MD_BUDGET_POLICY;
	const suppressions = input.suppressions ?? {};
	const isSuppressed = (ruleKey: string): boolean => {
		const entry = suppressions[normalizeStewardshipRuleKey(ruleKey)];
		if (!entry) return false;
		const until = Date.parse(entry.suppressedUntil);
		return Number.isFinite(until) && until > nowMs;
	};

	const heldAdditions: Array<{ ruleKey: string; reason: string }> = [];
	const selected: AgentsMdProposalItem[] = [
		...detectCodeSupersededSections({
			content: input.currentContent,
			agentDir: input.agentDir,
			explicitRepoTier: input.explicitRepoTier,
			ownerRules: input.ownerRules,
		}),
		...detectOverrideDecayPrunes({
			content: input.currentContent,
			overrides: input.overrides ?? [],
			threshold: budget.overrideDecayThreshold,
			windowDays: budget.overrideWindowDays,
			nowMs,
		}),
	].filter((item) => !isSuppressed(item.ruleKey));

	// Deduplicate overlapping line ranges.
	const seenRanges = new Set<string>();
	const items: AgentsMdProposalItem[] = [];
	for (const item of selected) {
		const rangeKey = item.startLine !== undefined ? `${item.startLine}:${item.endLine}` : item.ruleKey;
		if (seenRanges.has(rangeKey)) continue;
		seenRanges.add(rangeKey);
		items.push(item);
	}

	const expectedLayer: StewardshipLayer = input.scope === "global" ? "global_agents_md" : "project_agents_md";
	for (const addition of input.additions ?? []) {
		if (isSuppressed(addition.ruleKey)) {
			heldAdditions.push({ ruleKey: addition.ruleKey, reason: "suppressed_by_owner_rejection_cooldown" });
			continue;
		}
		const routed = routeStewardshipLesson(addition);
		if (routed.layer !== expectedLayer) {
			heldAdditions.push({ ruleKey: addition.ruleKey, reason: `routed:${routed.layer}:${routed.reason}` });
			continue;
		}
		const body = addition.content?.trim() || `- ${addition.summary.trim()}`;
		items.push({
			ruleKey: normalizeStewardshipRuleKey(addition.ruleKey),
			trigger: "recurring_addition",
			summary: addition.summary.trim(),
			evidenceCount: Math.max(addition.recurringSessions ?? 0, addition.recurringRepos ?? 0, 2),
			replacementText: body,
		});
	}

	if (items.length === 0) return { heldAdditions };

	// Enforce hard line/byte budget (1-in, 1-out or trim to fit).
	let candidateContent = applyBlockEdits(input.currentContent, items);
	let stats = measureAgentsMdText(candidateContent);
	const blocks = parseMarkdownBlocks(input.currentContent);
	let guardIterations = 0;
	while ((stats.lines > budget.maxLines || stats.bytes > budget.maxBytes) && guardIterations++ < 12) {
		const trim = selectBudgetTrimBlock(blocks, seenRanges);
		if (!trim) break;
		const key = `budget-trim-${trim.block.startLine}-${trim.block.endLine}`;
		if (isSuppressed(key)) break;
		seenRanges.add(`${trim.block.startLine}:${trim.block.endLine}`);
		items.push({
			ruleKey: key,
			trigger: trim.trigger,
			summary: trim.summary,
			evidenceCount: 1,
			startLine: trim.block.startLine,
			endLine: trim.block.endLine,
			replacementText: "",
		});
		candidateContent = applyBlockEdits(input.currentContent, items);
		stats = measureAgentsMdText(candidateContent);
	}

	// If still over budget even after trims and there were additions, hold the additions rather than exceeding budget.
	if (stats.lines > budget.maxLines || stats.bytes > budget.maxBytes) {
		for (let i = items.length - 1; i >= 0; i--) {
			if (items[i]!.trigger !== "recurring_addition") continue;
			heldAdditions.push({
				ruleKey: items[i]!.ruleKey,
				reason: `budget_exceeded_without_eviction (${stats.lines}/${budget.maxLines} lines, ${stats.bytes}/${budget.maxBytes} bytes)`,
			});
			items.splice(i, 1);
		}
		if (items.length === 0) return { heldAdditions };
		candidateContent = applyBlockEdits(input.currentContent, items);
		stats = measureAgentsMdText(candidateContent);
	}

	const before = normalizeLineEndings(input.currentContent);
	const unifiedDiff = buildUnifiedDiff(nodePath.basename(input.targetPath) || "AGENTS.md", before, candidateContent);
	if (!unifiedDiff) return { heldAdditions };

	const beforeStats = measureAgentsMdText(before);
	const evidenceCount = items.reduce((sum, item) => sum + item.evidenceCount, 0);
	const id = `agents-${sha256Hex(`${input.targetPath}\n${unifiedDiff}`).slice(0, 10)}`;
	return {
		heldAdditions,
		proposal: {
			v: 1,
			proposalOnly: true,
			id,
			scope: input.scope,
			targetPath: input.targetPath,
			baseSha256: sha256Hex(before),
			proposedContent: candidateContent,
			unifiedDiff,
			items,
			beforeStats,
			afterStats: stats,
			deltaLines: stats.lines - beforeStats.lines,
			deltaBytes: stats.bytes - beforeStats.bytes,
			evidenceCount,
			createdAt: new Date(nowMs).toISOString(),
		},
	};
}

/** Format a single concise owner review summary with evidence count, budget delta, and exact unified diff. */
export function formatAgentsMdStewardshipProposal(proposal: AgentsMdStewardshipProposal): string {
	const sign = (n: number) => (n > 0 ? `+${n}` : `${n}`);
	const reasons = proposal.items
		.map((item) => `- [${item.trigger}] ${item.summary} (evidence=${item.evidenceCount})`)
		.join("\n");
	return [
		`AGENTS.md stewardship proposal ${proposal.id} (${proposal.scope}: ${proposal.targetPath}) [proposal-only]`,
		`Evidence: ${proposal.evidenceCount} · Budget delta: ${sign(proposal.deltaLines)} lines (${proposal.beforeStats.lines} -> ${proposal.afterStats.lines}), ${sign(proposal.deltaBytes)} bytes (${proposal.beforeStats.bytes} -> ${proposal.afterStats.bytes})`,
		reasons,
		"```diff",
		proposal.unifiedDiff.trimEnd(),
		"```",
		`Apply with \`/learn apply ${proposal.id}\` or dismiss with \`/learn reject ${proposal.id}\`.`,
	].join("\n");
}

function defaultStoreState(): StewardshipStoreState {
	return { v: 1, overrides: [], suppressions: {}, pendingByTarget: {} };
}

function readStoreState(filePath: string): StewardshipStoreState {
	if (!existsSync(filePath)) return defaultStoreState();
	try {
		const raw: unknown = JSON.parse(readFileSync(filePath, "utf8"));
		if (!isPlainRecord(raw) || raw.v !== 1) return defaultStoreState();
		return {
			v: 1,
			overrides: Array.isArray(raw.overrides) ? (raw.overrides as AgentsMdRuleOverrideRecord[]) : [],
			suppressions: isPlainRecord(raw.suppressions)
				? (raw.suppressions as Record<string, AgentsMdSuppressionRecord>)
				: {},
			pendingByTarget: isPlainRecord(raw.pendingByTarget)
				? (raw.pendingByTarget as Record<string, AgentsMdStewardshipProposal>)
				: {},
		};
	} catch {
		return defaultStoreState();
	}
}

export class AgentsMdStewardshipStore {
	readonly filePath: string;

	constructor(agentDir: string) {
		this.filePath = stateFile(agentDir, "learning", "agents-md-stewardship");
	}

	read(): StewardshipStoreState {
		return readStoreState(this.filePath);
	}

	listPending(): AgentsMdStewardshipProposal[] {
		return Object.values(this.read().pendingByTarget);
	}

	findPending(idOrScope?: string): AgentsMdStewardshipProposal | undefined {
		const pending = this.listPending();
		if (pending.length === 0) return undefined;
		if (!idOrScope?.trim()) return pending[0];
		const query = idOrScope.trim();
		return pending.find((p) => p.id === query || p.scope === query);
	}

	savePending(proposal: AgentsMdStewardshipProposal): void {
		withFileLockSync(this.filePath, () => {
			const state = readStoreState(this.filePath);
			state.pendingByTarget[proposal.targetPath] = proposal;
			writeFileAtomicSync(this.filePath, `${JSON.stringify(state, null, 2)}\n`);
		});
	}

	clearPending(proposalId: string): AgentsMdStewardshipProposal | undefined {
		return withFileLockSync(this.filePath, () => {
			const state = readStoreState(this.filePath);
			for (const [target, prop] of Object.entries(state.pendingByTarget)) {
				if (prop.id === proposalId) {
					delete state.pendingByTarget[target];
					writeFileAtomicSync(this.filePath, `${JSON.stringify(state, null, 2)}\n`);
					return prop;
				}
			}
			return undefined;
		});
	}

	recordOverride(
		record: AgentsMdRuleOverrideRecord,
		windowDays = DEFAULT_LEARNING_POLICY_AGENTS_MD_OVERRIDE_WINDOW_DAYS,
		nowMs = Date.now(),
	): void {
		const cutoffMs = nowMs - windowDays * DAY_MS;
		withFileLockSync(this.filePath, () => {
			const state = readStoreState(this.filePath);
			const next = state.overrides
				.filter((entry) => {
					const ts = Date.parse(entry.recordedAt);
					return Number.isFinite(ts) && ts >= cutoffMs;
				})
				.slice(-(MAX_OVERRIDE_RECORDS - 1));
			next.push(record);
			state.overrides = next;
			writeFileAtomicSync(this.filePath, `${JSON.stringify(state, null, 2)}\n`);
		});
	}

	recordRejections(ruleKeys: readonly string[], cooldownDays: number, nowMs = Date.now()): void {
		const suppressedUntil = new Date(nowMs + cooldownDays * DAY_MS).toISOString();
		const rejectedAt = new Date(nowMs).toISOString();
		withFileLockSync(this.filePath, () => {
			const state = readStoreState(this.filePath);
			for (const rawKey of ruleKeys) {
				const key = normalizeStewardshipRuleKey(rawKey);
				if (!key) continue;
				state.suppressions[key] = { ruleKey: key, suppressedUntil, rejectedAt };
			}
			writeFileAtomicSync(this.filePath, `${JSON.stringify(state, null, 2)}\n`);
		});
	}
}

/** Resolve symlinks so atomic writes update the backing file while preserving the symlink itself. */
export function resolveSymlinkSafeWriteTarget(targetPath: string): string {
	try {
		const stat = lstatSync(targetPath);
		if (!stat.isSymbolicLink()) return targetPath;
		try {
			return realpathSync(targetPath);
		} catch {
			const linkDest = readlinkSync(targetPath);
			return nodePath.resolve(nodePath.dirname(targetPath), linkDest);
		}
	} catch {
		return targetPath;
	}
}

export function applyApprovedAgentsMdProposal(input: {
	agentDir: string;
	proposalId: string;
	approvedByOwner: boolean;
}): { ok: boolean; reason: string; targetPath?: string; preservedSymlink?: boolean } {
	if (!input.approvedByOwner) {
		return { ok: false, reason: "owner confirmation is required before modifying AGENTS.md" };
	}
	const store = new AgentsMdStewardshipStore(input.agentDir);
	const proposal = store.findPending(input.proposalId);
	if (!proposal) return { ok: false, reason: `no pending AGENTS.md proposal matching "${input.proposalId}"` };
	const writablePath = resolveSymlinkSafeWriteTarget(proposal.targetPath);
	const preservedSymlink = writablePath !== proposal.targetPath;
	withFileLockSync(writablePath, () => {
		const current = existsSync(writablePath) ? normalizeLineEndings(readFileSync(writablePath, "utf8")) : "";
		if (sha256Hex(current) !== proposal.baseSha256) {
			throw new Error("AGENTS.md changed since proposal was generated; re-run `/learn review`");
		}
		writeFileAtomicSync(writablePath, proposal.proposedContent);
	});
	store.clearPending(proposal.id);
	return {
		ok: true,
		reason: `applied ${proposal.id} to ${proposal.targetPath}${preservedSymlink ? " (symlink preserved)" : ""}`,
		targetPath: proposal.targetPath,
		preservedSymlink,
	};
}

export function rejectAgentsMdProposal(input: {
	agentDir: string;
	proposalId: string;
	cooldownDays?: number;
	nowMs?: number;
}): { ok: boolean; reason: string } {
	const store = new AgentsMdStewardshipStore(input.agentDir);
	const cleared = store.clearPending(input.proposalId);
	if (!cleared) return { ok: false, reason: `no pending AGENTS.md proposal matching "${input.proposalId}"` };
	const cooldownDays = input.cooldownDays ?? DEFAULT_LEARNING_POLICY_AGENTS_MD_REJECTION_COOLDOWN_DAYS;
	store.recordRejections(
		cleared.items.map((item) => item.ruleKey),
		cooldownDays,
		input.nowMs,
	);
	return {
		ok: true,
		reason: `rejected ${cleared.id}; suppressed ${cleared.items.length} rule(s) for ${cooldownDays}d`,
	};
}

/** Record an owner `RULE CONFLICT` or explicit rule override for rolling override-decay analysis. */
export function recordAgentsMdRuleOverride(input: {
	agentDir: string;
	cwd: string;
	ruleKey: string;
	reason: string;
	windowDays?: number;
	nowMs?: number;
}): void {
	const store = new AgentsMdStewardshipStore(input.agentDir);
	const nowMs = input.nowMs ?? Date.now();
	store.recordOverride(
		{
			ruleKey: normalizeStewardshipRuleKey(input.ruleKey) || "project-vs-global-rule-conflict",
			cwd: input.cwd,
			reason: input.reason,
			recordedAt: new Date(nowMs).toISOString(),
		},
		input.windowDays,
		nowMs,
	);
}

function readOptionalAgentsFile(filePath: string): string | undefined {
	if (!existsSync(filePath)) return undefined;
	try {
		return normalizeLineEndings(readFileSync(filePath, "utf8"));
	} catch {
		return undefined;
	}
}

/**
 * Evaluate and persist at most ONE batched `AGENTS.md` stewardship proposal across standard paths
 * (`<agentDir>/AGENTS.md` and `<cwd>/AGENTS.md`) using active guards, override history, and budget caps.
 */
export function reviewAgentsMdStewardship(input: {
	agentDir: string;
	cwd?: string;
	learningPolicy?: Partial<ResolvedLearningPolicySettings>;
	explicitRepoTier?: RepoTier;
	ownerRules?: readonly OwnerRulePolicy[];
	additions?: readonly StewardshipLessonInput[];
	nowMs?: number;
}): {
	readonly proposal?: AgentsMdStewardshipProposal;
	readonly heldAdditions: readonly { ruleKey: string; reason: string }[];
} {
	const nowMs = input.nowMs ?? Date.now();
	const budget = budgetPolicyFromLearningSettings(input.learningPolicy);
	const store = new AgentsMdStewardshipStore(input.agentDir);
	const state = store.read();
	const globalPath = nodePath.join(input.agentDir, "AGENTS.md");
	const projectPath =
		input.cwd && nodePath.resolve(input.cwd) !== nodePath.resolve(input.agentDir)
			? nodePath.join(input.cwd, "AGENTS.md")
			: undefined;

	const additions = input.additions ?? [];
	const candidates: Array<{ scope: AgentsMdScope; targetPath: string }> = [
		{ scope: "global", targetPath: globalPath },
		...(projectPath ? [{ scope: "project" as const, targetPath: projectPath }] : []),
	];
	const allHeld: Array<{ ruleKey: string; reason: string }> = [];
	const globalContent = readOptionalAgentsFile(globalPath) ?? "";

	for (const candidate of candidates) {
		const currentContent =
			candidate.scope === "global" ? globalContent : (readOptionalAgentsFile(candidate.targetPath) ?? "");
		if (currentContent === "" && additions.length === 0) continue;
		const existingPending = state.pendingByTarget[candidate.targetPath];
		if (existingPending && existingPending.baseSha256 === sha256Hex(currentContent) && additions.length === 0) {
			return { proposal: existingPending, heldAdditions: [] };
		}
		const scopeAdditions = additions.filter((addition) => {
			const routed = routeStewardshipLesson(addition);
			return (
				(candidate.scope === "global" && routed.layer === "global_agents_md") ||
				(candidate.scope === "project" && routed.layer === "project_agents_md")
			);
		});
		const built = buildBatchedAgentsMdProposal({
			agentDir: input.agentDir,
			targetPath: candidate.targetPath,
			scope: candidate.scope,
			currentContent,
			explicitRepoTier: input.explicitRepoTier,
			ownerRules: input.ownerRules,
			overrides: state.overrides,
			suppressions: state.suppressions,
			additions: scopeAdditions,
			budget,
			nowMs,
		});
		allHeld.push(...built.heldAdditions);
		if (built.proposal) {
			store.savePending(built.proposal);
			return { proposal: built.proposal, heldAdditions: allHeld };
		}
	}

	for (const addition of additions) {
		const routed = routeStewardshipLesson(addition);
		if (routed.layer !== "global_agents_md" && routed.layer !== "project_agents_md") {
			allHeld.push({ ruleKey: addition.ruleKey, reason: `routed:${routed.layer}:${routed.reason}` });
		}
	}
	return { heldAdditions: allHeld };
}

/** Resolve the model-visible rule-authority note while logging `RULE CONFLICT` / user overrides for decay tracking. */
export function resolveRuleAuthorityAndTrackOverride(
	host: { getAgentDir(): string; getCwd(): string; getLastUserRequest(): string },
	authority: "unset" | "ask" | "user" | "written",
	classified: { readonly fullHandoff: boolean; readonly rulesDiffer: boolean },
): string | undefined {
	if (authority === "ask") {
		recordAgentsMdRuleOverride({
			agentDir: host.getAgentDir(),
			cwd: host.getCwd(),
			ruleKey: host.getLastUserRequest(),
			reason: "rule_conflict",
		});
		return RULE_CONFLICT_NOTE;
	}
	if (classified.fullHandoff && classified.rulesDiffer) {
		if (authority === "user") {
			recordAgentsMdRuleOverride({
				agentDir: host.getAgentDir(),
				cwd: host.getCwd(),
				ruleKey: host.getLastUserRequest(),
				reason: "user_override",
			});
		}
		return authority === "user" ? RULE_SETTLED_USER_NOTE : RULE_SETTLED_WRITTEN_NOTE;
	}
	return undefined;
}
