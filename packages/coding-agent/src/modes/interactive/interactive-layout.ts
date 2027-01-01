/** Mounts the human Workbench or the deliberately unattended transcript, and owns the Workbench state; owns no session lifecycle. */
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage } from "@caupulican/pi-ai";
import { type Component, type Container, type EditorComponent, isMouseSequence, type TUI } from "@caupulican/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import { isActiveLaneStatus, type LaneRecord } from "../../core/autonomy/lane-tracker.ts";
import { CacheClock } from "../../core/cache-clock.ts";
import type { CiStatusSource } from "../../core/ci-status-view.ts";
import { advisorBadge } from "../../core/codemode/wiring.ts";
import { expandMessageTextForDisplay } from "../../core/context/path-alias-display.ts";
import type { ActiveChatTarget, PersistentBotView } from "../../core/delegation/persistent-bot-team-store.ts";
import type { FooterDataProvider } from "../../core/footer-data-provider.ts";
import { GenerationRate } from "../../core/generation-rate.ts";
import type { GoalState } from "../../core/goals/goal-state.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import { FlowTrace } from "../../core/operator-projection/flow-trace.ts";
import { effectiveAccountKey, splitProviderAccountKey } from "../../core/provider-admission/account-key.ts";
import {
	type AccountUsageMonitor,
	getSharedAccountUsageMonitor,
} from "../../core/provider-admission/account-usage-monitor.ts";
import { ProviderLimitStore } from "../../core/provider-admission/limit-state.ts";
import {
	type AccountUsageSnapshot,
	latestUsageSnapshot,
	listAuthenticatedAccounts,
	passiveSnapshot,
	type UsageOverviewRegistry,
} from "../../core/provider-admission/usage-overview.ts";
import { onPullRequestChange, peekPullRequestView, refreshPullRequestView } from "../../core/pull-request-view.ts";
import { SessionWatchCount } from "../../core/routines/routine-watch-arming.ts";
import type { AdvisorSettings, WorkbenchSettings } from "../../core/settings/settings-schema.ts";
import { APP_NAME } from "../../core/storage/runtime-config.ts";
import type { TaskStepStatus } from "../../core/tasks/task-state.ts";
import type { KeybindingsManager } from "../../core/util/keybindings.ts";
import { subscribeHumanInputActivity } from "../../kernel/human-input-activity.ts";
import type { AgentMessage } from "../../kernel/index.ts";
import { isProactiveDeclineText, isSavedProactiveDecline } from "../../kernel/message-phase.ts";
import type { SessionManager } from "../../kernel/node.ts";
import type { SessionWorkState } from "../../kernel/session-work-state.ts";
import { copyToClipboard, readClipboardText } from "../../utils/clipboard.ts";
import { type ActivityLaneComponent, isBackgroundToolActivityItem } from "./components/activity-lane.ts";
import { AgentsOverlay } from "./components/agents-overlay.ts";
import type { WorkbenchChatRosterSnapshot } from "./components/chat-roster-pane.ts";
import {
	buildDecisionGraphModel,
	type DecisionGraphInput,
	type DecisionGraphModel,
	type DecisionPlanStepStatus,
} from "./components/decision-graph-model.ts";
import { type FooterComponent, footerCacheStatus } from "./components/footer.ts";
import {
	buildOperatorPovSegments,
	OperatorPovBarComponent,
	type OperatorPovSegment,
	type OperatorPovSource,
} from "./components/operator-pov-bar.ts";
import { isConversationMessage } from "./components/question-conversation.ts";
import { TranscriptPager } from "./components/transcript-pager.ts";
import {
	type ActiveQuotaWindows,
	mergeUsageSnapshots,
	nextQuotaExpiryMs,
	QuotaSelectionSignature,
	quotaSelectionExpiresAt,
	selectQuotaWindows,
} from "./components/usage-window-status.ts";
import { WorkbenchComponent, type WorkbenchOptions } from "./components/workbench.ts";
import type { ExtensionUiHost } from "./extension-ui-host.ts";
import { WorkbenchController } from "./workbench-controller.ts";
import type { WorkbenchHistoryPager } from "./workbench-history-pager.ts";
import { WorkbenchViewProjection } from "./workbench-view-projection.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface InteractiveLayoutSettingsSource {
	getAdvisorSettings?(): AdvisorSettings;
	getWorkbenchSettings(): Required<WorkbenchSettings>;
	setWorkbenchSetting<K extends keyof WorkbenchSettings>(key: K, value: Required<WorkbenchSettings>[K]): void;
	setWorkbenchSettings(values: Partial<Required<WorkbenchSettings>>): void;
}

/** What the layout needs from the interactive host; everything else it owns itself. */
export interface InteractiveLayoutPort {
	readonly hasHumanAudience: boolean;
	readonly ciStatus?: CiStatusSource;
	readonly usageMonitor?: AccountUsageMonitor;
	readonly ui: TUI;
	readonly headerContainer: Container;
	readonly chatContainer: Container;
	readonly editorContainer: Container;
	readonly pendingMessagesContainer: Container;
	readonly statusContainer: Container;
	readonly widgetContainerAbove: Container;
	readonly widgetContainerBelow: Container;
	readonly footer: FooterComponent;
	/** Branch and location for the title strip; the footer reads the same provider. */
	readonly footerDataProvider: Pick<
		FooterDataProvider,
		| "onBranchChange"
		| "getGitBranch"
		| "getGitHeadRef"
		| "getAutonomyStatus"
		| "getExtensionStatuses"
		| "setAutonomyStatusSnapshot"
		| "onStatusChange"
	>;
	readonly activityLane: ActivityLaneComponent | undefined;
	readonly keybindings: KeybindingsManager;
	readonly extensionUiHost: Pick<ExtensionUiHost, "renderWidgets">;
	readonly activeToolCalls: { readonly size: number; hasActive(toolCallId: string): boolean };
	refreshActivityLane?: () => void;
	getSession(): AgentSession;
	getSessionManager(): SessionManager;
	getEditor(): EditorComponent;
	getSettings(): InteractiveLayoutSettingsSource;
	getStreamingMessage(): AssistantMessage | undefined;
	/** The display name of a `provider/model` ref, as the status line shows it; undefined for an unknown model. */
	findModelName(modelRef: string): string | undefined;
	/** The active chat container (Bot, Team, or Root) */
	getActiveChatContainer?: () => Container;
	getTargetMessagesForCopy(): readonly AgentMessage[] | undefined;
	history?: WorkbenchHistoryPager;
	/** Invalidate cached non-root chat containers */
	onInvalidateCachedConversations?: () => void;
	getConversationHeader?: WorkbenchOptions["conversationHeader"];
	/** Opens the Bot & Team chat switcher from the header chip. */
	onSwitchChat?: () => void;
	onOpenTranscript?: () => void;
	/** Opens the exact worker attempt selected in the Workbench. */
	onInspectWorker?: (lane: LaneRecord) => void;
	/** The Chats & Teams roster for the left pane; absent, the pane offers only the Graph. */
	getChatRoster?: () => WorkbenchChatRosterSnapshot | undefined;
	/** The persistent bots the roster lists, for the Team section; the roster and the Team read this one list. */
	getPersistentBots?: () => readonly PersistentBotView[];
	/** Resumes the chat the operator clicked on the Chats & Teams roster. */
	onSelectChatTarget?: (target: ActiveChatTarget) => void;
}

