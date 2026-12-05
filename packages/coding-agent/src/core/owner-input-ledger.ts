import { type OwnerInputId, ownerInputIdOf } from "../kernel/owner-input-stamp.ts";
import type { SessionAppendIdentity, SessionAppendWriteIdentity } from "../kernel/session/session-append-receipt.ts";
import type { SessionEntry } from "../kernel/session/session-entries.ts";
import { isOwnerTurnOrigin, parseTurnOriginRecord } from "../kernel/turn-origin-stamp.ts";
import type { AgentMessage } from "../kernel/types.ts";
import { uuidv7 } from "../kernel/uuid.ts";
import { releaseFailureCause } from "./util/resource-release.ts";

export { type OwnerInputId, ownerInputIdOf, stampOwnerInput } from "../kernel/owner-input-stamp.ts";

/**
 * The owner-input ledger: the identity and the one state of every accepted input, from acceptance to its terminal. An
 * identity is minted once, at acceptance, for every source, and stamped on the user message the input becomes. Delivery
 * matches that stamp, never the message's text, its queue entry or its object. Every effect an input has is registered
 * here against its identity and fires at its commit point: on Delivered (its user entry is persisted), or once when it
 * ends without being delivered (Withdrawn, Held, Cancelled, Refused).
 */

/**
 * Where an input was accepted. An extension's message (a peer's, say) is accepted on its untrusted path; the owner's words
 * from a verified owner channel (a phone) as `channel`: the owner's, though not typed at the terminal. A queued turn the host
 * runs for itself (a goal continuation, a reflection, a host steer) is `host-steer` or `host-followUp`: no one's input.
 */
export type OwnerInputSource =
	| "prompt"
	| "steer"
	| "followUp"
	| "channel"
	| "extension"
	| "host-steer"
	| "host-followUp";

/**
 * The one state of an accepted input. `judged`: its words received their judgment. `pending`: admitted, waiting for its
 * turn to be handed to the agent's queue. `own_turn`: it runs as its own turn (that turn's preparation or run). `handed`:
 * in the agent's queue, or read by a run that has not persisted it yet. `uncertain`: an attempted write still needs
 * canonical reconciliation and cannot be withdrawn or replayed. `held`: kept in full and visible, never delivered
 * on its own; it leaves only when the owner takes it back. The rest are terminals.
 */
export type OwnerInputState =
	| "accepted"
	| "judged"
	| "pending"
	| "own_turn"
	| "handed"
	| "uncertain"
	| "delivered"
	| "withdrawn"
	| "held"
	| "cancelled"
	| "refused";

/** How an input ends without being delivered: taken back, kept for the owner, cut by an interrupt, or refused. */
export type OwnerInputEndState = "withdrawn" | "held" | "cancelled" | "refused";

/** A non-delivered end and why it happened. */
export interface OwnerInputEnd {
	readonly state: OwnerInputEndState;
	readonly reason: string;
}

/** The Delivered commit: the message that carried the input and the session entry it was persisted as. */
export interface OwnerInputDelivery {
	readonly id: OwnerInputId;
	readonly message: AgentMessage;
	readonly entryId: string;
}

/** An exact attempted publication that must be reconciled before this input can end or be resent. */
export interface OwnerInputUncertainty {
	readonly id: OwnerInputId;
	readonly message: AgentMessage;
	readonly entryId: string;
	readonly publication: SessionAppendWriteIdentity;
}

/** What became of an input its submitter waited for: queued for delivery (no `ended`), or how it ended without delivery. */
export interface OwnerInputOutcome {
	readonly inputId: OwnerInputId;
	readonly ended?: OwnerInputEnd;
}

