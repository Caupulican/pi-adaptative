/**
 * Typed path SSOT for everything machine-managed under `<agentDir>` (`~/.pi/agent/` by default,
 * `getAgentDir()` in `../config.ts`). Every writer that persists machine data (stores, caches, managed
 * runtimes/models, cross-process coordination) MUST resolve its path through one of the accessors
 * below instead of hand-rolling `join(agentDir, …)` — that ad-hoc pattern is exactly how root-level
 * stragglers like `trust.json` accumulated, and nothing stopped the next writer from doing it again.
 *
 * Canonical layout:
 * ```
 * <agentDir>/
 *   auth.json settings.json repo-tiers.json models.json keybindings.json MEMORY.md …   user CONFIG/MEMORY (root, kept)
 *   okf-memory/                                                                            authored OKF memory (root, kept)
 *   graph-memory/                                                                          operator-supplied graph (root, kept; read-only to the harness)
 *   ESTOP AGENTS.md CLAUDE.md GEMINI.md                                                    operator-owned root files (kept)
 *   memory/                                                                                project hot MEMORY.md + ICM bundles (root, kept)
 *   skills/ extensions/ prompts/ themes/ profiles/                                        user RESOURCES (root, kept)
 *     profiles/directories/<workspace-hash>/settings.json                                 directory overlays
 *   state/     durable machine state (model adaptation/fitness, tool performance,
 *              learning observations, trust decisions, config backups, …)                 -- stateDir/stateFile
 *   cache/     rebuildable, safe to delete (tool-path probes, jiti transform cache, uv)    -- cacheDir/cacheFile
 *   run/       session-scoped cowork bridge sockets and generated lazygit overlays
 *   work/      transient/scratch, delegated to work-directory.ts (tenant/run/lease),
 *              including context/sessions/<session-id>/{gc,artifacts}                     -- re-exported below
 *   runtimes/<kind>  models/<kind>                                                         -- runtimesDir/modelsDir
 *   npm/ git/ sessions/                                                                    -- npmDir/gitDir/sessionsDir
 *   logs/harness/harness-<date>.jsonl  the harness's own log (kernel/harness-log.ts)      -- harnessLogDir
 *   collaboration/herdr/config.toml    the collaboration backend's managed config         -- collaborationDir
 *   bots/<id>/                         one bot's home: profile.json, sessions/, session.json, -- botHomeDir
 *                                      host.lock, host-state.json, history.json, closed-goal.json,
 *                                      typesafe-reviews/ (read only),
 *                                      orchestration/ (its sessions' orchestration home)
 *   state/orchestration/              the owner's orchestration home                         -- ownerOrchestrationHome
 *     peer-sessions/<digest>.json     bounded project reviewer history                      -- peerSessionFile
 *     bot-replies/                    bots' answers to the orchestrator's asks, per session  -- rootBotRepliesDir
 *     sessions/<session-key>/         one foreground-session-owned control-plane bundle      -- orchestrationSessionDir
 *       peer-reviews/<digest>.json    unpublished results until branch publication         -- pendingPeerReviewFile
 *       worker-context-forks/<identity-digest>-<content-digest>.json                       -- immutable birth snapshots
 *     deletions/<session-key>.json    bundle tombstone (+ `.leases.json` lifetime leases)    -- orchestrationSessionDeletionFile
 *   worktrees/<repo-slug>/<laneKey>   durable lane checkouts (core/worktree-sync)           -- worktreesDir
 * ```
 *
 * Every accessor takes `agentDir` as an explicit, required first argument -- deliberately mirroring
 * `work-directory.ts`'s existing `getWorkRoot(agentDir)` convention rather than defaulting to
 * `getAgentDir()` internally. Several real callers (stores' `forAgentDir`, test harnesses with a temp
 * agentDir) build paths for a NON-default agentDir; a hidden default would silently resolve the wrong
 * root for those callers instead of failing loudly. Callers operating on the process-wide default pass
 * `getAgentDir()` explicitly at the call site. The session-bundle builders (`orchestrationSessionDir`
 * and everything beneath it) take the session's `OrchestrationHome` instead, decided once where the
 * session is composed; only process-wide readers build the owner's home from an agentDir.
 *
 * These accessors are pure path builders -- no directory creation, no I/O. Every existing writer
 * already creates its parent directory at write time (see `util/atomic-file.ts`'s
 * `mkdirSync(dirname(filePath), { recursive: true })`), so duplicating that here would be redundant
 * and would blur the "pure function" contract readers rely on.
 */

