/**
 * A bot's spend windows: one per outside input that woke its session (the owner's message, a message its inbox took, a
 * watch's wake, a host event), holding what the session spent itself (its foreground: its priced answers and the
 * compactions its turns ran) and naming the workers it started while serving that input. The bot's turns and its workers'
 * runs share the window's dollar bounds, so a request's spend is held to one bound however many handoffs it takes: each
 * ceiling counts the part of it made on metered models, as every dollar ceiling does by the owner's cost rule.
 *
 * Which window an entry of the transcript belongs to is read from the transcript itself, walking back from the entry to
 * the input that opened its window. A turn a worker's handoff opened belongs to the window of the attempt that woke it,
 * and an attempt belongs to the window of the transcript leaf it was dispatched from (its receipt origin, which its
 * retries, its verifier and the children it starts carry; a plan step's is the leaf of the plan call that stated it). A
 * plan update belongs to the window of the input its plan serves (`details.served`, the leaf its steps' origins name), and a
 * watch's wake to the window of the entry the watch was armed at (`details.served`), so a chain of wakes armed by wakes
 * stays in the window that armed the first, when that entry is this transcript's. An entry that is no outside input (a continuation, a host
 * steer, a notice) belongs to the window before it; the transcript's first entry opens one when nothing later did.
 *
 * Kept in the bot's spend ledger (`BotSpendLedger`, `bots/<id>/spend.json`): a reopened session resumes a window's
 * foreground spend. A window is dropped only once no worker serving it can still run (every attempt it names has ended,
 * or the delegation ledger shows none of them a week after the window last changed), the oldest first, and only past
 * the newest 64; the window the transcript is in now and every window a run bound handed out still serves are never
 * dropped, so a turn or a worker is never counted against a window opened again at nothing. A worker's spend is never copied: it is read from the delegation ledger's per-attempt usage each time.
 */

import type { SessionEntry } from "../../kernel/session/session-entries.ts";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import { entryTurnOrigin, isOutsideInputKind, turnOriginOf } from "../../kernel/turn-origin.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import type { RunCostBound } from "../delegation/parent-execution-context.ts";
import { parseLocalWorkerProcessOwnerId } from "../delegation/worker-process-owner.ts";
import { recordedAttemptCostUsd, recordedAttemptMeteredCostUsd } from "../orchestration/attempt-usage.ts";
import {
	type AttemptRuntimeState,
	NONTERMINAL_WORKER_ATTEMPT_STATUSES,
	type TaskRuntimeProjection,
	terminalTaskStatus,
} from "../orchestration/task-runtime-state.ts";
import { ROUTINE_COMPLETION_TYPE } from "../routines/routine-parent-input.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import type { BotSpendCeiling } from "./bot-session-turns.ts";
import type { BotSpendLedger, SpendWindowRecord } from "./bot-spend-ledger.ts";

/** Windows kept however old: past this many, the oldest no worker can still serve are dropped. */
const MAX_WINDOWS_KEPT = 64;

/**
 * How long after it last changed a window is kept for an attempt the delegation ledger does not show (an attempt of the
 * bot's earlier session file, whose ledger this session does not read, or one its projection no longer holds; a reopened
 * session's projection is read back as the session is built, `BackgroundLaneController.signalWorkerReceiptDelivery`):
 * such an attempt may still run, so its window stays this long.
 */
const UNSEEN_ATTEMPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Entries whose window is remembered, the most recent; past it the memory starts over (a walk reads the transcript again). */
const MAX_ENTRIES_REMEMBERED = 4096;

/** The window of an entry, and whether it is final: unsettled when the walk passed a handoff whose attempts it could not place. */
interface EntryWindow {
	readonly windowId: string;
	readonly settled: boolean;
}

/** How many attempts the projection holds: an unsettled answer is asked again once it holds more. */
function attemptCount(snapshot: TaskRuntimeProjection | undefined): number {
	return snapshot ? Object.keys(snapshot.attempts).length : -1;
}

/** The details of a custom message an entry holds; undefined for any other entry. */
function entryDetails(entry: SessionEntry): unknown {
	return entry.type === "custom_message"
		? entry.details
		: entry.type === "message" && entry.message.role === "custom"
			? entry.message.details
			: undefined;
}

