/**
 * What a bot's own session told the owner (a warning its session raised, a turn that failed or was stopped at its bound):
 * `bots/<id>/notices/`, one file per notice, the newest few kept, and the delivery ids of the notices told kept apart.
 * The bot's chat in every session draws them, the watch over the bot homes tells every session when one is written, and
 * a notice that asks for the owner's attention marks the bot unread in the store every session reads
 * (`PersistentBotTeamStore.recordBotNotice`). Never sent to a model.
 *
 * The directory is private harness storage like the rest of the bot's home.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { botNoticesDir } from "../agent-paths.ts";
import { botNoticeUnread } from "../delegation/bot-team-routine-helpers.ts";
import type { PersistentBotTeamStore } from "../delegation/persistent-bot-team-store.ts";
import type { OwnerNoticeLine } from "../harness-notice.ts";
import { interfaceText } from "../language/interface-text.ts";
import { isFileLockContentionError, withFileLockSync, writeFileAtomicSync } from "../util/atomic-file.ts";
import { errorText } from "./bot-error-text.ts";
import {
	type BotHomeRecord,
	keepNewestHomeRecords,
	parseHomeRecordHead,
	readHomeRecords,
	tellUnreadableHomeRecord,
} from "./bot-home-records.ts";

/** Notices kept, the newest: what the chat shows of what the bot's session told the owner. */
const MAX_NOTICES_KEPT = 16;

/**
 * The delivery ids of the notices told, kept apart from the notices shown (`notices/delivered.json`, newest last): a
 * reopened session finds an episode it told after its notice left the chat. The newest are kept, one per episode told; an
 * episode past them is told again when the state it names is observed again.
 */
const DELIVERED_FILE = "delivered.json";
const ROUTED_PENDING_FILE = "routed-pending.json";
const MAX_DELIVERIES_KEPT = 512;
const MAX_PENDING_ROUTES = 128;
const STALE_PENDING_ROUTE_MS = 10 * 60_000;
const NOTICE_LOCK_OPTIONS = { createParentDirectories: true, retries: 0 } as const;
const UNKEYED_NOTICE_LOCK_OPTIONS = {
	createParentDirectories: true,
	retries: 4,
	minRetryDelayMs: 10,
	maxRetryDelayMs: 40,
} as const;

const NOTICE = /^\d{15}-[0-9a-f-]{36}\.json$/;

/** Most characters of the words the store keeps to mark the bot unread and list in its inbox. */
const MAX_MARK_CHARS = 500;

export interface BotNotice {
	readonly version: 1;
	readonly id: string;
	readonly agentId: string;
	/** The owner-facing words, in the owner's language when it was written. */
	readonly text: string;
	readonly at: number;
	/** A harness notice's delivery id (`harness-notice.ts`), so the bot's reopened session finds an episode it told. */
	readonly deliveryId?: string;
}

function parseNotice(value: unknown, agentId: string): BotNotice | undefined {
	const parsed = parseHomeRecordHead(value, agentId);
	if (!parsed) return undefined;
	const { deliveryId } = parsed.record;
	if (deliveryId !== undefined && typeof deliveryId !== "string") return undefined;
	return { ...parsed.head, ...(deliveryId === undefined ? {} : { deliveryId }) };
}

/** The notices kept for the bot, oldest first. */
export function readBotNotices(
	agentDir: string,
	agentId: string,
	unreadable: (file: string, reason: string, setAside: boolean) => void,
): BotHomeRecord<BotNotice>[] {
	return readHomeRecords(botNoticesDir(agentDir, agentId), NOTICE, (value) => parseNotice(value, agentId), unreadable);
}

/** What the bot's session told the owner, and when. */
export interface BotNoticeInput {
	readonly agentId: string;
	readonly text: string;
	readonly at: number;
	readonly deliveryId?: string | undefined;
}

/**
 * The bot's chat as its own session's notice destination (`OwnerNoticeLine`): the delivery ids it told
 * (`readBotNoticeDeliveries`, a record that does not read reported through `warn`), and `keep`, which keeps a notice with
 * its delivery id (marked unread) and is true when it is kept.
 */