import { join } from "node:path";
import {
	type OrchestrationHome,
	orchestrationSessionDeletionFile,
	orchestrationSessionDir,
	orchestrationSessionsDir,
	ownerOrchestrationHome,
	workerConversationSessionsDir,
} from "../../kernel/session/session-bundle-paths.ts";
import { sessionsDir, stateDir, stateFile } from "../../kernel/storage/paths.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { isSha256Hex } from "../util/value-guards.ts";

export {
	type OrchestrationHome,
	orchestrationSessionDeletionFile,
	orchestrationSessionDir,
	orchestrationSessionsDir,
	ownerOrchestrationHome,
	sessionsDir,
	stateDir,
	stateFile,
	workerConversationSessionsDir,
};

import {
	acquireWorkRun,
	assertPortablePathSegment,
	boundedWorkRetention,
	createWorkRunId,
	getProcessWorkRun,
	getWorkRoot,
	getWorkRunDir,
	getWorkTenantDir,
	hasActiveWorkRunLease,
	isPortablePathSegment,
	pruneWorkTenant,
	removeWorkRun,
} from "../../utils/work-directory.ts";

/**
 * `<agentDir>/logs` -- the harness's own log tree. Declared once, here: `AGENT_ROOT_DIRECTORY_NAMES` marks it an expected
 * root entry, so the layout report never calls a directory the harness creates itself unexpected.
 */
export const HARNESS_LOG_ROOT_NAME = "logs";

/** `<agentDir>/bots` -- the homes of the bots that run as sessions of their own. */
export const BOTS_DIR_NAME = "bots";

/** `<agentDir>/collaboration` -- the collaboration backend's own configuration (`collaboration/herdr/config.toml`). */
export const COLLABORATION_DIR_NAME = "collaboration";

const COWORK_RUNS_DIR_NAME = "run";

export const REPO_TIERS_FILE_NAME = "repo-tiers.json";

/** Root entries reserved for user-authored configuration and memory. */
export const AGENT_ROOT_FILE_NAMES = [
	"auth.json",
	"settings.json",
	REPO_TIERS_FILE_NAME,
	"models.json",
	"keybindings.json",
	"MEMORY.md",
	"USER.md",
	"SYSTEM.md",
	"APPEND_SYSTEM.md",
	// The agent's identity: its name (front matter `name:` or the first `# ` heading) opens the system prompt.
	"soul.md",
	// Global context files the resource loader reads from the agent root (any casing it accepts).
	"AGENTS.md",
	"AGENTS.MD",
	"CLAUDE.md",
	"CLAUDE.MD",
	"GEMINI.md",
	"GEMINI.MD",
	// Operator-owned machine-wide emergency-stop sentinel (`/estop`, or `touch`); see provider-admission/emergency-stop.ts.
	"ESTOP",
] as const;

/** Root entries reserved for user resources and machine-managed storage classes. */
export const AGENT_ROOT_DIRECTORY_NAMES = [
	"okf-memory",
	"memory",
	// Optional operator-supplied knowledge graph (`graph-memory/graph.json`); the harness only reads it.
	"graph-memory",
	"skills",
	"extensions",
	"prompts",
	"themes",
	"profiles",
	"pipelines",
	"state",
	"cache",
	"bin",
	"work",
	COWORK_RUNS_DIR_NAME,
	"runtimes",
	"models",
	"sessions",
	"npm",
	"git",
	"worktrees",
	// Channel tokens and per-channel journals (`channels/<name>.json`).
	"channels",
	// One home per bot (`bots/<id>/`): its profile, its own session files and its memory.
	BOTS_DIR_NAME,
	// The remote link: this machine's identity, the hub's config and joined machines' secrets, joins, chats and the host lock.
	"remote",
	// The harness's own log (`logs/harness/harness-<date>.jsonl`).
	HARNESS_LOG_ROOT_NAME,
	// The collaboration backend's managed configuration (`collaboration/herdr/config.toml`).
	COLLABORATION_DIR_NAME,
] as const;

const AGENT_ROOT_ENTRY_NAMES = new Set<string>([...AGENT_ROOT_FILE_NAMES, ...AGENT_ROOT_DIRECTORY_NAMES]);

export function isCanonicalAgentRootEntry(name: string): boolean {
	return AGENT_ROOT_ENTRY_NAMES.has(name);
}

