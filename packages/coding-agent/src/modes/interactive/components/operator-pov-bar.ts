import { stripVTControlCharacters } from "node:util";
import { type Component, RenderRevision, truncateToWidth, visibleWidth } from "@caupulican/pi-tui";
import type { CiStatusView } from "../../../core/ci-status-view.ts";
import type { SelfCompactionView } from "../../../core/compaction/self-compaction-controller.ts";
import {
	backgroundCostBreakdown,
	formatCompactTaskDuration,
	isTaskExecutionActive,
	type SessionCostSummary,
	type TaskExecutionMetrics,
} from "../../../core/cost/cost-summary.ts";
import { goalProgressMark, unfinishedGoalProgress } from "../../../core/goals/goal-progress.ts";
import type { GoalState } from "../../../core/goals/goal-state.ts";
import { interfaceText } from "../../../core/language/interface-text.ts";
import type { ForegroundRouteSnapshot } from "../../../core/model-router-controller.ts";
import { isIdleProjection } from "../../../core/operator-projection/decision-stage-log.ts";
import type { OperatorProjection } from "../../../core/operator-projection/types.ts";
import { formatRouteValue } from "../../../core/route-text.ts";
import { type SemanticPlaneHealth, semanticPlaneHealthValue } from "../../../core/system-one/semantic-plane-health.ts";
import type { SessionWorkState } from "../../../kernel/session-work-state.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { type OpenFinding, verificationSummary } from "../verification-commands.ts";
import type { ActivityStatusRow } from "./activity-lane.ts";
import { footerCacheStatus, formatTokens } from "./footer.ts";
import { formatExtensionStatuses, sanitizeStatusText } from "./footer-status-text.ts";
import { paintGauge, selfCompactionGauge } from "./self-compaction-gauge.ts";

/**
 * Everything the POV bar reads. Each getter is a live read of canonical runtime state — the
 * session's projection, the router's foreground snapshot, the semantic plane's observed health and
 * the session's cost summary. The bar holds no state of its own and never renders a literal.
 */
export interface OperatorPovSource {
	getProjection(): OperatorProjection;
	getRouteSnapshot(): ForegroundRouteSnapshot;
	getSemanticPlaneHealth(): SemanticPlaneHealth;
	getCostSummary(): Pick<
		SessionCostSummary,
		| "currentCost"
		| "ownCost"
		| "costEstimate"
		| "sessionTokens"
		| "subagentCost"
		| "subagentReports"
		| "historySummaryCost"
		| "historySummaryReports"
	>;
	/** True when the foreground model runs on a flat-rate subscription: the dollars shown are catalog estimates. */
	isUsingSubscription(): boolean;
	getTaskMetrics?(): TaskExecutionMetrics | undefined;
	getSessionWorkState?(): SessionWorkState;
	getWorkerCounts?(): { readonly running: number; readonly queued: number };
	getRunningBackgroundToolCount?(): number;
	getSelfCompactionView?(): SelfCompactionView;
	/** The branch's recorded CI verdict (core/ci-status-view.ts); absent when none is recorded. */
	getCiStatus?(): CiStatusView | undefined;
	/** The session's goal state; an unfinished goal is marked on the bar with its requirement count. */
	getGoalState?(): GoalState | undefined;
	/**
	 * The session's live watches, its ledger's and the routine watches an earlier build armed (armed conditions waiting on
	 * a file, process, port, command or page); a cached read.
	 */
	getWatchCount?(): number;
	/** Mandatory findings, separate from advisory System One doubts. */
	getVerificationFindings?(): readonly OpenFinding[];
	getAdvisorBadge?(): { value: string; tone: "warning" | "muted" } | undefined;
	/** Output tokens per second of the latest run that generated any; undefined before the first. */
	getTokensPerSecond?(): number | undefined;
	/** Conservative warm-bound countdown; 0 after the cold bound, undefined between bounds or without captured timing. */
	getCacheRemainingMs?(): number | undefined;
	/** Latest turn prompt cache hit percentage (0..100). */
	getCacheHitPercent?(): number | undefined;
	/** Compact single-line autonomy status summary when active. */
	getAutonomyStatus?(): string | undefined;
	/** Extension status entries keyed by extension id. */
	getExtensionStatuses?(): ReadonlyMap<string, string> | undefined;
}