/** The custom type of a custom message an entry holds; undefined for any other entry. */
function entryCustomType(entry: SessionEntry): string | undefined {
	return entry.type === "custom_message"
		? entry.customType
		: entry.type === "message" && entry.message.role === "custom"
			? entry.message.customType
			: undefined;
}

/** The attempt ids a worker result delivers (`records[].attemptId` of its details, a parent input's unwrapped). */
function deliveredAttemptIds(raw: unknown): string[] {
	const details = isPlainRecord(raw) && "parentInput" in raw ? raw.originalDetails : raw;
	if (!isPlainRecord(details) || !Array.isArray(details.records)) return [];
	return details.records.flatMap((record) =>
		isPlainRecord(record) && typeof record.attemptId === "string" ? [record.attemptId] : [],
	);
}

/**
 * The input a worker result serves when it delivers no attempt (a plan update's `details.served`), or the entry a watch
 * whose wake this is was armed at (its wake's `details.served`); a parent input's unwrapped.
 */
function servedInput(raw: unknown): { readonly sessionId: string; readonly leafId: string } | undefined {
	const details = isPlainRecord(raw) && "parentInput" in raw ? raw.originalDetails : raw;
	const served = isPlainRecord(details) ? details.served : undefined;
	if (!isPlainRecord(served) || typeof served.sessionId !== "string" || typeof served.leafId !== "string")
		return undefined;
	return { sessionId: served.sessionId, leafId: served.leafId };
}

/** What the windows read of the bot's session. */
export interface BotSpendWindowPorts {
	/** The delegation ledger's projection of the session's workers; undefined before the session started any. */
	snapshot(): TaskRuntimeProjection | undefined;
	/** Whether an attempt's spend is metered (`RequestCostBounds.isMeteredAttempt`, as its run budget reads it). */
	attemptMetered(attempt: AttemptRuntimeState): boolean;
	now(): number;
}

/** A window's spend: all of it, and the part of it made on metered models. */
export interface WindowSpend {
	readonly usd: number;
	readonly meteredUsd: number;
}

/** The run the session's own turns serve before its transcript holds anything (no window places them yet). */
const FIRST_TURNS_RUN = "first-turns";

/**
 * A bot session's runs whose spend counts as metered now, each named as the bound it shares (`runCostBound`'s run):
 * `turns`, the one its own turns serve (present only when its model is metered), and `workers`, those its metered
 * worker attempts not ended serve. A turn and a worker serving the same window share one run.
 */
export interface BotMeteredRuns {
	readonly turns?: string;
	readonly workers: ReadonlySet<string>;
}

/** The bot's spend windows over its session's transcript (see the module comment). */
export class BotSpendWindows {
	/** The windows kept, the ledger's own. */
	private readonly windows: Map<string, SpendWindowRecord>;
	/**
	 * The window an attempt serves (`null`: none of this session's, as its receipt origin names none here), once that is
	 * final: an attempt whose origin leaf the transcript does not hold, or whose window rests on a handoff not yet placed,
	 * is asked again.
	 */
	private readonly attemptWindows = new Map<string, string | null>();
	/** The window id each walked entry belongs to, where the walk settled it. */
	private readonly entryWindows = new Map<string, string>();
	/**
	 * The attempts handed a run bound in this process (`runCostBound`), with the window each bound serves: kept until the
	 * projection shows the attempt ended, and their windows never dropped meanwhile.
	 */
	private readonly bounded = new Map<string, string>();
	/** An unsettled walk's window for each entry it passed, with the projection's attempt count it was read at. */
	private readonly unsettledWindows = new Map<string, { readonly windowId: string; readonly attempts: number }>();
	private readonly ledger: Pick<BotSpendLedger, "windows" | "touch" | "flush">;
	private readonly transcript: Pick<SessionManager, "getEntry" | "getLeafId" | "getSessionId">;
	private readonly ports: BotSpendWindowPorts;

