/** Reads active-turn and coordinator registries for peer status and exposes in-process reload blockers. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isProcessAlive } from "../../kernel/process-liveness.ts";
import { getProcessWorkRun } from "../../utils/work-directory.ts";
import { getAgentDir } from "../storage/runtime-config.ts";
import { describeInFlightWorkUnit, getInFlightWorkUnits } from "./runtime-generation-admission.ts";
import { isRecordObject } from "./value-guards.ts";

export const ACTIVE_TURN_TTL_MS = 5 * 60_000;
export const AUTO_RELOAD_COORDINATOR_TTL_MS = 10 * 60_000;

export function getReloadCoordinationDir(agentDir: string = getAgentDir()): string {
	return getProcessWorkRun(agentDir, "coordination", "reload", "state").path;
}

export interface ReloadSessionRecord {
	key: string;
	source: "active-turn" | "coordinator";
	pid?: number;
	sessionId?: string;
	sessionFile?: string;
	cwd?: string;
	active?: boolean;
	updatedAt?: number;
	seenAt?: number;
	reloadedAt?: number;
	reason?: string;
}

export interface PendingReloadBlockers {
	pending: boolean;
	reason: string;
	blockers: ReloadSessionRecord[];
	descriptions: string[];
}

export interface ReloadBlockerOptions {
	agentDir?: string;
	now?: number;
	ownKey?: string;
	ownPid?: number;
	ownSessionId?: string;
	ownSessionFile?: string;
	activeTurnTtlMs?: number;
	coordinatorTtlMs?: number;
	/** Auto Learn workers are memory-first, short-lived, and should not block foreground reload/adaptive work by default. */
	includeAutoLearnSessions?: boolean;
	isProcessAlive?: (pid: number | undefined) => boolean;
}

type ParsedSession = Omit<ReloadSessionRecord, "source" | "key" | "reason">;

function readJsonFile(file: string): unknown {
	try {
		return JSON.parse(readFileSync(file, "utf8")) as unknown;
	} catch {
		return undefined;
	}
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	return undefined;
}