/** The active target owns the entire copy, including when that chat has no messages yet. */
export function* conversationMessagesForCopy(
	port: Pick<
		InteractiveLayoutPort,
		"getTargetMessagesForCopy" | "getSession" | "getSessionManager" | "getStreamingMessage"
	>,
): IterableIterator<AgentMessage> {
	const target = port.getTargetMessagesForCopy();
	const aliases = port.getSession().peekPathAliasTable();
	if (target !== undefined) {
		for (const message of target) {
			if (isConversationMessage(message) || message.role === "custom")
				yield expandMessageTextForDisplay(aliases, message);
		}
		return;
	}
	const streaming = port.getStreamingMessage();
	const manager = port.getSessionManager();
	let sawStreaming = false;
	for (const entry of manager.getBranch()) {
		if (entry.type !== "message" || !isConversationMessage(entry.message)) continue;
		const message = entry.message;
		if (message === streaming || (message.role === "assistant" && message.timestamp === streaming?.timestamp))
			sawStreaming = true;
		if (message.role === "assistant" && isSavedProactiveDecline(manager, message, entry.id)) continue;
		yield expandMessageTextForDisplay(aliases, message);
	}
	if (streaming && !sawStreaming) {
		if (isProactiveDeclineText(streaming, true) && port.getSession().getSessionWorkState().isProactiveAngleActive)
			return;
		yield expandMessageTextForDisplay(aliases, streaming);
	}
}

function overridesStoredOAuth(registry: UsageOverviewRegistry, provider: string): boolean {
	const auth = registry.authStorage;
	return Boolean(auth.getRuntimeApiKey?.(provider)) && auth.get(provider)?.type === "oauth";
}

/** Active obligations are unresolved open work, not a failed requirement branch. */
export function graphChecksFromVerificationObligations(
	obligations: ReadonlyArray<{ id: string; command?: string }>,
): DecisionGraphInput["checks"] {
	return obligations.map((obligation) => ({
		text: obligation.command ?? obligation.id,
		status: "pending",
	}));
}

const PLAN_STEP_STATUS: Readonly<Record<TaskStepStatus, DecisionPlanStepStatus>> = {
	pending: "pending",
	in_progress: "active",
	completed: "done",
	blocked: "blocked",
	cancelled: "cancelled",
};

/** Questions asked in the current objective, as the graph's YOU node counts them. */
export interface HumanInputTally {
	objectiveId?: string;
	question?: string;
	askedAt?: number;
	asked: number;
	answered: number;
}

type MouseOwner =
	| { kind: "terminal" | "detached" }
	| { kind: "workbench"; focus: Component | null }
	| { kind: "agents"; focus: AgentsOverlay }
	| { kind: "transcript"; focus: TranscriptPager };

/** Mouse capture and dispatch must agree on which surface owns the next report. */
export function bindWorkbenchInput(
	ui: TUI,
	controller: Pick<WorkbenchController, "cancelPointerGesture" | "handleInput">,
	isInteractive: () => boolean,
	mouseEnabled: () => boolean,
	cancelPendingPaste?: () => void,
): () => void {
	const terminal = { kind: "terminal" } as const;
	let owner: MouseOwner = terminal;
	const transfer = (next: MouseOwner): MouseOwner => {
		const previous = owner;
		owner = next;
		if (previous.kind === "workbench") {
			controller.cancelPointerGesture();
			cancelPendingPaste?.();
		} else if (previous.kind === "agents") previous.focus.cancelPointer();
		else if (previous.kind === "transcript" && previous.focus.focused) {
			// Disabling capture can end a selection without blurring the pager.
			previous.focus.clearSelection();
		}
		return owner;
	};
	const resolve = (): MouseOwner => {
		if (owner.kind === "detached") return owner;
		if (!mouseEnabled()) return transfer(terminal);
		const focus = ui.getFocusedComponent?.();
		if (focus instanceof AgentsOverlay && focus.capturesMouse) {
			return owner.kind === "agents" && owner.focus === focus ? owner : transfer({ kind: "agents", focus });
		}
		if (focus instanceof TranscriptPager) {
			return owner.kind === "transcript" && owner.focus === focus ? owner : transfer({ kind: "transcript", focus });
		}
		if (!isInteractive()) return transfer(terminal);
		return owner.kind === "workbench" && owner.focus === focus ? owner : transfer({ kind: "workbench", focus });
	};
	ui.setMouseSuspendedPredicate?.(() => resolve().kind === "terminal");
	ui.terminal.setMouseTracking?.(mouseEnabled());
	const stop = ui.addInputListener((data) => {
		if (owner.kind === "detached") return undefined;
		if (!isMouseSequence(data)) return controller.handleInput(data);
		const target = resolve();
		if (target.kind === "transcript" || target.kind === "agents") return undefined;
		if (target.kind === "workbench") controller.handleInput(data);
		// A final report can arrive after capture stops. Never pass protocol bytes to the editor.
		return { consume: true };
	});
	return () => {
		if (owner.kind === "detached") return;
		transfer({ kind: "detached" });
		stop();
		ui.terminal.setMouseTracking?.(false);
		ui.setMouseSuspendedPredicate?.(undefined);
	};
}

