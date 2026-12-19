/** Read-only session snapshot helpers built on the kernel session tree. */

import type { SessionEntry, SessionManager } from "../../kernel/node.ts";
import { sessionEntryDescendsFrom } from "../../kernel/session/session-tree.ts";
import { isPlainRecord } from "../util/value-guards.ts";

export type SessionSnapshotPayload<ValueKey extends string, Value extends object> = {
	version: 1;
} & {
	[Key in ValueKey]: Value;
};

/** A decoder that already returns a detached value needs no separate guard or second pass. */
export type SessionSnapshotCodec<Value extends object, ValueKey extends string> = {
	customType: string;
	valueKey: ValueKey;
} & (
	| { isValue(value: unknown): value is Value; clone(value: Value): Value }
	| { normalize: (value: unknown) => Value }
);

function cloneSnapshotValue<Value extends object>(codec: SessionSnapshotCodec<Value, string>, value: Value): Value {
	return "normalize" in codec ? codec.normalize(value) : codec.clone(value);
}

export interface SessionBranchEntrySource {
	getBranch?: () => readonly SessionEntry[];
	getEntries?: () => readonly SessionEntry[];
}

/** Identity of a live session across appends and branch navigation. A manager can switch files in place. */
export interface SessionBinding {
	readonly session: SessionManager;
	readonly sessionId: string;
	readonly sessionFile: string | undefined;
}

export function persistedSessionFile(
	manager: Pick<SessionManager, "isPersisted" | "getSessionFile">,
): string | undefined {
	return manager.isPersisted() ? manager.getSessionFile() : undefined;
}

export function captureSessionBinding(session: SessionManager): SessionBinding {
	return { session, sessionId: session.getSessionId(), sessionFile: session.getSessionFile() };
}

export function isSessionBindingCurrent(session: SessionManager, binding: SessionBinding): boolean {
	return (
		session === binding.session &&
		session.getSessionId() === binding.sessionId &&
		session.getSessionFile() === binding.sessionFile
	);
}

/** Live work expires on disposal, manager replacement, or branch departure on the same manager. */
export function captureActiveSessionBranch(
	host: { isDisposed(): boolean; getSessionManager(): SessionManager },
	manager: SessionManager,
	changed: string,
	disposed = changed,
): () => void {
	const assertBranch = manager.captureBranchContext();
	return () => {
		if (host.isDisposed()) throw new Error(disposed);
		if (host.getSessionManager() !== manager) throw new Error(changed);
		assertBranch();
	};
}

export interface SessionAppendAnchor {
	readonly sessionId: string;
	readonly leafId: string | null;
}

/** Appended evidence remains in its owning branch; sibling navigation invalidates the anchor. */
export function isSessionAppendAnchorCurrent(
	manager: Pick<SessionManager, "getSessionId" | "getLeafId" | "getEntry" | "getEntryCount">,
	anchor: SessionAppendAnchor,
	fromEntryId?: string,
): boolean {
	if (manager.getSessionId() !== anchor.sessionId) return false;
	const leaf = fromEntryId ?? manager.getLeafId();
	if (anchor.leafId === null) return leaf === null;
	return leaf !== null && sessionEntryDescendsFrom(manager, leaf, anchor.leafId);
}

type VersionOneSnapshotPayload = Record<string, unknown> & { version: 1 };

/** Active branch when available; linear entry history only for narrow stores that expose no branch API. */
export function getActiveSessionBranchEntries(source: SessionBranchEntrySource): readonly SessionEntry[] {
	if (typeof source.getBranch === "function") return source.getBranch();
	if (typeof source.getEntries === "function") return source.getEntries();
	throw new TypeError("Session branch entry source exposes neither getBranch nor getEntries");
}

export function isVersionOneSessionSnapshotPayload(data: unknown): data is VersionOneSnapshotPayload {
	return isPlainRecord(data) && data.version === 1;
}

export function createSessionSnapshotPayload<Value extends object, ValueKey extends string>(
	codec: SessionSnapshotCodec<Value, ValueKey>,
	value: Value,
): SessionSnapshotPayload<ValueKey, Value> {
	return {
		version: 1,
		[codec.valueKey]: cloneSnapshotValue(codec, value),
	} as SessionSnapshotPayload<ValueKey, Value>;
}

