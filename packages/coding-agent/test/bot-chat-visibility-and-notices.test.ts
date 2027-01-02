import "./setup-tool-catalog.ts";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { Container } from "@caupulican/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	BotChatChronology,
	followedBotTranscript,
	isFollowedBotTranscript,
} from "../src/core/bots/bot-chat-chronology.ts";
import { teamIncarnation } from "../src/core/bots/bot-group-room.ts";
import { MAX_HISTORY_MESSAGES } from "../src/core/bots/bot-history.ts";
import {
	resolveBotLead,
	routeBotNotice,
	routeBotNoticeForOwnerLine,
	routeBotNoticeWithStatus,
	shouldDisplayCustomMessageInChat,
} from "../src/core/bots/bot-notice-routing.ts";
import {
	abortRoutedBotNotice,
	beginRoutedBotNotice,
	botNoticeLine,
	completeRoutedBotNotice,
	keepBotNotice,
	keepBotNoticeWithStatus,
	readBotNotices,
} from "../src/core/bots/bot-notices.ts";
import { BotChatTranscript } from "../src/core/delegation/bot-chat-transcript.ts";
import { BotOperatorDispatch } from "../src/core/delegation/bot-operator-dispatch.ts";
import {
	botNoticeUnread,
	botReplyUnread,
	botUnread,
	syntheticBotReplyId,
} from "../src/core/delegation/bot-team-routine-helpers.ts";
import { createForegroundTranscriptWrites } from "../src/core/delegation/foreground-parent-writes.ts";
import { PersistentBotTeamStore } from "../src/core/delegation/persistent-bot-team-store.ts";
import { WorkerTerminalReport } from "../src/core/delegation/worker-terminal-report.ts";
import { WorkerTranscriptProviderHistory } from "../src/core/delegation/worker-transcript-provider-history.ts";
import {
	HARNESS_NOTICE_CUSTOM_TYPE,
	HarnessNoticeController,
	harnessNoticeDeliveryId,
	harnessNoticeDestination,
} from "../src/core/harness-notice.ts";
import { continuousChatAccountingNotice } from "../src/core/memory/continuous-chat-accounting-health.ts";
import { CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE } from "../src/core/memory/continuous-chat-ingest.ts";
import { PROACTIVE_NOTE_CUSTOM_TYPE } from "../src/core/proactivity/proactivity-review.ts";
import { RemoteHubController } from "../src/core/remote/hub-controller.ts";
import { MachineChatLog, machineMessageReplyId } from "../src/core/remote/machine-chat-log.ts";
import { botNoticesDir, botTeamStoreFile } from "../src/core/storage/agent-paths.ts";
import {
	acquireFileLockSync,
	currentSynchronousFileLockScope,
	isFileLockContentionError,
} from "../src/core/util/atomic-file.ts";
import {
	advanceMessageContentRevision,
	sessionMessageEntryIdOf,
	stampSessionMessageEntryId,
} from "../src/kernel/message-revision.ts";
import type { AgentMessage } from "../src/kernel/types.ts";
import { BotTeamChatController } from "../src/modes/interactive/bot-team-chat-controller.ts";
import { TargetChatViewRegistry } from "../src/modes/interactive/bot-team-chat-target-view.ts";
import { ActivityLaneComponent } from "../src/modes/interactive/components/activity-lane.ts";
import { renderSavedHistoryRows } from "../src/modes/interactive/history-render-support.ts";
import { InteractiveEventController } from "../src/modes/interactive/interactive-event-controller.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";
import { theme } from "../src/presentation/theme-model.ts";

const faultHooks = vi.hoisted(() => ({
	keepNewestHomeRecords: undefined as
		| ((
				dir: string,
				pattern: RegExp,
				keep: number,
				preserve: ((name: string) => boolean) | undefined,
				original: typeof import("../src/core/bots/bot-home-records.ts").keepNewestHomeRecords,
		  ) => void)
		| undefined,
	writeFileAtomicSync: undefined as
		| ((
				target: string,
				content: string,
				opts: Parameters<typeof import("../src/kernel/storage/atomic-file.ts").writeFileAtomicSync>[2],
				original: typeof import("../src/kernel/storage/atomic-file.ts").writeFileAtomicSync,
		  ) => void)
		| undefined,
	withFileLockSync: undefined as
		| (<T>(
				target: string,
				fn: () => T,
				opts: Parameters<typeof import("../src/kernel/storage/atomic-file.ts").withFileLockSync>[2],
				original: typeof import("../src/kernel/storage/atomic-file.ts").withFileLockSync,
		  ) => T)
		| undefined,
}));

vi.mock("../src/core/bots/bot-home-records.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("../src/core/bots/bot-home-records.ts")>();
	return {
		...original,
		keepNewestHomeRecords: (...args: Parameters<typeof original.keepNewestHomeRecords>) => {
			if (faultHooks.keepNewestHomeRecords) {
				return faultHooks.keepNewestHomeRecords(args[0], args[1], args[2], args[3], original.keepNewestHomeRecords);
			}
			return original.keepNewestHomeRecords(...args);
		},
	};
});

vi.mock("../src/kernel/storage/atomic-file.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("../src/kernel/storage/atomic-file.ts")>();
	return {
		...original,
		writeFileAtomicSync: (...args: Parameters<typeof original.writeFileAtomicSync>) => {
			if (faultHooks.writeFileAtomicSync) {
				return faultHooks.writeFileAtomicSync(args[0], args[1], args[2], original.writeFileAtomicSync);
			}
			return original.writeFileAtomicSync(...args);
		},
		withFileLockSync: (<T>(
			target: Parameters<typeof original.withFileLockSync>[0],
			fn: () => T,
			opts?: Parameters<typeof original.withFileLockSync>[2],
		) => {
			if (faultHooks.withFileLockSync) {
				return faultHooks.withFileLockSync(target, fn, opts, original.withFileLockSync);
			}
			return original.withFileLockSync(target, fn, opts);
		}) as typeof original.withFileLockSync,
	};
});

const tempDirs: string[] = [];
const stores: PersistentBotTeamStore[] = [];

function createTempStore(): { dir: string; store: PersistentBotTeamStore } {
	const dir = mkdtempSync(join(tmpdir(), "pi-bot-notice-routing-"));
	tempDirs.push(dir);
	const store = new PersistentBotTeamStore(dir);
	stores.push(store);
	return { dir, store };
}

