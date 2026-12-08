import { randomUUID } from "node:crypto";
import type { AssistantMessage } from "@caupulican/pi-ai";
import { Type } from "typebox";
import { AgentBusyError } from "../../kernel/agent.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import type { BeforeToolCallResult } from "../../kernel/index.ts";
import { messageRevision } from "../../kernel/message-revision.ts";
import { SessionAppendCommittedError } from "../../kernel/session/session-append-receipt.ts";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import { isPlainRecord } from "../../kernel/utils/value-guards.ts";
import { isInterruptedAssistantStopReason } from "../agent-session-contracts.ts";
import { CODEMODE_EXECUTE_TOOL_NAME } from "../codemode/receipt.ts";
import type { ContextUsage, ToolDefinition } from "../extensions/types.ts";
import { IndependentObserverSet } from "../observer-dispatch.ts";
import { resolveSessionEntryIndex } from "../session-entry-index.ts";
import { awaitSessionMutation } from "../session-mutation-queue.ts";
import {
	batchSelfCompactionNote,
	captureReleaseEvidence,
	deriveSelfCompactionState,
	isActiveSelfCompactionStatus,
	isCodeModeSelfCompactionCall,
	isCodeModeSelfCompactionHandoffCall,
	isSelfCompactionLevelAtLeast,
	renderSelfCompactionTemplate,
	resolveSelfCompactionThresholds,
	SELF_COMPACT_TOOL_NAME,
	SELF_COMPACTION_ABANDONED_CUSTOM_TYPE,
	SELF_COMPACTION_GUIDANCE_CLEARED_TEXTS,
	SELF_COMPACTION_HANDOFF_CUSTOM_TYPE,
	SELF_COMPACTION_MAX_ATTEMPTS,
	SELF_COMPACTION_NOTE_MAX_CHARS,
	SELF_COMPACTION_OWNER_REQUEST_CUSTOM_TYPE,
	SELF_COMPACTION_OWNER_REQUEST_TEXT,
	SELF_COMPACTION_PROMPT_KINDS,
	SELF_COMPACTION_RELEASED_CUSTOM_TYPE,
	SELF_COMPACTION_REQUEST_CUSTOM_TYPE,
	SELF_COMPACTION_SUMMARY_INSTRUCTIONS,
	type SelfCompactionClearedCause,
	type SelfCompactionLevel,
	type SelfCompactionPromptKind,
	type SelfCompactionReleaseOutcome,
	type SelfCompactionRequestRecord,
	type SelfCompactionSettings,
	type SelfCompactionState,
	SelfCompactionStateScan,
	type SelfCompactionThresholds,
	selfCompactionGuidance,
	selfCompactionLevel,
	selfCompactionPromptSource,
	selfCompactionTemplateValues,
	validateSelfCompactionNote,
	validReleaseTokenCount,
} from "./self-compaction.ts";

export interface SelfCompactionControllerDeps {
	getSessionManager(): SessionManager;
	getSettings(): SelfCompactionSettings;
	/**
	 * Whether a tool is among the session's active tools. Self-compaction runs only while self_compact is: without it the
	 * session cannot write a note, so no line asks for one or refuses a tool, and the hard auto-compaction trigger
	 * compacts the session like any other.
	 */
	isToolActive(name: string): boolean;
	getContextUsage(): ContextUsage | undefined;
	getCacheLaneKey?(): string | undefined;
	getCachedTokens(): number | null;
	getHardTriggerTokens(): number | undefined;
	getEarlyTriggerTokens(): number | undefined;
	hasCompactableHistory(): boolean;
	/**
	 * True when the end of the running turn releases its context by itself (ICM: the next turn is rebuilt from the chat
	 * view). A saved note is then delivered after the turn ends, with no compaction.
	 */
	releasesAtTurnEnd(): boolean;
	/**
	 * When the turn's end releases its context: the tokens the running turn's requests carry whatever happens to its own
	 * messages (system, tools, chat view, turn state), which a release cannot free. Undefined between turns and before
	 * the running turn's first request.
	 */
	turnReleaseContext?(): { readonly floorTokens: number; readonly laneKey?: string } | undefined;
	turnReleaseFloorTokens?(): number | undefined;
	compact(customInstructions: string): Promise<unknown>;
	deliverNote(message: { customType: string; content: string; display: boolean; details: unknown }): Promise<void>;
	askForHandoff(message: { customType: string; content: string; display: boolean; details?: unknown }): Promise<void>;
	continueFromHandoff(): Promise<void>;
	isForegroundBusy(): boolean;
	waitForForegroundIdle(): Promise<void>;
	isDisposed(): boolean;
	isAwaitingOwner(): boolean;
	onTurnContextReleased?(outcome?: SelfCompactionReleaseOutcome): void;
	onHandoffSettled(): void;
	warn(message: string): void;
}

export type SelfCompactionPhase =
	| "off"
	| "clear"
	| "notice"
	| "warning"
	| "forced"
	| "compacting"
	| "compacted"
	| "resuming";

export interface SelfCompactionView {
	readonly enabled: boolean;
	/** Whether self_compact is among the session's active tools; without it self-compaction has no lines. */
	readonly toolActive: boolean;
	readonly settingsError: string | null;
	readonly level: SelfCompactionLevel;
	readonly phase: SelfCompactionPhase;
	readonly cycles: number;
	readonly usedTokens: number | null;
	readonly cachedTokens: number | null;
	readonly usedPercent: number | null;
	readonly contextWindow: number | null;
	readonly thresholds: SelfCompactionThresholds | null;
	/** Where automatic compaction triggers, set whether or not self-compaction is on; null while auto-compaction is off. */
	readonly hardTriggerTokens: number | null;
	readonly tokensUntilWarning: number | null;
	readonly tokensUntilForced: number | null;
	readonly toolsLocked: boolean;
	readonly handoff: {
		readonly status: SelfCompactionState["status"];
		readonly attempts: number;
		readonly noteChars: number | null;
		readonly lastError: string | null;
		readonly ownerRequested: boolean;
		/**
		 * Whether an idle checkpoint runs the saved note's handoff: the note is active and the session neither awaits the
		 * owner nor is disposed. A run that ends this way is the first part of a turn the handoff continues.
		 */
		readonly continues: boolean;
		/** Whether the run starting or running now is the handoff's own (the note delivered, or the turn continued after it). */
		readonly hosting: boolean;
	};
}

