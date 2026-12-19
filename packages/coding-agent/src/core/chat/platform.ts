/** Same-machine endpoint selection and the lifetime of the broker's OS resource. */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { release } from "node:os";
import { win32 } from "node:path";
import type { Duplex } from "node:stream";
import { BROKER_PROBE_TIMEOUT_MS } from "../../kernel/chat-constants.ts";
import { isMissingFileError } from "../../kernel/storage/atomic-file.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { isNonNullObject } from "../util/value-guards.ts";
import { getChatStatePaths } from "./state.ts";

export type ChatPlatformInfo = {
	platform: NodeJS.Platform;
	isWsl: boolean;
	localMeshSupported: boolean;
	socketPath?: string;
	note?: string;
};

export function getChatPlatformInfo(stateRoot: string): ChatPlatformInfo {
	const platform = process.platform;
	if (platform === "win32") {
		// The pipe namespace is flat. Keep paths out of it and separate independent state roots.
		const key = sha256Hex(win32.resolve(stateRoot).toLowerCase()).slice(0, 32);
		return { platform, isWsl: false, localMeshSupported: true, socketPath: `\\\\.\\pipe\\pi-chat-${key}` };
	}
	const lowered = release().toLowerCase();
	const isWsl = platform === "linux" && (lowered.includes("microsoft") || lowered.includes("wsl"));
	if (platform === "linux" || platform === "darwin") {
		return {
			platform,
			isWsl,
			localMeshSupported: true,
			socketPath: getChatStatePaths(stateRoot).socket,
			note: isWsl
				? "Running as Linux inside WSL; native Windows Pi instances cannot join this Unix socket."
				: undefined,
		};
	}
	return {
		platform,
		isWsl,
		localMeshSupported: false,
		note: `The local mesh is not implemented for ${platform}.`,
	};
}

/**
 * A Unix socket lives under the private state directory. A Windows pipe is in a
 * machine-wide namespace. Both ends must prove they use this private state before
 * either sends a JSON frame. The two roles sign different challenges.
 */
export function openChatChannel(
	socket: Duplex,
	role: "broker" | "client",
	secret: string | undefined,
	ready: () => void,
): void {
	if (process.platform !== "win32") {
		ready();
		return;
	}
	if (!secret) {
		socket.destroy();
		return;
	}
	const challenge = randomBytes(32);
	const sign = (side: string, nonce: Buffer) =>
		createHmac("sha256", secret).update(`pi-chat-pipe-v1:${side}:`).update(nonce).digest();
	const expected = sign(role === "broker" ? "client" : "broker", challenge);
	const timer = setTimeout(() => socket.destroy(), BROKER_PROBE_TIMEOUT_MS);
	timer.unref?.();
	let answered = false;
	const release = () => {
		clearTimeout(timer);
		socket.off("readable", receive);
		socket.off("close", release);
	};
	function receive(): void {
		if (socket.destroyed) return;
		if (!answered) {
			const nonce: Buffer | null = socket.read(challenge.length);
			if (!nonce) return;
			if (nonce.length !== challenge.length) return void socket.destroy();
			answered = true;
			socket.write(sign(role, nonce));
		}
		const proof: Buffer | null = socket.read(expected.length);
		if (!proof) return;
		release();
		if (proof.length !== expected.length || !timingSafeEqual(expected, proof)) return void socket.destroy();
		ready();
		socket.resume();
	}
	socket.once("close", release);
	socket.on("readable", receive);
	socket.write(challenge);
}

export function socketIdentity(socketPath: string): string | undefined {
	// Named pipes have no inode or file to reclaim. Closing the last handle releases them.
	if (process.platform === "win32") return undefined;
	try {
		const stat = lstatSync(socketPath);
		if (!stat.isSocket()) return undefined;
		return `${stat.dev}:${stat.ino}`;
	} catch {
		return undefined;
	}
}

export function unlinkIfSameSocket(socketPath: string, identity?: string): void {
	if (!identity || socketIdentity(socketPath) !== identity) return;
	try {
		unlinkSync(socketPath);
	} catch (error) {
		if (!isMissingFileError(error)) throw error;
	}
}

/** True when something on the socket path answers (or is too slow to rule out): its path is never taken. */
function brokerResponds(socketPath: string): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		const probe = createConnection(socketPath);
		const done = (live: boolean) => {
			clearTimeout(timer);
			probe.destroy();
			resolve(live);
		};
		const timer = setTimeout(() => done(true), BROKER_PROBE_TIMEOUT_MS);
		timer.unref?.();
		probe.once("connect", () => done(true));
		probe.once("error", (error: NodeJS.ErrnoException) =>
			done(error.code !== "ECONNREFUSED" && error.code !== "ENOENT"),
		);
	});
}

/** No listener when a live broker already owns the path: this process then joins it as a client. */
export async function startChatBroker(
	socketPath: string,
	incoming: (socket: Socket) => void,
): Promise<Server | undefined> {
	// Only a socket proven dead is removed, and only the exact file that was probed: a broker that
	// bound the path in the meantime is a different file and is left alone.
	const observed = socketIdentity(socketPath);
	if (observed !== undefined) {
		if (await brokerResponds(socketPath)) return undefined;
		unlinkIfSameSocket(socketPath, observed);
	}
	const server = createServer(incoming);
	try {
		await new Promise<void>((resolve, reject) => {
			const onError = (error: Error) => {
				server.off("listening", onListening);
				reject(error);
			};
			const onListening = () => {
				server.off("error", onError);
				// The state directory is 0700, which is the boundary; the socket itself is owner-only too.
				try {
					if (process.platform !== "win32") chmodSync(socketPath, 0o600);
				} catch {
					// Some filesystems have no socket modes.
				}
				resolve();
			};
			server.once("error", onError);
			server.once("listening", onListening);
			server.listen(socketPath);
		});
	} catch (error) {
		// Another process bound the path first: it is the broker, and this one joins it.
		if (
			isNonNullObject(error) &&
			"code" in error &&
			(error.code === "EADDRINUSE" || (process.platform === "win32" && error.code === "EACCES"))
		) {
			return undefined;
		}
		throw error;
	}
	return server;
}