	constructor(
		ledger: Pick<BotSpendLedger, "windows" | "touch" | "flush">,
		transcript: Pick<SessionManager, "getEntry" | "getLeafId" | "getSessionId">,
		ports: BotSpendWindowPorts,
	) {
		this.ledger = ledger;
		this.windows = ledger.windows;
		this.transcript = transcript;
		this.ports = ports;
		for (const window of this.windows.values())
			for (const attemptId of window.attemptIds) this.attemptWindows.set(attemptId, window.id);
	}

	/** Whether a live local worker's exact dispatch lineage serves this input, without opening or mutating a spend window. */
	hasRunningWorkerForEntry(entryId: string, snapshot: TaskRuntimeProjection, now: number, hostPid: number): boolean {
		const input = this.windowOfEntry(entryId, snapshot);
		if (!input?.settled || input.windowId !== this.windowIdOf(entryId)) return false;
		return Object.values(snapshot.attempts).some((attempt) => {
			const lease = attempt.lease;
			const task = snapshot.tasks[attempt.taskId];
			const agent = attempt.agentId === undefined ? undefined : snapshot.agents[attempt.agentId];
			if (
				attempt.status !== "running" ||
				attempt.dispatch.executionKind === "managed-process" ||
				!lease ||
				Date.parse(lease.expiresAt) <= now ||
				!Number.isFinite(Date.parse(lease.expiresAt)) ||
				parseLocalWorkerProcessOwnerId(lease.ownerId)?.pid !== hostPid ||
				!task ||
				terminalTaskStatus(task.task.status) ||
				!agent ||
				agent.status === "retired" ||
				agent.activeAttemptId !== attempt.attemptId
			)
				return false;
			const origin = attempt.dispatch.receiptOrigin;
			if (!origin || origin.sessionId !== this.transcript.getSessionId()) return false;
			const serving = this.windowOfEntry(origin.leafId, snapshot);
			return serving?.settled === true && serving.windowId === input.windowId;
		});
	}

	/**
	 * Counts `addedUsd` the session just spent (on a metered model when `metered`) to the window its transcript is in now
	 * and returns that window's spend: its foreground and every worker serving it. Undefined while the transcript holds
	 * nothing yet.
	 */
	count(addedUsd: number, metered: boolean): WindowSpend | undefined {
		const leafId = this.transcript.getLeafId();
		const snapshot = this.ports.snapshot();
		const windowId = leafId === null ? undefined : this.windowOfEntry(leafId, snapshot)?.windowId;
		if (windowId === undefined) return undefined;
		const window = this.windowFor(windowId);
		if (addedUsd > 0) {
			window.foregroundUsd += addedUsd;
			if (metered) window.meteredForegroundUsd += addedUsd;
			window.updatedAt = this.ports.now();
			this.ledger.touch();
		}
		const workers = this.workerSpend(window.id, snapshot);
		this.flush(snapshot);
		return {
			usd: window.foregroundUsd + workers.usd,
			meteredUsd: window.meteredForegroundUsd + workers.meteredUsd,
		};
	}

	/**
	 * The metered spend of the window the transcript entry `entryId` belongs to (the outside input that opened it, as a
	 * mail): the session's own metered spend there and its metered workers'. Zero when it belongs to no window kept.
	 */
	meteredSpendOfEntry(entryId: string): number {
		const snapshot = this.ports.snapshot();
		const windowId = this.windowOfEntry(entryId, snapshot)?.windowId;
		if (windowId === undefined) return 0;
		return (this.windows.get(windowId)?.meteredForegroundUsd ?? 0) + this.workerSpend(windowId, snapshot).meteredUsd;
	}