/**
 * Owns the mounted Workbench and everything that follows it: its input listener, the session listeners
 * that feed the Decision graph, the flow trace and the question tally. Only this class writes them; the
 * interactive host reads the workbench through `workbench` and tears the rest down through `dispose`.
 */
export class InteractiveLayout {
	private readonly port: InteractiveLayoutPort;
	private readonly graphProjection: WorkbenchViewProjection<DecisionGraphModel>;
	private statusProjection?: WorkbenchViewProjection<{ segments: OperatorPovSegment[]; state: SessionWorkState }>;
	private rosterProjection?: WorkbenchViewProjection<WorkbenchChatRosterSnapshot | undefined>;
	/** What actually happened in the session, recorded where it happens; the graph views draw from it. */
	private readonly flowTrace = new FlowTrace();
	/** Questions asked in the current objective; survives a session rebind so the graph's YOU node keeps its counts. */
	private readonly humanInputTally: HumanInputTally = { asked: 0, answered: 0 };
	private workbenchController: WorkbenchController | undefined;
	private disposed = false;
	private pasteRequestId = 0;
	private workbenchInputCleanup: (() => void) | undefined;
	/** Unsubscribes every session listener the layout holds; set when the layout mounts or rebinds. */
	private disposeOperatorProjection: (() => void) | undefined;
	/** The bound session's live watch count, kept between changes of its saved routines; rebuilt with the session. */
	private watchCount: SessionWatchCount | undefined;
	/** Output tokens per second of the session's latest run; the POV bar shows it. */
	private generationRate = new GenerationRate();
	/** Conservative retention bounds for the last cached request; uncertain intervals have no countdown. */
	private cacheClock = new CacheClock();
	private quotaStore?: ProviderLimitStore;
	private unsubscribeUsage?: () => void;
	private watchedAccountKey?: string;
	private get usageMonitor(): AccountUsageMonitor {
		return this.port.usageMonitor ?? getSharedAccountUsageMonitor(this.port.getSession().modelRegistry);
	}
	private activeQuota?: {
		accountKey: string;
		modelKey: string;
		fetched?: AccountUsageSnapshot;
		fetchedSignature?: QuotaSelectionSignature;
		passive?: AccountUsageSnapshot;
		passiveSignature?: QuotaSelectionSignature;
		snapshot?: AccountUsageSnapshot;
	};
	private quotaSelection?: {
		snapshot: AccountUsageSnapshot;
		snapshotSignature: QuotaSelectionSignature;
		modelKey: string;
		accountKey: string;
		sampledAt: number;
		expiresAtMs: number;
		windows: ActiveQuotaWindows | undefined;
	};
	/** Last quota projection sent to the UI, retained across refreshes that read the same raw snapshot. */
	private publishedQuotaWindows?: ActiveQuotaWindows;
	private quotaExpiryTimer: ReturnType<typeof setTimeout> | undefined;
	private quotaExpiryAt: number | undefined;
	private cacheTicker: ReturnType<typeof setInterval> | undefined;
	private cacheBoundaryTimer: ReturnType<typeof setTimeout> | undefined;
	private operatorStatusBar: OperatorPovBarComponent | undefined;
	private lastCacheClockKey: string | undefined;
	/** The objective the session listeners last saw; a change clears the flow trace and System One evidence. */
	private lastObjectiveId: string | undefined;
	/** The completed goal whose flow trace and evidence were already cleared, so the clear runs once per goal. */
	private clearedCompletedGoalId: string | undefined;

	constructor(port: InteractiveLayoutPort) {
		this.port = port;
		this.graphProjection = this.projectView(() => this.composeDecisionGraph());
	}

	private projectView<View>(compose: () => View): WorkbenchViewProjection<View> {
		return new WorkbenchViewProjection({
			requestedRevision: () => this.port.ui.renderRequestRevision,
			compose,
			publish: () => this.port.ui.requestPresentationRender(),
		});
	}

	get workbench(): WorkbenchController | undefined {
		return this.workbenchController;
	}

