/**
 * The release of a bot's session, once the bot was retired or left the session path: its workers ended for the owner's
 * reason (a loaded session's fleet and the jobs its home's other sessions placed, or a closed session's work under its host
 * lock), the watches its session armed dropped, and the messages waiting in its inbox refused; a loaded session is closed
 * once its workers ended. What a release could not finish stays owed and runs whole again after a backoff, the owner told
 * once, until it is done or the bot is back on the session path; what it told of the work left behind a symbolic link is
 * told once for the release however often it runs (`LinkedSessionNotices`). A release a process left owed when it ended
 * (it retired the bot, then ended before the release finished, or while a retry waited) is taken up by the next host that
 * opens the bots ({@link BotRelease.recoverOwed}): the bot's entry in the owed-release journal (`bot-owed-releases.ts`),
 * written when the release is prepared and removed when it is done, is the debt's durable mark, and what its home still
 * holds of what a release ends is the debt itself.
 */
import type { PersistentBotRecord, PersistentBotTeamStore } from "../delegation/persistent-bot-team-store.ts";
import { type FleetStop, OWNER_STOPPED_REASON, type WorkerStopOutcome } from "../delegation/worker-fleet-stop.ts";
import { interfaceText } from "../language/interface-text.ts";
import type { TimerPort } from "../util/timer-port.ts";
import { errorText } from "./bot-error-text.ts";
import { botFailureText } from "./bot-failure-words.ts";
import type { BotInboxItem } from "./bot-inbox.ts";
import { type LinkedSessionNotices, RELEASE_OPERATION } from "./bot-link-notices.ts";
import { BotOpenRetries } from "./bot-open-retry.ts";
import { clearOwedRelease, markOwedRelease, owedReleases } from "./bot-owed-releases.ts";
import { BotOwnerError } from "./bot-owner-error.ts";
import { settleReleasedMail } from "./bot-release-mail.ts";
import type { SavedBotSession } from "./bot-remote-view.ts";
import { closedBotWorkLeft, endClosedBotWork, endLoadedBotWork, readClosedBotSession } from "./bot-stop.ts";

/** What a release reads from the host of the bots' sessions. */
export interface BotReleasePorts {
	agentDir(): string;
	store(): Pick<PersistentBotTeamStore, "getBot" | "listRoutines" | "deleteRoutine">;
	/** The host's timers: the watches are dropped and the retries run on its clock. */
	timers(): TimerPort;
	/** Whether the host stopped: no release runs again after it. */
	stopped(): boolean;
	warn(message: string): void;
	/** What the owner was told of the work a release left behind a symbolic link, kept for the process. */
	readonly links: LinkedSessionNotices;
	/**
	 * The bot's session this process has loaded, with whether its work holds it loaded (`busy`: the idleness its idle close
	 * reads, so a release waits on what a close waits on); undefined when none is loaded here.
	 */
	loaded(agentId: string):
		| {
				readonly session: {
					readonly sessionId: string;
					readonly backgroundLanes: { cancelOwnFleet(stop: FleetStop): WorkerStopOutcome };
				};
				readonly busy: boolean;
		  }
		| undefined;
	/** A load or a close of the bot's session this process runs now (it holds the bot's lock), undefined when none. */
	settling(agentId: string): Promise<unknown> | undefined;
	/** The bot's own session as its home saved it, read through a linked pointer or session file; throws when its home does not read. */
	savedSessionOf(agentId: string): SavedBotSession | undefined;
	/**
	 * The bot's own session as the work of its closed session is ended from it: a linked pointer or session file is refused
	 * (`BotSessionLinkError`), since the end is written to the bundle of the session the file names.
	 */
	closedSessionOf(agentId: string): SavedBotSession | undefined;
	/** The messages waiting in the bot's inbox, oldest first. */
	waiting(agentId: string): readonly BotInboxItem[];
	/** Deliver a released mail's saved answer or refusal, retaining it when delivery can be retried. */
	settleMail(agentId: string, item: BotInboxItem, reason: string): Promise<boolean>;
	sessionBot(agentId: string): PersistentBotRecord | undefined;
	/** Whether the bot has a home of its own (a session of it ran, or was made, here or in another process). */
	hasHome(agentId: string): boolean;
	/** Whether another live process hosts the bot (holds its host lock). */
	heldElsewhere(agentId: string): boolean;
	/** The bot was released: what it was owed is not taken up. */
	released(agentId: string): void;
	/** The bot's inbox changed. */
	changed(agentId: string): void;
	/** Closes the bot's loaded session. */
	close(agentId: string): Promise<void>;
}