export function appendSessionSnapshot<Value extends object, ValueKey extends string>(
	sessionManager: Pick<SessionManager, "appendCustomEntry">,
	codec: SessionSnapshotCodec<Value, ValueKey>,
	value: Value,
): string {
	return sessionManager.appendCustomEntry(codec.customType, createSessionSnapshotPayload(codec, value));
}

export function decodeSessionSnapshotPayload<Value extends object, ValueKey extends string>(
	data: unknown,
	codec: SessionSnapshotCodec<Value, ValueKey>,
): Value | undefined {
	if (!isVersionOneSessionSnapshotPayload(data)) return undefined;
	return decodeSessionSnapshotValue(data[codec.valueKey], codec);
}

export function decodeSessionSnapshotValue<Value extends object>(
	value: unknown,
	codec: SessionSnapshotCodec<Value, string>,
): Value | undefined {
	if ("isValue" in codec) return codec.isValue(value) ? codec.clone(value) : undefined;
	try {
		return codec.normalize(value);
	} catch {
		return undefined;
	}
}

export function getSessionSnapshots<Value extends object, ValueKey extends string>(
	entries: readonly SessionEntry[],
	codec: SessionSnapshotCodec<Value, ValueKey>,
): Value[] {
	const snapshots: Value[] = [];
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== codec.customType) continue;
		const snapshot = decodeSessionSnapshotPayload(entry.data, codec);
		if (snapshot !== undefined) snapshots.push(snapshot);
	}
	return snapshots;
}

export function getLatestSessionSnapshot<Value extends object, ValueKey extends string>(
	entries: readonly SessionEntry[],
	codec: SessionSnapshotCodec<Value, ValueKey>,
): Value | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry.type !== "custom" || entry.customType !== codec.customType) continue;
		const snapshot = decodeSessionSnapshotPayload(entry.data, codec);
		if (snapshot !== undefined) return snapshot;
	}
	return undefined;
}

export const snapshotCache = new WeakMap<
	object,
	Map<
		object,
		{
			entryId: string | null;
			entryRef: ReturnType<SessionManager["getLatestCustomEntryOnBranch"]>;
			dataRef: unknown;
			value: unknown;
		}
	>
>();

/**
 * Resolves the newest valid snapshot on the active branch. Malformed entries are skipped while
 * walking leaf to root so they cannot hide an older valid checkpoint.
 */
export function getLatestSessionSnapshotOnBranch<Value extends object, ValueKey extends string>(
	sessionManager: Pick<SessionManager, "getLatestCustomEntryOnBranch">,
	codec: SessionSnapshotCodec<Value, ValueKey>,
): Value | undefined {
	let byCodec = snapshotCache.get(sessionManager);
	if (!byCodec) {
		byCodec = new Map();
		snapshotCache.set(sessionManager, byCodec);
	}
	const head = sessionManager.getLatestCustomEntryOnBranch(codec.customType);
	const cached = byCodec.get(codec);
	if (cached && cached.entryId === (head?.id ?? null) && cached.entryRef === head && cached.dataRef === head?.data) {
		return cached.value ? cloneSnapshotValue(codec, cached.value as Value) : undefined;
	}
	let fromId: string | undefined;
	for (;;) {
		const entry = fromId === undefined ? head : sessionManager.getLatestCustomEntryOnBranch(codec.customType, fromId);
		if (!entry) {
			if (fromId === undefined) {
				byCodec.set(codec, { entryId: null, entryRef: undefined, dataRef: undefined, value: undefined });
			}
			return undefined;
		}
		const snapshot = decodeSessionSnapshotPayload(entry.data, codec);
		if (snapshot !== undefined) {
			if (fromId === undefined) {
				byCodec.set(codec, { entryId: entry.id, entryRef: entry, dataRef: entry.data, value: snapshot });
				return cloneSnapshotValue(codec, snapshot);
			}
			return snapshot;
		}
		if (entry.parentId === null) return undefined;
		fromId = entry.parentId;
	}
}