export function botNoticeLine(
	agentDir: string,
	agentId: string,
	port: { keep(text: string, deliveryId: string): boolean | "retry"; warn(message: string): void },
): OwnerNoticeLine {
	return {
		heldIds: () => {
			const inspection = inspectBotNoticeCommitments(agentDir, agentId);
			if (inspection.incomplete && inspection.firstError) {
				port.warn(interfaceText().botTeam.botNoticeDeliveriesNotKept(agentId, inspection.firstError));
			}
			const confirmed = new Set(inspection.confirmed);
			const targetCommitments = new Map<string, ReadonlySet<string>>();
			for (const [deliveryId, entry] of Object.entries(readPendingRoutesBestEffort(agentDir, agentId))) {
				if (confirmed.has(deliveryId)) continue;
				let targetConfirmed = targetCommitments.get(entry.target);
				if (!targetConfirmed) {
					targetConfirmed = inspectBotNoticeCommitments(agentDir, entry.target).confirmed;
					targetCommitments.set(entry.target, targetConfirmed);
				}
				if (targetConfirmed.has(routedTargetDeliveryId(agentId, entry.target, deliveryId))) {
					confirmed.add(deliveryId);
				}
			}
			return confirmed;
		},
		keep: ({ deliveryId, text }) => port.keep(text, deliveryId),
	};
}

/**
 * The delivery ids kept apart from the chat, oldest first; none before the first is kept. A record that is not a list of
 * ids is set aside (renamed `.unreadable`) and thrown, so it is reported once and the next notice told starts a new one;
 * a file that cannot be read is thrown and kept. Must only be called under the agent's notice lock.
 */
function readDeliveries(agentDir: string, agentId: string): string[] {
	const file = join(botNoticesDir(agentDir, agentId), DELIVERED_FILE);
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	try {
		const value: unknown = JSON.parse(text);
		if (Array.isArray(value) && value.every((id) => typeof id === "string")) return value;
		throw new Error("not a list of delivery ids");
	} catch (error) {
		renameSync(file, `${file}.unreadable`);
		throw new Error(`${file} was set aside as ${file}.unreadable: ${errorText(error)}`);
	}
}

/**
 * The delivery ids the bot's session told: those kept apart from the chat, and those of the notices the chat shows (a
 * notice kept before the ids were kept apart). An unreadable record is reported through `warn`; the notices shown still
 * count.
 */
function readBotNoticeDeliveries(
	agentDir: string,
	agentId: string,
	warn: (message: string) => void,
): ReadonlySet<string> {
	const ids = new Set<string>();
	try {
		for (const id of readDeliveries(agentDir, agentId)) ids.add(id);
	} catch (error) {
		warn(interfaceText().botTeam.botNoticeDeliveriesNotKept(agentId, errorText(error)));
	}
	for (const { message } of readBotNotices(agentDir, agentId, tellUnreadableHomeRecord(agentId, "notice", warn)))
		if (message.deliveryId) ids.add(message.deliveryId);
	return ids;
}

function deliveredPath(agentDir: string, agentId: string): string {
	return join(botNoticesDir(agentDir, agentId), DELIVERED_FILE);
}

export type BotNoticeKeepOutcome = "kept" | "contended" | "failed";

interface PendingRouteEntry {
	readonly target: string;
	readonly attemptId: string;
	readonly pinnedAt: number;
}

type PendingRouteMap = Record<string, PendingRouteEntry>;

function routedPendingPath(agentDir: string, agentId: string): string {
	return join(botNoticesDir(agentDir, agentId), ROUTED_PENDING_FILE);
}

/** Read-only check whether `deliveryId` is positively confirmed on `agentId`. */
export function hasConfirmedBotNotice(agentDir: string, agentId: string, deliveryId: string): boolean {
	return inspectBotNoticeCommitments(agentDir, agentId).confirmed.has(deliveryId);
}