	/**
	 * The Decision graph's model, sampled from the session's own live state: the operator
	 * projection and its stage log, the System One ledger, the router's foreground snapshot, lane records, the
	 * task's steps and the goal's requirements (what it needs), verification obligations (what it must
	 * pass), the cycle's receipts and the lane's background tools. Nothing here is a second state machine.
	 */
	private composeDecisionGraph(): DecisionGraphModel {
		const session = this.port.getSession();
		const now = Date.now();
		const projection = session.operatorProjection.getProjection();
		// The tally resets in the subscriber when a question arrives under a new objective; a frame only
		// reads it, so counts from an earlier objective are not shown for this one.
		const humanInput: HumanInputTally =
			this.humanInputTally.objectiveId === projection.objective_id
				? this.humanInputTally
				: { asked: 0, answered: 0 };
		const task = session.getTaskStepsStateSnapshot();
		const goal = session.getGoalStateSnapshot();
		// The session listeners already cleared what an earlier objective or a completed goal left behind
		// (`observeObjective`, `settleCompletedGoal`); a frame composes from that state and changes none of it.
		const allLanes = session.getLaneRecords();
		const goalDoneAndIdle = this.goalDoneAndIdle(session, goal, allLanes);
		const plan: DecisionGraphInput["plan"] = task
			? task.steps.map((step) => ({ title: step.content, status: PLAN_STEP_STATUS[step.status] }))
			: (goal?.requirements ?? []).map((requirement) => ({
					title: requirement.text,
					status:
						requirement.status === "satisfied"
							? "done"
							: requirement.status === "blocked"
								? "blocked"
								: "pending",
				}));
		const retainedChecks = graphChecksFromVerificationObligations(session.getVerificationObligations());
		const checks: DecisionGraphInput["checks"] = [
			...(goal
				? goal.requirements.map((requirement) => ({
						text: requirement.text,
						status:
							requirement.status === "satisfied"
								? ("satisfied" as const)
								: requirement.status === "blocked"
									? ("failed" as const)
									: ("pending" as const),
					}))
				: []),
			...retainedChecks,
		];
		const peerFindings: NonNullable<DecisionGraphInput["peerFindings"]> = session
			.getSemanticVerificationObligations()
			.map(({ id, source }) => ({ id, source }));
		const idlePreparation = session.getIdlePreparationView();
		const health = session.getSemanticPlaneHealth();
		const route = session.getForegroundRouteSnapshot();
		if (goalDoneAndIdle) {
			// Clear the goal’s history, not unresolved checks on the current branch.
			return buildDecisionGraphModel({
				projection,
				stageLog: { loop: 1, stages: [], entries: [] },
				health,
				evaluations: [],
				route,
				lanes: [],
				plan: [],
				checks: retainedChecks,
				peerFindings,
				receipts: { actions: 0, fileEffects: 0, failures: 0 },
				humanInput: { asked: 0, answered: 0 },
				events: [],
				flow: [],
				backgroundTools: [],
				nowMs: now,
			});
		}
		const stageLog = session.operatorProjection.getStageLog(now);
		// Lanes and evaluations from an earlier objective or completed goal do not linger in this one.
		const entryStart = stageLog.entries[0]?.enteredAt;
		const lanes = allLanes.filter(
			(lane) =>
				isActiveLaneStatus(lane.status) ||
				(entryStart !== undefined && Date.parse(lane.completedAt ?? lane.startedAt ?? "") >= entryStart - 1000),
		);
		const evaluations =
			entryStart === undefined
				? session.getSemanticEvaluations()
				: session.getSemanticEvaluations().filter((record) => record.endedAt >= entryStart - 1000);
		return buildDecisionGraphModel({
			projection,
			stageLog,
			health,
			evaluations,
			route,
			lanes,
			plan,
			checks,
			peerFindings,
			receipts: this.workbenchController?.evidenceCounts() ?? { actions: 0, fileEffects: 0, failures: 0 },
			humanInput: {
				...(humanInput.question ? { question: humanInput.question } : {}),
				...(humanInput.askedAt !== undefined ? { askedAt: humanInput.askedAt } : {}),
				asked: humanInput.asked,
				answered: humanInput.answered,
			},
			events: session.operatorProjection.getVisibleEvents(),
			flow: this.flowTrace.snapshot(),
			...(idlePreparation ? { idlePreparation } : {}),
			backgroundTools: (this.port.activityLane?.getItems() ?? []).flatMap((item) =>
				isBackgroundToolActivityItem(item) && item.status !== "success" && item.status !== "failure"
					? [{ name: item.label, ...(item.startedAt !== undefined ? { startedAt: item.startedAt } : {}) }]
					: [],
			),
			nowMs: now,
		});
	}

	/** A completed goal with nothing left in progress: no streaming run, no open flow event, no live lane. */
	private goalDoneAndIdle(session: AgentSession, goal: GoalState | undefined, lanes: readonly LaneRecord[]): boolean {
		// The projection carries no execution record; an open flow event is the one in-progress fact.
		return (
			goal?.status === "completed" &&
			!session.isStreaming &&
			!this.flowTrace.snapshot().some((event) => event.endedAt === undefined) &&
			!lanes.some((lane) => isActiveLaneStatus(lane.status))
		);
	}

	/**
	 * An objective change clears the flow trace and System One evidence the earlier objective left. Runs on
	 * every projection publish, whether or not the Decision graph is drawn; the first objective seen clears nothing.
	 */
	private observeObjective(objectiveId: string | undefined): void {
		if (this.lastObjectiveId !== undefined && this.lastObjectiveId !== objectiveId) {
			this.flowTrace.reset();
			this.workbenchController?.resetSystemOneEvidence();
		}
		this.lastObjectiveId = objectiveId;
	}

	/**
	 * A settled, completed goal clears the flow trace and System One evidence once per goal. Runs from every
	 * listener whose update can settle it (projection, session events, lanes, questions, foreground activity),
	 * whether or not the Decision graph is drawn.
	 */
	private settleCompletedGoal(): void {
		// Not before the workbench mounts: its first restore settles, so a listener replaying state during `mount`
		// cannot spend the once-per-goal clear before the restored evaluations are in the flow trace.
		if (!this.workbenchController) return;
		const session = this.port.getSession();
		// A streaming run is never settled; checked first, as session events arrive per streamed token.
		if (session.isStreaming) return;
		const goal = session.getGoalStateSnapshot();
		if (!goal || this.clearedCompletedGoalId === goal.goalId) return;
		if (!this.goalDoneAndIdle(session, goal, session.getLaneRecords())) return;
		this.clearedCompletedGoalId = goal.goalId;
		this.flowTrace.reset();
		this.workbenchController?.resetSystemOneEvidence();
	}

	/** Settles the views against the session's objective, records its System One evaluations into them, then settles the goal. */
	private restoreSemanticViews(): void {
		if (!this.workbenchController) return;
		const session = this.port.getSession();
		// Settled here rather than on a frame's first compose, so it holds before any frame and with the graph hidden. The objective
		// goes first: a rebind to a session with another objective clears the views, and that clear must not wipe what is restored below.
		this.observeObjective(session.operatorProjection.getProjection().objective_id);
		for (const record of session.getSemanticEvaluations()) {
			this.workbenchController.recordSystemOneEvaluation(record);
			this.flowTrace.observeEvaluation(record);
		}
		// After the restore: a completed goal's once-per-goal clear must land after its restored evaluations, not before them.
		this.settleCompletedGoal();
	}