export type OperatorPovSegmentId =
	| "working"
	| "block"
	| "next"
	| "route"
	| "system-one"
	| "advisor"
	| "peer-findings"
	| "workers"
	| "background-tools"
	| "tps"
	| "task"
	| "tokens"
	| "cache"
	| "cost"
	| "proof"
	| "ci"
	| "goal"
	| "watch"
	| "autonomy"
	| "extensions"
	| "ctx";

export interface OperatorPovSegment {
	readonly id: OperatorPovSegmentId;
	readonly label: string;
	readonly value: string;
	/** Optional tail shown only while the width allows (e.g. spawned cost). */
	readonly extension?: string;
	/** Shorter value with the same meaning, used before any text is cut. */
	readonly compact?: string;
	/** Lower drops first; 0 is never dropped. */
	readonly dropOrder: number;
	readonly tone?: "muted" | "accent" | "warning" | "error" | "success";
	/** The value says what it is on its own (`$0.012`, `42%`, a symbol): the row draws it without its label. */
	readonly bare?: boolean;
	/** The value as drawn, with its own colors (a gauge, a status symbol). Plain mode and compact use `value`. */
	readonly styled?: string;
	/** How the phase supplements a live activity subject, if it adds information. */
	readonly duringActivity?: "detail" | "alert" | "input";
}

/** Facts are told apart by their quiet labels and the space between them, never by rules. */
export const OPERATOR_POV_SEPARATOR = "   ";

function formatCost(value: number): string {
	return `$${interfaceText().reports.formats.amount(value, 3)}`;
}

/**
 * System One in words, only when it is doing or needing something: judging (accent), degraded with the reason,
 * configured with no decision engine, or holding uncertain judgments. A healthy, idle or off System One says nothing;
 * an abbreviation and a dot at rest told the operator nothing they could act on.
 */
function systemOneStyled(health: SemanticPlaneHealth): string | undefined {
	const operator = interfaceText().frame.operator;
	const doubts = health.unresolvedDoubts?.length ?? 0;
	if (health.state === "evaluating")
		return theme.fg(
			"accent",
			`◆ ${operator.systemOneName} ${operator.systemOneJudging}${doubts ? ` · ${operator.systemOneUncertain(doubts)}` : ""}`,
		);
	if (health.state === "degraded" || health.state === "no-engine")
		return theme.fg("warning", `${operator.systemOneName} ${semanticPlaneHealthValue(health)}`);
	if (doubts) return theme.fg("warning", `${operator.systemOneName} · ${operator.systemOneUncertain(doubts)}`);
	return undefined;
}

/** CI that needs attention, in words: a passing or unknown run says nothing and is not drawn. */
function ciStyled(state: "running" | "red"): string {
	const operator = interfaceText().frame.operator;
	return state === "red" ? theme.fg("error", operator.ciFailed) : theme.fg("warning", operator.ciRunning);
}

export interface OperatorPovCacheClockReading {
	readonly hitPercent?: number;
	readonly remainingMs?: number;
}

/** Builds the live prompt-cache POV segment shared by `buildOperatorPovSegments` and `OperatorPovBarComponent`. */
export function buildCachePovSegment(reading?: OperatorPovCacheClockReading): OperatorPovSegment | undefined {
	if (!reading) return undefined;
	const cache = footerCacheStatus(reading.hitPercent, reading.remainingMs);
	const cacheHitText = cache.hitText;
	const cacheClockText = cache.clock !== undefined ? `◷ ${cache.clock}` : undefined;
	const compactClockText = cache.clock !== undefined ? `◷${cache.clock}` : undefined;
	if (!cacheHitText && !cacheClockText) return undefined;
	const cacheText = [cacheHitText, cacheClockText].filter(Boolean).join(" ");
	const coldWithoutHit = !cacheHitText && cache.clock !== undefined && !cache.live;
	const cacheColor = cache.expiring ? "warning" : coldWithoutHit ? "dim" : "muted";
	const compactHitText = cache.percent !== undefined ? `${cache.percent}%` : undefined;
	const compactCacheText =
		compactHitText && compactClockText
			? `${compactHitText} ${compactClockText}`
			: !cacheHitText && cache.live
				? compactClockText
				: undefined;
	return {
		id: "cache",
		label: interfaceText().frame.operator.cache,
		value: cacheText,
		...(compactCacheText ? { compact: compactCacheText } : {}),
		dropOrder: 18,
		...(cache.expiring ? { tone: "warning" as const } : {}),
		bare: true,
		styled: theme.fg(cacheColor, cacheText),
	};
}