/**
 * The saved note's handoff as a headless session's turn boundary and bounds read it (`observeSessionTurns`), without
 * the full view.
 */
export interface SelfCompactionHandoff {
	/** What `SelfCompactionView.handoff` reports as `continues` and `hosting`, and whether an idle checkpoint is scheduled now. */
	state(): { readonly continues: boolean; readonly hosting: boolean; readonly scheduled: boolean };
	/**
	 * Suppress the active handoff immediately. Settle once its abandonment is recorded or the write failure is reported.
	 */
	stop(reason: string, onFailed?: (error: unknown) => void): Promise<void>;
}

export interface SelfCompactionInfo {
	readonly view: SelfCompactionView;
	readonly settings: SelfCompactionSettings;
	readonly promptSources: Readonly<Record<SelfCompactionPromptKind, string>>;
	readonly note: string | null;
	readonly running: boolean;
}

export type SelfCompactionNowOutcome =
	| { readonly kind: "resumed"; readonly noteChars: number }
	| { readonly kind: "asked" }
	| { readonly kind: "refused"; readonly reason: string };

export type SelfCompactionRequestOutcome =
	| { readonly accepted: true; readonly record: SelfCompactionRequestRecord; readonly replaced: boolean }
	| { readonly accepted: false; readonly reason: string };

let latestCachedReadTokensMemo: { ref: readonly AgentMessage[]; revision: number; result: number | null } | undefined;

/** Latest successful assistant cache usage; arbitrary caller arrays are never memoized. */
export function latestCachedReadTokens(messages: readonly AgentMessage[]): number | null {
	const revision = messageRevision(messages);
	const cached = latestCachedReadTokensMemo;
	if (revision !== undefined && cached?.ref === messages && cached.revision === revision) return cached.result;

	let result: number | null = null;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (
			message.role === "assistant" &&
			message.usage &&
			message.stopReason !== "error" &&
			message.stopReason !== "aborted"
		) {
			result = message.usage.cacheRead;
			break;
		}
	}
	latestCachedReadTokensMemo = revision === undefined ? undefined : { ref: messages, revision, result };
	return result;
}

interface SuppressedHandoff {
	readonly requestId: string;
	readonly noteChars: number;
	readonly sharedForkId?: string;
	readonly manager: SessionManager;
	readonly reason: string;
	canReturn: () => boolean;
	assertBranch: () => void;
	pending?: Promise<boolean>;
}

function branchIsCurrent(assertBranch: () => void): boolean {
	try {
		assertBranch();
		return true;
	} catch {
		return false;
	}
}

export class SelfCompactionController {
	private readonly deps: SelfCompactionControllerDeps;
	private readonly scan = new SelfCompactionStateScan();
	private readonly stoppedScan = new SelfCompactionStateScan();
	private running: Promise<void> | undefined;
	private readonly suppressedHandoffs = new Map<string, Set<SuppressedHandoff>>();
	private stopGeneration = 0;
	private branchGeneration = 0;
	/** The handoff's own run is being started or run (`hostTurn`). */
	private hosting = false;
	private announcedLevel: SelfCompactionLevel = "idle";
	private renderedGuidance: { key: string; text: string | undefined } | undefined;
	private readonly activityListeners = new IndependentObserverSet<() => void>();
	readonly handoff: SelfCompactionHandoff = {
		state: () => ({
			continues: this.continues(this.state()),
			hosting: this.hosting,
			scheduled: this.running !== undefined,
		}),
		stop: async (reason, onFailed) => {
			this.stopGeneration += 1;
			try {
				const { request, status } = this.readState();
				if (!request || !isActiveSelfCompactionStatus(status)) return;
				await this.suppressAndRelease(request, `its turn was stopped: ${reason}`);
			} catch (error) {
				await this.reportStopFailure(error, onFailed);
			}
		},
	};

	constructor(deps: SelfCompactionControllerDeps) {
		this.deps = deps;
	}

	thresholds(usage = this.deps.getContextUsage()): SelfCompactionThresholds | undefined {
		if (!this.offersTool()) return undefined;
		const settings = this.deps.getSettings();
		return resolveSelfCompactionThresholds(
			usage?.contextWindow ?? 0,
			this.deps.getHardTriggerTokens(),
			this.deps.getEarlyTriggerTokens(),
			settings,
		);
	}

	private offersTool(): boolean {
		return this.deps.isToolActive(SELF_COMPACT_TOOL_NAME);
	}

	level(): SelfCompactionLevel {
		const usage = this.deps.getContextUsage();
		return selfCompactionLevel(usage?.tokens, this.thresholds(usage));
	}

	private readState(suppressedId?: string): SelfCompactionState {
		const manager = this.deps.getSessionManager();
		const index = resolveSessionEntryIndex(manager);
		const scan = suppressedId ? this.stoppedScan : this.scan;
		return index ? scan.find(index, suppressedId) : deriveSelfCompactionState(manager.getBranch(), suppressedId);
	}

	/** All behavioral callers, including the session coordinator, see a stop immediately. */
	state(): SelfCompactionState {
		const raw = this.readState();
		const targets = raw.request && this.suppressedHandoffs.get(raw.request.id);
		if (!targets || !raw.request) return raw;
		const replayed = this.readState(raw.request.id);
		if (raw.status === "abandoned" && raw.abandonmentRecorded) {
			for (const stopped of targets) {
				if (this.onStoppedBranch(stopped)) this.retireStop(stopped);
			}
		}
		return {
			...raw,
			status: isActiveSelfCompactionStatus(raw.status) ? "abandoned" : raw.status,
			ownerRequested: raw.ownerRequested || replayed.ownerRequested,
		};
	}