/** `<agentDir>/<name>` -- a root-level user config/memory file (auth.json, settings.json, MEMORY.md, …). */
export function configFile(agentDir: string, name: string): string {
	return join(agentDir, name);
}

/**
 * `<agentDir>/memory/projects/<project-key>` -- the project's hot memory (its own MEMORY.md), keyed
 * like OKF so one derivation names both. The global MEMORY.md keeps facts true in any task.
 */
export function projectMemoryDir(agentDir: string, projectKey: string): string {
	if (!/^[a-f0-9]{16}$/i.test(projectKey)) {
		throw new TypeError("Project memory key must be a 16-character hexadecimal digest.");
	}
	return join(projectMemoryRoot(agentDir), projectKey.toLowerCase());
}

/** Canonical private storage for learned knowledge and project memory, including SQLite journals and backups. */
export function agentMemoryDir(agentDir: string): string {
	return join(agentDir, "memory");
}

/** `<agentDir>/memory/projects` -- every project's hot memory; private to the main lane. */
export function projectMemoryRoot(agentDir: string): string {
	return join(agentMemoryDir(agentDir), "projects");
}

/** Canonical learned knowledge in the user ICM catalog; shared across project conversations. */
export function knowledgeDatabaseFile(agentDir: string): string {
	return join(agentMemoryDir(agentDir), "knowledge.sqlite");
}

/** Managed-state sidecar for a project's MEMORY.md (drift detection, like the global files). */
export function managedProjectMemoryStateFile(agentDir: string, projectKey: string): string {
	return stateFile(
		agentDir,
		"memory",
		"file-store",
		"projects",
		`${projectKey.toLowerCase()}.MEMORY.md.pi-managed.json`,
	);
}

/** `<agentDir>/channels` -- channel tokens and each channel's journal of inbound messages, turns and drafts. */
export function channelsDir(agentDir: string): string {
	return join(agentDir, "channels");
}

/**
 * `<agentDir>/state/host-transitions.jsonl` -- the harness's own writes to the files the protected-path watch explains
 * (settings, the remote link's files): every process appends to it and every process reads it, so a write one session
 * made is the host's to every other session watching the same files.
 */
export function hostTransitionsFile(agentDir: string): string {
	return join(stateDir(agentDir), "host-transitions.jsonl");
}

/**
 * `<agentDir>/remote` -- the remote link: this machine's identity, the hub's config, every joined machine's secret, joins,
 * the chats with machines, the placed-job stores and the host lock. Private to the harness, not to any lane.
 */
export function remoteDir(agentDir: string): string {
	return join(agentDir, "remote");
}

/** `<agentDir>/okf-memory` -- user-authored durable OKF memory documents. */
export function okfMemoryDir(agentDir: string): string {
	return join(agentDir, "okf-memory");
}

/** `<agentDir>/okf-memory/projects/<project-key>` -- managed project-isolated OKF records. */
export function okfProjectMemoryDir(agentDir: string, projectKey: string): string {
	if (!/^[a-f0-9]{16}$/i.test(projectKey)) {
		throw new TypeError("OKF project key must be a 16-character hexadecimal digest.");
	}
	return join(okfMemoryDir(agentDir), "projects", projectKey.toLowerCase());
}

/** `<agentDir>/state/steering/certificates.json` -- durable System One steering certificates. */
export function steeringCertificatesFile(agentDir: string): string {
	return stateFile(agentDir, "steering", "certificates.json");
}

/** `<agentDir>/state/continuous-chat-spend.json` -- the chat summaries' spend for the current day, shared by every project. */
export function continuousChatSpendFile(agentDir: string): string {
	return stateFile(agentDir, "continuous-chat-spend.json");
}

/** `<agentDir>/bots` -- every bot's home: the bots' own session files and profiles, private to the harness like `sessions/`. */
export function botsDir(agentDir: string): string {
	return join(agentDir, BOTS_DIR_NAME);
}

/**
 * The directory name of a bot's home: the id itself when it is a lowercase portable segment, else a readable slug of it
 * with a digest of the exact id. Bot ids keep their case and may be longer than a segment, so two ids can differ only
 * by case: the digest keeps their homes apart on a case-insensitive disk.
 */
export function botHomeName(botId: string): string {
	if (isPortablePathSegment(botId) && !botId.includes(".")) return botId;
	const slug =
		botId
			.toLowerCase()
			.replace(/[^a-z0-9_-]+/g, "-")
			.replace(/^[^a-z0-9]+/, "")
			.slice(0, 40) || "bot";
	return `${slug}-${sha256Hex(botId).slice(0, 12)}`;
}

