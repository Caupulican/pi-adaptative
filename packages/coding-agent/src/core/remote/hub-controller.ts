/**
 * A session's hub: the machines the owner let join, shown as bots with a remote mark. It owns what survives a restart (where it
 * listens, who may join, each machine's chat log) and nothing about how a message is answered: the machine does that.
 * One root session per agent directory hosts it (`host-lock.ts`); the others do not bind the port, read the hosting
 * session's records for status, and take the hub over when that session lets it go. It also owns the session's remote
 * work placement (`remote-jobs.ts`): the hosting session's hub carries the job frames of its joined machines.
 */

import { join } from "node:path";
import type { AssistantMessage, UserMessage } from "@caupulican/pi-ai";
import { createEmptyUsage } from "@caupulican/pi-ai/usage";
import { harnessLog } from "../../kernel/harness-log.ts";
import type { AgentMessage } from "../../kernel/index.ts";
import { stampSessionMessageEntryId } from "../../kernel/message-revision.ts";
import { warmHostIdentity } from "../../kernel/reliability/host-identity.ts";
import { SYSTEM_TIMER_PORT, type TimerPort } from "../../kernel/timer-port.ts";
import { withHostFileWrite } from "../../utils/host-write-transition.ts";
import { hostTransitionsFile } from "../agent-paths.ts";
import type { ManagedLaneView } from "../delegation/managed-lane-views.ts";
import {
	type BotTeamChange,
	type PersistentBotTeamStore,
	RESERVED_BOT_CREATOR_IDS,
} from "../delegation/persistent-bot-team-store.ts";
import { isFileLockContentionError, writeFileAtomicSync } from "../util/atomic-file.ts";
import { type HostLock, type LinkHostOwner, linkHostOwner, takeHostLock, watchHostLockRelease } from "./host-lock.ts";
import { RemoteHub } from "./hub.ts";
import { JobTransport } from "./job-transport.ts";
import { type HubMachineLinkState, hubMachinesFor, provideLinkContext } from "./link-context.ts";
import { MachineChatLog, machineMessageReplyId } from "./machine-chat-log.ts";
import {
	type HubConfig,
	type HubMachineRecord,
	inviteHubMachine,
	listHubMachines,
	loadIdentity,
	type MachineIdentity,
	readHubConfig,
	revokeHubMachine,
} from "./registry.ts";
import { type RemoteJobPorts, RemoteJobs, type RemoteRosterWords } from "./remote-jobs.ts";
import { SEALED_FEATURE } from "./session-keys.ts";

const DEFAULT_PORT = 7788;
const DEFAULT_HOST = "127.0.0.1";

export interface RemoteHubControllerDeps {
	readonly agentDir: string;
	readonly getStore: () => PersistentBotTeamStore;
	readonly timers?: TimerPort;
	/** A desktop changing the saved listener updates whether the daemon has away work to keep. */
	readonly onConfigChanged?: () => void;
	/** The session's worker ports for remote work placement; absent, this session neither places nor runs jobs. */
	readonly jobs?: RemoteJobPorts;
}

export class RemoteHubController {
	private readonly deps: RemoteHubControllerDeps;
	private hub: RemoteHub | undefined;
	private listeningOn: { host: string; port: number } | undefined;
	private readonly identity: MachineIdentity;
	private readonly chats: MachineChatLog;
	private readonly listeners = new Set<(change: BotTeamChange) => void>();
	private readonly pendingPreviews = new Set<string>();
	private readonly previewFailures = new Set<string>();
	private readonly timers: TimerPort;
	private previewTimer: unknown;
	private stopped = false;
	private starting?: Promise<string | undefined>;
	private reconfiguring?: Promise<unknown>;
	private endAwayWait?: () => void;
	private upSubtree: () => readonly string[] = () => [];
	private hostLock: HostLock | undefined;
	private stopWatchingHost: (() => void) | undefined;
	private transport: JobTransport | undefined;
	/** Withdraws this controller's link context when the session closes (see `provideLinkContext`). */
	private readonly withdrawLinkContext?: () => void;
	/** The session's remote work placement, when it has worker ports. */
	readonly jobs: RemoteJobs | undefined;