	/**
	 * The bound of one run of the window `attempt` serves, which the window's metered workers share as one run (`runId`,
	 * whose metered spend the run budget counts from the workers' own usage): the lowest of `ceilings` less the session's
	 * own metered spend in that window (`maxCostUsd`); a subscription worker is held by its usage windows instead (`RequestCostBounds`). A remainder at or below zero is zero: the
	 * run's next request is refused as a run whose bound is spent. The attempt, starting now, is counted to its window
	 * first, whatever bounds apply (a window not kept opens again, and stays among the newest while it serves); the bound
	 * includes every attempt serving the same window. Undefined when it serves no window of this session or no ceiling
	 * applies.
	 */
	runCostBound(
		attempt: AttemptRuntimeState,
		snapshot: TaskRuntimeProjection,
		ceilings: readonly BotSpendCeiling[],
	): RunCostBound | undefined {
		const windowId = this.windowOfAttempt(attempt, snapshot);
		const window = windowId === undefined ? undefined : this.windowFor(windowId);
		if (window) {
			this.serve(window, attempt.attemptId);
			this.bounded.set(attempt.attemptId, window.id);
		}
		this.flush(snapshot);
		if (!window || ceilings.length === 0) return undefined;
		return {
			runId: window.id,
			maxCostUsd: Math.max(0, Math.min(...ceilings.map((ceiling) => ceiling.usd)) - window.meteredForegroundUsd),
			includes: (candidate) => this.windowOfAttempt(candidate, snapshot) === window.id,
		};
	}

	/** The run a metered attempt's spend is held under: the window it serves (`runCostBound`'s run), else its own id. */
	meteredRunOf(attempt: AttemptRuntimeState, snapshot: TaskRuntimeProjection | undefined): string {
		return this.windowOfAttempt(attempt, snapshot) ?? attempt.attemptId;
	}

	/**
	 * The session's metered runs now (`BotMeteredRuns`): with `turnsMetered` the window the transcript is in now, and the
	 * run of each metered attempt the projection shows not ended. No window is opened.
	 */
	meteredRuns(turnsMetered: boolean): BotMeteredRuns {
		const snapshot = this.ports.snapshot();
		const workers = new Set<string>();
		for (const attempt of Object.values(snapshot?.attempts ?? {}))
			if (NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(attempt.status) && this.ports.attemptMetered(attempt))
				workers.add(this.meteredRunOf(attempt, snapshot));
		if (!turnsMetered) return { workers };
		const leafId = this.transcript.getLeafId();
		const turns = (leafId === null ? undefined : this.windowOfEntry(leafId, snapshot)?.windowId) ?? FIRST_TURNS_RUN;
		return { turns, workers };
	}

	/**
	 * The spend of the window a run opening with `opening` serves, read before the transcript holds those messages: the
	 * newest of them that places one decides (an outside input opens a fresh window, which holds nothing yet; a worker's
	 * handoff belongs to the window of the attempts it delivers, a plan update to that of the input it serves, a watch's wake to
	 * that of the entry it was armed at); when none does (a continuation, a host steer, a handoff
	 * whose attempts serve no window here), the window the transcript is in now. Nothing is counted and no window opened.
	 * Undefined while nothing places one (an empty transcript).
	 */
	openingSpend(opening: readonly AgentMessage[]): WindowSpend | undefined {
		const snapshot = this.ports.snapshot();
		let windowId: string | undefined;
		for (let index = opening.length - 1; index >= 0 && windowId === undefined; index--) {
			const message = opening[index];
			const kind = turnOriginOf(message)?.k;
			if (kind !== undefined && isOutsideInputKind(kind)) {
				windowId =
					message.role === "custom" && message.customType === ROUTINE_COMPLETION_TYPE
						? this.windowOfServed(servedInput(message.details), snapshot)?.windowId
						: undefined;
				if (windowId === undefined) return { usd: 0, meteredUsd: 0 };
			} else if (kind === "worker-result" && message.role === "custom")
				windowId = (
					this.windowOfDelivered(deliveredAttemptIds(message.details), snapshot) ??
					this.windowOfServed(servedInput(message.details), snapshot)
				)?.windowId;
		}
		const leafId = this.transcript.getLeafId();
		windowId ??= leafId === null ? undefined : this.windowOfEntry(leafId, snapshot)?.windowId;
		if (windowId === undefined) return undefined;
		const kept = this.windows.get(windowId);
		const workers = this.workerSpend(windowId, snapshot);
		return {
			usd: (kept?.foregroundUsd ?? 0) + workers.usd,
			meteredUsd: (kept?.meteredForegroundUsd ?? 0) + workers.meteredUsd,
		};
	}