/** `<agentDir>/bots/<name>` -- one bot's home (`botHomeName`). */
export function botHomeDir(agentDir: string, botId: string): string {
	return join(botsDir(agentDir), botHomeName(botId));
}

/** `<home>/profile.json` -- the profile of the bot whose home is `homeDir`; a home without one is no bot's. */
export function botHomeProfileFile(homeDir: string): string {
	return join(homeDir, "profile.json");
}

/** `<agentDir>/bots/<id>/sessions` -- the bot's own root session files. */
export function botSessionsDir(agentDir: string, botId: string): string {
	return botHomeSessionsDir(botHomeDir(agentDir, botId));
}

/** `<home>/sessions` -- the session files of the bot whose home is `homeDir`. */
export function botHomeSessionsDir(homeDir: string): string {
	return join(homeDir, "sessions");
}

/** `<agentDir>/bots/<id>/host.lock` -- names the one process that hosts the bot's session. */
export function botHostLockFile(agentDir: string, botId: string): string {
	return botHomeHostLockFile(botHomeDir(agentDir, botId));
}

/** `<home>/host.lock` -- the host lock of the bot whose home is `homeDir`. */
export function botHomeHostLockFile(homeDir: string): string {
	return join(homeDir, "host.lock");
}

/** `<agentDir>/bots/<id>/host-state.json` -- what the hosting process says its session for the bot is doing. */
export function botHostStateFile(agentDir: string, botId: string): string {
	return botHomeHostStateFile(botHomeDir(agentDir, botId));
}

/** `<home>/host-state.json` -- the host state of the bot whose home is `homeDir`. */
export function botHomeHostStateFile(homeDir: string): string {
	return join(homeDir, "host-state.json");
}

/** `<agentDir>/bots/<id>/history.json` -- the bot's earlier worker conversations, by reference (never copies). */
export function botHistoryFile(agentDir: string, botId: string): string {
	return join(botHomeDir(agentDir, botId), "history.json");
}

/**
 * `<agentDir>/bots/<id>/closed-goal.json` -- the goal the bot's session held when it last closed, which does not open it
 * again (`bots/bot-closed-goal.ts`).
 */
export function botClosedGoalFile(agentDir: string, botId: string): string {
	return join(botHomeDir(agentDir, botId), "closed-goal.json");
}

/** `<agentDir>/bots/<id>/inbox` -- the owner's messages to a bot another process hosts, one file each (`bots/bot-inbox.ts`). */
export function botInboxDir(agentDir: string, botId: string): string {
	return join(botHomeDir(agentDir, botId), "inbox");
}

/** `<agentDir>/bots/<id>/notices` -- what the bot's own session told the owner, one file each (`bots/bot-notices.ts`). */
export function botNoticesDir(agentDir: string, botId: string): string {
	return join(botHomeDir(agentDir, botId), "notices");
}

/**
 * `<home>/spend.json` -- the spend ledger of the bot whose home is `homeDir`: its charge watermark and its spend per
 * outside input it served (`bots/bot-spend-ledger.ts`).
 */
export function botHomeSpendLedgerFile(homeDir: string): string {
	return join(homeDir, "spend.json");
}

/**
 * `<home>/typesafe-reviews` -- where an earlier build kept the System One evidence of the bot's own sessions, whose home
 * is `homeDir`; read only: a bot session's evidence is written to its bundle, as every session's is.
 * @deprecated Reads evidence an earlier build kept outside the session's bundle; replaced by the bundle's typesafe-reviews. Remove when no bot home holds a typesafe-reviews directory.
 */
export function botHomeLegacySystemOneEvidenceDir(homeDir: string): string {
	return join(homeDir, "typesafe-reviews");
}

/** `<agentDir>/state/bots/history-scan.json` -- the one scan of the root session files for bot histories has run. */
export function botHistoryScanFile(agentDir: string): string {
	return stateFile(agentDir, "bots", "history-scan.json");
}

/** `<agentDir>/state/bots/owed-releases` -- one entry per bot whose session release is owed (`bots/bot-owed-releases.ts`). */
export function botOwedReleasesDir(agentDir: string): string {
	return stateFile(agentDir, "bots", "owed-releases");
}