/**
 * Strictly read-only, non-mutating commitment check for unlocked receipt readers and cross-bot reconciliation.
 * Never quarantines `.unreadable` files, never mutates `leftovers`, and never hides metadata errors via `existsSync`.
 */
function inspectBotNoticeCommitments(
	agentDir: string,
	agentId: string,
): { readonly confirmed: ReadonlySet<string>; readonly incomplete: boolean; readonly firstError?: string } {
	const confirmed = new Set<string>();
	let incomplete = false;
	let firstError: string | undefined;
	const recordIncomplete = (message: string) => {
		incomplete = true;
		firstError ??= message;
	};
	const dPath = deliveredPath(agentDir, agentId);
	try {
		const value: unknown = JSON.parse(readFileSync(dPath, "utf8"));
		if (Array.isArray(value) && value.every((id) => typeof id === "string")) {
			for (const id of value) confirmed.add(id);
		} else {
			recordIncomplete(`${dPath}: not a list of delivery ids`);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") recordIncomplete(errorText(error));
	}
	const dir = botNoticesDir(agentDir, agentId);
	let names: string[] = [];
	try {
		names = readdirSync(dir).filter((name) => NOTICE.test(name));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") recordIncomplete(errorText(error));
	}
	for (const name of names) {
		try {
			const parsed = parseNotice(JSON.parse(readFileSync(join(dir, name), "utf8")), agentId);
			if (!parsed) recordIncomplete(`${name}: unreadable notice record`);
			else if (parsed.deliveryId) confirmed.add(parsed.deliveryId);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") recordIncomplete(errorText(error));
		}
	}
	return { confirmed, incomplete, ...(firstError === undefined ? {} : { firstError }) };
}

function hasNoticeIdOnDisk(agentDir: string, agentId: string, noticeId: string): boolean {
	try {
		const dir = botNoticesDir(agentDir, agentId);
		const suffix = `-${noticeId}.json`;
		return readdirSync(dir).some((name) => NOTICE.test(name) && name.endsWith(suffix));
	} catch {
		return false;
	}
}

/** Reads pending routes strictly (failing closed on corrupt/unreadable files rather than discarding unsettled pins). */
function readPendingRoutes(agentDir: string, agentId: string): PendingRouteMap {
	const file = routedPendingPath(agentDir, agentId);
	if (!existsSync(file)) return {};
	const value: unknown = JSON.parse(readFileSync(file, "utf8"));
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`${file} is not a pending route map`);
	}
	const result: PendingRouteMap = {};
	for (const [key, raw] of Object.entries(value)) {
		if (typeof raw === "string") {
			result[key] = { target: raw, attemptId: "", pinnedAt: 0 };
			continue;
		}
		if (
			typeof raw === "object" &&
			raw !== null &&
			!Array.isArray(raw) &&
			typeof (raw as { target?: unknown }).target === "string" &&
			typeof (raw as { attemptId?: unknown }).attemptId === "string"
		) {
			const rawPinned = (raw as { pinnedAt?: unknown }).pinnedAt;
			result[key] = {
				target: (raw as { target: string }).target,
				attemptId: (raw as { attemptId: string }).attemptId,
				pinnedAt: typeof rawPinned === "number" && Number.isFinite(rawPinned) ? rawPinned : 0,
			};
			continue;
		}
		throw new Error(`${file} has invalid route entry for ${key}`);
	}
	return result;
}

function writePendingRoutesUnlocked(agentDir: string, agentId: string, routes: PendingRouteMap): void {
	writeFileAtomicSync(routedPendingPath(agentDir, agentId), `${JSON.stringify(routes)}\n`, { mode: 0o600 });
}

/** Adds a told notice's delivery id to `delivered.json`; caller must hold the `delivered.json` file lock. */
function recordDeliveryUnlocked(agentDir: string, agentId: string, deliveryId: string): void {
	const kept = readDeliveries(agentDir, agentId);
	const ids = [...kept.filter((id) => id !== deliveryId), deliveryId].slice(-MAX_DELIVERIES_KEPT);
	writeFileAtomicSync(deliveredPath(agentDir, agentId), `${JSON.stringify(ids)}\n`, {
		mode: 0o600,
	});
}