	private captureCurrentBranch(manager: SessionManager): () => boolean {
		const assertBranch = manager.captureBranchContext();
		return () => manager === this.deps.getSessionManager() && branchIsCurrent(assertBranch);
	}

	private onStoppedBranch(stopped: SuppressedHandoff): boolean {
		const { manager } = stopped;
		if (manager !== this.deps.getSessionManager()) return false;
		if (!branchIsCurrent(stopped.assertBranch)) {
			// Renew the write fence only on the branch containing the tip at departure.
			if (!stopped.canReturn()) return false;
			stopped.canReturn = manager.captureBranchReturn(stopped.sharedForkId);
			stopped.assertBranch = manager.captureBranchContext();
			stopped.pending = undefined;
		}
		return true;
	}

	private async reportStopFailure(error: unknown, onFailed?: (error: unknown) => void): Promise<void> {
		try {
			if (onFailed) await onFailed(error);
			else this.deps.warn(`self-compaction: could not persist handoff stop: ${String(error)}`);
		} catch (reportError) {
			harnessLog.warn("compaction", "handoff stop failure reporter threw", () => ({ reason: String(reportError) }));
		}
	}

	private retireStop(stopped: SuppressedHandoff): void {
		const targets = this.suppressedHandoffs.get(stopped.requestId);
		if (targets?.delete(stopped) && targets.size === 0) this.suppressedHandoffs.delete(stopped.requestId);
	}

	private suppressAndRelease(request: SelfCompactionRequestRecord, reason: string): Promise<boolean> {
		const targets = this.suppressedHandoffs.get(request.id) ?? new Set<SuppressedHandoff>();
		for (const stopped of targets) {
			if (this.onStoppedBranch(stopped)) return this.retryStop(stopped);
		}
		const manager = this.deps.getSessionManager();
		const sharedForkId = manager.getLeafId() ?? undefined;
		const stopped = {
			requestId: request.id,
			noteChars: request.note.length,
			sharedForkId,
			manager,
			reason,
			canReturn: manager.captureBranchReturn(sharedForkId),
			assertBranch: manager.captureBranchContext(),
		};
		targets.add(stopped);
		this.suppressedHandoffs.set(request.id, targets);
		return this.retryStop(stopped);
	}

	private retryStop(stopped: SuppressedHandoff): Promise<boolean> {
		if (stopped.pending) return stopped.pending;
		const pending = this.release(stopped).finally(() => {
			if (stopped.pending === pending) stopped.pending = undefined;
		});
		stopped.pending = pending;
		return pending;
	}

	private retryStoppedHandoff(joinPending = false): Promise<unknown> | undefined {
		if (!this.suppressedHandoffs.size) return;
		const { request, status } = this.readState();
		const targets = request && this.suppressedHandoffs.get(request.id);
		if (!targets || !isActiveSelfCompactionStatus(status)) return;
		const writes: Promise<unknown>[] | undefined = joinPending ? [] : undefined;
		for (const stopped of targets) {
			if (!this.onStoppedBranch(stopped)) continue;
			if (stopped.pending) {
				// The caller that started this write already reports its failure.
				writes?.push(stopped.pending.catch(() => false));
			} else {
				const retry = this.retryStop(stopped).catch((error) => this.reportStopFailure(error));
				writes?.push(retry);
			}
		}
		return writes?.length ? Promise.all(writes) : undefined;
	}

	resetBranchState(): void {
		this.scan.reset();
		this.stoppedScan.reset();
		this.branchGeneration += 1;
		this.announcedLevel = "idle";
		this.renderedGuidance = undefined;
	}

	guidance(): string | undefined {
		const usage = this.deps.getContextUsage();
		const thresholds = this.thresholds(usage);
		if (!thresholds) return undefined;
		const state = this.state();
		if (isActiveSelfCompactionStatus(state.status)) return undefined;
		const level = selfCompactionLevel(usage?.tokens, thresholds);
		// From the warning line the agent is asked for a note. When a note cannot free context it is told why instead and
		// the forced line refuses no tool (see `toolsLocked`), so no text asks for a call that would be refused.
		const blocked = isSelfCompactionLevelAtLeast(level, "warning") ? this.releaseRefusal(thresholds) : undefined;
		this.announce(level, blocked);
		const prompts = this.deps.getSettings().prompts;
		const releasesAtTurnEnd = this.deps.releasesAtTurnEnd();
		const key = JSON.stringify([
			level,
			releasesAtTurnEnd,
			blocked ?? null,
			thresholds,
			state.cycles,
			level === "notice" || level === "warning" ? prompts[level] : null,
		]);
		if (this.renderedGuidance?.key !== key) {
			this.renderedGuidance = {
				key,
				text: selfCompactionGuidance(
					level,
					thresholds,
					prompts,
					selfCompactionTemplateValues(thresholds, usage?.tokens ?? null, state.cycles),
					releasesAtTurnEnd,
					blocked,
				),
			};
		}
		return this.renderedGuidance.text;
	}

	/**
	 * The record that replaces earlier guidance when this request carries none, worded by why: a routed turn or a run with
	 * no tool route withholds the tool, a saved note's handoff is under way, or the context is below the notice line.
	 */
	guidanceClearedText(): string {
		return SELF_COMPACTION_GUIDANCE_CLEARED_TEXTS[this.clearedCause()];
	}

	private clearedCause(): SelfCompactionClearedCause {
		if (!this.offersTool()) return "tool-not-offered";
		const usage = this.deps.getContextUsage();
		const thresholds = this.thresholds(usage);
		if (!thresholds) return "off";
		if (isActiveSelfCompactionStatus(this.state().status)) return "handoff";
		return selfCompactionLevel(usage?.tokens, thresholds) === "unknown" ? "usage-unknown" : "below-notice";
	}