	constructor(deps: RemoteHubControllerDeps) {
		this.deps = deps;
		this.timers = deps.timers ?? SYSTEM_TIMER_PORT;
		this.identity = loadIdentity(deps.agentDir);
		this.chats = new MachineChatLog(deps.agentDir);
		this.jobs = deps.jobs
			? new RemoteJobs(
					deps.agentDir,
					() => this.identity,
					{ ...deps.jobs, timers: deps.jobs.timers ?? this.timers },
					() => this.notify("all"),
				)
			: undefined;
		if (!deps.jobs?.placementOnly)
			this.withdrawLinkContext = provideLinkContext(deps.agentDir, {
				subtree: () => this.reachableIds(),
				depth: () => this.chainDepth(),
			});
	}

	get machineName(): string {
		return this.identity.name;
	}

	get agentDir(): string {
		return this.deps.agentDir;
	}

	/**
	 * Starts listening when the owner turned the hub on earlier; a port that cannot be had is reported, not thrown. When
	 * another session on this agent directory hosts the hub, this one does not bind and says nothing: `/remote status`
	 * names the hosting session, and this session takes the hub over when that one lets it go.
	 */
	start(): Promise<string | undefined> {
		if (this.stopped || this.hub || this.reconfiguring) return Promise.resolve(undefined);
		this.starting ??= this.startConfigured().finally(() => {
			this.starting = undefined;
		});
		return this.starting;
	}

	private async startConfigured(): Promise<string | undefined> {
		if (this.deps.jobs?.placementOnly) {
			if (RemoteJobs.linked(this.deps.agentDir)) this.jobs?.start();
			return undefined;
		}
		for (const machine of listHubMachines(this.deps.agentDir)) if (!machine.revoked) this.queuePreview(machine.name);
		const config = readHubConfig(this.deps.agentDir);
		// Placement and the job runner start only on a machine the owner linked (a hub on, a hub joined).
		if (config?.enabled || RemoteJobs.linked(this.deps.agentDir)) this.jobs?.start();
		// A hub the owner never turned on has nothing to host and nothing to wait for: no lock, no watch, no OS lookup.
		if (!config?.enabled) return undefined;
		try {
			await this.resumeSaved(true, config);
			return undefined;
		} catch (error) {
			const where = config ? ` on ${config.host}:${config.port}` : "";
			return `The hub could not listen${where} (${error instanceof Error ? error.message : "unknown error"}).`;
		}
	}

	/** Ends the session's hub and its job layer (the session is closing). */
	async stop(): Promise<void> {
		this.stopped = true;
		this.endAwayWait?.();
		if (this.previewTimer !== undefined) this.timers.clearTimeout(this.previewTimer);
		this.previewTimer = undefined;
		this.pendingPreviews.clear();
		this.previewFailures.clear();
		this.listeners.clear();
		if (this.reconfiguring) await this.reconfiguring.catch(() => {});
		if (this.starting) await this.starting;
		const closing = this.closeListening();
		this.jobs?.dispose();
		this.withdrawLinkContext?.();
		await closing;
	}

	/**
	 * Stops hosting the hub and lets the host go. The job layer stays: a machine still joined to a hub keeps its running jobs
	 * until they end, and its runner follows the link (`refreshLink`).
	 */
	private closeListening(): Promise<void> {
		this.stopWatchingHost?.();
		this.stopWatchingHost = undefined;
		// closeHub stops accepting and publishes disconnection synchronously, before another host takes the lease.
		const closing = this.closeHub();
		this.hostLock?.release();
		this.hostLock = undefined;
		return closing;
	}

	private async closeHub(): Promise<void> {
		await this.hub?.close();
		this.hub = undefined;
		this.listeningOn = undefined;
		this.transport?.dispose();
		this.transport = undefined;
	}

	/** Holds the link host for this agent directory (keeping a hold this session already has); false when another does. */
	private takeHost(away = false): boolean {
		if (this.hostLock?.stillHeld()) return true;
		this.hostLock = undefined;
		const taken = takeHostLock(this.deps.agentDir, undefined, away);
		if (!taken.held) return false;
		this.hostLock = taken.lock;
		this.stopWatchingHost?.();
		this.stopWatchingHost = undefined;
		return true;
	}