	/** The spend of the workers serving the window `windowId`, as the delegation ledger counts each attempt's usage. */
	private workerSpend(windowId: string, snapshot: TaskRuntimeProjection | undefined): WindowSpend {
		let usd = 0;
		let meteredUsd = 0;
		for (const attempt of Object.values(snapshot?.attempts ?? {})) {
			if (!snapshot || this.windowOfAttempt(attempt, snapshot) !== windowId) continue;
			// A managed lane runs out of process and is metered by no generation: its cost is the one its terminal result reports.
			const costUsd = recordedAttemptCostUsd(attempt, snapshot.checkpoints) ?? 0;
			usd += costUsd;
			meteredUsd += recordedAttemptMeteredCostUsd(attempt, this.ports.attemptMetered(attempt), snapshot.checkpoints);
		}
		return { usd, meteredUsd };
	}

	/**
	 * The window an attempt serves: the one its receipt origin's leaf belongs to, when that leaf is this session's. Finding
	 * it opens no window: an attempt read from the ledger's history whose window was dropped leaves it dropped (only an
	 * attempt starting now opens its window, `runCostBound`); a kept window records the attempt. Only a final answer is
	 * remembered (`attemptWindows`).
	 */
	private windowOfAttempt(
		attempt: AttemptRuntimeState,
		snapshot: TaskRuntimeProjection | undefined,
	): string | undefined {
		const known = this.attemptWindows.get(attempt.attemptId);
		if (known !== undefined) return known ?? undefined;
		const origin = attempt.dispatch.receiptOrigin;
		if (!origin || origin.sessionId !== this.transcript.getSessionId()) {
			this.attemptWindows.set(attempt.attemptId, null);
			return undefined;
		}
		const found = this.windowOfEntry(origin.leafId, snapshot);
		if (!found) return undefined;
		if (found.settled) this.attemptWindows.set(attempt.attemptId, found.windowId);
		const kept = this.windows.get(found.windowId);
		if (kept && !kept.attemptIds.includes(attempt.attemptId)) {
			kept.attemptIds.push(attempt.attemptId);
			this.ledger.touch();
		}
		return found.windowId;
	}

	/** An attempt starts serving `window`: it is recorded there, and the window is as recent as the attempt. */
	private serve(window: SpendWindowRecord, attemptId: string): void {
		if (!window.attemptIds.includes(attemptId)) window.attemptIds.push(attemptId);
		window.updatedAt = this.ports.now();
		this.ledger.touch();
	}