/**
 * `<agentDir>/state/bots/away-charges.json` -- what the turns of the bots the daemon hosts spent, charged to the away
 * spend bound (`bots/bot-away-charges.ts`).
 */
export function botAwayChargesFile(agentDir: string): string {
	return stateFile(agentDir, "bots", "away-charges.json");
}

/**
 * `<agentDir>/state/bots/root-hosts` -- one record per root session hosting bots in a live process, which the daemon
 * leaves those bots to (`bots/bot-root-hosts.ts`).
 */
export function botRootHostsDir(agentDir: string): string {
	return stateFile(agentDir, "bots", "root-hosts");
}

/** `<agentDir>/state/bots/store.json` -- the persistent bots, teams and team transcripts. */
export function botTeamStoreFile(agentDir: string): string {
	return stateFile(agentDir, "bots", "store.json");
}

/**
 * `<agentDir>/state/bots/away-metered-runs.json` -- the runs away reserved on the away spend bound after their admission
 * (`routines/away-metered-runs.ts`).
 */
export function awayMeteredRunsFile(agentDir: string): string {
	return stateFile(agentDir, "bots", "away-metered-runs.json");
}

/** `<agentDir>/state/soul/write` -- the advisory lock every harness mutation of `soul.md` and its accounting takes. */
export function soulLockFile(agentDir: string): string {
	return stateFile(agentDir, "soul", "write");
}

/** `<agentDir>/state/soul/held.json` -- the unreviewed agent change of `soul.md` a session holds, so a restart keeps it held. */
export function soulHeldFile(agentDir: string): string {
	return stateFile(agentDir, "soul", "held.json");
}

/** `<agentDir>/state/soul/history.jsonl` -- append-only record of every write to `soul.md` (bounded to the last entries). */
export function soulHistoryFile(agentDir: string): string {
	return stateFile(agentDir, "soul", "history.jsonl");
}

/** `<agentDir>/state/soul/versions` -- the whole text of each version `soul.md` had, keyed by its sha256. */
export function soulVersionsDir(agentDir: string): string {
	return stateFile(agentDir, "soul", "versions");
}

/** `<agentDir>/state/follow-ups` -- per-session owner follow-up documents. */
export function ownerFollowUpsDir(agentDir: string): string {
	return stateFile(agentDir, "follow-ups");
}

/** `<agentDir>/state/owner-rules` -- durable owner rules, one file per project. */
export function ownerRulesDir(agentDir: string): string {
	return stateFile(agentDir, "owner-rules");
}

/** `<agentDir>/state/lesson-candidates.jsonl` -- owner rejections and corrections kept as candidate lessons (bounded). */
export function lessonCandidatesFile(agentDir: string): string {
	return stateFile(agentDir, "lesson-candidates.jsonl");
}

/**
 * `<home.stateDir>/runtime/capabilities/<sessionId>` -- per-session capability artifacts, in the state directory of the
 * session's home (`<agentDir>/state` for the owner's, the bot's orchestration directory for a bot's), so a bot's
 * synthesized capabilities stay inside its home.
 */
export function capabilityArtifactsDir(home: OrchestrationHome, sessionId: string): string {
	// One directory per session: an id that is not one plain path segment would name the root or a directory above it.
	if (sessionId === "." || sessionId === ".." || /[\\/]/.test(sessionId))
		throw new Error(`Session id ${JSON.stringify(sessionId)} does not name a capability artifact directory.`);
	return join(home.stateDir, "runtime", "capabilities", sessionId);
}

export type ManagedMemoryFileName = "MEMORY.md" | "USER.md";

/** `<agentDir>/state/memory/file-store/<name>.pi-managed.json` -- file-store ownership metadata. */
export function managedMemoryStateFile(agentDir: string, name: ManagedMemoryFileName): string {
	if (name !== "MEMORY.md" && name !== "USER.md") {
		throw new TypeError(`Unsupported managed memory file name: ${name}`);
	}
	return stateFile(agentDir, "memory", "file-store", `${name}.pi-managed.json`);
}

/** `<agentDir>/state/attachments` -- bounded, session-keyed clipboard image attachments. */
export function attachmentsDir(agentDir: string): string {
	return stateFile(agentDir, "attachments");
}

/** Retired local-secret state root. Current credential storage is provider-backed and never writes here. */
export function secretsDir(agentDir: string): string {
	return stateFile(agentDir, "secrets");
}

/** Retired local vault path retained only so model-facing file access stays denied. */
export function secretVaultFile(agentDir: string): string {
	return join(secretsDir(agentDir), "vault.json");
}