	private announce(level: SelfCompactionLevel, blocked: string | undefined): void {
		if (level === "unknown") return;
		if (!isSelfCompactionLevelAtLeast(level, "warning")) {
			if (level === "idle") this.announcedLevel = "idle";
			return;
		}
		if (isSelfCompactionLevelAtLeast(this.announcedLevel, level)) return;
		this.announcedLevel = level;
		const usage = this.deps.getContextUsage();
		const at =
			usage?.tokens === null || usage?.tokens === undefined ? "unknown" : usage.tokens.toLocaleString("en-US");
		harnessLog.log(
			level === "forced" ? "warn" : "info",
			"compaction",
			"context passed a self-compaction line",
			() => ({
				level,
				tokens: usage?.tokens ?? null,
				releaseBlocked: blocked !== undefined,
			}),
		);
		this.deps.warn(
			blocked !== undefined
				? `self-compaction: context ${level === "forced" ? "reached the forced line" : "passed the warning line"} at ${at} tokens; no note is asked for and no tool is refused because ${blocked}.`
				: level === "forced"
					? `self-compaction: context reached the forced line at ${at} tokens; every tool except ${SELF_COMPACT_TOOL_NAME} is refused until ${this.deps.releasesAtTurnEnd() ? "the agent's note releases this turn's context" : "the agent compacts"}.`
					: `self-compaction: context passed the warning line at ${at} tokens; the agent was asked to write its note and compact.`,
		);
	}

	private toolsLocked(
		state: SelfCompactionState,
		level: SelfCompactionLevel,
		thresholds: SelfCompactionThresholds,
	): boolean {
		if (state.status === "pending") return true;
		return (
			level === "forced" &&
			!isActiveSelfCompactionStatus(state.status) &&
			this.releaseRefusal(thresholds) === undefined
		);
	}

	private turnReleaseContext() {
		if (this.deps.turnReleaseContext) return this.deps.turnReleaseContext();
		const floorTokens = this.deps.turnReleaseFloorTokens?.();
		return floorTokens === undefined ? undefined : { floorTokens, laneKey: this.deps.getCacheLaneKey?.() };
	}

	/**
	 * Why a saved note could not free context now, or undefined when it can. Outside ICM a note frees context when there
	 * is history to compact. When the turn's end releases its context, a note frees it only while a turn is running and
	 * what that turn carries without its own messages is below the warning line: otherwise the release starts the next
	 * turn at the warning line again (a note every turn) or at the forced line (a lock that refuses every tool turn
	 * after turn).
	 */
	private releaseRefusal(thresholds: SelfCompactionThresholds): string | undefined {
		if (!this.deps.releasesAtTurnEnd()) {
			return this.deps.hasCompactableHistory()
				? undefined
				: "nothing to compact yet: the recent history the host always keeps covers the whole context";
		}
		const floor = this.turnReleaseContext()?.floorTokens;
		if (floor === undefined) {
			return "no ICM chat turn is running with a sent request; the next turn starts from the chat view, so there is no turn context to release";
		}
		if (floor >= thresholds.warningTokens) {
			return `releasing this turn would start the next turn at or above the warning line: the system prompt, tools, chat view and turn state alone carry about ${floor.toLocaleString("en-US")} tokens, and the warning line is ${thresholds.warningTokens.toLocaleString("en-US")} tokens`;
		}
		return undefined;
	}

	/** What happens to the context when the turn holding a saved note ends, for the texts the agent reads. */
	private releaseText(): string {
		return this.deps.releasesAtTurnEnd()
			? "this turn's context is released when the turn ends (the next turn starts from the chat view)"
			: "the context is compacted when this turn ends";
	}

	private phase(
		thresholds: SelfCompactionThresholds | undefined,
		state: SelfCompactionState,
		level: SelfCompactionLevel,
		toolsLocked: boolean,
	): SelfCompactionPhase {
		if (!thresholds) return "off";
		if (state.status === "pending") return "compacting";
		if (state.status === "compacted") return "compacted";
		if (state.status === "delivered") return "resuming";
		if (level === "forced") return toolsLocked ? "forced" : "warning";
		if (level === "warning" || level === "notice") return level;
		return "clear";
	}

	view(): SelfCompactionView {
		const settings = this.deps.getSettings();
		const usage = this.deps.getContextUsage();
		const thresholds = this.thresholds(usage);
		const level = selfCompactionLevel(usage?.tokens, thresholds);
		const state = this.state();
		const tokens = usage?.tokens ?? null;
		const toolsLocked = thresholds ? this.toolsLocked(state, level, thresholds) : false;
		return {
			enabled: settings.enabled,
			toolActive: this.offersTool(),
			settingsError: settings.error ?? null,
			level,
			phase: this.phase(thresholds, state, level, toolsLocked),
			cycles: state.cycles,
			usedTokens: tokens,
			cachedTokens: tokens === null ? null : this.deps.getCachedTokens(),
			usedPercent: usage?.percent === null || usage?.percent === undefined ? null : Number(usage.percent.toFixed(1)),
			contextWindow: usage?.contextWindow ?? null,
			thresholds: thresholds ?? null,
			hardTriggerTokens: this.deps.getHardTriggerTokens() ?? null,
			tokensUntilWarning: thresholds && tokens !== null ? Math.max(0, thresholds.warningTokens - tokens) : null,
			tokensUntilForced: thresholds && tokens !== null ? Math.max(0, thresholds.forcedTokens - tokens) : null,
			toolsLocked,
			handoff: {
				status: state.status,
				attempts: state.attempts,
				noteChars: state.request && isActiveSelfCompactionStatus(state.status) ? state.request.note.length : null,
				lastError: state.lastError ?? null,
				ownerRequested: state.ownerRequested,
				continues: this.continues(state),
				hosting: this.hosting,
			},
		};
	}