/** The releases of the bots' sessions, and the ones owed (see the module comment). */
export class BotRelease {
	private readonly ports: BotReleasePorts;
	/** Bots whose release failed: it runs again after a backoff until it is done, and the owner was told once. */
	private readonly owed = new Set<string>();
	private readonly retries: BotOpenRetries;
	private readonly finishing = new Set<string>();

	constructor(ports: BotReleasePorts) {
		this.ports = ports;
		this.retries = new BotOpenRetries({
			timers: () => ports.timers(),
			stopped: () => ports.stopped(),
			retry: (agentId) => this.releaseOwed(agentId),
		});
	}

	/** Releases the bot's session now ({@link prepare}, then its change step). Refuses while it works. */
	release(agentId: string): void {
		this.prepare(agentId)();
	}

	/**
	 * A release in two steps: what it changes is read now (the bot's session, its watches, its inbox), and a refusal or a
	 * failed read throws here, before anything changed; the returned step changes it, once the caller's own change (a
	 * retirement) is made, reading it again then, and never throws: what it could not finish stays owed ({@link finish}).
	 * The release is marked owed in the journal here, before that change, so a process that ends before it finished leaves
	 * it to the next host; a failed mark throws.
	 */
	prepare(agentId: string): () => void {
		const { ports } = this;
		const loaded = ports.loaded(agentId);
		if (loaded?.busy) throw new BotOwnerError((text) => text.botTeam.botHasActiveWork(agentId));
		const sessionId = loaded?.session.sessionId ?? ports.savedSessionOf(agentId)?.id;
		if (sessionId !== undefined) ports.store().listRoutines({ sessionId, scope: "own-watches" });
		ports.waiting(agentId);
		markOwedRelease(ports.agentDir(), agentId);
		return () => this.finish(agentId, sessionId, loaded !== undefined);
	}

	/**
	 * Releases the bot (it left the session path, or a release it owes runs again): a failure leaves it owed, run again
	 * after a backoff until it is done. A bot back on the session path owes none.
	 */
	releaseOwed(agentId: string): void {
		if (this.finishing.has(agentId)) return;
		try {
			if (this.ports.sessionBot(agentId)) this.clearRelease(this.ports.agentDir(), agentId);
			else this.release(agentId);
		} catch (error) {
			this.owe(agentId, error);
		}
	}

	/**
	 * Takes up the releases another host left owed (see the module comment), read from the owed-release journal alone: each
	 * bot with an entry whose home still holds what a release ends ({@link leftBehind}) is released as an owed release is,
	 * run again after a backoff until it is done. The entry of a bot back on the session path, with no home, or whose home
	 * holds none of it (its release finished) is removed. One another live process hosts is that process's to release (on
	 * the change it reads; a host that ends first leaves its entry to the next). A read that fails leaves the release
	 * owed, the owner told once; a journal that does not read is told to the owner, and read again at the next open.
	 */
	recoverOwed(): void {
		const { ports } = this;
		let owed: readonly string[];
		try {
			owed = owedReleases(ports.agentDir());
		} catch (error) {
			ports.warn(interfaceText().botTeam.botOwedReleasesUnread(errorText(error)));
			return;
		}
		for (const agentId of owed)
			try {
				if (ports.sessionBot(agentId) || !ports.hasHome(agentId)) clearOwedRelease(ports.agentDir(), agentId);
				else if (ports.heldElsewhere(agentId)) continue;
				else if (this.leftBehind(agentId)) this.releaseOwed(agentId);
				else clearOwedRelease(ports.agentDir(), agentId);
			} catch (error) {
				this.owe(agentId, error);
			}
	}

