/**
 * The bot roster as the owner reads it: the store's bots projected with the live state of their workers and lanes, a
 * machine joined over the link speaking for itself, and, for the bots that run as sessions of their own, the state of that
 * session in the owner's direct conversation (a running turn or queued input is working, whatever the worker lanes say)
 * and the watches and the unfinished goal that session holds.
 * The TUI reads the roster on every render frame, so it is projected once and served until an input reports a change: a
 * bot-store save (a watch armed, fired or ended among them), a lane or orchestration change, a bot session's state change,
 * or a binding change drops it
 * (`invalidate`). Reading it never constructs the worker runtime for a session that has no worker state.
 */
import type { LaneRecord } from "../autonomy/lane-tracker.ts";
import { teamIncarnation } from "../delegation/bot-group-room.ts";
import type { BotRuntimeBindings } from "../delegation/bot-runtime-bindings.ts";
import type { PersistentBotTeamStore, PersistentBotView } from "../delegation/persistent-bot-team-store.ts";
import type { WorkerAgentView } from "../delegation/worker-agent-control.ts";
import type { RemoteRosterWords } from "../remote/remote-jobs.ts";
import type { BotSessionHost, BotSessionState } from "./bot-session-host.ts";

/** What the roster reads from the coordinator. */
export interface BotRosterHost {
	store(): PersistentBotTeamStore;
	bindings(): Pick<BotRuntimeBindings, "revision" | "alias">;
	isDelegateToolActive(): boolean;
	hasWorkerState(): boolean;
	listWorkerAgents(): WorkerAgentView[];
	/** The lane records the projection reads; reading them never constructs the worker runtime. */
	laneRecords(): LaneRecord[];
	/** What a machine joined over the link says of itself (connected, its jobs, its room). */
	remoteWords(agentId: string): RemoteRosterWords;
	/** The bots' own sessions: a bot's session state (`stateOf`), its live watches (`liveWatches`) and its goal (`goalOf`). */
	readonly botSessions: Pick<BotSessionHost, "stateOf" | "liveWatches" | "goalOf">;
}

/** A session's running turn or queued input outranks an idle projection; a worker still running outranks an idle session. */
function withSessionState(view: PersistentBotView, state: BotSessionState | undefined): PersistentBotView {
	if (state === undefined || view.state === "retired") return view;
	if (state === "running" && view.state !== "running") return { ...view, state };
	if (state === "queued" && view.state !== "running" && view.state !== "queued") return { ...view, state };
	if (state === "idle" && view.state === "awaiting_parent") return { ...view, state: "idle" };
	return view;
}

/**
 * The bot's own session: its state here, the watches it holds and its unfinished goal. Only a saved bot has a home and a
 * session of its own, and a retired bot's watches and goal went with it.
 */
function withOwnSession(view: PersistentBotView, host: BotRosterHost): PersistentBotView {
	const projected = withSessionState(view, host.botSessions.stateOf(view.agentId));
	if (!view.persistent || view.state === "retired") return projected;
	const watchCount = host.botSessions.liveWatches(view.agentId);
	const goal = host.botSessions.goalOf(view.agentId);
	return { ...projected, ...(watchCount > 0 ? { watchCount } : {}), ...(goal ? { goal } : {}) };
}

/** A retired bot stays selectable only while its own conversation is open. */
export function isChatBot(view: PersistentBotView, openBotId?: string): boolean {
	return view.state !== "retired" || view.agentId === openBotId;
}

interface RosterSnapshot {
	defaultModelRef: string;
	delegateActive: boolean;
	bindings: object;
	views: PersistentBotView[];
	chatCount: number;
}

export class BotRoster {
	private readonly host: BotRosterHost;
	private cached: RosterSnapshot | undefined;

	constructor(host: BotRosterHost) {
		this.host = host;
	}

	/** Drops the projection: an input changed under it. */
	invalidate(): void {
		this.cached = undefined;
	}

	/** The roster of every bot, or, with `teamId`, of the group's members in that group's conversations. */
	list(defaultModelRef: string, teamId?: string): PersistentBotView[] {
		const { views } = this.snapshot(defaultModelRef, teamId);
		return teamId ? views : [...views];
	}

	/** The root chat switcher uses the count from the same projection as the picker. */
	chatCount(defaultModelRef: string): number {
		return this.snapshot(defaultModelRef).chatCount;
	}

	private snapshot(defaultModelRef: string, teamId?: string): RosterSnapshot {
		const delegateActive = this.host.isDelegateToolActive();
		const bindings = this.host.bindings();
		const revision = bindings.revision();
		const cached = teamId ? undefined : this.cached;
		if (
			cached &&
			cached.defaultModelRef === defaultModelRef &&
			cached.delegateActive === delegateActive &&
			cached.bindings === revision
		)
			return cached;
		const store = this.host.store();
		const team = teamId ? store.getTeam(teamId) : undefined;
		const scope = { teamId, teamIncarnationId: team && teamIncarnation(team) };
		const scoped = <T extends WorkerAgentView | LaneRecord>(rows: readonly T[], runtime: (row: T) => string) => {
			const matches: T[] = [];
			for (const row of rows) {
				const agentId = bindings.alias(runtime(row), scope);
				if (agentId) matches.push({ ...row, agentId });
			}
			return matches;
		};
		let liveAgents: WorkerAgentView[] = [];
		if (this.host.hasWorkerState() && delegateActive) {
			try {
				liveAgents = this.host.listWorkerAgents();
			} catch {
				liveAgents = [];
			}
		}
		const projected = store.projectBotViews(
			scoped(liveAgents, (agent) => agent.agentId),
			scoped(this.host.laneRecords(), (record) => record.agentId ?? record.laneId),
			defaultModelRef,
			teamId === undefined,
		);
		const members = teamId ? new Set(team?.memberAgentIds) : undefined;
		const views: PersistentBotView[] = [];
		let chatCount = 0;
		for (const view of projected) {
			if (members && !members.has(view.agentId)) continue;
			// Remote machines report their own state. Local session state applies only to direct chats.
			const bot =
				view.remote && view.state !== "retired"
					? { ...view, ...this.host.remoteWords(view.agentId) }
					: teamId === undefined
						? withOwnSession(view, this.host)
						: view;
			if (isChatBot(bot)) chatCount++;
			views.push(bot);
		}
		const snapshot = { defaultModelRef, delegateActive, bindings: revision, views, chatCount };
		if (!teamId) this.cached = snapshot;
		return snapshot;
	}
}