	info(): SelfCompactionInfo {
		const settings = this.deps.getSettings();
		const state = this.state();
		const promptSources = Object.fromEntries(
			SELF_COMPACTION_PROMPT_KINDS.map((kind) => [kind, selfCompactionPromptSource(settings, kind)]),
		) as Record<SelfCompactionPromptKind, string>;
		return {
			view: this.view(),
			settings,
			promptSources,
			note: state.request && isActiveSelfCompactionStatus(state.status) ? state.request.note : null,
			running: this.running !== undefined,
		};
	}

	private summaryInstructions(): string {
		const summary = this.deps.getSettings().prompts.summary;
		if (summary === undefined) return SELF_COMPACTION_SUMMARY_INSTRUCTIONS;
		const usage = this.deps.getContextUsage();
		const thresholds = this.thresholds(usage);
		return thresholds
			? renderSelfCompactionTemplate(
					summary,
					selfCompactionTemplateValues(thresholds, usage?.tokens ?? null, this.state().cycles),
				)
			: summary;
	}

	/** Why self-compaction has no lines in this session, when {@link thresholds} is undefined. */
	private unavailableReason(): string {
		if (!this.offersTool()) {
			return `self-compaction is not available: this session does not hold the ${SELF_COMPACT_TOOL_NAME} tool`;
		}
		const error = this.deps.getSettings().error;
		return error
			? `self-compaction is disabled because its settings were rejected: ${error}`
			: "self-compaction is not available: compaction is disabled or the model has no known context window";
	}

	async compactNow(): Promise<SelfCompactionNowOutcome> {
		if (this.suppressedHandoffs.size) {
			const current = this.captureCurrentBranch(this.deps.getSessionManager());
			const requestId = this.readState().request?.id;
			const writes = this.retryStoppedHandoff(true);
			if (writes) {
				await writes;
				if (!current() || this.deps.isDisposed() || this.readState().request?.id !== requestId)
					return { kind: "refused", reason: "The session or handoff changed while its stop was being saved." };
			}
		}
		const thresholds = this.thresholds();
		if (!thresholds) return { kind: "refused", reason: this.unavailableReason() };
		const state = this.state();
		if (isActiveSelfCompactionStatus(state.status) && state.request) {
			if (!this.schedule()) {
				return {
					kind: "refused",
					reason: "the saved note waits for the pending owner question; it resumes once that question is answered",
				};
			}
			return { kind: "resumed", noteChars: state.request.note.length };
		}
		const releaseRefusal = this.releaseRefusal(thresholds);
		if (releaseRefusal !== undefined) return { kind: "refused", reason: releaseRefusal };
		const raw = this.readState();
		const targets = raw.request && this.suppressedHandoffs.get(raw.request.id);
		const stopped =
			targets && isActiveSelfCompactionStatus(raw.status)
				? [...targets].find((target) => this.onStoppedBranch(target))
				: undefined;
		await this.deps.askForHandoff({
			customType: SELF_COMPACTION_OWNER_REQUEST_CUSTOM_TYPE,
			content: SELF_COMPACTION_OWNER_REQUEST_TEXT,
			display: true,
			...(stopped ? { details: { supersedesHandoffId: stopped.requestId } } : {}),
		});
		harnessLog.info("compaction", "the owner asked for a self-compaction", () => ({
			tokens: this.deps.getContextUsage()?.tokens ?? null,
		}));
		return { kind: "asked" };
	}

	private refusal(
		note: unknown,
	): { reason: string } | { note: string; level: SelfCompactionLevel; state: SelfCompactionState } {
		const thresholds = this.thresholds();
		if (!thresholds) {
			const reason = this.unavailableReason();
			return { reason: `${reason.charAt(0).toUpperCase()}${reason.slice(1)}.` };
		}
		const validation = validateSelfCompactionNote(note);
		if (!validation.ok) return { reason: validation.reason };
		const state = this.state();
		if (state.status === "compacted" || state.status === "delivered") {
			return {
				reason: "The context was already compacted and your saved note is being returned; continue from it.",
			};
		}
		const usage = this.deps.getContextUsage();
		const level = selfCompactionLevel(usage?.tokens, thresholds);
		if (state.status !== "pending" && !state.ownerRequested && !isSelfCompactionLevelAtLeast(level, "notice")) {
			const left =
				usage?.tokens === null || usage?.tokens === undefined ? undefined : thresholds.noticeTokens - usage.tokens;
			return {
				reason: `Context is below the notice line${left === undefined ? "" : ` (${left.toLocaleString("en-US")} tokens left before it)`}; compacting now would pay for a summary the context does not need yet. Keep working. No note was saved and no tool is refused.`,
			};
		}
		const releaseRefusal = this.releaseRefusal(thresholds);
		if (releaseRefusal !== undefined) {
			return {
				reason: `${releaseRefusal.charAt(0).toUpperCase()}${releaseRefusal.slice(1)}. No note was saved and no tool is refused. Keep working and call ${SELF_COMPACT_TOOL_NAME} later.`,
			};
		}
		return { note: validation.note, level, state };
	}