/**
 * Builds the full segment list from live state. Width handling is separate so the content is
 * testable as data; see {@link layoutOperatorPovSegments}.
 */
export function buildOperatorPovSegments(
	source: OperatorPovSource,
	options?: { omitContext?: boolean; omitCache?: boolean },
): OperatorPovSegment[] {
	const operator = interfaceText().frame.operator;
	const projection = source.getProjection();
	const route = source.getRouteSnapshot();
	const health = source.getSemanticPlaneHealth();
	const cost = source.getCostSummary();
	const segments: OperatorPovSegment[] = [];

	const control = projection.control;
	const workState = source.getSessionWorkState?.();
	const livenessFault = Boolean(workState?.livenessFault);
	const needsInput = control.owner === "user" || workState?.phase === "waiting_user";
	const idle = workState ? workState.phase === "idle" : isIdleProjection(projection);

	let duringActivity: OperatorPovSegment["duringActivity"];
	let phaseLabel = operator.working;
	let phaseTone: "accent" | "warning" | "error" | "success" | undefined;
	let phaseValue = projection.current_action;
	let phaseBare = false;

	if (livenessFault) {
		duringActivity = "alert";
		phaseLabel = operator.livenessFault;
		phaseTone = "error";
		phaseValue = workState?.faultReason ?? projection.why ?? operator.livenessValue;
	} else if (needsInput) {
		duringActivity = "input";
		phaseLabel = operator.needsInput;
		phaseTone = "warning";
		phaseValue = projection.why || operator.needsInputValue;
	} else if (projection.phase === "blocked" || workState?.phase === "blocked") {
		duringActivity = "alert";
		phaseLabel = operator.blocked;
		phaseTone = "error";
		phaseValue = projection.why || operator.blockedValue;
	} else if (
		workState?.phase === "proactive_nudge" ||
		workState?.phase === "waiting_worker" ||
		workState?.phase === "waiting_tool"
	) {
		const activity = interfaceText().frame.activity;
		phaseBare = true;
		phaseValue =
			workState.phase === "proactive_nudge"
				? activity.nudging
				: workState.phase === "waiting_worker"
					? activity.awaitingSubagents
					: activity.backgroundWork;
	} else if (projection.phase === "done" || workState?.phase === "done") {
		phaseLabel = operator.done;
		phaseTone = "success";
		phaseValue = projection.current_action || operator.doneValue;
	} else if (idle) {
		phaseLabel = operator.ready;
		phaseTone = undefined;
		phaseBare = true;
		phaseValue = projection.current_action || operator.readyValue;
	} else if (workState?.phase === "system_one_evaluating") {
		phaseLabel = operator.systemOneEvaluating;
		phaseTone = "accent";
		phaseValue = projection.current_action || operator.systemOneEvaluatingValue;
	} else if (workState?.phase === "continuation_armed") {
		duringActivity = "detail";
		phaseLabel = operator.continuing;
		phaseTone = "accent";
		phaseValue = projection.current_action || operator.continuingValue;
	} else if (workState?.phase === "retrying") {
		phaseLabel = operator.retrying;
		phaseTone = "warning";
		phaseValue = projection.why || projection.current_action || operator.retryingValue;
	} else {
		if (
			projection.phase === "plan" ||
			projection.phase === "adapt" ||
			projection.phase === "verify" ||
			projection.phase === "deliver"
		) {
			duringActivity = "detail";
		}
		phaseBare = true;
		phaseValue = projection.current_action || interfaceText().frame.activity.working;
	}

	segments.push({
		id: "working",
		label: phaseLabel,
		value: phaseValue,
		dropOrder: 0,
		tone: phaseTone,
		duringActivity,
		...(phaseBare ? { bare: true } : {}),
	});

	if (projection.next_action) {
		segments.push({ id: "next", label: operator.next, value: projection.next_action, dropOrder: 40 });
	}

	// Only a turn someone other than the session's own choice is routing is worth a word; the default is silence.
	if (route.source !== "direct") {
		const routeValue = formatRouteValue(route);
		segments.push({
			id: "route",
			label: operator.route,
			value: `⇢ ${routeValue}`,
			compact: `⇢ ${routeValue.replace("via model-router", "via router")}`,
			dropOrder: 0,
			tone: "accent",
			bare: true,
		});
	}

	const badge = source.getAdvisorBadge?.();
	if (badge) segments.push({ id: "advisor", label: "", ...badge, bare: true, dropOrder: 5 });
	const findings = source.getVerificationFindings?.() ?? [];
	if (findings.length) {
		segments.push({
			id: "peer-findings",
			label: "",
			value: verificationSummary(findings),
			compact: `⚑ ${findings.length}`,
			dropOrder: 30,
			tone: "warning",
			bare: true,
		});
	}

	const workerCounts = source.getWorkerCounts?.();
	const runningWorkers = workerCounts?.running ?? 0;
	const queuedWorkers = workerCounts?.queued ?? 0;
	if (runningWorkers + queuedWorkers > 0) {
		let fullText: string;
		let compactText: string;
		if (runningWorkers > 0 && queuedWorkers > 0) {
			fullText = `⚙ ${operator.workersRunningAndQueued(runningWorkers, queuedWorkers)}`;
			compactText = `⚙ ${runningWorkers}r·${queuedWorkers}q`;
		} else if (runningWorkers > 0) {
			fullText = `⚙ ${operator.workersRunning(runningWorkers)}`;
			compactText = `⚙ ${runningWorkers}w`;
		} else {
			fullText = `⚙ ${operator.workersQueued(queuedWorkers)}`;
			compactText = `⚙ ${queuedWorkers}q`;
		}
		segments.push({
			id: "workers",
			label: operator.workers,
			value: fullText,
			compact: compactText,
			dropOrder: 55,
			tone: runningWorkers > 0 ? "accent" : "warning",
			bare: true,
		});
	}

	const runningBgTools = source.getRunningBackgroundToolCount?.() ?? 0;
	if (runningBgTools > 0) {
		segments.push({
			id: "background-tools",
			label: operator.backgroundTools,
			value: `⚙ ${operator.backgroundToolsRunning(runningBgTools)}`,
			compact: `⚙ ${runningBgTools}t`,
			dropOrder: 52,
			tone: "accent",
			bare: true,
		});
	}

	const systemOne = systemOneStyled(health);
	if (systemOne) {
		segments.push({
			id: "system-one",
			label: operator.systemOne,
			value: semanticPlaneHealthValue(health),
			dropOrder: 0,
			bare: true,
			styled: systemOne,
		});
	}

	const ci = source.getCiStatus?.();
	if (ci && (ci.state === "red" || ci.state === "running")) {
		segments.push({
			id: "ci",
			label: operator.ci,
			value: ci.state === "red" ? operator.ciFailed : operator.ciRunning,
			// A red branch is the fact to keep in view; a running one yields width early.
			dropOrder: ci.state === "red" ? 50 : 12,
			bare: true,
			styled: ciStyled(ci.state),
		});
	}

	const goal = unfinishedGoalProgress(source.getGoalState?.());
	if (goal) {
		const mark = goalProgressMark(goal);
		segments.push({
			id: "goal",
			label: operator.goal,
			value: mark,
			compact: mark,
			// Kept as long as a red CI: an unfinished goal is what the whole session is working toward.
			dropOrder: 50,
			tone: goal.executing ? "accent" : "warning",
			bare: true,
		});
	}

	const watchCount = source.getWatchCount?.() ?? 0;
	if (watchCount > 0) {
		// Passive state, drawn quiet and dropped early. A bare mark said nothing on its own: the label says what is counted.
		const count = String(watchCount);
		segments.push({
			id: "watch",
			label: operator.watching,
			value: count,
			dropOrder: 11,
			styled: theme.fg("muted", count),
		});
	}

	const tokensPerSecond = source.getTokensPerSecond?.();
	if (tokensPerSecond !== undefined) {
		const rate = `${tokensPerSecond.toFixed(tokensPerSecond < 10 ? 1 : 0)} tok/s`;
		segments.push({
			id: "tps",
			label: operator.tokensPerSecond,
			value: rate,
			dropOrder: 14,
			bare: true,
			styled: theme.fg("muted", rate),
		});
	}

	const taskMetrics = source.getTaskMetrics?.();
	if (taskMetrics && (taskMetrics.rounds > 0 || taskMetrics.activeMs > 0)) {
		const duration = `${taskMetrics.timingEstimated ? "~" : ""}${formatCompactTaskDuration(taskMetrics.activeMs)}`;
		const fullTask = `⏱ ${duration} · ${operator.rounds(taskMetrics.rounds)}`;
		const compactTask = `⏱ ${duration}·${taskMetrics.rounds}r`;
		segments.push({
			id: "task",
			label: operator.task,
			value: fullTask,
			compact: compactTask,
			dropOrder: 35,
			bare: true,
			styled: theme.fg(isTaskExecutionActive(taskMetrics.status) ? "accent" : "muted", fullTask),
		});
	}

	const sessionTokens = cost.sessionTokens;
	if (
		sessionTokens &&
		Number.isFinite(sessionTokens.input) &&
		Number.isFinite(sessionTokens.output) &&
		sessionTokens.input + sessionTokens.output > 0
	) {
		const input = Math.max(0, sessionTokens.input);
		const output = Math.max(0, sessionTokens.output);
		if (input + output > 0) {
			const tokenText = `↑${formatTokens(input)} ↓${formatTokens(output)}`;
			segments.push({
				id: "tokens",
				label: "TOKENS",
				value: tokenText,
				compact: `↑${formatTokens(input)}↓${formatTokens(output)}`,
				dropOrder: 22,
				bare: true,
				styled: theme.fg("muted", tokenText),
			});
		}
	}

	if (!options?.omitCache) {
		const cacheSegment = buildCachePovSegment({
			hitPercent: source.getCacheHitPercent?.(),
			remainingMs: source.getCacheRemainingMs?.(),
		});
		if (cacheSegment) segments.push(cacheSegment);
	}

	const { agentCost, icmCost, icmReports } = backgroundCostBreakdown(cost);
	const prefix = cost.costEstimate ? "~" : "";
	const fullBreakdown = [
		operator.costRoot(formatCost(cost.ownCost)),
		operator.costSub(formatCost(agentCost)),
		...(icmCost > 0 || icmReports > 0 ? [operator.costIcm(formatCost(icmCost))] : []),
	].join(" · ");
	const compactBreakdown = [
		`r:${formatCost(cost.ownCost)}`,
		`s:${formatCost(agentCost)}`,
		...(icmCost > 0 || icmReports > 0 ? [`i:${formatCost(icmCost)}`] : []),
	].join(" ");
	segments.push({
		id: "cost",
		label: operator.cost,
		value: `${prefix}${formatCost(cost.currentCost)} (${fullBreakdown})`,
		compact: `${prefix}${formatCost(cost.currentCost)} (${compactBreakdown})`,
		dropOrder: 0,
		bare: true,
	});

	if (control.blocker) {
		segments.push({ id: "block", label: operator.block, value: control.blocker, dropOrder: 35 });
	}

	if (projection.proof.total > 0) {
		segments.push({
			id: "proof",
			label: operator.proof,
			value: `${projection.proof.satisfied}/${projection.proof.total}`,
			dropOrder: 15,
		});
	}

	const rawAutonomy = source.getAutonomyStatus?.();
	const autonomy = rawAutonomy ? stripVTControlCharacters(sanitizeStatusText(rawAutonomy)).trim() : "";
	if (autonomy) {
		segments.push({
			id: "autonomy",
			label: "AUTONOMY",
			value: autonomy,
			dropOrder: 13,
			bare: true,
			styled: theme.fg("muted", autonomy),
		});
	}

	const extensionStatuses = source.getExtensionStatuses?.();
	const extensionChips = extensionStatuses?.size ? formatExtensionStatuses(extensionStatuses) : [];
	if (extensionChips.length) {
		segments.push({
			id: "extensions",
			label: "EXTENSIONS",
			value: stripVTControlCharacters(extensionChips.join(" · ")),
			dropOrder: 12,
			bare: true,
			styled: extensionChips
				.map((chip) => (chip === stripVTControlCharacters(chip) ? theme.fg("muted", chip) : chip))
				.join(theme.fg("dim", " · ")),
		});
	}

	if (!options?.omitContext) {
		const view = source.getSelfCompactionView?.();
		const gauge = view ? selfCompactionGauge(view) : null;
		const contextPercent = projection.context?.percent;
		if (gauge) {
			const reading = [gauge.percent, gauge.tag].filter(Boolean).join(" ");
			segments.push({
				id: "ctx",
				label: operator.context,
				value: `${gauge.bar} ${reading}`,
				compact: reading,
				styled: `${paintGauge(gauge.bar)} ${gauge.tone ? theme.fg(gauge.tone, reading) : reading}`,
				...(gauge.cycle ? { extension: gauge.cycle } : {}),
				dropOrder: gauge.tag ? 45 : 10,
				bare: true,
			});
		} else if (projection.context) {
			const reading = contextPercent === undefined ? "?%" : `${contextPercent.toFixed(1)}%`;
			segments.push({ id: "ctx", label: operator.context, value: reading, dropOrder: 10, bare: true });
		}
	}

	return segments;
}

