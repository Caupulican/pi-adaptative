/**
 * What a bot's own session reports to the main session: what it spent since its charge watermark, as one charge the main
 * session's cost view takes whenever its usage grows (a turn's end, a worker's usage receipt), and each turn's last words,
 * the bot's summary in the roster; and the accounting that reports both, the charges exactly once across reopens.
 */

import type { Usage } from "@caupulican/pi-ai";
import { stampSessionMessageEntryId } from "../../kernel/message-revision.ts";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import { deriveSpawnedUsageReportId, hasReportableUsage } from "../../kernel/spawned-usage.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import { createEmptyUsage } from "../../kernel/usage.ts";
import type { MeteredUsageShare, SharesPastEntry } from "../cost/session-usage.ts";

/** Narrow read-only session port for charging bot turn usage without importing `AgentSession`. */
export interface BotTurnAccountingSession {
	readonly sessionId: string;
	readonly model: { readonly provider: string; readonly id: string } | undefined;
	readonly messages: readonly AgentMessage[];
	getDurableCumulativeUsage(
		metered?: { readonly share: MeteredUsageShare; readonly afterEntryId: string | undefined },
		recordedBy?: number,
	): {
		readonly usage: Usage;
		readonly settled: boolean;
		readonly history?: "pending" | "unavailable";
		readonly past?: SharesPastEntry;
		readonly recordedBy?: Usage;
	};
}

import type { SpawnedUsageReceiptDisposition } from "../cost/spawned-usage-receipt.ts";
import { usageReach, usageSince } from "../cost/usage-delta.ts";
import { BOT_SESSION_USAGE_LABEL } from "../cost/usage-records.ts";
import { BotChargeMark, botSessionInstance } from "./bot-charge-mark.ts";
import type { BotChargesHeld, BotChargeUnread } from "./bot-charges-held.ts";
import type { BotCharge, BotChargeReport, BotChargeState, BotSpendLedger } from "./bot-spend-ledger.ts";

/** How many unreadable root files one notice names; the rest are counted. */
const UNREAD_NAMED = 3;

/** How long after a failed read-back of a watermark the next one may start. */
const RECOVERY_RETRY_MS = 60_000;

/** A cumulative usage reading's fields, in a fixed order: what a range's report id is derived from. */
function readingKey(usage: Usage): string[] {
	const { input, output, cacheRead, cacheWrite, totalTokens, cost } = usage;
	return [
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens,
		cost.input,
		cost.output,
		cost.cacheRead,
		cost.cacheWrite,
		cost.total,
	].map(String);
}

/** Derives a charge for cumulative usage between `from` and `through`, keyed deterministically by range. */
export function botTurnCharge(
	agentId: string,
	session: Pick<BotTurnAccountingSession, "model" | "sessionId">,
	instance: string,
	from: Usage,
	through: Usage,
	recordedAt: string,
): BotCharge | undefined {
	const model = session.model;
	if (!model) return undefined;
	const usage = usageSince(from, through);
	if (!hasReportableUsage(usage)) return undefined;
	const sessionId = session.sessionId;
	return {
		usage,
		report: {
			agentId,
			reportId: deriveSpawnedUsageReportId(BOT_SESSION_USAGE_LABEL, sessionId, [
				instance,
				...readingKey(from),
				...readingKey(through),
			]),
			sessionId,
			instance,
			provider: model.provider,
			model: model.id,
			from,
			through,
			recordedAt,
		},
	};
}

/** Metered share of a charge given `past` shares recorded after the last charge entry. */
export function botChargeMeteredPart(usage: Usage, past: Pick<SharesPastEntry, "usd" | "meteredUsd">): number {
	const cost = usage.cost.total;
	return Math.min(cost, past.meteredUsd + Math.max(0, cost - past.usd));
}

/** Newest assistant message text written at or after `since`. */
export function lastAssistantText(messages: readonly AgentMessage[], since: number): string {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role !== "assistant") continue;
		if (message.timestamp < since) return "";
		const text = message.content
			.map((part) => (part.type === "text" ? part.text : ""))
			.join("\n")
			.trim();
		if (text.length > 0) return text;
	}
	return "";
}

