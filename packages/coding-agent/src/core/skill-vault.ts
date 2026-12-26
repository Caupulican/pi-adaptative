import { lstatSync, type Stats } from "node:fs";
import { performance } from "node:perf_hooks";
import { minimatch } from "minimatch";
import type { SemanticDecisionEngine } from "../kernel/decision/engine.ts";
import { OWNER_PRECEDENCE_POLICY } from "../kernel/provider-prompt-contracts.ts";
import { composeRequestSystemPrompt } from "../kernel/provider-request-planner.ts";
import { sealSystemPrompt } from "../kernel/sealed-directives.ts";
import { parseFrontmatter } from "../utils/frontmatter.ts";
import {
	appendSessionSkillExclusion,
	boundReasonInBytes,
	decodeSessionSkillPolicyPayload,
	isValidSkillName,
	MAX_SESSION_SKILL_EXCLUSIONS,
	SESSION_SKILL_POLICY_CUSTOM_TYPE,
	type SessionSkillPolicyPort,
	type SessionSkillPolicyReader,
	type SkillExclusionRecord,
} from "./context/session-skill-policy.ts";
import {
	inspectSkillFile,
	repairSkillFile,
	type SkillInspectResult,
	type SkillRepairInput,
	type SkillRepairResult,
} from "./context/skill-repair.ts";
import {
	isWorkerEligibleSkill,
	MAX_ACTIVE_SKILL_BODY_BYTES,
	MAX_SKILL_FRONTMATTER_BYTES,
	type ReportBlockedSkillAlias,
	type Skill,
	type SkillFrontmatter,
	skillFrontmatterMatches,
} from "./context/skills.ts";
import type { AccountingOrigin } from "./cost/accounting-evidence.ts";
import { scanContextFileThreats, stripInvisibleUnicode } from "./security/context-threat-scanner.ts";
import { stripResourceProfileBlocks } from "./settings/resource-profile-blocks.ts";
import {
	DEFAULT_AUTO_DISCOVERED_SKILL_HEADERS,
	EMPTY_SKILL_PROMPT_SECTIONS,
	MAX_DISCOVERED_SKILL_HEADERS,
	SkillDiscovery,
	type SkillDiscoveryOptions,
	type SkillPromptSection,
	type SkillSearchResult,
} from "./skill-header-discovery.ts";
import { BoundedReadError, readBoundedTextFileSync, sameFileVersion } from "./util/bounded-file.ts";

export type { SkillPromptSection, SkillSearchResult } from "./skill-header-discovery.ts";
export { MAX_ACTIVE_SKILL_BODY_BYTES };
export const DEFAULT_SKILL_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
export const MIN_ACTIVE_SKILL_BODY_BYTES = 4 * 1024;
export const MAX_LOADED_SKILLS = 3;
export const MAX_PINNED_SKILLS = 2;
/** Recent working-tree files the vault remembers for path-scoped skill ranking (most recent kept). */
export const MAX_SKILL_WORK_PATHS = 64;

type SkillVaultRequester = "model" | "user";
type SkillVaultUnloadReason = "explicit" | "idle_expired" | "resource_unavailable" | "budget_exceeded";
type SkillBodyReadMode = "read" | "load";

interface LoadedSkill {
	skill: Skill;
	bodyBytes: number;
	promptSection: SkillPromptSection;
	requester: SkillVaultRequester;
	pinned: boolean;
	loadedAtMs: number;
	file: Stats;
}

type SkillSlotState =
	| ({ state: "loaded_pending" } & LoadedSkill)
	| ({ state: "active"; lastUsedAtMs: number; useCount: number } & LoadedSkill);

export interface SkillSlotStatus {
	state: SkillSlotState["state"];
	name: string;
	pinned: boolean;
	loadedAtMs: number;
	lastUsedAtMs?: number;
	idleForMs?: number;
	expiresInMs?: number;
	useCount?: number;
}

export interface SkillVaultStatus {
	idleTimeoutMs: number;
	slots: SkillSlotStatus[];
	reason?: SkillVaultUnloadReason;
	exclusions?: Array<{ name: string; reason: string }>;
}

export type SkillLoadResult =
	| {
			ok: true;
			state: SkillSlotState["state"];
			name: string;
			baseDir: string;
			pinned: boolean;
			/** The load asked to pin this skill but the pin cap was already spent; it is resident unpinned. */
			pinCapReached?: true;
			evicted?: string[];
			/** The selection is queued until the current turn ends. */
			deferred?: true;
	  }
	| { ok: false; reason: SkillReadFailure["reason"] | "capacity"; message: string };

export type SkillLoadFailure = Exclude<SkillLoadResult, { ok: true }> & { suggestions?: string[] };

export interface SkillBatchFailure extends SkillLoadFailure {
	name: string;
}

export type SkillBatchLoadResult =
	| { ok: true; results: Array<Extract<SkillLoadResult, { ok: true }>>; failed?: SkillBatchFailure[] }
	| (SkillLoadFailure & { failed?: SkillBatchFailure[] });

export type SkillReadResult =
	| { ok: true; name: string; description: string; body: string }
	| {
			ok: false;
			reason: "not_found" | "body_too_large" | "invalid_body" | "read_failed" | "excluded" | "project_context_off";
			message: string;
	  };

export type SkillExcludeResult =
	| { ok: true; name: string; reason: string; alreadyExcluded?: boolean }
	| { ok: false; reason: "invalid_name" | "invalid_reason" | "persistence_failed"; message: string };

type SkillReadFailure = Exclude<SkillReadResult, { ok: true }>;
type SkillBodyReadResult = { ok: true; body: string; bodyBytes: number; file: Stats } | SkillReadFailure;

export interface SkillRequestContext {
	readonly revision: number;
	readonly sections: readonly SkillPromptSection[];
	readonly headers: readonly SkillPromptSection[];
	readonly exclusionReminder: string | undefined;
}