	/** Waits, by watching the lock file, for the hosting session to let the hub go, then starts it here. */
	private watchHost(): void {
		if (this.stopWatchingHost) return;
		this.stopWatchingHost = watchHostLockRelease(this.deps.agentDir, () => {
			if (this.hub) return;
			void this.start().then((problem) => {
				if (problem)
					harnessLog.warn("link", "taking over the hub from a session that let it go failed", { problem });
			});
		});
	}

	/** The other session hosting the hub here, when this one does not. */
	private hostedElsewhere(): LinkHostOwner | undefined {
		return this.hub || this.hostLock?.stillHeld() ? undefined : linkHostOwner(this.deps.agentDir);
	}

	/** The machines the hosting session has joined right now, by name, when that session is another one. */
	private hostedMachines(): Map<string, HubMachineLinkState> {
		if (!this.hostedElsewhere()) return new Map();
		return new Map(
			Object.values(hubMachinesFor(this.deps.agentDir))
				.filter((machine) => machine.connected)
				.map((machine) => [machine.name, machine]),
		);
	}

	private chainDepth(): number {
		if (this.hub) return this.hub.chainDepth();
		const depths = [...this.hostedMachines().values()].map((machine) => machine.depth);
		return depths.length === 0 ? 0 : 1 + Math.max(...depths);
	}

	/** Reports the ids of this machine's own joiners to a hub it joined, so that hub can refuse a loop. */
	setUpSubtree(read: () => readonly string[]): void {
		this.upSubtree = read;
	}

	/** The ids of the machines joined here and theirs (the hosting session's, when it is another one). */
	reachableIds(): string[] {
		if (this.hub) return this.hub.reachableIds();
		if (!this.hostedElsewhere()) return [];
		return Object.entries(hubMachinesFor(this.deps.agentDir)).flatMap(([machineId, machine]) =>
			machine.connected ? [machineId, ...machine.subtree] : [],
		);
	}

	/** A desktop waits for the holder to release. The daemon retries on its renewal only while the desktop is away. */
	async resumeSaved(waitForRelease: boolean, saved: HubConfig): Promise<void> {
		if (this.stopped || (this.listeningOn?.host === saved.host && this.listeningOn.port === saved.port)) return;
		if (this.hub) await this.closeHub();
		await warmHostIdentity();
		if (this.stopped) return;
		// Subscribe before inspecting the lock so a simultaneous desktop/daemon handback cannot be missed.
		if (waitForRelease) this.watchHost();
		if (!this.takeHost(!waitForRelease)) return;
		// A previous holder may have changed or disabled the address since the first read.
		const config = readHubConfig(this.deps.agentDir);
		if (!config?.enabled) {
			await this.closeListening();
			return;
		}
		await this.bind(config.host, config.port);
	}

	/** A desktop command issued during handback waits for the daemon's renewal, bounded even if its process stalls. */
	private async waitForAwayRelease(): Promise<void> {
		if (this.stopped || !this.hostedElsewhere()?.away) return;
		await new Promise<void>((resolve) => {
			const done = () => {
				this.endAwayWait = undefined;
				close();
				this.timers.clearTimeout(timeout);
				resolve();
			};
			const timeout = this.timers.setTimeout(done, 30_000);
			const close = watchHostLockRelease(this.deps.agentDir, done);
			this.endAwayWait = done;
			if (!this.hostedElsewhere()?.away) done();
		});
	}

	/** Keep concurrent owner changes in order and let teardown join a bind already in flight. */
	private configure<T>(change: () => Promise<T>): Promise<T> {
		const previous = this.reconfiguring ?? this.starting;
		const changed = previous ? previous.then(change, change) : change();
		this.reconfiguring = changed;
		return changed.finally(() => {
			if (this.reconfiguring === changed) this.reconfiguring = undefined;
		});
	}

	listen(host = DEFAULT_HOST, port = DEFAULT_PORT): Promise<number> {
		return this.configure(() => this.configureListener(host, port));
	}

	private async configureListener(host: string, port: number): Promise<number> {
		await this.closeHub();
		await warmHostIdentity();
		await this.waitForAwayRelease();
		if (this.stopped || !this.takeHost())
			throw new Error(hostedElsewhereText(linkHostOwner(this.deps.agentDir), "listen there"));
		const bound = await this.bind(host, port);
		this.writeConfig({ host, port: bound, enabled: true });
		this.deps.onConfigChanged?.();
		return bound;
	}