/** Where one bot session's turns report: the root's cost view, the store's outcome, and the owner's warnings. */
export interface BotTurnAccountingPorts {
	/** Deliver a charge once per report id; throws on failure. */
	charge(usage: Usage, report: BotChargeReport): SpawnedUsageReceiptDisposition;
	/** Check which charges for `instance`/`sessionId` are held in roots written since `since`. */
	chargesHeld(sessionId: string, instance: string, since: number): Promise<BotChargesHeld>;
	/** Subscribe to persisted charge report ids on answering roots. */
	chargesPersisted(listener: (rootSessionId: string, reportIds: readonly string[]) => void): () => void;
	/** Current answering root session id, if any. */
	rootSessionId(): string | undefined;
	/** Whether the answering root persists a session file. */
	rootKeepsFile(): boolean;
	/** Warn once per outage when a charge cannot be recorded. */
	chargeNotRecorded(reason: string): void;
	/** Report unreadable root files/directories encountered during charge read-back. */
	chargesUnread(named: readonly BotChargeUnread[], more: number): void;
	/** Warn once when a `BotChargeMark` cannot be written. */
	markNotKept(reason: string): void;
	/** Records a turn's last words as the bot's outcome: its roster summary, reply identity, and unread mark. */
	outcome(summary: string, replyId?: string): void;
}

/** Tracks one bot session's cumulative spend via monotonic per-instance watermarks and ordered pending-charge delivery. */
export class BotTurnAccounting {
	private readonly agentId: string;
	private readonly session: BotTurnAccountingSession;
	private readonly transcript: Pick<SessionManager, "getHeader" | "getEntries">;
	private readonly mark: BotChargeMark;
	private readonly ledger: BotSpendLedger;
	private readonly ports: BotTurnAccountingPorts;
	/** How the host reads the metered part of the session's spend, fixed into each charge (`BotChargeReport.meteredUsd`). */
	private readonly metered: () => MeteredUsageShare;
	/** When the running turn began: its own messages are the ones written since; absent between turns. */
	private startedAt: number | undefined;
	/** The session file instance whose watermark is being read back from the root. */
	private recovering: { readonly sessionId: string; readonly instance: string } | undefined;
	/** After a failed read-back: no new one starts before this time (ms since the epoch). */
	private recoverAfter = 0;
	/** The pending charges a root holds unwritten, by report id, with that root's session. */
	private readonly awaiting = new Map<string, string | undefined>();
	/**
	 * The root each charge this process fixed answered when it was fixed, by report id: a root that keeps no file settles
	 * only the charges fixed while it answers (in memory alone; a charge left from before stays for a root with a file).
	 */
	private readonly fixedFor = new Map<string, string | undefined>();
	/** The root whose writes are watched for the awaited charges, and the unsubscribe. */
	private watching: { readonly root: string | undefined; readonly stop: () => void } | undefined;
	/** How far the root's files hold this session's charges past its transcript's last mark: marked at the turn's end. */
	private unmarked: { readonly sessionId: string; readonly instance: string; readonly through: Usage } | undefined;
	/** A charge was not recorded and the owner was told; told again only after a charge reaches the root. */
	private notRecordedTold = false;
	/** The root files and directories a read-back could not read that the owner was told of: each is told once. */
	private readonly unreadTold = new Set<string>();
	/** A mark was not kept and the owner was told; told again only after a mark is kept. */
	private markNotKeptTold = false;
	private closed = false;

	constructor(
		agentId: string,
		session: BotTurnAccounting["session"],
		transcript: Pick<SessionManager, "getHeader" | "getEntries" | "getSessionId" | "appendCustomEntry">,
		ledger: BotSpendLedger,
		ports: BotTurnAccountingPorts,
		metered: () => MeteredUsageShare,
	) {
		this.agentId = agentId;
		this.metered = metered;
		this.session = session;
		this.transcript = transcript;
		this.mark = new BotChargeMark(transcript);
		this.ledger = ledger;
		this.ports = ports;
	}

	/**
	 * The session is ready to report (its ports reach a root): the pending charges are delivered again, and what the
	 * session spent since the watermark is charged.
	 */
	resume(): void {
		this.charge();
	}

	/**
	 * The session closed: how far the root's files hold its charges is marked, then nothing is charged or written from now
	 * on (a watermark read back after it is dropped).
	 */
	close(): void {
		this.keepMark();
		this.closed = true;
		this.unwatch();
	}

	/** A turn began. */
	started(): void {
		this.startedAt = Date.now();
	}