export interface SkillVaultControllerOptions {
	getSkills(): readonly Skill[];
	/** Full skill inventory, ignoring profile or model eligibility filters, for repairs and audits. */
	getFullSkills?: () => readonly Skill[];
	/**
	 * Re-scan the skill roots. Called once on a lookup miss before refusing: a skill written during
	 * the session (by `skillify`, a write, or the owner) must be loadable in that session (measured
	 * live: two refusals 45 minutes apart for a skill that existed on disk the whole time).
	 */
	refreshSkills?: (onBlocked?: ReportBlockedSkillAlias) => void;
	requestLiveRefresh?: (apply: () => void) => boolean;
	getSemanticEngine?(): SemanticDecisionEngine | undefined;
	getSemanticProvider?(): string | undefined;
	getSearchOrigin?(): AccountingOrigin | undefined;
	now?: () => number;
	idleTimeoutMs?: number;
	getMaxBodyBytes?: () => number;
	onSkillUsed?: (skill: Skill, usedAtMs: number) => void;
	/** The session whose skill-policy entries the vault replays: its exclusions hold for every read. */
	getSessionManager?: () => SessionSkillPolicyReader | undefined;
	/**
	 * Records an exclusion on that session. Absent, the vault serves reads only (a worker's skill access over a parent
	 * opened read-only) and refuses an exclusion rather than keeping one the session never records.
	 */
	appendPolicyEntry?: SessionSkillPolicyPort["appendCustomEntry"];
	/** Active skill replacements wait until the warm turn ends. */
	isWarmTurn?: () => boolean;
}

function skillContent(skill: Skill, { body, bodyBytes, file }: Extract<SkillBodyReadResult, { ok: true }>) {
	const section = [
		`ACTIVE SKILL ${skill.name}`,
		`BASE ${skill.baseDir}`,
		// One short precedence line per loaded body; the full conflict rule lives once in the skill
		// tool description (tools/skill.ts).
		`${OWNER_PRECEDENCE_POLICY} Apply only to the current task. Unload stale guidance. Exclude persistent conflicts.`,
		body,
	].join("\n");
	return { skill, bodyBytes, file, promptSection: Object.freeze({ name: skill.name, section }) };
}

function slotLastUsedAtMs(slot: SkillSlotState): number {
	return slot.state === "loaded_pending" ? slot.loadedAtMs : slot.lastUsedAtMs;
}

function aggregateBodyBytes(slots: ReadonlyMap<string, SkillSlotState>): number {
	let total = 0;
	for (const slot of slots.values()) total += slot.bodyBytes;
	return total;
}

function skillNameTokens(name: string): string[] {
	return name
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter(Boolean);
}

function closeSkillNameSuggestions(queryName: string, eligibleNames: readonly string[]): string[] {
	const queryLower = queryName.trim().toLowerCase();
	if (!queryLower) return [];
	const queryTokens = skillNameTokens(queryLower);
	const scored: Array<{ name: string; score: number }> = [];
	const seen = new Set<string>();
	for (const candidateName of eligibleNames) {
		if (seen.has(candidateName)) continue;
		seen.add(candidateName);
		const candidateLower = candidateName.toLowerCase();
		let score = 0;
		if (candidateLower === queryLower) score += 1000;
		else if (candidateLower.includes(queryLower) || queryLower.includes(candidateLower)) score += 100;
		const candidateTokens = skillNameTokens(candidateLower);
		for (const qt of queryTokens) {
			if (candidateTokens.includes(qt)) score += 20;
			else if (candidateTokens.some((ct) => ct.includes(qt) || qt.includes(ct))) score += 10;
		}
		if (score > 0) scored.push({ name: candidateName, score });
	}
	scored.sort(
		(a, b) =>
			b.score - a.score ||
			Math.abs(a.name.length - queryName.length) - Math.abs(b.name.length - queryName.length) ||
			a.name.localeCompare(b.name),
	);
	return scored.slice(0, 3).map((item) => item.name);
}

/** Prefer unpinned model selections, then unpinned owner selections, before pinned slots. */
function evictionVictimName(
	slots: ReadonlyMap<string, SkillSlotState>,
	excludedNames?: ReadonlySet<string>,
): string | undefined {
	let victim: { name: string; priority: number; loadedAtMs: number } | undefined;
	for (const [name, slot] of slots) {
		if (excludedNames?.has(name)) continue;
		const priority = (slot.pinned ? 2 : 0) + (slot.requester === "user" ? 1 : 0);
		if (
			victim === undefined ||
			priority < victim.priority ||
			(priority === victim.priority && slot.loadedAtMs < victim.loadedAtMs)
		) {
			victim = { name, priority, loadedAtMs: slot.loadedAtMs };
		}
	}
	return victim?.name;
}

/** Reserve at most roughly one context token's worth of bytes per advertised context token. */
export function resolveActiveSkillBodyByteLimit(contextWindow: number | undefined): number {
	if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) {
		return MAX_ACTIVE_SKILL_BODY_BYTES;
	}
	return Math.min(MAX_ACTIVE_SKILL_BODY_BYTES, Math.max(MIN_ACTIVE_SKILL_BODY_BYTES, Math.floor(contextWindow)));
}