/** Adds a told notice's delivery id to the ids kept apart from the chat, dropping the oldest beyond the kept many. */
function recordDelivery(agentDir: string, agentId: string, deliveryId: string): void {
	withFileLockSync(
		deliveredPath(agentDir, agentId),
		() => recordDeliveryUnlocked(agentDir, agentId, deliveryId),
		NOTICE_LOCK_OPTIONS,
	);
}

export function routedTargetDeliveryId(originAgentId: string, targetAgentId: string, deliveryId: string): string {
	return targetAgentId !== originAgentId ? `lead-route:${originAgentId}:${deliveryId}` : deliveryId;
}

function reconcileConfirmedPendingUnlocked(
	agentDir: string,
	originAgentId: string,
	deliveryId: string,
	pending: PendingRouteMap,
	warn: (message: string) => void,
): void {
	try {
		recordDeliveryUnlocked(agentDir, originAgentId, deliveryId);
		delete pending[deliveryId];
		writePendingRoutesUnlocked(agentDir, originAgentId, pending);
	} catch (error) {
		warn(interfaceText().botTeam.botNoticeDeliveriesNotKept(originAgentId, errorText(error)));
	}
}

function readPendingRoutesBestEffort(agentDir: string, originAgentId: string): PendingRouteMap {
	try {
		return readPendingRoutes(agentDir, originAgentId);
	} catch {
		return {};
	}
}

function isPinnedTargetConfirmed(agentDir: string, originAgentId: string, deliveryId: string): boolean {
	const pinned = readPendingRoutesBestEffort(agentDir, originAgentId)[deliveryId];
	if (!pinned) return false;
	return inspectBotNoticeCommitments(agentDir, pinned.target).confirmed.has(
		routedTargetDeliveryId(originAgentId, pinned.target, deliveryId),
	);
}

/**
 * Resolves and durably pins a routed notice destination (including origin self-delivery) before writing to the recipient
 * so retries after partial writes target the same recipient even if leadership changes before origin acknowledgment lands.
 * Fails closed on corrupt pending state and returns `"contended"` on lock contention or unresolved capacity limits.
 */
