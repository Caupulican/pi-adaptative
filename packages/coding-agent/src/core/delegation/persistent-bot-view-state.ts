/**
 * What the roster shows of a bot's run, derived from the worker lanes and the live worker agents a session holds: the lane
 * that speaks for each bot (a running one, else a queued one, else the latest finished), the live state its view carries,
 * the groups it is in and the roster's order, and the view type the projection (`projectBotViews`) builds and the roster
 * completes with what a bot's own session holds. Pure: the bot store's view projection reads them.
 */
import { isActiveLaneStatus, type LaneRecord } from "../autonomy/lane-tracker.ts";
import type { GoalProgress } from "../goals/goal-progress.ts";
import type { PersistentRoutineDefinition } from "../routines/routine-contract.ts";
import type { PersistentBotRecord, PersistentTeamRecord } from "./persistent-bot-team-store.ts";
import type { WorkerAgentView } from "./worker-agent-control.ts";

export type PersistentBotLiveState =
	| "running"
	| "queued"
	| "idle"
	| "awaiting_parent"
	| "failed"
	| "retired"
	| "offline";

export interface PersistentBotView {
	/** A bot alias: always a valid bot ID. Managed lanes (`collaboration:<job>:<agent>`) are not bots and are never projected. */
	readonly agentId: string;
	readonly displayName: string;
	readonly description?: string;
	readonly provider: string;
	readonly modelId: string;
	readonly modelRef: string;
	readonly thinkingLevel?: string;
	readonly soul?: string;
	readonly profileId?: string;
	readonly leader?: boolean;
	readonly createdBy?: string;
	readonly remote?: boolean;
	readonly state: PersistentBotLiveState;
	readonly currentTaskId?: string;
	readonly currentSummary?: string;
	readonly teamIds: readonly string[];
	readonly persistent: boolean;
	readonly controllable: boolean;
	readonly updatedAt: string;
	readonly lastTranscriptRef?: string;
	readonly lastSummary?: string;
	readonly lastReplyId?: string;
	readonly lastMessageAt?: number;
	readonly lastReadAt?: number;
	readonly unreadCount?: number;
	readonly routineCount?: number;
	/** What the bot's own session holds wherever it is hosted (its live watches, its unfinished goal); the roster sets both. */
	readonly watchCount?: number;
	readonly goal?: GoalProgress;
	readonly memoryFilePath?: string;
}

/** The worker lane that speaks for each bot (keyed by its agent id, else its lane id). */
export function workerLaneByAgentId(laneRecords: readonly LaneRecord[]): Map<string, LaneRecord> {
	const laneByAgentId = new Map<string, LaneRecord>();
	for (const lane of laneRecords) {
		if (lane.type !== "worker" && lane.type !== "managed-worker") continue;
		const id = lane.agentId ?? lane.laneId;
		const existing = laneByAgentId.get(id);
		if (!existing || lane.status === "running" || (lane.status === "queued" && existing.status !== "running")) {
			laneByAgentId.set(id, lane);
		} else if (!isActiveLaneStatus(existing.status)) {
			const existingTs = existing.completedAt ?? existing.startedAt ?? existing.queuedAt ?? "";
			const laneTs = lane.completedAt ?? lane.startedAt ?? lane.queuedAt ?? "";
			if (laneTs >= existingTs) {
				laneByAgentId.set(id, lane);
			}
		}
	}
	return laneByAgentId;
}

/** The live state of a bot's view: its live worker agent first, then its lane, then its record. */
export function botLiveState(
	liveAgent: WorkerAgentView | undefined,
	lane: LaneRecord | undefined,
	botRecord: PersistentBotRecord | undefined,
): PersistentBotLiveState {
	if (
		liveAgent?.dispatch === "running" ||
		lane?.status === "running" ||
		(liveAgent?.activity === "active" && liveAgent.dispatch !== "queued")
	)
		return "running";
	if (liveAgent?.dispatch === "queued" || lane?.status === "queued") return "queued";
	if (botRecord?.retired || liveAgent?.status === "retired") return "retired";
	if (liveAgent?.lastResult?.status === "failed" || lane?.status === "failed") return "failed";
	if (liveAgent?.awaitingParent) return "awaiting_parent";
	return "idle";
}

/** Team memberships and enabled routine counts needed by one bot roster projection. */
export function indexBotViewState(
	botIds: ReadonlySet<string>,
	teams: Iterable<Pick<PersistentTeamRecord, "teamId" | "memberAgentIds">>,
	routines: Iterable<Pick<PersistentRoutineDefinition, "enabled" | "target">>,
): Map<string, { teamIds: string[]; routineCount: number }> {
	const state = new Map<string, { teamIds: string[]; routineCount: number }>();
	for (const agentId of botIds) state.set(agentId, { teamIds: [], routineCount: 0 });
	if (state.size === 0) return state;

	const teamRoutines = new Map<string, number>();
	for (const { enabled, target } of routines) {
		if (!enabled) continue;
		if (target.kind === "bot") {
			const bot = state.get(target.agentId);
			if (bot) bot.routineCount++;
		} else if (target.kind === "team") {
			teamRoutines.set(target.teamId, (teamRoutines.get(target.teamId) ?? 0) + 1);
		}
	}
	for (const { teamId, memberAgentIds } of teams) {
		const count = teamRoutines.get(teamId) ?? 0;
		for (const agentId of memberAgentIds) {
			const bot = state.get(agentId);
			// A duplicate member in a stored team still counts its routines only once.
			if (!bot || bot.teamIds.at(-1) === teamId) continue;
			bot.teamIds.push(teamId);
			bot.routineCount += count;
		}
	}
	return state;
}

/** The roster's order: running or queued bots first, then the persistent ones, then the most recently updated. */
export function compareBotViews(a: PersistentBotView, b: PersistentBotView): number {
	const aActive = a.state === "running" || a.state === "queued";
	const bActive = b.state === "running" || b.state === "queued";
	if (aActive !== bActive) return aActive ? -1 : 1;
	if (a.persistent !== b.persistent) return a.persistent ? -1 : 1;
	return b.updatedAt.localeCompare(a.updatedAt);
}

/** Reads a saved bot model label for its roster view, including older labels without a provider. */
export function parseModelRef(rawRef: string): { provider: string; modelId: string } {
	const trimmed = rawRef.trim();
	const slashIndex = trimmed.indexOf("/");
	if (slashIndex > 0 && slashIndex < trimmed.length - 1) {
		return {
			provider: trimmed.slice(0, slashIndex),
			modelId: trimmed.slice(slashIndex + 1),
		};
	}
	if (slashIndex === 0) {
		return {
			provider: "unknown",
			modelId: trimmed.slice(1) || "default",
		};
	}
	return {
		provider: "unknown",
		modelId: trimmed || "default",
	};
}