/** One host-owned, event-driven lifecycle for lazy skill discovery and transient context projection. */
export class SkillVaultController {
	private readonly getSkills: () => readonly Skill[];
	private readonly getFullSkills: () => readonly Skill[];
	private readonly requestLiveRefresh: SkillVaultControllerOptions["requestLiveRefresh"];
	private readonly refreshSkills: SkillVaultControllerOptions["refreshSkills"];
	private readonly discovery: SkillDiscovery;
	private readonly getSemanticEngine?: SkillVaultControllerOptions["getSemanticEngine"];
	private readonly getSemanticProvider?: SkillVaultControllerOptions["getSemanticProvider"];
	private readonly getSearchOrigin?: SkillVaultControllerOptions["getSearchOrigin"];
	private readonly now: () => number;
	private readonly idleTimeoutMs: number;
	private readonly getMaxBodyBytes: () => number;
	private readonly onSkillUsed: ((skill: Skill, usedAtMs: number) => void) | undefined;
	private getSessionManager: (() => SessionSkillPolicyReader | undefined) | undefined;
	private readonly appendPolicyEntry: SessionSkillPolicyPort["appendCustomEntry"] | undefined;
	private readonly isWarmTurn: (() => boolean) | undefined;
	/** A single bounded selection. Later commands edit it without changing the current request. */
	private deferredSlots?: Map<string, SkillSlotState>;
	private cachedSessionId: string | undefined;
	private lastReplayedIndex = 0;
	private exclusions = new Map<string, SkillExclusionRecord>();
	private slots = new Map<string, SkillSlotState>();
	/**
	 * Names of the skills this session loaded (a load, never a read). Unload and idle expiry do not forget a name: this
	 * is the session's history of loads, and it is cleared only when the session changes.
	 */
	private loadedSkillNames = new Set<string>();
	/** Recent working-tree file paths (cwd-relative, `/` separators), oldest first; ranks path-scoped skills. */
	private workPaths = new Set<string>();
	private pathsRevision = 0;
	private unloadReason: SkillVaultUnloadReason | undefined;
	private contextRevision = 0;
	private requestContext?: SkillRequestContext;

	constructor(options: SkillVaultControllerOptions) {
		if (!Number.isFinite(options.idleTimeoutMs ?? DEFAULT_SKILL_IDLE_TIMEOUT_MS)) {
			throw new TypeError("Skill idle timeout must be finite.");
		}
		this.getSkills = options.getSkills;
		this.getFullSkills = options.getFullSkills ?? options.getSkills;
		this.refreshSkills = options.refreshSkills;
		this.requestLiveRefresh = options.requestLiveRefresh;
		this.getSemanticEngine = options.getSemanticEngine;
		this.getSemanticProvider = options.getSemanticProvider;
		this.getSearchOrigin = options.getSearchOrigin;
		this.now = options.now ?? (() => performance.now());
		this.idleTimeoutMs = Math.max(1, options.idleTimeoutMs ?? DEFAULT_SKILL_IDLE_TIMEOUT_MS);
		this.getMaxBodyBytes = options.getMaxBodyBytes ?? (() => MAX_ACTIVE_SKILL_BODY_BYTES);
		this.onSkillUsed = options.onSkillUsed;
		this.getSessionManager = options.getSessionManager;
		this.appendPolicyEntry = options.appendPolicyEntry;
		this.isWarmTurn = options.isWarmTurn;
		this.discovery = this.createDiscovery(false);
	}

	private syncExclusions(): void {
		const sm = this.getSessionManager?.();
		if (!sm) return;
		const currentSessionId = sm.getSessionId();
		if (this.cachedSessionId !== currentSessionId) {
			const isInitialBind = this.cachedSessionId === undefined;
			const hadPriorState = this.slots.size > 0 || this.exclusions.size > 0;
			this.slots.clear();
			this.deferredSlots = undefined;
			this.unloadReason = undefined;
			this.discovery.clear();
			this.workPaths.clear();
			this.pathsRevision++;
			this.exclusions.clear();
			this.loadedSkillNames.clear();
			this.cachedSessionId = currentSessionId;
			this.lastReplayedIndex = 0;
			if (!isInitialBind || hadPriorState) {
				this.invalidateRequestContext();
			}
		}
		const currentCount = sm.getEntryCount();
		if (currentCount < this.lastReplayedIndex) {
			this.deferredSlots = undefined;
			if (this.exclusions.size > 0) this.invalidateRequestContext();
			this.exclusions.clear();
			this.lastReplayedIndex = 0;
		}
		if (currentCount > this.lastReplayedIndex) {
			const newEntries = sm.getEntriesSince(this.lastReplayedIndex);
			this.lastReplayedIndex = currentCount;
			let updated = false;
			for (const entry of newEntries) {
				if (entry.type === "custom" && entry.customType === SESSION_SKILL_POLICY_CUSTOM_TYPE) {
					const payload = decodeSessionSkillPolicyPayload(entry.data, currentSessionId);
					if (payload && payload.sessionId === currentSessionId) {
						this.exclusions.clear();
						for (const record of payload.exclusions) {
							if (record.sessionId === currentSessionId) {
								this.exclusions.set(record.name, record);
								if (this.slots.has(record.name)) {
									this.slots.delete(record.name);
								}
							}
						}
						updated = true;
					}
				}
			}
			if (updated) {
				this.invalidateRequestContext();
			}
		}
	}

	/**
	 * Record working-tree files the session just touched (cwd-relative, `/` separators). Host-observed from
	 * tool calls, so it needs no model cooperation; only the most recent {@link MAX_SKILL_WORK_PATHS} are kept.
	 */
	noteWorkPaths(paths: readonly string[]): void {
		this.syncExclusions();
		for (const path of paths) {
			if (path.length === 0) continue;
			if (!this.workPaths.delete(path)) this.pathsRevision++;
			this.workPaths.add(path);
		}
		while (this.workPaths.size > MAX_SKILL_WORK_PATHS) {
			const oldest = this.workPaths.values().next().value;
			if (oldest === undefined) break;
			this.workPaths.delete(oldest);
		}
	}

	private matchesWorkPaths(skill: Skill): boolean {
		if (!skill.paths || skill.paths.length === 0 || this.workPaths.size === 0) return false;
		const recent = [...this.workPaths];
		// matchBase makes a slash-free pattern (`*.rs`) match in any directory, like a gitignore line.
		return skill.paths.some((pattern) =>
			recent.some((path) => minimatch(path, pattern, { dot: true, matchBase: true })),
		);
	}