	/**
	 * Whether the home of a bot no session of it holds here still holds what its release ends ({@link finish}): a watch its
	 * session armed, a message waiting in its inbox, or its closed session's work (`closedBotWorkLeft`). Read as the
	 * release reads them; a read that fails throws.
	 */
	private leftBehind(agentId: string): boolean {
		const { ports } = this;
		const sessionId = ports.savedSessionOf(agentId)?.id;
		if (sessionId !== undefined && ports.store().listRoutines({ sessionId, scope: "own-watches" }).length > 0)
			return true;
		if (ports.waiting(agentId).length > 0) return true;
		return closedBotWorkLeft(
			ports.agentDir(),
			agentId,
			readClosedBotSession(() => ports.closedSessionOf(agentId)),
		);
	}

	/** The host stopped: no owed release runs again. */
	stop(): void {
		this.retries.stop();
	}

	/**
	 * The change step of a release: the watches and the inbox are read again now, so a watch armed or changed and a message
	 * sent since the preparation go too, each watch dropped at the revision read. A loaded session's workers end first
	 * (`endLoadedBotWork`), and it closes once they did; a closed session's work ends last, under its host lock
	 * (`endClosedBotWork`), once a load or a close of it this process runs settled. A failure (a revision that changed
	 * again, a read, the lock another process holds) leaves the release owed: it runs whole again after a backoff.
	 */
	private finish(agentId: string, sessionId: string | undefined, loaded: boolean): void {
		const { ports } = this;
		const settling = loaded ? undefined : ports.settling(agentId);
		if (settling) {
			void settling.then(
				() => this.releaseOwed(agentId),
				() => this.releaseOwed(agentId),
			);
			return;
		}
		ports.released(agentId);
		const agentDir = ports.agentDir();
		const warnLeft = (left: WorkerStopOutcome | undefined) => {
			if (left && left.failed.length + left.managed.length > 0)
				ports.warn(interfaceText().botTeam.botStopLeftLanes(agentId, left.failed.length, left.managed.length));
		};
		let fleetEnded = !loaded;
		try {
			// Its workers end first, for the owner's reason: no session of it resumes them. It closes only once they did.
			const session = loaded ? ports.loaded(agentId)?.session : undefined;
			if (session)
				warnLeft(endLoadedBotWork(agentDir, agentId, session, OWNER_STOPPED_REASON, RELEASE_OPERATION, ports));
			fleetEnded = true;
			const store = ports.store();
			const nowMs = ports.timers().now();
			const watches = sessionId === undefined ? [] : store.listRoutines({ sessionId, scope: "own-watches" });
			for (const watch of watches) store.deleteRoutine(watch.routineId, watch.revision, nowMs);
			if (!loaded)
				warnLeft(
					endClosedBotWork(
						agentDir,
						agentId,
						readClosedBotSession(() => ports.closedSessionOf(agentId)),
						OWNER_STOPPED_REASON,
						ports,
					),
				);
			this.finishing.add(agentId);
			void settleReleasedMail(
				{
					agentDir: () => ports.agentDir(),
					now: () => ports.timers().now(),
					waiting: (id) => ports.waiting(id),
					settle: (id, item, reason) => ports.settleMail(id, item, reason),
					warn: (message) => ports.warn(message),
					changed: (id) => ports.changed(id),
				},
				agentId,
			)
				.then(
					() => {
						try {
							this.clearRelease(agentDir, agentId);
						} catch (error) {
							this.owe(agentId, error);
						}
					},
					(error: unknown) => this.owe(agentId, error),
				)
				.finally(() => this.finishing.delete(agentId));
		} catch (error) {
			this.owe(agentId, error);
		}
		if (!loaded || !fleetEnded) return;
		void ports
			.close(agentId)
			.catch((error: unknown) =>
				ports.warn(interfaceText().botTeam.botSessionCloseFailed(agentId, errorText(error))),
			);
	}

	private clearRelease(agentDir: string, agentId: string): void {
		clearOwedRelease(agentDir, agentId);
		this.owed.delete(agentId);
		this.retries.forget(agentId);
		this.ports.links.done(agentId, "release");
	}

	/** The bot's release failed with `error`: it is run again after a backoff, and the owner is told once. */
	owe(agentId: string, error: unknown): void {
		if (!this.owed.has(agentId))
			this.ports.warn(interfaceText().botTeam.botReleaseOwed(agentId, botFailureText(agentId, error)));
		this.owed.add(agentId);
		this.retries.arm(agentId, false);
	}
}