/** Retired plaintext materialization root retained only so model-facing file access stays denied. */
export function managedSecretEnvDir(agentDir: string): string {
	return join(secretsDir(agentDir), "materialized");
}

/** Cross-process lock target for Bitwarden Secrets Manager profile mutations and bootstrap. */
export function bitwardenSecretsManagerCoordinationFile(agentDir: string): string {
	return join(secretsDir(agentDir), "bitwarden-secrets-manager");
}

/** `<agentDir>/state/extensions/<namespace>` -- durable state owned by one extension. */
export function extensionStateDir(agentDir: string, namespace: string): string {
	assertPortablePathSegment("Extension namespace", namespace);
	return stateFile(agentDir, "extensions", namespace);
}

/** `<agentDir>/state/backups/config` -- explicit user-requested configuration snapshots. */
export function configBackupsDir(agentDir: string): string {
	return stateFile(agentDir, "backups", "config");
}

/** `<agentDir>/cache` -- rebuildable; safe to delete (the next run just re-probes/recomputes). */
export function cacheDir(agentDir: string): string {
	return join(agentDir, "cache");
}

/** `<agentDir>/cache/<segments…>` */
export function cacheFile(agentDir: string, ...segments: string[]): string {
	return join(cacheDir(agentDir), ...segments);
}

/** `<agentDir>/cache/extensions/<namespace>` -- rebuildable cache owned by one extension. */
export function extensionCacheDir(agentDir: string, namespace: string): string {
	assertPortablePathSegment("Extension namespace", namespace);
	return cacheFile(agentDir, "extensions", namespace);
}

/**
 * `<agentDir>/logs/harness` -- the harness's own log, one JSON-lines file per day (`kernel/harness-log.ts`). The one
 * declaration of the root name serves both this writer and the layout report.
 */
export function harnessLogDir(agentDir: string): string {
	return join(agentDir, HARNESS_LOG_ROOT_NAME, "harness");
}

/** `<agentDir>/collaboration` -- the collaboration backend's own configuration. */
export function collaborationDir(agentDir: string): string {
	return join(agentDir, COLLABORATION_DIR_NAME);
}

export function coworkRunsDir(agentDir: string): string {
	return join(agentDir, COWORK_RUNS_DIR_NAME);
}

export function coworkReviewFile(home: OrchestrationHome, sessionId: string): string {
	return join(orchestrationSessionDir(home, sessionId), "cowork-review.json");
}

function coworkRunName(sessionId: string): string {
	return `cowork-${sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "session"}`;
}

export function coworkRunDir(agentDir: string, sessionId: string): string {
	return join(coworkRunsDir(agentDir), coworkRunName(sessionId));
}

export function coworkSocketPath(agentDir: string, sessionId: string): string {
	return process.platform === "win32"
		? `\\\\.\\pipe\\pi-${coworkRunName(sessionId)}`
		: `${coworkRunDir(agentDir, sessionId)}.sock`;
}

export function coworkOverlayName(repoPath: string): string {
	return `cowork-overlay-${sha256Hex(repoPath).slice(0, 12)}.yml`;
}

export function isCoworkOverlayName(name: string): boolean {
	return /^cowork-overlay-[a-f0-9]{12}\.yml$/.test(name);
}

/** `<agentDir>/bin` -- managed executable helpers (fd, rg, jq, uv). */
export function binDir(agentDir: string): string {
	return join(agentDir, "bin");
}

/** `<agentDir>/runtimes/<kind>` -- a managed runtime install (ollama, python, prism-llamacpp, needle, …). */
export function runtimesDir(kind: string, agentDir: string): string {
	return join(agentDir, "runtimes", kind);
}

/** `<agentDir>/models/<kind>` -- downloaded model weights, grouped by provider/runtime. */
export function modelsDir(kind: string, agentDir: string): string {
	return join(agentDir, "models", kind);
}

/** Durable review evidence shared by a foreground session and its worker agents. */
export function typeSafeEvidenceDir(home: OrchestrationHome, parentSessionId: string): string {
	return join(orchestrationSessionDir(home, parentSessionId), "typesafe-reviews");
}

/**
 * `<agentDir>/state/decision-ledger.sqlite` -- the decision ledger: stage transitions and semantic
 * (System One) evaluations of every session, keyed by session id and cwd, append-only and never erased.
 * One database file so the data stays retrievable for accuracy, model-usage and fitness review, and
 * so System One can read its own history when it looks for mistakes to fix and tests to derive.
 */