	private async bind(host: string, port: number): Promise<number> {
		this.jobs?.start();
		const transport = new JobTransport({
			agentDir: this.deps.agentDir,
			selfId: this.identity.machineId,
			onFleetChange: () => this.jobs?.machines.notify(),
		});
		this.transport = transport;
		const hub = new RemoteHub({
			agentDir: this.deps.agentDir,
			identity: this.identity,
			upSubtree: () => this.upSubtree(),
			peers: transport,
			events: {
				reply: (machine, id, text, final, machineId) => {
					this.received(machine, id, text, final, machineId, transport);
				},
				presence: (machine) => this.notify([machine]),
			},
		});
		let bound: number;
		try {
			bound = await hub.listen(host, port);
		} catch (error) {
			// A hub that cannot bind hosts nothing: the next session to start may host it.
			this.hostLock?.release();
			this.hostLock = undefined;
			transport.dispose();
			this.transport = undefined;
			throw error;
		}
		harnessLog.info("link", "the hub is listening", { host, port: bound });
		this.hub = hub;
		this.listeningOn = { host, port: bound };
		return bound;
	}

	stopListening(): Promise<void> {
		return this.configure(() => this.disableListener());
	}

	private async disableListener(): Promise<void> {
		await this.waitForAwayRelease();
		if (this.stopped) return;
		// Disable under the same lease as bind, before waking a desktop that may be waiting on the saved address.
		const config = readHubConfig(this.deps.agentDir);
		if (config) {
			if (!this.takeHost()) throw new Error(hostedElsewhereText(this.hostedElsewhere(), "stop it there"));
			this.writeConfig({ ...config, enabled: false });
			this.deps.onConfigChanged?.();
		}
		await this.closeListening();
		// Turning the hub off unlinks the machine only when nothing else links it; a running job keeps the runner until it ends.
		this.jobs?.refreshLink();
	}

	status(): {
		name: string;
		listening?: { host: string; port: number };
		/** The other session on this agent directory that hosts the hub. */
		hostedBy?: LinkHostOwner;
		machines: ReturnType<RemoteHubController["list"]>;
	} {
		const hostedBy = this.listeningOn ? undefined : this.hostedElsewhere();
		return {
			name: this.identity.name,
			...(this.listeningOn ? { listening: this.listeningOn } : {}),
			...(hostedBy ? { hostedBy } : {}),
			machines: this.list(),
		};
	}

	list(): { name: string; connected: boolean; sealed: boolean; revoked: boolean; createdAt: string }[] {
		const hosted = this.hub ? undefined : this.hostedMachines();
		return listHubMachines(this.deps.agentDir).map((machine) => {
			const elsewhere = hosted?.get(machine.name);
			return {
				name: machine.name,
				connected: this.hub ? this.hub.isConnected(machine.name) : elsewhere !== undefined,
				sealed: this.hub ? this.hub.isSealed(machine.name) : elsewhere?.features.includes(SEALED_FEATURE) === true,
				revoked: machine.revoked === true,
				createdAt: machine.createdAt,
			};
		});
	}

	isRemote(agentId: string): boolean {
		return this.deps.getStore().getBot(agentId)?.remote === true;
	}

	isOnline(agentId: string): boolean {
		return this.hub ? this.hub.isConnected(agentId) : this.hostedMachines().has(agentId);
	}

	/** A joined machine's roster row from facts: connected or not, the jobs placed there, its room. */
	rosterWords(agentId: string): RemoteRosterWords {
		const online = this.isOnline(agentId);
		return this.jobs?.rosterWords(agentId, online) ?? { state: online ? "idle" : "offline" };
	}

	/** A worker row of a job placed on another machine, in plain words; any other row as it is. */
	describeLane(view: ManagedLaneView): ManagedLaneView {
		return this.jobs?.describeLane(view) ?? view;
	}

