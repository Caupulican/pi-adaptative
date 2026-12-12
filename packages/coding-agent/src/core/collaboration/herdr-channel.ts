import { connect, type Socket } from "node:net";
import { isAbsolute } from "node:path";
import { isRecordObject } from "../util/value-guards.ts";
import { CollaborationBackendError } from "./backend.ts";
import { herdrServerError } from "./herdr-codec.ts";

export function subscribeHerdrPaneEvents(connection: HerdrEventChannel, paneId: string): Promise<unknown> {
	return connection.request("events.subscribe", {
		subscriptions: [
			{ type: "pane.agent_status_changed", pane_id: paneId },
			{ type: "pane.exited" },
			{ type: "pane.closed" },
			{ type: "pane.agent_detected" },
		],
	});
}
export function isHerdrSocketPath(path: string | undefined): path is string {
	return !!path && !path.includes("\0") && (isAbsolute(path) || path.startsWith("\\\\.\\pipe\\"));
}

export interface HerdrEventChannel {
	request(method: string, params: Record<string, unknown>): Promise<unknown>;
	onEvent(listener: (event: unknown) => void): () => void;
	close(): void;
}

/** Deliver one channel event through the same subscriber path used by the socket owner. */
export function dispatchHerdrChannelEvent(listeners: ReadonlySet<(event: unknown) => void>, event: unknown): void {
	for (const listener of [...listeners]) {
		try {
			listener(event);
		} catch {
			// Subscribers are independent observers. One adapter failure must not suppress the same
			// terminal event for a sibling waiter or escape from the socket's data/error callback.
		}
	}
}

/** Herdr owns one request per socket. Only events.subscribe keeps its dedicated socket open. */
export async function connectHerdrChannel(path: string, signal: AbortSignal): Promise<HerdrEventChannel> {
	if (signal.aborted) throw new CollaborationBackendError("aborted", "Herdr connection cancelled.", "not-submitted");
	const listeners = new Set<(event: unknown) => void>();
	const connections = new Map<Socket, (error: Error) => void>();
	let sequence = 0;
	let closed = false;
	let subscribed = false;
	const fail = () => {
		if (closed) return;
		closed = true;
		signal.removeEventListener("abort", fail);
		const error = new CollaborationBackendError(
			"connection_closed",
			"Herdr event connection ended; no input is replayed.",
		);
		for (const [socket, reject] of connections) {
			reject(error);
			socket.destroy();
		}
		connections.clear();
		dispatchHerdrChannelEvent(listeners, { error: { code: "connection_closed" } });
		listeners.clear();
	};
	signal.addEventListener("abort", fail, { once: true });
	// Validate reachability before admitting a handle. No request or input is submitted here.
	const probe = connect(path);
	try {
		await new Promise<void>((resolve, reject) => {
			connections.set(probe, reject);
			probe.once("connect", resolve);
			probe.once("error", reject);
		});
	} catch {
		fail();
		throw new CollaborationBackendError(
			"connection_closed",
			"Herdr connection failed before submission.",
			"not-submitted",
		);
	} finally {
		connections.delete(probe);
		probe.destroy();
	}
	return {
		request(method, params) {
			if (closed || connections.size >= 32)
				return Promise.reject(
					new CollaborationBackendError("connection_closed", "Herdr event channel is unavailable."),
				);
			const streaming = method === "events.subscribe";
			if (streaming && subscribed)
				return Promise.reject(
					new CollaborationBackendError(
						"duplicate_subscription",
						"Herdr event subscription is already owned.",
						"not-submitted",
					),
				);
			let encoded: string;
			const id = `pi-${++sequence}`;
			try {
				encoded = `${JSON.stringify({ id, method, params })}\n`;
			} catch {
				return Promise.reject(
					new CollaborationBackendError("invalid_request", "Invalid Herdr request payload.", "not-submitted"),
				);
			}
			if (Buffer.byteLength(encoded) > 1024 * 1024)
				return Promise.reject(
					new CollaborationBackendError(
						"invalid_request",
						"Herdr request exceeds its wire bound.",
						"not-submitted",
					),
				);
			if (streaming) subscribed = true;
			return new Promise((resolve, reject) => {
				const socket = connect(path);
				connections.set(socket, reject);
				let acknowledged = false;
				let completed = false;
				let buffer = "";
				const finish = () => {
					completed = true;
					connections.delete(socket);
					socket.destroy();
				};
				socket.setEncoding("utf8");
				socket.once("connect", () => {
					if (closed) return finish();
					socket.write(encoded);
				});
				socket.on("error", () => {
					if (!completed) fail();
				});
				socket.on("close", () => {
					if (!completed) fail();
				});
				socket.on("data", (chunk: string) => {
					buffer += chunk;
					if (Buffer.byteLength(buffer) > 1024 * 1024) return fail();
					let newline = buffer.indexOf("\n");
					while (newline >= 0) {
						const line = buffer.slice(0, newline);
						buffer = buffer.slice(newline + 1);
						let value: unknown;
						try {
							value = JSON.parse(line);
						} catch {
							return fail();
						}
						if (!isRecordObject(value)) return fail();
						if (!acknowledged) {
							if (value.id !== id) return fail();
							if (value.error) {
								reject(herdrServerError(value.error, "event-channel request"));
								finish();
								return;
							}
							acknowledged = true;
							resolve(value.result);
							if (!streaming) {
								finish();
								return;
							}
						} else if (streaming && value.event) {
							dispatchHerdrChannelEvent(listeners, value);
						} else return fail();
						newline = buffer.indexOf("\n");
					}
				});
			});
		},
		onEvent(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		close: fail,
	};
}