	isExcluded(name: string): boolean {
		this.syncExclusions();
		return this.exclusions.has(name.trim());
	}

	getExclusions(): readonly SkillExclusionRecord[] {
		this.syncExclusions();
		return [...this.exclusions.values()];
	}

	/** Names of the skills this session has loaded, in first-load order. A read does not count as a load. */
	getLoadedSkillNames(): readonly string[] {
		this.syncExclusions();
		return [...this.loadedSkillNames];
	}

	previewExclusionReminder(): string | undefined {
		this.syncExclusions();
		return this.renderExclusionReminder();
	}

	private renderExclusionReminder(): string | undefined {
		if (this.exclusions.size === 0) return undefined;
		const exclusions = [...this.exclusions.values()];
		const lines = exclusions.map((e) => `- ${e.name}: ${e.reason}`);
		return `EXCLUDED SKILLS (session-wide; conflict with owner instructions; superseded and inactive):\n${lines.join("\n")}`;
	}

	exclude(rawName: string, rawReason: string): SkillExcludeResult {
		const name = rawName.trim();
		if (!isValidSkillName(name)) {
			return {
				ok: false,
				reason: "invalid_name",
				message: "Skill exclude requires an exact valid name without control characters.",
			};
		}
		const boundedReason = boundReasonInBytes(rawReason);
		if (!boundedReason) {
			return {
				ok: false,
				reason: "invalid_reason",
				message: "Skill exclude requires a reason explaining conflict with owner instructions.",
			};
		}
		this.syncExclusions();
		const existing = this.exclusions.get(name);
		if (existing && existing.reason === boundedReason)
			return { ok: true, name, reason: boundedReason, alreadyExcluded: true };
		const sm = this.getSessionManager?.();
		let record: SkillExclusionRecord;
		if (sm) {
			const append = this.appendPolicyEntry;
			if (!append) {
				return {
					ok: false,
					reason: "persistence_failed",
					message: "This skill vault only reads its session; an exclusion cannot be recorded here.",
				};
			}
			try {
				const existingRecords = [...this.exclusions.values()];
				const appended = appendSessionSkillExclusion(
					{ getSessionId: () => sm.getSessionId(), appendCustomEntry: append },
					existingRecords,
					{ name, reason: boundedReason },
				);
				record = appended.record;
				this.lastReplayedIndex = sm.getEntryCount();
			} catch (error) {
				return {
					ok: false,
					reason: "persistence_failed",
					message: error instanceof Error ? error.message : String(error),
				};
			}
		} else {
			if (this.exclusions.size >= MAX_SESSION_SKILL_EXCLUSIONS && !this.exclusions.has(name)) {
				return {
					ok: false,
					reason: "persistence_failed",
					message: `Maximum session skill exclusions (${MAX_SESSION_SKILL_EXCLUSIONS}) reached`,
				};
			}
			record = {
				name,
				reason: boundedReason,
				excludedAt: new Date(this.now()).toISOString(),
				sessionId: "in-memory",
			};
		}
		this.exclusions.set(name, record);
		if (this.slots.has(name)) {
			const next = new Map(this.slots);
			next.delete(name);
			this.replaceState(next, "explicit");
		} else {
			this.invalidateRequestContext();
		}
		return { ok: true, name, reason: boundedReason };
	}

	private sourceSkill(name: string): Skill | undefined {
		return this.getFullSkills().find((skill) => skill.name === name);
	}

	inspect(name: string): SkillInspectResult {
		this.syncExclusions();
		const skill = this.sourceSkill(name.trim());
		if (!skill) return this.notFound(name, "user", false);
		return inspectSkillFile(skill.filePath, skill.name);
	}

	private readonly refreshAndReconcile = (): readonly Skill[] | undefined => {
		this.refreshSkills?.();
		return this.reconcile(this.now(), true, true);
	};

	repairSkill(input: SkillRepairInput): SkillRepairResult {
		let skill = this.sourceSkill(input.name);
		if (!skill && this.refreshSkills) {
			this.refreshSkills();
			skill = this.sourceSkill(input.name);
		}
		if (!skill)
			return { ok: false, reason: "not_found", message: `Skill ${JSON.stringify(input.name)} not found on disk.` };
		const result = repairSkillFile(skill.filePath, input, skill.description);
		if (result.ok && !this.requestLiveRefresh?.(this.refreshAndReconcile)) this.refreshAndReconcile();
		return result;
	}

	search(rawQuery: string, options?: SkillDiscoveryOptions): Promise<SkillSearchResult> {
		this.syncExclusions();
		return this.discovery.search(rawQuery, options);
	}

	/** Automatically discovers up to top-K skill headers for a new user turn and reports whether headers changed. */
	async discoverForTurnPrompt(
		rawQuery: string,
		options: SkillDiscoveryOptions & { readonly limit?: number } = {},
	): Promise<{ readonly changed: boolean; readonly headers: readonly SkillPromptSection[] }> {
		this.syncExclusions();
		const before = this.captureRequestContext(false).headers;
		const limit = Math.min(options.limit ?? DEFAULT_AUTO_DISCOVERED_SKILL_HEADERS, MAX_DISCOVERED_SKILL_HEADERS);
		await this.discovery.discoverTopK(rawQuery, { ...options, limit });
		const after = this.captureRequestContext(false).headers;
		return { changed: after !== before, headers: after };
	}

	previewSkillHeaders(): readonly SkillPromptSection[] {
		return this.discovery.previewSkillHeaders();
	}

	/** Restores previously discovered skill headers from transcript history so resumed turns keep order and identity. */
	restoreSkillHeaders(readRecord: Parameters<SkillDiscovery["restoreSkillHeaders"]>[0]): void {
		this.syncExclusions();
		this.discovery.restoreSkillHeaders(readRecord);
	}