	/**
	 * The window an entry belongs to: walking back from it to the input that opened its window. A worker's handoff
	 * belongs to the window of the first attempt it delivers that serves one (a plan update, which delivers none, to the
	 * window of the input it serves); a handoff whose attempts serve none, and
	 * every entry that is no outside input, belong to the window before it. The earliest entry the walk reaches (the
	 * transcript's first) opens the window nothing later opened. Undefined only for an entry the transcript does not hold.
	 * A settled answer is remembered for every entry the walk passed; an unsettled one (a handoff whose attempts the
	 * projection does not hold yet was passed) only until the projection holds more attempts.
	 */
	private windowOfEntry(entryId: string, snapshot: TaskRuntimeProjection | undefined): EntryWindow | undefined {
		interface Frame {
			id: string | null;
			walked: Set<string>;
			last?: SessionEntry;
			settled: boolean;
			cycleAtStart: number;
			pending?: {
				entry: SessionEntry;
				watch: boolean;
				attemptIds: readonly string[];
				candidates: Array<string | EntryWindow>;
				next: number;
			};
		}
		const attempts = attemptCount(snapshot);
		const active = new Set<string>();
		let cycles = 0;
		const frame = (id: string): Frame => ({ id, walked: new Set(), settled: true, cycleAtStart: cycles });
		const stack = [frame(entryId)];
		let answer: EntryWindow | undefined;
		let returning = false;
		while (stack.length > 0) {
			const current = stack[stack.length - 1];
			if (returning) {
				const pending = current.pending!;
				returning = false;
				if (answer) {
					if (!answer.settled) current.settled = false;
					current.id = null;
				} else if (pending.next < pending.candidates.length) {
					const candidate = pending.candidates[pending.next++];
					if (typeof candidate === "string") {
						stack.push(frame(candidate));
						continue;
					}
					answer = candidate;
					returning = true;
					continue;
				} else {
					if (pending.watch) {
						answer = { windowId: this.windowIdOf(pending.entry.id), settled: true };
						current.id = null;
					} else {
						if (pending.attemptIds.length > 0) current.settled = false;
						current.id = pending.entry.parentId;
						answer = undefined;
					}
				}
				current.pending = undefined;
			}
			if (current.id !== null) {
				const id = current.id;
				const remembered = this.entryWindows.get(id);
				const unsettled = this.unsettledWindows.get(id);
				if (remembered !== undefined || unsettled?.attempts === attempts) {
					answer =
						remembered !== undefined
							? { windowId: remembered, settled: true }
							: { windowId: unsettled!.windowId, settled: false };
					current.id = null;
					continue;
				}
				if (active.has(id)) {
					cycles++;
					current.id = null;
					answer = undefined;
					continue;
				}
				const entry = this.transcript.getEntry(id);
				if (!entry) {
					current.id = null;
					answer = undefined;
					continue;
				}
				active.add(id);
				current.walked.add(id);
				current.last = entry;
				const kind = entryTurnOrigin(entry)?.k;
				const watch =
					kind !== undefined && isOutsideInputKind(kind) && entryCustomType(entry) === ROUTINE_COMPLETION_TYPE;
				if (kind !== undefined && isOutsideInputKind(kind) && !watch) {
					answer = { windowId: this.windowIdOf(entry.id), settled: true };
					current.id = null;
					continue;
				}
				if (watch || kind === "worker-result") {
					const details = entryDetails(entry);
					const attemptIds = watch ? [] : deliveredAttemptIds(details);
					const candidates = this.deliveredCandidates(attemptIds, snapshot);
					const served = servedInput(details);
					if (served?.sessionId === this.transcript.getSessionId()) candidates.push(served.leafId);
					current.pending = { entry, watch, attemptIds, candidates, next: 0 };
					answer = undefined;
					returning = true;
					continue;
				}
				current.id = entry.parentId;
				continue;
			}
			if (!answer && current.last) answer = { windowId: this.windowIdOf(current.last.id), settled: true };
			if (answer) {
				answer = {
					windowId: answer.windowId,
					settled: answer.settled && current.settled && current.cycleAtStart === cycles,
				};
				this.remember(current.walked, answer.windowId, answer.settled ? undefined : attempts);
			}
			for (const id of current.walked) active.delete(id);
			stack.pop();
			returning = stack.length > 0;
		}
		return answer;
	}

	/** Candidate origins of delivered attempts in delivery order, including already settled windows. */
	private deliveredCandidates(
		attemptIds: readonly string[],
		snapshot: TaskRuntimeProjection | undefined,
	): Array<string | EntryWindow> {
		const candidates: Array<string | EntryWindow> = [];
		for (const attemptId of attemptIds) {
			const known = this.attemptWindows.get(attemptId);
			if (known === null) continue;
			if (known !== undefined) candidates.push({ windowId: known, settled: true });
			else {
				const origin = snapshot?.attempts[attemptId]?.dispatch.receiptOrigin;
				if (origin?.sessionId === this.transcript.getSessionId()) candidates.push(origin.leafId);
			}
		}
		return candidates;
	}

	/** The window of the first delivered attempt that serves one of this session's. */
	private windowOfDelivered(
		attemptIds: readonly string[],
		snapshot: TaskRuntimeProjection | undefined,
	): EntryWindow | undefined {
		for (const candidate of this.deliveredCandidates(attemptIds, snapshot)) {
			const found = typeof candidate === "string" ? this.windowOfEntry(candidate, snapshot) : candidate;
			if (found !== undefined) return found;
		}
		return undefined;
	}

	/** The window of the input a plan update serves, when that input is in this session's transcript. */
	private windowOfServed(
		served: { readonly sessionId: string; readonly leafId: string } | undefined,
		snapshot: TaskRuntimeProjection | undefined,
	): EntryWindow | undefined {
		if (!served || served.sessionId !== this.transcript.getSessionId()) return undefined;
		return this.windowOfEntry(served.leafId, snapshot);
	}

