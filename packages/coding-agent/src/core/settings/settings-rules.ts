import { lstatSync } from "node:fs";
import { braceExpand, Minimatch } from "minimatch";
import { basename, dirname, isAbsolute, join, relative } from "path";
import { directoryResourceProfileHash, findDirectoryProfileRoot } from "../../kernel/settings-contracts.ts";

export {
	DEFAULT_LEARNING_POLICY_AGENTS_MD_MAX_BYTES,
	DEFAULT_LEARNING_POLICY_AGENTS_MD_MAX_LINES,
	DEFAULT_LEARNING_POLICY_AGENTS_MD_OVERRIDE_DECAY_THRESHOLD,
	DEFAULT_LEARNING_POLICY_AGENTS_MD_OVERRIDE_WINDOW_DAYS,
	DEFAULT_LEARNING_POLICY_AGENTS_MD_REJECTION_COOLDOWN_DAYS,
	directoryResourceProfileHash,
	findDirectoryProfileRoot,
} from "../../kernel/settings-contracts.ts";

import { isValidThinkingLevel as isThinkingLevel, normalizeProfileThinking } from "../../kernel/thinking-level.ts";
import { toPosixPath } from "../../kernel/utils/paths.ts";
import {
	canonicalizeParentPath,
	canonicalizePath,
	canonicalizePathWithoutLeafSymlink,
	resolvePath,
} from "../../utils/paths.ts";
import type { GnuToolsDirSetting } from "../../utils/shell.ts";
import { stripBom } from "../../utils/text.ts";
import {
	HMOE_INDEPENDENCE_LEVELS,
	HMOE_PREFERENCES,
	HMOE_PRESETS,
	HMOE_TEAM_STRATEGIES,
	type HmoeWeights,
	hmoeWeightsSchema,
} from "../expert-routing/vocabulary.ts";
import {
	DEFAULT_GOAL_AUTO_CONTINUE,
	DEFAULT_GOAL_AUTO_CONTINUE_DELAY_MS,
	DEFAULT_GOAL_CONTINUE_MAX_STALL_TURNS,
	DEFAULT_GOAL_CONTINUE_MAX_TURNS,
	DEFAULT_GOAL_CONTINUE_MAX_WALL_CLOCK_MINUTES,
} from "../goals/goal-continuation-defaults.ts";
import { MAX_ORCHESTRATION_IDENTIFIER_LENGTH } from "../orchestration/contracts.ts";
import { directoryProfilesDir } from "../storage/agent-paths.ts";
import { getAgentDir } from "../storage/runtime-config.ts";
import { parseHttpIdleTimeoutMs } from "../util/http-dispatcher.ts";
import { isNonNullObject, isOneOf, isPlainRecord, isRecordObject } from "../util/value-guards.ts";
import { normalizeResourceProfileFilter } from "./resource-profile-blocks.ts";
import type {
	BedrockScopeSettings,
	DirectoryResourceProfileInfo,
	LearningPolicyLayer,
	MemorySystem,
	ModelCapabilityMode,
	ModelRouterPoolPreference,
	ModelRouterSelectionMode,
	ModelRouterSettings,
	ProfileDefinitionInput,
	ResourceProfileFilterSettings,
	ResourceProfileKind,
	ResourceProfileSettings,
	Settings,
	StreamStallBudgetSettings,
	WorkbenchGraphView,
	WorkbenchSettings,
	WorkerAccountPolicy,
	WorkerDelegationSettings,
	WorkerThinkingPolicy,
	WorktreeSyncPolicySetting,
} from "./settings-schema.ts";
import {
	MODEL_ROUTER_POOL_PREFERENCES,
	MODEL_ROUTER_SELECTION_MODES,
	RESOURCE_PROFILE_KINDS,
	WORKBENCH_GRAPH_VIEWS,
} from "./settings-schema.ts";
import { mergeWorkerOutcomeSettings, normalizeWorkerOutcomeSettings } from "./worker-outcome-settings.ts";
/** Single owner of the non-finite check: NaN, ±Infinity, and non-number input are "no usable number". Callers choose the fallback. */
export function finiteNumberOrUndefined(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
/** Missing or non-finite values stay unset. Each setting supplies its own default. */
export function clampIntegerSetting(value: unknown, min: number, max: number): number | undefined {
	const finite = finiteNumberOrUndefined(value);
	return finite === undefined ? undefined : Math.min(max, Math.max(min, Math.trunc(finite)));
}
export const DEFAULT_AUTONOMY_MAX_STALL_TURNS = DEFAULT_GOAL_CONTINUE_MAX_STALL_TURNS;
export const DEFAULT_AUTONOMY_GOAL_CONTINUE_TURNS = DEFAULT_GOAL_CONTINUE_MAX_TURNS;
export const DEFAULT_AUTONOMY_GOAL_CONTINUE_MAX_WALL_CLOCK_MINUTES = DEFAULT_GOAL_CONTINUE_MAX_WALL_CLOCK_MINUTES;
export const DEFAULT_AUTONOMY_GOAL_AUTO_CONTINUE = DEFAULT_GOAL_AUTO_CONTINUE;
export const DEFAULT_AUTONOMY_GOAL_AUTO_CONTINUE_DELAY_MS = DEFAULT_GOAL_AUTO_CONTINUE_DELAY_MS;
export const DEFAULT_MODEL_ROUTER_SELECTION_MODE: ModelRouterSelectionMode = "hybrid";
export const DEFAULT_MODEL_ROUTER_POOL_PREFERENCE: ModelRouterPoolPreference = "subscription-first";
const HMOE_WEIGHT_KEYS = Object.keys(hmoeWeightsSchema.properties) as (keyof HmoeWeights)[];
export function normalizeHmoeWeights(value: unknown): HmoeWeights | undefined {
	if (!isRecordObject(value)) return undefined;
	const result: HmoeWeights = {};
	for (const key of HMOE_WEIGHT_KEYS) {
		const val = value[key];
		if (typeof val === "number" && !Number.isNaN(val)) {
			result[key] = Math.max(0, Math.min(1, val));
		}
	}
	return Object.keys(result).length > 0 ? result : undefined;
}
export const DEFAULT_RESEARCH_LANE_ENABLED = false;
export const DEFAULT_RESEARCH_LANE_MAX_USD = 0.25;
export const DEFAULT_RESEARCH_LANE_MAX_SOURCES = 8;
export const DEFAULT_RESEARCH_LANE_MAX_FINDINGS = 10;
export const DEFAULT_RESEARCH_LANE_MAX_WALL_CLOCK_MS = 120_000;
export const DEFAULT_RESEARCH_LANE_IDLE_DELAY_MS = 0;
export const DEFAULT_RESEARCH_LANE_MAX_RUNS_PER_SESSION = 10;
export const MAX_RESEARCH_LANE_MAX_USD = 5;
export const MAX_RESEARCH_LANE_MAX_SOURCES = 32;
export const MAX_RESEARCH_LANE_MAX_FINDINGS = 50;
export const MAX_RESEARCH_LANE_MAX_WALL_CLOCK_MS = 3_600_000;
export const MAX_RESEARCH_LANE_IDLE_DELAY_MS = 300_000;
export const MAX_RESEARCH_LANE_MAX_RUNS_PER_SESSION = 100;
export const DEFAULT_PROACTIVITY_ENABLED = true;
export const DEFAULT_PROACTIVITY_IDLE_DELAY_MS = 120_000;
export const DEFAULT_PROACTIVITY_MIN_OWNER_TURNS = 3;
export const DEFAULT_PROACTIVITY_MAX_RUNS_PER_SESSION = 4;
export const DEFAULT_PROACTIVITY_MAX_USD = 0.05;
/** Five reviews at the full per-review bound; most reviews are quiet and cost less. */
export const DEFAULT_PROACTIVITY_MAX_USD_PER_DAY = 0.25;
/** A handful of unprompted parent turns a day; later accepted notes still reach the owner's next turn. */
export const DEFAULT_PROACTIVITY_MAX_TURN_WAKES_PER_DAY = 3;
export const DEFAULT_PROACTIVITY_MAX_NOTES = 2;
export const DEFAULT_PROACTIVITY_DELIVERY: "note" | "turn" = "turn";
export const MAX_PROACTIVITY_IDLE_DELAY_MS = 3_600_000;
export const MAX_PROACTIVITY_MIN_OWNER_TURNS = 100;
export const MAX_PROACTIVITY_MAX_RUNS_PER_SESSION = 50;
export const MAX_PROACTIVITY_MAX_USD = 1;
export const MAX_PROACTIVITY_MAX_USD_PER_DAY = 10;
export const MAX_PROACTIVITY_MAX_TURN_WAKES_PER_DAY = 100;
export const MAX_PROACTIVITY_MAX_NOTES = 5;
/** The owner's standing preferences travel in every review prompt, so they are bounded. */
export const MAX_PROACTIVITY_PREFERENCES_CHARS = 2_000;
export const DEFAULT_ROUTINE_AWAY_ENABLED = true;
export const DEFAULT_ROUTINE_AWAY_MAX_USD_PER_RUN = 0.25;
/** Four runs away at the full per-run bound in any rolling 24 h. */
export const DEFAULT_ROUTINE_AWAY_MAX_USD_PER_DAY = 1;
/** Each hosted session holds its parent context and worker runtime in the daemon's memory. */
export const DEFAULT_ROUTINE_AWAY_MAX_PARENT_HOSTS = 4;
/**
 * Routine results that start a parent turn in any rolling 24 h across the agent dir's sessions: one a day for each of
 * the ten automatic routines a session may hold. Past it a result rides with the owner's next turn.
 */
export const DEFAULT_ROUTINE_MAX_RESULT_WAKES_PER_DAY = 10;
export const MAX_ROUTINE_MAX_RESULT_WAKES_PER_DAY = 1_000;
/** A run away always has a bound: a worker reads a zero budget as unbounded, and the day bound charges this per run. */
export const MIN_ROUTINE_AWAY_MAX_USD_PER_RUN = 0.01;
export const MAX_ROUTINE_AWAY_MAX_USD_PER_RUN = 5;
export const MAX_ROUTINE_AWAY_MAX_USD_PER_DAY = 50;
export const MAX_ROUTINE_AWAY_MAX_PARENT_HOSTS = 16;
export const DEFAULT_WORKER_DELEGATION_ENABLED = true;
export const DEFAULT_WORKER_DELEGATION_MAX_USD = 0;
export const DEFAULT_WORKER_DELEGATION_MAX_WALL_CLOCK_MS = 0;
/** Worker-delegation keys a settings file may still carry from before computed fleet room; they are ignored. */
export const RETIRED_WORKER_DELEGATION_KEYS = ["maxConcurrent", "maxConcurrentBurst"] as const;
/**
 * Fleet blast-radius ceilings: they bound a runaway loop, not throughput. Running width is computed room (subscription
 * allowance, free memory and heap, ledger headroom); in practice the session ledger binds before these.
 */
export const DEFAULT_FLEET_CEILING_RUNNING = 256;
export const DEFAULT_FLEET_CEILING_WRITERS = 64;
export const DEFAULT_FLEET_CEILING_TREE = 1024;
/** Share of total memory the fleet keeps free for the rest of the machine (never under 1 GiB). */
export const DEFAULT_FLEET_RESERVE_MEMORY_PERCENT = 10;
/** Paid (API-key) worker budgets per local day and per goal; 0 is unbounded (hands-off by default). */
export const DEFAULT_FLEET_METERED_USD_PER_DAY = 0;
export const DEFAULT_FLEET_METERED_USD_PER_GOAL = 0;
/** The 15-minute paid spend under which the spend-rate brake never trips. */
export const DEFAULT_FLEET_BRAKE_MIN_USD = 1;
/** A known reopen within this waits queued; one beyond it is refused with its reopen time. */
export const DEFAULT_FLEET_QUEUE_HORIZON_MS = 900_000;
export const DEFAULT_WORKER_DELEGATION_WRITE_ENABLED = true;
export const DEFAULT_WORKER_DELEGATION_REPORT_HANDSHAKE = true;
export const MAX_WORKER_DELEGATION_MAX_USD = Number.MAX_SAFE_INTEGER;
export const MAX_WORKER_DELEGATION_MAX_WALL_CLOCK_MS = Number.MAX_SAFE_INTEGER;
export const DEFAULT_WORKER_DELEGATION_HALT_REPORT_DEADLINE_MS = 120_000;
/** The largest delay a timer honors; anything above it fires at once. */
export const MAX_WORKER_DELEGATION_HALT_REPORT_DEADLINE_MS = 2_147_483_647;
export const WORKER_ACCOUNT_POLICIES: readonly WorkerAccountPolicy[] = ["other", "same"];
export const DEFAULT_WORKER_DELEGATION_ACCOUNT: WorkerAccountPolicy = "other";
export const MAX_WORKER_ROUTE_PROVIDERS = 16;
export const WORKER_THINKING_POLICIES: readonly WorkerThinkingPolicy[] = ["inherit", "step_down"];
export const DEFAULT_WORKER_DELEGATION_THINKING: WorkerThinkingPolicy = "step_down";
export const DEFAULT_WORKTREE_SYNC_POLICY: WorktreeSyncPolicySetting = "on_land_mandatory";
export const DEFAULT_WORKTREE_SYNC_GATE_TIMEOUT_MS = 900_000;
/** Blast-radius ceiling on concurrent active lanes when the owner sets none; an explicit owner value is a hard cap. */
export const DEFAULT_WORKTREE_SYNC_MAX_LANES = 64;
export const DEFAULT_PROCESS_MATRIX_HEARTBEAT_MS = 30_000;
export const DEFAULT_PROCESS_MATRIX_ADOPTION_GRACE_MS = 300_000;
export const DEFAULT_PROCESS_MATRIX_WATCHER_POLL_MS = 25_000;
export const DEFAULT_PROVIDER_ADMISSION_ENABLED = true;
export const DEFAULT_PROVIDER_ADMISSION_LIMITS: Readonly<Record<string, number>> = Object.freeze({});
export const DEFAULT_PROVIDER_ADMISSION_MAX_WAIT_MS = 120_000;
export const DEFAULT_PROVIDER_ADMISSION_FOREGROUND_LIMIT_WAIT_MS = 60_000;
export const MAX_PROVIDER_ADMISSION_MAX_WAIT_MS = 3_600_000;
export const MAX_PROVIDER_ADMISSION_LIMIT = 10_000;
export const DEFAULT_TOOL_EXECUTION_CONCURRENCY = 8;
export const MIN_TOOL_EXECUTION_CONCURRENCY = 1;
export const MAX_TOOL_EXECUTION_CONCURRENCY = 32;
export const MIN_BACKGROUND_TOOL_CALL_AFTER_MS = 0;
export const MAX_BACKGROUND_TOOL_CALL_AFTER_MS = 3_600_000;
export function sanitizeGnuToolsDirSetting(value: unknown): GnuToolsDirSetting {
	if (typeof value !== "string") return "auto";
	const trimmed = value.trim();
	return trimmed === "" ? "auto" : trimmed;
}
export const DEFAULT_LEARNING_POLICY_ENABLED = true;
export const DEFAULT_LEARNING_POLICY_AUTO_APPLY_ENABLED = true;
export const DEFAULT_LEARNING_POLICY_CONFIDENCE_THRESHOLD = 50;
export const DEFAULT_LEARNING_POLICY_MIN_OBSERVATIONS = 1;
export const DEFAULT_LEARNING_POLICY_ALLOWED_AUTO_APPLY_LAYERS: readonly LearningPolicyLayer[] = ["memory", "skill"];
export const DEFAULT_LEARNING_POLICY_REFLECTION_SOURCE_CONFIDENCE = 50;
export const DEFAULT_LEARNING_POLICY_AUTO_APPLY_SUPERSESSIONS = false;
export const DEFAULT_MODEL_CAPABILITY_MODE: ModelCapabilityMode = "auto";
export const MAX_BEDROCK_SCOPE_MODEL_IDS = 16;
export const MAX_BEDROCK_MODEL_ID_CHARS = 512;
export function normalizeBedrockScopeSettings(
	value: BedrockScopeSettings | undefined,
): BedrockScopeSettings | undefined {
	if (!isNonNullObject(value)) return undefined;
	const region = typeof value.region === "string" ? value.region.trim().toLowerCase() : "";
	if (!/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(region)) return undefined;
	const profile = typeof value.profile === "string" ? value.profile.trim() : undefined;
	if (
		profile !== undefined &&
		(profile.length === 0 || profile.length > 256 || /[\u0000-\u001f\u007f]/.test(profile))
	) {
		return undefined;
	}
	if (!Array.isArray(value.modelIds)) return undefined;
	const modelIds = [
		...new Set(
			value.modelIds
				.filter((id): id is string => typeof id === "string")
				.map((id) => id.trim())
				.filter(
					(id) => id.length > 0 && id.length <= MAX_BEDROCK_MODEL_ID_CHARS && !/[\u0000-\u001f\u007f]/.test(id),
				),
		),
	];
	if (modelIds.length === 0 || modelIds.length > MAX_BEDROCK_SCOPE_MODEL_IDS) return undefined;
	const verifiedAt = typeof value.verifiedAt === "string" ? value.verifiedAt.trim() : "";
	if (!verifiedAt || !Number.isFinite(Date.parse(verifiedAt))) return undefined;
	if (value.verification !== "identity+control-plane+runtime" && value.verification !== "runtime") {
		return undefined;
	}
	return {
		region,
		...(profile ? { profile } : {}),
		modelIds,
		verifiedAt,
		verification: value.verification,
	};
}
export const DEFAULT_IMAGE_WIDTH_CELLS = 60;
export function clampImageWidthCells(width: number): number {
	return Math.max(1, Math.floor(width));
}
/** The Decision graph's share of the conversation zone: the default and the bounds every writer clamps to. */
export const DEFAULT_GRAPH_FRACTION = 0.3;
export const MIN_GRAPH_FRACTION = 0.25;
export const MAX_GRAPH_FRACTION = 0.5;
/** Results waiting for the owner's review at which the one review-backlog notice is raised (0 turns it off). */
export const DEFAULT_REVIEW_WAITING_NOTICE_AT = 5;
export const MAX_REVIEW_WAITING_NOTICE_AT = 100;
export const DEFAULT_WORKBENCH_SETTINGS: Readonly<Required<WorkbenchSettings>> = Object.freeze({
	mouse: "on",
	rows: "auto",
	collapsed: false,
	inspector: "shown",
	executionMaximized: false,
	inspectorFraction: 0.3,
	layout: "stacked",
	conversationFraction: 0.5,
	previews: 24,
	leftPane: "shown",
	graph: "shown",
	graphFraction: DEFAULT_GRAPH_FRACTION,
	graphView: "diagram",
});
/** Narrowing guard for a stored or typed graph view: membership in the one view list. */
export function isWorkbenchGraphView(value: unknown): value is WorkbenchGraphView {
	return WORKBENCH_GRAPH_VIEWS.some((view) => view === value);
}
/** Resolve persisted layers without applying runtime profiles to a writable settings record. */
export function mergeSettingsLayers(
	global: Settings,
	project: Settings,
	directory: Settings,
	runtime?: string[],
): Settings {
	const merged = deepMergeSettings(deepMergeSettings(global, project), directory);
	// An explicit peer choice replaces the whole section, including any lower layer's model pin.
	for (const layer of [global, project, directory]) {
		if (Object.hasOwn(layer, "advisor")) merged.advisor = structuredClone(layer.advisor);
	}
	// Favorites are global owner preferences. Local settings cannot shadow the canonical list.
	if (global.modelFavorites !== undefined) merged.modelFavorites = global.modelFavorites;
	else delete merged.modelFavorites;
	const delegation = mergeWorkerDelegationLayers(
		global.workerDelegation,
		project.workerDelegation,
		directory.workerDelegation,
	);
	if (delegation) merged.workerDelegation = delegation;
	else delete merged.workerDelegation;
	return runtime === undefined
		? merged
		: deepMergeSettings(merged, { activeResourceProfile: runtime, activeResourceProfiles: runtime });
}
/** Deep merge settings: project/overrides take precedence, nested objects merge recursively */
export function deepMergeSettings(base: Settings, overrides: Settings): Settings {
	const result: Settings = { ...base };
	for (const key of Object.keys(overrides) as (keyof Settings)[]) {
		const overrideValue = overrides[key];
		const baseValue = base[key];
		if (overrideValue === undefined) {
			continue;
		}
		(result as Record<string, unknown>)[key] =
			isRecordObject(overrideValue) && isRecordObject(baseValue)
				? deepMergeSettings(baseValue as Settings, overrideValue as Settings)
				: overrideValue;
	}
	return result;
}
export function getDirectoryResourceProfileInfo(
	cwd: string,
	agentDir: string = getAgentDir(),
): DirectoryResourceProfileInfo {
	const root = findDirectoryProfileRoot(cwd);
	const hash = directoryResourceProfileHash(root);
	return {
		root,
		hash,
		path: join(directoryProfilesDir(resolvePath(agentDir)), hash, "settings.json"),
	};
}
const escapeGlobLiteral = (value: string): string => value.replace(/[?*()[\]\\{}]/g, "\\$&").replace(/^[!#]/, "\\$&");
function isExistingEntry(filePath: string): boolean {
	try {
		lstatSync(filePath);
		return true;
	} catch {
		return false;
	}
}
function normalizeBaseDirs(baseDir: string | readonly string[]): string[] {
	return (typeof baseDir === "string" ? [baseDir] : baseDir).filter((dir) => dir.length > 0);
}
function isPathLikeResource(resourcePath: string, baseDir: string | readonly string[]): boolean {
	if (resourcePath.includes("/") || resourcePath.includes("\\") || isAbsolute(resourcePath)) return true;
	return normalizeBaseDirs(baseDir).length > 0;
}
function canonicalizeGlobPrefix(dirPrefix: string, suffix: string, baseDir?: string): string | undefined {
	const resolvedDir = baseDir ? resolvePath(dirPrefix, baseDir) : dirPrefix;
	const directCanon = canonicalizePath(resolvedDir);
	const canonicalDir = directCanon !== resolvedDir ? directCanon : canonicalizeParentPath(resolvedDir);
	const escapedDir = escapeGlobLiteral(toPosixPath(canonicalDir));
	const dirPrefixPosix = toPosixPath(dirPrefix);
	if (!baseDir && toPosixPath(canonicalDir) === dirPrefixPosix && escapedDir === dirPrefixPosix) return undefined;
	return `${escapedDir}${escapedDir.endsWith("/") ? "" : "/"}${toPosixPath(suffix)}`;
}
const MAX_BRACE_WORKLIST = 10_000;
const BRACE_SEQ_RE = /^(?:-?\d+\.\.-?\d+|[a-zA-Z]\.\.[a-zA-Z])(?:\.\.-?\d+)?$/;
function findFirstExpandableBrace(pattern: string): { start: number; end: number } | undefined {
	const stack: Array<{ start: number; comma: boolean }> = [];
	let best: { start: number; end: number } | undefined;
	let noClosingBracket = false;
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i];
		if (ch === "\\") i += 1;
		else if (ch === "/") {
			noClosingBracket = false;
		} else if (ch === "[") {
			if (noClosingBracket) continue;
			let j = i + 1;
			if (pattern[j] === "!" || pattern[j] === "^") j += 1;
			if (pattern[j] === "]") j += 1;
			while (j < pattern.length && pattern[j] !== "]" && pattern[j] !== "/") j += pattern[j] === "\\" ? 2 : 1;
			if (j < pattern.length && pattern[j] === "]") i = j;
			else noClosingBracket = true;
		} else if (ch === "{") stack.push({ start: i, comma: false });
		else if (ch === "," && stack.length > 0) stack[stack.length - 1]!.comma = true;
		else if (ch === "}" && stack.length > 0) {
			const top = stack.pop()!;
			const expandable =
				pattern[top.start - 1] !== "$" && (top.comma || BRACE_SEQ_RE.test(pattern.slice(top.start + 1, i)));
			if (expandable && (!best || top.start < best.start)) best = { start: top.start, end: i };
		}
	}
	return best;
}
function expandGlobPatternCandidates(pattern: string, baseDirs: readonly string[]): string[] {
	const normalized = toPosixPath(pattern);
	if (pattern.startsWith("!") || pattern.startsWith("#")) return [normalized];
	const results = new Set([normalized]);
	const add = (value: string | undefined) => {
		if (value) results.add(value);
	};
	if (isAbsolute(pattern)) {
		if (isExistingEntry(pattern)) add(escapeGlobLiteral(toPosixPath(canonicalizePathWithoutLeafSymlink(pattern))));
	} else {
		for (const dir of baseDirs) {
			const resolved = resolvePath(pattern, dir);
			if (isExistingEntry(resolved))
				add(escapeGlobLiteral(toPosixPath(canonicalizePathWithoutLeafSymlink(resolved))));
		}
	}
	const seen = new Set([normalized]);
	const worklist = [normalized];
	for (let wi = 0; wi < worklist.length; wi++) {
		const p = worklist[wi]!;
		let parsed: Minimatch;
		try {
			parsed = new Minimatch(p, { optimizationLevel: 0, nobrace: true });
		} catch {
			continue;
		}
		if (parsed.negate || parsed.comment || parsed.empty) continue;
		const [row, rawParts] = [parsed.set[0], parsed.globParts[0]];
		if (!row || !rawParts || rawParts.length !== row.length) continue;
		const brace = findFirstExpandableBrace(p);
		const braceSlice = brace ? p.slice(brace.start, brace.end + 1) : undefined;
		const bracePart = brace ? rawParts.findIndex((part) => findFirstExpandableBrace(part) !== undefined) : -1;
		const magicIndex = row.findIndex((part) => typeof part !== "string");
		const stopAt =
			brace && bracePart >= 0 ? (magicIndex >= 0 ? Math.min(magicIndex, bracePart) : bracePart) : magicIndex;
		if (stopAt !== 0 && !(brace && bracePart < 0)) {
			const prefixParts =
				stopAt > 0
					? row.slice(0, stopAt)
					: row.length > 1 && typeof row[row.length - 1] === "string"
						? row.slice(0, -1)
						: undefined;
			const suffix = stopAt > 0 ? rawParts.slice(stopAt).join("/") : escapeGlobLiteral(String(row[row.length - 1]));
			const prefix = prefixParts?.filter((part): part is string => typeof part === "string");
			if (prefixParts && prefix && prefix.length === prefixParts.length) {
				const dirPrefix = prefix.length === 1 && prefix[0] === "" ? "/" : prefix.join("/");
				if (isAbsolute(dirPrefix)) add(canonicalizeGlobPrefix(dirPrefix, suffix));
				else for (const dir of baseDirs) add(canonicalizeGlobPrefix(dirPrefix, suffix, dir));
			}
		}
		if (brace && braceSlice && (braceSlice.includes("/") || p.indexOf("/", brace.end) !== -1)) {
			const remaining = MAX_BRACE_WORKLIST - seen.size;
			const expanded = braceExpand(braceSlice, { braceExpandMax: remaining + 1 });
			if (expanded.length > remaining)
				throw new Error(`Glob pattern brace expansion exceeded ${MAX_BRACE_WORKLIST} entries: ${pattern}`);
			for (const alt of expanded) {
				const next = `${p.slice(0, brace.start)}${alt}${p.slice(brace.end + 1)}`;
				if (!seen.has(next)) {
					seen.add(next);
					worklist.push(next);
				}
			}
		}
	}
	return [...results];
}
function expandExactPatternCandidates(pattern: string, baseDirs: readonly string[]): string[] {
	const normalized = toPosixPath(pattern);
	const results = [normalized];
	const add = (value: string) => {
		if (!results.includes(value)) results.push(value);
	};
	if (isAbsolute(pattern)) add(toPosixPath(canonicalizePathWithoutLeafSymlink(pattern)));
	else if (pattern.includes("/") || pattern.includes("\\")) {
		for (const dir of baseDirs) add(toPosixPath(canonicalizePathWithoutLeafSymlink(resolvePath(pattern, dir))));
	}
	return results;
}
function getResourceProfileMatchCandidates(
	resourcePath: string,
	baseDir: string | readonly string[],
): readonly string[] {
	const baseDirs = typeof baseDir === "string" ? [baseDir] : baseDir.length > 0 ? baseDir : [""];
	const canonicalNoLeaf =
		!resourcePath.startsWith("<") && isAbsolute(resourcePath)
			? canonicalizePathWithoutLeafSymlink(resourcePath)
			: undefined;
	const paths = canonicalNoLeaf && canonicalNoLeaf !== resourcePath ? [resourcePath, canonicalNoLeaf] : [resourcePath];
	const candidates = new Set<string>();
	for (const p of paths) {
		const parentDir = dirname(p);
		candidates.add(basename(p));
		candidates.add(toPosixPath(p));
		candidates.add(basename(parentDir));
		candidates.add(toPosixPath(parentDir));
	}
	for (const dir of baseDirs) {
		if (!dir) continue;
		const resolvedBase = resolvePath(dir);
		const canonicalBase = !resourcePath.startsWith("<") ? canonicalizePath(resolvedBase) : resolvedBase;
		const bases = canonicalBase !== resolvedBase ? [resolvedBase, canonicalBase] : [resolvedBase];
		for (const b of bases) {
			for (const p of paths) {
				candidates.add(toPosixPath(relative(b, p)));
				candidates.add(toPosixPath(relative(b, dirname(p))));
			}
		}
	}
	return [...candidates];
}
// Cache default-option globs across files and reloads, never one entry per candidate.
const resourceGlobs = new Map<string, { glob: Minimatch; count: number }>();
export function matchesResourceProfilePattern(
	resourcePath: string,
	patterns: string[],
	baseDir: string | readonly string[] = "",
): boolean {
	if (patterns.length === 0) return false;
	const candidates = getResourceProfileMatchCandidates(resourcePath, baseDir);
	const baseDirs = normalizeBaseDirs(baseDir);
	const nocase = process.platform === "win32" && isPathLikeResource(resourcePath, baseDirs);
	return patterns.some((pattern) => {
		let remaining = MAX_BRACE_WORKLIST;
		const fail = () => {
			throw new Error(`Glob pattern brace expansion exceeded ${MAX_BRACE_WORKLIST} entries: ${pattern}`);
		};
		return expandGlobPatternCandidates(pattern, baseDirs).some((normalizedPattern) => {
			const cacheKey = `${nocase ? "i:" : "s:"}${normalizedPattern}`;
			let entry = resourceGlobs.get(cacheKey);
			if (!entry) {
				const unnegated = normalizedPattern.replace(/^!+/, "");
				const count =
					normalizedPattern.startsWith("#") || !unnegated.includes("{")
						? 1
						: braceExpand(unnegated, { braceExpandMax: remaining + 1 }).length;
				if (count > remaining) fail();
				const opts = { braceExpandMax: count, ...(nocase ? { nocase: true, windowsNoMagicRoot: false } : {}) };
				entry = { glob: new Minimatch(normalizedPattern, opts), count };
				if (resourceGlobs.size >= 1024) resourceGlobs.delete(resourceGlobs.keys().next().value!);
				resourceGlobs.set(cacheKey, entry);
			}
			if (entry.count > remaining) fail();
			remaining -= entry.count;
			return candidates.some((candidate) => entry.glob.match(candidate));
		});
	});
}
/** An explicit block overrides a matching allow. An empty allow list imposes no restriction. */
export function resourceProfileAllowsPath(
	filter: Required<ResourceProfileFilterSettings>,
	resourcePath: string,
	baseDir: string | readonly string[],
): boolean {
	return (
		(filter.allow.length === 0 || matchesResourceProfilePattern(resourcePath, filter.allow, baseDir)) &&
		!matchesResourceProfilePattern(resourcePath, filter.block, baseDir)
	);
}
function matchesExactResourceProfilePattern(
	resourcePath: string,
	patterns: string[],
	baseDir: string | readonly string[],
): boolean {
	if (patterns.length === 0) return false;
	const candidates = getResourceProfileMatchCandidates(resourcePath, baseDir);
	const baseDirs = normalizeBaseDirs(baseDir);
	const nocase = process.platform === "win32" && isPathLikeResource(resourcePath, baseDirs);
	const candidateList = nocase ? candidates.map((c) => c.toLowerCase()) : candidates;
	return patterns.some((pattern) => {
		const withoutRelativePrefix = pattern.startsWith("./") || pattern.startsWith(".\\") ? pattern.slice(2) : pattern;
		return expandExactPatternCandidates(withoutRelativePrefix, baseDirs).some((variant) =>
			candidateList.includes(nocase ? variant.toLowerCase() : variant),
		);
	});
}
/** Whether a resource entry overrides inclusion instead of naming a source. */
export function isResourceOverridePattern(pattern: string): boolean {
	return pattern.startsWith("!") || pattern.startsWith("+") || pattern.startsWith("-");
}
/** Select ordinary matches first and append reinstated resources in source order. A literal minus wins last. */
export function selectResourcePaths(
	paths: readonly string[],
	patterns: readonly string[],
	baseDir: string | readonly string[],
): Set<string> {
	if (!patterns.length) return new Set(paths);
	const allow: string[] = [],
		block: string[] = [],
		force: string[] = [],
		disable: string[] = [];
	for (const pattern of patterns) {
		switch (pattern[0]) {
			case "+":
				force.push(pattern.slice(1));
				break;
			case "-":
				disable.push(pattern.slice(1));
				break;
			case "!":
				block.push(pattern.slice(1));
				break;
			default:
				allow.push(pattern);
		}
	}
	const filter = { allow, block };
	const selected = new Set<string>();
	const restored: string[] = [];
	for (const path of paths) {
		if (matchesExactResourceProfilePattern(path, disable, baseDir)) continue;
		if (resourceProfileAllowsPath(filter, path, baseDir)) selected.add(path);
		else if (matchesExactResourceProfilePattern(path, force, baseDir)) restored.push(path);
	}
	for (const path of restored) selected.add(path);
	return selected;
}
export function normalizeResourceProfileNames(value: unknown): string[] {
	const values = new Set<string>();
	const add = (candidate: unknown) => {
		if (Array.isArray(candidate)) {
			for (const item of candidate) add(item);
			return;
		}
		if (typeof candidate === "string") {
			for (const part of candidate.split(",")) {
				const trimmed = part.trim();
				if (trimmed) values.add(trimmed);
			}
		}
	};
	add(value);
	return [...values];
}
export function hasExplicitActiveResourceProfileSelection(settings: Settings): boolean {
	return Object.hasOwn(settings, "activeResourceProfiles") || Object.hasOwn(settings, "activeResourceProfile");
}
export function hasExplicitEmptyActiveResourceProfileSelection(settings: Settings): boolean {
	return (
		Object.hasOwn(settings, "activeResourceProfiles") &&
		normalizeResourceProfileNames(settings.activeResourceProfiles).length === 0
	);
}
export function normalizeActiveResourceProfiles(settings: Settings): string[] {
	// The array form is canonical when present, including an explicit empty array. Falling through
	// from `activeResourceProfiles: []` to the scalar alias would resurrect a lower-precedence or
	// legacy selection and makes it impossible to persist a durable "none" choice.
	const values = Object.hasOwn(settings, "activeResourceProfiles")
		? normalizeResourceProfileNames(settings.activeResourceProfiles)
		: normalizeResourceProfileNames(settings.activeResourceProfile);
	if (
		values.length === 0 &&
		!hasExplicitActiveResourceProfileSelection(settings) &&
		settings.resourceProfiles?.default
	) {
		values.push("default");
	}
	return values;
}
/**
 * @deprecated Reads the earlier disabledResources key as a block filter; replaced by the resource profile filters. Remove when no settings file holds disabledResources.
 */
export function collectLegacyDisabledFilterFromSettings(
	settings: Settings,
	kind: ResourceProfileKind,
): ResourceProfileFilterSettings {
	const legacyDisabled = settings.disabledResources?.[kind];
	return Array.isArray(legacyDisabled) ? { block: legacyDisabled } : {};
}
export function isResourceDisabledByTopLevelOverrides(
	settings: Settings,
	kind: ResourceProfileKind,
	resourcePath: string,
	baseDir: string | readonly string[],
): boolean {
	if (kind === "agents" || kind === "tools") return false;
	const entries = settings[kind];
	if (!Array.isArray(entries)) return false;
	const overrides = entries.filter(isResourceOverridePattern);
	if (overrides.length === 0) return false;
	const baseDirs = typeof baseDir === "string" ? [baseDir] : baseDir.length > 0 ? baseDir : [""];
	return baseDirs.some((dir) => !selectResourcePaths([resourcePath], overrides, dir).has(resourcePath));
}
export function mergeResourceProfileFilters(
	filters: readonly (ResourceProfileFilterSettings | undefined)[],
): Required<ResourceProfileFilterSettings> {
	const allow = new Set<string>();
	const block = new Set<string>();
	for (const filter of filters) {
		if (Array.isArray(filter?.allow)) for (const pattern of filter.allow) allow.add(pattern);
		if (Array.isArray(filter?.block)) for (const pattern of filter.block) block.add(pattern);
	}
	return { allow: [...allow], block: [...block] };
}
export function parseTimeoutSetting(value: unknown, settingName: string): number | undefined {
	const timeoutMs = parseHttpIdleTimeoutMs(value);
	if (timeoutMs !== undefined) {
		return timeoutMs;
	}
	if (value !== undefined) {
		throw new Error(`Invalid ${settingName} setting: ${String(value)}`);
	}
	return undefined;
}
/**
 * True when a stall block still carries the pre-split, class-less bounds.
 *
 * @deprecated Detects the pre-split, class-less stall bounds still present in settings; remove when the settings warning for them is retired.
 */
export function hasLegacyStreamStallBounds(stall: StreamStallBudgetSettings | undefined): boolean {
	return stall?.connectMs !== undefined || stall?.activeIdleMs !== undefined || stall?.quietIdleMs !== undefined;
}
/** Stall bounds must be strictly positive — 0 is not "disabled" here (it would stall instantly). */
export function parseStallBoundMs(value: unknown, settingName: string): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		throw new Error(`Invalid ${settingName} setting: ${String(value)}`);
	}
	return Math.floor(value);
}
export const DEFAULT_MAX_OUTPUT_TOKENS = 32_768;
/** Policy: non-integer (including non-finite) or out-of-range -> fallback; never clamped. */
export function sanitizeIntegerSetting<T extends number | undefined>(
	value: unknown,
	fallback: T,
	min: number,
	max: number,
): number | T {
	if (typeof value !== "number" || !Number.isInteger(value)) return fallback;
	if (value < min || value > max) return fallback;
	return value;
}
/** Policy: non-finite -> fallback; out-of-range -> fallback; never clamped. */
export function sanitizeNumberSetting<T extends number | undefined>(
	value: unknown,
	fallback: T,
	min: number,
	max: number,
): number | T {
	const finite = finiteNumberOrUndefined(value);
	if (finite === undefined) return fallback;
	if (finite < min || finite > max) return fallback;
	return finite;
}
function workerRoutes(value: unknown): string[] | undefined {
	if (!Array.isArray(value) || value.length > MAX_WORKER_ROUTE_PROVIDERS) return undefined;
	const routes: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string" || entry.length > 200) return undefined;
		const route = entry.trim();
		if (!route) return undefined;
		routes.push(route);
	}
	return routes;
}
/** Normalize one precedence layer before merging so malformed overrides cannot widen lower-scope authority. */
export function normalizeWorkerDelegationLayer(
	value: unknown,
	reportDiagnostic?: WorkerDelegationDiagnosticReporter,
): WorkerDelegationSettings | undefined {
	if (!isPlainRecord(value)) {
		if (value !== undefined)
			reportDiagnostic?.("workerDelegation must be an object; the configured value was ignored");
		return undefined;
	}
	const normalized: WorkerDelegationSettings = {};
	const invalid = (field: keyof WorkerDelegationSettings, expectation: string) =>
		reportDiagnostic?.(`workerDelegation.${field} must be ${expectation}; the configured value was ignored`);
	const flag = (field: "enabled" | "writeEnabled" | "reportHandshake") => {
		if (!Object.hasOwn(value, field)) return;
		const candidate = value[field];
		if (typeof candidate === "boolean") normalized[field] = candidate;
		else invalid(field, "a boolean");
	};
	const limit = (field: "maxUsd" | "maxWallClockMs" | "haltReportDeadlineMs", min: number, max: number) => {
		if (!Object.hasOwn(value, field)) return;
		const sanitize = field === "maxUsd" ? sanitizeNumberSetting : sanitizeIntegerSetting;
		const candidate = sanitize(value[field], undefined, min, max);
		if (candidate !== undefined) normalized[field] = candidate;
		else invalid(field, `${field === "maxUsd" ? "a finite number" : "a safe integer"} between ${min} and ${max}`);
	};
	flag("enabled");
	if (Object.hasOwn(value, "orchestrationProfile")) {
		const profile = value.orchestrationProfile;
		const id = typeof profile === "string" ? profile.trim() : "";
		if (id && id.length <= MAX_ORCHESTRATION_IDENTIFIER_LENGTH) normalized.orchestrationProfile = id;
		else
			invalid(
				"orchestrationProfile",
				`a nonempty string of at most ${MAX_ORCHESTRATION_IDENTIFIER_LENGTH} characters`,
			);
	}
	limit("maxUsd", 0, MAX_WORKER_DELEGATION_MAX_USD);
	limit("maxWallClockMs", 0, MAX_WORKER_DELEGATION_MAX_WALL_CLOCK_MS);
	flag("writeEnabled");
	flag("reportHandshake");
	limit("haltReportDeadlineMs", 1, MAX_WORKER_DELEGATION_HALT_REPORT_DEADLINE_MS);
	if (Object.hasOwn(value, "account")) {
		const account = value.account as WorkerAccountPolicy;
		if (WORKER_ACCOUNT_POLICIES.includes(account)) normalized.account = account;
		else invalid("account", `one of ${WORKER_ACCOUNT_POLICIES.join(", ")}`);
	}
	if (Object.hasOwn(value, "routeProviders")) {
		const routes = workerRoutes(value.routeProviders);
		if (routes) normalized.routeProviders = routes;
		else
			invalid(
				"routeProviders",
				`an array of at most ${MAX_WORKER_ROUTE_PROVIDERS} nonempty strings (provider or provider/modelId)`,
			);
	}
	if (Object.hasOwn(value, "routeProvidersByRole")) {
		const roles = value.routeProvidersByRole;
		let byRole: Record<string, string[]> | undefined = isPlainRecord(roles) ? Object.create(null) : undefined;
		if (byRole) {
			for (const [role, entries] of Object.entries(roles as Record<string, unknown>)) {
				const routes = workerRoutes(entries);
				const key = role.trim();
				if (!key || !routes) {
					byRole = undefined;
					break;
				}
				byRole[key] = routes;
			}
		}
		if (byRole) normalized.routeProvidersByRole = byRole;
		else invalid("routeProvidersByRole", "an object of role -> array of provider or provider/modelId strings");
	}
	if (Object.hasOwn(value, "thinking")) {
		const thinking = value.thinking as WorkerThinkingPolicy;
		if (WORKER_THINKING_POLICIES.includes(thinking)) normalized.thinking = thinking;
		else invalid("thinking", `one of ${WORKER_THINKING_POLICIES.join(", ")}`);
	}
	const outcomes = normalizeWorkerOutcomeSettings(value.outcomes, reportDiagnostic);
	if (outcomes) normalized.outcomes = outcomes;
	return normalized;
}
export function mergeWorkerDelegationLayers(...layers: unknown[]): WorkerDelegationSettings | undefined {
	let merged: WorkerDelegationSettings | undefined;
	for (const layer of layers) {
		const normalized = normalizeWorkerDelegationLayer(layer);
		if (!normalized) continue;
		const outcomes = mergeWorkerOutcomeSettings(merged?.outcomes, normalized.outcomes);
		merged = { ...(merged ?? {}), ...normalized, ...(outcomes ? { outcomes } : {}) };
	}
	return merged;
}
/** Validate a memory system value; returns true only for known, allowed values. */
export function isValidMemorySystem(value: unknown): value is MemorySystem {
	return typeof value === "string" && (value === "okf" || value === "icm");
}
/** The mandatory default: legacy OKF memory runs only when explicitly selected. */
export function resolveMemorySystem(value: unknown): MemorySystem {
	return isValidMemorySystem(value) ? value : "icm";
}
export { VALID_THINKING_LEVELS } from "../../kernel/thinking-level.ts";
export { isThinkingLevel };
export function isRelativeProfilePath(value: string): boolean {
	return value.startsWith("./") || value.startsWith("../");
}
function normalizeProfileResources(value: unknown, runtime: boolean, baseDir?: string): ResourceProfileSettings {
	if (!isRecordObject(value)) throw new Error("resources must be an object");
	const result: ResourceProfileSettings = {};
	for (const kind of RESOURCE_PROFILE_KINDS) {
		const filter = value[kind];
		if (filter === undefined) continue;
		if (!isRecordObject(filter)) throw new Error(`${runtime ? kind : "resource profile"} filter must be an object`);
		const normalized = normalizeResourceProfileFilter(filter);
		if (runtime) {
			for (const key of ["allow", "block"] as const) {
				normalized[key] = normalized[key]?.map((pattern) => {
					const trimmed = pattern.trim();
					return baseDir && isRelativeProfilePath(trimmed)
						? resolvePath(trimmed, baseDir, { trim: true })
						: trimmed;
				});
			}
		}
		result[kind] = normalized;
	}
	return result;
}
export function normalizeModelRouterSettings(
	value: unknown,
	source: "settings" | "resourceProfile" = "settings",
): ModelRouterSettings | undefined {
	if (!isRecordObject(value)) return undefined;
	const settings: ModelRouterSettings = {};
	for (const key of ["enabled", "fitnessGate"] as const) {
		if (typeof value[key] === "boolean") settings[key] = value[key];
	}
	for (const key of ["cheapModel", "mediumModel", "expensiveModel", "learningModel", "executorModel"] as const) {
		const candidate = value[key];
		if (typeof candidate !== "string") continue;
		const trimmed = candidate.trim();
		if (trimmed) settings[key] = trimmed;
	}
	for (const key of ["cheapThinking", "mediumThinking", "expensiveThinking", "executorThinking"] as const) {
		const candidate = source === "resourceProfile" ? normalizeProfileThinking(value[key], key) : value[key];
		if (isThinkingLevel(candidate)) settings[key] = candidate;
	}
	// Resource profiles control tier pins and switches only. Selection and team policy belong to settings.
	if (source === "settings") {
		if (isOneOf(MODEL_ROUTER_SELECTION_MODES, value.selectionMode)) settings.selectionMode = value.selectionMode;
		if (isOneOf(MODEL_ROUTER_POOL_PREFERENCES, value.poolPreference)) settings.poolPreference = value.poolPreference;
		if (isOneOf(HMOE_PRESETS, value.hmoePreset)) settings.hmoePreset = value.hmoePreset;
		if (isOneOf(HMOE_TEAM_STRATEGIES, value.hmoeTeamStrategy)) settings.hmoeTeamStrategy = value.hmoeTeamStrategy;
		if (isOneOf(HMOE_INDEPENDENCE_LEVELS, value.hmoeIndependence)) settings.hmoeIndependence = value.hmoeIndependence;
		if (isOneOf(HMOE_PREFERENCES, value.hmoePreference)) settings.hmoePreference = value.hmoePreference;
		const weights = normalizeHmoeWeights(value.hmoeWeights);
		if (weights) settings.hmoeWeights = weights;
	}
	return Object.keys(settings).length > 0 ? settings : undefined;
}
/** File edits keep relative patterns and stored router fields. Activation resolves paths and admits only profile pins. */
export function normalizeProfileDefinition(
	parsed: unknown,
	fallbackName: string | undefined,
	source: "settings" | "resourceProfile",
	baseDir?: string,
): ProfileDefinitionInput & { name: string } {
	const runtime = source === "resourceProfile";
	if (!isRecordObject(parsed))
		throw new Error(runtime ? "profile JSON must be an object" : "profile file must contain a JSON object");
	const text = (value: unknown) => (typeof value === "string" ? value.trim() || undefined : undefined);
	const name = text(parsed.name) ?? fallbackName;
	if (!name) throw new Error("profile name is required");
	return {
		name,
		description: text(parsed.description),
		model: text(parsed.model),
		thinking: runtime
			? normalizeProfileThinking(parsed.thinking, "thinking")
			: isThinkingLevel(parsed.thinking)
				? parsed.thinking
				: undefined,
		modelRouter: normalizeModelRouterSettings(parsed.modelRouter, source),
		soul: text(parsed.soul),
		resources: normalizeProfileResources(parsed.resources ?? {}, runtime, baseDir),
	};
}
export function parseProfileFileDefinition(content: string, fallbackName?: string): ProfileDefinitionInput {
	return normalizeProfileDefinition(JSON.parse(stripBom(content)), fallbackName, "settings");
}
export type WorkerDelegationDiagnosticReporter = (message: string) => void;