	async request(note: unknown, signal?: AbortSignal): Promise<SelfCompactionRequestOutcome> {
		const stopGeneration = this.stopGeneration;
		const preflight = this.refusal(note);
		if ("reason" in preflight) {
			harnessLog.warn("compaction", "a self-compaction note was refused", { reason: preflight.reason });
			return { accepted: false, reason: preflight.reason };
		}
		const manager = this.deps.getSessionManager();
		const usageTokens = this.deps.getContextUsage()?.tokens;
		const tokens = validReleaseTokenCount(usageTokens) ? usageTokens : null;
		const origin = this.deps.releasesAtTurnEnd() ? this.turnReleaseContext() : undefined;
		const evidence = captureReleaseEvidence(origin?.floorTokens, tokens ?? undefined, origin?.laneKey);
		try {
			return await awaitSessionMutation<SelfCompactionRequestOutcome>(manager, () => {
				if (
					this.stopGeneration !== stopGeneration ||
					signal?.aborted ||
					this.deps.isDisposed() ||
					manager !== this.deps.getSessionManager()
				) {
					return { accepted: false, reason: "The originating session or tool call is no longer active." };
				}
				const admission = this.refusal(note);
				if ("reason" in admission) return { accepted: false, reason: admission.reason };
				const record: SelfCompactionRequestRecord = {
					id: randomUUID(),
					note: admission.note,
					requestedAt: new Date().toISOString(),
					level: admission.level,
					tokens,
					...(evidence && this.deps.releasesAtTurnEnd() ? { releaseEvidence: evidence } : {}),
				};
				const superseded: SuppressedHandoff[] = [];
				for (const targets of this.suppressedHandoffs.values()) {
					for (const target of targets) {
						if (this.onStoppedBranch(target)) superseded.push(target);
					}
				}
				this.appendTransition(manager, record.id, "pending", () =>
					manager.appendCustomEntry(SELF_COMPACTION_REQUEST_CUSTOM_TYPE, record),
				);
				for (const target of superseded) this.retireStop(target);
				const replaced = admission.state.status === "pending";
				harnessLog.info("compaction", "a self-compaction note was saved", () => ({
					level: record.level,
					tokens,
					noteChars: record.note.length,
					replaced,
				}));
				return { accepted: true, record, replaced };
			});
		} catch (error) {
			return { accepted: false, reason: `Could not save the self-compaction note: ${String(error)}` };
		}
	}

	gateToolCall(
		toolName: string,
		assistantMessage: AssistantMessage,
		args?: unknown,
	): BeforeToolCallResult | undefined {
		if (toolName === SELF_COMPACT_TOOL_NAME) return undefined;
		const thresholds = this.thresholds();
		if (!thresholds) return undefined;
		const state = this.state();
		const level = this.level();
		const note = batchSelfCompactionNote(assistantMessage);
		const handsOff = note !== undefined;
		const terminate = handsOff ? { terminate: true } : {};
		if (state.status === "pending") {
			return {
				block: true,
				failureCode: "self_compaction_pending",
				reason: `Tool "${toolName}" is refused: a ${SELF_COMPACT_TOOL_NAME} note is saved and ${this.releaseText()}. Stop here; the note comes back verbatim as the next message.`,
				terminate: true,
			};
		}
		const isCodeModeHandoff = isCodeModeSelfCompactionHandoffCall(toolName, args);
		if (!isCodeModeHandoff && handsOff && !("reason" in this.refusal(note))) {
			return {
				block: true,
				failureCode: "self_compaction_pending",
				reason: `Tool "${toolName}" was not run: ${SELF_COMPACT_TOOL_NAME} is in the same batch, so this turn ends at the handoff and your note must describe the state before this call. Call ${SELF_COMPACT_TOOL_NAME} alone; after compaction, run this call again if your note still needs it.`,
				terminate: true,
			};
		}
		if (this.toolsLocked(state, level, thresholds)) {
			if (isCodeModeSelfCompactionCall(toolName, args)) {
				return undefined;
			}
			const invokeHint =
				toolName === CODEMODE_EXECUTE_TOOL_NAME
					? `Invoke ${SELF_COMPACT_TOOL_NAME} directly as a top-level tool (or as a single literal statement inside ${CODEMODE_EXECUTE_TOOL_NAME}) with note_to_self now`
					: `Write note_to_self and call ${SELF_COMPACT_TOOL_NAME} now`;
			return {
				block: true,
				failureCode: "self_compaction_pending",
				reason: `Tool "${toolName}" is refused: context is at the forced self-compaction line (${thresholds.forcedTokens.toLocaleString("en-US")} tokens). ${invokeHint}; every other tool is refused until ${this.deps.releasesAtTurnEnd() ? "this turn's context is released" : "the context is compacted"}.`,
				...terminate,
			};
		}
		return undefined;
	}

	/** The details a compaction run for the pending note carries, by which the state machine finds its handoff. */
	compactionDetails(): { readonly selfCompaction: { readonly handoffId: string } } | undefined {
		const state = this.state();
		return state.status === "pending" && state.request
			? { selfCompaction: { handoffId: state.request.id } }
			: undefined;
	}

	/** The tool's confirmation text for a saved note. */
	savedNoteText(noteChars: number, at: string, replaced: boolean): string {
		return `Note saved (${noteChars.toLocaleString("en-US")} chars) at ${at}${replaced ? ", replacing the earlier saved note" : ""}. Stop now: ${this.releaseText()} and your note comes back verbatim.`;
	}

	hasPendingContinuation(): boolean {
		return this.running !== undefined;
	}

	isStatusActive(): boolean {
		return isActiveSelfCompactionStatus(this.state().status);
	}

	hasActiveSelfCompaction(): boolean {
		return this.isStatusActive() || this.hasPendingContinuation();
	}

	async whenSettled(): Promise<void> {
		while (this.running) await this.running;
	}

	subscribeActivity(listener: () => void): () => void {
		return this.activityListeners.subscribe(listener);
	}