	createWorkerDiscovery(): SkillDiscovery {
		this.syncExclusions();
		return this.createDiscovery(true);
	}

	private createDiscovery(worker: boolean): SkillDiscovery {
		const sessionId = this.cachedSessionId;
		return new SkillDiscovery({
			getEligibleSkills: () => {
				this.syncExclusions();
				if (worker && sessionId !== this.cachedSessionId) return [];
				return this.eligibleSkills("model", worker);
			},
			refreshSkills: this.refreshSkills,
			matchesWorkPaths: (skill) => this.matchesWorkPaths(skill),
			workPathsRevision: () => this.pathsRevision,
			getSemanticEngine: this.getSemanticEngine,
			getSemanticProvider: this.getSemanticProvider,
			now: this.now,
			getOrigin: this.getSearchOrigin,
		});
	}

	private eligibleSkills(requester: SkillVaultRequester, worker: boolean): readonly Skill[] {
		return this.getSkills().filter(
			(skill) => this.isEligible(skill, requester, worker) && isValidSkillName(skill.name),
		);
	}

	/** The named eligible skill, after one re-scan of the roots when the first lookup misses. */
	private findEligible(
		name: string,
		requester: SkillVaultRequester,
		worker = false,
		scan: { requested?: ReadonlySet<string>; blocked?: Set<string> } = {},
	): Skill | SkillReadFailure {
		if (this.isExcluded(name)) return this.exclusionError(name);
		const eligible = (candidate: Skill) => candidate.name === name && this.isEligible(candidate, requester, worker);
		let found = this.getSkills().find(eligible);
		if (!found && this.refreshSkills) {
			const sessionId = this.cachedSessionId;
			if (!scan.blocked) {
				const blocked = new Set<string>();
				this.refreshSkills((alias) => {
					if (alias === name || scan.requested?.has(alias)) blocked.add(alias);
				});
				scan.blocked = blocked;
			}
			this.syncExclusions();
			if (sessionId !== this.cachedSessionId)
				return { ok: false, reason: "read_failed", message: "Session changed during skill lookup." };
			if (this.exclusions.has(name.trim())) return this.exclusionError(name);
			found = this.getSkills().find(eligible);
			if (!found && !worker && scan.blocked.has(name)) {
				return {
					ok: false,
					reason: "project_context_off",
					message: `The user skill link ${JSON.stringify(name)} resolves inside the project. Project instructions are disabled. Repeating discovery cannot enable it.`,
				};
			}
		}
		return found ?? this.notFound(name, requester, worker);
	}

	private notFound(
		name: string,
		requester: SkillVaultRequester = "model",
		worker = false,
	): { ok: false; reason: "not_found"; message: string; suggestions?: string[] } {
		const rescanned = this.refreshSkills ? " after re-scanning the skill roots" : "";
		const eligibleNames = this.eligibleSkills(requester, worker).map((skill) => skill.name);
		const suggestions = closeSkillNameSuggestions(name, eligibleNames);
		const didYouMean = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
		return {
			ok: false,
			reason: "not_found",
			message: `No eligible skill named ${JSON.stringify(name)}${rescanned}.${didYouMean} Use \`skill\` with \`action: "search"\` to discover available skills.`,
			...(suggestions.length > 0 ? { suggestions } : {}),
		};
	}

	private exclusionError(name: string): { ok: false; reason: "excluded"; message: string } {
		const exclusion = this.exclusions.get(name);
		return {
			ok: false,
			reason: "excluded",
			message: `Skill ${JSON.stringify(name)} is excluded in this session${exclusion ? `: ${exclusion.reason}` : "."}`,
		};
	}

	private isEligible(skill: Skill, requester: SkillVaultRequester, worker: boolean): boolean {
		return (
			!this.exclusions.has(skill.name) &&
			(requester === "user" || !skill.disableModelInvocation) &&
			(!worker || isWorkerEligibleSkill(skill))
		);
	}

	/** Read one eligible skill body without loading, evicting, or otherwise mutating the vault. */
	read(name: string, requester: SkillVaultRequester = "model", worker = false): SkillReadResult {
		const skill = this.findEligible(name, requester, worker);
		if (!("filePath" in skill)) return skill;
		const bodyResult = this.readSkillBody(skill, this.resolveMaxBodyBytes(), "read");
		if (!bodyResult.ok) return bodyResult;
		return { ok: true, name: skill.name, description: skill.description, body: bodyResult.body };
	}

	/** Host-only metadata snapshot for read-only audit brokers; paths never cross the tool boundary. */
	getSkillsSnapshot(): readonly Skill[] {
		this.syncExclusions();
		return this.getSkills()
			.filter((skill) => !this.isExcluded(skill.name))
			.map((skill) => ({ ...skill, sourceInfo: { ...skill.sourceInfo } }));
	}

	load(name: string, requester: SkillVaultRequester, pin = false): SkillLoadResult {
		const result = this.loadMany([name], requester, pin);
		if (result.ok) return result.results[0]!;
		return { ok: false, reason: result.reason, message: result.message };
	}