export function beginRoutedBotNotice(
	agentDir: string,
	originAgentId: string,
	deliveryId: string,
	resolveTarget: () => string | undefined,
	warn: (message: string) => void,
	nowMs = Date.now(),
):
	| { readonly status: "already-delivered" }
	| { readonly status: "contended" }
	| { readonly status: "failed" }
	| {
			readonly status: "target";
			readonly targetAgentId: string;
			readonly attemptId: string;
			readonly resumed: boolean;
	  } {
	try {
		return withFileLockSync(
			deliveredPath(agentDir, originAgentId),
			() => {
				const delivered = readBotNoticeDeliveries(agentDir, originAgentId, warn);
				const pending = readPendingRoutes(agentDir, originAgentId);
				let reconciled = false;
				for (const key of Object.keys(pending)) {
					if (delivered.has(key)) {
						delete pending[key];
						reconciled = true;
					}
				}
				if (delivered.has(deliveryId)) {
					if (reconciled) writePendingRoutesUnlocked(agentDir, originAgentId, pending);
					return { status: "already-delivered" } as const;
				}
				const pinned = Object.hasOwn(pending, deliveryId) ? pending[deliveryId] : undefined;
				if (pinned) {
					const pinnedTargetDeliveryId = routedTargetDeliveryId(originAgentId, pinned.target, deliveryId);
					if (inspectBotNoticeCommitments(agentDir, pinned.target).confirmed.has(pinnedTargetDeliveryId)) {
						reconcileConfirmedPendingUnlocked(agentDir, originAgentId, deliveryId, pending, warn);
						return { status: "already-delivered" } as const;
					}
					const attemptId = randomUUID();
					pending[deliveryId] = { target: pinned.target, attemptId, pinnedAt: nowMs };
					writePendingRoutesUnlocked(agentDir, originAgentId, pending);
					return {
						status: "target",
						targetAgentId: pinned.target,
						attemptId,
						resumed: true,
					} as const;
				}
				if (Object.keys(pending).length >= MAX_PENDING_ROUTES) {
					const inspections = new Map<string, ReturnType<typeof inspectBotNoticeCommitments>>();
					const inspectTarget = (target: string) => {
						let found = inspections.get(target);
						if (!found) {
							found = inspectBotNoticeCommitments(agentDir, target);
							inspections.set(target, found);
						}
						return found;
					};
					const committedKeys: string[] = [];
					for (const [key, entry] of Object.entries(pending)) {
						const targetId = routedTargetDeliveryId(originAgentId, entry.target, key);
						if (inspectTarget(entry.target).confirmed.has(targetId)) committedKeys.push(key);
					}
					if (committedKeys.length > 0) {
						const committedSet = new Set(committedKeys);
						const kept = readDeliveries(agentDir, originAgentId);
						const ids = [...kept.filter((id) => !committedSet.has(id)), ...committedKeys].slice(
							-MAX_DELIVERIES_KEPT,
						);
						writeFileAtomicSync(deliveredPath(agentDir, originAgentId), `${JSON.stringify(ids)}\n`, {
							mode: 0o600,
						});
						for (const key of committedKeys) delete pending[key];
						reconciled = true;
					}
					if (Object.keys(pending).length >= MAX_PENDING_ROUTES) {
						for (const [key, entry] of Object.entries(pending)) {
							if (nowMs - entry.pinnedAt < STALE_PENDING_ROUTE_MS) continue;
							const status = inspectTarget(entry.target);
							if (
								!status.incomplete &&
								!status.confirmed.has(routedTargetDeliveryId(originAgentId, entry.target, key))
							) {
								delete pending[key];
								reconciled = true;
							}
						}
					}
					if (reconciled) writePendingRoutesUnlocked(agentDir, originAgentId, pending);
					if (Object.keys(pending).length >= MAX_PENDING_ROUTES) return { status: "contended" } as const;
				}
				const targetAgentId = resolveTarget() ?? originAgentId;
				const attemptId = randomUUID();
				pending[deliveryId] = { target: targetAgentId, attemptId, pinnedAt: nowMs };
				writePendingRoutesUnlocked(agentDir, originAgentId, pending);
				return { status: "target", targetAgentId, attemptId, resumed: false } as const;
			},
			NOTICE_LOCK_OPTIONS,
		);
	} catch (error) {
		if (isFileLockContentionError(error)) {
			return isPinnedTargetConfirmed(agentDir, originAgentId, deliveryId)
				? ({ status: "already-delivered" } as const)
				: ({ status: "contended" } as const);
		}
		warn(interfaceText().botTeam.botNoticeDeliveriesNotKept(originAgentId, errorText(error)));
		return { status: "failed" };
	}
}

/** Records the origin delivery receipt and clears any matching pinned route intent under the origin lock. */
export function completeRoutedBotNotice(
	agentDir: string,
	originAgentId: string,
	deliveryId: string,
	warn: (message: string) => void,
): BotNoticeKeepOutcome {
	try {
		withFileLockSync(
			deliveredPath(agentDir, originAgentId),
			() => {
				recordDeliveryUnlocked(agentDir, originAgentId, deliveryId);
				try {
					const pending = readPendingRoutes(agentDir, originAgentId);
					if (Object.hasOwn(pending, deliveryId)) {
						delete pending[deliveryId];
						writePendingRoutesUnlocked(agentDir, originAgentId, pending);
					}
				} catch (error) {
					warn(interfaceText().botTeam.botNoticeDeliveriesNotKept(originAgentId, errorText(error)));
				}
			},
			NOTICE_LOCK_OPTIONS,
		);
		return "kept";
	} catch (error) {
		if (isFileLockContentionError(error)) return "contended";
		warn(interfaceText().botTeam.botNoticeDeliveriesNotKept(originAgentId, errorText(error)));
		return "failed";
	}
}