function renderPhase(segment: OperatorPovSegment, plain: boolean): string {
	if (plain) return segment.bare ? segment.value : `${segment.label} ${segment.value}`;
	const styled = theme.fg(segment.tone ?? "text", segment.value);
	return segment.bare
		? `${theme.fg("muted", "●")} ${styled}`
		: `${theme.bold(theme.fg(segment.tone ?? "accent", segment.label))} ${styled}`;
}

function renderSegment(segment: OperatorPovSegment, withExtension: boolean, plain: boolean, compact: boolean): string {
	const base = compact && segment.compact ? segment.compact : segment.value;
	const extension = withExtension && segment.extension ? ` ${segment.extension}` : "";
	if (plain) return segment.bare ? `${base}${extension}` : `${segment.label} ${base}${extension}`;
	const styled =
		segment.styled && !(compact && segment.compact)
			? `${segment.styled}${extension ? theme.fg("muted", extension) : ""}`
			: theme.fg(segment.tone ?? "text", `${base}${extension}`);
	return segment.bare ? styled : `${theme.fg("dim", segment.label.toLowerCase())} ${styled}`;
}

const MIN_WORKING_WIDTH = 40;
const MIN_LIVE_WIDTH = 20;

/** Live activity (or the phase when idle) leads. Contextual facts share the row and yield to the live subject. */
export function layoutOperatorPovSegments(
	segments: readonly OperatorPovSegment[],
	width: number,
	options: { plain?: boolean; activity?: ActivityStatusRow } = {},
): string {
	const plain = options.plain ?? false;
	const { activity } = options;
	const phase = segments.find((segment) => segment.id === "working");
	let kept = segments.filter((segment) => segment.id !== "working");
	const alert =
		phase?.duringActivity === "alert" || (phase?.duringActivity === "input" && !activity?.awaitingInput)
			? phase
			: undefined;
	if (activity && alert) {
		// Keep the state word even when the reason cannot fit beside the live clock.
		kept.unshift({ ...alert, compact: alert.label, bare: true, value: `${alert.label}: ${alert.value}` });
	} else if (activity && phase?.duringActivity === "detail") {
		kept.unshift({ ...phase, bare: true, dropOrder: 25 });
	}
	const preferredWidth = Math.min(width, Math.max(MIN_WORKING_WIDTH, activity?.preferredWidth ?? 0));
	let extensions = true;
	let compact = false;
	const renderBlock = (block: readonly OperatorPovSegment[]): string =>
		block.map((segment) => renderSegment(segment, extensions, plain, compact)).join(OPERATOR_POV_SEPARATOR);
	const separator = visibleWidth(OPERATOR_POV_SEPARATOR);

	const leftRoom = (): number => width - (kept.length ? visibleWidth(renderBlock(kept)) + separator : 0);
	while (leftRoom() < preferredWidth) {
		const lowPriority = kept
			.filter((segment) => segment.dropOrder > 0 && segment.dropOrder < 15)
			.sort((a, b) => a.dropOrder - b.dropOrder);
		if (lowPriority.length > 0) {
			const victim = lowPriority[0];
			kept = kept.filter((segment) => segment !== victim);
			continue;
		}
		if (extensions && kept.some((segment) => segment.extension)) {
			extensions = false;
			continue;
		}
		if (!compact && kept.some((segment) => segment.compact)) {
			compact = true;
			continue;
		}
		const highPriority = kept.filter((segment) => segment.dropOrder >= 15).sort((a, b) => a.dropOrder - b.dropOrder);
		if (highPriority.length > 0) {
			const victim = highPriority[0];
			kept = kept.filter((segment) => segment !== victim);
			continue;
		}
		break;
	}

	const renderLead = (room: number, live: ActivityStatusRow | undefined): string => {
		const line = live?.render(room);
		if (line) return plain ? stripVTControlCharacters(line) : line;
		return truncateToWidth(phase ? renderPhase(phase, plain) : "", room, "…");
	};
	// A queued owner action outranks cost and route figures. A blocker still keeps its state word.
	if (activity?.minimumWidth && leftRoom() < activity.minimumWidth) {
		kept = alert ? kept.filter((segment) => segment.id === "working") : [];
	}
	const room = leftRoom();
	if (room < Math.min(MIN_LIVE_WIDTH, width)) {
		// At very narrow widths, keep the alert or live subject rather than cut its timer for telemetry.
		return renderLead(width, alert ? undefined : activity);
	}
	const rightText = renderBlock(kept);
	const leftText = renderLead(room, activity);
	const gap = Math.max(0, width - visibleWidth(leftText) - visibleWidth(rightText));
	const row = `${leftText}${" ".repeat(gap)}${rightText}`;
	return visibleWidth(row) <= width ? row : truncateToWidth(row, width, "");
}

