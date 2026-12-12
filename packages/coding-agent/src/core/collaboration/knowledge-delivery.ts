/**
 * Hands a reserved turn's owner-knowledge block from the parent's memory to the turn's helper over its IPC channel,
 * immediately before the helper prompts. The block is never written to a job record, a process argument or the
 * environment; a helper whose parent is gone starts without it.
 */
import { isRecordObject } from "../util/value-guards.ts";
import { MAX_COLLABORATION_KNOWLEDGE_BYTES } from "./job-record.ts";

/** The IPC surface both halves need: the child process on the parent side, `process` on the helper side. */
export interface KnowledgeChannelPort {
	readonly connected: boolean;
	send?(message: object, onSent: (error: Error | null) => void): void;
	on(event: "message", listener: (value: unknown) => void): void;
	once(event: "disconnect" | "exit", listener: () => void): void;
	off(event: "message" | "disconnect" | "exit", listener: (value: unknown) => void): void;
}

/** What the helper got for a turn whose record names granted versions. */
export type CollaborationKnowledgeRelease =
	| { readonly kind: "delivered"; readonly text: string }
	/** The parent re-checked the grant at the ask: a version changed, was forgotten or may no longer be read. */
	| { readonly kind: "withdrawn" }
	/** No parent answered (gone, channel closed or never opened); the turn starts without knowledge. */
	| { readonly kind: "undelivered" };

/** A turn asks its parent for a block exactly when it is a new task whose record names granted versions. */
export function turnExpectsKnowledge(
	agent: { readonly knowledgeReferences?: readonly unknown[] },
	answering: boolean,
): boolean {
	return !answering && (agent.knowledgeReferences?.length ?? 0) > 0;
}

export function isTurnMessage(value: unknown, type: string, turnId: string): value is Record<string, unknown> {
	return (
		isRecordObject(value) && "type" in value && value.type === type && "turnId" in value && value.turnId === turnId
	);
}

/** Each end owns one listener set, released synchronously on the first terminal event. */
function listenForKnowledge<T>(
	port: KnowledgeChannelPort,
	signal: AbortSignal | undefined,
	ended: T,
	onMessage: (value: unknown) => void,
) {
	const { promise, resolve } = Promise.withResolvers<T>();
	const end = () => settle(ended);
	const stopAbort = () => signal?.removeEventListener("abort", end);
	let settled = false;
	const settle = (result: T) => {
		if (settled) return;
		settled = true;
		port.off("message", onMessage);
		port.off("disconnect", end);
		port.off("exit", end);
		stopAbort();
		resolve(result);
	};
	port.on("message", onMessage);
	port.once("disconnect", end);
	port.once("exit", end);
	signal?.addEventListener("abort", end, { once: true });
	const send = (message: object, success?: T) => {
		if (settled) return;
		try {
			if (!port.send || !port.connected) return end();
			// Only the reply commits the grant. An abort after handoff cannot take it back.
			if (success !== undefined) stopAbort();
			port.send(message, (error) => {
				if (error) end();
				else if (success !== undefined) settle(success);
			});
		} catch {
			end();
		}
	};
	return { promise, settle, send };
}

/** Helper side: ask once, then wait for the parent's answer or the channel's end. Never reads the block from disk. */
export function requestTurnKnowledge(
	port: KnowledgeChannelPort | undefined,
	turnId: string,
	signal?: AbortSignal,
): Promise<CollaborationKnowledgeRelease> {
	const missing = { kind: "undelivered" } as const;
	if (!port || signal?.aborted) return Promise.resolve(missing);
	const turn = listenForKnowledge<CollaborationKnowledgeRelease>(port, signal, missing, (value) => {
		if (!isTurnMessage(value, "knowledge", turnId)) return;
		const text = value.text;
		if (text === undefined) return turn.settle({ kind: "withdrawn" });
		turn.settle(
			typeof text === "string" &&
				text.trim() &&
				!text.includes("\0") &&
				Buffer.byteLength(text, "utf8") <= MAX_COLLABORATION_KNOWLEDGE_BYTES
				? { kind: "delivered", text }
				: missing,
		);
	});
	turn.send({ type: "need-knowledge", turnId });
	return turn.promise;
}

/**
 * Parent side: answer this turn's one request with the block current at that moment. Resolves when the answer was
 * handed to the channel (`answered`) or when the channel ended, the helper reported its terminal, or `signal`
 * aborted before the request was answered (`ended`); the caller closes the channel or ends the helper in that case.
 */
export function answerTurnKnowledge(
	port: KnowledgeChannelPort,
	turnId: string,
	current: () => string | undefined,
	signal?: AbortSignal,
): Promise<"answered" | "ended"> {
	if (!port.connected || !port.send || signal?.aborted) return Promise.resolve("ended");
	let answering = false;
	const turn = listenForKnowledge<"answered" | "ended">(port, signal, "ended", (value) => {
		if (isTurnMessage(value, "terminal", turnId)) return turn.settle("ended");
		if (answering || !isTurnMessage(value, "need-knowledge", turnId)) return;
		answering = true;
		let text: string | undefined;
		try {
			text = current() || undefined;
		} catch {
			// A grant that cannot be re-checked is withdrawn.
		}
		turn.send({ type: "knowledge", turnId, ...(text === undefined ? {} : { text }) }, "answered");
	});
	return turn.promise;
}