	/**
	 * The layout's session listeners: projection publishes, stage-log transitions, settled System One
	 * evaluations and questions to the operator. Bound to the host's session as it is now, so the host
	 * calls `rebindSession` after it swaps the session (resume, new session), which disposes the previous
	 * set first; `mount` calls this once.
	 */
	private subscribe(): void {
		this.disposeOperatorProjection?.();
		this.cacheClock = new CacheClock();
		this.lastCacheClockKey = undefined;
		this.quotaSelection = undefined;
		this.graphProjection.reset();
		this.statusProjection?.reset();
		this.rosterProjection?.reset();
		const port = this.port;
		const session = port.getSession();
		const refreshPr = () =>
			refreshPullRequestView(port.getSessionManager().getCwd(), port.footerDataProvider.getGitHeadRef());
		const unsubscribeBranch = port.footerDataProvider.onBranchChange(refreshPr);
		const unsubscribeStatus = port.footerDataProvider.onStatusChange(() => {
			this.statusProjection?.markStale();
			port.ui.requestRender();
		});
		this.quotaStore = new ProviderLimitStore(port.getSessionManager().getStorageRoots().agentDir);
		const unsubscribeMonitor = this.usageMonitor.subscribe((key) => {
			if (splitProviderAccountKey(key).provider === session.model?.provider) this.refreshActiveQuota(false);
		});
		const unsubscribeRegistry = session.modelRegistry.subscribeRefresh?.(() => this.refreshActiveQuota());
		const unsubscribeAuth = session.modelRegistry.authStorage.onDidChange?.((provider) => {
			if (!provider || provider === session.model?.provider) this.refreshActiveQuota();
		});
		refreshPr();
		this.refreshActiveQuota();
		// Every publish carries the objective; the objective-change and completed-goal clears run here, not in a frame.
		const unsubscribeOperatorProjection = session.operatorProjection.subscribe((projection) => {
			this.observeObjective(projection.objective_id);
			this.settleCompletedGoal();
			port.ui.requestRender();
		});
		// The stage log fires on every transition; the graph pane's timers and lit stage follow it.
		const unsubscribeStageChange = session.operatorProjection.onStageChange(() => port.ui.requestRender());
		// The flow trace belongs to the session it records: a swapped session starts its own.
		const flow = this.flowTrace;
		flow.reset();
		this.generationRate = new GenerationRate();
		const rate = this.generationRate;
		const unsubscribeFlow = session.subscribe(
			(event) => {
				const internalReply =
					event.type === "message_end" &&
					event.message.role === "assistant" &&
					isProactiveDeclineText(event.message) &&
					session.getSessionWorkState().isProactiveAngleActive;
				if (!internalReply) flow.observe(event);
				rate.observe(event);
				this.cacheClock.observe(event);
				if (event.type === "compaction_start" || event.type === "compaction_end")
					this.statusProjection?.markStale();
				if (
					event.type === "usage_updated" ||
					event.type === "agent_end" ||
					event.type === "turn_end" ||
					event.type === "model_select"
				) {
					this.statusProjection?.markStale();
					port.ui.requestRender();
					this.refreshActiveQuota();
				}
				if (event.type === "agent_end") refreshPr();
				if (event.type === "message_end" && event.message.role === "assistant") this.syncCacheTicker();
				this.settleCompletedGoal();
			},
			{ publishesMessageEdits: true },
		);
		// A run turns idle only after its `agent_end` listeners settle; the submission's release follows that.
		const unsubscribeForegroundActivity = session.subscribeForegroundActivity(() => this.settleCompletedGoal());
		flow.observeLanes(session.getLaneRecords());
		const unsubscribePullRequest = onPullRequestChange(() => port.ui.requestRender());
		const unsubscribeCiStatus = port.ciStatus?.subscribeStatus(() => port.ui.requestRender());
		const lanes = session.backgroundLanes;
		const watchCount = new SessionWatchCount(
			{
				routines: () => lanes.getBotTeamStore().listRoutines(),
				ownWatches: (nowMs) => lanes.ownWatches().liveCount(nowMs),
				subscribe: (listener) => {
					const routines = lanes.subscribeRoutineDefinitions(listener);
					const own = lanes.ownWatches().subscribe(listener);
					return () => {
						routines();
						own();
					};
				},
				parentSessionId: () => port.getSessionManager().getSessionId(),
				now: () => Date.now(),
			},
			() => port.ui.requestRender(),
		);
		this.watchCount = watchCount;
		const unsubscribeLanes = session.onLaneRecordsChanged((records) => {
			flow.observeLanes(records);
			port.footerDataProvider.setAutonomyStatusSnapshot(session.getAutonomyStatusSnapshot());
			this.statusProjection?.markStale();
			this.settleCompletedGoal();
			port.refreshActivityLane?.();
			port.ui.requestRender();
		});
		// Every settled System One evaluation is Execution evidence and changes the Decider row and the graph.
		const unsubscribeSemantic = session.onSemanticEvaluation((record) => {
			this.workbenchController?.recordSystemOneEvaluation(record);
			flow.observeEvaluation(record);
			port.ui.requestRender();
		});
		this.restoreSemanticViews();
		const humanInput = this.humanInputTally;
		const unsubscribeHumanInput = subscribeHumanInputActivity(port.getSessionManager(), (activity) => {
			flow.observeQuestion(activity);
			const objectiveId = session.operatorProjection.getProjection().objective_id;
			if (humanInput.objectiveId !== objectiveId) {
				humanInput.objectiveId = objectiveId;
				humanInput.asked = 0;
				humanInput.answered = 0;
				humanInput.question = undefined;
				humanInput.askedAt = undefined;
			}
			if (activity.phase === "waiting") {
				humanInput.asked++;
				humanInput.question = activity.request.questions[0]?.question;
				humanInput.askedAt = Date.parse(activity.request.createdAt) || Date.now();
			} else {
				humanInput.answered++;
				humanInput.question = undefined;
				humanInput.askedAt = undefined;
			}
			this.settleCompletedGoal();
			port.ui.requestRender();
		});
		this.disposeOperatorProjection = () => {
			unsubscribeOperatorProjection();
			unsubscribeStageChange();
			unsubscribeSemantic();
			unsubscribeHumanInput();
			unsubscribeFlow();
			unsubscribeForegroundActivity();
			unsubscribeLanes();
			unsubscribePullRequest();
			unsubscribeBranch();
			unsubscribeStatus();
			unsubscribeAuth?.();
			unsubscribeRegistry?.();
			unsubscribeMonitor();
			this.watchUsage(undefined);
			this.quotaStore = undefined;
			this.stopQuotaExpiryTimer();
			unsubscribeCiStatus?.();
			watchCount.dispose();
			if (this.watchCount === watchCount) this.watchCount = undefined;
			this.stopCacheTicker();
			port.activityLane?.setExternalClock("decision-graph", false);
			this.disposeOperatorProjection = undefined;
		};
		this.syncCacheTicker();
	}