/**
 * OperatorPovBarComponent: the one normal-mode operator status surface. A single row of label-and-value facts
 * answering who is working, on what, what comes next, which model is actually executing (and which
 * root model it will return to), who chose it, what System One is doing, and what the session has cost.
 */
export class OperatorPovBarComponent implements Component {
	private readonly readSegments: () => readonly OperatorPovSegment[] | undefined;
	private readonly invalidateSegments: () => void;
	private readonly readActivity: () => ActivityStatusRow | undefined;
	private readonly readCacheClock?: () => OperatorPovCacheClockReading;
	private readonly revisionTracker = new RenderRevision();
	private clockRevision = 0;
	private renderCache?: {
		width: number;
		segments: readonly OperatorPovSegment[] | undefined;
		cacheClockKey: string;
		activityKey: string;
		rows: string[];
	};

	constructor(
		readSegments: () => readonly OperatorPovSegment[] | undefined,
		invalidateSegments: () => void,
		readActivity: () => ActivityStatusRow | undefined,
		readCacheClock?: () => OperatorPovCacheClockReading,
	) {
		this.readSegments = readSegments;
		this.invalidateSegments = invalidateSegments;
		this.readActivity = readActivity;
		this.readCacheClock = readCacheClock;
	}

	/** Advance the clock revision when only the formatted cache countdown changed. */
	bumpClock(): void {
		this.clockRevision++;
		this.renderCache = undefined;
	}