	/**
	 * The turn ended (or its session closes, a turn open or not): the spend since the last charge, the mark of how far the
	 * root's files hold the charges, then the turn's outcome when one was open.
	 */
	ended(): void {
		this.charge();
		this.keepMark();
		const since = this.startedAt;
		this.startedAt = undefined;
		if (since === undefined) return;
		const summary = lastAssistantText(this.session.messages, since);
		// A turn that said nothing (it failed before an answer) records nothing: an earlier turn's answer is not news again.
		if (summary.length === 0) return;
		const entries = this.transcript.getEntries();
		let replyEntryId: string | undefined;
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry?.type !== "message" || entry.message.role !== "assistant") continue;
			if (entry.message.timestamp < since) break;
			if (lastAssistantText([entry.message], since).length > 0) {
				stampSessionMessageEntryId(entry.message, entry.id);
				replyEntryId = entry.id;
				break;
			}
		}
		this.ports.outcome(summary, replyEntryId);
	}

	/**
	 * Delivers the pending charges again, then charges what the session spent past the watermark: its range, and the part
	 * of its cost that is metered (`botChargeMeteredPart`), are fixed in the ledger first, then delivered, unless an earlier
	 * range failed to be. A ledger that is not read or cannot be written charges nothing now; the range is charged by a later
	 * charge.
	 */
	charge(): void {
		if (this.closed || !this.ledger.readable()) return;
		const keepsFile = this.ports.rootKeepsFile();
		const delivered = this.deliverPending(keepsFile);
		const state = this.watermark();
		if (!state) return;
		const { instance, through, pending, sharesThrough } = state;
		const reading = this.session.getDurableCumulativeUsage({ share: this.metered(), afterEntryId: sharesThrough });
		const range = botTurnCharge(
			this.agentId,
			this.session,
			instance,
			through,
			usageReach(through, reading.usage),
			new Date().toISOString(),
		);
		if (!range) return;
		const past = reading.past ?? { usd: 0, meteredUsd: 0, lastEntryId: undefined };
		const meteredUsd = botChargeMeteredPart(range.usage, past);
		const charge: BotCharge = { usage: range.usage, report: { ...range.report, meteredUsd } };
		pending.push(charge);
		state.through = charge.report.through;
		if (past.lastEntryId !== undefined) state.sharesThrough = past.lastEntryId;
		if (!this.ledger.write()) {
			pending.pop();
			state.through = through;
			state.sharesThrough = sharesThrough;
			return;
		}
		this.fixedFor.set(charge.report.reportId, this.ports.rootSessionId());
		if (delivered && this.deliver(charge, keepsFile)) this.settled([charge], keepsFile);
	}

	/** The instance of this session's file (`botSessionInstance`). */
	private instance(): string {
		return botSessionInstance(this.transcript);
	}

	/**
	 * This session's watermark: the ledger's when it reads this session's file instance. Otherwise it is read back
	 * (`recover`) and undefined until then.
	 */
	private watermark(): BotChargeState | undefined {
		const kept = this.ledger.charge;
		const sessionId = this.session.sessionId;
		const instance = this.instance();
		if (kept?.sessionId === sessionId && kept.instance === instance) return kept;
		this.recover(sessionId, instance);
		return undefined;
	}

	/**
	 * Starts this session's watermark (see the class comment), then charges past it. A session that recorded no reportable
	 * usage starts at zero at once; any other is read back from the roots' files changed since the session began. A read-back
	 * that fails is tried again with the first charge a minute or more later; its reason is told as a charge not recorded.
	 */
	private recover(sessionId: string, instance: string): void {
		const recovering = this.recovering;
		if ((recovering?.sessionId === sessionId && recovering.instance === instance) || Date.now() < this.recoverAfter)
			return;
		const reading = this.session.getDurableCumulativeUsage();
		if (reading.settled && !hasReportableUsage(reading.usage)) {
			this.adopt(sessionId, instance, { through: createEmptyUsage(), unwritten: [] });
			return;
		}
		this.recovering = { sessionId, instance };
		// The roots' files written since the session's file began (its instance), or since its last mark: one not written
		// since holds none of its charges past the mark (a range read again anyway is taken once by the root's readers,
		// `ChargedRanges`).
		const began = Date.parse(instance);
		const since = Math.max(Number.isFinite(began) ? began : 0, this.mark.markedAt() ?? 0);
		void Promise.resolve()
			.then(() => this.ports.chargesHeld(sessionId, instance, since))
			.then(
				(held) => {
					this.recovering = undefined;
					if (this.closed) return;
					if (this.session.sessionId !== sessionId || this.instance() !== instance || !this.ledger.readable())
						return;
					// A lost record of the daemon's charges floors the watermark at what the session had recorded by then: a
					// history still loading would read that short and charge its ranges again, so the read-back waits for it. A
					// history whose load failed (the session tells it) is not waited for: the floor read from the entries in hand
					// can only be lower, so a range may be charged again but none goes uncharged.
					const reading = this.session.getDurableCumulativeUsage();
					if (held.lostBefore !== undefined && !reading.settled && reading.history !== "unavailable") {
						this.recoverAfter = Date.now() + RECOVERY_RETRY_MS;
						return;
					}
					if (!this.adopt(sessionId, instance, held)) return;
					// Told only once the watermark it lowered is adopted: a read-back dropped changes nothing.
					const newly = held.unread.filter(({ key }) => !this.unreadTold.has(key));
					for (const { key } of newly) this.unreadTold.add(key);
					if (newly.length > 0)
						this.ports.chargesUnread(newly.slice(0, UNREAD_NAMED), Math.max(0, newly.length - UNREAD_NAMED));
					this.charge();
				},
				(error: unknown) => {
					this.recovering = undefined;
					this.recoverAfter = Date.now() + RECOVERY_RETRY_MS;
					if (!this.closed) this.notRecorded(error);
				},
			);
	}

	/**
	 * Writes the watermark of file instance `instance` of `sessionId` read back as `held`: the furthest of the roots' files,
	 * the transcript's mark, what the session had recorded when a record of the daemon's charges was set aside
	 * (`lostBefore`) and the pending charges of that instance, the ones a live root holds unwritten taken back as
	 * pending before the pending charges kept (those of the session or file instance before stay: they are their own
	 * ranges, delivered under their own ids). True once written.
	 */
	private adopt(
		sessionId: string,
		instance: string,
		held: Pick<BotChargesHeld, "through" | "unwritten" | "lostBefore">,
	): boolean {
		const kept = this.ledger.charge;
		if (kept?.sessionId === sessionId && kept.instance === instance) return false;
		const keptPending = kept?.pending ?? [];
		const keptIds = new Set(keptPending.map((charge) => charge.report.reportId));
		let through = usageReach(held.through, this.mark.reach() ?? held.through);
		// A record of the daemon's charges set aside lost how far they reached; each ended at what the session had recorded
		// by then, so the watermark starts there at the lowest and none of them is charged again.
		const lost =
			held.lostBefore === undefined
				? undefined
				: this.session.getDurableCumulativeUsage(undefined, held.lostBefore).recordedBy;
		if (lost) through = usageReach(through, lost);
		for (const { report } of keptPending)
			if (report.sessionId === sessionId && report.instance === instance)
				through = usageReach(through, report.through);
		const taken: BotCharge[] = [];
		for (const { usage, reportId, provider, model, from, through: end, recordedAt, meteredUsd } of held.unwritten) {
			through = usageReach(through, end);
			if (keptIds.has(reportId)) continue;
			taken.push({
				usage,
				report: {
					agentId: this.agentId,
					reportId,
					sessionId,
					instance,
					provider,
					model,
					from,
					through: end,
					recordedAt,
					...(meteredUsd !== undefined ? { meteredUsd } : {}),
				},
			});
		}
		this.ledger.charge = {
			sessionId,
			instance,
			through: structuredClone(through),
			pending: [...taken, ...keptPending],
		};
		if (this.ledger.write()) return true;
		this.ledger.charge = kept;
		return false;
	}

	/**
	 * Delivers each pending charge again, oldest first, and drops the ones the root's file holds now: one the answering root
	 * holds is found through its report-id index and not appended again, and one a root lost (a reopen of its file drops
	 * what it never wrote) is appended again before any later one. A root that keeps no file is given only the charges
	 * fixed while it answers: any other (one a root with a file of an earlier process left, or one taken back from another
	 * root's unwritten entries) waits for a root with a file, never counted in this one's views. False when one failed to be
	 * delivered: the ones after it wait.
	 */
	private deliverPending(keepsFile: boolean): boolean {
		const held: BotCharge[] = [];
		let delivered = true;
		const root = this.ports.rootSessionId();
		for (const charge of this.ledger.charge?.pending ?? []) {
			if (!keepsFile && this.fixedFor.get(charge.report.reportId) !== root) continue;
			const persisted = this.deliver(charge, keepsFile);
			if (persisted === undefined) {
				delivered = false;
				break;
			}
			if (persisted) held.push(charge);
		}
		if (held.length > 0) this.settled(held, keepsFile);
		return delivered;
	}

	/**
	 * Settles charges the root holds for good; a root that keeps no file took them now, so the mark is kept at once: a crash
	 * before the turn's end then does not charge their ranges again.
	 */
	private settled(held: readonly BotCharge[], keepsFile: boolean): void {
		if (this.settle(held) && !keepsFile) this.keepMark();
	}

	/**
	 * Delivers one charge: true once the root holds it for good (its file holds it, or it keeps no file and the charge was
	 * fixed while it answers: it holds the charge as it holds its own spend, while it lives, and the charge is settled at
	 * take, `deliverPending`), false while the root holds it unwritten
	 * (its write is awaited), undefined when it did not reach the root (a failure, or a root on another session file than
	 * the one the charge was sent to).
	 */
	private deliver(charge: BotCharge, keepsFile: boolean): boolean | undefined {
		let disposition: SpawnedUsageReceiptDisposition;
		try {
			disposition = this.ports.charge(charge.usage, charge.report);
		} catch (error) {
			this.notRecorded(error);
			return undefined;
		}
		if (disposition === "foreign_session") return undefined;
		this.notRecordedTold = false;
		if (disposition === "persisted" || !keepsFile) return true;
		this.awaitWrite(charge.report.reportId);
		return false;
	}

	/** Waits for the answering root's write to hold the charge `reportId`, which it holds unwritten. */
	private awaitWrite(reportId: string): void {
		const root = this.ports.rootSessionId();
		this.awaiting.set(reportId, root);
		if (this.watching?.root === root) return;
		this.unwatch();
		this.watching = {
			root,
			// Taken up once the root's write has returned: the ledger and the bot's transcript are never written inside it.
			stop: this.ports.chargesPersisted((written, reportIds) =>
				queueMicrotask(() => this.written(written, reportIds)),
			),
		};
	}

	/**
	 * The root `rootSessionId` wrote its file, holding the charges `reportIds`: the awaited ones among them are settled. One
	 * the write did not hold (a reopen of the root's file dropped it) stays pending and is delivered again with the next
	 * charge.
	 */
	private written(rootSessionId: string, reportIds: readonly string[]): void {
		if (this.closed) return;
		const ids = new Set(reportIds);
		const held = (this.ledger.charge?.pending ?? []).filter(
			({ report }) => this.awaiting.get(report.reportId) === rootSessionId && ids.has(report.reportId),
		);
		if (held.length > 0) this.settle(held);
	}

	private unwatch(): void {
		this.watching?.stop();
		this.watching = undefined;
	}

	/** Tells the owner a charge was not recorded, once until a charge reaches the root again. */
	private notRecorded(error: unknown): void {
		if (this.notRecordedTold) return;
		this.notRecordedTold = true;
		this.ports.chargeNotRecorded(error instanceof Error ? error.message : String(error));
	}

	/**
	 * Drops charges the root holds for good from the pending ones and writes the ledger; the range end up to which every
	 * charge of this session is held now is marked in its transcript at the turn's end (`keepMark`). A ledger that cannot be
	 * written keeps them pending, unsettled, to be delivered again with the next charge. True when the mark moved.
	 */
	private settle(held: readonly BotCharge[]): boolean {
		const state = this.ledger.charge;
		if (!state) return false;
		const pending = state.pending;
		state.pending = pending.filter((charge) => !held.includes(charge));
		if (!this.ledger.write()) {
			state.pending = pending;
			return false;
		}
		for (const charge of held) {
			this.awaiting.delete(charge.report.reportId);
			this.fixedFor.delete(charge.report.reportId);
		}
		if (this.awaiting.size === 0) this.unwatch();
		const sessionId = this.session.sessionId;
		const instance = this.instance();
		let settled: Usage | undefined;
		for (const charge of pending) {
			if (charge.report.sessionId !== sessionId || charge.report.instance !== instance) continue;
			if (!held.includes(charge)) break;
			settled = charge.report.through;
		}
		if (!settled) return false;
		const unmarked = this.unmarked;
		const kept = unmarked?.sessionId === sessionId && unmarked.instance === instance ? unmarked.through : undefined;
		this.unmarked = { sessionId, instance, through: kept ? usageReach(kept, settled) : settled };
		return true;
	}

	/**
	 * Marks in the bot's transcript how far the root's files hold this session's charges, when that moved since the last
	 * mark; a failure is told once until a mark is kept (the ledger stands as written; the mark is tried again at the next
	 * turn end).
	 */
	private keepMark(): void {
		const unmarked = this.unmarked;
		if (this.closed || unmarked === undefined) return;
		if (unmarked.sessionId !== this.session.sessionId || unmarked.instance !== this.instance()) {
			this.unmarked = undefined;
			return;
		}
		try {
			this.mark.advance(unmarked.through);
			this.unmarked = undefined;
			this.markNotKeptTold = false;
		} catch (error) {
			if (this.markNotKeptTold) return;
			this.markNotKeptTold = true;
			this.ports.markNotKept(error instanceof Error ? error.message : String(error));
		}
	}
}