	/** Tick the warm countdown, then schedule one redraw at the conservative cold bound. */
	private syncCacheTicker(): void {
		const remaining = this.cacheClock.remainingMs();
		if (remaining === undefined || remaining <= 0) {
			this.stopCacheTicker();
			const next = this.cacheClock.nextBoundaryMs();
			if (next !== undefined) {
				this.cacheBoundaryTimer = setTimeout(() => {
					this.cacheBoundaryTimer = undefined;
					this.tickCacheClock();
				}, next);
				this.cacheBoundaryTimer.unref();
			}
			return;
		}
		if (this.cacheBoundaryTimer) clearTimeout(this.cacheBoundaryTimer);
		this.cacheBoundaryTimer = undefined;
		if (this.cacheTicker) return;
		this.cacheTicker = setInterval(() => this.tickCacheClock(), 1000);
		this.cacheTicker.unref();
	}

	private cacheClockKeyOf(hitPercent: number | undefined, remainingMs: number | undefined): string {
		const cache = footerCacheStatus(hitPercent, remainingMs);
		return `${cache.hitText ?? ""}\0${cache.clock ?? ""}\0${cache.live ? 1 : 0}\0${cache.expiring ? 1 : 0}`;
	}

	private tickCacheClock(): void {
		const key = this.cacheClockKeyOf(this.port.footer.cacheHitPercent(true), this.cacheClock.remainingMs());
		if (key !== this.lastCacheClockKey) {
			this.lastCacheClockKey = key;
			this.operatorStatusBar?.bumpClock();
			this.port.ui.requestPresentationRender();
		}
		this.syncCacheTicker();
	}

	private stopCacheTicker(): void {
		if (this.cacheTicker) clearInterval(this.cacheTicker);
		if (this.cacheBoundaryTimer) clearTimeout(this.cacheBoundaryTimer);
		this.cacheTicker = undefined;
		this.cacheBoundaryTimer = undefined;
	}

	private stopQuotaExpiryTimer(): void {
		clearTimeout(this.quotaExpiryTimer);
		this.quotaExpiryTimer = undefined;
		this.quotaExpiryAt = undefined;
	}

	private armQuotaExpiryTimer(
		windows: ActiveQuotaWindows | undefined,
		observedAt: number | undefined,
		now: number,
	): void {
		this.stopQuotaExpiryTimer();
		const delay = nextQuotaExpiryMs(windows, observedAt, now);
		if (delay === undefined) return;
		this.quotaExpiryAt = now + delay;
		this.quotaExpiryTimer = setTimeout(() => {
			this.quotaExpiryTimer = undefined;
			this.quotaExpiryAt = undefined;
			this.refreshActiveQuota();
		}, delay);
		this.quotaExpiryTimer.unref();
	}

	private publishQuotaWindows(): void {
		this.stopQuotaExpiryTimer();
		const now = Date.now();
		const windows = this.readActiveQuotaWindows(now);
		if (!isDeepStrictEqual(this.publishedQuotaWindows, windows)) {
			this.publishedQuotaWindows = windows;
			this.port.ui.requestPresentationRender();
		}
		this.armQuotaExpiryTimer(windows, this.activeQuota?.snapshot?.observedAt, now);
	}

	private readActiveQuotaWindows(now = Date.now()): ActiveQuotaWindows | undefined {
		const { model, modelRegistry } = this.port.getSession();
		const quota = this.activeQuota;
		if (!model || !quota || quota.modelKey !== `${model.provider}/${model.id}`) return undefined;
		if (overridesStoredOAuth(modelRegistry, model.provider)) return undefined;
		if (effectiveAccountKey(modelRegistry.authStorage, model.provider, modelRegistry) !== quota.accountKey)
			return undefined;
		if (
			(quota.fetched && !quota.fetchedSignature?.matches(quota.fetched)) ||
			(quota.passive && !quota.passiveSignature?.matches(quota.passive))
		) {
			quota.snapshot = mergeUsageSnapshots(quota.fetched, quota.passive);
			quota.fetchedSignature = quota.fetched ? new QuotaSelectionSignature(quota.fetched) : undefined;
			quota.passiveSignature = quota.passive ? new QuotaSelectionSignature(quota.passive) : undefined;
		}
		const snapshot = quota.snapshot;
		if (!snapshot) return undefined;
		const cached = this.quotaSelection;
		if (
			cached?.snapshot === snapshot &&
			cached.modelKey === quota.modelKey &&
			cached.accountKey === quota.accountKey &&
			now >= cached.sampledAt &&
			now < cached.expiresAtMs &&
			cached.snapshotSignature.matches(snapshot)
		)
			return cached.windows;
		const windows = selectQuotaWindows(snapshot, now, model.id);
		this.quotaSelection = {
			snapshot,
			snapshotSignature: new QuotaSelectionSignature(snapshot),
			modelKey: quota.modelKey,
			accountKey: quota.accountKey,
			sampledAt: now,
			expiresAtMs: quotaSelectionExpiresAt(snapshot, now),
			windows,
		};
		if (!this.disposed) {
			const delay = nextQuotaExpiryMs(windows, snapshot.observedAt, now);
			if (delay !== undefined && (this.quotaExpiryAt === undefined || now + delay < this.quotaExpiryAt)) {
				this.armQuotaExpiryTimer(windows, snapshot.observedAt, now);
			}
		}
		return windows;
	}

	private watchUsage(key: string | undefined): void {
		if (this.watchedAccountKey === key) return;
		this.unsubscribeUsage?.();
		this.watchedAccountKey = key;
		this.unsubscribeUsage =
			key === undefined ? undefined : this.quotaStore?.subscribeUsage(key, () => this.refreshActiveQuota(false));
	}

