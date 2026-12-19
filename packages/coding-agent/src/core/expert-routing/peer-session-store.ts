/** One bounded, single-writer reviewer transcript per checkout and provider binding in an orchestration home. */
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import { sha256Json } from "../../kernel/utils/sha256.ts";
import { withSessionBundleAdmission, withSessionBundleMaintenance } from "../orchestration/session-bundle-lifecycle.ts";
import { peerSessionFile, pendingPeerReviewFile } from "../storage/agent-paths.ts";
import { isFileLockContentionError, withFileLock, writeFileAtomicSync } from "../util/atomic-file.ts";
import { readOptionalBoundedTextFileSync } from "../util/bounded-file.ts";

const MAX_TURNS = 12;
const MAX_BYTES = 1024 * 1024;
const digest = Type.String({ pattern: "^[0-9a-f]{64}$" });
const nonce = Type.String({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" });
const count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const closed = { additionalProperties: false } as const;

/** The branch receipt owns this correlation. A repeated review on another branch has its own attempt. */
export const peerSessionBindingSchema = Type.Object({ partition: digest, attempt: nonce }, closed);
export type PeerSessionBinding = Static<typeof peerSessionBindingSchema>;

export const reviewerSessionSchema = Type.Object(
	{
		id: nonce,
		persistent: Type.Boolean(),
		consultation: count,
		historyTurns: count,
		cacheReadTokens: count,
	},
	closed,
);
export type ReviewerSession = Static<typeof reviewerSessionSchema>;

// Store only a tool-free exchange, never the foreground's messages or an executable tool request.
const answerSchema = Type.Array(
	Type.Union([
		Type.Object(
			{ type: Type.Literal("text"), text: Type.String(), textSignature: Type.Optional(Type.String()) },
			closed,
		),
		Type.Object(
			{
				type: Type.Literal("thinking"),
				thinking: Type.String(),
				thinkingSignature: Type.String(),
				redacted: Type.Optional(Type.Boolean()),
			},
			closed,
		),
	]),
	{ minItems: 1, maxItems: 128 },
);
const turnSchema = Type.Object(
	{
		attempt: nonce,
		reviewId: digest,
		timestamp: count,
		request: Type.String({ minLength: 1 }),
		answer: answerSchema,
		historyTurns: count,
		cacheReadTokens: count,
	},
	closed,
);
export type PeerSessionTurn = Static<typeof turnSchema>;
const pendingSchema = Type.Object(
	{ version: Type.Literal(1), partition: digest, turn: turnSchema, session: reviewerSessionSchema },
	closed,
);
type Pending = Static<typeof pendingSchema>;
const transcriptSchema = Type.Object(
	{
		version: Type.Literal(1),
		partition: digest,
		id: nonce,
		completed: count,
		turns: Type.Array(turnSchema, { maxItems: MAX_TURNS }),
	},
	closed,
);
type Transcript = Static<typeof transcriptSchema>;

function decode(raw: string, partition: string): Transcript {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		throw new Error("Peer session contains malformed JSON. No review was sent.");
	}
	if (
		!Value.Check(transcriptSchema, value) ||
		value.partition !== partition ||
		value.completed < value.turns.length ||
		new Set(value.turns.map((turn) => turn.attempt)).size !== value.turns.length
	)
		throw new Error("Peer session is malformed or belongs to another project. No review was sent.");
	return value;
}

function append(state: Transcript, turn: PeerSessionTurn): string {
	const next: Transcript = {
		...state,
		completed: state.completed + 1,
		turns: [...state.turns.slice(1 - MAX_TURNS), turn],
	};
	let raw = JSON.stringify(next);
	while (Buffer.byteLength(raw) > MAX_BYTES) {
		next.turns.shift();
		raw = JSON.stringify(next);
	}
	return raw;
}

interface PeerSessionStorage {
	readonly persistent: boolean;
	read(): string | undefined;
	write(raw: string, beforeCommit: () => void): void;
}

function fileStorage(path: string): PeerSessionStorage {
	return {
		persistent: true,
		read: () => readOptionalBoundedTextFileSync(path, MAX_BYTES, "Peer session"),
		write: (raw, beforeCommit) => writeFileAtomicSync(path, raw, { mode: 0o600, flush: true, beforeCommit }),
	};
}

/** Memory-only sessions never load or create a persistent peer transcript. */
interface MemoryReviews {
	transcripts: Map<string, string>;
	unpublished: Map<string, string>;
	active: Set<string>;
}

const transient = new WeakMap<SessionManager, MemoryReviews>();
function memoryReviews(manager: SessionManager): MemoryReviews {
	const previous = transient.get(manager);
	if (previous) return previous;
	const reviews: MemoryReviews = { transcripts: new Map(), unpublished: new Map(), active: new Set() };
	transient.set(manager, reviews);
	return reviews;
}

function memoryStorage(manager: SessionManager, key: string): PeerSessionStorage {
	const rows = memoryReviews(manager).transcripts;
	return {
		persistent: false,
		read: () => rows.get(key),
		write: (raw, beforeCommit) => {
			beforeCommit();
			rows.delete(key);
			rows.set(key, raw);
			if (rows.size > 32) rows.delete(rows.keys().next().value!);
		},
	};
}

/** The root owns the paid result independently of history rotation and other leads in this project. */
function pendingResult(manager: SessionManager, binding: PeerSessionBinding) {
	const sessionId = manager.getSessionId();
	const key = sha256Json([sessionId, binding.partition, binding.attempt]);
	if (!manager.isPersisted()) {
		const rows = memoryReviews(manager).unpublished;
		return {
			read: () => rows.get(key),
			save: (raw: string) => rows.set(key, raw),
			remove: () => rows.delete(key),
		};
	}
	const home = manager.getStorageRoots().orchestrationHome;
	const path = pendingPeerReviewFile(home, sessionId, key);
	return {
		read: () => readOptionalBoundedTextFileSync(path, MAX_BYTES, "Unpublished peer review"),
		save: (raw: string) =>
			withSessionBundleAdmission(home, sessionId, () =>
				writeFileAtomicSync(path, raw, { mode: 0o600, flush: true }),
			),
		remove: () => withSessionBundleMaintenance(home, sessionId, () => rmSync(path, { force: true })),
	};
}

export interface PeerSessionLease {
	readonly id: string;
	readonly persistent: boolean;
	readonly completed: number;
	readonly turns: readonly PeerSessionTurn[];
	append(turn: PeerSessionTurn): void;
}

export function describeConsultation(
	session: Pick<PeerSessionLease, "id" | "persistent" | "completed">,
	turn: Pick<PeerSessionTurn, "historyTurns" | "cacheReadTokens">,
): ReviewerSession {
	return {
		id: session.id,
		persistent: session.persistent,
		consultation: session.completed + 1,
		historyTurns: turn.historyTurns,
		cacheReadTokens: turn.cacheReadTokens,
	};
}

export class PeerSessionStore {
	private readonly manager: () => SessionManager;

	constructor(manager: () => SessionManager) {
		this.manager = manager;
	}

	/** A saved exchange can repair only its exact interrupted branch receipt. Reads never start a consultation. */
	recover(binding: PeerSessionBinding, reviewId: string): Pending | undefined {
		const raw = pendingResult(this.manager(), binding).read();
		if (raw === undefined) return;
		const saved: unknown = JSON.parse(raw);
		if (
			!Value.Check(pendingSchema, saved) ||
			saved.partition !== binding.partition ||
			saved.turn.attempt !== binding.attempt
		)
			throw new Error("Unpublished peer review is malformed or belongs to another attempt.");
		return saved.turn.reviewId === reviewId ? saved : undefined;
	}

	/** Once the journal owns the full report, failure to remove a redundant copy must not undo publication. */
	published(binding: PeerSessionBinding, reviewId: string): void {
		try {
			if (this.recover(binding, reviewId)) pendingResult(this.manager(), binding).remove();
		} catch {
			// An orphan stays inside its owning session bundle, which also owns final cleanup.
		}
	}

	/** Hold the writer until the completion settles. A late writer must still match the generation it read. */
	async use<T>(
		binding: PeerSessionBinding,
		signal: AbortSignal | undefined,
		run: (session: PeerSessionLease) => Promise<T>,
	): Promise<T> {
		const { partition } = binding;
		const manager = this.manager();
		const key = `${manager.getSessionId()}/${partition}`;
		const path = manager.isPersisted()
			? peerSessionFile(manager.getStorageRoots().orchestrationHome, partition)
			: undefined;
		const storage = path ? fileStorage(path) : memoryStorage(manager, key);
		const pending = pendingResult(manager, binding);
		const consult = async () => {
			signal?.throwIfAborted();
			let raw = storage.read();
			const state: Transcript =
				raw !== undefined
					? decode(raw, partition)
					: { version: 1, partition, id: randomUUID(), completed: 0, turns: [] };
			if (state.turns.some((turn) => turn.attempt === binding.attempt) || pending.read() !== undefined)
				throw new Error("This peer consultation was saved. Use recover_result.");
			if (state.completed >= Number.MAX_SAFE_INTEGER) throw new Error("Peer consultation count is exhausted.");
			const assertUnchanged = () => {
				if (storage.read() !== raw) throw new Error("Peer session changed while the reviewer was working.");
			};
			if (raw === undefined) {
				const initial = JSON.stringify(state);
				storage.write(initial, assertUnchanged);
				raw = initial;
			}
			let active = true;
			try {
				const owner = { id: state.id, persistent: storage.persistent, completed: state.completed };
				return await run({
					...owner,
					turns: state.turns,
					append(turn) {
						if (!active || turn.attempt !== binding.attempt)
							throw new Error("Peer consultation no longer owns the session.");
						active = false;
						if (!Value.Check(turnSchema, turn)) throw new Error("Invalid peer consultation.");
						const saved: Pending = { version: 1, partition, turn, session: describeConsultation(owner, turn) };
						const body = JSON.stringify(saved);
						if (Buffer.byteLength(body) > MAX_BYTES)
							throw new Error("Peer exchange exceeds the transcript limit.");
						pending.save(body);
						storage.write(append(state, turn), assertUnchanged);
					},
				});
			} finally {
				active = false;
			}
		};
		if (!path) {
			const { active } = memoryReviews(manager);
			if (active.has(key)) throw new Error("The project reviewer is busy. Retry after it finishes.");
			active.add(key);
			try {
				return await consult();
			} finally {
				active.delete(key);
			}
		}
		try {
			return await withFileLock(path, consult, { signal, retries: 0, stale: 120_000 });
		} catch (error) {
			if (isFileLockContentionError(error))
				throw new Error("The project reviewer is busy in another session. Retry after it finishes.");
			throw error;
		}
	}
}