export function decisionLedgerFile(agentDir: string): string {
	return stateFile(agentDir, "decision-ledger.sqlite");
}

/** A project's private tool-free reviewer conversation is separate from the lead's session bundles. */
export function peerSessionFile(home: OrchestrationHome, partition: string): string {
	if (!isSha256Hex(partition)) throw new TypeError("Invalid peer session digest.");
	return join(home.root, "peer-sessions", `${partition}.json`);
}

export function pendingPeerReviewFile(home: OrchestrationHome, sessionId: string, digest: string): string {
	if (!isSha256Hex(digest)) throw new TypeError("Invalid peer attempt digest.");
	return join(orchestrationSessionDir(home, sessionId), "peer-reviews", `${digest}.json`);
}

/**
 * `<home>/project-specialists/<key>.json` -- bounded discovery for one effective native specialization, per orchestration
 * home: a specialist is claimed only by sessions of the home it was built in. Transcript metadata owns execution.
 */
export function workerProjectSpecializationFile(home: OrchestrationHome, specializationKey: string): string {
	if (!isSha256Hex(specializationKey)) throw new TypeError("Invalid worker specialization digest.");
	return join(workerProjectSpecializationsDir(home), `${specializationKey}.json`);
}

/** `<home>/project-specialists` -- the home's specialist directories, one file per specialization. */
export function workerProjectSpecializationsDir(home: OrchestrationHome): string {
	return join(home.root, "project-specialists");
}

/** `<orchestrationSessionDir>/events` -- append-only event tail, snapshot, cursor, and idempotency state. */
export function orchestrationEventStoreDir(home: OrchestrationHome, parentSessionId: string): string {
	return join(orchestrationSessionDir(home, parentSessionId), "events");
}

/** `<orchestrationSessionDir>/worker-context-forks` -- immutable sanitized worker birth snapshots. */
export function workerContextForksDir(home: OrchestrationHome, parentSessionId: string): string {
	return join(orchestrationSessionDir(home, parentSessionId), "worker-context-forks");
}

/**
 * `<workerContextForksDir>/<identity-digest>-<content-digest>.json` -- one immutable,
 * content-addressed sanitized worker birth snapshot.
 */
export function workerContextForkFile(
	home: OrchestrationHome,
	parentSessionId: string,
	identityDigest: string,
	contentDigest: string,
): string {
	if (!/^[a-f0-9]{64}$/i.test(identityDigest) || !/^[a-f0-9]{64}$/i.test(contentDigest)) {
		throw new TypeError("Worker context fork identities must be hexadecimal SHA-256 digests.");
	}
	return join(
		workerContextForksDir(home, parentSessionId),
		`${identityDigest.toLowerCase()}-${contentDigest.toLowerCase()}.json`,
	);
}

/** `<orchestrationSessionDir>/worker-output-artifacts` -- lossless terminal worker reports. */
export function workerOutputArtifactsDir(home: OrchestrationHome, parentSessionId: string): string {
	return join(orchestrationSessionDir(home, parentSessionId), "worker-output-artifacts");
}

/** One immutable, content-addressed terminal worker report. */
export function workerTerminalOutputArtifactFile(
	home: OrchestrationHome,
	parentSessionId: string,
	attemptDigest: string,
	contentDigest: string,
): string {
	if (!/^[a-f0-9]{64}$/i.test(attemptDigest) || !/^[a-f0-9]{64}$/i.test(contentDigest)) {
		throw new TypeError("Worker output artifact identities must be hexadecimal SHA-256 digests.");
	}
	return join(
		workerOutputArtifactsDir(home, parentSessionId),
		`${attemptDigest.toLowerCase()}-${contentDigest.toLowerCase()}.txt`,
	);
}

/** `<orchestrationSessionDir>/worker-outcome-digests/<outcome-digest>.json` -- one bounded OutcomeDigest per outcome. */
export function workerOutcomeDigestFile(
	home: OrchestrationHome,
	parentSessionId: string,
	outcomeDigest: string,
): string {
	if (!/^[a-f0-9]{64}$/i.test(outcomeDigest)) {
		throw new TypeError("Worker outcome digest identities must be hexadecimal SHA-256 digests.");
	}
	return join(
		orchestrationSessionDir(home, parentSessionId),
		"worker-outcome-digests",
		`${outcomeDigest.toLowerCase()}.json`,
	);
}