/** The transitions each state allows; anything else is a lifecycle defect and throws. */
const NEXT_STATES: Readonly<Record<OwnerInputState, readonly OwnerInputState[]>> = {
	accepted: ["judged", "pending", "own_turn", "withdrawn", "held", "cancelled", "refused"],
	judged: ["pending", "own_turn", "withdrawn", "held", "cancelled", "refused"],
	pending: ["handed", "withdrawn", "held", "cancelled", "refused"],
	own_turn: ["delivered", "uncertain", "held", "cancelled", "refused"],
	handed: ["delivered", "uncertain", "withdrawn", "held", "refused"],
	uncertain: ["delivered"],
	held: ["withdrawn"],
	delivered: [],
	withdrawn: [],
	cancelled: [],
	refused: [],
};

/** States from which an input can no longer change: its record is gone once it reaches one. */
const TERMINAL_STATES: ReadonlySet<OwnerInputState> = new Set(["delivered", "withdrawn", "cancelled", "refused"]);

interface InputRecord {
	readonly source: OwnerInputSource;
	state: OwnerInputState;
	uncertainty?: OwnerInputUncertainty;
	readonly onDelivered: Array<(delivery: OwnerInputDelivery) => void>;
	readonly onUndelivered: Array<(end: OwnerInputEnd) => void>;
}

/** The sources whose words are the owner's: typed at the terminal, or queued as the owner's own steer or follow-up. */
const OWNER_SPOKEN_SOURCES: readonly OwnerInputSource[] = ["prompt", "steer", "followUp", "channel"];
/** The sources the host runs for itself: no owner words, and no owner authority. */
const HOST_INPUT_SOURCES: readonly OwnerInputSource[] = ["host-steer", "host-followUp"];

/**
 * Whether the owner spoke the input an id names: the owner's typed words and the owner's words from an owner channel. An
 * extension's message (a peer's, say) and a host-run turn name no owner. The id format is minted by `accept` as
 * `<source>:<uuid>`, and only this module and {@link isHostInputId} read the source back: a new source is classified here.
 */
export function isOwnerSpokenInputId(id: string): boolean {
	return OWNER_SPOKEN_SOURCES.some((source) => id.startsWith(`${source}:`));
}

/** Whether the input an id names is a turn the host runs for itself (`host-steer`, `host-followUp`): never owner input. */
export function isHostInputId(id: string): boolean {
	return HOST_INPUT_SOURCES.some((source) => id.startsWith(`${source}:`));
}

/** The source of a queued turn the host runs for itself (a steer or a follow-up with no submission behind it). */
export function hostInputSource(kind: "steer" | "followUp"): OwnerInputSource {
	return kind === "steer" ? "host-steer" : "host-followUp";
}

/**
 * Whether the input an id names is the owner's words from an owner channel. Its authority is read only from the stamp
 * the channel's verified origin minted, so a reader that finds the id without that stamp treats it as unreadable.
 */
export function isOwnerChannelInputId(id: string): boolean {
	return id.startsWith("channel:");
}

/** Archive custody predates stamps; explicit source metadata may contradict it, never enlarge it. */
export function isCompatibleOwnerSourceEntry(entry: SessionEntry | undefined): boolean {
	if (entry?.type !== "message" || entry.message.role !== "user") return false;
	if (entry.turnOrigin !== undefined) return isOwnerTurnOrigin(parseTurnOriginRecord(entry.turnOrigin));
	if (entry.workerControl !== undefined) return false;
	return (
		entry.ownerInputId === undefined ||
		(isOwnerSpokenInputId(entry.ownerInputId) && !isOwnerChannelInputId(entry.ownerInputId))
	);
}

export class OwnerInputLedger {
	/** Every input that has not reached a terminal; a held input stays until the owner takes it back. */
	private readonly records = new Map<OwnerInputId, InputRecord>();
	private readonly deliveredListeners = new Set<(delivery: OwnerInputDelivery) => void>();
	private readonly undeliveredListeners = new Set<(id: OwnerInputId, end: OwnerInputEnd) => void>();
	private readonly reportFailure: (message: string) => void;