export type BotNoticeAbortOutcome = "reconciled" | "aborted" | "contended" | "incomplete";

/**
 * Clears or reconciles a route intent under the origin lock ONLY if it still belongs to the fenced `attemptId`,
 * returning an explicit settlement outcome so callers never report a reconciled delivery as lost.
 */
export function abortRoutedBotNotice(
	agentDir: string,
	originAgentId: string,
	deliveryId: string,
	attemptId: string,
	targetAgentId: string,
	targetDeliveryId: string,
	warn: (message: string) => void,
): BotNoticeAbortOutcome {
	try {
		return withFileLockSync(
			deliveredPath(agentDir, originAgentId),
			() => {
				const pending = readPendingRoutes(agentDir, originAgentId);
				const entry = Object.hasOwn(pending, deliveryId) ? pending[deliveryId] : undefined;
				if (!entry || entry.attemptId !== attemptId) {
					const originConfirmed = inspectBotNoticeCommitments(agentDir, originAgentId).confirmed.has(deliveryId);
					if (originConfirmed) return "reconciled" as const;
					return inspectBotNoticeCommitments(agentDir, targetAgentId).confirmed.has(targetDeliveryId)
						? ("reconciled" as const)
						: ("incomplete" as const);
				}
				const inspection = inspectBotNoticeCommitments(agentDir, targetAgentId);
				if (inspection.confirmed.has(targetDeliveryId)) {
					reconcileConfirmedPendingUnlocked(agentDir, originAgentId, deliveryId, pending, warn);
					return "reconciled" as const;
				}
				if (inspection.incomplete) return "incomplete" as const;
				delete pending[deliveryId];
				writePendingRoutesUnlocked(agentDir, originAgentId, pending);
				return "aborted" as const;
			},
			NOTICE_LOCK_OPTIONS,
		);
	} catch (error) {
		if (isFileLockContentionError(error)) return "contended";
		warn(interfaceText().botTeam.botNoticeDeliveriesNotKept(originAgentId, errorText(error)));
		return "incomplete";
	}
}

/** Records a notice's delivery id for deduplication on `agentId`, reporting any write error through `warn`. */
export function recordBotNoticeDelivery(
	agentDir: string,
	agentId: string,
	deliveryId: string,
	warn: (message: string) => void,
): void {
	try {
		recordDelivery(agentDir, agentId, deliveryId);
	} catch (error) {
		warn(interfaceText().botTeam.botNoticeDeliveriesNotKept(agentId, errorText(error)));
	}
}

/**
 * Writes what the bot's session told the owner into its chat and prunes the oldest beyond the kept few (pruning failure
 * warns without undoing a committed write). Throws only if committing the notice file itself fails.
 */
function writeBotNotice(
	agentDir: string,
	input: BotNoticeInput,
	warn: (message: string) => void,
	preserveNoticeId?: string,
): string {
	const notice: BotNotice = {
		version: 1,
		id: randomUUID(),
		agentId: input.agentId,
		text: input.text,
		at: input.at,
		...(input.deliveryId === undefined ? {} : { deliveryId: input.deliveryId }),
	};
	const dir = botNoticesDir(agentDir, input.agentId);
	writeFileAtomicSync(
		join(dir, `${String(input.at).padStart(15, "0")}-${notice.id}.json`),
		`${JSON.stringify(notice)}\n`,
		{
			mode: 0o600,
		},
	);
	try {
		const suffix = preserveNoticeId ? `-${preserveNoticeId}.json` : undefined;
		keepNewestHomeRecords(dir, NOTICE, MAX_NOTICES_KEPT, suffix ? (name) => name.endsWith(suffix) : undefined);
	} catch (error) {
		warn(interfaceText().botTeam.botNoticeDeliveriesNotKept(input.agentId, errorText(error)));
	}
	return notice.id;
}