	/** Lets a machine join as a bot named `name`; the token goes to the owner once, to carry to that machine. */
	add(name: string): { token: string; address: string } {
		// Refused before anything is written: a machine record without its bot would be a machine that can never join.
		if (RESERVED_BOT_CREATOR_IDS.has(name.toLowerCase()))
			throw new Error(
				`"${name}" is reserved: it names who creates a bot (the orchestrator or the owner), so no machine can take it. Use another name, for example ${name}-box: /remote add ${name}-box`,
			);
		if (this.deps.getStore().getBot(name)) throw new Error(`A bot already uses the name ${name}.`);
		const token = inviteHubMachine(this.deps.agentDir, this.identity.name, name);
		if (!token) throw new Error("The machine invitation could not be issued.");
		this.deps.getStore().upsertBot({
			agentId: name,
			displayName: name,
			provider: "link",
			modelId: "remote",
			description: `Machine ${name}, joined to ${this.identity.name}`,
			remote: true,
			createdBy: "owner",
		});
		const host =
			this.listeningOn?.host === DEFAULT_HOST || !this.listeningOn
				? "<this-machine-address>"
				: this.listeningOn.host;
		return {
			token,
			address: `${host}:${this.listeningOn?.port ?? readPort(readHubConfig(this.deps.agentDir))}`,
		};
	}

	/** Cuts a machine off and retires its bot; its chat log stays. */
	revoke(name: string): boolean {
		const record = revokeHubMachine(this.deps.agentDir, name);
		if (!record) return false;
		this.hub?.disconnect(name);
		this.deps.getStore().retireBot(name);
		// A revoke is not a lost link: the machine's jobs end now instead of waiting out the offline hold.
		if (record.machineId) this.jobs?.client.revokeMachine(record.machineId);
		return true;
	}

	/**
	 * Gives a joined machine a new secret and cuts its connection; it joins again with the new token. Its install id is
	 * kept, so its jobs survive. The token goes to the owner once.
	 */
	rotate(name: string): { token: string } | undefined {
		const token = inviteHubMachine(this.deps.agentDir, this.identity.name, name, true);
		if (!token) return undefined;
		this.hub?.disconnect(name);
		harnessLog.info("link", "a joined machine's secret was rotated", { machine: name });
		return { token };
	}

	private requireHub(name: string): RemoteHub {
		if (this.hub) return this.hub;
		const elsewhere = this.hostedElsewhere();
		throw new Error(
			elsewhere
				? hostedElsewhereText(elsewhere, `message ${name} from there`)
				: "This session is not a hub: turn it on with /remote listen.",
		);
	}

	/** Sends the owner's own words to a joined machine; its answer arrives into the machine's chat, live where it is open. */
	send(name: string, text: string): string {
		const id = this.requireHub(name).send(name, text);
		harnessLog.debug("link", "a message was sent to a machine", { machine: name, chars: text.length });
		this.chats.append(name, { at: this.timers.now(), from: "hub", text, id });
		return id;
	}

	/**
	 * Asks a joined machine on behalf of the orchestrator: a conversation turn that is a lane (`RemoteJobClient.ask`), so
	 * the answer, or the machine going silent, offline or revoked, ends the lane and reaches the asking session through
	 * the one terminal notification every worker uses. Returns the turn's id; throws with the reason when it is refused.
	 */
	async ask(name: string, text: string): Promise<string> {
		const hub = this.requireHub(name);
		const machine = this.jobs?.machines.byName(name);
		// A session without worker ports places no lanes: the words still go, and the answer is chat only.
		if (!this.jobs || !machine) return this.send(name, text);
		const placed = await this.jobs.client.ask(machine, text, {}, (id) => {
			hub.send(name, text, id);
		});
		if (placed.kind === "refused") throw new Error(placed.reason);
		harnessLog.debug("link", "a conversation turn was placed on a machine", { machine: name, chars: text.length });
		this.chats.append(name, { at: this.timers.now(), from: "hub", text, id: placed.handle.jobId });
		return placed.handle.jobId;
	}