	/** Store writes and completed requests only resample; session events may also request a refresh. */
	private refreshActiveQuota(fetch = true): void {
		if (this.disposed) return;
		const { model, modelRegistry: registry } = this.port.getSession();
		const monitor = this.usageMonitor;
		const accounts =
			model && !overridesStoredOAuth(registry, model.provider)
				? listAuthenticatedAccounts(
						registry,
						(provider, key) => fetch && provider === model.provider && monitor.canRefresh(key),
					)
				: [];
		const account = accounts.find(
			(candidate) => candidate.provider === model?.provider && monitor.supports(candidate, registry),
		);
		this.watchUsage(account?.accountKey);
		if (model && account) {
			const fetched = latestUsageSnapshot(monitor.state(account, registry));
			const record = this.quotaStore?.readUsage(account.accountKey);
			const passive = record && passiveSnapshot(record);
			const snapshot = mergeUsageSnapshots(fetched, passive);
			this.activeQuota = snapshot
				? {
						modelKey: `${model.provider}/${model.id}`,
						accountKey: account.accountKey,
						fetched,
						fetchedSignature: fetched ? new QuotaSelectionSignature(fetched) : undefined,
						passive,
						passiveSignature: passive ? new QuotaSelectionSignature(passive) : undefined,
						snapshot,
					}
				: undefined;
		} else {
			this.activeQuota = undefined;
		}
		if (!this.activeQuota) this.quotaSelection = undefined;
		this.publishQuotaWindows();
		if (fetch && account)
			void monitor
				.refresh(accounts, registry, {
					currentAccountKey: (provider) => effectiveAccountKey(registry.authStorage, provider, registry),
					onlyAccountKey: account.accountKey,
				})
				.catch(() => undefined);
	}

	/** Rebinds the layout's session listeners to the host's current session; a layout that never mounted has none. */
	rebindSession(): void {
		if (this.workbenchController) this.subscribe();
	}

	/** Releases the session listeners, the input listener and the workbench. */
	dispose(): void {
		this.disposed = true;
		this.quotaSelection = undefined;
		this.activeQuota = undefined;
		this.publishedQuotaWindows = undefined;
		this.stopQuotaExpiryTimer();
		this.disposeOperatorProjection?.();
		this.graphProjection.reset();
		this.statusProjection?.reset();
		this.rosterProjection?.reset();
		this.workbenchInputCleanup?.();
		this.workbenchInputCleanup = undefined;
		this.workbenchController?.dispose();
	}