	/** Admit the admissible requested subset atomically before replacing any live slot. Single loads use this path too. */
	loadMany(rawNames: readonly string[], requester: SkillVaultRequester, pin = false): SkillBatchLoadResult {
		const now = this.now();
		this.syncExclusions();
		const sessionId = this.cachedSessionId;
		this.reconcile(now);
		// An explicit owner choice applies to the visible skills and supersedes queued model changes.
		const selected = requester === "user" ? this.slots : this.selectionForUpdate(now);
		const names = new Set(rawNames.map((name) => name.trim()).filter(Boolean));
		if (names.size === 0) return { ok: false, reason: "not_found", message: "skill load requires an exact name" };
		if (names.size > MAX_LOADED_SKILLS)
			return {
				ok: false,
				reason: "capacity",
				message: `At most ${MAX_LOADED_SKILLS} skills can be loaded together; choose a smaller set.`,
			};
		const maxBodyBytes = this.resolveMaxBodyBytes();
		const prepared = new Map<string, SkillSlotState>();
		const failed: SkillBatchFailure[] = [];
		const scan = { requested: names };
		for (const name of names) {
			const skill = this.findEligible(name, requester, false, scan);
			if (!("filePath" in skill)) {
				failed.push({ name, ...skill });
				continue;
			}
			const resident = selected.get(name);
			if (resident?.skill.filePath === skill.filePath && resident.skill.baseDir === skill.baseDir) {
				prepared.set(name, { ...resident, skill, requester });
				continue;
			}
			const bodyResult = this.readSkillBody(skill, maxBodyBytes, "load");
			if (!bodyResult.ok) {
				failed.push({ name, ...bodyResult });
				continue;
			}
			prepared.set(name, {
				state: "loaded_pending",
				...skillContent(skill, bodyResult),
				requester,
				pinned: false,
				loadedAtMs: now,
			});
		}
		if (prepared.size === 0) {
			const first = failed[0]!;
			return {
				ok: false,
				reason: first.reason,
				message:
					failed.length === 1 ? first.message : failed.map((item) => `${item.name}: ${item.message}`).join(" "),
				...(failed.length > 0 ? { failed } : {}),
			};
		}
		const admissionLimit = Math.min(maxBodyBytes, this.resolveMaxBodyBytes());
		const failure = this.validateSelection(prepared, admissionLimit, now, sessionId);
		if (failure) return failure;
		const next = new Map(selected);
		const preparedNames = new Set(prepared.keys());
		const evicted: string[] = [];
		// The admitted batch sets the workflow even when it selects one already loaded member of a previous batch.
		if ([...prepared.values()].some((slot) => slot.skill.triggers !== undefined)) {
			for (const [name, slot] of next) {
				if (
					slot.requester !== "model" ||
					slot.pinned ||
					slot.skill.triggers === undefined ||
					preparedNames.has(name)
				)
					continue;
				next.delete(name);
				evicted.push(name);
			}
		}
		for (const [name, slot] of prepared) {
			// Re-authorize a model request above, but keep an earlier owner selection across a repeated load.
			if (selected.get(name)?.requester === "user") slot.requester = "user";
			next.set(name, slot);
		}
		while (next.size > MAX_LOADED_SKILLS || aggregateBodyBytes(next) > admissionLimit) {
			const victim = evictionVictimName(next, preparedNames);
			if (!victim) break;
			next.delete(victim);
			evicted.push(victim);
		}
		const pinCapReached = new Set<string>();
		if (pin) {
			let room = MAX_PINNED_SKILLS;
			for (const slot of next.values()) if (slot.pinned) room--;
			for (const [name, slot] of prepared) {
				if (slot.pinned) continue;
				if (room <= 0) {
					pinCapReached.add(name);
					continue;
				}
				room--;
				const pinned = { ...slot, pinned: true };
				prepared.set(name, pinned);
				next.set(name, pinned);
			}
		}
		const deferred = this.select(next, requester === "model");
		return {
			ok: true,
			results: [...prepared.values()].map((slot, index) => ({
				ok: true,
				state: slot.state,
				name: slot.skill.name,
				baseDir: slot.skill.baseDir,
				pinned: deferred ? (this.slots.get(slot.skill.name)?.pinned ?? false) : slot.pinned,
				...(pinCapReached.has(slot.skill.name) ? { pinCapReached: true as const } : {}),
				...(!deferred && index === prepared.size - 1 && evicted.length > 0 ? { evicted } : {}),
				...(deferred ? { deferred: true as const } : {}),
			})),
			...(failed.length > 0 ? { failed } : {}),
		};
	}

	unload(name?: string): { ok: true; unloaded: string[]; deferred?: true } {
		const now = this.now();
		this.reconcile(now);
		const selected = this.selectionForUpdate(now);
		const target = name?.trim();
		const unloaded = !target ? [...selected.keys()] : selected.has(target) ? [target] : [];
		if (unloaded.length > 0) {
			const next = new Map(selected);
			for (const slotName of unloaded) next.delete(slotName);
			if (this.select(next, true)) return { ok: true, unloaded: [], deferred: true };
		}
		return { ok: true, unloaded };
	}

	/** Pending loads and unloads publish together as a single replacement. */
	pendingDeferredCount(): number {
		this.syncExclusions();
		return this.deferredSlots ? 1 : 0;
	}

	drainDeferredAtColdMoment(_reason?: string): readonly string[] {
		if (!this.deferredSlots) return [];
		const now = this.now();
		this.reconcile(now);
		const next = this.selectionForUpdate(now);
		if (next === this.slots) return [];
		this.select(next, false);
		return ["cold_skill_swap"];
	}

	/** A later catalog refresh or a waiting turn can revoke a member before publication. */
	private validateSelection(
		slots: ReadonlyMap<string, SkillSlotState>,
		limit: number,
		now: number,
		sessionId: string | undefined,
	): SkillLoadFailure | undefined {
		if (aggregateBodyBytes(slots) > limit)
			return {
				ok: false,
				reason: "capacity",
				message: `Requested skill bodies exceed the shared ${limit}-byte budget; choose a smaller set.`,
			};
		const skills = this.getSkills();
		this.syncExclusions();
		if (this.cachedSessionId !== sessionId)
			return {
				ok: false,
				reason: "read_failed",
				message: "Session changed during skill admission; retry the load.",
			};
		for (const slot of slots.values()) {
			if (this.exclusions.has(slot.skill.name)) return this.exclusionError(slot.skill.name);
			if (typeof this.reconcileSlot(slot, skills, limit, now) === "string" || !this.isCurrentSkillFile(slot)) {
				return {
					ok: false,
					reason: "read_failed",
					message: "Skill resources changed during batch admission; retry the complete set.",
				};
			}
		}
		return undefined;
	}

