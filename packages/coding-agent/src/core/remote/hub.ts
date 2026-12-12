/**
 * The listening side of the link: one session per agent directory hosts it (`host-lock.ts`). A machine joins under a
 * name the owner added here with a secret only the two of them hold; the hub tells the session when a machine arrives,
 * leaves or answers, and sends it messages. Joined machines are kept by the id their own install generated, so two
 * machines that share a hostname never take each other's place; the name is the label the owner gave.
 */

import { randomUUID } from "node:crypto";
import type { FSWatcher } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { harnessLog } from "../../kernel/harness-log.ts";
import { watchPath } from "../../utils/fs-watch.ts";
import type { JobFrame, LinkPeerListener } from "./job-protocol.ts";
import { type HubMachineLinkState, reportHubMachines } from "./link-context.ts";
import { offeredPairingSecret } from "./pairing.ts";
import {
	encodeFrame,
	hubFeatureProof,
	hubProof,
	isChatFrame,
	joinProof,
	LINK_PROTOCOL_VERSION,
	LineBuffer,
	type LinkFrame,
	type LinkInnerFrame,
	type LinkRefusal,
	MAX_LINK_DEPTH,
	MAX_MESSAGE_CHARS,
	newNonce,
	parseFrame,
	proofsMatch,
} from "./protocol.ts";
import {
	bindHubMachine,
	listHubMachines,
	loadLinkSettings,
	type MachineIdentity,
	readHubMachines,
} from "./registry.ts";
import { LINK_FEATURES, LinkFraming, negotiateFeatures, SEALED_FEATURE, SealedLink } from "./session-keys.ts";

const HANDSHAKE_MS = 10_000;
const PING_EVERY_MS = 20_000;
const SILENCE_MS = 60_000;
const MAX_QUEUED_BYTES = 1024 * 1024;

/** The hub rejected the frame before calling the socket write. */
export class RemotePreWriteError extends Error {
	override name = "RemotePreWriteError";
}

export interface RemoteHubEvents {
	/**
	 * A machine's answer to a message this hub sent; `machine` is its name, `id` the message's id. `final` is false for an
	 * interim answer; absent is final (a machine on a build without the field).
	 */
	reply(machine: string, id: string, text: string, final: boolean | undefined, machineId: string): void;
	/** A machine arrived (true) or left (false), by name. */
	presence(machine: string, connected: boolean): void;
}

interface Live {
	readonly socket: Socket;
	readonly machineId: string;
	/** The name the owner gave the machine here: its bot's id and its label. */
	readonly name: string;
	/** The secret the connection proved at its hello; a rotated record no longer admits this connection. */
	readonly secret: string;
	readonly subtree: readonly string[];
	readonly depth: number;
	readonly features: readonly string[];
	readonly framing: LinkFraming;
	lastSeen: number;
}

export class RemoteHub {
	private readonly agentDir: string;
	private readonly identity: MachineIdentity;
	private readonly events: RemoteHubEvents;
	private readonly onUp: () => readonly string[];
	private readonly peers: LinkPeerListener | undefined;
	private server: Server | undefined;
	/** Joined machines by install id. */
	private readonly live = new Map<string, Live>();
	private readonly handshakes = new Set<Socket>();
	private ticker: ReturnType<typeof setInterval> | undefined;
	private recordsWatcher: FSWatcher | undefined;

	/** `upSubtree` is what this machine reports to a hub it joined itself: its own joiners' ids, for loop detection. */
	constructor(options: {
		agentDir: string;
		identity: MachineIdentity;
		events: RemoteHubEvents;
		upSubtree?: () => readonly string[];
		/** The job layer: told of every joined machine and handed its capability and job frames. */
		peers?: LinkPeerListener;
	}) {
		this.agentDir = options.agentDir;
		this.identity = options.identity;
		this.events = options.events;
		this.onUp = options.upSubtree ?? (() => []);
		this.peers = options.peers;
	}