	mount(): void {
		const port = this.port;
		if (!port.hasHumanAudience) {
			for (const child of [port.headerContainer, port.chatContainer, port.editorContainer]) port.ui.addChild(child);
			return;
		}
		port.extensionUiHost.renderWidgets();
		// One status row when the width allows; the status band should use the width, not stack.
		port.footer.setCompact(true);
		port.footer.setOperatorFooter(true);
		const operatorStatusSource: OperatorPovSource = {
			getProjection: () => port.getSession().operatorProjection.getProjection(),
			getRouteSnapshot: () => port.getSession().getForegroundRouteSnapshot(),
			getSemanticPlaneHealth: () => port.getSession().getSemanticPlaneHealth(),
			getCostSummary: () => port.getSession().getCostSummary(),
			getTaskMetrics: () => port.getSession().getTaskAndModelMetrics().currentTask,
			isUsingSubscription: () => {
				const session = port.getSession();
				return session.model ? session.modelRegistry.isUsingSubscription(session.model) : false;
			},
			getSelfCompactionView: () => port.getSession().getSelfCompactionView(),
			getWorkerCounts: () => {
				const records = port.getSession().getLaneRecords();
				let running = 0;
				let queued = 0;
				for (const record of records) {
					if (record.status === "running") running++;
					else if (record.status === "queued") queued++;
				}
				return { running, queued };
			},
			getRunningBackgroundToolCount: () => port.getSession().getRunningBackgroundToolCount(),
			getCiStatus: () => port.ciStatus?.readStatus(),
			getGoalState: () => port.getSession().getGoalStateSnapshot(),
			getWatchCount: () => this.watchCount?.read() ?? 0,
			getTokensPerSecond: () => this.generationRate.tokensPerSecond,
			getCacheHitPercent: () => port.footer.cacheHitPercent(true),
			getCacheRemainingMs: () => this.cacheClock.remainingMs(),
			getAutonomyStatus: () => port.footerDataProvider.getAutonomyStatus(),
			getExtensionStatuses: () => port.footerDataProvider.getExtensionStatuses(),
			getAdvisorBadge: () => advisorBadge(port.getSettings().getAdvisorSettings?.()),
			getVerificationFindings: () => port.getSession().getSemanticVerificationObligations(),
		};
		const statusProjection = this.projectView(() => {
			const state = port.getSession().getSessionWorkState();
			return {
				segments: buildOperatorPovSegments(
					{ ...operatorStatusSource, getSessionWorkState: () => state },
					{ omitContext: true, omitCache: true },
				),
				state,
			};
		});
		this.statusProjection = statusProjection;
		this.rosterProjection = this.projectView(() => port.getChatRoster?.());
		const operatorStatus = new OperatorPovBarComponent(
			() => statusProjection.read()?.segments,
			() => statusProjection.markStale(),
			() => {
				// Compatibility loaders (e.g. extension indicators) are another source for the same row.
				return port.activityLane?.readStatusRow(
					port.statusContainer.children.length ? (width) => port.statusContainer.render(width) : undefined,
					statusProjection.read()?.state,
				);
			},
			() => {
				const hitPercent = port.footer.cacheHitPercent(true);
				const remainingMs = this.cacheClock.remainingMs();
				this.lastCacheClockKey = this.cacheClockKeyOf(hitPercent, remainingMs);
				return { hitPercent, remainingMs };
			},
		);
		this.operatorStatusBar = operatorStatus;
		this.subscribe();
		const view = new WorkbenchComponent({
			conversation: port.chatContainer,
			activeConversation: () => port.getActiveChatContainer?.() ?? port.chatContainer,
			history: port.history,
			onInvalidateCachedConversations: () => port.onInvalidateCachedConversations?.(),
			editor: port.editorContainer,
			header: port.headerContainer,
			nativeStatus: port.statusContainer,
			operatorStatus,
			brand: APP_NAME,
			title: () => port.getSessionManager().getSessionName() || path.basename(port.getSessionManager().getCwd()),
			conversationHeader: port.getConversationHeader,
			chatRoster: () => this.rosterProjection?.read(),
			autoFoldEmptyChats: true,
			branch: () => port.footerDataProvider.getGitBranch(),
			contextView: () => port.getSession().getSelfCompactionView(),
			quotaWindows: () => this.readActiveQuotaWindows(),
			model: () => {
				const { model, thinkingLevel } = port.getSession().state;
				if (!model) return undefined;
				return {
					name: model.name || model.id,
					fast: port.footer.fastModeEnabled(),
					...(model.reasoning ? { thinking: thinkingLevel || "off" } : {}),
				};
			},
			pullRequest: () =>
				peekPullRequestView(port.getSessionManager().getCwd(), port.footerDataProvider.getGitHeadRef()),
			dock: [port.pendingMessagesContainer, port.widgetContainerAbove, port.footer],
			dockBelow: [port.widgetContainerBelow],
			viewportRows: () => port.ui.terminal.rows,
		});
		const isInteractive = () => !port.ui.hasOverlay() && port.editorContainer.children[0] === port.getEditor();
		const mouseEnabled = () => port.getSettings().getWorkbenchSettings().mouse === "on";
		this.workbenchController = new WorkbenchController(view, {
			keybindings: port.keybindings,
			isInteractive,
			requestRender: () => port.ui.requestRender(),
			requestPresentationRender: () => port.ui.requestPresentationRender(),
			messages: () => conversationMessagesForCopy(port),
			copy: copyToClipboard,
			notice: (text, error) => port.activityLane?.announce(text, error ? "failure" : "neutral"),
			previewLimit: () => port.getSettings().getWorkbenchSettings().previews,
			onSwitchChat: () => port.onSwitchChat?.(),
			onOpenTranscript: port.onOpenTranscript,
			onInspectWorker: port.onInspectWorker,
			onSelectChatTarget: (target) => port.onSelectChatTarget?.(target),
			persistentTeams: () => port.getSession().listPersistentTeams(),
			persistentBots: () => port.getPersistentBots?.() ?? [],
			leaders: () => port.getSession().backgroundLanes.listLeaderRows(),
			taskMetrics: () => port.getSession().getTaskAndModelMetrics().currentTask,
			semanticEvaluations: () => port.getSession().getSemanticEvaluations(),
			activeForegroundCount: () => {
				const handedOff = new Set(
					port.activityLane
						?.getItems()
						.flatMap((item) =>
							isBackgroundToolActivityItem(item) &&
							item.toolCallId &&
							port.activeToolCalls.hasActive(item.toolCallId)
								? [item.toolCallId]
								: [],
						),
				);
				return port.activeToolCalls.size - handedOff.size;
			},
			activeBackgroundCount: () => port.activityLane?.getItems().filter(isBackgroundToolActivityItem).length ?? 0,
			// The terminal owns the mouse unless the operator hands it over; the choice persists.
			mouse: {
				enabled: mouseEnabled,
				set: (enabled) => {
					port.getSettings().setWorkbenchSetting("mouse", enabled ? "on" : "off");
					port.ui.terminal.setMouseTracking?.(enabled);
					port.ui.syncMouseSuspension?.();
				},
			},
			// Only the operator changes the work area; what they chose last time is where it starts.
			geometry: { save: (geometry) => port.getSettings().setWorkbenchSettings(geometry) },
			graph: (visible) => this.graphProjection.read(visible),
			// A foreground receipt is the root's, on the model actually answering; the running worker
			// (which may be `active_actors[0]`) never produces foreground receipts.
			workingDirectory: () => port.getSessionManager().getCwd(),
			attribution: () => {
				const route = port.getSession().getForegroundRouteSnapshot();
				const modelRef = route.activeModel ?? route.rootModel ?? undefined;
				const modelName = modelRef ? port.findModelName(modelRef) : undefined;
				return {
					kind: "root",
					label: route.switched ? "routed" : "root",
					modelRef,
					...(modelName ? { modelName } : {}),
				};
			},
			team: () => ({
				rootStreaming: port.getSession().isStreaming,
				projection: port.getSession().operatorProjection.getProjection(),
				health: port.getSession().getSemanticPlaneHealth(),
				last: port.getSession().getSemanticEvaluations().at(-1),
				route: port.getSession().getForegroundRouteSnapshot(),
				lanes: port.getSession().getLaneRecords(),
			}),
			clock: (running) => port.activityLane?.setExternalClock("decision-graph", running),
			paste: async () => {
				const canReadFocus = typeof port.ui.getFocusedComponent === "function";
				const targetFocus = canReadFocus ? port.ui.getFocusedComponent() : undefined;
				const targetEditor = port.getEditor();
				const pasteId = ++this.pasteRequestId;
				const text = await readClipboardText();
				if (this.disposed || pasteId !== this.pasteRequestId || !isInteractive()) return;
				if (canReadFocus && port.ui.getFocusedComponent() !== targetFocus) return;
				if (!text) {
					port.activityLane?.announce(interfaceText().interactive.clipboardEmpty, "neutral");
					return;
				}
				if (typeof port.ui.pasteText === "function" && port.ui.pasteText(text)) return;
				if (port.getEditor() !== targetEditor) return;
				if (!targetEditor.insertTextAtCursor) {
					port.activityLane?.announce(interfaceText().interactive.editorCannotPaste, "failure");
					return;
				}
				targetEditor.insertTextAtCursor(text);
				port.ui.requestRender();
			},
		});
		this.restoreSemanticViews();
		const stored = port.getSettings().getWorkbenchSettings();
		view.setMouseMode(stored.mouse === "on");
		view.applyGeometry(stored);
		this.workbenchInputCleanup = bindWorkbenchInput(
			port.ui,
			this.workbenchController,
			isInteractive,
			mouseEnabled,
			() => {
				this.pasteRequestId++;
			},
		);
		port.ui.addChild(view);
	}
}