	private notifyActivity(): void {
		this.activityListeners.notify(
			(listener) => listener(),
			(error) => {
				this.deps.warn(
					`self-compaction: activity observer failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			},
		);
	}

	private continues(state: SelfCompactionState): boolean {
		return isActiveSelfCompactionStatus(state.status) && !this.deps.isDisposed() && !this.deps.isAwaitingOwner();
	}

	schedule(): boolean {
		this.retryStoppedHandoff();
		const state = this.state();
		if (this.running) return state.status !== "abandoned";
		if (!this.continues(state)) return false;
		const generation = this.branchGeneration;
		const run: Promise<void> = this.run().then((settled) => {
			if (this.running === run) this.running = undefined;
			if ((settled === "branch-changed" || generation !== this.branchGeneration) && this.continues(this.state())) {
				this.schedule();
			}
			this.notifyActivity();
			if (settled === true && !this.deps.isDisposed()) this.deps.onHandoffSettled();
		});
		this.running = run;
		this.notifyActivity();
		return true;
	}

	private wasHostedTurnInterrupted(leafBeforeTurn: string | null): boolean {
		const branch = this.deps.getSessionManager().getBranch();
		let foundLeafBeforeTurn = leafBeforeTurn === null;
		let lastAssistantAfterLeaf: AssistantMessage | undefined;
		for (let index = branch.length - 1; index >= 0; index--) {
			const entry = branch[index]!;
			if (leafBeforeTurn !== null && entry.id === leafBeforeTurn) {
				foundLeafBeforeTurn = true;
				break;
			}
			if (entry.type === "message" && entry.message.role === "assistant" && !lastAssistantAfterLeaf) {
				lastAssistantAfterLeaf = entry.message;
			}
		}
		if (lastAssistantAfterLeaf) {
			return isInterruptedAssistantStopReason(lastAssistantAfterLeaf.stopReason);
		}
		if (!foundLeafBeforeTurn) {
			for (let index = branch.length - 1; index >= 0; index--) {
				const entry = branch[index]!;
				if (entry.type === "message" && entry.message.role === "assistant") {
					return isInterruptedAssistantStopReason(entry.message.stopReason);
				}
			}
		}
		return false;
	}

	private async run(): Promise<boolean | "branch-changed"> {
		let settled = false;
		const continuedIds = new Set<string>();
		try {
			while (!this.deps.isDisposed()) {
				if (this.deps.isForegroundBusy()) await this.deps.waitForForegroundIdle();
				const state = this.state();
				const request = state.request;
				if (!request || !this.continues(state)) return settled;
				if (state.status === "pending") {
					if (state.attempts >= SELF_COMPACTION_MAX_ATTEMPTS) {
						await this.abandon(
							request,
							`compaction did not succeed after ${state.attempts} attempts (${state.lastError ?? "unknown error"})`,
						);
						return settled;
					}
					if (this.deps.releasesAtTurnEnd()) {
						const released = await this.releaseTurnContext(request);
						if (released === "branch-changed") return "branch-changed";
						continue;
					}
					if (!this.deps.hasCompactableHistory()) {
						await this.abandon(request, "there is nothing left to compact");
						return settled;
					}
					const current = this.captureCurrentBranch(this.deps.getSessionManager());
					try {
						await this.deps.compact(this.summaryInstructions());
					} catch (error) {
						if (!current()) return "branch-changed";
						const after = this.state();
						harnessLog.warn("compaction", "a self-compaction attempt did not finish", () => ({
							attempt: after.attempts,
							maxAttempts: SELF_COMPACTION_MAX_ATTEMPTS,
							reason: (error instanceof Error ? error.message : String(error)).slice(0, 200),
						}));
						this.deps.warn(
							`self-compaction: compaction attempt ${after.attempts} of ${SELF_COMPACTION_MAX_ATTEMPTS} did not finish (${error instanceof Error ? error.message : String(error)}). The saved note is kept; the next idle checkpoint retries, and /compact finishes it now.`,
						);
						return settled;
					}
					if (!current()) return "branch-changed";
					const after = this.state();
					if (after.status === "pending" && after.request?.id === request.id) {
						await this.abandon(request, "a compaction finished without carrying the saved note");
						return settled;
					}
					continue;
				}
				// One handoff run per checkpoint: a run that ended before the note was kept (an abort, a bound) is not
				// started again here; the next idle checkpoint delivers the note.
				if (state.status === "compacted" && !continuedIds.has(request.id)) {
					const leafBeforeTurn = this.deps.getSessionManager().getLeafId();
					if (
						await this.hostTurn(() =>
							this.deps.deliverNote({
								customType: SELF_COMPACTION_HANDOFF_CUSTOM_TYPE,
								content: request.note,
								display: true,
								details: { handoffId: request.id },
							}),
						)
					) {
						harnessLog.info("compaction", "a saved self-compaction note is delivered", () => ({
							noteChars: request.note.length,
						}));
						settled = true;
						continuedIds.add(request.id);
						if (this.wasHostedTurnInterrupted(leafBeforeTurn)) return settled;
					}
					continue;
				}
				if (state.status === "delivered" && !continuedIds.has(request.id)) {
					const leafBeforeTurn = this.deps.getSessionManager().getLeafId();
					if (await this.hostTurn(() => this.deps.continueFromHandoff())) {
						settled = true;
						continuedIds.add(request.id);
						if (this.wasHostedTurnInterrupted(leafBeforeTurn)) return settled;
					}
					continue;
				}
				return settled;
			}
		} catch (error) {
			this.deps.warn(`self-compaction: handoff failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		return settled;
	}

	/** Reconcile only this handoff's canonical transition after a post-commit failure. */
	private appendTransition(
		manager: SessionManager,
		id: string,
		status: SelfCompactionState["status"],
		append: () => string,
	): SessionAppendCommittedError | undefined {
		try {
			append();
		} catch (error) {
			if (!(error instanceof SessionAppendCommittedError) || manager !== this.deps.getSessionManager()) throw error;
			const raw = this.readState();
			if (raw.request?.id !== id || raw.status !== status) throw error;
			this.deps.warn(
				`self-compaction: ${status} was committed but post-commit publication or recovery failed: ${String(error)}`,
			);
			return error;
		}
		return undefined;
	}

	private async releaseTurnContext(
		request: SelfCompactionRequestRecord,
	): Promise<undefined | "branch-changed" | "busy"> {
		// The turn's end is the release: wait until the turn holding the note has ended, then record it.
		const legacyTokens = request.releaseEvidence ? undefined : this.deps.getContextUsage()?.tokens;
		const manager = this.deps.getSessionManager();
		const current = this.captureCurrentBranch(manager);
		while (this.deps.isForegroundBusy()) {
			await this.deps.waitForForegroundIdle();
			if (!current()) return "branch-changed";
		}
		if (!current()) return "branch-changed";
		let committed = false;
		try {
			await awaitSessionMutation(manager, () => {
				if (this.deps.isForegroundBusy()) return;
				const after = this.state();
				if (after.status !== "pending" || after.request?.id !== request.id || !this.continues(after) || !current())
					return;
				this.appendTransition(manager, request.id, "compacted", () =>
					manager.appendCustomEntry(SELF_COMPACTION_RELEASED_CUSTOM_TYPE, { handoffId: request.id }),
				);
				committed = true;
				if (current()) {
					try {
						this.publishTurnRelease(request, legacyTokens ?? undefined);
					} catch (error) {
						this.deps.warn(`self-compaction: release was committed but its listener failed: ${String(error)}`);
					}
				}
			});
		} catch (error) {
			if (!current()) return "branch-changed";
			throw error;
		}
		return committed ? undefined : "busy";
	}

	private publishTurnRelease(request: SelfCompactionRequestRecord, legacyTokens: number | undefined): void {
		const evidence =
			request.releaseEvidence ??
			captureReleaseEvidence(this.turnReleaseContext()?.floorTokens, legacyTokens, undefined);
		const noteTokens = Math.max(1, Math.ceil(request.note.length / 4));
		const compactableBefore =
			evidence?.tokensBefore !== undefined ? evidence.tokensBefore - evidence.floorTokens : undefined;
		const outcome =
			compactableBefore !== undefined && compactableBefore > 0 && compactableBefore >= noteTokens
				? {
						tokensBefore: compactableBefore,
						tokensAfter: noteTokens,
						outputTokens: noteTokens,
						laneKey: evidence?.laneKey,
					}
				: undefined;
		this.deps.onTurnContextReleased?.(outcome);
	}

	private async hostTurn(turn: () => Promise<void>): Promise<boolean> {
		if (this.deps.isForegroundBusy()) return false;
		this.hosting = true;
		try {
			await turn();
			return true;
		} catch (error) {
			if (error instanceof AgentBusyError) return false;
			throw error;
		} finally {
			this.hosting = false;
		}
	}

	/** Ends the note's handoff: the abandoned entry the state machine reads, and the log line. */
	private async release(stopped: SuppressedHandoff): Promise<boolean> {
		const { requestId, noteChars, reason, manager, assertBranch } = stopped;
		return awaitSessionMutation(manager, () => {
			assertBranch();
			const latest = this.readState();
			if (
				manager !== this.deps.getSessionManager() ||
				latest.request?.id !== requestId ||
				!isActiveSelfCompactionStatus(latest.status)
			)
				return false;
			const ownerRequested = this.readState(requestId).ownerRequested;
			const publicationError = this.appendTransition(manager, requestId, "abandoned", () =>
				manager.appendCustomEntry(SELF_COMPACTION_ABANDONED_CUSTOM_TYPE, {
					handoffId: requestId,
					reason,
					...(ownerRequested ? { ownerRequested } : {}),
				}),
			);
			this.retireStop(stopped);
			if (publicationError) throw publicationError;
			harnessLog.warn("compaction", "a self-compaction note was released without its handoff", () => ({
				noteChars,
				reason: reason.slice(0, 200),
			}));
			return true;
		});
	}

	private async abandon(request: SelfCompactionRequestRecord, why: string): Promise<void> {
		if (!(await this.suppressAndRelease(request, why))) return;
		this.deps.warn(
			`self-compaction: the saved note (${request.note.length.toLocaleString("en-US")} chars) was released because ${why}. Tools are no longer refused; the host's own compaction still protects the context.`,
		);
	}
}

export function createSelfCompactToolDefinition(
	getController: () => SelfCompactionController | undefined,
): ToolDefinition {
	return {
		name: SELF_COMPACT_TOOL_NAME,
		label: "Self Compact",
		neverDefer: true,
		executionMode: (args) =>
			isPlainRecord(args) && Object.keys(args).length === 0 ? "parallel" : "foreground_barrier",
		description: `Without note_to_self returns your context usage and self-compaction lines as JSON. With note_to_self (1-${SELF_COMPACTION_NOTE_MAX_CHARS.toLocaleString("en-US")} chars: goal, done work with exact paths, in-progress state, decisions, verified results, exact NEXT ACTION last) saves the note, ends this turn, compacts the context, and returns the note verbatim as the next message; then continue its NEXT ACTION.`,
		parameters: Type.Object({ note_to_self: Type.Optional(Type.String()) }, { additionalProperties: false }),
		async execute(_toolCallId, params: { note_to_self?: unknown }, signal) {
			const controller = getController();
			if (!controller) {
				return {
					content: [{ type: "text" as const, text: "Self-compaction is not available in this session." }],
					details: undefined,
					isError: true,
					errorKind: "operation_outcome" as const,
				};
			}
			if (params.note_to_self === undefined) {
				const view = controller.view();
				return { content: [{ type: "text" as const, text: JSON.stringify(view, null, 2) }], details: view };
			}
			const outcome = await controller.request(params.note_to_self, signal);
			if (!outcome.accepted) {
				return {
					content: [{ type: "text" as const, text: outcome.reason }],
					details: { accepted: false },
					isError: true,
					errorKind: "operation_outcome" as const,
				};
			}
			const at =
				outcome.record.tokens === null
					? "unknown usage"
					: `${outcome.record.tokens.toLocaleString("en-US")} tokens`;
			return {
				content: [
					{
						type: "text" as const,
						text: controller.savedNoteText(outcome.record.note.length, at, outcome.replaced),
					},
				],
				details: { accepted: true, handoffId: outcome.record.id, noteChars: outcome.record.note.length },
				terminate: true,
				handoff: "resume_after_idle",
			};
		},
	};
}