	/**
	 * `reportFailure` receives, as one warning, the effects that failed after an input reached its end or its Delivered commit.
	 * That commit is already made (the user entry is persisted, or the input has ended), so a failed effect never unwinds the
	 * caller that made it: not the session write, and not the release steps that follow an end.
	 */
	constructor(reportFailure: (message: string) => void) {
		this.reportFailure = reportFailure;
	}

	/**
	 * A new input was accepted from `source`: its identity, minted now. It is unique across processes, because it
	 * outlives this one: the durable queued-input record and the user entry that delivers the input both carry it.
	 */
	accept(source: OwnerInputSource): OwnerInputId {
		const id = `${source}:${uuidv7()}` as OwnerInputId;
		this.records.set(id, { source, state: "accepted", onDelivered: [], onUndelivered: [] });
		return id;
	}

	/**
	 * An input an earlier process recorded as undelivered is open again here, held, under the identity it was accepted
	 * with (`recorded`), or a new one for a record written before inputs carried theirs. An identity already open here
	 * is a lifecycle defect and throws.
	 */
	restoreHeld(source: OwnerInputSource, recorded: string | undefined): OwnerInputId {
		const id = (recorded ?? `${source}:${uuidv7()}`) as OwnerInputId;
		if (this.records.has(id)) throw new Error(`Owner input ${id} is already open; it cannot be restored.`);
		this.records.set(id, { source, state: "held", onDelivered: [], onUndelivered: [] });
		return id;
	}

	/** The input's current state; undefined once it reached a terminal (or was never accepted here). */
	stateOf(id: OwnerInputId): OwnerInputState | undefined {
		return this.records.get(id)?.state;
	}

	uncertaintyOf(id: OwnerInputId): OwnerInputUncertainty | undefined {
		return this.records.get(id)?.uncertainty;
	}

	/** Retain both outcomes' effects until this exact write is resolved; repeated observation changes nothing. */
	noteUncertain(message: AgentMessage, entryId: string, publication: SessionAppendWriteIdentity): void {
		if (message.role !== "user") return;
		const id = ownerInputIdOf(message);
		if (id === undefined) return;
		const record = this.records.get(id);
		if (!record) return;
		if (
			!publication.entries.some(
				(entry) =>
					entry.id === entryId &&
					entry.type === "message" &&
					entry.source === message &&
					entry.ownerInputId === id,
			)
		)
			throw new Error("Uncertain owner input does not match its publication identity.");
		if (record.uncertainty) {
			if (
				record.uncertainty.publication.attempt !== publication.attempt ||
				record.uncertainty.publication.sessionId !== publication.sessionId ||
				record.uncertainty.publication.sessionFile !== publication.sessionFile ||
				record.uncertainty.entryId !== entryId
			)
				throw new Error("Owner input already has a different unresolved publication.");
			return;
		}
		this.transition(id, record, "uncertain");
		record.uncertainty = Object.freeze({ id, message, entryId, publication });
	}

	/** A step on the way to delivery. Repeating the current state is no step; any transition the table forbids throws. */
	move(id: OwnerInputId, to: "judged" | "pending" | "own_turn" | "handed"): void {
		const record = this.records.get(id);
		if (record === undefined) throw new Error(`Owner input ${id} is not open; it cannot become ${to}.`);
		if (record.state === to) return;
		this.transition(id, record, to);
	}

	/**
	 * The input ends without being delivered. Its undelivered effects run once, at the first such end (a held input that
	 * is later taken back ran them when it was held). False when the input is no longer open: it ended already.
	 */
	end(id: OwnerInputId, end: OwnerInputEnd): boolean {
		const record = this.records.get(id);
		if (record === undefined) return false;
		if (record.state === "uncertain") return false;
		if (record.state === end.state) return false;
		const firstEnd = record.state !== "held";
		this.transition(id, record, end.state);
		record.onDelivered.length = 0;
		const effects = [
			...(firstEnd ? record.onUndelivered.splice(0).map((effect) => () => effect(end)) : []),
			...(TERMINAL_STATES.has(end.state)
				? [...this.undeliveredListeners].map((listener) => () => listener(id, end))
				: []),
		];
		if (effects.length > 0) this.runEffects(effects, `Owner input ${id} ended ${end.state}`);
		return true;
	}