	private selectionForUpdate(now: number): Map<string, SkillSlotState> {
		const next = this.deferredSlots;
		if (!next) return this.slots;
		// Keep usage recorded since staging, including pending slots that became active.
		for (const [name, slot] of next) {
			const live = this.slots.get(name);
			if (live?.promptSection === slot.promptSection) {
				next.set(name, { ...live, pinned: slot.pinned, requester: slot.requester });
			}
		}
		if (this.validateSelection(next, this.resolveMaxBodyBytes(), now, this.cachedSessionId)) {
			this.deferredSlots = undefined;
			return this.slots;
		}
		return next;
	}

	private select(next: Map<string, SkillSlotState>, allowDeferral: boolean): boolean {
		if (allowDeferral) {
			for (const [name, slot] of this.slots) {
				if (slot.state !== "active" || next.get(name)?.promptSection === slot.promptSection) continue;
				if (!this.isWarmTurn?.()) break;
				this.deferredSlots = next;
				return true;
			}
		}
		this.deferredSlots = undefined;
		for (const name of next.keys()) this.loadedSkillNames.add(name);
		const live = this.slots.values();
		if (
			next.size === this.slots.size &&
			[...next.values()].every((slot) => live.next().value?.promptSection === slot.promptSection)
		)
			this.slots = next;
		else this.replaceState(next, next.size === 0 ? "explicit" : undefined);
		return false;
	}

	status(): SkillVaultStatus {
		const now = this.now();
		this.reconcile(now);
		const slots = [...this.slots.values()].map((slot) => this.slotStatus(slot, now));
		const exclusions = [...this.exclusions.values()].map((e) => ({ name: e.name, reason: e.reason }));
		return {
			idleTimeoutMs: this.idleTimeoutMs,
			slots,
			...(slots.length === 0 && this.unloadReason ? { reason: this.unloadReason } : {}),
			...(exclusions.length > 0 ? { exclusions } : {}),
		};
	}

	/**
	 * Marks the active skills used by an accepted request and returns their sections in load order: one provider record per
	 * skill, so a request re-sends only the skills whose section changed.
	 */
	commitSkillSections(): readonly SkillPromptSection[] {
		const projection = this.captureRequestContext();
		this.noteRequestAccepted();
		return projection.sections;
	}

	acceptRequestContext(expected: SkillRequestContext): void {
		if (this.captureRequestContext() !== expected) {
			throw new Error("Committed skill context diverged from its accepted plan");
		}
		this.noteRequestAccepted();
	}

	private noteRequestAccepted(): void {
		const now = this.now();
		for (const [name, slot] of this.slots) {
			const firstUse = slot.state === "loaded_pending";
			const useCount = firstUse ? 1 : slot.useCount + 1;
			this.slots.set(name, { ...slot, state: "active", lastUsedAtMs: now, useCount });
			if (firstUse) {
				try {
					this.onSkillUsed?.(slot.skill, now);
				} catch {
					// Usage telemetry must never block skill application.
				}
			}
		}
	}

	/** A shared projection whose identity changes only when its provider-visible inputs change. */
	captureRequestContext(checkFiles = true): SkillRequestContext {
		const skills = this.reconcile(this.now(), checkFiles);
		const headers = this.discovery.hasSelectedHeaders()
			? this.discovery.previewSkillHeaders(skills ?? this.getSkills(), (skill) =>
					this.isEligible(skill, "model", false),
				)
			: EMPTY_SKILL_PROMPT_SECTIONS;
		const previous = this.requestContext;
		if (previous?.revision === this.contextRevision && previous.headers === headers) return previous;
		const bodyChanged = previous?.revision !== this.contextRevision;
		this.requestContext = Object.freeze({
			revision: this.contextRevision,
			sections: bodyChanged
				? Object.freeze([...this.slots.values()].map((slot) => slot.promptSection))
				: previous.sections,
			headers,
			exclusionReminder: bodyChanged ? this.renderExclusionReminder() : previous.exclusionReminder,
		});
		return this.requestContext;
	}

	/** The sections a request would carry, in load order, without treating a diagnostic read as use. */
	previewSkillSections(): readonly SkillPromptSection[] {
		return this.captureRequestContext().sections;
	}

	/**
	 * The exact provider system prompt for read-only diagnostics. Active skills no longer ride it:
	 * they are one host record per skill in the message stream (see `ACTIVE_SKILL_RECORD_KIND_PREFIX`
	 * in provider-request-context-controller.ts), so the system prompt is the base prompt alone.
	 */
	previewRequestSystemPrompt(base: string | undefined): string | undefined {
		return sealSystemPrompt(composeRequestSystemPrompt(base, undefined));
	}

	/** Monotonic identity for provider-visible skill projection changes. */
	getContextRevision(): number {
		return this.captureRequestContext().revision;
	}

	/** Record host-observed work derived from an active skill, independent of agent cooperation. */
	noteActivity(): void {
		const now = this.now();
		for (const [name, slot] of this.slots) {
			if (slot.state === "active") {
				this.slots.set(name, { ...slot, lastUsedAtMs: now });
			}
		}
	}

	private slotStatus(slot: SkillSlotState, now: number): SkillSlotStatus {
		if (slot.state === "loaded_pending") {
			return { state: "loaded_pending", name: slot.skill.name, pinned: slot.pinned, loadedAtMs: slot.loadedAtMs };
		}
		const idleForMs = Math.max(0, now - slot.lastUsedAtMs);
		return {
			state: "active",
			name: slot.skill.name,
			pinned: slot.pinned,
			loadedAtMs: slot.loadedAtMs,
			lastUsedAtMs: slot.lastUsedAtMs,
			idleForMs,
			expiresInMs: Math.max(0, this.idleTimeoutMs - idleForMs),
			useCount: slot.useCount,
		};
	}