/**
 * `<orchestrationSessionDir>/worker-mailboxes/<scope-digest>.json` -- durable bounded control
 * messages for one logical worker. Identity stays hashed so neither agent ids nor project paths
 * become path segments.
 */
export function workerAgentMailboxFile(home: OrchestrationHome, parentSessionId: string, scopeDigest: string): string {
	if (!/^[a-f0-9]{32,64}$/i.test(scopeDigest)) {
		throw new TypeError("Worker agent mailbox scope digest must be a hexadecimal SHA-256 prefix.");
	}
	return join(orchestrationSessionDir(home, parentSessionId), "worker-mailboxes", `${scopeDigest.toLowerCase()}.json`);
}

/**
 * `<orchestrationSessionDir>/session-root-mailbox.json` -- the bounded durable reply inbox for the
 * owning foreground session. The parent session identity is already encoded in the enclosing
 * session directory, so this fixed filename cannot collide with another session root.
 */
/**
 * `<owner orchestration home>/bot-replies/` -- the answers bots give the orchestrator's asks, one durable inbox file per
 * asking session (`bots/root-bot-replies.ts`). Outside the sessions' bundles, so a reply written for a deleted session
 * never brings its bundle back.
 */
export function rootBotRepliesDir(agentDir: string): string {
	return join(ownerOrchestrationHome(agentDir).root, "bot-replies");
}

export function sessionRootMailboxFile(home: OrchestrationHome, parentSessionId: string): string {
	return join(orchestrationSessionDir(home, parentSessionId), "session-root-mailbox.json");
}

/**
 * `<orchestrationSessionDir>/worker-actions/<scope-digest>.json` -- durable, bounded mutation
 * intents and receipts for one fenced worker attempt. The opaque digest intentionally keeps task
 * identifiers out of filesystem path segments and works on Windows and WSL.
 */
export function workerActionJournalFile(home: OrchestrationHome, parentSessionId: string, scopeDigest: string): string {
	if (!/^[a-f0-9]{32,64}$/i.test(scopeDigest)) {
		throw new TypeError("Worker action journal scope digest must be a hexadecimal SHA-256 prefix.");
	}
	return join(orchestrationSessionDir(home, parentSessionId), "worker-actions", `${scopeDigest.toLowerCase()}.json`);
}

/** `<agentDir>/npm` -- managed npm package installs. */
export function npmDir(agentDir: string): string {
	return join(agentDir, "npm");
}

/**
 * `<agentDir>/worktrees` -- lane worktree checkouts for the worktree-sync subsystem
 * (`core/worktree-sync/`), grouped as `worktrees/<repo-slug>/<laneKey>`. These hold REAL
 * uncommitted agent work, so they are durable like `state/` -- never under transient `work/`,
 * whose retention would silently eat in-progress code.
 */
export function worktreesDir(agentDir: string): string {
	return join(agentDir, "worktrees");
}

/** `<agentDir>/git` -- managed git-sourced package installs. */
export function gitDir(agentDir: string): string {
	return join(agentDir, "git");
}

export type AgentResourceKind = "skills" | "prompts" | "themes" | "extensions" | "profiles" | "pipelines";

/** `<agentDir>/<kind>` -- a user-managed resource directory. Root, kept: moving it breaks users. */
export function resourceDir(kind: AgentResourceKind, agentDir: string): string {
	return join(agentDir, kind);
}

/** `<agentDir>/profiles/directories` -- durable per-directory resource-profile overlays. */
export function directoryProfilesDir(agentDir: string): string {
	return join(resourceDir("profiles", agentDir), "directories");
}

export type { AcquireWorkRunOptions, WorkRetentionOptions, WorkRunLease } from "../../utils/work-directory.ts";

/**
 * `work/` is a mature transient/scratch root with its own tenant/run/lease/retention machinery
 * (`utils/work-directory.ts`). The SSOT delegates to it wholesale instead of reimplementing -- these
 * are straight re-exports so every category (state/cache/work/runtimes/models/…) is reachable from one
 * module without duplicating `work-directory.ts`'s logic.
 */
export {
	acquireWorkRun,
	assertPortablePathSegment,
	boundedWorkRetention,
	createWorkRunId,
	getProcessWorkRun,
	getWorkRoot,
	getWorkRunDir,
	getWorkTenantDir,
	hasActiveWorkRunLease,
	pruneWorkTenant,
	removeWorkRun,
};