	/** Runs once, when the input is delivered; never when it ends any other way. */
	whenDelivered(id: OwnerInputId, effect: (delivery: OwnerInputDelivery) => void): void {
		this.openRecord(id).onDelivered.push(effect);
	}

	/** Runs once, when the input first ends without being delivered (held included); never when it is delivered. */
	whenUndelivered(id: OwnerInputId, effect: (end: OwnerInputEnd) => void): void {
		this.openRecord(id).onUndelivered.push(effect);
	}

	/** Called when any input ends at a terminal undelivered state (withdrawn, cancelled, refused). */
	onUndelivered(listener: (id: OwnerInputId, end: OwnerInputEnd) => void): () => void {
		this.undeliveredListeners.add(listener);
		return () => {
			this.undeliveredListeners.delete(listener);
		};
	}

	/** Called once per delivered input, in delivery order, after the input's own delivered effects. */
	onDelivered(listener: (delivery: OwnerInputDelivery) => void): () => void {
		this.deliveredListeners.add(listener);
		return () => {
			this.deliveredListeners.delete(listener);
		};
	}

	/**
	 * The one Delivered commit point: `message` reached the session file as `entryId` (appended at its message_end, or
	 * flushed with a routed turn's buffer). A user message that carries an open input delivers that input; every other
	 * message delivers nothing, and a message persisted again delivers nothing again. A message the model read but that was
	 * never persisted (a routed turn that dropped it) is not delivered.
	 */
	notePersisted(message: AgentMessage, entryId: string, publication?: SessionAppendIdentity): void {
		if (message.role !== "user") return;
		const id = ownerInputIdOf(message);
		if (id === undefined) return;
		const record = this.records.get(id);
		if (record === undefined) return;
		const uncertain = record.uncertainty;
		if (
			uncertain &&
			(publication === undefined ||
				publication.attempt !== uncertain.publication.attempt ||
				publication.sessionId !== uncertain.publication.sessionId ||
				publication.sessionFile !== uncertain.publication.sessionFile ||
				entryId !== uncertain.entryId)
		)
			throw new Error("Owner input delivery does not resolve its exact uncertain publication.");
		this.transition(id, record, "delivered");
		record.onUndelivered.length = 0;
		const delivery: OwnerInputDelivery = { id, message, entryId };
		this.runEffects(
			[...record.onDelivered.splice(0), ...this.deliveredListeners].map((effect) => () => effect(delivery)),
			`Owner input ${id} was delivered`,
		);
	}

	/** Every effect runs whatever an earlier one threw; their failures are reported together, never thrown. */
	private runEffects(effects: readonly (() => void)[], committed: string): void {
		const failures: string[] = [];
		for (const effect of effects) {
			try {
				effect();
			} catch (error) {
				failures.push(releaseFailureCause(error));
			}
		}
		if (failures.length > 0)
			this.reportFailure(
				`${committed}, but ${failures.length} of its ${effects.length} effects failed: ${failures.join("; ")}`,
			);
	}

	private openRecord(id: OwnerInputId): InputRecord {
		const record = this.records.get(id);
		if (record === undefined) throw new Error(`Owner input ${id} is not open; no effect can be registered for it.`);
		return record;
	}

	private transition(id: OwnerInputId, record: InputRecord, to: OwnerInputState): void {
		if (!NEXT_STATES[record.state].includes(to))
			throw new Error(`Owner input ${id} (${record.source}) cannot go from ${record.state} to ${to}.`);
		record.state = to;
		if (TERMINAL_STATES.has(to)) this.records.delete(id);
	}
}