	private resolveCacheSegment(): { segment?: OperatorPovSegment; key: string } {
		if (!this.readCacheClock) return { key: "" };
		const segment = buildCachePovSegment(this.readCacheClock());
		if (!segment) return { key: "" };
		return { segment, key: `${segment.styled ?? segment.value}\0${segment.tone ?? ""}` };
	}

	private mergeCacheSegment(
		base: readonly OperatorPovSegment[],
		cacheSegment: OperatorPovSegment | undefined,
	): readonly OperatorPovSegment[] {
		if (!this.readCacheClock) return base;
		const filtered = base.filter((segment) => segment.id !== "cache");
		if (!cacheSegment) return filtered;
		const costIndex = filtered.findIndex((segment) => segment.id === "cost");
		if (costIndex < 0) return [...filtered, cacheSegment];
		return [...filtered.slice(0, costIndex), cacheSegment, ...filtered.slice(costIndex)];
	}

	get renderRevision(): number | undefined {
		const activity = this.readActivity();
		if (activity !== undefined) return undefined;
		const segments = this.readSegments();
		const { key } = this.resolveCacheSegment();
		return this.revisionTracker.read([segments, this.clockRevision, key]);
	}

	render(width: number): string[] {
		const safeWidth = Math.max(0, width);
		const segments = this.readSegments();
		const activity = this.readActivity();
		const { segment: cacheSegment, key: cacheClockKey } = this.resolveCacheSegment();
		const activityKey = activity
			? `${activity.preferredWidth}\0${activity.minimumWidth ?? ""}\0${activity.awaitingInput ? 1 : 0}\0${activity.render(safeWidth)}`
			: "";
		const cached = this.renderCache;
		if (
			cached &&
			cached.width === safeWidth &&
			cached.segments === segments &&
			cached.cacheClockKey === cacheClockKey &&
			cached.activityKey === activityKey
		) {
			return cached.rows;
		}
		const row = layoutOperatorPovSegments(this.mergeCacheSegment(segments ?? [], cacheSegment), safeWidth, {
			activity,
		});
		const rows = [row];
		this.renderCache = { width: safeWidth, segments, cacheClockKey, activityKey, rows };
		return rows;
	}

	invalidate(): void {
		this.renderCache = undefined;
		this.clockRevision++;
		this.invalidateSegments();
	}
}