	/** Remembers `windowId` for each walked entry: settled, or unsettled at the projection's `attempts` count. */
	private remember(entryIds: ReadonlySet<string>, windowId: string, attempts: number | undefined): void {
		const memory = attempts === undefined ? this.entryWindows : this.unsettledWindows;
		if (memory.size + entryIds.size > MAX_ENTRIES_REMEMBERED) memory.clear();
		for (const entryId of entryIds) {
			if (memory.size >= MAX_ENTRIES_REMEMBERED) break;
			if (attempts === undefined) this.entryWindows.set(entryId, windowId);
			else this.unsettledWindows.set(entryId, { windowId, attempts });
		}
	}

	private windowIdOf(entryId: string): string {
		return `${this.transcript.getSessionId()}/${entryId}`;
	}

	/** The kept window `windowId`, opened now when it is not kept (its opening entry read from the transcript). */
	private windowFor(windowId: string): SpendWindowRecord {
		const kept = this.windows.get(windowId);
		if (kept) return kept;
		const entryId = windowId.slice(this.transcript.getSessionId().length + 1);
		const entry = this.transcript.getEntry(entryId);
		const ownerInputId = entry?.type === "message" ? entry.ownerInputId : undefined;
		const window: SpendWindowRecord = {
			id: windowId,
			input: ownerInputId ?? entryId,
			kind: (entry && entryTurnOrigin(entry)?.k) ?? "transcript",
			foregroundUsd: 0,
			meteredForegroundUsd: 0,
			attemptIds: [],
			updatedAt: this.ports.now(),
		};
		this.windows.set(windowId, window);
		return window;
	}

	/**
	 * Writes the changes with the ledger. Past the kept many, the oldest windows no worker can still serve are dropped
	 * until the kept many remain or none such is left: a window a live worker serves is never dropped, nor the window the
	 * transcript is in now (the one the session's turn counts to) nor one a run bound handed out here still serves, so
	 * a window being counted or bounded is never dropped and opened again at nothing, whatever the others hold.
	 */
	private flush(snapshot: TaskRuntimeProjection | undefined): void {
		const held = this.heldWindows(snapshot);
		const excess = this.windows.size - MAX_WINDOWS_KEPT;
		if (excess > 0) {
			const now = this.ports.now();
			const done = [...this.windows.values()]
				.filter((window) => !held.has(window.id) && !this.mayStillServe(window, snapshot, now))
				.sort((a, b) => a.updatedAt - b.updatedAt)
				.slice(0, excess);
			for (const window of done) this.windows.delete(window.id);
			if (done.length > 0) this.ledger.touch();
		}
		this.ledger.flush();
	}

	/**
	 * The windows dropping must leave whatever the workers hold: the one the transcript's leaf is in, and those the run
	 * bounds handed out serve while their attempts have not ended (a bound whose attempt the projection shows ended is
	 * forgotten).
	 */
	private heldWindows(snapshot: TaskRuntimeProjection | undefined): Set<string> {
		const held = new Set<string>();
		const leafId = this.transcript.getLeafId();
		const leafWindow = leafId === null ? undefined : this.windowOfEntry(leafId, snapshot)?.windowId;
		if (leafWindow !== undefined) held.add(leafWindow);
		for (const [attemptId, windowId] of this.bounded) {
			const attempt = snapshot?.attempts[attemptId];
			if (attempt && !NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(attempt.status)) this.bounded.delete(attemptId);
			else held.add(windowId);
		}
		return held;
	}

	/**
	 * Whether a worker serving `window` may still run: one of its attempts has not ended, or the projection does not show
	 * it (`UNSEEN_ATTEMPT_RETENTION_MS`) and the window changed within the unseen retention.
	 */
	private mayStillServe(window: SpendWindowRecord, snapshot: TaskRuntimeProjection | undefined, now: number): boolean {
		return window.attemptIds.some((attemptId) => {
			const attempt = snapshot?.attempts[attemptId];
			return attempt
				? NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(attempt.status)
				: now - window.updatedAt < UNSEEN_ATTEMPT_RETENTION_MS;
		});
	}
}