	listen(host: string, port: number): Promise<number> {
		return new Promise((resolve, reject) => {
			const server = createServer((socket) => this.accept(socket));
			server.once("error", reject);
			server.listen(port, host, () => {
				server.off("error", reject);
				server.on("error", () => {});
				this.server = server;
				this.ticker = setInterval(() => this.tick(), PING_EVERY_MS);
				this.ticker.unref();
				this.watchRecords();
				const address = server.address();
				this.report();
				resolve(typeof address === "object" && address ? address.port : port);
			});
		});
	}

	async close(): Promise<void> {
		if (this.ticker) clearInterval(this.ticker);
		this.ticker = undefined;
		this.recordsWatcher?.close();
		this.recordsWatcher = undefined;
		for (const socket of this.handshakes) socket.destroy();
		this.handshakes.clear();
		for (const machineId of this.live.keys()) this.replacePeer(machineId);
		const server = this.server;
		this.server = undefined;
		if (server) {
			this.report();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	}

	private byName(name: string): Live | undefined {
		for (const entry of this.live.values()) if (entry.name === name) return entry;
		return undefined;
	}

	isConnected(name: string): boolean {
		return this.byName(name) !== undefined;
	}

	/** Whether the link to a joined machine is sealed. */
	isSealed(name: string): boolean {
		return this.byName(name)?.framing.isSealed === true;
	}

	connected(): string[] {
		return [...this.live.values()].map((entry) => entry.name);
	}

	/** The ids of the machines joined here, with theirs, for a hub above this one to check for a loop. */
	reachableIds(): string[] {
		return [...this.live.values()].flatMap((entry) => [entry.machineId, ...entry.subtree]);
	}

	/** How many hubs deep the chain below this one goes: 0 with no machine joined. */
	chainDepth(): number {
		return this.live.size === 0 ? 0 : 1 + Math.max(...[...this.live.values()].map((entry) => entry.depth));
	}

	/**
	 * Sends one message to a joined machine and returns its id; throws when the machine is not here. `id` names the
	 * message when the caller keeps a record under it, so the machine's reply carries the same id back.
	 */
	send(name: string, text: string, id: string = randomUUID()): string {
		const entry = this.byName(name);
		if (!entry || entry.socket.destroyed || !entry.socket.writable)
			throw new RemotePreWriteError(`${name} is not connected.`);
		if (text.length === 0 || text.length > MAX_MESSAGE_CHARS)
			throw new RemotePreWriteError(`A message to ${name} is 1 to ${MAX_MESSAGE_CHARS} characters.`);
		if (entry.socket.writableLength > MAX_QUEUED_BYTES)
			throw new RemotePreWriteError(`${name} is not keeping up; try again later.`);
		if (!this.write(entry, { t: "msg", id, text }))
			throw new RemotePreWriteError(
				`The message to ${name} is too long for the link once encoded; send it in parts.`,
			);
		return id;
	}

	/** Cuts a machine's connection now (a revoke). */
	disconnect(name: string): void {
		this.byName(name)?.socket.destroy();
	}

	/**
	 * Cuts every joined machine whose record no longer admits its connection: removed, revoked, bound to another install,
	 * or given a new secret (a rotate). The hosting session holds the connections, and the owner may change the record from
	 * any session, so this runs on every change to `machines.json` and on each tick (the backstop for a watch that could
	 * not start).
	 */
	private cutUnadmitted(): void {
		// An unreadable records file is unknown, not empty: the connections stay until it can be read.
		const records = readHubMachines(this.agentDir);
		if (records === undefined) return;
		for (const entry of [...this.live.values()]) {
			const record = records.find((machine) => machine.name === entry.name);
			if (
				!record ||
				record.revoked ||
				record.secret !== entry.secret ||
				(record.machineId !== undefined && record.machineId !== entry.machineId)
			)
				entry.socket.destroy();
		}
	}

	private watchRecords(): void {
		try {
			const watcher = watchPath(join(this.agentDir, "remote"), { persistent: false }, (_event, filename) => {
				if (this.recordsWatcher !== watcher || (filename !== null && filename.toString() !== "machines.json"))
					return;
				this.cutUnadmitted();
			});
			this.recordsWatcher = watcher;
			watcher.on("error", () => {
				if (this.recordsWatcher !== watcher) return;
				this.recordsWatcher = undefined;
				watcher.close();
			});
		} catch (error) {
			harnessLog.warn(
				"link",
				"the hub cannot watch its machine records; a revoke from another session cuts at reconnect",
				{
					reason: error instanceof Error ? error.name : "unknown",
				},
			);
		}
	}

	/** Writes one frame the way the link to `entry` was negotiated; false when it would pass the frame bound. */
	private write(entry: Live, frame: LinkInnerFrame): boolean {
		const line = entry.framing.encode(frame);
		if (line === undefined) return false;
		entry.socket.write(line);
		return true;
	}

	/** Writes a capability or job frame to the joined machine with this install id; false when it is not here or not carried. */
	private sendJobFrame(machineId: string, socket: Socket, frame: JobFrame): boolean {
		const entry = this.live.get(machineId);
		if (!entry || entry.socket !== socket || socket.destroyed || socket.writableLength > MAX_QUEUED_BYTES)
			return false;
		return this.write(entry, frame);
	}

	private tick(): void {
		const now = Date.now();
		this.cutUnadmitted();
		for (const entry of this.live.values()) {
			if (now - entry.lastSeen > SILENCE_MS) entry.socket.destroy();
			else this.write(entry, { t: "ping" });
		}
	}

	private accept(socket: Socket): void {
		this.handshakes.add(socket);
		socket.setEncoding("utf8");
		socket.setNoDelay(true);
		const lines = new LineBuffer();
		const nonce = newNonce();
		let entry: Live | undefined;
		const timer = setTimeout(() => {
			if (!entry) socket.destroy();
		}, HANDSHAKE_MS);
		const refuse = (reason: LinkRefusal, machine?: string): void => {
			harnessLog.warn("link", "a machine was refused", { reason, machine });
			socket.end(encodeFrame({ t: "refuse", reason }));
		};
		socket.on("error", () => {});
		socket.on("close", () => {
			this.handshakes.delete(socket);
			clearTimeout(timer);
			if (entry !== undefined && this.live.get(entry.machineId)?.socket === socket) {
				this.live.delete(entry.machineId);
				this.report();
				this.events.presence(entry.name, false);
				this.peers?.down(entry.machineId);
			}
		});
		socket.write(
			encodeFrame({
				t: "challenge",
				proto: LINK_PROTOCOL_VERSION,
				nonce,
				hubId: this.identity.machineId,
				hubName: this.identity.name,
				features: LINK_FEATURES,
			}),
		);
		socket.on("data", (chunk: string) => {
			if (socket.destroyed) return;
			const received = lines.push(chunk);
			if (!received) {
				socket.destroy();
				return;
			}
			for (const line of received) {
				const frame = parseFrame(line);
				if (!entry) {
					if (frame?.t !== "hello") return refuse("protocol");
					const joined = this.handshake(frame, nonce, socket);
					if (typeof joined === "string") return refuse(joined, frame.name);
					entry = joined;
					clearTimeout(timer);
					this.handshakes.delete(socket);
					this.admit(joined);
					continue;
				}
				if (this.live.get(entry.machineId)?.socket !== socket) return;
				const inner = frame ? entry.framing.decode(frame) : "inner";
				if (typeof inner === "string") {
					// Category and label only: nothing of the frame, the keys or the secret is logged.
					harnessLog.warn("link", "a frame from a joined machine was refused; the connection was closed", {
						machine: entry.name,
						reason: inner,
						sealed: entry.framing.isSealed,
					});
					socket.destroy();
					return;
				}
				entry.lastSeen = Date.now();
				if (!isChatFrame(inner)) this.peers?.receive(entry.machineId, inner);
				else if (inner.t === "reply")
					this.events.reply(entry.name, inner.id, inner.text, inner.final, entry.machineId);
				else if (inner.t === "ping") this.write(entry, { t: "pong" });
			}
		});
	}

	/** The joined machine's entry once the hello proves the secret and passes the loop and binding checks; otherwise why not. */
	private handshake(hello: Extract<LinkFrame, { t: "hello" }>, nonce: string, socket: Socket): Live | LinkRefusal {
		const record = listHubMachines(this.agentDir).find((machine) => machine.name === hello.name);
		if (!record) return "unknown_machine";
		if (record.pairing && record.pairing.expiresAt <= Date.now()) return "invitation_expired";
		const secret = record.pairing
			? offeredPairingSecret(record.secret, record.pairing, hello.pairingKey ?? "")
			: record.secret;
		if (!secret) return "bad_proof";
		const expected = joinProof(secret, nonce, hello.machineId, hello.name, hello.nonce);
		if (!proofsMatch(expected, hello.proof)) return "bad_proof";
		if (record.revoked) return "revoked";
		if (record.machineId !== undefined && record.machineId !== hello.machineId) return "machine_changed";
		if (hello.machineId === this.identity.machineId || hello.subtree.includes(this.identity.machineId))
			return "would_loop";
		if (hello.depth + 1 > MAX_LINK_DEPTH) return "too_deep";
		const active = hello.features ? negotiateFeatures(LINK_FEATURES, hello.features) : [];
		const sealed = active.includes(SEALED_FEATURE);
		// "protocol" is a refusal every build can read, so a machine on an older build still says why.
		if (!sealed && (record.requireSealed || record.pairing || loadLinkSettings(this.agentDir).requireSealed))
			return "protocol";
		try {
			const refusal = bindHubMachine(this.agentDir, record, hello.machineId, secret);
			if (refusal) return refusal;
		} catch {
			return "registry_unavailable";
		}
		socket.write(
			encodeFrame(
				hello.features
					? {
							t: "welcome",
							proof: hubFeatureProof(secret, hello.nonce, this.identity.machineId, active),
							features: active,
						}
					: { t: "welcome", proof: hubProof(secret, hello.nonce, this.identity.machineId) },
			),
		);
		const framing = new LinkFraming(
			sealed
				? new SealedLink(
						{
							secret,
							hubNonce: nonce,
							joinerNonce: hello.nonce,
							hubId: this.identity.machineId,
							machineId: hello.machineId,
							hubFeatures: LINK_FEATURES,
							joinerFeatures: hello.features ?? [],
						},
						"hub",
					)
				: undefined,
			active,
		);
		return {
			socket,
			machineId: hello.machineId,
			name: record.name,
			secret,
			subtree: hello.subtree,
			depth: hello.depth,
			features: active,
			framing,
			lastSeen: Date.now(),
		};
	}

	/** Revoke the old socket before destroying it. Its close must not report a replacement as gone. */
	private replacePeer(machineId: string, next?: Live): void {
		const previous = this.live.get(machineId);
		if (next) this.live.set(machineId, next);
		else this.live.delete(machineId);
		if (!previous) return;
		previous.socket.destroy();
		this.peers?.down(machineId);
	}

	private admit(entry: Live): void {
		harnessLog.info("link", "a machine joined this hub", {
			machine: entry.name,
			depth: entry.depth,
			sealed: entry.framing.isSealed,
		});
		this.replacePeer(entry.machineId, entry);
		this.report();
		this.events.presence(entry.name, true);
		const { machineId, socket } = entry;
		this.peers?.up({
			machineId,
			name: entry.name,
			role: "joiner",
			features: entry.features,
			send: (frame) => this.sendJobFrame(machineId, socket, frame),
		});
	}

	/** Writes the joined machines, by install id, where the owner's status and other sessions read them. */
	private report(): void {
		const machines: Record<string, HubMachineLinkState> = {};
		for (const entry of this.live.values())
			machines[entry.machineId] = {
				name: entry.name,
				connected: true,
				features: entry.features,
				subtree: entry.subtree,
				depth: entry.depth,
			};
		reportHubMachines(this.agentDir, machines);
	}

	/** What this hub reports upward: the ids of its joiners (see the constructor). */
	upSubtree(): readonly string[] {
		return [...this.onUp(), ...this.reachableIds()];
	}
}