afterEach(() => {
	faultHooks.keepNewestHomeRecords = undefined;
	faultHooks.writeFileAtomicSync = undefined;
	faultHooks.withFileLockSync = undefined;
	while (stores.length > 0) stores.pop()?.dispose();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("resolveBotLead and routeBotNotice", () => {
	it("resolves direct createdBy lead, unique team lead, and ignores retired or ambiguous leads", () => {
		const { store } = createTempStore();
		store.upsertBot({ agentId: "lead-alpha", leader: true });
		store.upsertBot({ agentId: "lead-beta", leader: true });
		store.upsertBot({ agentId: "lead-retired", leader: true });
		store.upsertBot({ agentId: "worker-direct", createdBy: "lead-alpha" });
		store.upsertBot({ agentId: "worker-team" });
		store.upsertBot({ agentId: "worker-ambiguous" });
		store.upsertBot({ agentId: "worker-solo" });
		store.upsertBot({ agentId: "remote-lead", leader: true, remote: true });
		store.upsertBot({ agentId: "worker-remote-lead", createdBy: "remote-lead" });
		store.upsertBot({ agentId: "remote-worker", remote: true, createdBy: "lead-alpha" });

		store.upsertTeam({ teamId: "team-one", memberAgentIds: ["lead-alpha", "worker-team"] });
		store.upsertTeam({ teamId: "team-two", memberAgentIds: ["lead-beta", "worker-ambiguous"] });
		store.upsertTeam({ teamId: "team-three", memberAgentIds: ["lead-alpha", "worker-ambiguous"] });
		store.upsertTeam({ teamId: "team-retired", memberAgentIds: ["lead-retired", "worker-solo"] });
		store.retireBot("lead-retired");

		expect(resolveBotLead(store, "worker-direct")?.agentId).toBe("lead-alpha");
		expect(resolveBotLead(store, "worker-team")?.agentId).toBe("lead-alpha");
		expect(resolveBotLead(store, "worker-ambiguous")).toBeUndefined();
		expect(resolveBotLead(store, "worker-solo")).toBeUndefined();
		expect(resolveBotLead(store, "worker-remote-lead")).toBeUndefined();
		expect(resolveBotLead(store, "remote-worker")).toBeUndefined();
		expect(resolveBotLead(store, "lead-alpha")).toBeUndefined();
	});

	it("routes subordinate notices to the lead, skips marking the subordinate unread, and keeps dedup ids", () => {
		const { dir, store } = createTempStore();
		store.upsertBot({ agentId: "ops-lead", leader: true });
		store.upsertBot({ agentId: "sub-bot", createdBy: "ops-lead" });
		store.upsertBot({ agentId: "standalone-bot" });

		const changed: string[] = [];
		const warnings: string[] = [];
		const ports = {
			agentDir: () => dir,
			store: () => store,
			warn: (msg: string) => warnings.push(msg),
			changed: (id: string) => changed.push(id),
		};

		const routed = routeBotNotice(ports, "sub-bot", "Worker disk quota low", true, "notice-1");
		expect(routed).toBe(true);
		expect(warnings).toEqual([]);
		expect(changed).toEqual(["ops-lead"]);

		const leadRecord = store.getBot("ops-lead")!;
		const subRecord = store.getBot("sub-bot")!;
		expect(botUnread(leadRecord)).toBe(true);
		expect(botUnread(subRecord)).toBe(false);

		const leadNotices = readBotNotices(dir, "ops-lead", () => {});
		const subNotices = readBotNotices(dir, "sub-bot", () => {});
		expect(leadNotices).toHaveLength(1);
		expect(leadNotices[0]?.message.text).toBe("[From bot sub-bot] Worker disk quota low");
		expect(leadNotices[0]?.message.deliveryId).toBe("lead-route:sub-bot:notice-1");
		expect(subNotices).toHaveLength(0);

		const delivered = JSON.parse(readFileSync(join(botNoticesDir(dir, "sub-bot"), "delivered.json"), "utf8"));
		expect(delivered).toContain("notice-1");

		const keptSelf = routeBotNotice(ports, "standalone-bot", "Standalone alert", true, "notice-2");
		expect(keptSelf).toBe(true);
		expect(changed).toEqual(["ops-lead", "standalone-bot"]);
		expect(botUnread(store.getBot("standalone-bot")!)).toBe(true);
		expect(readBotNotices(dir, "standalone-bot", () => {})).toHaveLength(1);
	});

	it("keeps a confirmed target when origin receipt storage fails and retries cleanup after repair", () => {
		const { dir } = createTempStore();
		const origin = botNoticesDir(dir, "sub");
		const delivered = join(origin, "delivered.json");
		const pinned = join(origin, "routed-pending.json");
		const warn = vi.fn();
		const begin = () => beginRoutedBotNotice(dir, "sub", "id", () => "lead", warn);
		expect(begin().status).toBe("target");
		mkdirSync(botNoticesDir(dir, "lead"), { recursive: true });
		writeFileSync(join(botNoticesDir(dir, "lead"), "delivered.json"), '["lead-route:sub:id"]');
		faultHooks.writeFileAtomicSync = (path, content, options, original) => {
			if (path === delivered) throw new Error("receipt unavailable");
			original(path, content, options);
		};
		expect(completeRoutedBotNotice(dir, "sub", "id", warn)).toBe("failed");
		expect(begin().status).toBe("already-delivered");
		expect(JSON.parse(readFileSync(pinned, "utf8"))).toHaveProperty("id");
		faultHooks.writeFileAtomicSync = undefined;
		expect(begin().status).toBe("already-delivered");
		expect(JSON.parse(readFileSync(delivered, "utf8"))).toEqual(["id"]);
		expect(JSON.parse(readFileSync(pinned, "utf8"))).toEqual({});
	});

	it("preserves committed destination writes on prune failures, pins across team lead changes, fails closed, and retries contention", async () => {
		const { dir, store } = createTempStore();
		store.upsertBot({ agentId: "ops-lead", leader: true });
		store.upsertBot({ agentId: "new-lead", leader: true });
		store.upsertBot({ agentId: "sub-bot" });
		store.upsertTeam({ teamId: "team-ops", memberAgentIds: ["ops-lead", "sub-bot"] });
		expect(resolveBotLead(store, "sub-bot")?.agentId).toBe("ops-lead");

		const warnings: string[] = [];
		const changed: string[] = [];
		const ports = {
			agentDir: () => dir,
			store: () => store,
			warn: (msg: string) => warnings.push(msg),
			changed: (id: string) => changed.push(id),
		};

		// Lock contention fails fast with `"contended"`, and HarnessNoticeController retries without dropping/losing.
		const opsDeliveredPath = join(botNoticesDir(dir, "ops-lead"), "delivered.json");
		mkdirSync(dirname(opsDeliveredPath), { recursive: true });
		const release = acquireFileLockSync(opsDeliveredPath, { createParentDirectories: true });
		const startMs = Date.now();
		let statusDuringLock: ReturnType<typeof routeBotNoticeWithStatus>;
		try {
			statusDuringLock = routeBotNoticeWithStatus(ports, "sub-bot", "Needs lead", true, "retry-id");
		} finally {
			release();
		}
		expect(Date.now() - startMs).toBeLessThan(1_000);
		expect(statusDuringLock).toBe("contended");
		expect(existsSync(join(botNoticesDir(dir, "sub-bot"), "delivered.json"))).toBe(false);

		// End-to-end HarnessNoticeController retry when lock releases after transient contention.
		const line = botNoticeLine(dir, "sub-bot", {
			keep: (text, id) => {
				const res = routeBotNoticeWithStatus(ports, "sub-bot", text, true, id);
				return res === "contended" ? "retry" : res === "kept";
			},
			warn: (msg) => warnings.push(msg),
		});
		const fakeManager = {
			getSessionId: () => "bot-sess-1",
			isPersisted: () => false,
			isPersistenceStateUncertain: () => false,
			getParentInput: () => undefined,
			onEntriesPersisted: () => () => {},
			onObserverError: () => () => {},
			onSessionChange: () => () => {},
		} as never;
		const lost = vi.fn();
		const controller = new HarnessNoticeController({
			getSessionManager: () => fakeManager,
			destination: harnessNoticeDestination("owner-line", line),
			deliver: async () => ({ entryId: "e1", sessionId: "bot-sess-1" }),
			warn: (msg) => warnings.push(msg),
		});
		const releaseForController = acquireFileLockSync(opsDeliveredPath, { createParentDirectories: true });
		try {
			controller.observe("worker-login", () => ({ reason: "auth-1", text: "Login required" }), lost);
			await new Promise((r) => setTimeout(r, 20));
			expect(lost).not.toHaveBeenCalled();
		} finally {
			releaseForController();
		}
		const retryDeadline = Date.now() + 500;
		while (readBotNotices(dir, "ops-lead", () => {}).length === 0 && Date.now() < retryDeadline) {
			await new Promise((r) => setTimeout(r, 10));
		}
		controller.close();
		expect(lost).not.toHaveBeenCalled();
		expect(readBotNotices(dir, "ops-lead", () => {})).toHaveLength(1);

		// Post-write retention failure still reports kept on destination without abandoning the delivery.
		let pruneFailedOnce = false;
		faultHooks.keepNewestHomeRecords = (homeDir, pattern, maxKept, preserve, original) => {
			if (!pruneFailedOnce) {
				pruneFailedOnce = true;
				throw new Error("prune failed");
			}
			return original(homeDir, pattern, maxKept, preserve);
		};
		try {
			expect(
				keepBotNotice(
					dir,
					store,
					{
						agentId: "ops-lead",
						text: "[From bot sub-bot] Post-write prune notice",
						at: Date.now(),
						deliveryId: "lead-route:sub-bot:partial-id",
					},
					true,
					(msg) => warnings.push(msg),
				),
			).toBe(true);
		} finally {
			faultHooks.keepNewestHomeRecords = undefined;
		}
		expect(readBotNotices(dir, "ops-lead", () => {})).toHaveLength(2);

		// Simulate lost origin receipt after lead write, THEN actually replace effective lead via team membership.
		writeFileSync(
			join(botNoticesDir(dir, "sub-bot"), "routed-pending.json"),
			JSON.stringify({ "partial-id": { target: "ops-lead", attemptId: "att-1" } }),
		);
		store.upsertTeam({ teamId: "team-ops", memberAgentIds: ["new-lead", "sub-bot"] });
		expect(resolveBotLead(store, "sub-bot")?.agentId).toBe("new-lead");

		expect(routeBotNotice(ports, "sub-bot", "Post-write prune notice", true, "partial-id")).toBe(true);
		expect(readBotNotices(dir, "ops-lead", () => {})).toHaveLength(2);
		expect(readBotNotices(dir, "new-lead", () => {})).toHaveLength(0);
		const subDeliveredPath = join(botNoticesDir(dir, "sub-bot"), "delivered.json");
		expect(JSON.parse(readFileSync(subDeliveredPath, "utf8"))).toContain("partial-id");

		// Corrupt routed-pending.json fails closed rather than silently resetting/duplicating to new-lead.
		writeFileSync(join(botNoticesDir(dir, "sub-bot"), "routed-pending.json"), "{corrupt");
		expect(routeBotNotice(ports, "sub-bot", "Uncertain route", true, "corrupt-id")).toBe(false);
		expect(readBotNotices(dir, "new-lead", () => {})).toHaveLength(0);
	});

	it("catches timer heldIds errors safely, bounds contention separately from save errors, and reconciles capacity/aborts", async () => {
		const { dir, store } = createTempStore();
		store.upsertBot({ agentId: "ops-lead", leader: true });
		store.upsertBot({ agentId: "sub-bot", createdBy: "ops-lead" });

		// 1) Rotating attemptId fences stale abort, while matched abort reconciles already-committed destinations.
		const firstAttempt = beginRoutedBotNotice(
			dir,
			"sub-bot",
			"race-1",
			() => "ops-lead",
			() => {},
		);
		expect(firstAttempt.status).toBe("target");
		const resumedAttempt = beginRoutedBotNotice(
			dir,
			"sub-bot",
			"race-1",
			() => "ops-lead",
			() => {},
		);
		expect(resumedAttempt.status).toBe("target");
		if (firstAttempt.status !== "target" || resumedAttempt.status !== "target") throw new Error("expected target");
		expect(resumedAttempt.attemptId).not.toBe(firstAttempt.attemptId);

		// Stale attempt abort must NOT remove the resumed attempt's pin.
		abortRoutedBotNotice(
			dir,
			"sub-bot",
			"race-1",
			firstAttempt.attemptId,
			"ops-lead",
			"lead-route:sub-bot:race-1",
			() => {},
		);
		const pendingAfterStaleAbort = JSON.parse(
			readFileSync(join(botNoticesDir(dir, "sub-bot"), "routed-pending.json"), "utf8"),
		);
		expect(pendingAfterStaleAbort["race-1"]).toBeDefined();

		// When destination already committed, valid abort reconciles instead of discarding receipt.
		expect(
			keepBotNotice(
				dir,
				store,
				{ agentId: "ops-lead", text: "Committed", at: Date.now(), deliveryId: "lead-route:sub-bot:race-1" },
				true,
				() => {},
			),
		).toBe(true);
		abortRoutedBotNotice(
			dir,
			"sub-bot",
			"race-1",
			resumedAttempt.attemptId,
			"ops-lead",
			"lead-route:sub-bot:race-1",
			() => {},
		);
		expect(JSON.parse(readFileSync(join(botNoticesDir(dir, "sub-bot"), "delivered.json"), "utf8"))).toContain(
			"race-1",
		);

		// 2) Full pending ledger refuses eviction of fresh unresolved pins, reconciles committed destinations,
		// preserves malformed destination evidence without quarantining, and reclaims confirmed-absent stale pins.
		store.upsertBot({ agentId: "cap-bot", createdBy: "ops-lead" });
		const freshNow = Date.now();
		const capEntries: Record<string, { target: string; attemptId: string; pinnedAt: number }> = {};
		for (let i = 0; i < 128; i++)
			capEntries[`pending-${i}`] = { target: "ops-lead", attemptId: `att-${i}`, pinnedAt: freshNow };
		mkdirSync(botNoticesDir(dir, "cap-bot"), { recursive: true });
		writeFileSync(join(botNoticesDir(dir, "cap-bot"), "routed-pending.json"), JSON.stringify(capEntries));
		expect(
			beginRoutedBotNotice(
				dir,
				"cap-bot",
				"overflow-blocked",
				() => "ops-lead",
				() => {},
			).status,
		).toBe("contended");
		expect(
			keepBotNotice(
				dir,
				store,
				{
					agentId: "ops-lead",
					text: "Committed 0",
					at: Date.now(),
					deliveryId: "lead-route:cap-bot:pending-0",
				},
				true,
				() => {},
			),
		).toBe(true);
		const unblocked = beginRoutedBotNotice(
			dir,
			"cap-bot",
			"overflow-allowed",
			() => "ops-lead",
			() => {},
		);
		expect(unblocked.status).toBe("target");
		const remainingCap = JSON.parse(readFileSync(join(botNoticesDir(dir, "cap-bot"), "routed-pending.json"), "utf8"));
		expect(remainingCap["pending-0"]).toBeUndefined();
		expect(remainingCap["pending-1"]).toBeDefined();
		expect(remainingCap["overflow-allowed"]).toBeDefined();

		// 2b) Non-mutating commitment check never quarantines destination malformed files; incomplete aborts fail closed.
		store.upsertBot({ agentId: "corrupt-dest-lead", leader: true });
		store.upsertBot({ agentId: "corrupt-origin", createdBy: "corrupt-dest-lead" });
		const destNoticesDir = botNoticesDir(dir, "corrupt-dest-lead");
		mkdirSync(destNoticesDir, { recursive: true });
		const malformedDelivered = join(destNoticesDir, "delivered.json");
		const malformedNotice = join(destNoticesDir, "000000000001000-00000000-0000-0000-0000-000000000001.json");
		writeFileSync(malformedDelivered, "{corrupt");
		writeFileSync(malformedNotice, "{bad-json");
		const raceAttempt = beginRoutedBotNotice(
			dir,
			"corrupt-origin",
			"inc-1",
			() => "corrupt-dest-lead",
			() => {},
		);
		if (raceAttempt.status !== "target") throw new Error("expected target");
		abortRoutedBotNotice(
			dir,
			"corrupt-origin",
			"inc-1",
			raceAttempt.attemptId,
			"corrupt-dest-lead",
			"lead-route:corrupt-origin:inc-1",
			() => {},
		);
		expect(existsSync(malformedDelivered)).toBe(true);
		expect(existsSync(malformedNotice)).toBe(true);
		expect(existsSync(`${malformedDelivered}.unreadable`)).toBe(false);
		expect(existsSync(`${malformedNotice}.unreadable`)).toBe(false);
		const incompletePending = JSON.parse(
			readFileSync(join(botNoticesDir(dir, "corrupt-origin"), "routed-pending.json"), "utf8"),
		);
		expect(incompletePending["inc-1"]).toBeDefined();

		// 2c) Resumed write hitting permanent failure aborts its pin immediately; stale absent pins reclaim at capacity.
		store.upsertBot({ agentId: "fail-lead", leader: true });
		store.upsertBot({ agentId: "fail-origin", createdBy: "fail-lead" });
		const failPorts = { agentDir: () => dir, store: () => store, warn: () => {}, changed: () => {} };
		const contendedLeadLock = acquireFileLockSync(join(botNoticesDir(dir, "fail-lead"), "delivered.json"), {
			createParentDirectories: true,
		});
		try {
			expect(routeBotNoticeWithStatus(failPorts, "fail-origin", "Held initially", true, "perm-fail-1")).toBe(
				"contended",
			);
		} finally {
			contendedLeadLock();
		}
		faultHooks.writeFileAtomicSync = (target, content, opts, original) => {
			if (target.startsWith(botNoticesDir(dir, "fail-lead"))) {
				throw new Error("ENOSPC");
			}
			return original(target, content, opts);
		};
		try {
			expect(routeBotNoticeWithStatus(failPorts, "fail-origin", "Permanent failure", true, "perm-fail-1")).toBe(
				"failed",
			);
		} finally {
			faultHooks.writeFileAtomicSync = undefined;
		}
		const afterPermFailPending = JSON.parse(
			readFileSync(join(botNoticesDir(dir, "fail-origin"), "routed-pending.json"), "utf8"),
		);
		expect(afterPermFailPending["perm-fail-1"]).toBeUndefined();

		const staleNow = Date.now();
		const staleEntries: Record<string, { target: string; attemptId: string; pinnedAt: number }> = {
			"stale-0": { target: "ops-lead", attemptId: "stale-att", pinnedAt: staleNow - 20 * 60_000 },
		};
		for (let i = 1; i < 128; i++)
			staleEntries[`fresh-${i}`] = { target: "ops-lead", attemptId: `f-${i}`, pinnedAt: staleNow };
		writeFileSync(join(botNoticesDir(dir, "cap-bot"), "routed-pending.json"), JSON.stringify(staleEntries));
		const reclaimed = beginRoutedBotNotice(
			dir,
			"cap-bot",
			"after-stale-reclaim",
			() => "ops-lead",
			() => {},
			staleNow,
		);
		expect(reclaimed.status).toBe("target");
		const afterStalePending = JSON.parse(
			readFileSync(join(botNoticesDir(dir, "cap-bot"), "routed-pending.json"), "utf8"),
		);
		expect(afterStalePending["stale-0"]).toBeUndefined();
		expect(afterStalePending["fresh-1"]).toBeDefined();
		expect(afterStalePending["after-stale-reclaim"]).toBeDefined();

		// 3) heldIds failure during timer backoff does not throw uncaught; contention uses its own 8-try budget and
		// resists premature exhaustion from onEntriesPersisted.
		let persistedListener: (() => void) | undefined;
		const lookupWarnings: string[] = [];
		const lookupLost = vi.fn();
		let throwHeldIds = false;
		const lookupManager = {
			getSessionId: () => "bot-err-sess",
			isPersisted: () => false,
			isPersistenceStateUncertain: () => false,
			getParentInput: () => undefined,
			onEntriesPersisted: (cb: () => void) => {
				persistedListener = cb;
				return () => {};
			},
			onObserverError: () => () => {},
			onSessionChange: () => () => {},
		} as never;
		let keepCalls = 0;
		const failController = new HarnessNoticeController({
			getSessionManager: () => lookupManager,
			destination: harnessNoticeDestination("owner-line", {
				heldIds: () => {
					if (throwHeldIds) throw new Error("EIO scanning notices");
					return new Set();
				},
				keep: () => {
					keepCalls++;
					throwHeldIds = true;
					return "retry";
				},
			}),
			deliver: async () => ({ entryId: "e1", sessionId: "bot-err-sess" }),
			warn: (msg) => lookupWarnings.push(msg),
		});
		failController.observe("worker-login", () => ({ reason: "err-loop", text: "Fail cleanly" }), lookupLost);
		const failDeadline = Date.now() + 1_500;
		while (lookupLost.mock.calls.length === 0 && Date.now() < failDeadline) {
			await new Promise((r) => setTimeout(r, 15));
		}
		failController.close();
		expect(keepCalls).toBe(1);
		expect(lookupLost).toHaveBeenCalledTimes(1);
		expect(lookupWarnings.some((w) => w.includes("EIO scanning notices"))).toBe(true);

		// 4) Sustained contention beyond 3 attempts recovers via contention budget and emits diagnostic on exhaustion.
		let contentionCalls = 0;
		const contendWarnings: string[] = [];
		const contendLost = vi.fn();
		const contendController = new HarnessNoticeController({
			getSessionManager: () => lookupManager,
			destination: harnessNoticeDestination("owner-line", {
				heldIds: () => new Set(),
				keep: () => {
					contentionCalls++;
					persistedListener?.();
					return contentionCalls < 5 ? "retry" : true;
				},
			}),
			deliver: async () => ({ entryId: "e1", sessionId: "bot-err-sess" }),
			warn: (msg) => contendWarnings.push(msg),
		});
		contendController.observe("worker-login", () => ({ reason: "contend-recover", text: "Recovers" }), contendLost);
		const recoverDeadline = Date.now() + 2_000;
		while (contentionCalls < 5 && Date.now() < recoverDeadline) {
			await new Promise((r) => setTimeout(r, 15));
		}
		contendController.close();
		expect(contentionCalls).toBe(5);
		expect(contendLost).not.toHaveBeenCalled();

		const exhaustLost = vi.fn();
		const exhaustWarnings: string[] = [];
		const exhaustController = new HarnessNoticeController({
			getSessionManager: () => lookupManager,
			destination: harnessNoticeDestination("owner-line", {
				heldIds: () => new Set(),
				keep: () => "retry",
			}),
			deliver: async () => ({ entryId: "e1", sessionId: "bot-err-sess" }),
			warn: (msg) => exhaustWarnings.push(msg),
		});
		exhaustController.observe(
			"worker-login",
			() => ({ reason: "contend-exhaust", text: "Drops loudly" }),
			exhaustLost,
		);
		const exhaustDeadline = Date.now() + 4_500;
		while (exhaustLost.mock.calls.length === 0 && Date.now() < exhaustDeadline) {
			await new Promise((r) => setTimeout(r, 25));
		}
		exhaustController.close();
		expect(exhaustLost).toHaveBeenCalledTimes(1);
		expect(exhaustWarnings.some((w) => w.includes("contended"))).toBe(true);

		// 5) Unlocked heldIds() does NOT quarantine malformed delivered.json; reconciled abort returns "kept" (no loss).
		store.upsertBot({ agentId: "ro-bot" });
		const roDelivered = join(botNoticesDir(dir, "ro-bot"), "delivered.json");
		mkdirSync(botNoticesDir(dir, "ro-bot"), { recursive: true });
		writeFileSync(roDelivered, "{malformed");
		const roWarnings: string[] = [];
		const roLine = botNoticeLine(dir, "ro-bot", { keep: () => true, warn: (msg) => roWarnings.push(msg) });
		expect(roLine.heldIds().size).toBe(0);
		expect(existsSync(roDelivered)).toBe(true);
		expect(existsSync(`${roDelivered}.unreadable`)).toBe(false);
		expect(roWarnings.length).toBeGreaterThan(0);
		expect(completeRoutedBotNotice(dir, "ro-bot", "id", () => {})).toBe("failed");
		expect(readFileSync(`${roDelivered}.unreadable`, "utf8")).toBe("{malformed");

		store.upsertBot({ agentId: "rec-lead", leader: true });
		store.upsertBot({ agentId: "rec-sub", createdBy: "rec-lead" });
		const ctrlDeliveryId = harnessNoticeDeliveryId("bot-err-sess", "worker-login", "rec-ctrl", 0);
		mkdirSync(botNoticesDir(dir, "rec-lead"), { recursive: true });
		writeFileSync(
			join(botNoticesDir(dir, "rec-lead"), "delivered.json"),
			JSON.stringify(["lead-route:rec-sub:rec-1", `lead-route:rec-sub:${ctrlDeliveryId}`]),
		);
		const recPorts = { agentDir: () => dir, store: () => store, warn: () => {}, changed: () => {} };
		faultHooks.withFileLockSync = (target, fn, opts, original) => {
			if (target === join(botNoticesDir(dir, "rec-lead"), "delivered.json")) {
				throw new Error("EIO lock on destination");
			}
			return original(target, fn, opts);
		};
		const recLost = vi.fn();
		const missingLost = vi.fn();
		const recLine = botNoticeLine(dir, "rec-sub", {
			keep: (text, id) => routeBotNoticeForOwnerLine(recPorts, "rec-sub", text, true, id),
			warn: () => {},
		});
		const recController = new HarnessNoticeController({
			getSessionManager: () => lookupManager,
			destination: harnessNoticeDestination("owner-line", recLine),
			deliver: async () => ({ entryId: "e1", sessionId: "bot-err-sess" }),
			warn: () => {},
		});
		try {
			expect(routeBotNoticeWithStatus(recPorts, "rec-sub", "Already at lead", true, "rec-1")).toBe("kept");
			expect(JSON.parse(readFileSync(join(botNoticesDir(dir, "rec-sub"), "delivered.json"), "utf8"))).toContain(
				"rec-1",
			);
			recController.observe("worker-login", () => ({ reason: "rec-ctrl", text: "Already at lead 2" }), recLost);
			recController.observe(
				"worker-login",
				() => ({ reason: "rec-missing", text: "Unseeded failure" }),
				missingLost,
			);
			await new Promise((r) => setTimeout(r, 40));
		} finally {
			recController.close();
			faultHooks.withFileLockSync = undefined;
		}
		expect(recLost).not.toHaveBeenCalled();
		expect(missingLost).toHaveBeenCalledTimes(1);

		// Post-commit origin bookkeeping failure never reports loss after destination committed; incomplete abort stays contended.
		store.upsertBot({ agentId: "post-lead", leader: true });
		store.upsertBot({ agentId: "post-sub", createdBy: "post-lead" });
		let originLockCalls = 0;
		faultHooks.withFileLockSync = (target, fn, opts, original) => {
			if (target === join(botNoticesDir(dir, "post-sub"), "delivered.json")) {
				originLockCalls++;
				if (originLockCalls === 2) throw new Error("EIO origin receipt");
			}
			return original(target, fn, opts);
		};
		try {
			expect(
				routeBotNoticeWithStatus(
					{ agentDir: () => dir, store: () => store, warn: () => {}, changed: () => {} },
					"post-sub",
					"Post commit note",
					true,
					"post-1",
				),
			).toBe("kept");
		} finally {
			faultHooks.withFileLockSync = undefined;
		}

		// Replay of a pinned committed route under REAL OS destination + origin lock contention reconciles as "kept" and heldIds includes it.
		const releasePostDestLock = acquireFileLockSync(join(botNoticesDir(dir, "post-lead"), "delivered.json"), {
			createParentDirectories: true,
		});
		const releasePostOriginLock = acquireFileLockSync(join(botNoticesDir(dir, "post-sub"), "delivered.json"), {
			createParentDirectories: true,
		});
		try {
			expect(
				botNoticeLine(dir, "post-sub", { keep: () => true, warn: () => {} })
					.heldIds()
					.has("post-1"),
			).toBe(true);
			expect(
				routeBotNoticeWithStatus(
					{ agentDir: () => dir, store: () => store, warn: () => {}, changed: () => {} },
					"post-sub",
					"Post commit note",
					true,
					"post-1",
				),
			).toBe("kept");
		} finally {
			releasePostOriginLock();
			releasePostDestLock();
		}

		// Contended unkeyed warning under REAL OS lock contention surfaces through warn AND all-scoped warning bypasses Root filter.
		store.upsertBot({ agentId: "warn-lead", leader: true });
		store.upsertBot({ agentId: "warn-sub", createdBy: "warn-lead" });
		const unkeyedWarnings: string[] = [];
		const releaseWarnLeadLock = acquireFileLockSync(join(botNoticesDir(dir, "warn-lead"), "delivered.json"), {
			createParentDirectories: true,
		});
		try {
			expect(
				routeBotNoticeWithStatus(
					{ agentDir: () => dir, store: () => store, warn: (m) => unkeyedWarnings.push(m), changed: () => {} },
					"warn-sub",
					"Turn over budget",
					true,
				),
			).toBe("contended");
		} finally {
			releaseWarnLeadLock();
		}
		expect(unkeyedWarnings.some((w) => w.includes("Turn over budget"))).toBe(true);

		initTheme("dark");
		const scopedLane = new ActivityLaneComponent(
			theme,
			() => {},
			2_000,
			() => 1_000,
		);
		scopedLane.setRootChatActive(false);
		const shownErrors: string[] = [];
		const eventCtrl = new InteractiveEventController({
			hasHumanAudience: true,
			ui: { requestRender() {} } as never,
			footer: { invalidate() {} } as never,
			footerDataProvider: {} as never,
			defaultEditor: {} as never,
			statusContainer: new Container(),
			chatContainer: new Container(),
			activityLane: scopedLane,
			isInitialized: () => true,
			init: async () => {},
			showError: (msg: string) => shownErrors.push(msg),
			refreshActivityLane() {},
			updateTerminalTitle() {},
			updateEditorBorderColor() {},
		} as never);
		try {
			await eventCtrl.handle({ type: "warning", message: "Root background noise" });
			expect(shownErrors).toHaveLength(0);
			expect(scopedLane.readStatusRow()).toBeUndefined();

			await eventCtrl.handle({ type: "warning", message: unkeyedWarnings[0]!, scope: "all" });
			expect(shownErrors).toEqual([unkeyedWarnings[0]!]);
			expect(stripVTControlCharacters(scopedLane.readStatusRow()?.render(120) ?? "").trim().length).toBeGreaterThan(
				0,
			);
		} finally {
			scopedLane.dispose();
		}

		store.upsertBot({ agentId: "inc-lead", leader: true });
		store.upsertBot({ agentId: "inc-sub", createdBy: "inc-lead" });
		mkdirSync(botNoticesDir(dir, "inc-lead"), { recursive: true });
		writeFileSync(join(botNoticesDir(dir, "inc-lead"), "delivered.json"), "{bad-json");
		faultHooks.withFileLockSync = (target, fn, opts, original) => {
			if (target === join(botNoticesDir(dir, "inc-lead"), "delivered.json")) {
				throw new Error("EIO inc destination lock");
			}
			return original(target, fn, opts);
		};
		try {
			expect(
				routeBotNoticeForOwnerLine(
					{ agentDir: () => dir, store: () => store, warn: () => {}, changed: () => {} },
					"inc-sub",
					"Uncertain lead note",
					true,
					"inc-1",
				),
			).toBe("retry");
			const pinnedRoutes = JSON.parse(
				readFileSync(join(botNoticesDir(dir, "inc-sub"), "routed-pending.json"), "utf8"),
			) as Record<string, { target?: string }>;
			expect(pinnedRoutes["inc-1"]?.target).toBe("inc-lead");
		} finally {
			faultHooks.withFileLockSync = undefined;
		}

		// Marked unread notice survives 18 informational notices under retention AND renders from roster fallback if removed from disk.
		store.upsertBot({ agentId: "ret-bot" });
		expect(
			keepBotNoticeWithStatus(
				dir,
				store,
				{ agentId: "ret-bot", text: "Critical unread warning", at: 1_000, deliveryId: "ret-marked" },
				true,
				() => {},
			),
		).toBe("kept");
		const retainedMarkedId = store.getBot("ret-bot")!.lastNotice!.id!;
		for (let i = 0; i < 18; i++) {
			expect(
				keepBotNoticeWithStatus(
					dir,
					store,
					{ agentId: "ret-bot", text: `Info notice ${i}`, at: 2_000 + i },
					false,
					() => {},
				),
			).toBe("kept");
		}
		const retainedFiles = readdirSync(botNoticesDir(dir, "ret-bot")).filter((name) =>
			/^\d{15}-[0-9a-f-]{36}\.json$/.test(name),
		);
		expect(retainedFiles.length).toBeLessThanOrEqual(16);
		expect(retainedFiles.some((name) => name.endsWith(`-${retainedMarkedId}.json`))).toBe(true);
		// Even if its file is absent from disk, BotChatTranscript materializes bot.lastNotice with botNoticeId so ack succeeds.
		for (const file of retainedFiles) rmSync(join(botNoticesDir(dir, "ret-bot"), file), { force: true });
		const retTranscript = new BotChatTranscript(
			{ runtime: () => "ret-bot" },
			{
				getBotTeamStore: () => store,
				getRemoteHub: () => ({ chat: () => [] }),
				openWorkerTranscript: () => undefined,
				getLaneRecords: () => [],
				botSessions: {
					readMessages: () => undefined,
					readHistory: () => ({ runs: [], pending: false }),
					readInbox: () => ({ waiting: [], refused: [] }),
					readNotices: (id) => readBotNotices(dir, id, () => {}).map((r) => r.message),
				},
			},
		);
		expect(
			retTranscript
				.readBotChatMessages("ret-bot")
				.some(
					(m) =>
						m.role === "custom" &&
						(m.details as { botNoticeId?: unknown } | undefined)?.botNoticeId === retainedMarkedId,
				),
		).toBe(true);
		store.acknowledgeBotInbox("ret-bot", { replyIds: [], noticeIds: [retainedMarkedId] });
		expect(botNoticeUnread(store.getBot("ret-bot")!)).toBe(false);

		// Recipient notice write AND roster markBotNotice run under the same recipient delivery lock for both keyed and unkeyed writes.
		store.upsertBot({ agentId: "lock-bot" });
		const lockTarget = join(botNoticesDir(dir, "lock-bot"), "delivered.json");
		const observedLocks: boolean[] = [];
		const guardedStore = {
			getBot: (id: string) => store.getBot(id),
			recordBotNotice: (id: string, mark: { id?: string; at: number; text: string }) => {
				observedLocks.push(currentSynchronousFileLockScope(lockTarget) !== undefined);
				store.recordBotNotice(id, mark);
			},
		};
		expect(
			keepBotNoticeWithStatus(
				dir,
				guardedStore,
				{ agentId: "lock-bot", text: "Keyed under lock", at: 1_000, deliveryId: "lock-k1" },
				true,
				() => {},
			),
		).toBe("kept");
		expect(
			keepBotNoticeWithStatus(
				dir,
				guardedStore,
				{ agentId: "lock-bot", text: "Unkeyed under lock", at: 2_000 },
				true,
				() => {},
			),
		).toBe("kept");
		expect(observedLocks).toEqual([true, true]);

		// 6) Same-text distinct notice IDs update store identity & invalidate chronology; repeated warnings coalesce cleanly.
		store.upsertBot({ agentId: "coalesce-bot" });
		expect(
			keepBotNotice(
				dir,
				store,
				{ agentId: "coalesce-bot", text: "Same notice", at: 1_000, deliveryId: "d-1" },
				true,
				() => {},
			),
		).toBe(true);
		const firstNoticeId = store.getBot("coalesce-bot")?.lastNotice?.id;
		expect(firstNoticeId).toBeDefined();
		// Same-text distinct episode advances lastNotice.id rather than retaining the older ID.
		expect(
			keepBotNotice(
				dir,
				store,
				{ agentId: "coalesce-bot", text: "Same notice", at: 1_000, deliveryId: "d-2" },
				true,
				() => {},
			),
		).toBe(true);
		const secondNoticeId = store.getBot("coalesce-bot")?.lastNotice?.id;
		expect(secondNoticeId).toBeDefined();
		expect(secondNoticeId).not.toBe(firstNoticeId);

		// Chronology invalidates earlierOnly cache when same-text/same-timestamp inbox changes botNoticeId.
		const chrono = new BotChatChronology();
		const earlierChrono: AgentMessage[] = [{ role: "user", content: "earlier", timestamp: 500 }];
		const v1 = chrono.view(
			earlierChrono,
			[],
			[
				{
					role: "custom",
					customType: "bot-inbox",
					content: "Same notice",
					display: true,
					details: { botNoticeId: firstNoticeId },
					timestamp: 1_000,
				},
			],
		);
		const v2 = chrono.view(
			earlierChrono,
			[],
			[
				{
					role: "custom",
					customType: "bot-inbox",
					content: "Same notice",
					display: true,
					details: { botNoticeId: secondNoticeId },
					timestamp: 1_000,
				},
			],
		);
		expect(v2).not.toBe(v1);

		// Repeated un-deduped warnings coalesce without writing duplicate files or pruning the unread anchor.
		const countBeforeCoalesce = readBotNotices(dir, "coalesce-bot", () => {}).length;
		expect(
			keepBotNotice(dir, store, { agentId: "coalesce-bot", text: "Same notice", at: 1_001 }, true, () => {}),
		).toBe(true);
		expect(readBotNotices(dir, "coalesce-bot", () => {})).toHaveLength(countBeforeCoalesce);
		expect(store.getBot("coalesce-bot")?.lastNotice?.id).toBe(secondNoticeId);
	});
});

describe("shouldDisplayCustomMessageInChat and ActivityLane root scoping", () => {
	it("keeps owner-actionable Root defaults including routine-snag/continuous-chat-accounting and preserves Root history", () => {
		const internalNotice = {
			customType: HARNESS_NOTICE_CUSTOM_TYPE,
			details: { parentInput: true, originalDetails: { kind: "proactive-review" } },
		};
		const explicitInternal = {
			customType: HARNESS_NOTICE_CUSTOM_TYPE,
			details: { kind: "worker-login", audience: "internal" },
		};
		const explicitOwner = {
			customType: HARNESS_NOTICE_CUSTOM_TYPE,
			details: { kind: "proactive-review", audience: "owner" },
		};
		const spendNotice = { customType: HARNESS_NOTICE_CUSTOM_TYPE, details: { kind: "fleet-spend-brake" } };
		const pausedRoutine = { customType: HARNESS_NOTICE_CUSTOM_TYPE, details: { kind: "routine-paused" } };
		const snagNotice = { customType: HARNESS_NOTICE_CUSTOM_TYPE, details: { kind: "routine-snag" } };
		const accountingHold = {
			customType: HARNESS_NOTICE_CUSTOM_TYPE,
			details: { kind: "continuous-chat-accounting" },
		};
		const producedAccounting = continuousChatAccountingNotice({
			reasonKey: "k1",
			count: 1,
			sessionIds: ["sess-1"],
			circuits: [],
		});
		expect(
			typeof producedAccounting === "object" && "audience" in producedAccounting && producedAccounting.audience,
		).toBe("owner");

		// Archived Root history page keeps owner notices when rendered into a separate page container.
		const archiveContainer = new Container();
		const shownInArchive: AgentMessage[] = [];
		renderSavedHistoryRows(
			{
				records: [
					{
						id: "hist-1",
						message: {
							role: "custom",
							customType: HARNESS_NOTICE_CUSTOM_TYPE,
							content: "Paused",
							display: true,
							details: { kind: "routine-snag", audience: "owner" },
							timestamp: 1000,
						},
						oversized: false,
					},
				],
			} as never,
			archiveContainer,
			(message, entryId) => {
				const isRootArchive = entryId !== undefined;
				if (message.role === "custom" && shouldDisplayCustomMessageInChat(message, isRootArchive)) {
					shownInArchive.push(message);
				}
			},
		);
		expect(shownInArchive).toHaveLength(1);

		const authNotice = { customType: HARNESS_NOTICE_CUSTOM_TYPE, details: { kind: "worker-login" } };
		const channelNotice = { customType: HARNESS_NOTICE_CUSTOM_TYPE, details: { kind: "channel-state" } };
		const proactiveNote = { customType: PROACTIVE_NOTE_CUSTOM_TYPE };
		const botInbox = { customType: "bot-inbox" };
		const teamMessage = { customType: "team-message" };

		expect(shouldDisplayCustomMessageInChat(internalNotice, true)).toBe(false);
		expect(shouldDisplayCustomMessageInChat(explicitInternal, true)).toBe(false);
		expect(shouldDisplayCustomMessageInChat(explicitOwner, true)).toBe(true);
		expect(shouldDisplayCustomMessageInChat(spendNotice, true)).toBe(true);
		expect(shouldDisplayCustomMessageInChat(pausedRoutine, true)).toBe(true);
		expect(shouldDisplayCustomMessageInChat(snagNotice, true)).toBe(true);
		expect(shouldDisplayCustomMessageInChat(accountingHold, true)).toBe(true);
		expect(shouldDisplayCustomMessageInChat(authNotice, true)).toBe(true);
		expect(shouldDisplayCustomMessageInChat(channelNotice, true)).toBe(true);
		expect(shouldDisplayCustomMessageInChat(proactiveNote, true)).toBe(true);

		expect(shouldDisplayCustomMessageInChat(internalNotice, false)).toBe(false);
		expect(shouldDisplayCustomMessageInChat(spendNotice, false)).toBe(false);
		expect(shouldDisplayCustomMessageInChat(snagNotice, false)).toBe(false);
		expect(shouldDisplayCustomMessageInChat(authNotice, false)).toBe(false);
		expect(shouldDisplayCustomMessageInChat(proactiveNote, false)).toBe(false);
		expect(shouldDisplayCustomMessageInChat(botInbox, false)).toBe(true);
		expect(shouldDisplayCustomMessageInChat(teamMessage, false)).toBe(true);

		initTheme("dark");
		const lane = new ActivityLaneComponent(
			theme,
			() => {},
			2_000,
			() => 1_000,
		);
		try {
			lane.announce("Root operational warning", "warning", { chatScope: "root" });
			expect(stripVTControlCharacters(lane.readStatusRow()?.render(80) ?? "")).toContain("Root operational warning");
			lane.setRootChatActive(false);
			expect(lane.readStatusRow()).toBeUndefined();
			lane.announce("Background Root warning", "warning", { chatScope: "root" });
			expect(lane.readStatusRow()).toBeUndefined();
			lane.setRootChatActive(true);
			expect(stripVTControlCharacters(lane.readStatusRow()?.render(80) ?? "")).toContain("Background Root warning");
			lane.announce("Shared UI status", "neutral");
			lane.setRootChatActive(false);
			expect(stripVTControlCharacters(lane.readStatusRow()?.render(80) ?? "")).toContain("Shared UI status");
		} finally {
			lane.dispose();
		}
	});
});

describe("BotChatTranscript, TargetChatViewRegistry, and BotTeamChatController", () => {
	it("keeps room chat and memory in the current generation, with legacy messages visible only to the owner", () => {
		const { store } = createTempStore();
		store.upsertBot({ agentId: "member" });
		const team = store.upsertTeam({ teamId: "room", memberAgentIds: ["member"] });
		store.upsertBot({ agentId: "member", remote: true });
		const incarnation = teamIncarnation(team);
		const current = store.appendScopedTeamMessage(
			{
				teamId: "room",
				messageId: "now",
				text: "Current",
				timestamp: 3,
				sender: { kind: "operator" },
				targetAgentIds: ["member"],
				deliveries: [],
			},
			incarnation,
		);
		vi.spyOn(store, "listTeamMessages").mockReturnValue([
			{ ...current, text: "Replaced", messageId: "old", timestamp: 1, teamIncarnationId: "old" },
			{ ...current, text: "Legacy", messageId: "legacy", timestamp: 2, teamIncarnationId: undefined },
			current,
		]);
		const chat = vi.fn(() => []);
		const transcript = new BotChatTranscript(
			{ runtime: () => "room-runtime" },
			{
				getBotTeamStore: () => store,
				getRemoteHub: () => ({ chat }),
				openWorkerTranscript: () => undefined,
				getLaneRecords: () => [],
				botSessions: {} as never,
			},
		);
		expect(transcript.readTeamChatMessages("room")).toMatchObject([
			{ content: "Legacy", details: { teamIncarnationId: incarnation } },
			{ content: "Current" },
		]);
		expect(transcript.readBotChatMessages("member", "room")).toMatchObject([
			{ content: [{ text: "[Team room] Legacy" }] },
			{ content: [{ text: "[Team room] Current" }] },
		]);
		expect(chat).not.toHaveBeenCalled();
		transcript.readBotChatMessages("member");
		expect(chat).toHaveBeenCalledWith("member");
		const memory = store.composeBotUnifiedMemoryContext("member", "room", incarnation);
		expect(memory.memoryFiles).toEqual([team.memoryFilePath]);
		expect(memory.promptBlock).toContain("Current");
		expect(memory.promptBlock).not.toMatch(/Replaced|Legacy/);
		store.deleteTeam("room");
		expect(transcript.readTeamChatMessages("room")).toEqual([]);
		store.upsertBot({ agentId: "replacement" });
		store.upsertTeam({ teamId: "room", memberAgentIds: ["replacement"] });
		expect(() => store.composeBotUnifiedMemoryContext("member", "room", incarnation)).toThrow(/generation/);
	});

	it("records a worker-bound send once and skips the unused startup memory on a follow-up", async () => {
		const { store } = createTempStore();
		store.upsertBot({ agentId: "member" });
		const recorded = vi.spyOn(store, "ensureBotForDispatch");
		const startup = vi.spyOn(store, "composeBotUnifiedMemoryContext");
		const manager = { getSessionId: () => "owner", captureBranchContext: () => () => {} } as never;
		const dispatch = new BotOperatorDispatch(
			{
				getSessionManager: () => manager,
				isDisposed: () => false,
				getSettingsManager: () => {
					throw new Error("unexpected start");
				},
			},
			{ runtime: () => "active", bind: () => {} },
			{
				getBotTeamStore: () => store,
				botSessions: { runsAsSession: () => false },
				listWorkerAgents: () => [{ agentId: "active", status: "running" }],
				followUpSessionRootWorkerAgent: () => ({ started: true, messageId: "sent" }),
			} as never,
		);
		expect(await dispatch.sendOperatorMessageToBot("member", "hello")).toMatchObject({ mode: "followed_up" });
		expect(recorded).toHaveBeenCalledTimes(1);
		expect(startup).not.toHaveBeenCalled();
	});

	it("leaves due group schedules for a matching root without publishing a daemon message", () => {
		const { store } = createTempStore();
		store.upsertBot({ agentId: "member" });
		const team = store.upsertTeam({ teamId: "room", memberAgentIds: ["member"] });
		const nowMs = Date.now();
		const at = nowMs + 60_000;
		for (const routineId of ["first", "second"]) {
			store.upsertRoutine({
				routineId,
				target: { kind: "team", teamId: team.teamId, teamIncarnationId: team.incarnationId },
				teamProjectCwd: process.cwd(),
				prompt: routineId,
				schedule: { kind: "interval", intervalMs: 60_000 },
				nowMs,
			});
		}
		let commits = 0;
		faultHooks.writeFileAtomicSync = (file, content, options, write) => {
			if (file === store.getStoreFilePath()) commits++;
			write(file, content, options);
		};
		expect(store.queueDueRoutinesForDaemon(at)).toBe(0);
		expect(store.queueDueRoutinesForDaemon(at)).toBe(0);
		expect(commits).toBe(0);
		expect(store.listTeamMessages(team.teamId)).toEqual([]);
	});

	it("preserves stored notices, keeps distinct parent-session runs for same runtime, and handles live worker errors", () => {
		const { store } = createTempStore();
		store.upsertBot({ agentId: "lead-bot", leader: true });
		store.upsertBot({ agentId: "sub-worker", createdBy: "lead-bot" });

		const liveMsg: AgentMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Live in-memory reply" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage: {
				totalTokens: 0,
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
			stopReason: "stop",
			timestamp: 2000,
		};
		const otherParentSameRuntimeMsg: AgentMessage = {
			...liveMsg,
			content: [{ type: "text", text: "Other parent run with same runtime" }],
			timestamp: 1000,
		};
		const dupDiskLiveMsg: AgentMessage = {
			...liveMsg,
			content: [{ type: "text", text: "Disk copy of live run" }],
			timestamp: 1500,
		};

		const history = {
			runs: [
				{
					sessionFile: "/tmp/sessions/parent-a/worker.jsonl",
					runtime: "rt-shared",
					messages: [otherParentSameRuntimeMsg],
				},
				{
					sessionFile: "/tmp/sessions/parent-b/worker.jsonl",
					runtime: "rt-shared",
					messages: [dupDiskLiveMsg],
				},
			],
			pending: false,
		};

		const getProviderContext = vi.fn((_opts?: { readonly maxMessages?: number }) => ({ messages: [liveMsg] }));
		const transcript = new BotChatTranscript(
			{ runtime: () => "rt-shared" },
			{
				getBotTeamStore: () => store,
				getRemoteHub: () => ({ chat: () => [] }),
				openWorkerTranscript: () =>
					({
						getProviderContext,
						getResumeContext: () => ({ sessionFile: "/tmp/sessions/parent-b/worker.jsonl" }),
					}) as never,
				getLaneRecords: () => [],
				botSessions: {
					readMessages: () => undefined,
					readHistory: () => history,
					readInbox: () => ({ waiting: [], refused: [] }),
					readNotices: () => [
						{ version: 1, id: "n1", agentId: "sub-worker", text: "Stored earlier notice", at: 3000 },
					],
				},
			},
		);

		const messages = transcript.viewBotChatMessages("sub-worker");
		expect(getProviderContext).toHaveBeenCalledWith({ maxMessages: MAX_HISTORY_MESSAGES });
		// Unchanged live worker messages reuse cached projection & merged reference even when bot has no current session.
		expect(transcript.viewBotChatMessages("sub-worker")).toBe(messages);

		const texts = messages.map((m) =>
			m.role === "assistant"
				? m.content.map((p) => (p.type === "text" ? p.text : "")).join("")
				: m.role === "custom"
					? String(m.content)
					: "",
		);
		expect(texts).toContain("Other parent run with same runtime");
		expect(texts).toContain("Live in-memory reply");
		expect(texts).not.toContain("Disk copy of live run");
		expect(texts).toContain("Stored earlier notice");

		// Live worker transcripts are bounded to MAX_HISTORY_MESSAGES just like saved worker history.
		const hugeLive = Array.from({ length: MAX_HISTORY_MESSAGES + 25 }, (_, index) => ({
			...liveMsg,
			content: [{ type: "text" as const, text: `msg-${index}` }],
			timestamp: 10_000 + index,
		}));
		const boundedTranscript = new BotChatTranscript(
			{ runtime: () => "rt-huge" },
			{
				getBotTeamStore: () => store,
				getRemoteHub: () => ({ chat: () => [] }),
				openWorkerTranscript: () =>
					({
						getProviderContext: () => ({ messages: hugeLive }),
						getResumeContext: () => ({ sessionFile: "/tmp/sessions/parent-b/huge.jsonl" }),
					}) as never,
				getLaneRecords: () => [],
				botSessions: {
					readMessages: () => undefined,
					readHistory: () => ({ runs: [], pending: false }),
					readInbox: () => ({ waiting: [], refused: [] }),
					readNotices: () => [],
				},
			},
		);
		expect(boundedTranscript.viewBotChatMessages("sub-worker")).toHaveLength(MAX_HISTORY_MESSAGES);

		// A missing/throwing live worker transcript degrades cleanly without dropping stored history or notices.
		const throwingTranscript = new BotChatTranscript(
			{ runtime: () => "rt-shared" },
			{
				getBotTeamStore: () => store,
				getRemoteHub: () => ({ chat: () => [] }),
				openWorkerTranscript: () => {
					throw new Error("missing live worker transcript");
				},
				getLaneRecords: () => [],
				botSessions: {
					readMessages: () => undefined,
					readHistory: () => history,
					readInbox: () => ({ waiting: [], refused: [] }),
					readNotices: () => [],
				},
			},
		);
		expect(throwingTranscript.viewBotChatMessages("sub-worker")).toHaveLength(2);

		const followed: AgentMessage[] = [otherParentSameRuntimeMsg];
		followedBotTranscript(followed);
		const emptyHistory = { runs: [], pending: false };
		const preservedTranscript = new BotChatTranscript(
			{ runtime: (id) => `rt-${id}` },
			{
				getBotTeamStore: () => store,
				getRemoteHub: () => ({ chat: () => [] }),
				openWorkerTranscript: () => undefined,
				getLaneRecords: () => [],
				botSessions: {
					readMessages: () => followed,
					readHistory: () => emptyHistory,
					readInbox: () => ({ waiting: [], refused: [] }),
					readNotices: () => [],
				},
			},
		);
		expect(preservedTranscript.viewBotChatMessages("lead-bot")).toBe(followed);

		// Bounded live provider inspection deeply freezes nested fields (even unpersisted) and validates maxMessages.
		const historyProvider = new WorkerTranscriptProviderHistory();
		const nestedSource: AgentMessage = {
			...liveMsg,
			content: [{ type: "text", text: "Immutable nested text" }],
		};
		const inspectManager = {
			readSessionContext: (
				fn: (ctx: {
					thinkingLevel: string;
					model: { provider: string; modelId: string };
					messages: AgentMessage[];
				}) => unknown,
			) =>
				fn({
					thinkingLevel: "off",
					model: { provider: "anthropic", modelId: "claude-sonnet" },
					messages: [otherParentSameRuntimeMsg, nestedSource],
				}),
		} as never;
		const frozenContext = historyProvider.inspect({}, inspectManager, false, { maxMessages: 1 });
		expect(Object.isFrozen(frozenContext)).toBe(true);
		expect(Object.isFrozen(frozenContext.messages)).toBe(true);
		expect(Object.isFrozen(frozenContext.model)).toBe(true);
		expect(Object.isFrozen(frozenContext.messages[0])).toBe(true);
		expect(frozenContext.messages).toHaveLength(1);
		expect(() => (frozenContext.messages as AgentMessage[]).push(liveMsg)).toThrow();
		expect(() => {
			(frozenContext.messages[0] as unknown as { content: { text: string }[] }).content[0]!.text = "mutated";
		}).toThrow();
		expect(
			(
				historyProvider.inspect({}, inspectManager, false, { maxMessages: 1 }).messages[0] as unknown as {
					content: { text: string }[];
				}
			).content[0]?.text,
		).toBe("Immutable nested text");
		expect(() => historyProvider.inspect({}, inspectManager, false, { maxMessages: -1 })).toThrow(RangeError);
		expect(() => historyProvider.inspect({}, inspectManager, false, { maxMessages: 1.5 })).toThrow(RangeError);
		expect(() =>
			historyProvider.inspect({}, inspectManager, false, { maxMessages: Number.POSITIVE_INFINITY }),
		).toThrow(RangeError);

		// Unsupported non-plain payloads isolate into frozen JSON data WITHOUT mutating/freezing caller objects; circular throws.
		const nonPlainNested = { k: 1 };
		const nonPlainBytes = new Uint8Array([1, 2]);
		const nonPlainMsg = {
			...liveMsg,
			meta: new Date(0),
			bytes: nonPlainBytes,
			nested: nonPlainNested,
		} as unknown as AgentMessage;
		const isolatedCtx = historyProvider.inspect(
			{},
			{
				readSessionContext: (
					fn: (ctx: { thinkingLevel: string; model: null; messages: AgentMessage[] }) => unknown,
				) => fn({ thinkingLevel: "off", model: null, messages: [nonPlainMsg] }),
			} as never,
			false,
			{ maxMessages: 1 },
		);
		expect(Object.isFrozen(isolatedCtx.messages[0])).toBe(true);
		expect(Object.isFrozen(nonPlainMsg)).toBe(false);
		expect(Object.isFrozen(nonPlainNested)).toBe(false);
		expect(Object.isFrozen(nonPlainBytes)).toBe(false);

		const circularPlain: Record<string, unknown> = { ...liveMsg };
		circularPlain.self = circularPlain;
		const circularPlainCtx = historyProvider.inspect(
			{},
			{
				readSessionContext: (
					fn: (ctx: { thinkingLevel: string; model: null; messages: AgentMessage[] }) => unknown,
				) => fn({ thinkingLevel: "off", model: null, messages: [circularPlain as unknown as AgentMessage] }),
			} as never,
			false,
			{ maxMessages: 1 },
		);
		const clonedCircular = circularPlainCtx.messages[0] as unknown as Record<string, unknown>;
		expect(clonedCircular).not.toBe(circularPlain);
		expect(clonedCircular.self).toBe(clonedCircular);
		expect(Object.isFrozen(clonedCircular)).toBe(true);
		expect(Object.isFrozen(circularPlain)).toBe(false);

		const nonPlainCircular: Record<string, unknown> = { ...liveMsg, recordedAt: new Date(1_000) };
		nonPlainCircular.self = nonPlainCircular;
		expect(() =>
			historyProvider.inspect(
				{},
				{
					readSessionContext: (
						fn: (ctx: { thinkingLevel: string; model: null; messages: AgentMessage[] }) => unknown,
					) => fn({ thinkingLevel: "off", model: null, messages: [nonPlainCircular as unknown as AgentMessage] }),
				} as never,
				false,
				{ maxMessages: 1 },
			),
		).toThrow(TypeError);
		expect(Object.isFrozen(nonPlainCircular)).toBe(false);
	});

	it("rebuilds TargetChatViewRegistry on text/tool/errorMessage/display edits and caches verified epoch checks", () => {
		const registry = new TargetChatViewRegistry();
		const renderMessage = vi.fn((container, _pending, msg: AgentMessage) => {
			const text =
				msg.role === "assistant"
					? msg.content.map((p) => (p.type === "text" ? p.text : JSON.stringify(p))).join("")
					: "other";
			container.addChild({ render: () => [text], invalidate() {} });
		});

		const msg: AgentMessage = {
			role: "assistant",
			content: [
				{ type: "text", text: "aaaaa" },
				{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls a" } },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage: {
				totalTokens: 0,
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
			stopReason: "stop",
			errorMessage: "err-a",
			timestamp: 1000,
		};
		const customMsg: AgentMessage = {
			role: "custom",
			customType: "team-message",
			content: "hello",
			display: true,
			timestamp: 1001,
		};
		const messages: AgentMessage[] = [customMsg, msg];
		followedBotTranscript(messages);

		registry.renderTargetChat("bot:test", ["Header"], "sig1", messages, "empty", renderMessage);
		expect(renderMessage).toHaveBeenCalledTimes(2);

		// Unrelated global content epoch bump keeps container intact and avoids redundant rebuilds.
		advanceMessageContentRevision({});
		registry.renderTargetChat("bot:test", ["Header"], "sig1", messages, "empty", renderMessage);
		expect(renderMessage).toHaveBeenCalledTimes(2);

		// Same length replacement in text block
		msg.content = [
			{ type: "text", text: "bbbbb" },
			{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls a" } },
		];
		registry.renderTargetChat("bot:test", ["Header"], "sig1", messages, "empty", renderMessage);
		expect(renderMessage).toHaveBeenCalledTimes(4);

		// Same length tool-argument edit
		msg.content = [
			{ type: "text", text: "bbbbb" },
			{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls b" } },
		];
		registry.renderTargetChat("bot:test", ["Header"], "sig1", messages, "empty", renderMessage);
		expect(renderMessage).toHaveBeenCalledTimes(6);

		// errorMessage edit
		msg.errorMessage = "err-b";
		registry.renderTargetChat("bot:test", ["Header"], "sig1", messages, "empty", renderMessage);
		expect(renderMessage).toHaveBeenCalledTimes(8);

		// custom display toggle (published through message revision owner as required by followed-transcript contract)
		customMsg.display = false;
		advanceMessageContentRevision(customMsg);
		registry.renderTargetChat("bot:test", ["Header"], "sig1", messages, "empty", renderMessage);
		expect(renderMessage).toHaveBeenCalledTimes(10);

		// tokensBefore / excludeFromContext / fullOutputPath edits
		const compMsg: AgentMessage = {
			role: "compactionSummary",
			summary: "summary",
			tokensBefore: 100,
			timestamp: 1002,
		};
		const bashMsg: AgentMessage = {
			role: "bashExecution",
			command: "echo hi",
			output: "hi",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			excludeFromContext: false,
			fullOutputPath: "/tmp/out-1.txt",
			timestamp: 1003,
		};
		const richMessages: AgentMessage[] = [compMsg, bashMsg];
		followedBotTranscript(richMessages);
		registry.renderTargetChat("bot:rich", ["Header"], "sig1", richMessages, "empty", renderMessage);
		expect(renderMessage).toHaveBeenCalledTimes(12);
		compMsg.tokensBefore = 250;
		advanceMessageContentRevision(compMsg);
		registry.renderTargetChat("bot:rich", ["Header"], "sig1", richMessages, "empty", renderMessage);
		expect(renderMessage).toHaveBeenCalledTimes(14);
		bashMsg.excludeFromContext = true;
		bashMsg.fullOutputPath = "/tmp/out-2.txt";
		advanceMessageContentRevision(bashMsg);
		registry.renderTargetChat("bot:rich", ["Header"], "sig1", richMessages, "empty", renderMessage);
		expect(renderMessage).toHaveBeenCalledTimes(16);
	});

	it("suppresses stale switchTarget callbacks, defers inbox ack until render succeeds, and surfaces UI errors", async () => {
		initTheme("dark");
		const { store } = createTempStore();
		store.upsertBot({ agentId: "bot-a" });
		store.upsertBot({ agentId: "bot-b" });
		const ackSpy = vi.spyOn(store, "acknowledgeBotInbox");
		const errors: string[] = [];
		let displayed: AgentMessage[] = [{ role: "user", content: "bot chat", timestamp: 1 }];
		let resolveRoot!: () => void;
		let rejectNextRoot = false;
		const changedTargets: string[] = [];

		const controller = new BotTeamChatController({
			ui: { requestRender() {} } as never,
			getSessionPort: () =>
				({
					listPersistentBots: () =>
						store.listBots().map((bot) => ({
							...bot,
							modelRef: `${bot.provider}/${bot.modelId}`,
							state: "idle" as const,
							teamIds: [],
							persistent: true,
							controllable: true,
						})),
					listPersistentTeams: () => store.listTeams(),
					getPersistentTeam: (id: string) => store.getTeam(id),
					readBotChatMessages: (agentId: string) => {
						if (agentId === "bot-b") throw new Error("bot-b read failed");
						return displayed;
					},
					readTeamChatMessages: () => [],
					subscribeBotTeamUpdates: () => () => {},
					getBotTeamStore: () => store,
				}) as never,
			renderRootConversation: () => {
				if (rejectNextRoot) {
					rejectNextRoot = false;
					return Promise.reject(new Error("root render failed"));
				}
				return new Promise<void>((resolve) => {
					resolveRoot = resolve;
				});
			},
			appendRenderedMessageToTarget() {},
			showStatus() {},
			showWarning() {},
			showError: (msg) => errors.push(msg),
			promptForEdit: async () => undefined,
			openSelectorModal() {},
			onActiveTargetChanged: (target) => changedTargets.push(target.kind),
		});

		await controller.switchTarget({ kind: "bot", agentId: "bot-a" });
		expect(ackSpy).toHaveBeenCalledTimes(1);
		expect(controller.getTargetMessagesForCopy()).toEqual(displayed);
		displayed = [{ role: "user", content: "edited", timestamp: 1 }];
		expect(() => controller.getTargetMessagesForCopy()).toThrow();
		await controller.refreshActiveChatView();
		expect(controller.getTargetMessagesForCopy()).toEqual(displayed);
		const pendingRootSwitch = controller.switchTarget({ kind: "root" });
		expect(() => controller.getTargetMessagesForCopy()).toThrow();
		controller.dispose();
		resolveRoot();
		await pendingRootSwitch;
		// Only initial bot switch and dispose reset fired; superseded root switch callback was suppressed.
		expect(changedTargets).toEqual(["bot", "root"]);
		expect(controller.getTargetMessagesForCopy()).toBeUndefined();

		// Overlapping failure: commit bot-a, start pending root switch, then fail switching to bot-b -> restores bot-a and skips ack!
		await controller.switchTarget({ kind: "bot", agentId: "bot-a" });
		ackSpy.mockClear();
		const overlappedRoot = controller.switchTarget({ kind: "root" });
		await expect(controller.switchTarget({ kind: "bot", agentId: "bot-b" })).rejects.toThrow("bot-b read failed");
		expect(ackSpy).not.toHaveBeenCalled();
		expect(controller.getActiveTarget()).toEqual({ kind: "bot", agentId: "bot-a" });
		expect(controller.getTargetMessagesForCopy()).toEqual(displayed);
		resolveRoot();
		await overlappedRoot;

		// UI selection catches async failure and reports via showError.
		controller.selectTargetFromUi({ kind: "bot", agentId: "bot-b" });
		await new Promise((r) => setTimeout(r, 10));
		expect(errors).toContain("bot-b read failed");
		expect(ackSpy).not.toHaveBeenCalled();

		rejectNextRoot = true;
		await expect(controller.switchTarget({ kind: "root" })).rejects.toThrow("root render failed");
		expect(controller.getActiveTarget()).toEqual({ kind: "bot", agentId: "bot-a" });

		// Asking for the very same object still starts a new switch while the Root view is pending.
		const original = controller.getActiveTarget();
		const leaving = controller.switchTarget({ kind: "root" });
		const returning = controller.switchTarget(original);
		expect(() => controller.getTargetMessagesForCopy()).toThrow();
		await returning;
		expect(controller.getTargetMessagesForCopy()).toEqual(displayed);
		resolveRoot();
		await leaving;
		expect(controller.getActiveTarget()).toEqual(original);
		expect(controller.getActiveTarget()).not.toBe(original);
	});

	it("matches bot replies/notices strictly by ID, preserves state on upserts/mark-all-read, and ignores text-only clones", async () => {
		initTheme("dark");
		const { dir, store } = createTempStore();
		store.upsertBot({ agentId: "bot-ack" });
		store.recordBotTurnOutcome({ agentId: "bot-ack", summary: "Done", replyId: "entry-new", timestamp: 2_000 });
		expect(
			keepBotNotice(
				dir,
				store,
				{ agentId: "bot-ack", text: "Same notice", at: 1_000, deliveryId: "ack-n-1" },
				true,
				() => {},
			),
		).toBe(true);
		const firstNoticeId = store.getBot("bot-ack")!.lastNotice!.id!;

		// Older assistant message with identical text ("Done", entry-old) AND unrelated user role must NOT clear entry-new!
		const oldReplyMsg: AgentMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Done" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage: {
				totalTokens: 0,
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
			stopReason: "stop",
			timestamp: 1_000,
		};
		stampSessionMessageEntryId(oldReplyMsg, "entry-old");

		let botMessages: AgentMessage[] = [
			oldReplyMsg,
			{ role: "user", content: "unrelated", timestamp: 999_999 },
			{
				role: "custom",
				customType: "bot-inbox",
				content: "Same notice",
				display: true,
				details: { botNoticeId: firstNoticeId },
				timestamp: 1_000,
			},
		];
		const controller = new BotTeamChatController({
			ui: { requestRender() {} } as never,
			getSessionPort: () =>
				({
					listPersistentBots: () =>
						store.listBots().map((bot) => ({
							...bot,
							modelRef: `${bot.provider}/${bot.modelId}`,
							state: "idle" as const,
							teamIds: [],
							persistent: true,
							controllable: true,
						})),
					listPersistentTeams: () => [],
					getPersistentTeam: () => undefined,
					readBotChatMessages: () => botMessages,
					readTeamChatMessages: () => [],
					subscribeBotTeamUpdates: () => () => {},
					getBotTeamStore: () => store,
				}) as never,
			renderRootConversation: async () => {},
			appendRenderedMessageToTarget() {},
			showStatus() {},
			showWarning() {},
			showError() {},
			promptForEdit: async () => undefined,
			openSelectorModal() {},
		});

		await controller.switchTarget({ kind: "bot", agentId: "bot-ack" });
		// firstNoticeId was rendered -> notice cleared; entry-new was absent -> reply stays unread despite identical "Done" text!
		expect(botNoticeUnread(store.getBot("bot-ack")!)).toBe(false);
		expect(botReplyUnread(store.getBot("bot-ack")!)).toBe(true);

		// Writing distinct notice #2 with identical text keeps #1 cleared? No, #2 advances ID so prior snapshot cannot clear #2!
		expect(
			keepBotNotice(
				dir,
				store,
				{ agentId: "bot-ack", text: "Same notice", at: 1_000, deliveryId: "ack-n-2" },
				true,
				() => {},
			),
		).toBe(true);
		await controller.switchTarget({ kind: "root" });
		await controller.switchTarget({ kind: "bot", agentId: "bot-ack" });
		expect(botNoticeUnread(store.getBot("bot-ack")!)).toBe(true);

		// Rendering authoritative entry-new reply + latest notice ID clears both; subsequent bot rename preserves ack state!
		const latestReplyMsg: AgentMessage = { ...oldReplyMsg, timestamp: 2_000 };
		stampSessionMessageEntryId(latestReplyMsg, "entry-new");
		botMessages = [
			latestReplyMsg,
			{
				role: "custom",
				customType: "bot-inbox",
				content: "Same notice",
				display: true,
				details: { botNoticeId: store.getBot("bot-ack")!.lastNotice!.id! },
				timestamp: 1_000,
			},
		];
		await controller.switchTarget({ kind: "root" });
		await controller.switchTarget({ kind: "bot", agentId: "bot-ack" });
		expect(botUnread(store.getBot("bot-ack")!)).toBe(false);

		store.upsertBot({ agentId: "bot-ack", displayName: "Renamed Bot", leader: true });
		expect(botUnread(store.getBot("bot-ack")!)).toBe(false);
	});

	it("preserves team inboxSeq/ack state across upserts, continues monotonic numbering, and handles explicit ack", async () => {
		initTheme("dark");
		const { store } = createTempStore();
		store.upsertBot({ agentId: "bot-team" });
		store.upsertTeam({ teamId: "team-ack", memberAgentIds: ["bot-team"] });
		const team = store.getTeam("team-ack")!;
		const inc = teamIncarnation(team);
		store.appendScopedTeamMessage(
			{
				messageId: "m-initial",
				teamId: "team-ack",
				sender: { kind: "bot", agentId: "bot-team" },
				text: "Initial team msg",
				timestamp: 1_000,
				targetAgentIds: [],
				deliveries: [],
			},
			inc,
		);

		let teamMessages: AgentMessage[] = [{ role: "user", content: "unrelated prompt", timestamp: 999_999 }];
		let onRender: (() => void) | undefined;
		const controller = new BotTeamChatController({
			ui: { requestRender() {} } as never,
			getSessionPort: () =>
				({
					listPersistentBots: () => [],
					listPersistentTeams: () => store.listTeams(),
					getPersistentTeam: (id: string) => store.getTeam(id),
					readBotChatMessages: () => [],
					readTeamChatMessages: () => teamMessages,
					subscribeBotTeamUpdates: () => () => {},
					getBotTeamStore: () => store,
				}) as never,
			renderRootConversation: async () => {},
			appendRenderedMessageToTarget() {
				onRender?.();
			},
			showStatus() {},
			showWarning() {},
			showError() {},
			promptForEdit: async () => undefined,
			openSelectorModal() {},
		});

		await controller.switchTarget({ kind: "team", teamId: "team-ack" });
		expect(store.getTeam("team-ack")?.unreadCount).toBe(1);

		await controller.switchTarget({ kind: "root" });
		teamMessages = [
			{
				role: "custom",
				customType: "team-message",
				content: "Initial team msg",
				display: true,
				details: { teamId: "team-ack", messageId: "m-initial", teamIncarnationId: inc },
				timestamp: 1_000,
			},
		];
		let injected = false;
		onRender = () => {
			if (injected) return;
			injected = true;
			store.appendScopedTeamMessage(
				{
					messageId: "m-equal-ts",
					teamId: "team-ack",
					sender: { kind: "bot", agentId: "bot-team" },
					text: "Equal ts",
					timestamp: 1_000,
					targetAgentIds: [],
					deliveries: [],
				},
				inc,
			);
			store.appendScopedTeamMessage(
				{
					messageId: "m-earlier-ts",
					teamId: "team-ack",
					sender: { kind: "bot", agentId: "bot-team" },
					text: "Earlier ts",
					timestamp: 500,
					targetAgentIds: [],
					deliveries: [],
				},
				inc,
			);
		};
		await controller.switchTarget({ kind: "team", teamId: "team-ack" });
		onRender = undefined;
		expect(store.getTeam("team-ack")?.unreadCount).toBe(2);

		// Upserting team (rename) preserves inboxSeq, acknowledgedMessageIds, and unread counts; next append continues monotonic seq!
		store.upsertTeam({ teamId: "team-ack", name: "Renamed Team", memberAgentIds: ["bot-team"] });
		expect(store.getTeam("team-ack")?.unreadCount).toBe(2);
		expect(store.getTeam("team-ack")?.inboxSeq).toBe(3);
		store.appendScopedTeamMessage(
			{
				messageId: "m-fourth",
				teamId: "team-ack",
				sender: { kind: "bot", agentId: "bot-team" },
				text: "Fourth",
				timestamp: 200,
				targetAgentIds: [],
				deliveries: [],
			},
			inc,
		);
		expect(store.getTeam("team-ack")?.inboxSeq).toBe(4);
		expect(store.getTeam("team-ack")?.unreadCount).toBe(3);

		store.acknowledgeTeamInbox("team-ack");
		expect(store.getTeam("team-ack")?.unreadCount).toBe(0);
	});

	it("binds WorkerTerminalReport to attempt entry IDs or synthetic summary IDs and stamps remote chat entries", async () => {
		initTheme("dark");
		const { dir, store } = createTempStore();
		store.upsertBot({ agentId: "worker-term" });
		const a1Reply: AgentMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Attempt 1 reply" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage: {
				totalTokens: 0,
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
			stopReason: "stop",
			timestamp: 1_000,
		};
		stampSessionMessageEntryId(a1Reply, "entry-a1");
		const terminalReporter = new WorkerTerminalReport(
			{
				getSessionManager: () =>
					({
						getEntries: () => [],
						appendCustomEntry() {},
					}) as never,
			},
			{
				alias: () => "worker-term",
				generationContext: () => ({ agentId: "worker-term" }),
			},
			{
				getBotTeamStore: () => store,
				workerTranscriptReference: (record) => `ref:${record.attemptId}`,
				openWorkerTranscript: () => ({
					getAttemptTranscript: (attemptId: string) =>
						attemptId === "att-1"
							? { attemptId, messages: [{ entryId: "entry-a1", message: a1Reply }], toolResults: [] }
							: attemptId === "att-3"
								? { attemptId, messages: [{ entryId: "entry-a3", message: a1Reply }], toolResults: [] }
								: { attemptId, messages: [], toolResults: [] },
				}),
			},
		);

		terminalReporter.persist("worker-term", { laneId: "lane-1", attemptId: "att-1", status: "completed" });
		expect(store.getBot("worker-term")?.lastReplyId).toBe("entry-a1");
		store.acknowledgeBotInbox("worker-term", { replyIds: ["entry-a1"], noticeIds: [] });
		expect(botReplyUnread(store.getBot("worker-term")!)).toBe(false);

		// Failed/cancelled attempt with no assistant row never inherits "entry-a1"; synthetic ID renders and acks cleanly!
		terminalReporter.persist("worker-term", { laneId: "lane-1", attemptId: "att-2", status: "cancelled" });
		const syntheticTerminalId = syntheticBotReplyId("terminal", "att-2");
		expect(store.getBot("worker-term")?.lastReplyId).toBe(syntheticTerminalId);
		expect(botReplyUnread(store.getBot("worker-term")!)).toBe(true);

		const liveMessages = [a1Reply] as AgentMessage[];
		const stableEmptyHistory = { runs: [], pending: false };
		followedBotTranscript(liveMessages);
		const transcript = new BotChatTranscript(
			{ runtime: () => "worker-term" },
			{
				getBotTeamStore: () => store,
				getRemoteHub: () => ({ chat: () => [] }),
				openWorkerTranscript: () => undefined,
				getLaneRecords: () => [],
				botSessions: {
					readMessages: () => liveMessages,
					readHistory: () => stableEmptyHistory,
					readInbox: () => ({ waiting: [], refused: [] }),
					readNotices: () => [],
				},
			},
		);
		const renderedWithSynthetic = transcript.viewBotChatMessages("worker-term");
		expect(isFollowedBotTranscript(renderedWithSynthetic)).toBe(true);
		expect(renderedWithSynthetic.some((m) => sessionMessageEntryIdOf(m) === syntheticTerminalId)).toBe(true);
		// Unchanged refreshes with a stable followed array preserve exact reference equality before and after ack.
		expect(transcript.viewBotChatMessages("worker-term")).toBe(renderedWithSynthetic);
		store.acknowledgeBotInbox("worker-term", { replyIds: [syntheticTerminalId], noticeIds: [] });
		expect(botReplyUnread(store.getBot("worker-term")!)).toBe(false);
		expect(transcript.viewBotChatMessages("worker-term")).toBe(renderedWithSynthetic);

		// Equal-timestamp chronological append invalidates fast path and places source row BEFORE synthetic summary.
		const synthMsg = renderedWithSynthetic.find((m) => sessionMessageEntryIdOf(m) === syntheticTerminalId)!;
		const sameTsMsg: AgentMessage = { role: "user", content: "same-ts", timestamp: synthMsg.timestamp };
		liveMessages.push(sameTsMsg);
		const rebuiltSameTs = transcript.viewBotChatMessages("worker-term");
		expect(rebuiltSameTs.indexOf(sameTsMsg)).toBeLessThan(
			rebuiltSameTs.findIndex((m) => sessionMessageEntryIdOf(m) === syntheticTerminalId),
		);

		// Monotonic append strictly later than synthetic timestamp retains the new reference without rebuilding.
		const laterUserMsg: AgentMessage = { role: "user", content: "follow-up", timestamp: synthMsg.timestamp + 1 };
		liveMessages.push(laterUserMsg);
		expect(transcript.viewBotChatMessages("worker-term")).toBe(rebuiltSameTs);
		expect(rebuiltSameTs.at(-1)).toBe(laterUserMsg);

		// Bot provider/model metadata update invalidates cached synthetic summary row.
		store.upsertBot({ agentId: "worker-term", provider: "openai", modelId: "gpt-5" });
		const updatedMetaRows = transcript.viewBotChatMessages("worker-term");
		const updatedSynth = updatedMetaRows.find((m) => sessionMessageEntryIdOf(m) === syntheticTerminalId)!;
		expect(updatedSynth.role === "assistant" ? updatedSynth.provider : undefined).toBe("openai");
		expect(updatedSynth.role === "assistant" ? updatedSynth.model : undefined).toBe("gpt-5");

		// Transcript inspection errors fall back to synthetic terminal ID, and REAL store contention propagates retryably.
		store.upsertBot({ agentId: "worker-inspect-err" });
		store.upsertTeam({ teamId: "retry-team", memberAgentIds: ["worker-inspect-err"] });
		const retryInc = teamIncarnation(store.getTeam("retry-team")!);
		const errRootEntries: { type: "custom"; customType: string; data: unknown }[] = [];
		let activeTeamCtx = false;
		const errReporter = new WorkerTerminalReport(
			{
				getSessionManager: () =>
					({
						getEntries: () => errRootEntries,
						appendCustomEntry: (customType: string, data: unknown) =>
							errRootEntries.push({ type: "custom", customType, data }),
					}) as never,
			},
			{
				alias: () => "worker-inspect-err",
				generationContext: () =>
					activeTeamCtx
						? { agentId: "worker-inspect-err", teamId: "retry-team", teamIncarnationId: retryInc }
						: { agentId: "worker-inspect-err" },
			},
			{
				getBotTeamStore: () => store,
				workerTranscriptReference: (record) => `ref:${record.attemptId}`,
				openWorkerTranscript: () => {
					throw new Error("transcript lock failure");
				},
			},
		);
		const transcriptWrites = createForegroundTranscriptWrites({
			getSessionManager: () => ({ getEntries: () => errRootEntries }) as never,
			saveWorkerClaimSnapshot: () => "claim-entry",
			reportWorkerTerminal: (handoff) =>
				errReporter.persist(handoff.childAgentId, {
					laneId: handoff.record.laneId,
					attemptId: handoff.terminalAttemptId,
					status: handoff.record.status,
				}),
			warn: () => {},
		});
		const releaseStoreLock1 = acquireFileLockSync(botTeamStoreFile(dir), { createParentDirectories: true });
		try {
			// Contended store propagates to the production handoff adapter as { ok: false } so pending delivery is retained!
			const failedHandoff = transcriptWrites.reportWorkerTerminal({
				childAgentId: "worker-inspect-err",
				terminalAttemptId: "att-err",
				record: { laneId: "lane-err", attemptId: "att-err", status: "completed" } as never,
			} as never);
			expect(failedHandoff.ok).toBe(false);
			expect(errRootEntries).toHaveLength(0);
			expect(store.getBot("worker-inspect-err")?.lastReplyId).toBeUndefined();
		} finally {
			releaseStoreLock1();
		}
		// Unrelated outgoing dispatch after failed outcome advances lastMessageAt (> report timestamp) WITHOUT blocking terminal replay!
		await new Promise((r) => setTimeout(r, 5));
		store.ensureBotForDispatch("worker-inspect-err", undefined);
		const okHandoff = transcriptWrites.reportWorkerTerminal({
			childAgentId: "worker-inspect-err",
			terminalAttemptId: "att-err",
			record: { laneId: "lane-err", attemptId: "att-err", status: "completed" } as never,
		} as never);
		expect(okHandoff).toEqual({ ok: true });
		expect(errRootEntries).toHaveLength(1);
		expect(store.getBot("worker-inspect-err")?.lastReplyId).toBe(syntheticBotReplyId("terminal", "att-err"));
		expect(botReplyUnread(store.getBot("worker-inspect-err")!)).toBe(true);

		// Team terminal retryability + idempotent teamMessageId under REAL store contention:
		activeTeamCtx = true;
		const releaseStoreLock2 = acquireFileLockSync(botTeamStoreFile(dir), { createParentDirectories: true });
		try {
			let teamLockErr: unknown;
			try {
				errReporter.persist("worker-inspect-err", {
					laneId: "lane-team",
					attemptId: "att-team-1",
					status: "completed",
				});
			} catch (error) {
				teamLockErr = error;
			}
			expect(isFileLockContentionError(teamLockErr)).toBe(true);
			expect(store.listTeamMessages("retry-team")).toHaveLength(0);
		} finally {
			releaseStoreLock2();
		}
		errReporter.persist("worker-inspect-err", {
			laneId: "lane-team",
			attemptId: "att-team-1",
			status: "completed",
		});
		expect(store.listTeamMessages("retry-team")).toHaveLength(1);
		expect(store.listTeamMessages("retry-team")[0]?.messageId).toBe("team-report-att-team-1");

		// Control: attempt with its own assistant row binds to that entry ID before the future-dated routine check.
		terminalReporter.persist("worker-term", { laneId: "lane-1", attemptId: "att-3", status: "completed" });
		expect(store.getBot("worker-term")?.lastReplyId).toBe("entry-a3");

		// Queued routine synthetic summary chronologically after committed terminal summary renders cleanly.
		const routineReplyId = syntheticBotReplyId("routine", "rt-1:after");
		const afterTerminalTs = (store.getBot("worker-term")?.lastOutcomeAt ?? Date.now()) + 1_000;
		store.recordBotTurnOutcome({
			agentId: "worker-term",
			summary: "Routine queued",
			replyId: routineReplyId,
			timestamp: afterTerminalTs,
		});
		expect(
			transcript.readBotChatMessages("worker-term").some((m) => sessionMessageEntryIdOf(m) === routineReplyId),
		).toBe(true);

		// Outgoing dispatch advancing lastMessageAt leaves synthetic outcome timestamp, cache identity, inbox entry, and order before later notice intact.
		store.upsertBot({ agentId: "synth-chron" });
		const t1Outcome = Date.now() - 10_000;
		const t2Notice = t1Outcome + 2_000;
		const chronReplyId = syntheticBotReplyId("terminal", "att-chron-1");
		store.recordBotTurnOutcome({
			agentId: "synth-chron",
			summary: "First synthetic outcome",
			replyId: chronReplyId,
			timestamp: t1Outcome,
		});
		expect(
			keepBotNoticeWithStatus(
				dir,
				store,
				{ agentId: "synth-chron", text: "Later notice", at: t2Notice, deliveryId: "chron-n1" },
				true,
				() => {},
			),
		).toBe("kept");
		const chronTranscript = new BotChatTranscript(
			{ runtime: () => "synth-chron" },
			{
				getBotTeamStore: () => store,
				getRemoteHub: () => ({ chat: () => [] }),
				openWorkerTranscript: () => undefined,
				getLaneRecords: () => [],
				botSessions: {
					readMessages: () => liveMessages,
					readHistory: () => stableEmptyHistory,
					readInbox: () => ({ waiting: [], refused: [] }),
					readNotices: (id) => readBotNotices(dir, id, () => {}).map((r) => r.message),
				},
			},
		);
		const beforeDispatchRows = chronTranscript.viewBotChatMessages("synth-chron");
		const beforeSummaryIdx = beforeDispatchRows.findIndex((m) => sessionMessageEntryIdOf(m) === chronReplyId);
		const beforeNoticeIdx = beforeDispatchRows.findIndex((m) => m.role === "custom" && m.content === "Later notice");
		expect(beforeSummaryIdx).toBeGreaterThanOrEqual(0);
		expect(beforeSummaryIdx).toBeLessThan(beforeNoticeIdx);
		expect(beforeDispatchRows[beforeSummaryIdx]?.timestamp).toBe(t1Outcome);

		store.ensureBotForDispatch("synth-chron", undefined);
		expect(store.getBot("synth-chron")?.lastOutcomeAt).toBe(t1Outcome);
		expect(chronTranscript.viewBotChatMessages("synth-chron")).toBe(beforeDispatchRows);
		expect(beforeDispatchRows[beforeSummaryIdx]?.timestamp).toBe(t1Outcome);
		const synthInbox = store.listBotInbox("synth-chron");
		expect(synthInbox.find((entry) => entry.id.startsWith("bot:"))?.timestamp).toBe(t1Outcome);
		expect(synthInbox.find((entry) => entry.id.startsWith("bot-notice:"))?.timestamp).toBe(t2Notice);

		// Real lock contention preserves retryability; durable completedAt stops stale retries from overwriting newer outcomes; reentrancy dedupes root entries.
		store.upsertBot({ agentId: "stale-retry-bot" });
		const tOld = Date.now() - 20_000;
		const tNew = tOld + 5_000;
		const staleEntries: { type: "custom"; customType: string; data: unknown }[] = [];
		const makeStaleReporter = () =>
			new WorkerTerminalReport(
				{
					getSessionManager: () =>
						({
							getEntries: () => staleEntries,
							appendCustomEntry(customType: string, data: unknown) {
								staleEntries.push({ type: "custom", customType, data });
							},
						}) as never,
				},
				{
					alias: () => "stale-retry-bot",
					generationContext: () => ({ agentId: "stale-retry-bot" }),
				},
				{
					getBotTeamStore: () => store,
					workerTranscriptReference: (record) => `ref:${record.attemptId}`,
					openWorkerTranscript: () => undefined,
				},
			);
		const firstReporter = makeStaleReporter();
		const releaseStaleLock = acquireFileLockSync(botTeamStoreFile(dir), { createParentDirectories: true });
		let staleContentionErr: unknown;
		try {
			try {
				firstReporter.persist("stale-retry-bot", {
					laneId: "lane-stale",
					attemptId: "att-old",
					status: "completed",
					completedAt: new Date(tOld).toISOString(),
				});
			} catch (error) {
				staleContentionErr = error;
			}
		} finally {
			releaseStaleLock();
		}
		expect(isFileLockContentionError(staleContentionErr)).toBe(true);
		expect(staleEntries).toHaveLength(0);

		store.recordBotTurnOutcome({
			agentId: "stale-retry-bot",
			summary: "Newer routine",
			replyId: "summary:routine:newer-1",
			timestamp: tNew,
		});
		expect(store.getBot("stale-retry-bot")?.lastReplyId).toBe("summary:routine:newer-1");
		expect(store.getBot("stale-retry-bot")?.lastOutcomeAt).toBe(tNew);

		makeStaleReporter().persist("stale-retry-bot", {
			laneId: "lane-stale",
			attemptId: "att-old",
			status: "completed",
			completedAt: new Date(tOld).toISOString(),
		});
		expect(store.getBot("stale-retry-bot")?.lastReplyId).toBe("summary:routine:newer-1");
		expect(store.getBot("stale-retry-bot")?.lastOutcomeAt).toBe(tNew);
		expect(
			staleEntries.filter((entry) => (entry.data as { claimId?: string } | undefined)?.claimId === "att-old"),
		).toHaveLength(1);
		firstReporter.persist("stale-retry-bot", {
			laneId: "lane-stale",
			attemptId: "att-old",
			status: "completed",
			completedAt: new Date(tOld).toISOString(),
		});
		expect(store.getBot("stale-retry-bot")?.lastReplyId).toBe("summary:routine:newer-1");
		expect(store.getBot("stale-retry-bot")?.lastOutcomeAt).toBe(tNew);
		expect(
			staleEntries.filter((entry) => (entry.data as { claimId?: string } | undefined)?.claimId === "att-old"),
		).toHaveLength(1);

		store.upsertBot({ agentId: "stale-retry-bot", lastSummary: "" });
		expect(store.getBot("stale-retry-bot")?.lastSummary).toBeUndefined();
		expect(store.getBot("stale-retry-bot")?.lastReplyId).toBeUndefined();
		expect(store.getBot("stale-retry-bot")?.lastOutcomeAt).toBeUndefined();

		// Synchronous store subscriber writing the root entry prevents duplicate append from outer persist.
		store.upsertBot({ agentId: "reentrant-bot" });
		const tReentrant = tNew + 1_000;
		const reentrantEntries: { type: "custom"; customType: string; data: unknown }[] = [];
		let reentrantSubscriberRan = false;
		const unsubscribeReentrant = store.subscribe(() => {
			reentrantSubscriberRan = true;
			if (
				!reentrantEntries.some(
					(entry) => (entry.data as { claimId?: string } | undefined)?.claimId === "att-reentrant",
				)
			) {
				reentrantEntries.push({
					type: "custom",
					customType: CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE,
					data: {
						version: 1,
						name: "reentrant-bot",
						claimId: "att-reentrant",
						text: "Reentrant",
						timestamp: tReentrant,
					},
				});
			}
		});
		try {
			new WorkerTerminalReport(
				{
					getSessionManager: () =>
						({
							getEntries: () => reentrantEntries,
							appendCustomEntry(customType: string, data: unknown) {
								reentrantEntries.push({ type: "custom", customType, data });
							},
						}) as never,
				},
				{
					alias: () => "reentrant-bot",
					generationContext: () => ({ agentId: "reentrant-bot" }),
				},
				{
					getBotTeamStore: () => store,
					workerTranscriptReference: (record) => `ref:${record.attemptId}`,
					openWorkerTranscript: () => undefined,
				},
			).persist("reentrant-bot", {
				laneId: "lane-reentrant",
				attemptId: "att-reentrant",
				status: "completed",
				completedAt: new Date(tReentrant).toISOString(),
			});
		} finally {
			unsubscribeReentrant();
		}
		expect(reentrantSubscriberRan).toBe(true);
		const reentrantMatches = reentrantEntries.filter(
			(entry) => (entry.data as { claimId?: string } | undefined)?.claimId === "att-reentrant",
		);
		expect(reentrantMatches).toHaveLength(1);
		expect((reentrantMatches[0]?.data as { text?: string } | undefined)?.text).toBe("Reentrant");

		// Acknowledged fallback publication stays read across restart + readable transcript replay while distinct same-ms attempts still land.
		store.upsertBot({ agentId: "replay-fallback-bot" });
		const tReplay = Date.now() - 10_000;
		let transcriptReadable = false;
		const replayEntries: { type: "custom"; customType: string; data: unknown }[] = [];
		const makeReplayReporter = (targetStore: PersistentBotTeamStore = store) =>
			new WorkerTerminalReport(
				{
					getSessionManager: () =>
						({
							getEntries: () => replayEntries,
							appendCustomEntry(customType: string, data: unknown) {
								replayEntries.push({ type: "custom", customType, data });
							},
						}) as never,
				},
				{
					alias: () => "replay-fallback-bot",
					generationContext: () => ({ agentId: "replay-fallback-bot" }),
				},
				{
					getBotTeamStore: () => targetStore,
					workerTranscriptReference: (record) => `ref:${record.attemptId}`,
					openWorkerTranscript: () => {
						if (!transcriptReadable) {
							throw new Error("transient transcript lock");
						}
						return {
							getAttemptTranscript: (attemptId: string) => ({
								attemptId,
								messages: [{ entryId: `entry-${attemptId}`, message: a1Reply }],
								toolResults: [],
							}),
						};
					},
				},
			);
		const fallbackReplayId = syntheticBotReplyId("terminal", "att-replay-1");
		makeReplayReporter().persist("replay-fallback-bot", {
			laneId: "lane-replay",
			attemptId: "att-replay-1",
			status: "completed",
			completedAt: new Date(tReplay).toISOString(),
		});
		expect(store.getBot("replay-fallback-bot")?.lastReplyId).toBe(fallbackReplayId);
		expect(botReplyUnread(store.getBot("replay-fallback-bot")!)).toBe(true);
		store.acknowledgeBotInbox("replay-fallback-bot", { replyIds: [fallbackReplayId], noticeIds: [] });
		expect(botReplyUnread(store.getBot("replay-fallback-bot")!)).toBe(false);

		replayEntries.length = 0;
		transcriptReadable = true;
		const reopenedStore = new PersistentBotTeamStore(dir);
		try {
			makeReplayReporter(reopenedStore).persist("replay-fallback-bot", {
				laneId: "lane-replay",
				attemptId: "att-replay-1",
				status: "completed",
				completedAt: new Date(tReplay).toISOString(),
			});
			expect(reopenedStore.getBot("replay-fallback-bot")?.lastReplyId).toBe(fallbackReplayId);
			expect(reopenedStore.getBot("replay-fallback-bot")?.lastReadReplyId).toBe(fallbackReplayId);
			expect(botReplyUnread(reopenedStore.getBot("replay-fallback-bot")!)).toBe(false);
			expect(
				replayEntries.filter(
					(entry) => (entry.data as { claimId?: string } | undefined)?.claimId === "att-replay-1",
				),
			).toHaveLength(1);

			makeReplayReporter(reopenedStore).persist("replay-fallback-bot", {
				laneId: "lane-replay",
				attemptId: "att-replay-1",
				status: "completed",
				completedAt: new Date(tReplay).toISOString(),
			});
			expect(botReplyUnread(reopenedStore.getBot("replay-fallback-bot")!)).toBe(false);
			expect(
				replayEntries.filter(
					(entry) => (entry.data as { claimId?: string } | undefined)?.claimId === "att-replay-1",
				),
			).toHaveLength(1);

			reopenedStore.upsertBot({ agentId: "replay-fallback-bot", lastReplyId: "   " });
			expect(reopenedStore.getBot("replay-fallback-bot")?.lastOutcomeAt).toBe(tReplay);
			expect(reopenedStore.getBot("replay-fallback-bot")?.lastReplyId).toBe(fallbackReplayId);

			makeReplayReporter(reopenedStore).persist("replay-fallback-bot", {
				laneId: "lane-replay",
				attemptId: "att-replay-2",
				status: "completed",
				completedAt: new Date(tReplay).toISOString(),
			});
			expect(reopenedStore.getBot("replay-fallback-bot")?.lastReplyId).toBe("entry-att-replay-2");
			expect(reopenedStore.getBot("replay-fallback-bot")?.lastOutcomeAt).toBe(tReplay);
			expect(botReplyUnread(reopenedStore.getBot("replay-fallback-bot")!)).toBe(true);

			reopenedStore.acknowledgeBotInbox("replay-fallback-bot", {
				replyIds: ["entry-att-replay-2"],
				noticeIds: [],
			});
			expect(botReplyUnread(reopenedStore.getBot("replay-fallback-bot")!)).toBe(false);
		} finally {
			reopenedStore.dispose();
		}

		// After acknowledging B and clearing root reports, cold-boot replay of A with distinct text isolates disk recentOutcomeKeys rejection.
		replayEntries.length = 0;
		const reopenedStoreAfterAck = new PersistentBotTeamStore(dir);
		try {
			makeReplayReporter(reopenedStoreAfterAck).persist("replay-fallback-bot", {
				laneId: "lane-replay",
				attemptId: "att-replay-1",
				status: "completed",
				completedAt: new Date(tReplay).toISOString(),
				reasonCode: "distinct-summary",
			});
			expect(reopenedStoreAfterAck.getBot("replay-fallback-bot")?.lastReplyId).toBe("entry-att-replay-2");
			expect(reopenedStoreAfterAck.getBot("replay-fallback-bot")?.lastReadReplyId).toBe("entry-att-replay-2");
			expect(botReplyUnread(reopenedStoreAfterAck.getBot("replay-fallback-bot")!)).toBe(false);
		} finally {
			reopenedStoreAfterAck.dispose();
		}

		// Pre-key persisted records preserve existing/read rosters on ambiguous replay while recovering proven unwritten outcomes.
		const { dir: upgradeDir, store: seedUpgradeStore } = createTempStore();
		seedUpgradeStore.upsertBot({ agentId: "pre-key-read" });
		seedUpgradeStore.upsertBot({ agentId: "pre-key-incomplete" });
		seedUpgradeStore.upsertBot({ agentId: "pre-key-fallback" });
		seedUpgradeStore.upsertBot({ agentId: "pre-key-newer-unread" });
		seedUpgradeStore.upsertBot({ agentId: "pre-key-notice-acked" });
		seedUpgradeStore.upsertBot({ agentId: "pre-key-first-turn-dispatch" });
		seedUpgradeStore.upsertBot({ agentId: "pre-key-ambiguous-preserve" });
		seedUpgradeStore.upsertBot({ agentId: "pre-key-team-bot" });
		const readTeamInc = teamIncarnation(
			seedUpgradeStore.upsertTeam({ teamId: "pre-key-team-read", memberAgentIds: ["pre-key-team-bot"] }),
		);
		const missingTeamInc = teamIncarnation(
			seedUpgradeStore.upsertTeam({ teamId: "pre-key-team-missing", memberAgentIds: ["pre-key-team-bot"] }),
		);
		const collisionTeamInc = teamIncarnation(
			seedUpgradeStore.upsertTeam({ teamId: "pre-key-team-collision", memberAgentIds: ["pre-key-team-bot"] }),
		);
		seedUpgradeStore.dispose();
		const rawUpgradeStore = JSON.parse(readFileSync(botTeamStoreFile(upgradeDir), "utf8")) as {
			bots: Record<string, unknown>[];
			teams: Record<string, unknown>[];
			teamMessages: Record<string, Record<string, unknown>[]>;
		};
		const preReadRec = rawUpgradeStore.bots.find((b) => b.agentId === "pre-key-read")!;
		preReadRec.lastSummary = "Done before upgrade";
		preReadRec.lastMessageAt = 1_000;
		preReadRec.lastReadAt = 1_500;
		delete preReadRec.lastReplyId;
		delete preReadRec.lastOutcomeAt;
		delete preReadRec.recentOutcomeKeys;

		const preIncompleteRec = rawUpgradeStore.bots.find((b) => b.agentId === "pre-key-incomplete")!;
		preIncompleteRec.lastSummary = "Earlier turn";
		preIncompleteRec.lastMessageAt = 500;
		preIncompleteRec.lastReadAt = 600;
		delete preIncompleteRec.lastReplyId;
		delete preIncompleteRec.lastOutcomeAt;
		delete preIncompleteRec.recentOutcomeKeys;

		const preFbId = syntheticBotReplyId("terminal", "att-pre-fb");
		const preFallbackRec = rawUpgradeStore.bots.find((b) => b.agentId === "pre-key-fallback")!;
		preFallbackRec.lastSummary = "Done pre-key";
		preFallbackRec.lastReplyId = preFbId;
		preFallbackRec.lastReadReplyId = preFbId;
		preFallbackRec.lastMessageAt = 2_000;
		preFallbackRec.lastOutcomeAt = 2_000;
		preFallbackRec.lastReadAt = 2_500;
		delete preFallbackRec.recentOutcomeKeys;

		const preNewerUnreadRec = rawUpgradeStore.bots.find((b) => b.agentId === "pre-key-newer-unread")!;
		preNewerUnreadRec.lastSummary = "Newer unread outcome B";
		preNewerUnreadRec.lastMessageAt = 2_000;
		delete preNewerUnreadRec.lastReadAt;
		delete preNewerUnreadRec.lastReplyId;
		delete preNewerUnreadRec.lastOutcomeAt;
		delete preNewerUnreadRec.recentOutcomeKeys;

		const preNoticeAckedRec = rawUpgradeStore.bots.find((b) => b.agentId === "pre-key-notice-acked")!;
		preNoticeAckedRec.lastSummary = "Earlier turn";
		preNoticeAckedRec.lastMessageAt = 500;
		preNoticeAckedRec.lastNotice = { at: 1_100, text: "Unrelated notice" };
		preNoticeAckedRec.lastReadAt = 1_200;
		delete preNoticeAckedRec.lastReplyId;
		delete preNoticeAckedRec.lastOutcomeAt;
		delete preNoticeAckedRec.recentOutcomeKeys;

		const preFirstTurnRec = rawUpgradeStore.bots.find((b) => b.agentId === "pre-key-first-turn-dispatch")!;
		delete preFirstTurnRec.lastSummary;
		preFirstTurnRec.lastMessageAt = 1_500;
		delete preFirstTurnRec.lastReadAt;
		delete preFirstTurnRec.lastReplyId;
		delete preFirstTurnRec.lastOutcomeAt;
		delete preFirstTurnRec.recentOutcomeKeys;

		const preAmbiguousPreserveRec = rawUpgradeStore.bots.find((b) => b.agentId === "pre-key-ambiguous-preserve")!;
		preAmbiguousPreserveRec.lastSummary = "Terminal status completed.";
		preAmbiguousPreserveRec.lastMessageAt = 1_500;
		delete preAmbiguousPreserveRec.lastReadAt;
		delete preAmbiguousPreserveRec.lastReplyId;
		delete preAmbiguousPreserveRec.lastOutcomeAt;
		delete preAmbiguousPreserveRec.recentOutcomeKeys;

		const preTeamReadRec = rawUpgradeStore.teams.find((t) => t.teamId === "pre-key-team-read")!;
		preTeamReadRec.lastMessageAt = 2_000;
		preTeamReadRec.lastReadAt = 2_500;
		preTeamReadRec.updatedAt = new Date(2_000).toISOString();
		delete preTeamReadRec.inboxSeq;
		delete preTeamReadRec.lastReadSeq;
		delete preTeamReadRec.acknowledgedMessageIds;
		rawUpgradeStore.teamMessages["pre-key-team-read"] = [
			{
				messageId: "team-msg-1000-abc123",
				teamId: "pre-key-team-read",
				teamIncarnationId: readTeamInc,
				sender: { kind: "bot", agentId: "pre-key-team-bot" },
				text: "Team report A",
				timestamp: 1_000,
				targetAgentIds: [],
				deliveries: [],
			},
			{
				messageId: "team-msg-2000-def456",
				teamId: "pre-key-team-read",
				teamIncarnationId: readTeamInc,
				sender: { kind: "bot", agentId: "pre-key-team-bot" },
				text: "Newer team report B",
				timestamp: 2_000,
				targetAgentIds: [],
				deliveries: [],
			},
		];

		const preTeamMissingRec = rawUpgradeStore.teams.find((t) => t.teamId === "pre-key-team-missing")!;
		preTeamMissingRec.lastMessageAt = 2_000;
		preTeamMissingRec.lastReadAt = 2_500;
		preTeamMissingRec.updatedAt = new Date(2_000).toISOString();
		delete preTeamMissingRec.inboxSeq;
		delete preTeamMissingRec.lastReadSeq;
		delete preTeamMissingRec.acknowledgedMessageIds;
		rawUpgradeStore.teamMessages["pre-key-team-missing"] = [
			{
				messageId: "team-msg-2000-xyz789",
				teamId: "pre-key-team-missing",
				teamIncarnationId: missingTeamInc,
				sender: { kind: "bot", agentId: "pre-key-team-bot" },
				text: "Newer team report B",
				timestamp: 2_000,
				targetAgentIds: [],
				deliveries: [],
			},
		];

		const preTeamCollisionRec = rawUpgradeStore.teams.find((t) => t.teamId === "pre-key-team-collision")!;
		preTeamCollisionRec.lastMessageAt = 950;
		preTeamCollisionRec.lastReadAt = 960;
		preTeamCollisionRec.updatedAt = new Date(950).toISOString();
		delete preTeamCollisionRec.inboxSeq;
		delete preTeamCollisionRec.lastReadSeq;
		delete preTeamCollisionRec.acknowledgedMessageIds;
		rawUpgradeStore.teamMessages["pre-key-team-collision"] = [
			{
				messageId: "team-msg-950-col123",
				teamId: "pre-key-team-collision",
				teamIncarnationId: collisionTeamInc,
				sender: { kind: "bot", agentId: "pre-key-team-bot" },
				text: "Repeated summary",
				timestamp: 950,
				targetAgentIds: [],
				deliveries: [],
			},
		];

		writeFileSync(botTeamStoreFile(upgradeDir), `${JSON.stringify(rawUpgradeStore, null, 2)}\n`);
		const upgradeStore = new PersistentBotTeamStore(upgradeDir);
		stores.push(upgradeStore);
		const makeUpgradeReporter = (
			agentId: string,
			targetEntries: { type: "custom"; customType: string; data: unknown }[],
			teamContext?: { teamId: string; teamIncarnationId: string },
		) =>
			new WorkerTerminalReport(
				{
					getSessionManager: () =>
						({
							getEntries: () => targetEntries,
							appendCustomEntry(customType: string, data: unknown) {
								targetEntries.push({ type: "custom", customType, data });
							},
						}) as never,
				},
				{
					alias: () => agentId,
					generationContext: () => ({ agentId, ...(teamContext ?? {}) }),
				},
				{
					getBotTeamStore: () => upgradeStore,
					workerTranscriptReference: (record) => `ref:${record.attemptId}`,
					openWorkerTranscript: () => ({
						getAttemptTranscript: (attemptId: string) => ({
							attemptId,
							messages: [{ entryId: `entry-${attemptId}`, message: a1Reply }],
							toolResults: [],
						}),
					}),
				},
			);

		const preReadEntries: { type: "custom"; customType: string; data: unknown }[] = [
			{
				type: "custom",
				customType: CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE,
				data: {
					version: 1,
					name: "pre-key-read",
					claimId: "att-pre-read",
					text: "Done before upgrade",
					timestamp: 1_000,
				},
			},
		];
		makeUpgradeReporter("pre-key-read", preReadEntries).persist("pre-key-read", {
			laneId: "lane-pre",
			attemptId: "att-pre-read",
			status: "completed",
			completedAt: new Date(1_000).toISOString(),
		});
		expect(upgradeStore.getBot("pre-key-read")?.lastReplyId).toBeUndefined();
		expect(botReplyUnread(upgradeStore.getBot("pre-key-read")!)).toBe(false);
		expect(preReadEntries).toHaveLength(1);

		const preIncEntries: { type: "custom"; customType: string; data: unknown }[] = [
			{
				type: "custom",
				customType: CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE,
				data: {
					version: 1,
					name: "pre-key-incomplete",
					claimId: "att-pre-inc",
					text: "Incomplete before crash",
					timestamp: 1_000,
				},
			},
		];
		makeUpgradeReporter("pre-key-incomplete", preIncEntries).persist("pre-key-incomplete", {
			laneId: "lane-pre",
			attemptId: "att-pre-inc",
			status: "completed",
			completedAt: new Date(1_000).toISOString(),
		});
		expect(upgradeStore.getBot("pre-key-incomplete")?.lastSummary).toBe("Incomplete before crash");
		expect(upgradeStore.getBot("pre-key-incomplete")?.lastReplyId).toBe("entry-att-pre-inc");
		expect(botReplyUnread(upgradeStore.getBot("pre-key-incomplete")!)).toBe(true);
		expect(upgradeStore.getBot("pre-key-incomplete")?.recentOutcomeKeys).toContain("terminal:att-pre-inc");
		expect(preIncEntries).toHaveLength(1);

		const preFbEntries: { type: "custom"; customType: string; data: unknown }[] = [];
		makeUpgradeReporter("pre-key-fallback", preFbEntries).persist("pre-key-fallback", {
			laneId: "lane-pre",
			attemptId: "att-pre-fb",
			status: "completed",
			completedAt: new Date(2_000).toISOString(),
		});
		expect(upgradeStore.getBot("pre-key-fallback")?.lastReplyId).toBe(preFbId);
		expect(botReplyUnread(upgradeStore.getBot("pre-key-fallback")!)).toBe(false);
		expect(preFbEntries).toHaveLength(1);

		const preNewerEntries: { type: "custom"; customType: string; data: unknown }[] = [
			{
				type: "custom",
				customType: CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE,
				data: {
					version: 1,
					name: "pre-key-newer-unread",
					claimId: "att-pre-older",
					text: "Older outcome A",
					timestamp: 1_000,
				},
			},
		];
		makeUpgradeReporter("pre-key-newer-unread", preNewerEntries).persist("pre-key-newer-unread", {
			laneId: "lane-pre",
			attemptId: "att-pre-older",
			status: "completed",
			completedAt: new Date(1_000).toISOString(),
		});
		expect(upgradeStore.getBot("pre-key-newer-unread")?.lastSummary).toBe("Newer unread outcome B");
		expect(upgradeStore.getBot("pre-key-newer-unread")?.lastMessageAt).toBe(2_000);
		expect(upgradeStore.getBot("pre-key-newer-unread")?.lastReplyId).toBeUndefined();
		expect(botReplyUnread(upgradeStore.getBot("pre-key-newer-unread")!)).toBe(true);

		const preNoticeAckedEntries: { type: "custom"; customType: string; data: unknown }[] = [
			{
				type: "custom",
				customType: CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE,
				data: {
					version: 1,
					name: "pre-key-notice-acked",
					claimId: "att-pre-notice-gap",
					text: "Unwritten outcome A",
					timestamp: 1_000,
				},
			},
		];
		makeUpgradeReporter("pre-key-notice-acked", preNoticeAckedEntries).persist("pre-key-notice-acked", {
			laneId: "lane-pre",
			attemptId: "att-pre-notice-gap",
			status: "completed",
			completedAt: new Date(1_000).toISOString(),
		});
		expect(upgradeStore.getBot("pre-key-notice-acked")?.lastSummary).toBe("Unwritten outcome A");
		expect(upgradeStore.getBot("pre-key-notice-acked")?.lastReplyId).toBe("entry-att-pre-notice-gap");
		expect(botReplyUnread(upgradeStore.getBot("pre-key-notice-acked")!)).toBe(true);
		expect(upgradeStore.getBot("pre-key-notice-acked")?.recentOutcomeKeys).toContain("terminal:att-pre-notice-gap");

		const preFirstTurnEntries: { type: "custom"; customType: string; data: unknown }[] = [
			{
				type: "custom",
				customType: CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE,
				data: {
					version: 1,
					name: "pre-key-first-turn-dispatch",
					claimId: "att-pre-first",
					text: "First turn recovered",
					timestamp: 1_000,
				},
			},
		];
		makeUpgradeReporter("pre-key-first-turn-dispatch", preFirstTurnEntries).persist("pre-key-first-turn-dispatch", {
			laneId: "lane-pre",
			attemptId: "att-pre-first",
			status: "completed",
			completedAt: new Date(1_000).toISOString(),
		});
		expect(upgradeStore.getBot("pre-key-first-turn-dispatch")?.lastSummary).toBe("First turn recovered");
		expect(upgradeStore.getBot("pre-key-first-turn-dispatch")?.lastReplyId).toBe("entry-att-pre-first");
		expect(upgradeStore.getBot("pre-key-first-turn-dispatch")?.lastOutcomeAt).toBe(1_000);
		expect(botReplyUnread(upgradeStore.getBot("pre-key-first-turn-dispatch")!)).toBe(true);
		expect(upgradeStore.getBot("pre-key-first-turn-dispatch")?.recentOutcomeKeys).toContain("terminal:att-pre-first");

		const preAmbiguousEntries: { type: "custom"; customType: string; data: unknown }[] = [
			{
				type: "custom",
				customType: CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE,
				data: {
					version: 1,
					name: "pre-key-ambiguous-preserve",
					claimId: "att-pre-ambig",
					text: "Older outcome A",
					timestamp: 1_000,
				},
			},
		];
		makeUpgradeReporter("pre-key-ambiguous-preserve", preAmbiguousEntries).persist("pre-key-ambiguous-preserve", {
			laneId: "lane-pre",
			attemptId: "att-pre-ambig",
			status: "completed",
			completedAt: new Date(1_000).toISOString(),
		});
		expect(upgradeStore.getBot("pre-key-ambiguous-preserve")?.lastSummary).toBe("Terminal status completed.");
		expect(upgradeStore.getBot("pre-key-ambiguous-preserve")?.lastMessageAt).toBe(1_500);
		expect(upgradeStore.getBot("pre-key-ambiguous-preserve")?.lastReplyId).toBeUndefined();
		expect(botReplyUnread(upgradeStore.getBot("pre-key-ambiguous-preserve")!)).toBe(true);

		const preTeamReadEntries: { type: "custom"; customType: string; data: unknown }[] = [
			{
				type: "custom",
				customType: CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE,
				data: {
					version: 1,
					name: "pre-key-team-bot",
					claimId: "att-team-read",
					text: "Team report A",
					timestamp: 1_000,
				},
			},
		];
		makeUpgradeReporter("pre-key-team-bot", preTeamReadEntries, {
			teamId: "pre-key-team-read",
			teamIncarnationId: readTeamInc,
		}).persist("pre-key-team-bot", {
			laneId: "lane-pre-team",
			attemptId: "att-team-read",
			status: "completed",
			completedAt: new Date(950).toISOString(),
		});
		expect(upgradeStore.listTeamMessages("pre-key-team-read")).toHaveLength(2);
		expect(upgradeStore.getTeam("pre-key-team-read")?.unreadCount).toBe(0);
		expect(upgradeStore.getTeam("pre-key-team-read")?.lastMessageAt).toBe(2_000);

		const preTeamMissingEntries: { type: "custom"; customType: string; data: unknown }[] = [
			{
				type: "custom",
				customType: CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE,
				data: {
					version: 1,
					name: "pre-key-team-bot",
					claimId: "att-team-missing",
					text: "Missing team report A",
					timestamp: 1_000,
				},
			},
		];
		makeUpgradeReporter("pre-key-team-bot", preTeamMissingEntries, {
			teamId: "pre-key-team-missing",
			teamIncarnationId: missingTeamInc,
		}).persist("pre-key-team-bot", {
			laneId: "lane-pre-team",
			attemptId: "att-team-missing",
			status: "completed",
			completedAt: new Date(1_000).toISOString(),
		});
		expect(upgradeStore.listTeamMessages("pre-key-team-missing")).toHaveLength(2);
		expect(
			upgradeStore
				.listTeamMessages("pre-key-team-missing")
				.some((m) => m.messageId === "team-report-att-team-missing"),
		).toBe(true);
		expect(upgradeStore.getTeam("pre-key-team-missing")?.unreadCount).toBe(1);
		expect(upgradeStore.getTeam("pre-key-team-missing")?.lastMessageAt).toBe(2_000);
		expect(upgradeStore.getTeam("pre-key-team-missing")?.updatedAt).toBe(new Date(2_000).toISOString());

		makeUpgradeReporter("pre-key-team-bot", preTeamMissingEntries, {
			teamId: "pre-key-team-missing",
			teamIncarnationId: missingTeamInc,
		}).persist("pre-key-team-bot", {
			laneId: "lane-pre-team",
			attemptId: "att-team-missing",
			status: "completed",
			completedAt: new Date(1_000).toISOString(),
		});
		expect(upgradeStore.listTeamMessages("pre-key-team-missing")).toHaveLength(2);
		expect(upgradeStore.getTeam("pre-key-team-missing")?.unreadCount).toBe(1);
		expect(upgradeStore.getTeam("pre-key-team-missing")?.lastMessageAt).toBe(2_000);
		expect(upgradeStore.getTeam("pre-key-team-missing")?.updatedAt).toBe(new Date(2_000).toISOString());

		const preTeamCollisionEntries: { type: "custom"; customType: string; data: unknown }[] = [
			{
				type: "custom",
				customType: CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE,
				data: {
					version: 1,
					name: "pre-key-team-bot",
					claimId: "att-team-collision",
					text: "Repeated summary",
					timestamp: 1_000,
				},
			},
		];
		makeUpgradeReporter("pre-key-team-bot", preTeamCollisionEntries, {
			teamId: "pre-key-team-collision",
			teamIncarnationId: collisionTeamInc,
		}).persist("pre-key-team-bot", {
			laneId: "lane-pre-team",
			attemptId: "att-team-collision",
			status: "completed",
			completedAt: new Date(950).toISOString(),
		});
		expect(upgradeStore.listTeamMessages("pre-key-team-collision")).toHaveLength(2);
		expect(
			upgradeStore
				.listTeamMessages("pre-key-team-collision")
				.some((m) => m.messageId === "team-report-att-team-collision"),
		).toBe(true);
		expect(upgradeStore.getTeam("pre-key-team-collision")?.unreadCount).toBe(1);
		expect(upgradeStore.getTeam("pre-key-team-collision")?.lastMessageAt).toBe(950);

		makeUpgradeReporter("pre-key-team-bot", preTeamCollisionEntries, {
			teamId: "pre-key-team-collision",
			teamIncarnationId: collisionTeamInc,
		}).persist("pre-key-team-bot", {
			laneId: "lane-pre-team",
			attemptId: "att-team-collision",
			status: "completed",
			completedAt: new Date(950).toISOString(),
		});
		expect(upgradeStore.listTeamMessages("pre-key-team-collision")).toHaveLength(2);
		expect(upgradeStore.getTeam("pre-key-team-collision")?.unreadCount).toBe(1);

		// Remote replies carry distinct per-record identities across identical text & job IDs, and migrate pre-ID array records cleanly.
		store.upsertBot({ agentId: "edge-remote", remote: true });
		store.upsertBot({ agentId: "edge-old-read", remote: true });
		store.upsertBot({ agentId: "edge-old-unread", remote: true });
		const rawStore = JSON.parse(readFileSync(botTeamStoreFile(dir), "utf8")) as {
			bots: Record<string, unknown>[];
		};
		const oldReadRecord = rawStore.bots.find((b) => b.agentId === "edge-old-read")!;
		oldReadRecord.lastSummary = "Pre-ID OK";
		oldReadRecord.lastMessageAt = 1_000;
		oldReadRecord.lastReadAt = 1_500;
		delete oldReadRecord.lastReplyId;
		const oldUnreadRecord = rawStore.bots.find((b) => b.agentId === "edge-old-unread")!;
		oldUnreadRecord.lastSummary = "Pre-ID unread";
		oldUnreadRecord.lastMessageAt = 1_000;
		delete oldUnreadRecord.lastReplyId;
		writeFileSync(botTeamStoreFile(dir), `${JSON.stringify(rawStore, null, 2)}\n`);
		store.reload(true);
		expect(store.getBot("edge-old-read")?.lastSummary).toBe("Pre-ID OK");
		expect(store.getBot("edge-old-read")?.lastReadAt).toBe(1_500);
		expect(store.getBot("edge-old-read")?.lastReplyId).toBeUndefined();
		expect(store.getBot("edge-old-unread")?.lastSummary).toBe("Pre-ID unread");
		expect(store.getBot("edge-old-unread")?.lastReplyId).toBeUndefined();
		mkdirSync(join(dir, "remote", "chats"), { recursive: true });
		writeFileSync(
			join(dir, "remote", "chats", "edge-old-read.jsonl"),
			`${JSON.stringify({ at: 1_000, from: "machine", text: "Pre-ID OK", id: "old-job" })}\n`,
		);
		writeFileSync(
			join(dir, "remote", "chats", "edge-old-unread.jsonl"),
			`${JSON.stringify({ at: 1_000, from: "machine", text: "Pre-ID unread", id: "old-job-2" })}\n`,
		);
		const chatLog = new MachineChatLog(dir);
		const oldReadReply = chatLog.latestMachineReply("edge-old-read")!;
		store.projectRemotePreview("edge-old-read", () => ({
			at: oldReadReply.at,
			text: oldReadReply.text,
			replyId: machineMessageReplyId(oldReadReply),
		}));
		expect(store.getBot("edge-old-read")?.lastReplyId).toBe(store.getBot("edge-old-read")?.lastReadReplyId);
		expect(botReplyUnread(store.getBot("edge-old-read")!)).toBe(false);

		const oldUnreadReply = chatLog.latestMachineReply("edge-old-unread")!;
		store.projectRemotePreview("edge-old-unread", () => ({
			at: oldUnreadReply.at,
			text: oldUnreadReply.text,
			replyId: machineMessageReplyId(oldUnreadReply),
		}));
		expect(botReplyUnread(store.getBot("edge-old-unread")!)).toBe(true);

		const hub = new RemoteHubController({ agentDir: dir, getStore: () => store });
		try {
			chatLog.append("edge-remote", { at: 1_000, from: "machine", text: "OK", id: "job-1" });
			const firstRemote = chatLog.latestMachineReply("edge-remote")!;
			const firstRemoteId = machineMessageReplyId(firstRemote);
			store.projectRemotePreview("edge-remote", () => ({
				at: firstRemote.at,
				text: firstRemote.text,
				replyId: firstRemoteId,
			}));
			const hubMsgs1 = hub.chat("edge-remote");
			expect(sessionMessageEntryIdOf(hubMsgs1[0]!)).toBe(firstRemoteId);
			store.acknowledgeBotInbox("edge-remote", { replyIds: [firstRemoteId], noticeIds: [] });
			expect(botReplyUnread(store.getBot("edge-remote")!)).toBe(false);

			// Final answer sharing the same transport job ID and identical text gets a distinct record ID and re-raises unread.
			chatLog.append("edge-remote", { at: 1_000, from: "machine", text: "OK", id: "job-1" });
			const secondRemote = chatLog.latestMachineReply("edge-remote")!;
			const secondRemoteId = machineMessageReplyId(secondRemote);
			expect(secondRemoteId).not.toBe(firstRemoteId);
			store.projectRemotePreview("edge-remote", () => ({
				at: secondRemote.at,
				text: secondRemote.text,
				replyId: secondRemoteId,
			}));
			expect(botReplyUnread(store.getBot("edge-remote")!)).toBe(true);
		} finally {
			await hub.stop();
		}
	});
});