/** Always advances `lastNotice.id` to the newly committed notice ID so prior snapshots never clear newer notices. */
function markBotNotice(
	store: Pick<PersistentBotTeamStore, "getBot" | "recordBotNotice">,
	input: BotNoticeInput,
	noticeId: string | undefined,
): void {
	const words = input.text.trim().slice(0, MAX_MARK_CHARS);
	const bot = store.getBot(input.agentId);
	if (!bot || bot.lastNotice?.id !== noticeId || !botNoticeUnread(bot)) {
		store.recordBotNotice(input.agentId, { id: noticeId, at: input.at, text: words });
	}
}

/**
 * Keeps what the bot's session told the owner in its chat, every session's to read, and marks the bot unread unless `mark`
 * is false (an informational notice); returns whether the notice is in the chat. A notice that could not be written
 * reaches the owner through `warn` with its words; one written whose unread mark failed is in the chat, and the warning
 * says only that.
 */
/** Distinguishes committed writes from transient lock contention and permanent I/O failures. */
export function keepBotNoticeWithStatus(
	agentDir: string,
	store: Pick<PersistentBotTeamStore, "getBot" | "recordBotNotice">,
	notice: BotNoticeInput,
	mark: boolean,
	warn: (message: string) => void,
): BotNoticeKeepOutcome {
	const words = interfaceText().botTeam;
	const { deliveryId } = notice;
	let written = false;
	let writtenNoticeId: string | undefined;
	const lockOptions = deliveryId !== undefined ? NOTICE_LOCK_OPTIONS : UNKEYED_NOTICE_LOCK_OPTIONS;
	try {
		// Serialize notice file creation and roster mark ordering per recipient across concurrent origins.
		withFileLockSync(
			deliveredPath(agentDir, notice.agentId),
			() => {
				const existingBot = store.getBot(notice.agentId);
				const preserveNoticeId = mark ? undefined : existingBot?.lastNotice?.id;
				if (deliveryId !== undefined) {
					if (readBotNoticeDeliveries(agentDir, notice.agentId, warn).has(deliveryId)) {
						try {
							recordDeliveryUnlocked(agentDir, notice.agentId, deliveryId);
						} catch (error) {
							warn(words.botNoticeDeliveriesNotKept(notice.agentId, errorText(error)));
						}
						return;
					}
					writtenNoticeId = writeBotNotice(agentDir, notice, warn, preserveNoticeId);
					written = true;
					try {
						recordDeliveryUnlocked(agentDir, notice.agentId, deliveryId);
					} catch (error) {
						warn(words.botNoticeDeliveriesNotKept(notice.agentId, errorText(error)));
					}
				} else {
					if (mark) {
						const markWords = notice.text.trim().slice(0, MAX_MARK_CHARS);
						if (
							existingBot?.lastNotice?.id &&
							existingBot.lastNotice.text === markWords &&
							botNoticeUnread(existingBot) &&
							hasNoticeIdOnDisk(agentDir, notice.agentId, existingBot.lastNotice.id)
						) {
							return;
						}
					}
					writtenNoticeId = writeBotNotice(agentDir, notice, warn, preserveNoticeId);
					written = true;
				}
				if (written && mark) {
					try {
						markBotNotice(store, notice, writtenNoticeId);
					} catch (error) {
						warn(words.botNoticeNotMarked(notice.agentId, errorText(error)));
					}
				}
			},
			lockOptions,
		);
	} catch (error) {
		if (!written) {
			if (isFileLockContentionError(error)) {
				if (deliveryId === undefined)
					warn(words.botNoticeNotRecorded(notice.agentId, notice.text, errorText(error)));
				return "contended";
			}
			warn(words.botNoticeNotRecorded(notice.agentId, notice.text, errorText(error)));
			return "failed";
		}
		warn(words.botNoticeNotMarked(notice.agentId, errorText(error)));
	}
	return "kept";
}

export function keepBotNotice(
	agentDir: string,
	store: Pick<PersistentBotTeamStore, "getBot" | "recordBotNotice">,
	notice: BotNoticeInput,
	mark: boolean,
	warn: (message: string) => void,
): boolean {
	return keepBotNoticeWithStatus(agentDir, store, notice, mark, warn) === "kept";
}