	private readSkillBody(skill: Skill, maxBodyBytes: number, mode: SkillBodyReadMode): SkillBodyReadResult {
		const tooLarge = (): SkillReadFailure => ({
			ok: false,
			reason: "body_too_large",
			message: `Skill body exceeds ${maxBodyBytes} bytes; not truncated.`,
		});
		try {
			const before = lstatSync(skill.filePath);
			const raw = readBoundedTextFileSync(
				skill.filePath,
				maxBodyBytes + MAX_SKILL_FRONTMATTER_BYTES,
				`Skill ${JSON.stringify(skill.name)}`,
			);
			const parsed = parseFrontmatter<SkillFrontmatter>(raw);
			const rawBody = stripResourceProfileBlocks(parsed.body).trim();
			const { cleaned } = stripInvisibleUnicode(rawBody);
			const body = cleaned.trim();
			if (!skillFrontmatterMatches(skill, parsed.frontmatter) || !body) {
				return { ok: false, reason: "invalid_body", message: "Skill metadata changed or its body is empty." };
			}
			const threats = scanContextFileThreats(body, "strict");
			if (threats.length > 0) {
				return {
					ok: false,
					reason: "invalid_body",
					message: `Skill ${JSON.stringify(skill.name)} blocked due to security threat(s): ${threats.join(", ")}.`,
				};
			}
			const bodyBytes = Buffer.byteLength(body, "utf8");
			if (bodyBytes > maxBodyBytes) return tooLarge();
			const file = lstatSync(skill.filePath);
			if (!sameFileVersion(before, file))
				return {
					ok: false,
					reason: "read_failed",
					message:
						mode === "read"
							? "Skill changed while it was being read."
							: "Skill changed while it was being loaded.",
				};
			return { ok: true, body, bodyBytes, file };
		} catch (error) {
			if (error instanceof BoundedReadError && error.reason === "limit") return tooLarge();
			return {
				ok: false,
				reason: "read_failed",
				message:
					mode === "read" ? "Skill could not be read." : error instanceof Error ? error.message : String(error),
			};
		}
	}

	private reconcile(now: number, checkFiles = true, refreshed = false): readonly Skill[] | undefined {
		this.syncExclusions();
		if (this.slots.size === 0) return undefined;
		const inventory = this.getSkills();
		const maxBodyBytes = this.resolveMaxBodyBytes();
		let next: Map<string, SkillSlotState> | undefined;
		let reason: SkillVaultUnloadReason | undefined;
		for (const [name, slot] of this.slots) {
			const skill = this.reconcileSlot(slot, inventory, maxBodyBytes, now);
			if (typeof skill !== "string") {
				if (!checkFiles || this.isCurrentSkillFile(slot)) continue;
				if (!refreshed) {
					if (this.requestLiveRefresh?.(this.refreshAndReconcile)) {
						// A deferred catalog scan cannot keep revoked or replaced instructions on a live request.
						next ??= new Map(this.slots);
						next.delete(name);
						reason = "resource_unavailable";
						continue;
					}
					// A later slot can revoke an earlier one. Restart once with the same inventory the headers will use.
					if (this.refreshSkills) return this.refreshAndReconcile();
				}
				const result = this.readSkillBody(skill, maxBodyBytes, "load");
				if (result.ok) {
					next ??= new Map(this.slots);
					next.set(name, { ...slot, ...skillContent(skill, result) });
					continue;
				}
			}
			next ??= new Map(this.slots);
			next.delete(name);
			reason = typeof skill === "string" ? skill : "resource_unavailable";
		}
		while (aggregateBodyBytes(next ?? this.slots) > maxBodyBytes) {
			next ??= new Map(this.slots);
			const victim = evictionVictimName(next);
			if (!victim) break;
			next.delete(victim);
			reason = "budget_exceeded";
		}
		if (next) this.replaceState(next, reason);
		return inventory;
	}

	private reconcileSlot(
		slot: SkillSlotState,
		skills: readonly Skill[],
		maxBodyBytes: number,
		now: number,
	): Skill | SkillVaultUnloadReason {
		if (slot.bodyBytes > maxBodyBytes) return "budget_exceeded";
		const current = skills.find(
			(skill) =>
				skill.name === slot.skill.name &&
				skill.filePath === slot.skill.filePath &&
				skill.baseDir === slot.skill.baseDir &&
				this.isEligible(skill, slot.requester, false),
		);
		if (!current) return "resource_unavailable";
		if (now - slotLastUsedAtMs(slot) >= this.idleTimeoutMs) return "idle_expired";
		return current;
	}

	private isCurrentSkillFile(slot: SkillSlotState): boolean {
		try {
			return sameFileVersion(slot.file, lstatSync(slot.skill.filePath));
		} catch {
			return false;
		}
	}

	private replaceState(slots: Map<string, SkillSlotState>, unloadReason?: SkillVaultUnloadReason): void {
		this.slots = slots;
		if (unloadReason !== undefined) this.unloadReason = unloadReason;
		this.invalidateRequestContext();
	}

	private invalidateRequestContext(): void {
		this.contextRevision++;
		this.requestContext = undefined;
	}

	private resolveMaxBodyBytes(): number {
		const configured = this.getMaxBodyBytes();
		if (!Number.isFinite(configured)) return 1;
		return Math.min(MAX_ACTIVE_SKILL_BODY_BYTES, Math.max(1, Math.floor(configured)));
	}
}

export type {
	SkillInspectResult,
	SkillInspectSuccess,
	SkillRepairInput,
	SkillRepairResult,
	SkillRepairSuccess,
} from "./context/skill-repair.ts";