function booleanValue(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

function parseSession(value: unknown): ParsedSession | undefined {
	if (!isRecordObject(value)) return undefined;
	return {
		pid: numberValue(value.pid),
		sessionId: stringValue(value.sessionId),
		sessionFile: stringValue(value.sessionFile),
		cwd: stringValue(value.cwd),
		active: booleanValue(value.active),
		updatedAt: numberValue(value.updatedAt),
		seenAt: numberValue(value.seenAt),
		reloadedAt: numberValue(value.reloadedAt),
	};
}

export { isProcessAlive as isReloadSessionProcessAlive };

function isOwnSession(key: string, session: ParsedSession, options: ReloadBlockerOptions): boolean {
	if (options.ownKey && key === options.ownKey) return true;
	if (options.ownPid !== undefined && session.pid === options.ownPid) return true;
	if (options.ownSessionId && session.sessionId === options.ownSessionId) return true;
	if (options.ownSessionFile && session.sessionFile === options.ownSessionFile) return true;
	return false;
}

function addBlocker(blockers: Map<string, ReloadSessionRecord>, record: ReloadSessionRecord): void {
	const identity = [
		record.key,
		record.pid ?? "",
		record.sessionId ?? "",
		record.sessionFile ?? "",
		record.cwd ?? "",
	].join("\0");
	// Active turns are collected first and take precedence over coordinator reports.
	if (!blockers.has(identity)) blockers.set(identity, record);
}

export function describeReloadSession(
	record: Pick<ReloadSessionRecord, "key" | "pid" | "sessionId" | "sessionFile" | "cwd">,
): string {
	const label = record.sessionId ?? record.sessionFile ?? record.cwd ?? String(record.pid ?? "unknown");
	const parts = [`${record.key}:${label}`];
	if (record.pid !== undefined) parts.push(`pid=${record.pid}`);
	if (record.cwd) parts.push(`cwd=${record.cwd}`);
	if (record.sessionFile) parts.push(`file=${record.sessionFile}`);
	return parts.join(" ");
}

export function getPendingReloadBlockers(options: ReloadBlockerOptions = {}): PendingReloadBlockers {
	const byIdentity = new Map<string, ReloadSessionRecord>();
	const directory = getReloadCoordinationDir(options.agentDir);
	const now = options.now ?? Date.now();
	const isAlive = options.isProcessAlive ?? isProcessAlive;
	const activeTtl = options.activeTurnTtlMs ?? ACTIVE_TURN_TTL_MS;
	const changeTtl = options.coordinatorTtlMs ?? AUTO_RELOAD_COORDINATOR_TTL_MS;
	function collect(sessions: unknown, source: ReloadSessionRecord["source"], reason?: string) {
		if (!isRecordObject(sessions)) return;
		for (const [key, value] of Object.entries(sessions)) {
			const session = parseSession(value);
			if (!session || isOwnSession(key, session, options)) continue;
			if (options.includeAutoLearnSessions !== true && session.sessionId?.startsWith("auto-learn-")) continue;
			if (source === "active-turn") {
				if (!session.active || session.updatedAt === undefined || now - session.updatedAt > activeTtl) continue;
			} else if (session.reloadedAt !== undefined) continue;
			if (isAlive(session.pid))
				addBlocker(byIdentity, { key, source, ...session, ...(source === "coordinator" && { reason }) });
		}
	}
	const registry = readJsonFile(join(directory, "active-turns.json"));
	if (isRecordObject(registry)) collect(registry.sessions, "active-turn");
	let reason = "";
	const coordinator = readJsonFile(join(directory, "auto-reload-state.json"));
	if (isRecordObject(coordinator) && isRecordObject(coordinator.changes)) {
		for (const change of Object.values(coordinator.changes)) {
			if (!isRecordObject(change)) continue;
			const firstSeenAt = numberValue(change.firstSeenAt);
			if (firstSeenAt === undefined || now - firstSeenAt > changeTtl) continue;
			const detail = stringValue(change.reason);
			reason ||= detail ?? "";
			collect(change.sessions, "coordinator", detail);
		}
	}
	const blockers = [...byIdentity.values()].sort((a, b) =>
		describeReloadSession(a).localeCompare(describeReloadSession(b)),
	);
	return {
		pending: blockers.length > 0,
		reason: reason || (blockers.length ? "Pi auto-reload is waiting for active peer/background session(s)." : ""),
		blockers,
		descriptions: blockers.map(describeReloadSession),
	};
}

/**
 * In-process quiesce registry: the reload gate's unified source of truth for background work
 * running IN THIS PROCESS that must finish before a `/reload`, profile switch, or live extension
 * load/unload/reconcile may proceed — background lanes (research/worker/model-fitness), the
 * context-scout's own Agent, and isolated completions (through their single choke point,
 * `ReflectionController.runIsolatedCompletion`) all register here. Foreground streaming/compaction
 * are NOT registered here — the host already exposes those via `RuntimeBuilderDeps.isStreaming`/`isCompacting`,
 * and the gate checks both alongside this registry instead of duplicating that state into a second tracker.
 *
 * Keyed by `agentDir`, matching every cross-process function above, so two sessions rooted at
 * different agent dirs (as every test harness in this repo constructs them) never see each other's
 * in-flight work.
 *
 * Registration is a plain in-memory counter, not file-backed — nothing here survives a process
 * restart, and nothing needs to: a crashed process cannot hold its own reload gate hostage. The
 * returned deregister function MUST be called from a `finally` block by every caller — an
 * un-deregistered unit would wedge the gate forever — so deregistering twice is a safe no-op rather
 * than a footgun for a caller that also deregisters on an early-return path.
 */
export {
	getInFlightWorkUnits,
	type InFlightWorkKind,
	type InFlightWorkUnit,
	registerInFlightWork,
	resetInFlightWorkRegistryForTests,
} from "./runtime-generation-admission.ts";

/** One quiescence predicate for extension mutation and in-place core restart. */
export function assertReloadQuiescent(agentDir: string, streaming: boolean, compacting: boolean, action: string): void {
	if (streaming) throw new Error(`Cannot ${action} while the agent is streaming or a tool call is active`);
	if (compacting) throw new Error(`Cannot ${action} while context compaction or branch summarization is active`);
	const units = getInFlightWorkUnits(agentDir);
	if (units.length)
		throw new Error(
			`Cannot ${action} while background work is in flight: ${units.map(describeInFlightWorkUnit).join(", ")}`,
		);
}