	/** The machine's chat, as the bot chat shows any bot's: the owner's words as user messages, the machine's as replies. */
	chat(name: string): AgentMessage[] {
		return this.chats.read(name).map((entry): AgentMessage => {
			if (entry.from === "hub") {
				const message: UserMessage = {
					role: "user",
					content: [{ type: "text", text: entry.text }],
					timestamp: entry.at,
				};
				return message;
			}
			const message: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: entry.text }],
				api: "link" as AssistantMessage["api"],
				provider: "link",
				model: name,
				usage: createEmptyUsage(),
				stopReason: "stop",
				timestamp: entry.at,
			};
			stampSessionMessageEntryId(message, machineMessageReplyId(entry));
			return message;
		});
	}

	/**
	 * A machine's answer: always chat. Only a final answer to a conversation turn the orchestrator placed ends that lane;
	 * an interim one (`final` false) leaves it open for the answer that follows.
	 */
	private received(
		machine: string,
		id: string,
		text: string,
		final: boolean | undefined,
		machineId: string,
		transport: JobTransport,
	): void {
		harnessLog.debug("link", "a machine answered", { machine, chars: text.length, interim: final === false });
		this.chats.append(machine, { at: this.timers.now(), from: "machine", text, id });
		if (final !== false) transport.completeAsk(machineId, id, text);
		this.notify([machine]);
		this.queuePreview(machine);
	}

	/** Roster notifications are in-process signals and do not mutate the shared bot store. */
	subscribe(listener: (change: BotTeamChange) => void): () => void {
		this.listeners.add(listener);
		return () => void this.listeners.delete(listener);
	}

	private notify(change: BotTeamChange): void {
		for (const listener of this.listeners) {
			try {
				listener(change);
			} catch {
				/* A roster observer cannot break the link. */
			}
		}
	}

	private queuePreview(machine: string): void {
		if (this.stopped) return;
		this.pendingPreviews.add(machine);
		this.flushPreviews();
	}

	private flushPreviews(): void {
		if (this.stopped) return;
		for (const machine of this.pendingPreviews) {
			try {
				this.deps.getStore().projectRemotePreview(machine, () => {
					if (!listHubMachines(this.deps.agentDir).some((entry) => entry.name === machine && !entry.revoked))
						return undefined;
					const reply = this.chats.latestMachineReply(machine);
					return reply ? { at: reply.at, text: reply.text, replyId: machineMessageReplyId(reply) } : undefined;
				});
				this.pendingPreviews.delete(machine);
				this.previewFailures.delete(machine);
			} catch (error) {
				if (!isFileLockContentionError(error)) {
					this.pendingPreviews.delete(machine);
					if (!this.previewFailures.has(machine)) {
						this.previewFailures.add(machine);
						harnessLog.warn("link", "a machine chat preview could not be projected", {
							machine,
							reason: error instanceof Error ? error.name : "unknown",
						});
					}
				}
				// Lock contention leaves the latest durable chat queued for the next bounded retry.
			}
		}
		if (this.pendingPreviews.size > 0 && this.previewTimer === undefined) {
			this.previewTimer = this.timers.setTimeout(() => {
				this.previewTimer = undefined;
				this.flushPreviews();
			}, 1_000);
		}
	}

	private writeConfig(config: HubConfig): void {
		const path = join(this.deps.agentDir, "remote", "hub.json");
		const content = `${JSON.stringify(config, null, 1)}\n`;
		withHostFileWrite(
			path,
			content,
			() => writeFileAtomicSync(path, content, { mode: 0o600 }),
			hostTransitionsFile(this.deps.agentDir),
		);
	}
}

function readPort(config: HubConfig | undefined): number {
	return config?.port ?? DEFAULT_PORT;
}

/** The plain words for a hub another session on this agent directory hosts. */
export function hostedElsewhereText(owner: LinkHostOwner | undefined, then: string): string {
	if (!owner) return "Another session on this machine is taking the hub; try again in a moment.";
	return `The hub for this agent directory runs in ${hostDescription(owner)}; ${then}.`;
}

/** The hosting session in the owner's words; one whose process cannot be checked is said to be so. */
export function hostDescription(owner: LinkHostOwner): string {
	if (owner.away) return `the away daemon (process ${owner.pid})`;
	if (owner.standing === "foreign") return "a session on another host";
	if (owner.standing === "unknown") return `a session whose process (${owner.pid}) could not be checked`;
	return `another session on this machine (process ${owner.pid})`;
}

export type { HubMachineRecord };
