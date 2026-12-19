import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	chmodSync,
	existsSync,
	type FSWatcher,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import http2 from "node:http2";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssistantMessageEventStream, createEmptyUsage, type Model } from "@caupulican/pi-ai";
import { NodeHttp2Handler } from "@smithy/node-http-handler";
import { describe, expect, it, vi } from "vitest";
import {
	dispatchGuardedProviderRequest as dispatchSrcGuardedProviderRequest,
	markProviderTransportPreWire as markSrcPreWire,
	wasProviderTransportWireSent as wasSrcWireSent,
} from "../../ai/src/provider-request-guard.ts";
import { wrapSmithyWireSendHandler as wrapSrcSmithyWireSendHandler } from "../../ai/src/providers/provider-runtime.ts";
import { readBotInbox } from "../src/core/bots/bot-inbox.ts";
import { admitBotPhoneCommand } from "../src/core/bots/bot-phone-command.ts";
import { AwayChannelHosts } from "../src/core/channels/away-channel-host.ts";
import { readAwayChannelCharges } from "../src/core/channels/away-channels.ts";
import { createBuiltInChannelProvider } from "../src/core/channels/built-in-providers.ts";
import { releaseDraftSendClaim, settleChannelDraft } from "../src/core/channels/channel-draft-send.ts";
import {
	type ChannelBatchRecord,
	ChannelJournal,
	type ChannelJournalState,
	DAY_MS,
	digest,
} from "../src/core/channels/channel-journal.ts";
import {
	batchMayAnswer,
	isChannelHeldAgainst,
	liveHolders,
	setLocalChannelSession,
} from "../src/core/channels/channel-message.ts";
import {
	applyBatchSettlement,
	channelJournalWakeAt,
	peekNextDeferredOwnerControl,
	readHeldPendingOwnerControl,
	recordControlDecisionReply,
} from "../src/core/channels/channel-outbox-helpers.ts";
import { resolveChannelPolicies } from "../src/core/channels/channel-policy.ts";
import {
	ChannelAuthorizationError,
	ChannelSendError,
	isChannelSendUnsent,
} from "../src/core/channels/channel-transport.ts";
import {
	cancelDropSettlementRetry,
	clearReplyPendingFence,
	clearSessionUnbufferedReplyFences,
	completeDeferredOwnerControl,
	type ExpectedChannelHolder,
	fencedControlDigests,
	settleDroppedApprovalWithRetry,
	trackedRecoverySessionCount,
} from "../src/core/channels/control-fence-store.ts";
import {
	adoptChannelControlRecovery,
	consumePersistedControlRecovery,
	controlRecoveryFs,
	controlRollbackKey,
	flushControlRecovery,
	hasOrphanedRecoveryForSession,
	hasPersistedControlRecovery,
	loadPersistedControlRecovery,
	mergeControlRecovery,
	type PendingControlRecovery,
	type PendingControlRollback,
	type PendingDecisionReply,
	persistControlRecovery,
	storeOrphanedControlRecovery,
	takeOrphanedControlRecovery,
} from "../src/core/channels/control-recovery-store.ts";
import { JournalDirWatch } from "../src/core/channels/journal-dir-watch.ts";
import { LinkChannelProvider } from "../src/core/channels/link-channel-provider.ts";
import { ownerSenderDigest, policyFingerprint } from "../src/core/channels/owner-channel.ts";
import type {
	OwnerChannelControl,
	OwnerChannelOrigin,
	OwnerDraftView,
} from "../src/core/channels/owner-channel-types.ts";
import { decideOwnerDraft, deliverPendingControlReply, presentDraft } from "../src/core/channels/owner-control.ts";
import { routeLateAnswers } from "../src/core/channels/owner-late-answers.ts";
import { OwnerPush } from "../src/core/channels/owner-push.ts";
import { drainTaskControls } from "../src/core/channels/owner-task-controls.ts";
import {
	OWNER_WAITING_NOTICE_AFTER_MS,
	OWNER_WAITING_READ_SPACING_MS,
	OwnerWaitingNotices,
} from "../src/core/channels/owner-waiting-notices.ts";
import { SessionChannels } from "../src/core/channels/session-channels.ts";
import { SlackChannelProvider } from "../src/core/channels/slack-channel-provider.ts";
import { sessionSemanticUsageOf } from "../src/core/cost/semantic-usage-delivery.ts";
import {
	cancelUndispatchedSummarySpend,
	journalSlotOf,
	readJournal,
	SemanticUsageJournalError,
} from "../src/core/cost/semantic-usage-journal.ts";
import {
	type ChannelInboundHandler,
	type ChannelProvider,
	type ChannelProviderStatus,
	type ChannelStatusReporter,
	DEFAULT_GATEWAY_LIFECYCLE_TIMEOUT_MS,
	GatewayRegistry,
	type JobSchedulerProvider,
} from "../src/core/gateways/channel-provider.ts";
import { ContinuousChatSpendMeter } from "../src/core/memory/continuous-chat-spend.ts";
import type { LinkClientEvents } from "../src/core/remote/link-client.ts";
import { enrollJoin, inviteHubMachine, renameIdentity } from "../src/core/remote/registry.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { ownerChannelTurnOrigin } from "../src/core/turn-origin.ts";
import { SYSTEM_TIMER_SOURCE, type TimerPort } from "../src/core/util/timer-port.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { type FaultableFs, nodeFs } from "../src/kernel/storage/faultable-fs.ts";
import { stampTurnOrigin } from "../src/kernel/turn-origin-stamp.ts";
import * as fsWatch from "../src/utils/fs-watch.ts";

const r62BaseModel = {
	id: "claude-sonnet-4-5",
	name: "Claude",
	api: "anthropic-messages" as const,
	provider: "anthropic" as const,
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"] as ("text" | "image")[],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8000,
	maxTokens: 1000,
};

describe("outbox idempotency round 62 regressions", () => {
	it("separates channels/recovery/<channel>.json from dotted channels and away-spend journal enumeration (Round 62 H1)", () => {
		const dir = mkdtempSync(join(tmpdir(), "r62-h1-"));
		const agentDir = join(dir, "agent");
		const channelsPath = join(agentDir, "channels");
		try {
			mkdirSync(channelsPath, { recursive: true });
			const dottedJournal = new ChannelJournal(agentDir, "telegram.recovery");
			dottedJournal.update(1_000, (state) => {
				state.ignoredTotal = 7;
			});
			const dottedBefore = readFileSync(dottedJournal.path, "utf8");

			const rb = {
				channel: "telegram",
				eventDigest: "d-r62-h1",
				claimSendingAt: 1_000,
				mode: "unsent" as const,
				settledNow: 1_500,
			};
			const failed = persistControlRecovery(agentDir, new Map([["telegram:d-r62-h1", rb]]), new Map(), () => {});
			expect(failed.size).toBe(0);

			const recoverySidecar = join(channelsPath, "recovery", "telegram.json");
			expect(existsSync(recoverySidecar)).toBe(true);
			expect(readFileSync(dottedJournal.path, "utf8")).toBe(dottedBefore);

			// Real away-spend enumeration between publishing and adopting does NOT touch recovery/telegram.json or trip fence.
			const resets: string[] = [];
			const awayRead = readAwayChannelCharges(agentDir, 5.0, 2_000, (p) => resets.push(p));
			expect("unread" in awayRead).toBe(false);
			expect("charges" in awayRead && awayRead.dayAllowanceUntil === undefined).toBe(true);
			expect(resets).toEqual([]);
			expect(existsSync(recoverySidecar)).toBe(true);

			const persistedChannels = new Set<string>();
			const adopted: Array<{ rollbacks: number; replies: number }> = [];
			expect(
				adoptChannelControlRecovery({
					agentDir,
					channel: "telegram",
					persistedChannels,
					canHold: true,
					adopt: (rec) => adopted.push({ rollbacks: rec.rollbacks.size, replies: rec.replies.size }),
					warn: () => {},
				}),
			).toBe(true);
			expect(adopted).toEqual([{ rollbacks: 1, replies: 0 }]);
			expect(persistedChannels.has("telegram")).toBe(true);
		} finally {
			takeOrphanedControlRecovery(agentDir);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("performs CAS sidecar consumption, preserves concurrent entries, and refuses overwriting unreadable/corrupt/oversized sidecars (Round 62 M1)", () => {
		const dir = mkdtempSync(join(tmpdir(), "r62-m1-"));
		const agentDir = join(dir, "agent");
		const recoveryFile = join(agentDir, "channels", "recovery", "telegram.json");
		try {
			const rb1 = {
				channel: "telegram",
				eventDigest: "d-r62-m1-1",
				claimSendingAt: 1_000,
				mode: "unsent" as const,
				settledNow: 1_200,
			};
			const rb2 = {
				channel: "telegram",
				eventDigest: "d-r62-m1-2",
				claimSendingAt: 2_000,
				mode: "unsent" as const,
				settledNow: 2_200,
			};

			// (a) Process A loads rb1, Process B concurrently appends rb2 before A finishes flushing rb1 -> CAS preserves rb2.
			expect(
				persistControlRecovery(agentDir, new Map([["telegram:d-r62-m1-1", rb1]]), new Map(), () => {}).size,
			).toBe(0);
			const loadedByA = loadPersistedControlRecovery(agentDir, "telegram");
			expect(loadedByA?.rollbacks.size).toBe(1);

			expect(
				persistControlRecovery(agentDir, new Map([["telegram:d-r62-m1-2", rb2]]), new Map(), () => {}).size,
			).toBe(0);

			consumePersistedControlRecovery(agentDir, "telegram", [rb1], []);
			expect(existsSync(recoveryFile)).toBe(true);
			const remaining = loadPersistedControlRecovery(agentDir, "telegram");
			expect([...(remaining?.rollbacks.values() ?? [])]).toEqual([rb2]);

			consumePersistedControlRecovery(agentDir, "telegram", [rb2], []);
			expect(existsSync(recoveryFile)).toBe(false);

			// (b) Corrupt, unreadable, and oversized existing sidecars are NEVER overwritten; oversized publish is refused pre-write.
			writeFileSync(recoveryFile, "{corrupt-sidecar");
			const corruptWarns: string[] = [];
			expect(
				persistControlRecovery(agentDir, new Map([["telegram:d-r62-m1-1", rb1]]), new Map(), (m) =>
					corruptWarns.push(m),
				).has("telegram"),
			).toBe(true);
			expect(corruptWarns.length).toBeGreaterThanOrEqual(1);
			expect(readFileSync(recoveryFile, "utf8")).toBe("{corrupt-sidecar");

			rmSync(recoveryFile, { force: true });
			expect(
				persistControlRecovery(agentDir, new Map([[controlRollbackKey(rb1), rb1]]), new Map(), () => {}).size,
			).toBe(0);
			const validJsonBefore = readFileSync(recoveryFile, "utf8");
			if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
				chmodSync(recoveryFile, 0o000);
				const unreadableWarns: string[] = [];
				expect(
					persistControlRecovery(agentDir, new Map([[controlRollbackKey(rb2), rb2]]), new Map(), (m) =>
						unreadableWarns.push(m),
					).has("telegram"),
				).toBe(true);
				expect(unreadableWarns.length).toBeGreaterThanOrEqual(1);
				chmodSync(recoveryFile, 0o644);
				expect(readFileSync(recoveryFile, "utf8")).toBe(validJsonBefore);
			}
			const readFaultWarns: string[] = [];
			expect(
				persistControlRecovery(
					agentDir,
					new Map([[controlRollbackKey(rb2), rb2]]),
					new Map(),
					(m) => readFaultWarns.push(m),
					() => {
						throw Object.assign(new Error("EACCES read sidecar"), { code: "EACCES" });
					},
				).has("telegram"),
			).toBe(true);
			expect(readFaultWarns.length).toBeGreaterThanOrEqual(1);
			expect(readFileSync(recoveryFile, "utf8")).toBe(validJsonBefore);

			const oversizedExisting = `${JSON.stringify({
				version: 1,
				rollbacks: [],
				replies: [
					{ channel: "telegram", eventDigest: "d-big", sessionId: "s-1", replyText: "b".repeat(1024 * 1024) },
				],
			})}\n`;
			writeFileSync(recoveryFile, oversizedExisting);
			expect(
				persistControlRecovery(agentDir, new Map([["telegram:d-r62-m1-1", rb1]]), new Map(), () => {}).has(
					"telegram",
				),
			).toBe(true);
			expect(readFileSync(recoveryFile, "utf8")).toBe(oversizedExisting);

			rmSync(recoveryFile, { force: true });
			expect(
				persistControlRecovery(
					agentDir,
					new Map(),
					new Map([
						[
							"telegram:d-too-large",
							{
								channel: "telegram",
								eventDigest: "d-too-large",
								sessionId: "s-1",
								replyText: "x".repeat(1024 * 1024),
							},
						],
					]),
					() => {},
				).has("telegram"),
			).toBe(true);
			expect(existsSync(recoveryFile)).toBe(false);
		} finally {
			try {
				chmodSync(recoveryFile, 0o644);
			} catch {}
			takeOrphanedControlRecovery(agentDir);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("publishes durably when local sibling is served_elsewhere and fences deferred controls during sidecar read faults in work() (Round 62 M2)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r62-m2-"));
		const agentDir = join(dir, "agent");
		const cwd = join(dir, "cwd");
		const channelsPath = join(agentDir, "channels");
		const recoveryFile = join(channelsPath, "recovery", "telegram.json");
		try {
			mkdirSync(channelsPath, { recursive: true });
			mkdirSync(cwd, { recursive: true });
			writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
				mode: 0o600,
			});
			chmodSync(join(channelsPath, "telegram.token"), 0o600);
			const policies = resolveChannelPolicies([
				{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
			]);
			const resolvedTg = (() => {
				const r = policies.get("telegram")!;
				return r.kind === "policy" ? r.policy : undefined;
			})()!;

			let clockNow = 8_000_000;
			const wakeMap = new Map<number, { cb: () => void; at: number }>();
			let nextWake = 1;
			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (cb, ms) => {
					const id = nextWake++;
					wakeMap.set(id, { cb, at: clockNow + Math.max(0, ms) });
					return id as unknown as ReturnType<typeof setTimeout>;
				},
				clearTimeout: (h) => {
					wakeMap.delete(h as unknown as number);
				},
			};

			const sent: string[] = [];
			const warns: string[] = [];
			let statusChecks = 0;
			let polls = 0;
			const tg = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: (m) => warns.push(m),
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
					sent.push(parsed.text ?? "");
					return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				},
			})!;
			const origStart = tg.start.bind(tg);
			tg.start = (onIn, report) => origStart(onIn, report);

			const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess-1")));
			const ctrl: OwnerChannelControl = {
				drafts: () => [],
				approve: () => "absent",
				deny: () => "absent",
				waiting: () => {
					if ((new Error().stack ?? "").includes("runStatusOwnerControl")) statusChecks += 1;
					return { sessionId: mgr.getSessionId(), cwd, work: { busy: false, phase: "idle" }, calls: [] };
				},
				onDraftHeld: () => () => {},
			};
			const ownerDelivery = {
				holdsForeground: () => false,
				holdMeteredMoves: () => () => {},
				isOwnerChannelLive: () => true,
				deliver: () => {},
				deliverMessage: () => true,
				deliverApproval: () => {},
				observeRunUsage: () => () => {},
				abortRun: () => {},
				releaseRun: () => {},
				control: () => ctrl,
			};
			const channels = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: (m) => warns.push(m),
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: ownerDelivery as never,
				ownerControl: () => ctrl,
				now: () => clockNow,
				wakeTimers,
			});
			channels.registerChannel(tg);
			channels.start();
			await new Promise((r) => setTimeout(r, 30));

			// (a) Stopping with only a "served_elsewhere" local sibling publishes durably to channels/recovery/telegram.json.
			const siblingMgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess-sibling")));
			const sibling = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => siblingMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => clockNow,
				wakeTimers,
			});
			let siblingPolls = 0;
			sibling.registerChannel(
				createBuiltInChannelProvider("telegram", resolvedTg, {
					agentDir,
					warn: () => {},
					fetch: async (_url, init) => {
						siblingPolls += 1;
						if (siblingPolls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					},
				})!,
			);
			sibling.start();
			await new Promise((r) => setTimeout(r, 20));
			expect((sibling as unknown as { custodyState(c: string): string }).custodyState("telegram")).toBe("unheld");

			const intMain = channels as unknown as {
				pendingControlRollbacks: Map<
					string,
					{ channel: string; eventDigest: string; claimSendingAt: number; mode: "unsent"; settledNow: number }
				>;
			};
			intMain.pendingControlRollbacks.set("telegram:d-r62-m2-rb", {
				channel: "telegram",
				eventDigest: "d-r62-m2-rb",
				claimSendingAt: clockNow,
				mode: "unsent",
				settledNow: clockNow,
			});
			// Keep telegram.json held by another live OS process (ppid) across channels.stop() so sibling stays "served_elsewhere".
			new ChannelJournal(agentDir, "telegram").update(clockNow, (state) => {
				state.holder = { sessionId: "external-process-holder", pid: process.ppid };
			});
			const origUpdate = ChannelJournal.prototype.update;
			const updBlock = vi.spyOn(ChannelJournal.prototype, "update").mockImplementation(function (
				this: ChannelJournal,
				nowArg: number | (() => number),
				fn: (state: ChannelJournalState, lockedNow: number) => unknown,
			) {
				if ((new Error().stack ?? "").includes("flushPendingControlRollbacks")) {
					throw new Error("EIO stop rollback flush");
				}
				return origUpdate.call(this, nowArg, fn);
			});
			await channels.stop();
			updBlock.mockRestore();
			await new Promise((r) => setTimeout(r, 20));
			expect(existsSync(recoveryFile)).toBe(true);
			expect(
				(sibling as unknown as { pendingControlRollbacks: Map<string, unknown> }).pendingControlRollbacks.size,
			).toBe(0);
			await sibling.stop();
			rmSync(recoveryFile, { force: true });
			new ChannelJournal(agentDir, "telegram").update(clockNow, (state) => {
				state.holder = undefined;
			});

			// (b) Corrupt recovery/telegram.json during work() adds channel to failedChannels, skips deferred owner controls, and preserves recovery wake until repaired.
			let polls2 = 0;
			const tg2 = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: (m) => warns.push(m),
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls2 += 1;
						if (polls2 === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
					sent.push(parsed.text ?? "");
					return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				},
			})!;
			const channels2 = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: (m) => warns.push(m),
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: ownerDelivery as never,
				ownerControl: () => ctrl,
				now: () => clockNow,
				wakeTimers,
			});
			channels2.registerChannel(tg2);
			channels2.start();
			await new Promise((r) => setTimeout(r, 30));

			const journal = new ChannelJournal(agentDir, "telegram");
			const senderDig = ownerSenderDigest("telegram", "1001", tg2)!;
			journal.update(clockNow, (state) => {
				state.pendingControls = [
					{
						eventDigest: "d-r62-m2-status",
						senderDigest: senderDig,
						control: { kind: "status" },
						event: {
							eventId: "ev-r62-m2-status",
							conversationKey: "conv-r62-m2",
							address: "12345",
							senderId: "1001",
							senderLabel: "owner",
							verified: true,
							kind: "message",
							text: "status",
							receivedAt: clockNow,
							privateChat: true,
							forwarded: false,
						},
						admittedAt: clockNow,
						replyState: "pending",
					},
				];
			});
			mkdirSync(join(channelsPath, "recovery"), { recursive: true });
			writeFileSync(recoveryFile, "{bad-json-sidecar");
			wakeMap.clear();
			await (channels2 as unknown as { work(): Promise<void> }).work();

			expect(statusChecks).toBe(0);
			expect(sent).toEqual([]);
			expect(warns.some((w) => w.includes("persisted control recovery could not be read"))).toBe(true);
			expect(wakeMap.size).toBeGreaterThanOrEqual(1);

			rmSync(recoveryFile, { force: true });
			const nextWakeEntry = [...wakeMap.entries()].sort((a, b) => a[1].at - b[1].at)[0]!;
			wakeMap.delete(nextWakeEntry[0]);
			clockNow = Math.max(clockNow, nextWakeEntry[1].at);
			nextWakeEntry[1].cb();
			for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 80));

			expect(statusChecks).toBe(1);
			expect(sent.length).toBe(1);
			await channels2.stop();
		} finally {
			takeOrphanedControlRecovery(agentDir);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps failed undispatched settle out of .cancels, skips flight tokens during foreign reconcile, and transitions dead reserved A in-place near cap while B proceeds (Round 62 M3 + M4)", () => {
		const dir = mkdtempSync(join(tmpdir(), "r62-m3m4-"));
		const cancelDirB = join(dir, "spend-b.json.cancels");
		try {
			const clockNow = 1_700_000_000_000;
			const timers: TimerPort = {
				now: () => clockNow,
				setTimeout: () => ({ unref() {} }) as never,
				clearTimeout: () => {},
			};
			const keyA = createHash("sha256").update("r62-m3-proj-a").digest("hex");
			const keyB = createHash("sha256").update("r62-m4-proj-b").digest("hex");
			const idA = {
				sessionId: "sess-r62-a",
				sessionFile: join(dir, "a.jsonl"),
				headerTimestamp: "2026-12-04T00:00:00.000Z",
				persisted: true,
			};
			const idB = {
				sessionId: "sess-r62-b",
				sessionFile: join(dir, "b.jsonl"),
				headerTimestamp: "2026-12-04T00:00:00.000Z",
				persisted: true,
			};

			// (a) Failed spend.json rename during settle(..., false) leaves NO actionable .cancels/<key>.json and foreign reconcile skips flight entries.
			const spendFileA = join(dir, "spend-a.json");
			let failRename = false;
			const faultFs: FaultableFs = {
				...nodeFs,
				renameSync: (oldPath, newPath) => {
					if (failRename && newPath === spendFileA) {
						throw Object.assign(new Error("EIO spend rename"), { code: "EIO" });
					}
					nodeFs.renameSync(oldPath, newPath);
				},
			};
			let cancelCountA = 0;
			const meterA = new ContinuousChatSpendMeter(
				spendFileA,
				() => 50,
				timers,
				{
					own: () => ({ pid: process.pid, startTime: "200", hostname: "test-host", machineId: "a".repeat(32) }),
					judge: () => "alive",
				},
				faultFs,
				{
					read: () => ({ kind: "unresolved" }),
					acknowledge: () => {},
					cancelUndispatched: () => {
						cancelCountA += 1;
					},
					requestRecovery: () => ({ kind: "unknown" }),
				},
			);
			const tokA = meterA.claim(keyA, idA, true);
			meterA.attempt(keyA, tokA, true);
			failRename = true;
			expect(() => meterA.settle(keyA, tokA, false, undefined, undefined, false, true)).toThrow("EIO spend rename");
			failRename = false;

			expect(existsSync(`${spendFileA}.cancels/${keyA}.json`)).toBe(false);
			expect(
				(JSON.parse(readFileSync(spendFileA, "utf8")) as { circuits: Record<string, { status: string }> }).circuits[
					keyA
				]?.status,
			).toBe("flight");
			expect(meterA.hold(true)).toBeUndefined();
			expect(cancelCountA).toBe(0);

			// Plant a .cancels/<keyA>.json entry matching the live flight token -> reconcile MUST skip it without cancelling.
			mkdirSync(`${spendFileA}.cancels`, { recursive: true });
			writeFileSync(
				`${spendFileA}.cancels/${keyA}.json`,
				JSON.stringify({ version: 1, entries: [{ token: tokA, identity: idA }] }),
			);
			expect(meterA.hold(true)).toBeUndefined();
			expect(cancelCountA).toBe(0);

			// (b) Near-cap spend.json + abandoned dead reserved A + unwritable .cancels -> A transitions in-place to held+pendingCancel while B claims, reconciles, and acknowledges.
			const spendFileB = join(dir, "spend-b.json");
			const deadPid = 999_992;
			const tokDeadA = "aaaaaaaa-0000-4000-8000-000000000001";
			const idDummy = {
				sessionId: "sess-r62-dummy",
				sessionFile: join(dir, `${"d".repeat(3900)}.jsonl`),
				headerTimestamp: "2026-12-04T00:00:00.000Z",
				persisted: true,
			};
			const today = new Date(clockNow).toISOString().slice(0, 10);
			writeFileSync(
				spendFileB,
				`${JSON.stringify({
					schemaVersion: 3,
					day: today,
					usd: 0,
					archivedMeasuredUsd: 0,
					pendingCancels: Array.from({ length: 62 }, (_, i) => ({
						token: `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`,
						identity: idDummy,
					})),
					circuits: {
						[keyA]: {
							status: "reserved",
							token: tokDeadA,
							owner: { pid: deadPid, startTime: "100", hostname: "test-host", machineId: "a".repeat(32) },
							identity: idA,
						},
					},
				})}\n`,
			);
			const preBytes = readFileSync(spendFileB).byteLength;
			expect(preBytes).toBeGreaterThan(256 * 1024 - 8 * 1024);
			expect(preBytes).toBeLessThan(256 * 1024);

			mkdirSync(cancelDirB, { recursive: true });
			chmodSync(cancelDirB, 0o555);
			let ownerAliveB = true;
			let settledB1: string | undefined;
			const ackedB = new Set<string>();
			const meterB = new ContinuousChatSpendMeter(
				spendFileB,
				() => 50,
				timers,
				{
					own: () => ({ pid: process.pid, startTime: "200", hostname: "test-host", machineId: "a".repeat(32) }),
					judge: (o) => (o.pid === deadPid || !ownerAliveB ? "dead" : "alive"),
				},
				undefined,
				{
					read: (_id, token) =>
						token === settledB1 && !ackedB.has(token)
							? { kind: "known", costUsd: 0.25, observedAtMs: clockNow, summarySpendPending: true }
							: { kind: "unresolved" },
					acknowledge: (_id, token) => {
						ackedB.add(token);
					},
					cancelUndispatched: (identity) => {
						if (identity.sessionId === idDummy.sessionId || identity.sessionId === idA.sessionId)
							throw new Error("EIO retired lock");
					},
					requestRecovery: () => ({ kind: "unknown" }),
				},
			);

			const tokB1 = meterB.claim(keyB, idB, true);
			settledB1 = tokB1;
			meterB.attempt(keyB, tokB1, true);
			meterB.settle(keyB, tokB1, true, 0.25, clockNow, true, true);
			expect(meterB.hold(true)).toBeUndefined();
			expect(ackedB.has(tokB1)).toBe(true);

			const afterB = JSON.parse(readFileSync(spendFileB, "utf8")) as {
				circuits: Record<string, { status: string; token: string; pendingCancel?: unknown }>;
			};
			expect(afterB.circuits[keyA]?.status).toBe("held");
			expect(afterB.circuits[keyA]?.token).toBe(tokDeadA);
			expect(afterB.circuits[keyA]?.pendingCancel).toBeDefined();

			const tokB2 = meterB.claim(keyB, idB, true);
			meterB.attempt(keyB, tokB2, true);
			ownerAliveB = false;
			expect(meterB.acknowledgeUnresolved()).toEqual({ cleared: 1, remaining: 0, tokens: [tokB2] });
		} finally {
			try {
				chmodSync(cancelDirB, 0o755);
			} catch {}
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("retires legal archived standing request when active .retired is unreadable and rejects duplicate HTTP/2 singleton headers in Bedrock before wireSent (Round 62 Low #1/#2)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r62-low-"));
		const timers: TimerPort = {
			now: () => 100_000,
			setTimeout: () => ({ unref() {} }) as never,
			clearTimeout: () => {},
		};
		let retiredPathToRestore: string | undefined;
		try {
			// Low #1: Active .retired is chmod 0o000 (unreadable), while .retired.1 holds archived legal <= 200-char token.
			const cwd = join(dir, "cwd");
			const roots = ownerSessionStorageRoots(join(dir, "sess"));
			mkdirSync(cwd, { recursive: true });
			const mgr = SessionManager.create(cwd, roots);
			mgr.appendMessage({ role: "user", content: "seed r62 low1", timestamp: 1 });
			mgr.flushBufferedEntries();
			const deliv = sessionSemanticUsageOf(mgr, timers);
			const id = deliv.summarySpendIdentity();
			const slot = journalSlotOf(id)!;
			const retiredPath = `${slot.path}.retired`;
			const archivedLegal = `r62-arch-${"a".repeat(24)}`;
			const missingLegal = `r62-miss-${"b".repeat(24)}`;
			expect(archivedLegal.length).toBeLessThanOrEqual(200);
			expect(missingLegal.length).toBeLessThanOrEqual(200);

			const lease = deliv.beginMaintenance("history_summary", 10);
			for (const rid of [archivedLegal, missingLegal]) {
				lease.beginRequest({
					requestId: rid,
					provider: "anthropic",
					model: "claude-sonnet-4-6",
					route: "history_summary",
					origin: { sessionId: id.sessionId },
					startedAt: new Date(100_000).toISOString(),
					summarySpendPending: true,
				});
			}
			lease.release();

			writeFileSync(
				`${retiredPath}.1`,
				`${JSON.stringify({
					version: 1,
					sessionId: id.sessionId,
					headerTimestamp: id.headerTimestamp,
					ids: [archivedLegal],
				})}\n`,
			);
			rmSync(retiredPath, { force: true });
			mkdirSync(retiredPath);
			retiredPathToRestore = retiredPath;

			// Archived legal token succeeds and clears standing request despite unreadable active .retired.
			expect(() => cancelUndispatchedSummarySpend(id, archivedLegal)).not.toThrow();
			expect(readJournal(slot)?.unresolved?.some((r) => r.requestId === archivedLegal) ?? false).toBe(false);

			// Non-archived legal token fails closed ("unavailable") and leaves its standing request intact.
			let missingErr: unknown;
			try {
				cancelUndispatchedSummarySpend(id, missingLegal);
			} catch (err) {
				missingErr = err;
			}
			expect(missingErr).toBeInstanceOf(SemanticUsageJournalError);
			expect((missingErr as SemanticUsageJournalError).reason).toBe("unavailable");
			expect(readJournal(slot)?.unresolved?.some((r) => r.requestId === missingLegal)).toBe(true);

			// Low #2: Bedrock HTTP/2 rejects duplicate singleton headers (distinct-case keys + multi-element arrays) before wireSent.
			const bedrockModel: Model<"bedrock-converse-stream"> = {
				...r62BaseModel,
				id: "us.anthropic.claude-sonnet-4-6-v1:0",
				provider: "amazon-bedrock",
				api: "bedrock-converse-stream",
				baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
			};
			const makeH2 = () => {
				const h2 = new NodeHttp2Handler();
				const handleSpy = vi.fn(async () => ({ response: { statusCode: 200 } }));
				(h2 as unknown as { handle: typeof handleSpy }).handle = handleSpy;
				return { h2, handleSpy };
			};
			const finishBedrock = (stream: AssistantMessageEventStream) => {
				stream.push({
					type: "done",
					reason: "stop",
					message: {
						role: "assistant",
						content: [],
						api: bedrockModel.api,
						provider: bedrockModel.provider,
						model: bedrockModel.id,
						usage: createEmptyUsage(),
						stopReason: "stop",
						timestamp: Date.now(),
					},
				});
				stream.end();
			};
			for (const dupHeaders of [
				{ "content-type": "application/json", "Content-Type": "text/plain" },
				{ "content-type": ["application/json", "text/plain"] },
			]) {
				const { h2, handleSpy } = makeH2();
				let wireSent = false;
				await dispatchSrcGuardedProviderRequest(
					bedrockModel,
					{
						requestGuard: () => undefined,
						providerResponseObserver: {
							begin: () => ({
								markPreWire: () => {},
								markWireSent: () => {
									wireSent = true;
								},
								complete: () => {},
								failed: () => {},
							}),
						},
					},
					(providerOptions) => {
						const stream = new AssistantMessageEventStream();
						void (async () => {
							markSrcPreWire(providerOptions);
							const wrapped = wrapSrcSmithyWireSendHandler(h2, providerOptions) as unknown as {
								handle: (req: { protocol?: string; headers?: unknown }) => Promise<unknown>;
							};
							await expect(wrapped.handle({ protocol: "https:", headers: dupHeaders })).rejects.toThrow(
								TypeError,
							);
							expect(handleSpy).not.toHaveBeenCalled();
							expect(wireSent).toBe(false);
							expect(wasSrcWireSent(providerOptions)).toBe(false);
							finishBedrock(stream);
						})();
						return stream;
					},
				).result();
			}

			const { h2: okH2, handleSpy: okSpy } = makeH2();
			let okWireSent = false;
			await dispatchSrcGuardedProviderRequest(
				bedrockModel,
				{
					requestGuard: () => undefined,
					providerResponseObserver: {
						begin: () => ({
							markPreWire: () => {},
							markWireSent: () => {
								okWireSent = true;
							},
							complete: () => {},
							failed: () => {},
						}),
					},
				},
				(providerOptions) => {
					const stream = new AssistantMessageEventStream();
					void (async () => {
						markSrcPreWire(providerOptions);
						const wrapped = wrapSrcSmithyWireSendHandler(okH2, providerOptions) as unknown as {
							handle: (req: { protocol?: string; headers?: unknown }) => Promise<unknown>;
						};
						await wrapped.handle({
							protocol: "https:",
							headers: { "x-amz-target": "BedrockRuntime", "content-type": "application/json" },
						});
						expect(okSpy).toHaveBeenCalledTimes(1);
						expect(okWireSent).toBe(true);
						expect(wasSrcWireSent(providerOptions)).toBe(true);
						finishBedrock(stream);
					})();
					return stream;
				},
			).result();
		} finally {
			if (retiredPathToRestore) {
				rmSync(retiredPathToRestore, { recursive: true, force: true });
			}
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("preserves multiple claimSendingAt rollback generations across merge, adoption, flush, and CAS unlink (Round 63 M1)", () => {
		const dir = mkdtempSync(join(tmpdir(), "r63-m1-"));
		const agentDir = join(dir, "agent");
		const recoveryFile = join(agentDir, "channels", "recovery", "telegram.json");
		try {
			const rbStale: PendingControlRollback = {
				channel: "telegram",
				eventDigest: "d-r63-m1",
				claimSendingAt: 100,
				mode: "unsent",
				settledNow: 150,
			};
			const rbNewer: PendingControlRollback = {
				channel: "telegram",
				eventDigest: "d-r63-m1",
				claimSendingAt: 200,
				mode: "unsent",
				settledNow: 250,
			};

			// Persist stale generation 100 on disk, orphan newer generation 200 in-memory, and seed journal at sendingAt=200.
			expect(
				persistControlRecovery(agentDir, new Map([[controlRollbackKey(rbStale), rbStale]]), new Map(), () => {})
					.size,
			).toBe(0);
			storeOrphanedControlRecovery(agentDir, {
				rollbacks: new Map([[controlRollbackKey(rbNewer), rbNewer]]),
				replies: new Map(),
			});

			const journal = new ChannelJournal(agentDir, "telegram");
			journal.update(300, (state) => {
				state.pendingControls = [
					{
						eventDigest: "d-r63-m1",
						senderDigest: "sd-r63",
						control: { kind: "status" },
						event: {
							eventId: "ev-r63-m1",
							conversationKey: "conv-r63-m1",
							address: "12345",
							senderId: "1001",
							senderLabel: "owner",
							verified: true,
							kind: "message",
							text: "status",
							receivedAt: 100,
						},
						admittedAt: 100,
						decisionReply: "Status OK",
						replyState: "sending",
						replySendingAt: 200,
					},
				];
			});

			const rollbacks = new Map<string, PendingControlRollback>();
			const replies = new Map<string, PendingDecisionReply>();
			const persistedChannels = new Set<string>();
			expect(
				adoptChannelControlRecovery({
					agentDir,
					channel: "telegram",
					persistedChannels,
					canHold: true,
					adopt: (rec) => mergeControlRecovery(rollbacks, replies, rec),
					warn: () => {},
				}),
			).toBe(true);
			expect(rollbacks.size).toBe(2);
			expect(rollbacks.get(controlRollbackKey(rbStale))).toEqual(rbStale);
			expect(rollbacks.get(controlRollbackKey(rbNewer))).toEqual(rbNewer);

			flushControlRecovery({
				replies,
				rollbacks,
				agentDir,
				persistedChannels,
				journal: () => journal,
				now: () => 500,
				warn: () => {},
				currentSessionId: "sess-r63-m1",
				canHold: () => true,
				onFailedChannel: () => {},
				onRetryScheduled: () => {},
				onUnauthorizedApplied: () => {},
			});
			expect(rollbacks.size).toBe(0);
			expect(existsSync(recoveryFile)).toBe(false);
			const settled = journal.read().result.pendingControls?.[0];
			expect(settled?.replyState).toBe("pending");
			expect(settled?.replySendingAt).toBeUndefined();
			expect(settled?.replyAttempts).toBe(1);
		} finally {
			takeOrphanedControlRecovery(agentDir);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("fences live inbound owner control in runOwnerControl when recovery sidecar is corrupt and executes once after recovery (Round 63 M2)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r63-m2-"));
		const agentDir = join(dir, "agent");
		const cwd = join(dir, "cwd");
		const channelsPath = join(agentDir, "channels");
		const recoveryFile = join(channelsPath, "recovery", "telegram.json");
		try {
			mkdirSync(join(channelsPath, "recovery"), { recursive: true });
			mkdirSync(cwd, { recursive: true });
			writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
				mode: 0o600,
			});
			chmodSync(join(channelsPath, "telegram.token"), 0o600);
			const policies = resolveChannelPolicies([
				{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
			]);
			const resolvedTg = (() => {
				const r = policies.get("telegram")!;
				return r.kind === "policy" ? r.policy : undefined;
			})()!;

			let clockNow = 9_000_000;
			const wakeMap = new Map<number, { cb: () => void; at: number }>();
			let nextWake = 1;
			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (cb, ms) => {
					const id = nextWake++;
					wakeMap.set(id, { cb, at: clockNow + Math.max(0, ms) });
					return id as unknown as ReturnType<typeof setTimeout>;
				},
				clearTimeout: (h) => {
					wakeMap.delete(h as unknown as number);
				},
			};

			const sent: string[] = [];
			const warns: string[] = [];
			let statusChecks = 0;
			let polls = 0;
			let inbound!: (ev: unknown) => Promise<void>;
			const tg = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: (m) => warns.push(m),
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
					sent.push(parsed.text ?? "");
					return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				},
			})!;
			const origStart = tg.start.bind(tg);
			tg.start = (onIn, report) => {
				inbound = onIn as (ev: unknown) => Promise<void>;
				return origStart(onIn, report);
			};

			const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess")));
			const ctrl: OwnerChannelControl = {
				drafts: () => [],
				approve: () => "absent",
				deny: () => "absent",
				waiting: () => {
					if ((new Error().stack ?? "").includes("runStatusOwnerControl")) statusChecks += 1;
					return { sessionId: mgr.getSessionId(), cwd, work: { busy: false, phase: "idle" }, calls: [] };
				},
				onDraftHeld: () => () => {},
			};
			const ownerDelivery = {
				holdsForeground: () => false,
				holdMeteredMoves: () => () => {},
				isOwnerChannelLive: () => true,
				deliver: () => {},
				deliverMessage: () => true,
				deliverApproval: () => {},
				observeRunUsage: () => () => {},
				abortRun: () => {},
				releaseRun: () => {},
				control: () => ctrl,
			};
			const channels = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: (m) => warns.push(m),
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: ownerDelivery as never,
				ownerControl: () => ctrl,
				now: () => clockNow,
				wakeTimers,
			});
			channels.registerChannel(tg);
			channels.start();
			await new Promise((r) => setTimeout(r, 30));

			// Corrupt sidecar right before live inbound owner command arrives via receive -> fenced cleanly without dropping durable pendingControl.
			writeFileSync(recoveryFile, "{corrupt-r63-m2");
			wakeMap.clear();
			await inbound({
				conversationKey: "conv-r63-m2",
				text: "status",
				eventId: "ev-r63-m2-live",
				sender: { id: "1001", label: "owner", verified: true },
				address: "12345",
				kind: "message",
				receivedAt: clockNow,
				privateChat: true,
				forwarded: false,
			});
			await new Promise((r) => setTimeout(r, 40));

			expect(statusChecks).toBe(0);
			expect(sent).toEqual([]);
			expect(warns.some((w) => w.includes("persisted control recovery could not be read"))).toBe(true);
			const journal = new ChannelJournal(agentDir, "telegram");
			expect(journal.read().result.pendingControls?.some((c) => c.event.eventId === "ev-r63-m2-live")).toBe(true);
			expect(wakeMap.size).toBeGreaterThanOrEqual(1);

			// Repair sidecar and fire recovery wake -> executes status once cleanly.
			rmSync(recoveryFile, { force: true });
			const nextWakeEntry = [...wakeMap.entries()].sort((a, b) => a[1].at - b[1].at)[0]!;
			wakeMap.delete(nextWakeEntry[0]);
			clockNow = Math.max(clockNow, nextWakeEntry[1].at);
			nextWakeEntry[1].cb();
			for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 80));

			expect(statusChecks).toBe(1);
			expect(sent).toHaveLength(1);
			await channels.stop();
		} finally {
			takeOrphanedControlRecovery(agentDir);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("immediately hands off late post-stop onRollbackFailed and onReplyWriteFailed via parkRecovery so replacement recovers once (Round 63 M3)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r63-m3-"));
		const origUpdate = ChannelJournal.prototype.update;
		const agentDirs: string[] = [];
		try {
			const makeSetup = (sub: string) => {
				const agentDir = join(dir, sub, "agent");
				const cwd = join(dir, sub, "cwd");
				const channelsPath = join(agentDir, "channels");
				agentDirs.push(agentDir);
				mkdirSync(channelsPath, { recursive: true });
				mkdirSync(cwd, { recursive: true });
				writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
					mode: 0o600,
				});
				chmodSync(join(channelsPath, "telegram.token"), 0o600);
				const policies = resolveChannelPolicies([
					{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
				]);
				const resolvedTg = (() => {
					const r = policies.get("telegram")!;
					return r.kind === "policy" ? r.policy : undefined;
				})()!;
				return { agentDir, cwd, channelsPath, policies, resolvedTg };
			};

			// (a) Delayed provider send() settling proved-unsent with failed journal rollback AFTER channels1.stop().
			{
				const sA = makeSetup("a");
				const recoveryFileA = join(sA.channelsPath, "recovery", "telegram.json");
				let clockNowA = 10_000_000;
				const wakeMapA2 = new Map<number, { cb: () => void; at: number }>();
				let idA = 1;
				const makeTimers = (m: Map<number, { cb: () => void; at: number }>): TimerPort => ({
					now: () => clockNowA,
					setTimeout: (cb, ms) => {
						const id = idA++;
						m.set(id, { cb, at: clockNowA + Math.max(0, ms) });
						return id as unknown as ReturnType<typeof setTimeout>;
					},
					clearTimeout: (h) => {
						m.delete(h as unknown as number);
					},
				});

				const sentA: string[] = [];
				let holdSend = true;
				let releaseSend!: () => void;
				let onHoldSend!: () => void;
				const sendStarted = new Promise<void>((r) => {
					onHoldSend = r;
				});
				let polls1 = 0;
				let inbound1!: (ev: unknown) => Promise<void>;
				const tg1 = createBuiltInChannelProvider("telegram", sA.resolvedTg, {
					agentDir: sA.agentDir,
					warn: () => {},
					fetch: async (url, init) => {
						if (String(url).endsWith("/getUpdates")) {
							polls1 += 1;
							if (polls1 === 1) {
								return new Response(JSON.stringify({ ok: true, result: [] }), {
									status: 200,
									headers: { "content-type": "application/json" },
								});
							}
							return new Promise<Response>((_res, rej) => {
								const sig = init?.signal;
								if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
								sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
									once: true,
								});
							});
						}
						const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
						sentA.push(parsed.text ?? "");
						return new Response(JSON.stringify({ ok: true, result: { message_id: sentA.length } }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					},
				})!;
				const origStart1 = tg1.start.bind(tg1);
				tg1.start = (onIn, report) => {
					inbound1 = onIn as (ev: unknown) => Promise<void>;
					return origStart1(onIn, report);
				};
				const origSend1 = tg1.send.bind(tg1);
				tg1.send = async (msg) => {
					if (holdSend) {
						onHoldSend();
						await new Promise<void>((resolve) => {
							releaseSend = resolve;
						});
						throw new ChannelSendError("late post-stop proved unsent", "unsent");
					}
					return origSend1(msg);
				};

				const mgr1 = SessionManager.create(sA.cwd, ownerSessionStorageRoots(join(dir, "a", "sess-1")));
				const ownerMgrA = SessionManager.create(sA.cwd, ownerSessionStorageRoots(join(dir, "a", "sess-owner")));
				const ctrlA: OwnerChannelControl = {
					drafts: () => [],
					approve: () => "absent",
					deny: () => "absent",
					waiting: () => ({
						sessionId: mgr1.getSessionId(),
						cwd: sA.cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const ownerDelivA = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: () => {},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrlA,
				};
				const c1 = new SessionChannels({
					getAgentDir: () => sA.agentDir,
					getSessionManager: () => mgr1,
					getOwnerSessionManager: () => ownerMgrA,
					getChannelPolicies: () => sA.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: ownerDelivA as never,
					ownerControl: () => ctrlA,
					now: () => clockNowA,
					wakeTimers: makeTimers(new Map()),
				});
				c1.registerChannel(tg1);
				c1.start();
				await new Promise((r) => setTimeout(r, 30));
				const inboundPromise = inbound1({
					conversationKey: "conv-r63-m3a",
					text: "status",
					eventId: "ev-r63-m3a-status",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNowA,
					privateChat: true,
					forwarded: false,
				});
				await sendStarted;
				await c1.stop();
				expect(existsSync(recoveryFileA)).toBe(false);

				// Fail rollback update while delayed provider send resolves proved-unsent (429 after stop abort) AFTER c1.stop().
				const updSpyA = vi.spyOn(ChannelJournal.prototype, "update").mockImplementation(function (
					this: ChannelJournal,
					nowArg: number | (() => number),
					fn: (state: ChannelJournalState, lockedNow: number) => unknown,
				) {
					if ((new Error().stack ?? "").includes("applyPendingControlRollback")) {
						throw new Error("EIO late post-stop rollback");
					}
					return origUpdate.call(this, nowArg, fn);
				});
				releaseSend();
				await inboundPromise;
				await new Promise((r) => setTimeout(r, 30));
				updSpyA.mockRestore();

				expect(
					(c1 as unknown as { pendingControlRollbacks: Map<string, unknown> }).pendingControlRollbacks.size,
				).toBe(0);
				expect(existsSync(recoveryFileA)).toBe(true);

				// Replacement holder recovers rollback, retries after replyRetryAt, and delivers once.
				holdSend = false;
				let polls2 = 0;
				const tg2 = createBuiltInChannelProvider("telegram", sA.resolvedTg, {
					agentDir: sA.agentDir,
					warn: () => {},
					fetch: async (url, init) => {
						if (String(url).endsWith("/getUpdates")) {
							polls2 += 1;
							if (polls2 === 1) {
								return new Response(JSON.stringify({ ok: true, result: [] }), {
									status: 200,
									headers: { "content-type": "application/json" },
								});
							}
							return new Promise<Response>((_res, rej) => {
								const sig = init?.signal;
								if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
								sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
									once: true,
								});
							});
						}
						const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
						sentA.push(parsed.text ?? "");
						return new Response(JSON.stringify({ ok: true, result: { message_id: sentA.length } }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					},
				})!;
				const mgr2 = SessionManager.create(sA.cwd, ownerSessionStorageRoots(join(dir, "a", "sess-2")));
				const c2 = new SessionChannels({
					getAgentDir: () => sA.agentDir,
					getSessionManager: () => mgr2,
					getOwnerSessionManager: () => ownerMgrA,
					getChannelPolicies: () => sA.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: ownerDelivA as never,
					ownerControl: () => ctrlA,
					now: () => clockNowA,
					wakeTimers: makeTimers(wakeMapA2),
				});
				c2.registerChannel(tg2);
				c2.start();
				await new Promise((r) => setTimeout(r, 30));
				for (let step = 0; step < 5 && wakeMapA2.size > 0 && sentA.length < 1; step++) {
					const w = [...wakeMapA2.entries()].sort((a, b) => a[1].at - b[1].at)[0]!;
					wakeMapA2.delete(w[0]);
					clockNowA = Math.max(clockNowA, w[1].at);
					w[1].cb();
					await new Promise((r) => setTimeout(r, 30));
				}
				for (let i = 0; i < 30 && sentA.length < 1; i++) await new Promise((r) => setTimeout(r, 80));
				expect(sentA).toHaveLength(1);
				expect(existsSync(recoveryFileA)).toBe(false);
				await c2.stop();
			}

			// (b) Late onReplyWriteFailed AFTER SessionChannels.stop() immediately persists channels/recovery/telegram.json; replacement delivers once.
			{
				const sB = makeSetup("b");
				const recoveryFileB = join(sB.channelsPath, "recovery", "telegram.json");
				let clockNowB = 11_000_000;
				const wakeMapB2 = new Map<number, { cb: () => void; at: number }>();
				let idB = 1;
				const makeTimersB = (m: Map<number, { cb: () => void; at: number }>): TimerPort => ({
					now: () => clockNowB,
					setTimeout: (cb, ms) => {
						const id = idB++;
						m.set(id, { cb, at: clockNowB + Math.max(0, ms) });
						return id as unknown as ReturnType<typeof setTimeout>;
					},
					clearTimeout: (h) => {
						m.delete(h as unknown as number);
					},
				});
				const sentB: string[] = [];
				let shuttingDownB = false;
				let commitB: ((committed: boolean) => void) | undefined;
				let draftB: OwnerDraftView | undefined = {
					id: "draft-dddddddddddddddd",
					classes: [],
					toolName: "bash",
					rendering: "pwd",
					state: "pending",
					preparedAt: new Date(clockNowB - 2_000).toISOString(),
					origin: ownerChannelTurnOrigin({ channel: "telegram", ref: "b-r63-m3b" }),
				};
				const mgrB1 = SessionManager.create(sB.cwd, ownerSessionStorageRoots(join(dir, "b", "sess-1")));
				const ownerMgrB = SessionManager.create(sB.cwd, ownerSessionStorageRoots(join(dir, "b", "sess-owner")));
				const makeTgB = () => {
					let polls = 0;
					return createBuiltInChannelProvider("telegram", sB.resolvedTg, {
						agentDir: sB.agentDir,
						warn: () => {},
						fetch: async (url, init) => {
							if (String(url).endsWith("/getUpdates")) {
								polls += 1;
								if (polls === 1) {
									return new Response(JSON.stringify({ ok: true, result: [] }), {
										status: 200,
										headers: { "content-type": "application/json" },
									});
								}
								return new Promise<Response>((_res, rej) => {
									const sig = init?.signal;
									if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
									sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
										once: true,
									});
								});
							}
							const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
							sentB.push(parsed.text ?? "");
							return new Response(JSON.stringify({ ok: true, result: { message_id: sentB.length } }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						},
					})!;
				};
				const tgB1 = makeTgB();
				let inboundB1!: (ev: unknown) => Promise<void>;
				const origStartB1 = tgB1.start.bind(tgB1);
				tgB1.start = (onIn, report) => {
					inboundB1 = onIn as (ev: unknown) => Promise<void>;
					return origStartB1(onIn, report);
				};
				const ctrlB: OwnerChannelControl = {
					drafts: () => (draftB ? [draftB] : []),
					approve: (id) => {
						if (draftB && draftB.id === id && draftB.state === "pending") {
							draftB = { ...draftB, state: "approved" };
							return "approved";
						}
						return "absent";
					},
					deny: () => "absent",
					waiting: () => ({
						sessionId: mgrB1.getSessionId(),
						cwd: sB.cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const ownerDelivB = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: (
						_t: string,
						_o: OwnerChannelOrigin,
						_l: () => boolean,
						accept: (a: boolean) => void,
						_r: string | undefined,
						onCommitted?: (c: boolean) => void,
					) => {
						commitB = onCommitted;
						accept(true);
					},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrlB,
				};
				new ChannelJournal(sB.agentDir, "telegram").update(clockNowB - 3_000, (state) => {
					state.batches.push({
						id: "b-r63-m3b",
						sessionId: mgrB1.getSessionId(),
						pid: process.pid,
						conversationKey: "conv-r63-m3b",
						address: "12345",
						eventDigests: ["d-m3b-orig"],
						allowlisted: true,
						acceptedAt: clockNowB - 3_000,
						state: "replied",
						owner: true,
						senderDigest: ownerSenderDigest("telegram", "1001", tgB1)!,
					});
				});
				const cB1 = new SessionChannels({
					getAgentDir: () => sB.agentDir,
					getSessionManager: () => mgrB1,
					getOwnerSessionManager: () => ownerMgrB,
					getChannelPolicies: () => sB.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					away: {
						capReason: () => undefined,
						isShuttingDown: () => shuttingDownB,
						settleClosed: () => {},
						hasUnmeteredQuota: () => false,
					} as never,
					ownerDelivery: ownerDelivB as never,
					ownerControl: () => ctrlB,
					now: () => clockNowB,
					wakeTimers: makeTimersB(new Map()),
				});
				cB1.registerChannel(tgB1);
				cB1.start();
				await new Promise((r) => setTimeout(r, 30));

				await inboundB1({
					conversationKey: "conv-r63-m3b",
					text: "status",
					eventId: "ev-r63-m3b-status",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNowB,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && sentB.length < 1; i++) await new Promise((r) => setTimeout(r, 40));
				clockNowB += 2_000;
				await inboundB1({
					conversationKey: "conv-r63-m3b",
					text: "approve draft-dddddddddddddddd",
					eventId: "ev-r63-m3b-approve",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNowB,
					privateChat: true,
					forwarded: false,
				});
				await new Promise((r) => setTimeout(r, 30));

				shuttingDownB = true;
				await cB1.stop();
				expect(existsSync(recoveryFileB)).toBe(false);

				const updSpyB = vi.spyOn(ChannelJournal.prototype, "update").mockImplementation(function (
					this: ChannelJournal,
					nowArg: number | (() => number),
					fn: (state: ChannelJournalState, lockedNow: number) => unknown,
				) {
					if ((new Error().stack ?? "").includes("recordControlDecisionReply")) {
						throw new Error("EIO late post-stop reply write");
					}
					return origUpdate.call(this, nowArg, fn);
				});
				commitB!(true);
				await new Promise<void>((r) => queueMicrotask(() => queueMicrotask(r)));
				updSpyB.mockRestore();

				expect(
					(cB1 as unknown as { pendingDecisionReplies: Map<string, unknown> }).pendingDecisionReplies.size,
				).toBe(0);
				expect(existsSync(recoveryFileB)).toBe(true);

				const sentBeforeB2 = sentB.length;
				const mgrB2 = SessionManager.create(sB.cwd, ownerSessionStorageRoots(join(dir, "b", "sess-2")));
				const cB2 = new SessionChannels({
					getAgentDir: () => sB.agentDir,
					getSessionManager: () => mgrB2,
					getOwnerSessionManager: () => ownerMgrB,
					getChannelPolicies: () => sB.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: ownerDelivB as never,
					ownerControl: () => ctrlB,
					now: () => clockNowB,
					wakeTimers: makeTimersB(wakeMapB2),
				});
				cB2.registerChannel(makeTgB());
				cB2.start();
				await new Promise((r) => setTimeout(r, 30));
				for (let step = 0; step < 5 && wakeMapB2.size > 0 && sentB.slice(sentBeforeB2).length < 1; step++) {
					const w = [...wakeMapB2.entries()].sort((a, b) => a[1].at - b[1].at)[0]!;
					wakeMapB2.delete(w[0]);
					clockNowB = Math.max(clockNowB, w[1].at);
					w[1].cb();
					await new Promise((r) => setTimeout(r, 30));
				}
				for (let i = 0; i < 30 && sentB.slice(sentBeforeB2).length < 1; i++)
					await new Promise((r) => setTimeout(r, 80));
				expect(sentB.slice(sentBeforeB2)).toEqual([
					"Approved draft draft-dddddddddddddddd; a turn performs it now.",
				]);
				expect(existsSync(recoveryFileB)).toBe(false);
				await cB2.stop();
			}
		} finally {
			for (const ad of agentDirs) takeOrphanedControlRecovery(ad);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 10_000);

	it("wakes idle SessionChannels and AwayChannelHosts automatically on sidecar-only writes to channels/recovery/ (Round 63 M4)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r63-m4-"));
		const agentDirs: string[] = [];
		try {
			const makeSetup = (sub: string) => {
				const agentDir = join(dir, sub, "agent");
				const cwd = join(dir, sub, "cwd");
				const channelsPath = join(agentDir, "channels");
				agentDirs.push(agentDir);
				mkdirSync(join(channelsPath, "recovery"), { recursive: true });
				mkdirSync(cwd, { recursive: true });
				writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
					mode: 0o600,
				});
				chmodSync(join(channelsPath, "telegram.token"), 0o600);
				const policies = resolveChannelPolicies([
					{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
				]);
				const resolvedTg = (() => {
					const r = policies.get("telegram")!;
					return r.kind === "policy" ? r.policy : undefined;
				})()!;
				return { agentDir, cwd, channelsPath, policies, resolvedTg };
			};

			// (a) Idle foreground SessionChannels holder wakes automatically on sidecar-only write without journal mutation.
			{
				const sA = makeSetup("a");
				const recoveryFileA = join(sA.channelsPath, "recovery", "telegram.json");
				const sentA: string[] = [];
				let polls = 0;
				const tg = createBuiltInChannelProvider("telegram", sA.resolvedTg, {
					agentDir: sA.agentDir,
					warn: () => {},
					fetch: async (url, init) => {
						if (String(url).endsWith("/getUpdates")) {
							polls += 1;
							if (polls === 1) {
								return new Response(JSON.stringify({ ok: true, result: [] }), {
									status: 200,
									headers: { "content-type": "application/json" },
								});
							}
							return new Promise<Response>((_res, rej) => {
								const sig = init?.signal;
								if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
								sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
									once: true,
								});
							});
						}
						const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
						sentA.push(parsed.text ?? "");
						return new Response(JSON.stringify({ ok: true, result: { message_id: sentA.length } }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					},
				})!;
				const mgr = SessionManager.create(sA.cwd, ownerSessionStorageRoots(join(dir, "a", "sess")));
				const nowA = Date.now();
				const journalA = new ChannelJournal(sA.agentDir, "telegram");
				journalA.update(nowA, (state) => {
					state.pendingControls = [
						{
							eventDigest: "d-r63-m4a",
							senderDigest: ownerSenderDigest("telegram", "1001", tg)!,
							control: { kind: "status" },
							event: {
								eventId: "ev-r63-m4a",
								conversationKey: "conv-r63-m4a",
								address: "12345",
								senderId: "1001",
								senderLabel: "owner",
								verified: true,
								kind: "message",
								text: "status",
								receivedAt: nowA,
								privateChat: true,
								forwarded: false,
							},
							admittedAt: nowA,
							replyState: "sending",
							replySendingAt: 777,
						},
					];
				});
				const ctrlA: OwnerChannelControl = {
					drafts: () => [],
					approve: () => "absent",
					deny: () => "absent",
					waiting: () => ({
						sessionId: mgr.getSessionId(),
						cwd: sA.cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const ownerDelivA = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: () => {},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrlA,
				};
				const cA = new SessionChannels({
					getAgentDir: () => sA.agentDir,
					getSessionManager: () => mgr,
					getChannelPolicies: () => sA.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: ownerDelivA as never,
					ownerControl: () => ctrlA,
				});
				cA.registerChannel(tg);
				cA.start();
				await new Promise((r) => setTimeout(r, 80));
				expect(sentA).toEqual([]);

				// Write ONLY channels/recovery/telegram.json (no journal mutation) -> JournalDirWatch wakes idle cA, flushes, unlinks, and delivers once.
				persistControlRecovery(
					sA.agentDir,
					new Map([
						[
							"telegram:d-r63-m4a:777",
							{
								channel: "telegram",
								eventDigest: "d-r63-m4a",
								claimSendingAt: 777,
								mode: "unauthorized",
								settledNow: Date.now(),
							},
						],
					]),
					new Map(),
					() => {},
				);
				for (let i = 0; i < 40 && (existsSync(recoveryFileA) || sentA.length < 1); i++)
					await new Promise((r) => setTimeout(r, 80));

				expect(existsSync(recoveryFileA)).toBe(false);
				expect(sentA).toHaveLength(1);
				await cA.stop();
			}

			// (b) Idle AwayChannelHosts wakes host via JournalDirWatch (channels/recovery/) + controlRecoverySignature -> sidecar flushes & unlinks automatically.
			{
				const sB = makeSetup("b");
				const recoveryFileB = join(sB.channelsPath, "recovery", "telegram.json");
				const sentB: string[] = [];
				let polls = 0;
				const tgB = createBuiltInChannelProvider("telegram", sB.resolvedTg, {
					agentDir: sB.agentDir,
					warn: () => {},
					fetch: async (url, init) => {
						if (String(url).endsWith("/getUpdates")) {
							polls += 1;
							if (polls === 1) {
								return new Response(JSON.stringify({ ok: true, result: [] }), {
									status: 200,
									headers: { "content-type": "application/json" },
								});
							}
							return new Promise<Response>((_res, rej) => {
								const sig = init?.signal;
								if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
								sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
									once: true,
								});
							});
						}
						const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
						sentB.push(parsed.text ?? "");
						return new Response(JSON.stringify({ ok: true, result: { message_id: sentB.length } }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					},
				})!;
				const mgrB = SessionManager.create(sB.cwd, ownerSessionStorageRoots(join(dir, "b", "sess")));
				const nowB = Date.now();
				const journalB = new ChannelJournal(sB.agentDir, "telegram");
				journalB.update(nowB, (state) => {
					state.pendingControls = [
						{
							eventDigest: "d-r63-m4b",
							senderDigest: ownerSenderDigest("telegram", "1001", tgB)!,
							control: { kind: "status" },
							event: {
								eventId: "ev-r63-m4b",
								conversationKey: "conv-r63-m4b",
								address: "12345",
								senderId: "1001",
								senderLabel: "owner",
								verified: true,
								kind: "message",
								text: "status",
								receivedAt: nowB,
								privateChat: true,
								forwarded: false,
							},
							admittedAt: nowB,
							decisionReply: "Away Status OK",
							replyState: "sending",
							replySendingAt: 888,
						},
					];
				});
				const ctrlB: OwnerChannelControl = {
					drafts: () => [],
					approve: () => "absent",
					deny: () => "absent",
					waiting: () => ({
						sessionId: mgrB.getSessionId(),
						cwd: sB.cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const ownerDelivB = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: () => {},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrlB,
				};
				const cB = new SessionChannels({
					getAgentDir: () => sB.agentDir,
					getSessionManager: () => mgrB,
					getChannelPolicies: () => sB.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: ownerDelivB as never,
					ownerControl: () => ctrlB,
				});
				cB.registerChannel(tgB);
				cB.start();
				await new Promise((r) => setTimeout(r, 60));

				const awayHosts = new AwayChannelHosts({
					agentDir: sB.agentDir,
					settings: SettingsManager.inMemory(),
					timers: SYSTEM_TIMER_SOURCE,
					providers: () => undefined,
					routineOccurrences: () => [],
					otherAwayCharges: () => ({ charges: [] }),
					report: () => {},
				});
				const awayInternal = awayHosts as unknown as {
					hosts: Map<string, { name: string; holder: string; controlReplies: string; channels: SessionChannels }>;
					refreshHolder(host: unknown): void;
					ensureWatch(): void;
				};
				const hostEntry = {
					name: "telegram",
					cwd: sB.cwd,
					ownerWanted: false,
					holder: "",
					controlReplies: "",
					markClosing: () => {},
					markDisposed: () => {},
					unsubscribe: () => {},
					session: { abort: async () => {}, disposeAndWait: async () => {} },
					channels: cB,
				};
				awayInternal.hosts.set("telegram", hostEntry);
				awayInternal.refreshHolder(hostEntry);
				awayInternal.ensureWatch();
				await new Promise((r) => setTimeout(r, 80));

				const wakeSpy = vi.spyOn(cB, "wakePendingControls");
				persistControlRecovery(
					sB.agentDir,
					new Map([
						[
							"telegram:d-r63-m4b:888",
							{
								channel: "telegram",
								eventDigest: "d-r63-m4b",
								claimSendingAt: 888,
								mode: "unauthorized",
								settledNow: Date.now(),
							},
						],
					]),
					new Map(),
					() => {},
				);
				for (let i = 0; i < 40 && (wakeSpy.mock.calls.length < 1 || existsSync(recoveryFileB)); i++)
					await new Promise((r) => setTimeout(r, 80));

				expect(wakeSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
				expect(existsSync(recoveryFileB)).toBe(false);
				expect(sentB).toEqual(["Away Status OK"]);
				awayHosts.close();
				await cB.stop();
			}
		} finally {
			for (const ad of agentDirs) takeOrphanedControlRecovery(ad);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("evicts/spills held pendingCancel under MAX_STATE_BYTES pressure with fewer than 256 circuits while preserving unexpired held cooldowns (Round 63 M5)", () => {
		const dir = mkdtempSync(join(tmpdir(), "r63-m5-"));
		try {
			const clockNow = 1_700_000_000_000;
			const timers: TimerPort = {
				now: () => clockNow,
				setTimeout: () => ({ unref() {} }) as never,
				clearTimeout: () => {},
			};
			const today = new Date(clockNow).toISOString().slice(0, 10);
			const keyB = createHash("sha256").update("r63-m5-proj-b").digest("hex");
			const idB = {
				sessionId: "sess-r63-m5-b",
				sessionFile: join(dir, `b-${"z".repeat(400)}.jsonl`),
				headerTimestamp: "2026-12-05T00:00:00.000Z",
				persisted: true,
			};

			// (a) ~64 expired held circuits (< 256 count) pushing spend.json near 256 KiB -> Project B claim spills candidate to .cancels/<candidate>.json and stays <= 256 KiB.
			const spendFileExpired = join(dir, "spend-expired.json");
			const expiredCircuits: Record<
				string,
				{
					status: "held";
					token: string;
					until: number;
					pendingCancel: { sessionId: string; sessionFile: string; headerTimestamp: string; persisted: true };
				}
			> = {};
			for (let i = 0; i < 64; i++) {
				const k = createHash("sha256").update(`r63-m5-exp-${i}`).digest("hex");
				expiredCircuits[k] = {
					status: "held",
					token: `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`,
					until: clockNow - 1,
					pendingCancel: {
						sessionId: `sess-exp-${i}`,
						sessionFile: `/virtual-r63-m5/${"x".repeat(3788)}-${i}.jsonl`,
						headerTimestamp: "2026-12-05T00:00:00.000Z",
						persisted: true,
					},
				};
			}
			writeFileSync(
				spendFileExpired,
				`${JSON.stringify({
					schemaVersion: 3,
					day: today,
					usd: 0,
					archivedMeasuredUsd: 0,
					circuits: expiredCircuits,
				})}\n`,
			);
			const preBytesExp = readFileSync(spendFileExpired).byteLength;
			expect(Object.keys(expiredCircuits).length).toBe(64);
			expect(preBytesExp).toBeGreaterThan(250 * 1024);
			expect(preBytesExp).toBeLessThan(256 * 1024);

			const meterExp = new ContinuousChatSpendMeter(
				spendFileExpired,
				() => 50,
				timers,
				{
					own: () => ({ pid: process.pid, startTime: "200", hostname: "test-host", machineId: "a".repeat(32) }),
					judge: () => "alive",
				},
				undefined,
				{
					read: () => ({ kind: "unresolved" }),
					acknowledge: () => {},
					cancelUndispatched: () => {
						throw new Error("EIO cancel blocked");
					},
					requestRecovery: () => ({ kind: "unknown" }),
				},
			);
			const tokBExp = meterExp.claim(keyB, idB, true);
			expect(tokBExp).toBeTypeOf("string");
			expect(readFileSync(spendFileExpired).byteLength).toBeLessThanOrEqual(256 * 1024);
			const afterExp = JSON.parse(readFileSync(spendFileExpired, "utf8")) as {
				circuits: Record<string, { status: string; token: string }>;
			};
			expect(afterExp.circuits[keyB]?.token).toBe(tokBExp);
			expect(Object.keys(afterExp.circuits).length).toBeLessThan(65);
			const firstExpKey = createHash("sha256").update("r63-m5-exp-0").digest("hex");
			expect(existsSync(`${spendFileExpired}.cancels/${firstExpKey}.json`)).toBe(true);

			// (b) ~64 UNEXPIRED held circuits pushing spend.json near 256 KiB -> Priority 3 spills pendingCancel while preserving held cooldown `until`.
			const spendFileActive = join(dir, "spend-unexpired.json");
			const unexpiredUntil = clockNow + 60_000;
			const unexpiredCircuits: typeof expiredCircuits = {};
			for (let i = 0; i < 64; i++) {
				const k = createHash("sha256").update(`r63-m5-act-${i}`).digest("hex");
				unexpiredCircuits[k] = {
					status: "held",
					token: `${String(i + 1000).padStart(8, "0")}-0000-4000-8000-000000000000`,
					until: unexpiredUntil,
					pendingCancel: {
						sessionId: `sess-act-${i}`,
						sessionFile: `/virtual-r63-m5/${"y".repeat(3788)}-${i}.jsonl`,
						headerTimestamp: "2026-12-05T00:00:00.000Z",
						persisted: true,
					},
				};
			}
			writeFileSync(
				spendFileActive,
				`${JSON.stringify({
					schemaVersion: 3,
					day: today,
					usd: 0,
					archivedMeasuredUsd: 0,
					circuits: unexpiredCircuits,
				})}\n`,
			);
			expect(readFileSync(spendFileActive).byteLength).toBeGreaterThan(250 * 1024);
			expect(readFileSync(spendFileActive).byteLength).toBeLessThan(256 * 1024);

			const meterAct = new ContinuousChatSpendMeter(
				spendFileActive,
				() => 50,
				timers,
				{
					own: () => ({ pid: process.pid, startTime: "200", hostname: "test-host", machineId: "a".repeat(32) }),
					judge: () => "alive",
				},
				undefined,
				{
					read: () => ({ kind: "unresolved" }),
					acknowledge: () => {},
					cancelUndispatched: () => {
						throw new Error("EIO cancel blocked");
					},
					requestRecovery: () => ({ kind: "unknown" }),
				},
			);
			const tokBAct = meterAct.claim(keyB, idB, true);
			expect(tokBAct).toBeTypeOf("string");
			expect(readFileSync(spendFileActive).byteLength).toBeLessThanOrEqual(256 * 1024);
			const afterAct = JSON.parse(readFileSync(spendFileActive, "utf8")) as {
				circuits: Record<string, { status: string; until?: number; pendingCancel?: unknown }>;
			};
			const firstActKey = createHash("sha256").update("r63-m5-act-0").digest("hex");
			expect(afterAct.circuits[firstActKey]).toMatchObject({ status: "held", until: unexpiredUntil });
			expect(afterAct.circuits[firstActKey]?.pendingCancel).toBeUndefined();
			expect(existsSync(`${spendFileActive}.cancels/${firstActKey}.json`)).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("checks archived shards before corrupt quarantine when all .corrupt.1..4 slots are full and matches exact Node v24.20.0 HTTP/2 singletons (Round 63 Low #1/#2)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r63-low-"));
		const timers: TimerPort = {
			now: () => 100_000,
			setTimeout: () => ({ unref() {} }) as never,
			clearTimeout: () => {},
		};
		try {
			// Low #1: Corrupt active .retired WITH all 4 .retired.corrupt.1..4 slots full still succeeds for archived token in .retired.1.
			const cwd = join(dir, "cwd");
			const roots = ownerSessionStorageRoots(join(dir, "sess"));
			mkdirSync(cwd, { recursive: true });
			const mgr = SessionManager.create(cwd, roots);
			mgr.appendMessage({ role: "user", content: "seed r63 low1", timestamp: 1 });
			mgr.flushBufferedEntries();
			const deliv = sessionSemanticUsageOf(mgr, timers);
			const id = deliv.summarySpendIdentity();
			const slot = journalSlotOf(id)!;
			const retiredPath = `${slot.path}.retired`;
			const archivedLegal = `r63-arch-${"a".repeat(24)}`;
			const missingLegal = `r63-miss-${"b".repeat(24)}`;
			const lease = deliv.beginMaintenance("history_summary", 10);
			for (const rid of [archivedLegal, missingLegal]) {
				lease.beginRequest({
					requestId: rid,
					provider: "anthropic",
					model: "claude-sonnet-4-6",
					route: "history_summary",
					origin: { sessionId: id.sessionId },
					startedAt: new Date(100_000).toISOString(),
					summarySpendPending: true,
				});
			}
			lease.release();

			writeFileSync(
				`${retiredPath}.1`,
				`${JSON.stringify({
					version: 1,
					sessionId: id.sessionId,
					headerTimestamp: id.headerTimestamp,
					ids: [archivedLegal],
				})}\n`,
			);
			writeFileSync(retiredPath, "{corrupt-active-retired");
			for (let q = 1; q <= 4; q++) {
				writeFileSync(`${retiredPath}.corrupt.${q}`, `quarantined-${q}`);
			}

			expect(() => cancelUndispatchedSummarySpend(id, archivedLegal)).not.toThrow();
			expect(readJournal(slot)?.unresolved?.some((r) => r.requestId === archivedLegal) ?? false).toBe(false);
			expect(readFileSync(retiredPath, "utf8")).toBe("{corrupt-active-retired");

			expect(() => cancelUndispatchedSummarySpend(id, missingLegal)).toThrow(SemanticUsageJournalError);
			expect(readJournal(slot)?.unresolved?.some((r) => r.requestId === missingLegal)).toBe(true);

			// Low #2: Exact Node v24.20.0 HTTP/2 singletons reject duplicates on content-encoding/content-language/date/range, while allowing duplicate `server`.
			const bedrockModel: Model<"bedrock-converse-stream"> = {
				...r62BaseModel,
				id: "us.anthropic.claude-sonnet-4-6-v1:0",
				provider: "amazon-bedrock",
				api: "bedrock-converse-stream",
				baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
			};
			const makeH2 = () => {
				const h2 = new NodeHttp2Handler();
				const handleSpy = vi.fn(async () => ({ response: { statusCode: 200 } }));
				(h2 as unknown as { handle: typeof handleSpy }).handle = handleSpy;
				return { h2, handleSpy };
			};
			const finishBedrock = (stream: AssistantMessageEventStream) => {
				stream.push({
					type: "done",
					reason: "stop",
					message: {
						role: "assistant",
						content: [],
						api: bedrockModel.api,
						provider: bedrockModel.provider,
						model: bedrockModel.id,
						usage: createEmptyUsage(),
						stopReason: "stop",
						timestamp: Date.now(),
					},
				});
				stream.end();
			};
			for (const dupSingleton of [
				{ "content-encoding": "gzip", "Content-Encoding": "br" },
				{ "content-language": "en", "Content-Language": "es" },
				{ date: "Thu, 01 Jan 1970 00:00:00 GMT", Date: "Fri, 02 Jan 1970 00:00:00 GMT" },
				{ range: "bytes=0-10", Range: "bytes=10-20" },
			]) {
				const { h2, handleSpy } = makeH2();
				let wireSent = false;
				await dispatchSrcGuardedProviderRequest(
					bedrockModel,
					{
						requestGuard: () => undefined,
						providerResponseObserver: {
							begin: () => ({
								markPreWire: () => {},
								markWireSent: () => {
									wireSent = true;
								},
								complete: () => {},
								failed: () => {},
							}),
						},
					},
					(providerOptions) => {
						const stream = new AssistantMessageEventStream();
						void (async () => {
							markSrcPreWire(providerOptions);
							const wrapped = wrapSrcSmithyWireSendHandler(h2, providerOptions) as unknown as {
								handle: (req: { protocol?: string; headers?: unknown }) => Promise<unknown>;
							};
							await expect(wrapped.handle({ protocol: "https:", headers: dupSingleton })).rejects.toThrow(
								TypeError,
							);
							expect(handleSpy).not.toHaveBeenCalled();
							expect(wireSent).toBe(false);
							expect(wasSrcWireSent(providerOptions)).toBe(false);
							finishBedrock(stream);
						})();
						return stream;
					},
				).result();
			}

			// Duplicate `server` headers are NOT HTTP/2 singletons in Node v24.20.0 -> allowed through to handleSpy.
			const { h2: srvH2, handleSpy: srvSpy } = makeH2();
			let srvWireSent = false;
			await dispatchSrcGuardedProviderRequest(
				bedrockModel,
				{
					requestGuard: () => undefined,
					providerResponseObserver: {
						begin: () => ({
							markPreWire: () => {},
							markWireSent: () => {
								srvWireSent = true;
							},
							complete: () => {},
							failed: () => {},
						}),
					},
				},
				(providerOptions) => {
					const stream = new AssistantMessageEventStream();
					void (async () => {
						markSrcPreWire(providerOptions);
						const wrapped = wrapSrcSmithyWireSendHandler(srvH2, providerOptions) as unknown as {
							handle: (req: { protocol?: string; headers?: unknown }) => Promise<unknown>;
						};
						await wrapped.handle({
							protocol: "https:",
							headers: { "x-amz-target": "BedrockRuntime", server: "a", Server: "b" },
						});
						expect(srvSpy).toHaveBeenCalledTimes(1);
						expect(srvWireSent).toBe(true);
						expect(wasSrcWireSent(providerOptions)).toBe(true);
						finishBedrock(stream);
					})();
					return stream;
				},
			).result();
		} finally {
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("publishes decision reply recovery on natural away shutdown and foreground stop() not_holder without unauthorized sends (Round 64 M1)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r64-m1-"));
		const agentDirs: string[] = [];
		try {
			const runNaturalStopCase = async (sub: string, isAway: boolean) => {
				const agentDir = join(dir, sub, "agent");
				const cwd = join(dir, sub, "cwd");
				const channelsPath = join(agentDir, "channels");
				const recoveryFile = join(channelsPath, "recovery", "telegram.json");
				agentDirs.push(agentDir);
				mkdirSync(channelsPath, { recursive: true });
				mkdirSync(cwd, { recursive: true });
				writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
					mode: 0o600,
				});
				chmodSync(join(channelsPath, "telegram.token"), 0o600);
				const policies = resolveChannelPolicies([
					{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
				]);
				const resolvedTg = (() => {
					const r = policies.get("telegram")!;
					return r.kind === "policy" ? r.policy : undefined;
				})()!;

				let clockNow = 20_000_000;
				const sent: string[] = [];
				let inbound1!: (ev: unknown) => Promise<void>;
				const makeTg = (captureInbound: boolean) => {
					let polls = 0;
					const tg = createBuiltInChannelProvider("telegram", resolvedTg, {
						agentDir,
						warn: () => {},
						fetch: async (url, init) => {
							if (String(url).endsWith("/getUpdates")) {
								polls += 1;
								if (polls === 1) {
									return new Response(JSON.stringify({ ok: true, result: [] }), {
										status: 200,
										headers: { "content-type": "application/json" },
									});
								}
								return new Promise<Response>((_res, rej) => {
									const sig = init?.signal;
									if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
									sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
										once: true,
									});
								});
							}
							const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
							sent.push(parsed.text ?? "");
							return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						},
					})!;
					if (captureInbound) {
						const origStart = tg.start.bind(tg);
						tg.start = (onIn, report) => {
							inbound1 = onIn as (ev: unknown) => Promise<void>;
							return origStart(onIn, report);
						};
					}
					return tg;
				};

				const draftId = isAway ? "draft-1111111111111111" : "draft-2222222222222222";
				const tg1 = makeTg(true);
				const mgr1 = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, sub, "sess-1")));
				const ownerMgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, sub, "sess-owner")));
				let commitFn: ((committed: boolean) => void) | undefined;
				let draft: OwnerDraftView | undefined = {
					id: draftId,
					classes: [],
					toolName: "bash",
					rendering: "pwd",
					state: "pending",
					preparedAt: new Date(clockNow - 1_000).toISOString(),
					origin: ownerChannelTurnOrigin({ channel: "telegram", ref: `b-${sub}` }),
				};
				const ctrl: OwnerChannelControl = {
					drafts: () => (draft ? [draft] : []),
					approve: (id) => {
						if (draft && draft.id === id && draft.state === "pending") {
							draft = { ...draft, state: "approved" };
							return "approved";
						}
						return "absent";
					},
					deny: () => "absent",
					waiting: () => ({
						sessionId: mgr1.getSessionId(),
						cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const ownerDeliv = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: (
						_t: string,
						_o: OwnerChannelOrigin,
						_l: () => boolean,
						accept: (a: boolean) => void,
						_r: string | undefined,
						onCommitted?: (c: boolean) => void,
					) => {
						commitFn = onCommitted;
						accept(true);
					},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrl,
				};
				new ChannelJournal(agentDir, "telegram").update(clockNow - 2_000, (state) => {
					state.batches.push({
						id: `b-${sub}`,
						sessionId: mgr1.getSessionId(),
						pid: process.pid,
						conversationKey: `conv-${sub}`,
						address: "12345",
						eventDigests: [`d-${sub}-seed`],
						allowlisted: true,
						acceptedAt: clockNow - 2_000,
						state: "replied",
						owner: true,
						senderDigest: ownerSenderDigest("telegram", "1001", tg1)!,
					});
				});

				let shuttingDown = false;
				const wakeTimers: TimerPort = {
					now: () => clockNow,
					setTimeout: () => ({ unref() {} }) as never,
					clearTimeout: () => {},
				};
				const c1 = new SessionChannels({
					getAgentDir: () => agentDir,
					getSessionManager: () => mgr1,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					...(isAway
						? {
								away: {
									capReason: () => undefined,
									isShuttingDown: () => shuttingDown,
									settleClosed: () => {},
									hasUnmeteredQuota: () => false,
								} as never,
							}
						: {}),
					ownerDelivery: ownerDeliv as never,
					ownerControl: () => ctrl,
					now: () => clockNow,
					wakeTimers,
				});
				c1.registerChannel(tg1);
				c1.start();
				await new Promise((r) => setTimeout(r, 30));

				await inbound1({
					conversationKey: `conv-${sub}`,
					text: "status",
					eventId: `ev-${sub}-status`,
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 40));
				expect(sent.length).toBeGreaterThanOrEqual(1);
				sent.length = 0;
				clockNow += 2_000;

				await inbound1({
					conversationKey: `conv-${sub}`,
					text: `approve ${draftId}`,
					eventId: `ev-${sub}-approve`,
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && !commitFn; i++) await new Promise((r) => setTimeout(r, 40));
				expect(commitFn).toBeTypeOf("function");

				// Natural shutdown releases custody with zero injected I/O errors.
				if (isAway) shuttingDown = true;
				await c1.stop();
				expect(existsSync(recoveryFile)).toBe(false);
				expect(sent).toHaveLength(0);

				commitFn!(true);
				await new Promise((r) => setTimeout(r, 30));
				// Stopped host issued 0 unauthorized sends and handed off recovery sidecar automatically.
				expect(sent).toHaveLength(0);
				expect(existsSync(recoveryFile)).toBe(true);

				// Authorized replacement host adopts recovery sidecar and delivers the committed reply once.
				const mgr2 = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, sub, "sess-2")));
				const c2 = new SessionChannels({
					getAgentDir: () => agentDir,
					getSessionManager: () => mgr2,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: ownerDeliv as never,
					ownerControl: () => ctrl,
					now: () => clockNow,
					wakeTimers,
				});
				c2.registerChannel(makeTg(false));
				c2.start();
				for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 80));
				expect(sent).toEqual([`Approved draft ${draftId}; a turn performs it now.`]);
				expect(existsSync(recoveryFile)).toBe(false);
				await c2.stop();
			};

			await runNaturalStopCase("away", true);
			await runNaturalStopCase("fg", false);
		} finally {
			for (const ad of agentDirs) takeOrphanedControlRecovery(ad);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 10_000);

	it("prevents served_elsewhere orphan theft and preserves recovery across preemption plus obstructed recovery dir until cleared (Round 64 M2)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r64-m2-"));
		const origUpdate = ChannelJournal.prototype.update;
		const agentDirs: string[] = [];
		try {
			const makeSetup = (sub: string) => {
				const agentDir = join(dir, sub, "agent");
				const cwd = join(dir, sub, "cwd");
				const channelsPath = join(agentDir, "channels");
				agentDirs.push(agentDir);
				mkdirSync(channelsPath, { recursive: true });
				mkdirSync(cwd, { recursive: true });
				writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
					mode: 0o600,
				});
				chmodSync(join(channelsPath, "telegram.token"), 0o600);
				const policies = resolveChannelPolicies([
					{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
				]);
				const resolvedTg = (() => {
					const r = policies.get("telegram")!;
					return r.kind === "policy" ? r.policy : undefined;
				})()!;
				return { agentDir, cwd, channelsPath, policies, resolvedTg };
			};

			// (a) Non-holder (served_elsewhere) session starting & running work() does NOT steal/delete orphan; real holder adopts & flushes it.
			{
				const s = makeSetup("a");
				const clockNow = 21_000_000;
				const sent: string[] = [];
				const makeTg = () => {
					let polls = 0;
					return createBuiltInChannelProvider("telegram", s.resolvedTg, {
						agentDir: s.agentDir,
						warn: () => {},
						fetch: async (url, init) => {
							if (String(url).endsWith("/getUpdates")) {
								polls += 1;
								if (polls === 1) {
									return new Response(JSON.stringify({ ok: true, result: [] }), {
										status: 200,
										headers: { "content-type": "application/json" },
									});
								}
								return new Promise<Response>((_res, rej) => {
									const sig = init?.signal;
									if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
									sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
										once: true,
									});
								});
							}
							const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
							sent.push(parsed.text ?? "");
							return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						},
					})!;
				};

				const mgrNon = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "a", "sess-non")));
				const mgrReal = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "a", "sess-real")));
				const ownerMgr = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "a", "sess-owner")));
				const tgProbe = makeTg();
				const digest1001 = ownerSenderDigest("telegram", "1001", tgProbe)!;
				new ChannelJournal(s.agentDir, "telegram").update(clockNow - 5_000, (state) => {
					state.holder = { sessionId: mgrReal.getSessionId(), pid: process.pid };
					state.pendingControls = [
						{
							event: {
								conversationKey: "conv-m2a",
								address: "12345",
								senderId: "1001",
								senderLabel: "owner",
								verified: true,
								text: "status",
								eventId: "ev-m2a",
								kind: "message",
								receivedAt: clockNow - 5_000,
								privateChat: true,
								forwarded: false,
							},
							eventDigest: "d-r64-m2a",
							senderDigest: digest1001,
							control: { kind: "status" },
							admittedAt: clockNow - 5_000,
							ownerSessionId: ownerMgr.getSessionId(),
							targetRefs: [],
							decisionReply: "r64 m2a orphan reply",
							replyState: "sending",
							replySendingAt: clockNow - 4_000,
						},
					];
				});

				const ctrl: OwnerChannelControl = {
					drafts: () => [],
					approve: () => "absent",
					deny: () => "absent",
					waiting: () => ({
						sessionId: mgrReal.getSessionId(),
						cwd: s.cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const ownerDeliv = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: () => {},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrl,
				};
				const wakeTimers: TimerPort = {
					now: () => clockNow,
					setTimeout: () => ({ unref() {} }) as never,
					clearTimeout: () => {},
				};
				// Start real holder first so liveHolders marks mgrReal genuinely alive in this process.
				const cReal = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrReal,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: ownerDeliv as never,
					ownerControl: () => ctrl,
					now: () => clockNow,
					wakeTimers,
				});
				cReal.registerChannel(makeTg());
				cReal.start();
				await new Promise((r) => setTimeout(r, 80));
				expect(sent).toHaveLength(0);

				// Park orphan recovery without writing disk; cNon is served_elsewhere and must NOT steal it.
				const m2aRb = {
					channel: "telegram",
					eventDigest: "d-r64-m2a",
					claimSendingAt: clockNow - 4_000,
					mode: "unauthorized" as const,
					settledNow: clockNow - 3_500,
				};
				storeOrphanedControlRecovery(s.agentDir, {
					rollbacks: new Map([[controlRollbackKey(m2aRb), m2aRb]]),
					replies: new Map(),
				});

				const cNon = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrNon,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: ownerDeliv as never,
					ownerControl: () => ctrl,
					now: () => clockNow,
					wakeTimers,
				});
				cNon.registerChannel(tgProbe);
				cNon.start();
				await (cNon as unknown as { work(): Promise<void> }).work();
				expect(sent).toHaveLength(0);

				// Real holder wakes, adopts the untouched orphan, and delivers once.
				await (cReal as unknown as { work(): Promise<void> }).work();
				for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 40));
				expect(sent).toEqual(["r64 m2a orphan reply"]);
				await cNon.stop();
				await cReal.stop();
			}

			// (b) Preemption between handoff/deferred flush + obstructed channels/recovery -> stays queued & retries -> publishes once cleared -> new holder delivers once.
			{
				const s = makeSetup("b");
				const recoveryPath = join(s.channelsPath, "recovery");
				const recoveryFile = join(recoveryPath, "telegram.json");
				let clockNow = 22_000_000;
				const wakeMapA = new Map<number, { cb: () => void; at: number }>();
				const wakeMapB = new Map<number, { cb: () => void; at: number }>();
				let nextTid = 1;
				const makeTimers = (m: Map<number, { cb: () => void; at: number }>): TimerPort => ({
					now: () => clockNow,
					setTimeout: (cb, ms) => {
						const id = nextTid++;
						m.set(id, { cb, at: clockNow + Math.max(0, ms) });
						return id as unknown as ReturnType<typeof setTimeout>;
					},
					clearTimeout: (h) => {
						m.delete(h as unknown as number);
					},
				});

				const sentB: string[] = [];
				let failSendA = true;
				let inboundA!: (ev: unknown) => Promise<void>;
				let pollsA = 0;
				const tgA = createBuiltInChannelProvider("telegram", s.resolvedTg, {
					agentDir: s.agentDir,
					warn: () => {},
					fetch: async (url, init) => {
						if (String(url).endsWith("/getUpdates")) {
							pollsA += 1;
							if (pollsA === 1) {
								return new Response(JSON.stringify({ ok: true, result: [] }), {
									status: 200,
									headers: { "content-type": "application/json" },
								});
							}
							return new Promise<Response>((_res, rej) => {
								const sig = init?.signal;
								if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
								sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
									once: true,
								});
							});
						}
						return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					},
				})!;
				const origStartA = tgA.start.bind(tgA);
				tgA.start = (onIn, report) => {
					inboundA = onIn as (ev: unknown) => Promise<void>;
					return origStartA(onIn, report);
				};
				const origSendA = tgA.send.bind(tgA);
				tgA.send = async (msg) => {
					if (failSendA) throw new ChannelSendError("transient unsent r64 m2b", "unsent");
					return origSendA(msg);
				};

				const mgrA = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "b", "sess-a")));
				const mgrB = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "b", "sess-b")));
				const ownerMgr = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "b", "sess-owner")));
				const ctrl: OwnerChannelControl = {
					drafts: () => [],
					approve: () => "absent",
					deny: () => "absent",
					waiting: () => ({
						sessionId: mgrA.getSessionId(),
						cwd: s.cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const ownerDeliv = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: () => {},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrl,
				};
				const cA = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrA,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: ownerDeliv as never,
					ownerControl: () => ctrl,
					now: () => clockNow,
					wakeTimers: makeTimers(wakeMapA),
				});
				cA.registerChannel(tgA);
				cA.start();
				await new Promise((r) => setTimeout(r, 30));

				const updSpyA = vi.spyOn(ChannelJournal.prototype, "update").mockImplementation(function (
					this: ChannelJournal,
					nowArg: number | (() => number),
					fn: (state: ChannelJournalState, lockedNow: number) => unknown,
				) {
					if ((new Error().stack ?? "").includes("applyPendingControlRollback")) {
						throw new Error("EIO initial rollback r64 m2b");
					}
					return origUpdate.call(this, nowArg, fn);
				});
				let blockSidecarWriteA = true;
				const origWriteAtomicA = controlRecoveryFs.writeFileAtomicSync;
				vi.spyOn(controlRecoveryFs, "writeFileAtomicSync").mockImplementation((file, content) => {
					if (file === recoveryFile && blockSidecarWriteA) {
						throw Object.assign(new Error("EACCES write sidecar"), { code: "EACCES" });
					}
					return origWriteAtomicA(file, content);
				});
				await inboundA({
					conversationKey: "conv-m2b",
					text: "status",
					eventId: "ev-m2b",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (
					let i = 0;
					i < 30 &&
					(cA as unknown as { pendingControlRollbacks: Map<string, unknown> }).pendingControlRollbacks.size < 1;
					i++
				)
					await new Promise((r) => setTimeout(r, 20));
				updSpyA.mockRestore();
				expect(
					(cA as unknown as { pendingControlRollbacks: Map<string, unknown> }).pendingControlRollbacks.size,
				).toBe(1);

				// External live process preempts custody before cA flushes into the already-obstructed channels/recovery.
				new ChannelJournal(s.agentDir, "telegram").update(clockNow + 10, (state) => {
					state.holder = { sessionId: "foreign-live-holder", pid: process.ppid };
				});
				await (cA as unknown as { work(): Promise<void> }).work();

				// Failure during preempted publish keeps item queued on active cA and arms retry instead of dropping it.
				expect(
					(cA as unknown as { pendingControlRollbacks: Map<string, unknown> }).pendingControlRollbacks.size,
				).toBe(1);
				expect(wakeMapA.size).toBeGreaterThan(0);
				expect(existsSync(recoveryFile)).toBe(false);

				// Clear obstruction and fire retry timer -> publishes channels/recovery/telegram.json and clears cA's map.
				blockSidecarWriteA = false;
				const retryEntry = [...wakeMapA.entries()].sort((a, b) => a[1].at - b[1].at)[0]!;
				wakeMapA.delete(retryEntry[0]);
				clockNow = Math.max(clockNow, retryEntry[1].at);
				retryEntry[1].cb();
				await new Promise((r) => setTimeout(r, 40));
				expect(
					(cA as unknown as { pendingControlRollbacks: Map<string, unknown> }).pendingControlRollbacks.size,
				).toBe(0);
				expect(existsSync(recoveryFile)).toBe(true);
				await cA.stop();

				// Foreign holder steps down and replacement holder cB adopts, flushes rollback, retries after replyRetryAt, and delivers once.
				new ChannelJournal(s.agentDir, "telegram").update(clockNow + 20, (state) => {
					state.holder = undefined;
				});

				// Replacement holder adopts, flushes rollback, retries after replyRetryAt, and delivers once.
				failSendA = false;
				let pollsB = 0;
				const tgB = createBuiltInChannelProvider("telegram", s.resolvedTg, {
					agentDir: s.agentDir,
					warn: () => {},
					fetch: async (url, init) => {
						if (String(url).endsWith("/getUpdates")) {
							pollsB += 1;
							if (pollsB === 1) {
								return new Response(JSON.stringify({ ok: true, result: [] }), {
									status: 200,
									headers: { "content-type": "application/json" },
								});
							}
							return new Promise<Response>((_res, rej) => {
								const sig = init?.signal;
								if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
								sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
									once: true,
								});
							});
						}
						const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
						sentB.push(parsed.text ?? "");
						return new Response(JSON.stringify({ ok: true, result: { message_id: sentB.length } }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					},
				})!;
				const cB = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrB,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: ownerDeliv as never,
					ownerControl: () => ctrl,
					now: () => clockNow,
					wakeTimers: makeTimers(wakeMapB),
				});
				cB.registerChannel(tgB);
				cB.start();
				await new Promise((r) => setTimeout(r, 30));
				for (let step = 0; step < 5 && wakeMapB.size > 0 && sentB.length < 1; step++) {
					const w = [...wakeMapB.entries()].sort((a, b) => a[1].at - b[1].at)[0]!;
					wakeMapB.delete(w[0]);
					clockNow = Math.max(clockNow, w[1].at);
					w[1].cb();
					await new Promise((r) => setTimeout(r, 30));
				}
				for (let i = 0; i < 30 && sentB.length < 1; i++) await new Promise((r) => setTimeout(r, 80));
				expect(sentB).toHaveLength(1);
				expect(existsSync(recoveryFile)).toBe(false);
				await cB.stop();
			}
		} finally {
			for (const ad of agentDirs) {
				takeOrphanedControlRecovery(ad);
			}
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 10_000);

	it("isolates obstructed channels/recovery file in AwayChannelHosts and rebinds replaced recovery dir inode on Linux (Round 64 M3)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r64-m3-"));
		try {
			// (a) Regular file obstructing channels/recovery while channels/ is healthy does not crash AwayChannelHosts.sync() and dedupes report.
			const awayDir = join(dir, "away", "agent");
			const awayCwd = join(dir, "away", "cwd");
			mkdirSync(join(awayDir, "channels"), { recursive: true });
			mkdirSync(awayCwd, { recursive: true });
			writeFileSync(join(awayDir, "channels", "recovery"), "not-a-directory");
			const settings = SettingsManager.inMemory({
				routines: { away: { enabled: true } },
				channels: {
					telegram: {
						mode: "explicit",
						allowedSenders: ["1001"],
						ownerSenders: ["1001"],
						awayCwd,
					},
				},
			} as never);
			const awayReports: string[] = [];
			const awayHosts = new AwayChannelHosts({
				agentDir: awayDir,
				settings,
				timers: SYSTEM_TIMER_SOURCE,
				providers: () => undefined,
				routineOccurrences: () => [],
				otherAwayCharges: () => ({ charges: [] }),
				report: (msg) => awayReports.push(msg),
			});
			expect(() => awayHosts.sync("stamp-1")).not.toThrow();
			expect(() => awayHosts.sync("stamp-1")).not.toThrow();
			const watchFailures = awayReports.filter((r) => r.includes("journal directory cannot be watched"));
			expect(watchFailures).toHaveLength(1);
			await awayHosts.close();

			// (b) Replacing channels/recovery directory on Linux (rename + mkdir) rebinds child watcher and wakes quiet foreground holder.
			const fgDir = join(dir, "fg", "agent");
			const fgCwd = join(dir, "fg", "cwd");
			const fgChannels = join(fgDir, "channels");
			const recoveryDir = join(fgChannels, "recovery");
			const recoveryOld = join(fgChannels, "recovery.old");
			mkdirSync(recoveryDir, { recursive: true });
			mkdirSync(fgCwd, { recursive: true });
			writeFileSync(join(fgChannels, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
				mode: 0o600,
			});
			chmodSync(join(fgChannels, "telegram.token"), 0o600);
			const policies = resolveChannelPolicies([
				{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
			]);
			const resolvedTg = (() => {
				const r = policies.get("telegram")!;
				return r.kind === "policy" ? r.policy : undefined;
			})()!;
			const sent: string[] = [];
			let polls = 0;
			const tg = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir: fgDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
					sent.push(parsed.text ?? "");
					return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				},
			})!;
			const clockNow = 23_000_000;
			const mgr = SessionManager.create(fgCwd, ownerSessionStorageRoots(join(dir, "fg", "sess")));
			const ownerMgr = SessionManager.create(fgCwd, ownerSessionStorageRoots(join(dir, "fg", "sess-owner")));
			const digest1001 = ownerSenderDigest("telegram", "1001", tg)!;
			new ChannelJournal(fgDir, "telegram").update(clockNow - 5_000, (state) => {
				state.holder = { sessionId: mgr.getSessionId(), pid: process.pid };
				state.pendingControls = [
					{
						event: {
							conversationKey: "conv-m3b",
							address: "12345",
							senderId: "1001",
							senderLabel: "owner",
							verified: true,
							text: "status",
							eventId: "ev-m3b",
							kind: "message",
							receivedAt: clockNow - 5_000,
							privateChat: true,
							forwarded: false,
						},
						eventDigest: "d-r64-m3b",
						senderDigest: digest1001,
						control: { kind: "status" },
						admittedAt: clockNow - 5_000,
						ownerSessionId: ownerMgr.getSessionId(),
						targetRefs: [],
						decisionReply: "r64 m3b replaced inode wake",
						replyState: "sending",
						replySendingAt: 777,
					},
				];
			});
			const ctrl: OwnerChannelControl = {
				drafts: () => [],
				approve: () => "absent",
				deny: () => "absent",
				waiting: () => ({
					sessionId: mgr.getSessionId(),
					cwd: fgCwd,
					work: { busy: false, phase: "idle" },
					calls: [],
				}),
				onDraftHeld: () => () => {},
			};
			const ownerDeliv = {
				holdsForeground: () => false,
				holdMeteredMoves: () => () => {},
				isOwnerChannelLive: () => true,
				deliver: () => {},
				deliverMessage: () => true,
				deliverApproval: () => {},
				observeRunUsage: () => () => {},
				abortRun: () => {},
				releaseRun: () => {},
				control: () => ctrl,
			};
			const c = new SessionChannels({
				getAgentDir: () => fgDir,
				getSessionManager: () => mgr,
				getOwnerSessionManager: () => ownerMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: ownerDeliv as never,
				ownerControl: () => ctrl,
				now: () => clockNow,
				wakeTimers: SYSTEM_TIMER_SOURCE.port("channel-expiry"),
			});
			c.registerChannel(tg);
			c.start();
			await new Promise((r) => setTimeout(r, 80));

			// Replace recovery directory with a brand-new inode and allow primary dir watch to rebind child watcher.
			renameSync(recoveryDir, recoveryOld);
			mkdirSync(recoveryDir, { recursive: true });
			await new Promise((r) => setTimeout(r, 120));

			// Write sidecar ONLY into the NEW recovery directory (no journal touch!).
			persistControlRecovery(
				fgDir,
				new Map([
					[
						"telegram:d-r64-m3b:777",
						{
							channel: "telegram",
							eventDigest: "d-r64-m3b",
							claimSendingAt: 777,
							mode: "unauthorized",
							settledNow: clockNow,
						},
					],
				]),
				new Map(),
				() => {},
			);
			for (let i = 0; i < 40 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 80));
			expect(sent).toEqual(["r64 m3b replaced inode wake"]);
			expect(existsSync(join(recoveryDir, "telegram.json"))).toBe(false);
			await c.stop();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 10_000);

	it("reserves settlement headroom for short owners, settles/acks near 256 KiB, and recovers summarySpendPending restarts (Round 64 M4 + M5)", () => {
		const dir = mkdtempSync(join(tmpdir(), "r64-m4-m5-"));
		try {
			const clockNow = 24_000_000;
			const timers: TimerPort = {
				now: () => clockNow,
				setTimeout: () => ({ unref() {} }) as never,
				clearTimeout: () => {},
			};
			const today = new Date(clockNow).toISOString().slice(0, 10);

			// Build ~262 KiB expired spillable circuits dynamically so host tmpdir length never shifts the byte band.
			const buildExpiredDynamic = (
				extraCircuits: Record<string, unknown>,
				targetBytes: number,
			): {
				circuits: Record<string, unknown>;
				firstKey: string;
			} => {
				const count = 64;
				const makeCircuits = (basePad: number, lastPad: number) => {
					const out: Record<string, unknown> = {};
					for (let i = 0; i < count; i++) {
						const k = createHash("sha256").update(`r64-m4-exp-${i}`).digest("hex");
						const p = i === count - 1 ? lastPad : basePad;
						out[k] = {
							status: "held",
							token: `${String(i + 5000).padStart(8, "0")}-0000-4000-8000-000000000000`,
							until: clockNow - 1,
							pendingCancel: {
								sessionId: `sess-r64-exp-${i}`,
								sessionFile: `/virtual-r64-m4/${"x".repeat(p)}-${i}.jsonl`,
								headerTimestamp: "2026-12-05T00:00:00.000Z",
								persisted: true,
							},
						};
					}
					return out;
				};
				const encodeBytes = (c: Record<string, unknown>) =>
					Buffer.byteLength(
						`${JSON.stringify({
							schemaVersion: 3,
							day: today,
							usd: 0,
							archivedMeasuredUsd: 0,
							circuits: { ...c, ...extraCircuits },
						})}\n`,
						"utf8",
					);
				let basePad = 3780;
				const probe = encodeBytes(makeCircuits(basePad, basePad));
				basePad += Math.floor((targetBytes - probe) / count);
				const probe2 = encodeBytes(makeCircuits(basePad, basePad));
				const lastPad = basePad + (targetBytes - probe2);
				return {
					circuits: { ...makeCircuits(basePad, lastPad), ...extraCircuits },
					firstKey: createHash("sha256").update("r64-m4-exp-0").digest("hex"),
				};
			};

			// M4(a): Near-256 KiB spend.json using minimal short owner { pid, startTime, hostname } (no machineId!) reserves settlement headroom, settles with pendingAck, and ACKs via reconcile() while filler cancellations stay unavailable.
			const spendClaimFile = join(dir, "spend-m4-claim.json");
			const keyB = createHash("sha256").update("r64-m4-short-owner").digest("hex");
			const idB = {
				sessionId: "sess-r64-m4-b",
				sessionFile: "/virtual-r64-m4/b.jsonl",
				headerTimestamp: "2026-12-05T00:00:00.000Z",
				persisted: true,
			};
			const builtClaim = buildExpiredDynamic({}, 262_020);
			writeFileSync(
				spendClaimFile,
				`${JSON.stringify({
					schemaVersion: 3,
					day: today,
					usd: 0,
					archivedMeasuredUsd: 0,
					circuits: builtClaim.circuits,
				})}\n`,
			);
			const preClaimBytes = readFileSync(spendClaimFile).byteLength;
			expect(preClaimBytes).toBeGreaterThan(250 * 1024);
			expect(preClaimBytes).toBeLessThan(262_144);

			let ackedClaim = false;
			const meterClaim = new ContinuousChatSpendMeter(
				spendClaimFile,
				() => 50,
				timers,
				{
					own: () => ({ pid: 12, startTime: "1", hostname: "h" }),
					judge: () => "alive",
				},
				undefined,
				{
					read: () => ({
						kind: "known",
						costUsd: 0.25,
						observedAtMs: clockNow - 50,
						summarySpendPending: !ackedClaim,
					}),
					acknowledge: () => {
						ackedClaim = true;
					},
					cancelUndispatched: () => {
						throw new Error("EIO filler cancel unavailable");
					},
					requestRecovery: () => ({ kind: "unknown" }),
				},
			);
			const tokB = meterClaim.claim(keyB, idB, true);
			expect(existsSync(`${spendClaimFile}.cancels/${builtClaim.firstKey}.json`)).toBe(true);
			expect(readFileSync(spendClaimFile).byteLength).toBeLessThanOrEqual(262_144);
			meterClaim.attempt(keyB, tokB, true);
			meterClaim.settle(keyB, tokB, true, 0.25, clockNow - 50, true, true);
			expect(readFileSync(spendClaimFile).byteLength).toBeLessThanOrEqual(262_144);
			expect(meterClaim.hold(true)).toBeUndefined();
			expect(ackedClaim).toBe(true);
			expect(readFileSync(spendClaimFile).byteLength).toBeLessThanOrEqual(262_144);

			// M4(b): Restart reconcile() recovering known summarySpendPending: true receipt near 256 KiB spills expired hold and settles cleanly with unavailable filler cancels.
			const spendRecFile = join(dir, "spend-m4-rec.json");
			const keyF = createHash("sha256").update("r64-m4-restart-flight").digest("hex");
			const tokF = "66666666-0000-4000-8000-000000000000";
			const idF = {
				sessionId: "sess-r64-m4-f",
				sessionFile: `/virtual-r64-m4/${"f".repeat(120)}.jsonl`,
				headerTimestamp: "2026-12-05T00:00:00.000Z",
				persisted: true,
			};
			const builtRec = buildExpiredDynamic(
				{
					[keyF]: {
						status: "flight",
						token: tokF,
						owner: { pid: 99, startTime: "2", hostname: "h" },
						identity: idF,
					},
				},
				262_130,
			);
			writeFileSync(
				spendRecFile,
				`${JSON.stringify({
					schemaVersion: 3,
					day: today,
					usd: 0,
					archivedMeasuredUsd: 0,
					circuits: builtRec.circuits,
				})}\n`,
			);
			const preRecBytes = readFileSync(spendRecFile).byteLength;
			expect(preRecBytes).toBeGreaterThan(255 * 1024);
			expect(preRecBytes).toBeLessThan(262_144);

			let ackedRec = false;
			const meterRec = new ContinuousChatSpendMeter(
				spendRecFile,
				() => 50,
				timers,
				{
					own: () => ({ pid: 100, startTime: "3", hostname: "h" }),
					judge: () => "dead",
				},
				undefined,
				{
					read: () => ({
						kind: "known",
						costUsd: 0.42,
						observedAtMs: clockNow - 60,
						summarySpendPending: !ackedRec,
					}),
					acknowledge: () => {
						ackedRec = true;
					},
					cancelUndispatched: () => {
						throw new Error("EIO filler cancel unavailable");
					},
					requestRecovery: () => ({ kind: "unknown" }),
				},
			);
			expect(meterRec.hold(true)).toBeUndefined();
			expect(ackedRec).toBe(true);
			expect(existsSync(`${spendRecFile}.cancels/${builtRec.firstKey}.json`)).toBe(true);
			expect(readFileSync(spendRecFile).byteLength).toBeLessThanOrEqual(262_144);
			const postRec = JSON.parse(readFileSync(spendRecFile, "utf8")) as {
				usd: number;
				circuits: Record<string, { status: string; pendingAck?: unknown }>;
			};
			expect(postRec.usd).toBeCloseTo(0.42, 6);
			expect(postRec.circuits[keyF]?.status).toBe("held");
			expect(postRec.circuits[keyF]?.pendingAck).toBeUndefined();

			// M5: .cancels/<keyA>.json already full (256 entries) containing tokenA -> Project B claim retries ensureRoom, recognizes duplicate tokenA, evicts A, and succeeds.
			const spendDupFile = join(dir, "spend-m5-dup.json");
			const keyA = createHash("sha256").update("r64-m5-dup-a").digest("hex");
			const tokA = "77777777-0000-4000-8000-000000000000";
			const idA = {
				sessionId: "sess-r64-m5-a",
				sessionFile: join(dir, "a-dup.jsonl"),
				headerTimestamp: "2026-12-05T00:00:00.000Z",
				persisted: true,
			};
			const dupCircuits: Record<string, unknown> = {
				[keyA]: {
					status: "held",
					token: tokA,
					until: clockNow - 1,
					pendingCancel: idA,
				},
			};
			for (let i = 0; i < 255; i++) {
				const k = createHash("sha256").update(`r64-m5-filler-${i}`).digest("hex");
				dupCircuits[k] = {
					status: "held",
					token: `${String(i + 8000).padStart(8, "0")}-0000-4000-8000-000000000000`,
					until: clockNow + 60_000,
				};
			}
			writeFileSync(
				spendDupFile,
				`${JSON.stringify({
					schemaVersion: 3,
					day: today,
					usd: 0,
					archivedMeasuredUsd: 0,
					circuits: dupCircuits,
				})}\n`,
			);
			mkdirSync(`${spendDupFile}.cancels`, { recursive: true });
			const fullCancels = [
				{ token: tokA, identity: idA },
				...Array.from({ length: 255 }, (_, i) => ({
					token: `${String(i + 9000).padStart(8, "0")}-0000-4000-8000-000000000000`,
					identity: idA,
				})),
			];
			writeFileSync(`${spendDupFile}.cancels/${keyA}.json`, JSON.stringify({ version: 1, entries: fullCancels }));

			const meterDup = new ContinuousChatSpendMeter(
				spendDupFile,
				() => 50,
				timers,
				{
					own: () => ({ pid: 101, startTime: "4", hostname: "h" }),
					judge: () => "alive",
				},
				undefined,
				{
					read: () => ({ kind: "unresolved" }),
					acknowledge: () => {},
					cancelUndispatched: () => {
						throw new Error("EIO cancel cleanup failed");
					},
					requestRecovery: () => ({ kind: "unknown" }),
				},
			);
			const keyB2 = createHash("sha256").update("r64-m5-proj-b").digest("hex");
			const tokB2 = meterDup.claim(keyB2, idB, true);
			expect(tokB2).toBeTypeOf("string");
			const afterDup = JSON.parse(readFileSync(spendDupFile, "utf8")) as {
				circuits: Record<string, { status: string; token: string }>;
			};
			expect(afterDup.circuits[keyA]).toBeUndefined();
			expect(afterDup.circuits[keyB2]?.token).toBe(tokB2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("matches Node v24.20.0 native HTTP/2 ERR_HTTP2_HEADER_SINGLE_VALUE for newly added singletons in wrapSmithyWireSendHandler and http2.connect (Round 64 Low 1)", async () => {
		const bedrockModel: Model<"bedrock-converse-stream"> = {
			...r62BaseModel,
			id: "anthropic.claude-sonnet-4-5-v1:0",
			api: "bedrock-converse-stream",
			provider: "amazon-bedrock",
		};
		const finishBedrock = (stream: AssistantMessageEventStream) => {
			stream.push({
				type: "done",
				reason: "stop",
				message: {
					role: "assistant",
					content: [],
					api: bedrockModel.api,
					provider: bedrockModel.provider,
					model: bedrockModel.id,
					usage: createEmptyUsage(),
					stopReason: "stop",
					timestamp: Date.now(),
				},
			});
			stream.end();
		};
		const pairs: ReadonlyArray<Record<string, string>> = [
			{ "if-match": "a", "If-Match": "b" },
			{ "if-none-match": "a", "If-None-Match": "b" },
			{ "x-content-type-options": "nosniff", "X-Content-Type-Options": "nosniff" },
		];
		const srv = http2.createServer();
		await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
		try {
			const port = (srv.address() as AddressInfo).port;
			for (const dup of pairs) {
				// 1. Pi's wrapSmithyWireSendHandler rejects with TypeError before handle() or markWireSent().
				const handleSpy = vi.fn(async () => ({ response: { statusCode: 200 } }));
				const h2 = Object.assign(new NodeHttp2Handler(), { handle: handleSpy });
				let wireSent = false;
				await dispatchSrcGuardedProviderRequest(
					bedrockModel,
					{
						requestGuard: () => undefined,
						providerResponseObserver: {
							begin: () => ({
								markPreWire: () => {},
								markWireSent: () => {
									wireSent = true;
								},
								complete: () => {},
								failed: () => {},
							}),
						},
					},
					(providerOptions) => {
						const stream = new AssistantMessageEventStream();
						void (async () => {
							markSrcPreWire(providerOptions);
							const wrapped = wrapSrcSmithyWireSendHandler(h2, providerOptions) as unknown as {
								handle: (req: { protocol?: string; headers?: unknown }) => Promise<unknown>;
							};
							await expect(wrapped.handle({ protocol: "https:", headers: dup })).rejects.toThrow(TypeError);
							expect(handleSpy).not.toHaveBeenCalled();
							expect(wireSent).toBe(false);
							expect(wasSrcWireSent(providerOptions)).toBe(false);
							finishBedrock(stream);
						})();
						return stream;
					},
				).result();

				// 2. Real Node native http2.connect request validation rejects the exact same header pair with ERR_HTTP2_HEADER_SINGLE_VALUE.
				const session = http2.connect(`http://127.0.0.1:${port}`);
				session.on("error", () => {});
				try {
					let thrown: unknown;
					try {
						const req = session.request({ ":method": "POST", ":path": "/", ...dup });
						req.close();
					} catch (error) {
						thrown = error;
					}
					expect(thrown).toBeInstanceOf(TypeError);
					expect((thrown as NodeJS.ErrnoException).code).toBe("ERR_HTTP2_HEADER_SINGLE_VALUE");
				} finally {
					session.destroy();
				}
			}
		} finally {
			vi.restoreAllMocks();
			await new Promise<void>((resolve) => srv.close(() => resolve()));
		}
	});

	it("routes foreground mid-stop approval commitment to write-or-handoff without unauthorized send (Round 65 M1)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r65-m1-"));
		const agentDir = join(dir, "agent");
		const cwd = join(dir, "cwd");
		const channelsPath = join(agentDir, "channels");
		try {
			mkdirSync(channelsPath, { recursive: true });
			mkdirSync(cwd, { recursive: true });
			writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
				mode: 0o600,
			});
			chmodSync(join(channelsPath, "telegram.token"), 0o600);
			const policies = resolveChannelPolicies([
				{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
			]);
			const resolvedTg = (() => {
				const r = policies.get("telegram")!;
				return r.kind === "policy" ? r.policy : undefined;
			})()!;

			let clockNow = 30_000_000;
			const sent: string[] = [];
			let inbound1!: (ev: unknown) => Promise<void>;
			let resolveProviderStop!: () => void;
			let onStopEntered!: () => void;
			const stopEntered = new Promise<void>((r) => {
				onStopEntered = r;
			});
			const makeTg = (holdStop: boolean) => {
				let polls = 0;
				const tg = createBuiltInChannelProvider("telegram", resolvedTg, {
					agentDir,
					warn: () => {},
					fetch: async (url, init) => {
						if (String(url).endsWith("/getUpdates")) {
							polls += 1;
							if (polls === 1) {
								return new Response(JSON.stringify({ ok: true, result: [] }), {
									status: 200,
									headers: { "content-type": "application/json" },
								});
							}
							return new Promise<Response>((_res, rej) => {
								const sig = init?.signal;
								if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
								sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
									once: true,
								});
							});
						}
						const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
						sent.push(parsed.text ?? "");
						return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					},
				})!;
				if (holdStop) {
					const origStart = tg.start.bind(tg);
					tg.start = (onIn, report) => {
						inbound1 = onIn as (ev: unknown) => Promise<void>;
						return origStart(onIn, report);
					};
					const origStop = tg.stop.bind(tg);
					tg.stop = async () => {
						onStopEntered();
						await new Promise<void>((r) => {
							resolveProviderStop = r;
						});
						return origStop();
					};
				}
				return tg;
			};

			const draftId = "draft-6500000000000001";
			const tg1 = makeTg(true);
			const mgr1 = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess-1")));
			const ownerMgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess-owner")));
			let commitFn: ((committed: boolean) => void) | undefined;
			let draft: OwnerDraftView | undefined = {
				id: draftId,
				classes: [],
				toolName: "bash",
				rendering: "pwd",
				state: "pending",
				preparedAt: new Date(clockNow - 1_000).toISOString(),
				origin: ownerChannelTurnOrigin({ channel: "telegram", ref: "b-r65-m1" }),
			};
			const ctrl: OwnerChannelControl = {
				drafts: () => (draft ? [draft] : []),
				approve: (id) => {
					if (draft && draft.id === id && draft.state === "pending") {
						draft = { ...draft, state: "approved" };
						return "approved";
					}
					return "absent";
				},
				deny: () => "absent",
				waiting: () => ({
					sessionId: mgr1.getSessionId(),
					cwd,
					work: { busy: false, phase: "idle" },
					calls: [],
				}),
				onDraftHeld: () => () => {},
			};
			const ownerDeliv = {
				holdsForeground: () => false,
				holdMeteredMoves: () => () => {},
				isOwnerChannelLive: () => true,
				deliver: () => {},
				deliverMessage: () => true,
				deliverApproval: (
					_t: string,
					_o: OwnerChannelOrigin,
					_l: () => boolean,
					accept: (a: boolean) => void,
					_r: string | undefined,
					onCommitted?: (c: boolean) => void,
				) => {
					commitFn = onCommitted;
					accept(true);
				},
				observeRunUsage: () => () => {},
				abortRun: () => {},
				releaseRun: () => {},
				control: () => ctrl,
			};
			new ChannelJournal(agentDir, "telegram").update(clockNow - 2_000, (state) => {
				state.batches.push({
					id: "b-r65-m1",
					sessionId: mgr1.getSessionId(),
					pid: process.pid,
					conversationKey: "conv-r65-m1",
					address: "12345",
					eventDigests: ["d-r65-m1-seed"],
					allowlisted: true,
					acceptedAt: clockNow - 2_000,
					state: "replied",
					owner: true,
					senderDigest: ownerSenderDigest("telegram", "1001", tg1)!,
				});
			});
			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: () => ({ unref() {} }) as never,
				clearTimeout: () => {},
			};
			const sc1 = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr1,
				getOwnerSessionManager: () => ownerMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: ownerDeliv as never,
				ownerControl: () => ctrl,
				now: () => clockNow,
				wakeTimers,
			});
			sc1.registerChannel(tg1);
			sc1.start();
			await new Promise((r) => setTimeout(r, 30));

			await inbound1({
				conversationKey: "conv-r65-m1",
				text: "status",
				eventId: "ev-r65-m1-status",
				sender: { id: "1001", label: "owner", verified: true },
				address: "12345",
				kind: "message",
				receivedAt: clockNow,
				privateChat: true,
				forwarded: false,
			});
			for (
				let i = 0;
				i < 80 &&
				(sent.length < 2 ||
					(new ChannelJournal(agentDir, "telegram").read().result.pendingControls?.length ?? 0) > 0);
				i++
			)
				await new Promise((r) => setTimeout(r, 40));
			expect(new ChannelJournal(agentDir, "telegram").read().result.pendingControls ?? []).toEqual([]);
			sent.length = 0;
			clockNow += 2_000;

			await inbound1({
				conversationKey: "conv-r65-m1",
				text: `approve ${draftId}`,
				eventId: "ev-r65-m1-approve",
				sender: { id: "1001", label: "owner", verified: true },
				address: "12345",
				kind: "message",
				receivedAt: clockNow,
				privateChat: true,
				forwarded: false,
			});
			for (let i = 0; i < 30 && !commitFn; i++) await new Promise((r) => setTimeout(r, 40));
			expect(commitFn).toBeTypeOf("function");

			// Start foreground stop(): started becomes false BEFORE provider stop resolves & BEFORE holder clears.
			const stopping = sc1.stop();
			await stopEntered;
			expect(new ChannelJournal(agentDir, "telegram").read().result.holder?.sessionId).toBe(mgr1.getSessionId());

			// Trigger committed inside exact mid-stop window: must record reply durably with 0 sends from stopping host.
			commitFn!(true);
			await new Promise((r) => setTimeout(r, 20));
			expect(sent).toHaveLength(0);
			const midStopPending = new ChannelJournal(agentDir, "telegram").read().result.pendingControls ?? [];
			expect(midStopPending.find((p) => p.control.kind === "approve")?.decisionReply).toBe(
				`Approved draft ${draftId}; a turn performs it now.`,
			);

			resolveProviderStop();
			await stopping;
			expect(sent).toHaveLength(0);

			// Replacement host delivers the committed reply once.
			const mgr2 = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess-2")));
			const sc2 = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr2,
				getOwnerSessionManager: () => ownerMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: ownerDeliv as never,
				ownerControl: () => ctrl,
				now: () => clockNow,
				wakeTimers,
			});
			sc2.registerChannel(makeTg(false));
			sc2.start();
			for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 80));
			expect(sent).toEqual([`Approved draft ${draftId}; a turn performs it now.`]);
			await sc2.stop();
		} finally {
			takeOrphanedControlRecovery(agentDir);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 10_000);

	it("publishes recovery BEFORE clearing holder on releaseHold and republishes obstructed orphans via bounded timer (Round 65 M2)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r65-m2-"));
		const origUpdate = ChannelJournal.prototype.update;
		const agentDirs: string[] = [];
		try {
			const makeSetup = (sub: string) => {
				const agentDir = join(dir, sub, "agent");
				const cwd = join(dir, sub, "cwd");
				const channelsPath = join(agentDir, "channels");
				agentDirs.push(agentDir);
				mkdirSync(channelsPath, { recursive: true });
				mkdirSync(cwd, { recursive: true });
				writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
					mode: 0o600,
				});
				chmodSync(join(channelsPath, "telegram.token"), 0o600);
				const policies = resolveChannelPolicies([
					{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
				]);
				const resolvedTg = (() => {
					const r = policies.get("telegram")!;
					return r.kind === "policy" ? r.policy : undefined;
				})()!;
				return { agentDir, cwd, channelsPath, policies, resolvedTg };
			};

			// (a) releaseHold() publishes channels/recovery/telegram.json BEFORE clearing state.holder in telegram.json.
			{
				const s = makeSetup("a");
				const recoveryFile = join(s.channelsPath, "recovery", "telegram.json");
				let clockNow = 31_000_000;
				const sent: string[] = [];
				let failSend = true;
				let inbound!: (ev: unknown) => Promise<void>;
				const makeTg = (capture: boolean) => {
					let polls = 0;
					const tg = createBuiltInChannelProvider("telegram", s.resolvedTg, {
						agentDir: s.agentDir,
						warn: () => {},
						fetch: async (url, init) => {
							if (String(url).endsWith("/getUpdates")) {
								polls += 1;
								if (polls === 1) {
									return new Response(JSON.stringify({ ok: true, result: [] }), {
										status: 200,
										headers: { "content-type": "application/json" },
									});
								}
								return new Promise<Response>((_res, rej) => {
									const sig = init?.signal;
									if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
									sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
										once: true,
									});
								});
							}
							const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
							sent.push(parsed.text ?? "");
							return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						},
					})!;
					if (capture) {
						const origStart = tg.start.bind(tg);
						tg.start = (onIn, report) => {
							inbound = onIn as (ev: unknown) => Promise<void>;
							return origStart(onIn, report);
						};
						const origSend = tg.send.bind(tg);
						tg.send = async (msg) => {
							if (failSend) throw new ChannelSendError("transient unsent m2a", "unsent");
							return origSend(msg);
						};
					}
					return tg;
				};

				const mgr1 = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "a", "sess-1")));
				const ownerMgr = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "a", "sess-owner")));
				const ctrl: OwnerChannelControl = {
					drafts: () => [],
					approve: () => "absent",
					deny: () => "absent",
					waiting: () => ({
						sessionId: mgr1.getSessionId(),
						cwd: s.cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const ownerDeliv = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: () => {},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrl,
				};
				const wakeMap = new Map<number, { cb: () => void; at: number }>();
				let nextTid = 1;
				const wakeTimers: TimerPort = {
					now: () => clockNow,
					setTimeout: (cb, ms) => {
						const id = nextTid++;
						wakeMap.set(id, { cb, at: clockNow + Math.max(0, ms) });
						return id as unknown as ReturnType<typeof setTimeout>;
					},
					clearTimeout: (h) => {
						wakeMap.delete(h as unknown as number);
					},
				};
				const sc1 = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgr1,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: ownerDeliv as never,
					ownerControl: () => ctrl,
					now: () => clockNow,
					wakeTimers,
				});
				sc1.registerChannel(makeTg(true));
				sc1.start();
				await new Promise((r) => setTimeout(r, 30));

				const spy1 = vi.spyOn(ChannelJournal.prototype, "update").mockImplementation(function (
					this: ChannelJournal,
					nowArg: number | (() => number),
					fn: (state: ChannelJournalState, lockedNow: number) => unknown,
				) {
					if ((new Error().stack ?? "").includes("applyPendingControlRollback")) {
						throw new Error("EIO rollback m2a");
					}
					return origUpdate.call(this, nowArg, fn);
				});
				await inbound({
					conversationKey: "conv-r65-m2a",
					text: "status",
					eventId: "ev-r65-m2a",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (
					let i = 0;
					i < 30 &&
					(sc1 as unknown as { pendingControlRollbacks: Map<string, unknown> }).pendingControlRollbacks.size < 1;
					i++
				)
					await new Promise((r) => setTimeout(r, 20));
				spy1.mockRestore();

				// Keep flushRecoveryPass at stop() from writing journal, then verify recoveryFile exists BEFORE holder clears in releaseHold().
				let recoveryExistedAtHolderClear: boolean | undefined;
				let holderBeforeClear: string | undefined;
				const spyOrder = vi.spyOn(ChannelJournal.prototype, "update").mockImplementation(function (
					this: ChannelJournal,
					nowArg: number | (() => number),
					fn: (state: ChannelJournalState, lockedNow: number) => unknown,
				) {
					const st = new Error().stack ?? "";
					if (st.includes("applyPendingControlRollback") || st.includes("flushPendingControlRollbacks"))
						throw new Error("EIO stop flush");
					if (st.includes("releaseHold") || st.includes("releaseChannelHold")) {
						return origUpdate.call(this, nowArg, (state, lockedNow) => {
							holderBeforeClear = state.holder?.sessionId;
							recoveryExistedAtHolderClear = existsSync(recoveryFile);
							return fn(state, lockedNow);
						});
					}
					return origUpdate.call(this, nowArg, fn);
				});
				await sc1.stop();
				spyOrder.mockRestore();
				expect(holderBeforeClear).toBe(mgr1.getSessionId());
				expect(recoveryExistedAtHolderClear).toBe(true);
				expect(new ChannelJournal(s.agentDir, "telegram").read().result.holder).toBeUndefined();

				// Successor acquires custody and delivers once without re-executing status.
				failSend = false;
				const mgr2 = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "a", "sess-2")));
				const sc2 = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgr2,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: ownerDeliv as never,
					ownerControl: () => ctrl,
					now: () => clockNow,
					wakeTimers,
				});
				sc2.registerChannel(makeTg(false));
				sc2.start();
				await new Promise((r) => setTimeout(r, 30));
				for (let step = 0; step < 5 && wakeMap.size > 0 && sent.length < 1; step++) {
					const w = [...wakeMap.entries()].sort((a, b) => a[1].at - b[1].at)[0]!;
					wakeMap.delete(w[0]);
					clockNow = Math.max(clockNow, w[1].at);
					w[1].cb();
					await new Promise((r) => setTimeout(r, 30));
				}
				for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 80));
				expect(sent).toHaveLength(1);
				expect(existsSync(recoveryFile)).toBe(false);
				await sc2.stop();
			}

			// (b) Final stop while channels/recovery is obstructed parks in orphanedControlRecovery; clearing obstruction allows bounded retry timer to republish automatically for an external holder.
			{
				const s = makeSetup("b");
				const recoveryDir = join(s.channelsPath, "recovery");
				const recoveryFile = join(recoveryDir, "telegram.json");
				let clockNow = 32_000_000;
				const sent: string[] = [];
				let failSend = true;
				let inbound!: (ev: unknown) => Promise<void>;
				const makeTg = (capture: boolean) => {
					let polls = 0;
					const tg = createBuiltInChannelProvider("telegram", s.resolvedTg, {
						agentDir: s.agentDir,
						warn: () => {},
						fetch: async (url, init) => {
							if (String(url).endsWith("/getUpdates")) {
								polls += 1;
								if (polls === 1) {
									return new Response(JSON.stringify({ ok: true, result: [] }), {
										status: 200,
										headers: { "content-type": "application/json" },
									});
								}
								return new Promise<Response>((_res, rej) => {
									const sig = init?.signal;
									if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
									sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
										once: true,
									});
								});
							}
							const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
							sent.push(parsed.text ?? "");
							return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						},
					})!;
					if (capture) {
						const origStart = tg.start.bind(tg);
						tg.start = (onIn, report) => {
							inbound = onIn as (ev: unknown) => Promise<void>;
							return origStart(onIn, report);
						};
						const origSend = tg.send.bind(tg);
						tg.send = async (msg) => {
							if (failSend) throw new ChannelSendError("transient unsent m2b", "unsent");
							return origSend(msg);
						};
					}
					return tg;
				};

				const mgr1 = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "b", "sess-1")));
				const ownerMgr = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "b", "sess-owner")));
				const ctrl: OwnerChannelControl = {
					drafts: () => [],
					approve: () => "absent",
					deny: () => "absent",
					waiting: () => ({
						sessionId: mgr1.getSessionId(),
						cwd: s.cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const ownerDeliv = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: () => {},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrl,
				};
				const wakeMap = new Map<number, { cb: () => void; at: number }>();
				let nextTid = 1;
				const wakeTimers: TimerPort = {
					now: () => clockNow,
					setTimeout: (cb, ms) => {
						const id = nextTid++;
						wakeMap.set(id, { cb, at: clockNow + Math.max(0, ms) });
						return id as unknown as ReturnType<typeof setTimeout>;
					},
					clearTimeout: (h) => {
						wakeMap.delete(h as unknown as number);
					},
				};
				const sc1 = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgr1,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: ownerDeliv as never,
					ownerControl: () => ctrl,
					now: () => clockNow,
					wakeTimers,
				});
				sc1.registerChannel(makeTg(true));
				sc1.start();
				await new Promise((r) => setTimeout(r, 30));

				const spyErr = vi.spyOn(ChannelJournal.prototype, "update").mockImplementation(function (
					this: ChannelJournal,
					nowArg: number | (() => number),
					fn: (state: ChannelJournalState, lockedNow: number) => unknown,
				) {
					const st = new Error().stack ?? "";
					if (
						st.includes("applyPendingControlRollback") ||
						st.includes("flushPendingControlRollbacks") ||
						st.includes("releaseHold") ||
						st.includes("releaseChannelHold")
					) {
						throw new Error("EIO m2b");
					}
					return origUpdate.call(this, nowArg, fn);
				});
				let blockSidecarWrite = true;
				const origWriteAtomic = controlRecoveryFs.writeFileAtomicSync;
				vi.spyOn(controlRecoveryFs, "writeFileAtomicSync").mockImplementation((file, content) => {
					if (file === recoveryFile && blockSidecarWrite) {
						throw Object.assign(new Error("EACCES write sidecar"), { code: "EACCES" });
					}
					return origWriteAtomic(file, content);
				});
				await inbound({
					conversationKey: "conv-r65-m2b",
					text: "status",
					eventId: "ev-r65-m2b",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (
					let i = 0;
					i < 30 &&
					(sc1 as unknown as { pendingControlRollbacks: Map<string, unknown> }).pendingControlRollbacks.size < 1;
					i++
				)
					await new Promise((r) => setTimeout(r, 20));

				// Final stop while BOTH channels/recovery is obstructed and releaseHold cannot clear holder -> orphan fallback & retry timer arm.
				await sc1.stop();
				spyErr.mockRestore();
				expect(existsSync(recoveryFile)).toBe(false);
				expect(new ChannelJournal(s.agentDir, "telegram").read().result.holder?.sessionId).toBe(
					mgr1.getSessionId(),
				);

				// Clear obstruction and wait for real 1s orphan republish timer to persist sidecar & clear orphan store.
				blockSidecarWrite = false;
				for (let i = 0; i < 35 && !existsSync(recoveryFile); i++) await new Promise((r) => setTimeout(r, 80));
				expect(existsSync(recoveryFile)).toBe(true);
				expect(takeOrphanedControlRecovery(s.agentDir)).toBeUndefined();

				// External holder adopts republished sidecar, consumes it, and delivers once.
				failSend = false;
				const mgr2 = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "b", "sess-2")));
				const sc2 = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgr2,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: ownerDeliv as never,
					ownerControl: () => ctrl,
					now: () => clockNow,
					wakeTimers,
				});
				sc2.registerChannel(makeTg(false));
				sc2.start();
				await new Promise((r) => setTimeout(r, 30));
				for (let step = 0; step < 5 && wakeMap.size > 0 && sent.length < 1; step++) {
					const w = [...wakeMap.entries()].sort((a, b) => a[1].at - b[1].at)[0]!;
					wakeMap.delete(w[0]);
					clockNow = Math.max(clockNow, w[1].at);
					w[1].cb();
					await new Promise((r) => setTimeout(r, 30));
				}
				for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 80));
				expect(sent).toHaveLength(1);
				expect(existsSync(recoveryFile)).toBe(false);
				await sc2.stop();
			}
		} finally {
			for (const ad of agentDirs) {
				takeOrphanedControlRecovery(ad);
			}
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 10_000);

	it("spills legacy inline state.pendingCancels to .cancels/__legacy__.json under headroom pressure and drains on reconcile (Round 65 M3)", () => {
		const dir = mkdtempSync(join(tmpdir(), "r65-m3-"));
		try {
			const clockNow = 33_000_000;
			const timers: TimerPort = {
				now: () => clockNow,
				setTimeout: () => ({ unref() {} }) as never,
				clearTimeout: () => {},
			};
			const today = new Date(clockNow).toISOString().slice(0, 10);
			const spendFile = join(dir, "spend-legacy.json");
			const keyB = createHash("sha256").update("r65-m3-new-proj").digest("hex");
			const idB = {
				sessionId: "sess-r65-m3-b",
				sessionFile: "/virtual-r65-m3/b.jsonl",
				headerTimestamp: "2026-12-05T00:00:00.000Z",
				persisted: true as const,
			};
			const count = 64;
			const makePending = (basePad: number, lastPad: number) =>
				Array.from({ length: count }, (_, i) => ({
					token: `${String(i + 1).padStart(8, "0")}-0000-4000-8000-000000000000`,
					identity: {
						sessionId: `sess-r65-leg-${i}`,
						sessionFile: `/virtual-r65-m3/${"l".repeat(i === count - 1 ? lastPad : basePad)}-${i}.jsonl`,
						headerTimestamp: "2026-12-05T00:00:00.000Z",
						persisted: true as const,
					},
				}));
			const sampleWithIncomingBytes = (pendingCancels: ReturnType<typeof makePending>) =>
				Buffer.byteLength(
					JSON.stringify({
						schemaVersion: 3,
						day: today,
						usd: 0,
						archivedMeasuredUsd: 0,
						circuits: {
							[keyB]: {
								status: "reserved",
								token: "00000000-0000-4000-8000-000000000000",
								owner: { pid: 12, startTime: "1", hostname: "h" },
								identity: idB,
							},
						},
						pendingCancels,
					}),
					"utf8",
				);
			let basePad = 3850;
			basePad += Math.floor((261_900 - sampleWithIncomingBytes(makePending(basePad, basePad))) / count);
			const lastPad = basePad + (261_900 - sampleWithIncomingBytes(makePending(basePad, basePad)));
			const pendingCancels = makePending(basePad, lastPad);
			const incomingBytes = sampleWithIncomingBytes(pendingCancels);
			expect(incomingBytes).toBeGreaterThan(262_144 - 320);
			expect(incomingBytes).toBeLessThan(262_144);

			writeFileSync(
				spendFile,
				`${JSON.stringify({
					schemaVersion: 3,
					day: today,
					usd: 0,
					archivedMeasuredUsd: 0,
					circuits: {},
					pendingCancels,
				})}\n`,
			);

			const meter1 = new ContinuousChatSpendMeter(
				spendFile,
				() => 50,
				timers,
				{
					own: () => ({ pid: 12, startTime: "1", hostname: "h" }),
					judge: () => "alive",
				},
				undefined,
				{
					read: () => ({ kind: "unresolved" }),
					acknowledge: () => {},
					cancelUndispatched: () => {
						throw new Error("EIO legacy cancel unavailable");
					},
					requestRecovery: () => ({ kind: "unknown" }),
				},
			);
			const tokB = meter1.claim(keyB, idB, true);
			expect(tokB).toBeTypeOf("string");
			const legacyScopeFile = `${spendFile}.cancels/__legacy__.json`;
			expect(existsSync(legacyScopeFile)).toBe(true);
			expect(readFileSync(spendFile).byteLength).toBeLessThanOrEqual(262_144);
			const afterClaim = JSON.parse(readFileSync(spendFile, "utf8")) as {
				pendingCancels?: Array<{ token: string }>;
			};
			expect((afterClaim.pendingCancels ?? []).length).toBeLessThan(count);

			// Recovery: once semantic cancellation works, restart reconcile() drains BOTH state.pendingCancels and .cancels/__legacy__.json and unlinks the sidecar.
			const cancelled: Array<{ token: string; sessionId: string }> = [];
			const meter2 = new ContinuousChatSpendMeter(
				spendFile,
				() => 50,
				timers,
				{
					own: () => ({ pid: 12, startTime: "1", hostname: "h" }),
					judge: () => "alive",
				},
				undefined,
				{
					read: () => ({ kind: "unresolved" }),
					acknowledge: () => {},
					cancelUndispatched: (identity, token) => {
						cancelled.push({ token, sessionId: identity.sessionId });
					},
					requestRecovery: () => ({ kind: "unknown" }),
				},
			);
			expect(meter2.hold(true)).toBeUndefined();
			expect(existsSync(legacyScopeFile)).toBe(false);
			const afterDrain = JSON.parse(readFileSync(spendFile, "utf8")) as {
				pendingCancels?: unknown;
			};
			expect(afterDrain.pendingCancels).toBeUndefined();
			expect(cancelled).toHaveLength(count);
			expect(cancelled.some((c) => c.token === pendingCancels[0]!.token && c.sessionId === "sess-r65-leg-0")).toBe(
				true,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reattaches child watcher after async error on intact channels/recovery/ directory and wakes on new sidecar (Round 65 Low 3)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r65-low3-"));
		const channelsDir = join(dir, "channels");
		const recoveryDir = join(dir, "recovery");
		mkdirSync(channelsDir, { recursive: true });
		mkdirSync(recoveryDir, { recursive: true });
		let changes = 0;
		const failures: string[] = [];
		const watch = new JournalDirWatch({
			dir: () => channelsDir,
			extraDirs: () => [recoveryDir],
			onChange: () => {
				changes++;
			},
			onFailure: (reason) => failures.push(reason),
		});
		try {
			watch.sync(true);
			const internal = watch as unknown as {
				extraWatchers: Map<string, { watcher: FSWatcher }>;
			};
			const initialWatcher = internal.extraWatchers.get(recoveryDir)?.watcher;
			expect(initialWatcher).toBeDefined();

			// Emit async error on intact child watcher; entry drops immediately and bounded retry reattaches on intact dir.
			initialWatcher!.emit("error", new Error("transient EIO watch drop"));
			expect(internal.extraWatchers.get(recoveryDir)).toBeUndefined();

			for (let i = 0; i < 30 && !internal.extraWatchers.has(recoveryDir); i++)
				await new Promise((r) => setTimeout(r, 80));
			expect(internal.extraWatchers.has(recoveryDir)).toBe(true);
			expect(failures).toEqual([]);

			changes = 0;
			writeFileSync(join(recoveryDir, "telegram.json"), '{"version":1,"rollbacks":[],"replies":[]}\n');
			for (let i = 0; i < 20 && changes < 1; i++) await new Promise((r) => setTimeout(r, 50));
			expect(changes).toBeGreaterThanOrEqual(1);
		} finally {
			watch.sync(false);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 10_000);

	it("commits unwritten decisionReply in-journal on obstructed releaseHold and preserves write-ahead recovery + followed fencing across away preemption (Round 66 M1)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r66-m1-"));
		const origUpdate = ChannelJournal.prototype.update;
		const agentDirs: string[] = [];
		try {
			const makeSetup = (sub: string) => {
				const agentDir = join(dir, sub, "agent");
				const cwd = join(dir, sub, "cwd");
				const channelsPath = join(agentDir, "channels");
				agentDirs.push(agentDir);
				mkdirSync(channelsPath, { recursive: true });
				mkdirSync(cwd, { recursive: true });
				writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
					mode: 0o600,
				});
				chmodSync(join(channelsPath, "telegram.token"), 0o600);
				const policies = resolveChannelPolicies([
					{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
				]);
				const resolvedTg = (() => {
					const r = policies.get("telegram")!;
					return r.kind === "policy" ? r.policy : undefined;
				})()!;
				return { agentDir, cwd, channelsPath, policies, resolvedTg };
			};

			// M1(a): Unwritable channels/recovery during voluntary releaseHold/stop commits pendingDecisionReply atomically into telegram.json before clearing holder.
			{
				const s = makeSetup("a");
				const recoveryDir = join(s.channelsPath, "recovery");
				const recoveryFile = join(recoveryDir, "telegram.json");
				let clockNow = 40_000_000;
				const sent: string[] = [];
				let inbound!: (ev: unknown) => Promise<void>;
				const makeTg = (capture: boolean) => {
					let polls = 0;
					const tg = createBuiltInChannelProvider("telegram", s.resolvedTg, {
						agentDir: s.agentDir,
						warn: () => {},
						fetch: async (url, init) => {
							if (String(url).endsWith("/getUpdates")) {
								polls += 1;
								if (polls === 1) {
									return new Response(JSON.stringify({ ok: true, result: [] }), {
										status: 200,
										headers: { "content-type": "application/json" },
									});
								}
								return new Promise<Response>((_res, rej) => {
									const sig = init?.signal;
									if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
									sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
										once: true,
									});
								});
							}
							const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
							sent.push(parsed.text ?? "");
							return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						},
					})!;
					if (capture) {
						const origStart = tg.start.bind(tg);
						tg.start = (onIn, report) => {
							inbound = onIn as (ev: unknown) => Promise<void>;
							return origStart(onIn, report);
						};
					}
					return tg;
				};
				const draftId = "draft-6600000000000001";
				const tg1 = makeTg(true);
				const mgr1 = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "a", "sess-1")));
				const ownerMgr = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "a", "sess-owner")));
				let commitFn: ((committed: boolean) => void) | undefined;
				let draft: OwnerDraftView | undefined = {
					id: draftId,
					classes: [],
					toolName: "bash",
					rendering: "pwd",
					state: "pending",
					preparedAt: new Date(clockNow - 1_000).toISOString(),
					origin: ownerChannelTurnOrigin({ channel: "telegram", ref: "b-r66-m1a" }),
				};
				const ctrl: OwnerChannelControl = {
					drafts: () => (draft ? [draft] : []),
					approve: (id) => {
						if (draft && draft.id === id && draft.state === "pending") {
							draft = { ...draft, state: "approved" };
							return "approved";
						}
						return "absent";
					},
					deny: () => "absent",
					waiting: () => ({
						sessionId: mgr1.getSessionId(),
						cwd: s.cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const ownerDeliv = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: (
						_t: string,
						_o: OwnerChannelOrigin,
						_l: () => boolean,
						accept: (a: boolean) => void,
						_r: string | undefined,
						onCommitted?: (c: boolean) => void,
					) => {
						commitFn = onCommitted;
						accept(true);
					},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrl,
				};
				new ChannelJournal(s.agentDir, "telegram").update(clockNow - 2_000, (state) => {
					state.batches.push({
						id: "b-r66-m1a",
						sessionId: mgr1.getSessionId(),
						pid: process.pid,
						conversationKey: "conv-r66-m1a",
						address: "12345",
						eventDigests: ["d-r66-m1a-seed"],
						allowlisted: true,
						acceptedAt: clockNow - 2_000,
						state: "replied",
						owner: true,
						senderDigest: ownerSenderDigest("telegram", "1001", tg1)!,
					});
				});
				const wakeTimers: TimerPort = {
					now: () => clockNow,
					setTimeout: () => ({ unref() {} }) as never,
					clearTimeout: () => {},
				};
				const sc1 = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgr1,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: ownerDeliv as never,
					ownerControl: () => ctrl,
					now: () => clockNow,
					wakeTimers,
				});
				sc1.registerChannel(tg1);
				sc1.start();
				await new Promise((r) => setTimeout(r, 30));

				await inbound({
					conversationKey: "conv-r66-m1a",
					text: "status",
					eventId: "ev-r66-m1a-status",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && sent.length < 2; i++) await new Promise((r) => setTimeout(r, 80));
				for (
					let i = 0;
					i < 30 && (new ChannelJournal(s.agentDir, "telegram").read().result.pendingControls?.length ?? 0) > 0;
					i++
				)
					await new Promise((r) => setTimeout(r, 40));
				sent.length = 0;
				clockNow += 2_000;

				await inbound({
					conversationKey: "conv-r66-m1a",
					text: `approve ${draftId}`,
					eventId: "ev-r66-m1a-approve",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && !commitFn; i++) await new Promise((r) => setTimeout(r, 40));

				// Fail sidecar write deterministically via controlRecoveryFs seam while delay-deferring journal flush until releaseHold().
				const origWriteAtomicM1a = controlRecoveryFs.writeFileAtomicSync;
				const spyWriteM1a = vi
					.spyOn(controlRecoveryFs, "writeFileAtomicSync")
					.mockImplementation((file, content) => {
						if (file === recoveryFile) {
							throw Object.assign(new Error("EACCES write sidecar"), { code: "EACCES" });
						}
						return origWriteAtomicM1a(file, content);
					});
				const spyReply = vi.spyOn(ChannelJournal.prototype, "update").mockImplementation(function (
					this: ChannelJournal,
					nowArg: number | (() => number),
					fn: (state: ChannelJournalState, lockedNow: number) => unknown,
				) {
					const st = new Error().stack ?? "";
					if (st.includes("recordControlDecisionReply") || st.includes("flushPendingDecisionReplies")) {
						throw new Error("EIO defer until releaseHold");
					}
					return origUpdate.call(this, nowArg, fn);
				});
				commitFn!(true);
				await new Promise((r) => setTimeout(r, 20));
				expect(
					(sc1 as unknown as { pendingDecisionReplies: Map<string, unknown> }).pendingDecisionReplies.size,
				).toBe(1);
				await sc1.stop();
				spyReply.mockRestore();
				spyWriteM1a.mockRestore();

				expect(existsSync(recoveryFile)).toBe(false);
				const postStopState = new ChannelJournal(s.agentDir, "telegram").read().result;
				expect(postStopState.holder).toBeUndefined();
				expect(postStopState.pendingControls?.[0]?.decisionReply).toBe(
					`Approved draft ${draftId}; a turn performs it now.`,
				);

				let approveCalls2 = 0;
				const ctrl2: OwnerChannelControl = {
					...ctrl,
					approve: () => {
						approveCalls2++;
						return "absent";
					},
				};
				const mgr2 = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "a", "sess-2")));
				const sc2 = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgr2,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: { ...ownerDeliv, control: () => ctrl2 } as never,
					ownerControl: () => ctrl2,
					now: () => clockNow,
					wakeTimers,
				});
				sc2.registerChannel(makeTg(false));
				sc2.start();
				for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 80));
				expect(sent).toEqual([`Approved draft ${draftId}; a turn performs it now.`]);
				expect(approveCalls2).toBe(0);
				await sc2.stop();
			}

			// M1(b)(i): Direct foreground takeHold() preemption of live away host adopts write-ahead recovery sidecar immediately without reevaluation.
			{
				const s = makeSetup("b1");
				const recoveryFile = join(s.channelsPath, "recovery", "telegram.json");
				let clockNow = 41_000_000;
				const sent: string[] = [];
				let inboundAway!: (ev: unknown) => Promise<void>;
				const makeTg = (capture: boolean) => {
					let polls = 0;
					const tg = createBuiltInChannelProvider("telegram", s.resolvedTg, {
						agentDir: s.agentDir,
						warn: () => {},
						fetch: async (url, init) => {
							if (String(url).endsWith("/getUpdates")) {
								polls += 1;
								if (polls === 1) {
									return new Response(JSON.stringify({ ok: true, result: [] }), {
										status: 200,
										headers: { "content-type": "application/json" },
									});
								}
								return new Promise<Response>((_res, rej) => {
									const sig = init?.signal;
									if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
									sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
										once: true,
									});
								});
							}
							const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
							sent.push(parsed.text ?? "");
							return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						},
					})!;
					if (capture) {
						const origStart = tg.start.bind(tg);
						tg.start = (onIn, report) => {
							inboundAway = onIn as (ev: unknown) => Promise<void>;
							return origStart(onIn, report);
						};
					}
					return tg;
				};
				const draftId = "draft-6600000000000002";
				const tgAway = makeTg(true);
				const mgrAway = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "b1", "sess-away")));
				const mgrFg = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "b1", "sess-fg")));
				const ownerMgr = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "b1", "sess-owner")));
				let commitAway: ((committed: boolean) => void) | undefined;
				let draft: OwnerDraftView | undefined = {
					id: draftId,
					classes: [],
					toolName: "bash",
					rendering: "pwd",
					state: "pending",
					preparedAt: new Date(clockNow - 1_000).toISOString(),
					origin: ownerChannelTurnOrigin({ channel: "telegram", ref: "b-r66-b1" }),
				};
				const ctrlAway: OwnerChannelControl = {
					drafts: () => (draft ? [draft] : []),
					approve: (id) => {
						if (draft && draft.id === id && draft.state === "pending") {
							draft = { ...draft, state: "approved" };
							return "approved";
						}
						return "absent";
					},
					deny: () => "absent",
					waiting: () => ({
						sessionId: mgrAway.getSessionId(),
						cwd: s.cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const delivAway = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: (
						_t: string,
						_o: OwnerChannelOrigin,
						_l: () => boolean,
						accept: (a: boolean) => void,
						_r: string | undefined,
						onCommitted?: (c: boolean) => void,
					) => {
						commitAway = onCommitted;
						accept(true);
					},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrlAway,
				};
				new ChannelJournal(s.agentDir, "telegram").update(clockNow - 2_000, (state) => {
					state.batches.push({
						id: "b-r66-b1",
						sessionId: mgrAway.getSessionId(),
						pid: process.pid,
						conversationKey: "conv-r66-b1",
						address: "12345",
						eventDigests: ["d-r66-b1-seed"],
						allowlisted: true,
						acceptedAt: clockNow - 2_000,
						state: "replied",
						away: true,
						owner: true,
						senderDigest: ownerSenderDigest("telegram", "1001", tgAway)!,
					});
				});
				const wakeTimers: TimerPort = {
					now: () => clockNow,
					setTimeout: () => ({ unref() {} }) as never,
					clearTimeout: () => {},
				};
				const awaySc = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrAway,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					away: {
						capReason: () => undefined,
						isShuttingDown: () => false,
						settleClosed: () => {},
						hasUnmeteredQuota: () => false,
					} as never,
					ownerDelivery: delivAway as never,
					ownerControl: () => ctrlAway,
					now: () => clockNow,
					wakeTimers,
				});
				awaySc.registerChannel(tgAway);
				awaySc.start();
				await new Promise((r) => setTimeout(r, 30));

				await inboundAway({
					conversationKey: "conv-r66-b1",
					text: "status",
					eventId: "ev-r66-b1-status",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 40));
				for (
					let i = 0;
					i < 30 && (new ChannelJournal(s.agentDir, "telegram").read().result.pendingControls?.length ?? 0) > 0;
					i++
				)
					await new Promise((r) => setTimeout(r, 20));
				sent.length = 0;
				clockNow += 2_000;

				await inboundAway({
					conversationKey: "conv-r66-b1",
					text: `approve ${draftId}`,
					eventId: "ev-r66-b1-approve",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && !commitAway; i++) await new Promise((r) => setTimeout(r, 40));

				// Fail awaySc's immediate journal write once so parkRecovery runs write-ahead sidecar BEFORE lostHold()/stop().
				const spyAway = vi.spyOn(ChannelJournal.prototype, "update").mockImplementation(function (
					this: ChannelJournal,
					nowArg: number | (() => number),
					fn: (state: ChannelJournalState, lockedNow: number) => unknown,
				) {
					if ((new Error().stack ?? "").includes("recordControlDecisionReply")) {
						throw new Error("EIO away decision write");
					}
					return origUpdate.call(this, nowArg, fn);
				});
				commitAway!(true);
				await new Promise((r) => setTimeout(r, 20));
				spyAway.mockRestore();
				// Write-ahead sidecar is ALREADY durable while awaySc is still running & before lostHold().
				expect(existsSync(recoveryFile)).toBe(true);

				// Foreground directly preempts awaySc (takeHold), adopts sidecar, and delivers exact reply once.
				let fgApproveCalls = 0;
				const ctrlFg: OwnerChannelControl = {
					...ctrlAway,
					approve: () => {
						fgApproveCalls++;
						return "absent";
					},
				};
				const fgSc = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrFg,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: { ...delivAway, control: () => ctrlFg } as never,
					ownerControl: () => ctrlFg,
					now: () => clockNow,
					wakeTimers,
				});
				fgSc.registerChannel(makeTg(false));
				fgSc.start();
				for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 80));
				expect(sent).toEqual([`Approved draft ${draftId}; a turn performs it now.`]);
				expect(fgApproveCalls).toBe(0);
				expect(existsSync(recoveryFile)).toBe(false);
				await awaySc.stop();
				await fgSc.stop();
			}

			// M1(b)(ii): Direct foreground takeHold() preemption fences undecided pendingControls while away host has in-flight accepted turn; when away finishes & followStep clears, foreground delivers committed reply once.
			{
				const s = makeSetup("b2");
				const recoveryFile = join(s.channelsPath, "recovery", "telegram.json");
				let clockNow = 42_000_000;
				const sent: string[] = [];
				let inboundAway!: (ev: unknown) => Promise<void>;
				const makeTg = (capture: boolean) => {
					let polls = 0;
					const tg = createBuiltInChannelProvider("telegram", s.resolvedTg, {
						agentDir: s.agentDir,
						warn: () => {},
						fetch: async (url, init) => {
							if (String(url).endsWith("/getUpdates")) {
								polls += 1;
								if (polls === 1) {
									return new Response(JSON.stringify({ ok: true, result: [] }), {
										status: 200,
										headers: { "content-type": "application/json" },
									});
								}
								return new Promise<Response>((_res, rej) => {
									const sig = init?.signal;
									if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
									sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
										once: true,
									});
								});
							}
							const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
							sent.push(parsed.text ?? "");
							return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						},
					})!;
					if (capture) {
						const origStart = tg.start.bind(tg);
						tg.start = (onIn, report) => {
							inboundAway = onIn as (ev: unknown) => Promise<void>;
							return origStart(onIn, report);
						};
					}
					return tg;
				};
				const draftId = "draft-6600000000000003";
				const tgAway = makeTg(true);
				const mgrAway = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "b2", "sess-away")));
				const mgrFg = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "b2", "sess-fg")));
				const ownerMgr = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "b2", "sess-owner")));
				let commitAway: ((committed: boolean) => void) | undefined;
				let acceptedAwayBatchId: string | undefined;
				let draft: OwnerDraftView | undefined = {
					id: draftId,
					classes: [],
					toolName: "bash",
					rendering: "pwd",
					state: "pending",
					preparedAt: new Date(clockNow - 1_000).toISOString(),
					origin: ownerChannelTurnOrigin({ channel: "telegram", ref: "b-r66-b2" }),
				};
				const ctrlAway: OwnerChannelControl = {
					drafts: () => (draft ? [draft] : []),
					approve: (id) => {
						if (draft && draft.id === id && draft.state === "pending") {
							draft = { ...draft, state: "approved" };
							return "approved";
						}
						return "absent";
					},
					deny: () => "absent",
					waiting: () => ({
						sessionId: mgrAway.getSessionId(),
						cwd: s.cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const delivAway = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: (
						_t: string,
						_o: OwnerChannelOrigin,
						_l: () => boolean,
						accept: (a: boolean) => void,
						_r: string | undefined,
						onCommitted?: (c: boolean) => void,
					) => {
						commitAway = onCommitted;
						accept(true);
					},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrlAway,
				};
				new ChannelJournal(s.agentDir, "telegram").update(clockNow - 2_000, (state) => {
					state.batches.push({
						id: "b-r66-b2",
						sessionId: mgrAway.getSessionId(),
						pid: process.pid,
						conversationKey: "conv-r66-b2",
						address: "12345",
						eventDigests: ["d-r66-b2-seed"],
						allowlisted: true,
						acceptedAt: clockNow - 2_000,
						state: "replied",
						away: true,
						owner: true,
						senderDigest: ownerSenderDigest("telegram", "1001", tgAway)!,
					});
				});
				const wakeTimers: TimerPort = {
					now: () => clockNow,
					setTimeout: () => ({ unref() {} }) as never,
					clearTimeout: () => {},
				};
				const awaySc = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrAway,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					away: {
						capReason: () => undefined,
						isShuttingDown: () => false,
						settleClosed: () => {},
						hasUnmeteredQuota: () => false,
					} as never,
					ownerDelivery: delivAway as never,
					ownerControl: () => ctrlAway,
					now: () => clockNow,
					wakeTimers,
				});
				awaySc.registerChannel(tgAway);
				awaySc.start();
				await new Promise((r) => setTimeout(r, 30));

				await inboundAway({
					conversationKey: "conv-r66-b2",
					text: "status",
					eventId: "ev-r66-b2-status",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 40));
				for (
					let i = 0;
					i < 30 && (new ChannelJournal(s.agentDir, "telegram").read().result.pendingControls?.length ?? 0) > 0;
					i++
				)
					await new Promise((r) => setTimeout(r, 20));
				sent.length = 0;
				clockNow += 2_000;

				await inboundAway({
					conversationKey: "conv-r66-b2",
					text: `approve ${draftId}`,
					eventId: "ev-r66-b2-approve",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && !commitAway; i++) await new Promise((r) => setTimeout(r, 40));
				// Record away host's accepted in-flight batch in telegram.json so foreground takeHold() follows it.
				new ChannelJournal(s.agentDir, "telegram").update(clockNow, (state) => {
					const b = {
						id: "b-r66-b2-inflight",
						sessionId: mgrAway.getSessionId(),
						pid: process.pid,
						conversationKey: "conv-r66-b2",
						address: "12345",
						eventDigests: ["d-r66-b2-inflight"],
						allowlisted: true,
						acceptedAt: clockNow,
						state: "accepted" as const,
						away: true as const,
						owner: true as const,
						senderDigest: ownerSenderDigest("telegram", "1001", tgAway)!,
						approval: draftId,
					};
					state.batches.push(b);
					acceptedAwayBatchId = b.id;
				});

				let fgApproveCalls = 0;
				const ctrlFg: OwnerChannelControl = {
					...ctrlAway,
					approve: () => {
						fgApproveCalls++;
						return "absent";
					},
				};
				const fgSc = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrFg,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: { ...delivAway, control: () => ctrlFg } as never,
					ownerControl: () => ctrlFg,
					now: () => clockNow,
					wakeTimers,
				});
				fgSc.registerChannel(makeTg(false));
				fgSc.start();
				await new Promise((r) => setTimeout(r, 60));

				// Foreground took custody and is following away host's in-flight batch; undecided pendingControl stays fenced.
				expect((fgSc as unknown as { followed: Map<string, string> }).followed.has("telegram")).toBe(true);
				expect(fgApproveCalls).toBe(0);
				expect(sent).toHaveLength(0);

				// Away host's accepted turn finishes: commits reply (parked via write-ahead sidecar) and settles batch -> followStep clears & wakes fgSc.
				commitAway!(true);
				await new Promise((r) => setTimeout(r, 20));
				new ChannelJournal(s.agentDir, "telegram").update(clockNow + 50, (state) => {
					const batch = state.batches.find((b) => b.id === acceptedAwayBatchId);
					if (batch) batch.state = "replied";
				});
				for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 80));
				expect(sent).toEqual([`Approved draft ${draftId}; a turn performs it now.`]);
				expect(fgApproveCalls).toBe(0);
				expect(existsSync(recoveryFile)).toBe(false);
				await awaySc.stop();
				await fgSc.stop();
			}
		} finally {
			for (const ad of agentDirs) {
				takeOrphanedControlRecovery(ad);
			}
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 15_000);

	it("skips oversized legacy entry [0] when .cancels/__legacy__.json is near 64 KiB and spills fitting entry [1] cleanly (Round 66 M2)", () => {
		const dir = mkdtempSync(join(tmpdir(), "r66-m2-"));
		try {
			const clockNow = 43_000_000;
			const timers: TimerPort = {
				now: () => clockNow,
				setTimeout: () => ({ unref() {} }) as never,
				clearTimeout: () => {},
			};
			const today = new Date(clockNow).toISOString().slice(0, 10);
			const spendFile = join(dir, "spend-r66-m2.json");
			const keyB = createHash("sha256").update("r66-m2-proj-b").digest("hex");
			const idB = {
				sessionId: "sess-r66-m2-b",
				sessionFile: "/virtual-r66-m2/b.jsonl",
				headerTimestamp: "2026-12-05T00:00:00.000Z",
				persisted: true as const,
			};

			// Seed .cancels/__legacy__.json to ~64,000 bytes (1,536 bytes remaining below 65,536 MAX_SCOPE_PENDING_CANCEL_BYTES).
			mkdirSync(`${spendFile}.cancels`, { recursive: true });
			const legacyExisting = Array.from({ length: 16 }, (_, i) => ({
				token: `${String(i + 1).padStart(8, "0")}-0000-4000-8000-000000000000`,
				identity: {
					sessionId: `sess-r66-seed-${i}`,
					sessionFile: `/virtual-r66-m2/${"s".repeat(3865)}-${i}.jsonl`,
					headerTimestamp: "2026-12-05T00:00:00.000Z",
					persisted: true as const,
				},
			}));
			const legacyJson = JSON.stringify({ version: 1, entries: legacyExisting });
			const legacyBytes = Buffer.byteLength(legacyJson, "utf8");
			expect(legacyBytes).toBeGreaterThan(63_500);
			expect(legacyBytes).toBeLessThan(65_000);
			writeFileSync(`${spendFile}.cancels/__legacy__.json`, legacyJson);

			// Seed spend.json: [0] is ~3.5 KiB (won't fit in ~1.5 KiB), [1] is ~200 B (fits!), followed by 63 large fillers dynamically tuned under 262,144 - headroom.
			const tokOversized0 = "aaaaaaaa-0000-4000-8000-000000000000";
			const tokSmall1 = "bbbbbbbb-0000-4000-8000-000000000000";
			const entry0 = {
				token: tokOversized0,
				identity: {
					sessionId: "sess-r66-oversized-0",
					sessionFile: `/virtual-r66-m2/${"o".repeat(3500)}.jsonl`,
					headerTimestamp: "2026-12-05T00:00:00.000Z",
					persisted: true as const,
				},
			};
			const entry1 = {
				token: tokSmall1,
				identity: {
					sessionId: "sess-r66-small-1",
					sessionFile: "/virtual-r66-m2/small-1.jsonl",
					headerTimestamp: "2026-12-05T00:00:00.000Z",
					persisted: true as const,
				},
			};
			const fillerCount = 63;
			const buildPending = (basePad: number, lastPad: number) => [
				entry0,
				entry1,
				...Array.from({ length: fillerCount }, (_, i) => ({
					token: `${String(i + 100).padStart(8, "0")}-0000-4000-8000-000000000000`,
					identity: {
						sessionId: `sess-r66-fill-${i}`,
						sessionFile: `/virtual-r66-m2/${"f".repeat(i === fillerCount - 1 ? lastPad : basePad)}-${i}.jsonl`,
						headerTimestamp: "2026-12-05T00:00:00.000Z",
						persisted: true as const,
					},
				})),
			];
			const withIncomingBytes = (pendingCancels: ReturnType<typeof buildPending>) =>
				Buffer.byteLength(
					JSON.stringify({
						schemaVersion: 3,
						day: today,
						usd: 0,
						archivedMeasuredUsd: 0,
						circuits: {
							[keyB]: {
								status: "reserved",
								token: "00000000-0000-4000-8000-000000000000",
								owner: { pid: 12, startTime: "1", hostname: "h" },
								identity: idB,
							},
						},
						pendingCancels,
					}),
					"utf8",
				);
			let basePad = 3890;
			basePad += Math.floor((261_980 - withIncomingBytes(buildPending(basePad, basePad))) / fillerCount);
			const lastPad = basePad + (261_980 - withIncomingBytes(buildPending(basePad, basePad)));
			const pendingCancels = buildPending(basePad, lastPad);
			const incomingTotal = withIncomingBytes(pendingCancels);
			expect(incomingTotal).toBeGreaterThan(262_144 - 320);
			expect(incomingTotal).toBeLessThan(262_144);

			writeFileSync(
				spendFile,
				`${JSON.stringify({
					schemaVersion: 3,
					day: today,
					usd: 0,
					archivedMeasuredUsd: 0,
					circuits: {},
					pendingCancels,
				})}\n`,
			);

			const meter = new ContinuousChatSpendMeter(
				spendFile,
				() => 50,
				timers,
				{
					own: () => ({ pid: 12, startTime: "1", hostname: "h" }),
					judge: () => "alive",
				},
				undefined,
				{
					read: () => ({ kind: "unresolved" }),
					acknowledge: () => {},
					cancelUndispatched: () => {
						throw new Error("EIO legacy cancel unavailable");
					},
					requestRecovery: () => ({ kind: "unknown" }),
				},
			);
			const tokB = meter.claim(keyB, idB, true);
			expect(tokB).toBeTypeOf("string");
			expect(readFileSync(spendFile).byteLength).toBeLessThanOrEqual(262_144);

			const afterSpend = JSON.parse(readFileSync(spendFile, "utf8")) as {
				pendingCancels?: Array<{ token: string }>;
			};
			expect(afterSpend.pendingCancels?.some((e) => e.token === tokOversized0)).toBe(true);
			expect(afterSpend.pendingCancels?.some((e) => e.token === tokSmall1)).toBe(false);

			const afterLegacySidecar = JSON.parse(readFileSync(`${spendFile}.cancels/__legacy__.json`, "utf8")) as {
				entries: Array<{ token: string }>;
			};
			expect(afterLegacySidecar.entries.some((e) => e.token === tokSmall1)).toBe(true);
			expect(afterLegacySidecar.entries.some((e) => e.token === tokOversized0)).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("triggers single catch-up notification when regular sync(true) completes reattachment before 1s retry timer fires (Round 66 Low 1)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r66-low1-"));
		const channelsDir = join(dir, "channels");
		const recoveryDir = join(dir, "recovery");
		mkdirSync(channelsDir, { recursive: true });
		mkdirSync(recoveryDir, { recursive: true });
		let changes = 0;
		const failures: string[] = [];
		const watch = new JournalDirWatch({
			dir: () => channelsDir,
			extraDirs: () => [recoveryDir],
			onChange: () => {
				changes++;
			},
			onFailure: (reason) => failures.push(reason),
		});
		try {
			watch.sync(true);
			const internal = watch as unknown as {
				extraWatchers: Map<string, { watcher: FSWatcher }>;
				extraNeedsCatchUp: Set<string>;
			};
			const initialWatcher = internal.extraWatchers.get(recoveryDir)?.watcher;
			expect(initialWatcher).toBeDefined();

			// Trigger async error, then write sidecar during the outage BEFORE the 1s timer elapses.
			initialWatcher!.emit("error", new Error("transient outage"));
			expect(internal.extraNeedsCatchUp.has(recoveryDir)).toBe(true);
			writeFileSync(join(recoveryDir, "telegram.json"), '{"version":1,"rollbacks":[],"replies":[]}\n');

			// Normal sync(true) before 1s timer fires completes reattachment and queues microtask catch-up notifyChange().
			changes = 0;
			watch.sync(true);
			await new Promise((r) => setTimeout(r, 30));
			expect(internal.extraNeedsCatchUp.has(recoveryDir)).toBe(false);
			expect(internal.extraWatchers.has(recoveryDir)).toBe(true);
			expect(changes).toBe(1);
			expect(failures).toEqual([]);
		} finally {
			watch.sync(false);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("preserves recovery maps on post-mutator journal write failure and finishes CAS holder release while former process stays alive (Round 67 M1)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r67-m1-"));
		const origUpdate = ChannelJournal.prototype.update;
		const agentDirs: string[] = [];
		try {
			const makeSetup = (sub: string) => {
				const agentDir = join(dir, sub, "agent");
				const cwd = join(dir, sub, "cwd");
				const channelsPath = join(agentDir, "channels");
				agentDirs.push(agentDir);
				mkdirSync(channelsPath, { recursive: true });
				mkdirSync(cwd, { recursive: true });
				writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
					mode: 0o600,
				});
				chmodSync(join(channelsPath, "telegram.token"), 0o600);
				const policies = resolveChannelPolicies([
					{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
				]);
				const resolvedTg = (() => {
					const r = policies.get("telegram")!;
					return r.kind === "policy" ? r.policy : undefined;
				})()!;
				return { agentDir, cwd, channelsPath, policies, resolvedTg };
			};

			// M1(a): Post-mutation journal write/rename failure inside releaseChannelHold keeps caller maps intact for orphan retry & successor delivery.
			{
				const s = makeSetup("a");
				const recoveryFile = join(s.channelsPath, "recovery", "telegram.json");
				let clockNow = 44_000_000;
				const sent: string[] = [];
				let inbound!: (ev: unknown) => Promise<void>;
				const makeTg = (capture: boolean) => {
					let polls = 0;
					const tg = createBuiltInChannelProvider("telegram", s.resolvedTg, {
						agentDir: s.agentDir,
						warn: () => {},
						fetch: async (url, init) => {
							if (String(url).endsWith("/getUpdates")) {
								polls += 1;
								if (polls === 1) {
									return new Response(JSON.stringify({ ok: true, result: [] }), {
										status: 200,
										headers: { "content-type": "application/json" },
									});
								}
								return new Promise<Response>((_res, rej) => {
									const sig = init?.signal;
									if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
									sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
										once: true,
									});
								});
							}
							const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
							sent.push(parsed.text ?? "");
							return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						},
					})!;
					if (capture) {
						const origStart = tg.start.bind(tg);
						tg.start = (onIn, report) => {
							inbound = onIn as (ev: unknown) => Promise<void>;
							return origStart(onIn, report);
						};
					}
					return tg;
				};
				const draftId = "draft-6700000000000001";
				const approvedReply = `Approved draft ${draftId}; a turn performs it now.`;
				const tg1 = makeTg(true);
				const mgr1 = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "a", "sess-1")));
				const ownerMgr = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "a", "sess-owner")));
				let commitFn: ((committed: boolean) => void) | undefined;
				let draft: OwnerDraftView | undefined = {
					id: draftId,
					classes: [],
					toolName: "bash",
					rendering: "pwd",
					state: "pending",
					preparedAt: new Date(clockNow - 1_000).toISOString(),
					origin: ownerChannelTurnOrigin({ channel: "telegram", ref: "b-r67-m1a" }),
				};
				const ctrl: OwnerChannelControl = {
					drafts: () => (draft ? [draft] : []),
					approve: (id) => {
						if (draft && draft.id === id && draft.state === "pending") {
							draft = { ...draft, state: "approved" };
							return "approved";
						}
						return "absent";
					},
					deny: () => "absent",
					waiting: () => ({
						sessionId: mgr1.getSessionId(),
						cwd: s.cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const ownerDeliv = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: (
						_t: string,
						_o: OwnerChannelOrigin,
						_l: () => boolean,
						accept: (a: boolean) => void,
						_r: string | undefined,
						onCommitted?: (c: boolean) => void,
					) => {
						commitFn = onCommitted;
						accept(true);
					},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrl,
				};
				new ChannelJournal(s.agentDir, "telegram").update(clockNow - 2_000, (state) => {
					state.batches.push({
						id: "b-r67-m1a",
						sessionId: mgr1.getSessionId(),
						pid: process.pid,
						conversationKey: "conv-r67-m1a",
						address: "12345",
						eventDigests: ["d-r67-m1a-seed"],
						allowlisted: true,
						acceptedAt: clockNow - 2_000,
						state: "replied",
						owner: true,
						senderDigest: ownerSenderDigest("telegram", "1001", tg1)!,
					});
				});
				const wakeTimers: TimerPort = {
					now: () => clockNow,
					setTimeout: () => ({ unref() {} }) as never,
					clearTimeout: () => {},
				};
				const sc1 = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgr1,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: ownerDeliv as never,
					ownerControl: () => ctrl,
					now: () => clockNow,
					wakeTimers,
				});
				sc1.registerChannel(tg1);
				sc1.start();
				await new Promise((r) => setTimeout(r, 30));

				await inbound({
					conversationKey: "conv-r67-m1a",
					text: "status",
					eventId: "ev-r67-m1a-status",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && sent.length < 2; i++) await new Promise((r) => setTimeout(r, 80));
				for (
					let i = 0;
					i < 30 && (new ChannelJournal(s.agentDir, "telegram").read().result.pendingControls?.length ?? 0) > 0;
					i++
				)
					await new Promise((r) => setTimeout(r, 40));
				sent.length = 0;
				clockNow += 2_000;

				await inbound({
					conversationKey: "conv-r67-m1a",
					text: `approve ${draftId}`,
					eventId: "ev-r67-m1a-approve",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && !commitFn; i++) await new Promise((r) => setTimeout(r, 40));

				// Fail sidecar write AND run releaseChannelHold's mutator before throwing post-mutation EIO prior to atomic write.
				let blockSidecar = true;
				let failReleaseUpdate = true;
				let mutatedBeforeThrow = false;
				const origWriteAtomic = controlRecoveryFs.writeFileAtomicSync;
				const spyWrite = vi.spyOn(controlRecoveryFs, "writeFileAtomicSync").mockImplementation((file, content) => {
					if (file === recoveryFile && blockSidecar) {
						throw Object.assign(new Error("EACCES write sidecar"), { code: "EACCES" });
					}
					return origWriteAtomic(file, content);
				});
				const spyUpdate = vi.spyOn(ChannelJournal.prototype, "update").mockImplementation(function (
					this: ChannelJournal,
					nowArg: number | (() => number),
					fn: (state: ChannelJournalState, lockedNow: number) => unknown,
				) {
					const st = new Error().stack ?? "";
					if (st.includes("recordControlDecisionReply") || st.includes("flushPendingDecisionReplies")) {
						throw new Error("EIO defer until releaseHold");
					}
					if (failReleaseUpdate && (st.includes("releaseHold") || st.includes("releaseChannelHold"))) {
						return origUpdate.call(this, nowArg, (state, lockedNow) => {
							fn(state, lockedNow);
							mutatedBeforeThrow =
								state.holder === undefined &&
								state.pendingControls?.[0]?.decisionReply === approvedReply &&
								(sc1 as unknown as { pendingDecisionReplies: Map<string, unknown> }).pendingDecisionReplies
									.size === 1;
							throw new Error("EIO rename failed");
						});
					}
					return origUpdate.call(this, nowArg, fn);
				});
				commitFn!(true);
				await new Promise((r) => setTimeout(r, 20));
				expect(
					(sc1 as unknown as { pendingDecisionReplies: Map<string, unknown> }).pendingDecisionReplies.size,
				).toBe(1);
				await sc1.stop();

				expect(mutatedBeforeThrow).toBe(true);
				expect(existsSync(recoveryFile)).toBe(false);
				const diskAfterThrow = new ChannelJournal(s.agentDir, "telegram").read().result;
				expect(diskAfterThrow.holder?.sessionId).toBe(mgr1.getSessionId());
				expect(diskAfterThrow.pendingControls?.[0]?.decisionReply).toBeUndefined();

				// Restore storage while process remains alive -> orphan retry publishes sidecar and CAS holder release clears holder.
				blockSidecar = false;
				failReleaseUpdate = false;
				spyUpdate.mockRestore();
				spyWrite.mockRestore();
				for (
					let i = 0;
					i < 40 && new ChannelJournal(s.agentDir, "telegram").read().result.holder !== undefined;
					i++
				)
					await new Promise((r) => setTimeout(r, 80));
				expect(new ChannelJournal(s.agentDir, "telegram").read().result.holder).toBeUndefined();
				expect(existsSync(recoveryFile)).toBe(true);

				let approveCalls2 = 0;
				const ctrl2: OwnerChannelControl = {
					...ctrl,
					approve: () => {
						approveCalls2++;
						return "absent";
					},
				};
				const mgr2 = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "a", "sess-2")));
				const sc2 = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgr2,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: { ...ownerDeliv, control: () => ctrl2 } as never,
					ownerControl: () => ctrl2,
					now: () => clockNow,
					wakeTimers,
				});
				sc2.registerChannel(makeTg(false));
				sc2.start();
				for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 80));
				expect(sent).toEqual([approvedReply]);
				expect(approveCalls2).toBe(0);
				expect(existsSync(recoveryFile)).toBe(false);
				await sc2.stop();
			}

			// M1(b): When both sidecar and releaseHold journal write fail at stop(), bounded CAS holder-release clears live holder once storage recovers.
			{
				const s = makeSetup("b");
				const recoveryFile = join(s.channelsPath, "recovery", "telegram.json");
				let clockNow = 45_000_000;
				const sent: string[] = [];
				let failSend = true;
				let inbound!: (ev: unknown) => Promise<void>;
				const makeTg = (capture: boolean) => {
					let polls = 0;
					const tg = createBuiltInChannelProvider("telegram", s.resolvedTg, {
						agentDir: s.agentDir,
						warn: () => {},
						fetch: async (url, init) => {
							if (String(url).endsWith("/getUpdates")) {
								polls += 1;
								if (polls === 1) {
									return new Response(JSON.stringify({ ok: true, result: [] }), {
										status: 200,
										headers: { "content-type": "application/json" },
									});
								}
								return new Promise<Response>((_res, rej) => {
									const sig = init?.signal;
									if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
									sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
										once: true,
									});
								});
							}
							const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
							sent.push(parsed.text ?? "");
							return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						},
					})!;
					if (capture) {
						const origStart = tg.start.bind(tg);
						tg.start = (onIn, report) => {
							inbound = onIn as (ev: unknown) => Promise<void>;
							return origStart(onIn, report);
						};
						const origSend = tg.send.bind(tg);
						tg.send = async (msg) => {
							if (failSend) throw new ChannelSendError("transient unsent r67 m1b", "unsent");
							return origSend(msg);
						};
					}
					return tg;
				};
				const mgr1 = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "b", "sess-1")));
				const ownerMgr = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "b", "sess-owner")));
				const ctrl: OwnerChannelControl = {
					drafts: () => [],
					approve: () => "absent",
					deny: () => "absent",
					waiting: () => ({
						sessionId: mgr1.getSessionId(),
						cwd: s.cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const ownerDeliv = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: () => {},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrl,
				};
				const wakeMap = new Map<number, { cb: () => void; at: number }>();
				let nextTid = 1;
				const wakeTimers: TimerPort = {
					now: () => clockNow,
					setTimeout: (cb, ms) => {
						const id = nextTid++;
						wakeMap.set(id, { cb, at: clockNow + Math.max(0, ms) });
						return id as unknown as ReturnType<typeof setTimeout>;
					},
					clearTimeout: (h) => {
						wakeMap.delete(h as unknown as number);
					},
				};
				const sc1 = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgr1,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: ownerDeliv as never,
					ownerControl: () => ctrl,
					now: () => clockNow,
					wakeTimers,
				});
				sc1.registerChannel(makeTg(true));
				sc1.start();
				await new Promise((r) => setTimeout(r, 30));

				let blockSidecar = true;
				const origWriteAtomic = controlRecoveryFs.writeFileAtomicSync;
				const spyWrite = vi.spyOn(controlRecoveryFs, "writeFileAtomicSync").mockImplementation((file, content) => {
					if (file === recoveryFile && blockSidecar) {
						throw Object.assign(new Error("EACCES write sidecar"), { code: "EACCES" });
					}
					return origWriteAtomic(file, content);
				});
				const spyErr = vi.spyOn(ChannelJournal.prototype, "update").mockImplementation(function (
					this: ChannelJournal,
					nowArg: number | (() => number),
					fn: (state: ChannelJournalState, lockedNow: number) => unknown,
				) {
					const st = new Error().stack ?? "";
					if (
						st.includes("applyPendingControlRollback") ||
						st.includes("flushPendingControlRollbacks") ||
						st.includes("releaseHold") ||
						st.includes("releaseChannelHold")
					) {
						throw new Error("EIO m1b");
					}
					return origUpdate.call(this, nowArg, fn);
				});
				await inbound({
					conversationKey: "conv-r67-m1b",
					text: "status",
					eventId: "ev-r67-m1b",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (
					let i = 0;
					i < 30 &&
					(sc1 as unknown as { pendingControlRollbacks: Map<string, unknown> }).pendingControlRollbacks.size < 1;
					i++
				)
					await new Promise((r) => setTimeout(r, 20));
				await sc1.stop();

				expect(existsSync(recoveryFile)).toBe(false);
				const heldAfterStop = new ChannelJournal(s.agentDir, "telegram").read().result.holder;
				expect(heldAfterStop?.sessionId).toBe(mgr1.getSessionId());
				expect(heldAfterStop?.pid).toBe(process.pid);

				// Restore storage while current process stays alive; bounded retry publishes sidecar AND CAS-releases holder.
				blockSidecar = false;
				spyErr.mockRestore();
				spyWrite.mockRestore();
				for (
					let i = 0;
					i < 40 &&
					(!existsSync(recoveryFile) ||
						new ChannelJournal(s.agentDir, "telegram").read().result.holder !== undefined);
					i++
				)
					await new Promise((r) => setTimeout(r, 80));
				expect(existsSync(recoveryFile)).toBe(true);
				expect(new ChannelJournal(s.agentDir, "telegram").read().result.holder).toBeUndefined();
				expect(takeOrphanedControlRecovery(s.agentDir)).toBeUndefined();

				// Successor acquires custody immediately and delivers once.
				failSend = false;
				const mgr2 = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "b", "sess-2")));
				const sc2 = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgr2,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: ownerDeliv as never,
					ownerControl: () => ctrl,
					now: () => clockNow,
					wakeTimers,
				});
				sc2.registerChannel(makeTg(false));
				sc2.start();
				await new Promise((r) => setTimeout(r, 30));
				for (let step = 0; step < 5 && wakeMap.size > 0 && sent.length < 1; step++) {
					const w = [...wakeMap.entries()].sort((a, b) => a[1].at - b[1].at)[0]!;
					wakeMap.delete(w[0]);
					clockNow = Math.max(clockNow, w[1].at);
					w[1].cb();
					await new Promise((r) => setTimeout(r, 30));
				}
				for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 80));
				expect(sent).toHaveLength(1);
				expect(existsSync(recoveryFile)).toBe(false);
				await sc2.stop();
			}
		} finally {
			for (const ad of agentDirs) takeOrphanedControlRecovery(ad);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("enforces durable replyPendingBy fencing across direct + multi-hop foreground takeovers without suppressing deferred stop (Round 67 M2 & M3)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r67-m23-"));
		const origUpdate = ChannelJournal.prototype.update;
		const agentDirs: string[] = [];
		try {
			const makeSetup = (sub: string) => {
				const agentDir = join(dir, sub, "agent");
				const cwd = join(dir, sub, "cwd");
				const channelsPath = join(agentDir, "channels");
				agentDirs.push(agentDir);
				mkdirSync(channelsPath, { recursive: true });
				mkdirSync(cwd, { recursive: true });
				writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
					mode: 0o600,
				});
				chmodSync(join(channelsPath, "telegram.token"), 0o600);
				const policies = resolveChannelPolicies([
					{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
				]);
				const resolvedTg = (() => {
					const r = policies.get("telegram")!;
					return r.kind === "policy" ? r.policy : undefined;
				})()!;
				return { agentDir, cwd, channelsPath, policies, resolvedTg };
			};

			const makeTgFactory = (s: ReturnType<typeof makeSetup>, sent: string[]) => {
				let inbound!: (ev: unknown) => Promise<void>;
				const create = (capture: boolean) => {
					let polls = 0;
					const tg = createBuiltInChannelProvider("telegram", s.resolvedTg, {
						agentDir: s.agentDir,
						warn: () => {},
						fetch: async (url, init) => {
							if (String(url).endsWith("/getUpdates")) {
								polls += 1;
								if (polls === 1) {
									return new Response(JSON.stringify({ ok: true, result: [] }), {
										status: 200,
										headers: { "content-type": "application/json" },
									});
								}
								return new Promise<Response>((_res, rej) => {
									const sig = init?.signal;
									if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
									sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
										once: true,
									});
								});
							}
							const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
							sent.push(parsed.text ?? "");
							return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						},
					})!;
					if (capture) {
						const origStart = tg.start.bind(tg);
						tg.start = (onIn, report) => {
							inbound = onIn as (ev: unknown) => Promise<void>;
							return origStart(onIn, report);
						};
					}
					return tg;
				};
				return { create, getInbound: () => inbound };
			};

			// M2(a): Settled away batch + failed journal & sidecar write stamps replyPendingBy fence; direct foreground takeover fences until retry publishes sidecar.
			{
				const s = makeSetup("m2a");
				const recoveryFile = join(s.channelsPath, "recovery", "telegram.json");
				let clockNow = 46_000_000;
				const sent: string[] = [];
				const tgFactory = makeTgFactory(s, sent);
				const mgrAway = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m2a", "away")));
				const mgrFg = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m2a", "fg")));
				const ownerMgr = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m2a", "owner")));
				const draftId = "draft-67a0000000000001";
				const approvedReply = `Approved draft ${draftId}; a turn performs it now.`;
				let commitAway: ((committed: boolean) => void) | undefined;
				let draft: OwnerDraftView | undefined = {
					id: draftId,
					classes: [],
					toolName: "bash",
					rendering: "pwd",
					state: "pending",
					preparedAt: new Date(clockNow - 1_000).toISOString(),
					origin: ownerChannelTurnOrigin({ channel: "telegram", ref: "b-r67-m2a" }),
				};
				const ctrlAway: OwnerChannelControl = {
					drafts: () => (draft ? [draft] : []),
					approve: (id) => {
						if (draft && draft.id === id && draft.state === "pending") {
							draft = { ...draft, state: "approved" };
							return "approved";
						}
						return "absent";
					},
					deny: () => "absent",
					waiting: () => ({
						sessionId: mgrAway.getSessionId(),
						cwd: s.cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const delivAway = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: (
						_t: string,
						_o: OwnerChannelOrigin,
						_l: () => boolean,
						accept: (a: boolean) => void,
						_r: string | undefined,
						onCommitted?: (c: boolean) => void,
					) => {
						commitAway = onCommitted;
						accept(true);
					},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrlAway,
				};
				const tgAway = tgFactory.create(true);
				new ChannelJournal(s.agentDir, "telegram").update(clockNow - 2_000, (state) => {
					state.batches.push({
						id: "b-r67-m2a",
						sessionId: mgrAway.getSessionId(),
						pid: process.pid,
						conversationKey: "conv-r67-m2a",
						address: "12345",
						eventDigests: ["d-r67-m2a-seed"],
						allowlisted: true,
						acceptedAt: clockNow - 2_000,
						state: "replied",
						away: true,
						owner: true,
						senderDigest: ownerSenderDigest("telegram", "1001", tgAway)!,
					});
				});
				const wakeTimers: TimerPort = {
					now: () => clockNow,
					setTimeout: () => ({ unref() {} }) as never,
					clearTimeout: () => {},
				};
				const awaySc = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrAway,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					away: {
						capReason: () => undefined,
						isShuttingDown: () => false,
						settleClosed: () => {},
						hasUnmeteredQuota: () => false,
					} as never,
					ownerDelivery: delivAway as never,
					ownerControl: () => ctrlAway,
					now: () => clockNow,
					wakeTimers,
				});
				awaySc.registerChannel(tgAway);
				awaySc.start();
				await new Promise((r) => setTimeout(r, 30));

				await tgFactory.getInbound()({
					conversationKey: "conv-r67-m2a",
					text: "status",
					eventId: "ev-r67-m2a-status",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && sent.length < 2; i++) await new Promise((r) => setTimeout(r, 80));
				for (
					let i = 0;
					i < 30 && (new ChannelJournal(s.agentDir, "telegram").read().result.pendingControls?.length ?? 0) > 0;
					i++
				)
					await new Promise((r) => setTimeout(r, 40));
				sent.length = 0;
				clockNow += 2_000;

				await tgFactory.getInbound()({
					conversationKey: "conv-r67-m2a",
					text: `approve ${draftId}`,
					eventId: "ev-r67-m2a-approve",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && !commitAway; i++) await new Promise((r) => setTimeout(r, 40));

				// Settle the accepted approval batch, then fail BOTH recordControlDecisionReply and sidecar write when commitAway finishes.
				new ChannelJournal(s.agentDir, "telegram").update(clockNow + 10, (state) => {
					for (const b of state.batches) {
						if (b.approval === draftId && b.state === "accepted") {
							b.state = "replied";
						}
					}
				});
				let blockSidecar = true;
				let blockReplyWrite = true;
				let publishedSidecarAfterRestore = false;
				const origWriteAtomic = controlRecoveryFs.writeFileAtomicSync;
				const spyWrite = vi.spyOn(controlRecoveryFs, "writeFileAtomicSync").mockImplementation((file, content) => {
					if (file === recoveryFile && blockSidecar) {
						throw Object.assign(new Error("EACCES write sidecar"), { code: "EACCES" });
					}
					if (file === recoveryFile && !blockSidecar) publishedSidecarAfterRestore = true;
					return origWriteAtomic(file, content);
				});
				const spyReply = vi.spyOn(ChannelJournal.prototype, "update").mockImplementation(function (
					this: ChannelJournal,
					nowArg: number | (() => number),
					fn: (state: ChannelJournalState, lockedNow: number) => unknown,
				) {
					const st = new Error().stack ?? "";
					if (
						blockReplyWrite &&
						(st.includes("recordControlDecisionReply") || st.includes("flushPendingDecisionReplies"))
					) {
						throw new Error("EIO m2a reply");
					}
					return origUpdate.call(this, nowArg, fn);
				});
				commitAway!(true);
				await new Promise((r) => setTimeout(r, 30));
				expect(existsSync(recoveryFile)).toBe(false);
				expect(
					(awaySc as unknown as { pendingDecisionReplies: Map<string, unknown> }).pendingDecisionReplies.size,
				).toBe(1);
				const fencedJournal = new ChannelJournal(s.agentDir, "telegram").read().result;
				expect(fencedJournal.pendingControls?.[0]?.replyPendingBy?.sessionId).toBe(mgrAway.getSessionId());

				// Foreground preempts directly while batch is already settled and sidecar is absent -> replyPendingBy still fences control!
				let fgApproveCalls = 0;
				const ctrlFg: OwnerChannelControl = {
					...ctrlAway,
					approve: () => {
						fgApproveCalls++;
						return "absent";
					},
				};
				const fgSc = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrFg,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: { ...delivAway, control: () => ctrlFg } as never,
					ownerControl: () => ctrlFg,
					now: () => clockNow,
					wakeTimers,
				});
				fgSc.registerChannel(tgFactory.create(false));
				fgSc.start();
				for (
					let i = 0;
					i < 30 &&
					new ChannelJournal(s.agentDir, "telegram").read().result.holder?.sessionId !== mgrFg.getSessionId();
					i++
				)
					await new Promise((r) => setTimeout(r, 20));
				expect((fgSc as unknown as { followed: Map<string, string> }).followed.has("telegram")).toBe(false);
				expect(fgApproveCalls).toBe(0);
				expect(sent).toHaveLength(0);

				// Restore sidecar write and wake awaySc (simulating separate foreground process via custodyState spy) -> publishes sidecar -> fgSc adopts, clears replyPendingBy, and delivers once.
				blockSidecar = false;
				blockReplyWrite = false;
				spyReply.mockRestore();
				const spyCustody = vi
					.spyOn(fgSc as unknown as { custodyState: (ch: string) => string }, "custodyState")
					.mockReturnValue("unheld");
				await (awaySc as unknown as { work(): Promise<void> }).work();
				spyCustody.mockRestore();
				expect(existsSync(recoveryFile)).toBe(true);
				await (fgSc as unknown as { work(): Promise<void> }).work();
				for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 80));
				spyWrite.mockRestore();
				expect(publishedSidecarAfterRestore).toBe(true);
				expect(sent).toEqual([approvedReply]);
				expect(fgApproveCalls).toBe(0);
				expect(existsSync(recoveryFile)).toBe(false);
				expect(new ChannelJournal(s.agentDir, "telegram").read().result.pendingControls).toBeUndefined();
				await awaySc.stop();
				await fgSc.stop();
			}

			// M2(b): Second foreground takeover while away approval batch is still in-flight preserves fencing via hasForeignLiveAcceptedBatch.
			{
				const s = makeSetup("m2b");
				const recoveryFile = join(s.channelsPath, "recovery", "telegram.json");
				let clockNow = 47_000_000;
				const sent: string[] = [];
				const tgFactory = makeTgFactory(s, sent);
				const mgrAway = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m2b", "away")));
				const mgrFg1 = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m2b", "fg1")));
				const mgrFg2 = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m2b", "fg2")));
				const ownerMgr = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m2b", "owner")));
				const draftId = "draft-67b0000000000001";
				const approvedReply = `Approved draft ${draftId}; a turn performs it now.`;
				let commitAway: ((committed: boolean) => void) | undefined;
				let draft: OwnerDraftView | undefined = {
					id: draftId,
					classes: [],
					toolName: "bash",
					rendering: "pwd",
					state: "pending",
					preparedAt: new Date(clockNow - 1_000).toISOString(),
					origin: ownerChannelTurnOrigin({ channel: "telegram", ref: "b-r67-m2b" }),
				};
				const ctrlAway: OwnerChannelControl = {
					drafts: () => (draft ? [draft] : []),
					approve: (id) => {
						if (draft && draft.id === id && draft.state === "pending") {
							draft = { ...draft, state: "approved" };
							return "approved";
						}
						return "absent";
					},
					deny: () => "absent",
					waiting: () => ({
						sessionId: mgrAway.getSessionId(),
						cwd: s.cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const delivAway = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: (
						_t: string,
						_o: OwnerChannelOrigin,
						_l: () => boolean,
						accept: (a: boolean) => void,
						_r: string | undefined,
						onCommitted?: (c: boolean) => void,
					) => {
						commitAway = onCommitted;
						accept(true);
					},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrlAway,
				};
				const tgAway = tgFactory.create(true);
				new ChannelJournal(s.agentDir, "telegram").update(clockNow - 2_000, (state) => {
					state.batches.push({
						id: "b-r67-m2b",
						sessionId: mgrAway.getSessionId(),
						pid: process.pid,
						conversationKey: "conv-r67-m2b",
						address: "12345",
						eventDigests: ["d-r67-m2b-seed"],
						allowlisted: true,
						acceptedAt: clockNow - 2_000,
						state: "replied",
						away: true,
						owner: true,
						senderDigest: ownerSenderDigest("telegram", "1001", tgAway)!,
					});
				});
				const wakeTimers: TimerPort = {
					now: () => clockNow,
					setTimeout: () => ({ unref() {} }) as never,
					clearTimeout: () => {},
				};
				const awaySc = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrAway,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					away: {
						capReason: () => undefined,
						isShuttingDown: () => false,
						settleClosed: () => {},
						hasUnmeteredQuota: () => false,
					} as never,
					ownerDelivery: delivAway as never,
					ownerControl: () => ctrlAway,
					now: () => clockNow,
					wakeTimers,
				});
				awaySc.registerChannel(tgAway);
				awaySc.start();
				await new Promise((r) => setTimeout(r, 30));

				await tgFactory.getInbound()({
					conversationKey: "conv-r67-m2b",
					text: "status",
					eventId: "ev-r67-m2b-status",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && sent.length < 2; i++) await new Promise((r) => setTimeout(r, 80));
				for (
					let i = 0;
					i < 30 && (new ChannelJournal(s.agentDir, "telegram").read().result.pendingControls?.length ?? 0) > 0;
					i++
				)
					await new Promise((r) => setTimeout(r, 40));
				sent.length = 0;
				clockNow += 2_000;

				await tgFactory.getInbound()({
					conversationKey: "conv-r67-m2b",
					text: `approve ${draftId}`,
					eventId: "ev-r67-m2b-approve",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && !commitAway; i++) await new Promise((r) => setTimeout(r, 40));

				let fg1ApproveCalls = 0;
				const ctrlFg1: OwnerChannelControl = {
					...ctrlAway,
					approve: () => {
						fg1ApproveCalls++;
						return "absent";
					},
				};
				const fg1 = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrFg1,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: { ...delivAway, control: () => ctrlFg1 } as never,
					ownerControl: () => ctrlFg1,
					now: () => clockNow,
					wakeTimers,
				});
				fg1.registerChannel(tgFactory.create(false));
				fg1.start();
				for (
					let i = 0;
					i < 30 &&
					new ChannelJournal(s.agentDir, "telegram").read().result.holder?.sessionId !== mgrFg1.getSessionId();
					i++
				)
					await new Promise((r) => setTimeout(r, 20));
				expect((fg1 as unknown as { followed: Map<string, string> }).followed.has("telegram")).toBe(true);
				expect(fg1ApproveCalls).toBe(0);

				// Foreground #1 stops cleanly BEFORE away approval commits, and Foreground #2 takes custody.
				await fg1.stop();
				let fg2ApproveCalls = 0;
				const ctrlFg2: OwnerChannelControl = {
					...ctrlAway,
					approve: () => {
						fg2ApproveCalls++;
						return "absent";
					},
				};
				const fg2 = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrFg2,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: { ...delivAway, control: () => ctrlFg2 } as never,
					ownerControl: () => ctrlFg2,
					now: () => clockNow,
					wakeTimers,
				});
				fg2.registerChannel(tgFactory.create(false));
				fg2.start();
				for (
					let i = 0;
					i < 30 &&
					new ChannelJournal(s.agentDir, "telegram").read().result.holder?.sessionId !== mgrFg2.getSessionId();
					i++
				)
					await new Promise((r) => setTimeout(r, 20));
				expect((fg2 as unknown as { followed: Map<string, string> }).followed.has("telegram")).toBe(true);
				expect(fg2ApproveCalls).toBe(0);
				expect(sent).toHaveLength(0);

				// Now away approval finishes and settles; fg2 adopts committed reply and delivers once.
				commitAway!(true);
				await new Promise((r) => setTimeout(r, 30));
				new ChannelJournal(s.agentDir, "telegram").update(clockNow + 50, (state) => {
					for (const b of state.batches) {
						if (b.approval === draftId && b.state === "accepted") {
							b.state = "replied";
						}
					}
				});
				await (awaySc as unknown as { work(): Promise<void> }).work();
				await (fg2 as unknown as { work(): Promise<void> }).work();
				for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 80));
				expect(sent).toEqual([approvedReply]);
				expect(fg1ApproveCalls).toBe(0);
				expect(fg2ApproveCalls).toBe(0);
				expect(existsSync(recoveryFile)).toBe(false);
				await awaySc.stop();
				await fg2.stop();
			}

			// M3: Deferred stop targeting active away batch executes immediately without being suppressed by approval fencing.
			{
				const s = makeSetup("m3");
				let clockNow = 48_000_000;
				const sent: string[] = [];
				const tgFactory = makeTgFactory(s, sent);
				const mgrAway = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m3", "away")));
				const mgrFg = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m3", "fg")));
				const ownerMgr = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m3", "owner")));
				const draftId = "draft-67c0000000000001";
				let commitAway: ((committed: boolean) => void) | undefined;
				let draft: OwnerDraftView | undefined = {
					id: draftId,
					classes: [],
					toolName: "bash",
					rendering: "pwd",
					state: "pending",
					preparedAt: new Date(clockNow - 1_000).toISOString(),
					origin: ownerChannelTurnOrigin({ channel: "telegram", ref: "b-r67-m3" }),
				};
				const ctrlAway: OwnerChannelControl = {
					drafts: () => (draft ? [draft] : []),
					approve: (id) => {
						if (draft && draft.id === id && draft.state === "pending") {
							draft = { ...draft, state: "approved" };
							return "approved";
						}
						return "absent";
					},
					deny: () => "absent",
					waiting: () => ({
						sessionId: mgrAway.getSessionId(),
						cwd: s.cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const delivAway = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: (
						_t: string,
						_o: OwnerChannelOrigin,
						_l: () => boolean,
						accept: (a: boolean) => void,
						_r: string | undefined,
						onCommitted?: (c: boolean) => void,
					) => {
						commitAway = onCommitted;
						accept(true);
					},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrlAway,
				};
				const tgAway = tgFactory.create(true);
				new ChannelJournal(s.agentDir, "telegram").update(clockNow - 2_000, (state) => {
					state.batches.push({
						id: "b-r67-m3",
						sessionId: mgrAway.getSessionId(),
						pid: process.pid,
						conversationKey: "conv-r67-m3",
						address: "12345",
						eventDigests: ["d-r67-m3-seed"],
						allowlisted: true,
						acceptedAt: clockNow - 2_000,
						state: "replied",
						away: true,
						owner: true,
						senderDigest: ownerSenderDigest("telegram", "1001", tgAway)!,
					});
				});
				const wakeTimers: TimerPort = {
					now: () => clockNow,
					setTimeout: () => ({ unref() {} }) as never,
					clearTimeout: () => {},
				};
				const awaySc = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrAway,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					away: {
						capReason: () => undefined,
						isShuttingDown: () => false,
						settleClosed: () => {},
						hasUnmeteredQuota: () => false,
					} as never,
					ownerDelivery: delivAway as never,
					ownerControl: () => ctrlAway,
					now: () => clockNow,
					wakeTimers,
				});
				awaySc.registerChannel(tgAway);
				awaySc.start();
				await new Promise((r) => setTimeout(r, 30));

				await tgFactory.getInbound()({
					conversationKey: "conv-r67-m3",
					text: "status",
					eventId: "ev-r67-m3-status",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && sent.length < 2; i++) await new Promise((r) => setTimeout(r, 80));
				for (
					let i = 0;
					i < 30 && (new ChannelJournal(s.agentDir, "telegram").read().result.pendingControls?.length ?? 0) > 0;
					i++
				)
					await new Promise((r) => setTimeout(r, 40));
				sent.length = 0;
				clockNow += 2_000;

				await tgFactory.getInbound()({
					conversationKey: "conv-r67-m3",
					text: `approve ${draftId}`,
					eventId: "ev-r67-m3-approve",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && !commitAway; i++) await new Promise((r) => setTimeout(r, 40));

				// Inject an already-admitted deferred `stop` control targeting the active accepted approval batch.
				const awayBatch = new ChannelJournal(s.agentDir, "telegram")
					.read()
					.result.batches.find((b) => b.approval === draftId && b.state === "accepted")!;
				expect(awayBatch).toBeDefined();
				const ownerSender = ownerSenderDigest("telegram", "1001", tgAway)!;
				new ChannelJournal(s.agentDir, "telegram").update(clockNow + 5, (state) => {
					state.pendingControls ??= [];
					state.pendingControls.push({
						event: {
							conversationKey: "conv-r67-m3",
							text: "stop",
							eventId: "ev-r67-m3-stop",
							senderId: "1001",
							senderLabel: "owner",
							verified: true,
							address: "12345",
							kind: "message",
							receivedAt: clockNow + 5,
							privateChat: true,
							forwarded: false,
						},
						eventDigest: "d-r67-m3-stop",
						senderDigest: ownerSender,
						control: { kind: "stop" },
						admittedAt: clockNow + 5,
						ownerSessionId: ownerMgr.getSessionId(),
						targetRefs: [awayBatch.id],
					});
				});

				let fgApproveCalls = 0;
				const abortedRefs: string[] = [];
				const ctrlFg: OwnerChannelControl = {
					...ctrlAway,
					approve: () => {
						fgApproveCalls++;
						return "absent";
					},
				};
				const fgSc = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrFg,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: {
						...delivAway,
						abortRun: (ref: string) => abortedRefs.push(ref),
						control: () => ctrlFg,
					} as never,
					ownerControl: () => ctrlFg,
					now: () => clockNow,
					wakeTimers,
				});
				fgSc.registerChannel(tgFactory.create(false));
				fgSc.start();
				for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 80));

				expect((fgSc as unknown as { followed: Map<string, string> }).followed.has("telegram")).toBe(true);
				expect(abortedRefs).toContain(awayBatch.id);
				expect(sent).toEqual(["Stopped the running turn."]);
				expect(fgApproveCalls).toBe(0);
				const postStopJournal = new ChannelJournal(s.agentDir, "telegram").read().result;
				expect(postStopJournal.pendingControls?.some((c) => c.control.kind === "approve")).toBe(true);
				expect(postStopJournal.pendingControls?.some((c) => c.eventDigest === "d-r67-m3-stop")).toBe(false);

				commitAway!(false);
				await awaySc.stop();
				await fgSc.stop();
			}
		} finally {
			for (const ad of agentDirs) takeOrphanedControlRecovery(ad);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 25_000);

	it("plans non-first-fit legacy spill subset atomically and writes nothing when no subset clears overage (Round 67 M4)", () => {
		const dir = mkdtempSync(join(tmpdir(), "r67-m4-"));
		try {
			const clockNow = 49_000_000;
			const timers: TimerPort = {
				now: () => clockNow,
				setTimeout: () => ({ unref() {} }) as never,
				clearTimeout: () => {},
			};
			const today = new Date(clockNow).toISOString().slice(0, 10);
			const keyB = createHash("sha256").update("r67-m4-proj-b").digest("hex");
			const idB = {
				sessionId: "sess-r67-m4-b",
				sessionFile: "/virtual-r67-m4/b.jsonl",
				headerTimestamp: "2026-12-05T00:00:00.000Z",
				persisted: true as const,
			};
			const makeMeter = (file: string) =>
				new ContinuousChatSpendMeter(
					file,
					() => 50,
					timers,
					{
						own: () => ({ pid: 12, startTime: "1", hostname: "h" }),
						judge: () => "alive",
					},
					undefined,
					{
						read: () => ({ kind: "unresolved" }),
						acknowledge: () => {},
						cancelUndispatched: () => {
							throw new Error("EIO legacy cancel unavailable");
						},
						requestRecovery: () => ({ kind: "unknown" }),
					},
				);

			// Measure exact serialized size of a fresh spend state carrying incoming Project B's reserved circuit.
			const probeFile = join(dir, "spend-probe.json");
			makeMeter(probeFile).claim(keyB, idB, true);
			const probeBytes = readFileSync(probeFile).byteLength;

			// Build .cancels/__legacy__.json leaving exact requested free bytes below 65,536 MAX_SCOPE_PENDING_CANCEL_BYTES.
			const buildLegacySidecarPayload = (freeBytes: number) => {
				const entries = Array.from({ length: 16 }, (_, i) => ({
					token: `${String(i + 1).padStart(8, "0")}-0000-4000-8000-000000000000`,
					identity: {
						sessionId: `sess-r67-seed-${i}`,
						sessionFile: `/virtual-r67-m4/${"s".repeat(3865)}-${i}.jsonl`,
						headerTimestamp: "2026-12-05T00:00:00.000Z",
						persisted: true as const,
					},
				}));
				const base = JSON.stringify({ version: 1, entries });
				const adjust = 65_536 - freeBytes - Buffer.byteLength(base, "utf8");
				entries[15]!.identity.sessionFile = `/virtual-r67-m4/${"s".repeat(3865 + adjust)}-15.jsonl`;
				const exact = JSON.stringify({ version: 1, entries });
				expect(65_536 - Buffer.byteLength(exact, "utf8")).toBe(freeBytes);
				return exact;
			};

			const makeEntry = (hexDigit: string, targetBytes: number) => {
				const base = {
					token: `${hexDigit.repeat(8)}-1111-4111-8111-111111111111`,
					identity: {
						sessionId: `sess-r67-${hexDigit}`,
						sessionFile: "/virtual-r67-m4/x.jsonl",
						headerTimestamp: "2026-12-05T00:00:00.000Z",
						persisted: true as const,
					},
				};
				const pad = targetBytes - Buffer.byteLength(JSON.stringify(base), "utf8");
				base.identity.sessionFile = `/virtual-r67-m4/${"p".repeat(pad)}x.jsonl`;
				expect(Buffer.byteLength(JSON.stringify(base), "utf8")).toBe(targetBytes);
				return base;
			};
			const makeExactOverState = (overBytes: number, row0Bytes: number, row1Bytes: number) => {
				const row0 = makeEntry("a", row0Bytes);
				const row1 = makeEntry("b", row1Bytes);
				const fillers = Array.from({ length: 67 }, (_, i) =>
					makeEntry((0x20 + i).toString(16).slice(-1).repeat(1), 3_880),
				);
				// Ensure distinct UUID tokens for fillers so every entry has a valid unique token.
				for (let i = 0; i < fillers.length; i++) {
					fillers[i]!.token = `ff${String(i + 10).padStart(6, "0")}-1111-4111-8111-111111111111`;
				}
				const pendingCancels = [row0, row1, ...fillers];
				const withEmptyPending = Buffer.byteLength(
					JSON.stringify({
						schemaVersion: 3,
						day: today,
						usd: 0,
						archivedMeasuredUsd: 0,
						circuits: {},
						pendingCancels: [],
					}),
					"utf8",
				);
				const baseEmpty = Buffer.byteLength(
					JSON.stringify({ schemaVersion: 3, day: today, usd: 0, archivedMeasuredUsd: 0, circuits: {} }),
					"utf8",
				);
				const wrapperOverhead = withEmptyPending - baseEmpty;
				const currentListDelta = wrapperOverhead + Buffer.byteLength(JSON.stringify(pendingCancels), "utf8") - 2;
				// Total bytes with incoming circuit + 320B headroom = probeBytes + 320 + currentListDelta.
				const targetDelta = 262_144 + overBytes - (probeBytes + 320);
				let remainingAdjust = targetDelta - currentListDelta;
				for (let i = fillers.length - 1; i >= 0 && remainingAdjust !== 0; i--) {
					const step = remainingAdjust > 0 ? Math.min(remainingAdjust, 250) : Math.max(remainingAdjust, -250);
					const cur = fillers[i]!;
					const padLen = cur.identity.sessionFile.length - "/virtual-r67-m4/x.jsonl".length + step;
					cur.identity.sessionFile = `/virtual-r67-m4/${"f".repeat(padLen)}x.jsonl`;
					remainingAdjust -= step;
				}
				const finalDelta = wrapperOverhead + Buffer.byteLength(JSON.stringify(pendingCancels), "utf8") - 2;
				expect(probeBytes + 320 + finalDelta - 262_144).toBe(overBytes);
				const spendJson = JSON.stringify({
					schemaVersion: 3,
					day: today,
					usd: 0,
					archivedMeasuredUsd: 0,
					circuits: {},
					pendingCancels,
				});
				expect(Buffer.byteLength(spendJson, "utf8")).toBeLessThanOrEqual(262_144);
				return { row0, row1, spendJson };
			};

			// (a) Over by 400B: row0 (300B) fits 650B dest but leaves 100B over; row0+row1 exceeds 650B; row1 (500B) alone suffices -> spills ONLY row1!
			{
				const spendFile = join(dir, "spend-a.json");
				mkdirSync(`${spendFile}.cancels`, { recursive: true });
				writeFileSync(`${spendFile}.cancels/__legacy__.json`, buildLegacySidecarPayload(650));
				const setup = makeExactOverState(400, 300, 500);
				writeFileSync(spendFile, setup.spendJson);

				const tokB = makeMeter(spendFile).claim(keyB, idB, true);
				expect(tokB).toBeTypeOf("string");
				expect(readFileSync(spendFile).byteLength).toBeLessThanOrEqual(262_144);
				const afterSpend = JSON.parse(readFileSync(spendFile, "utf8")) as {
					pendingCancels?: Array<{ token: string }>;
				};
				expect(afterSpend.pendingCancels?.some((e) => e.token === setup.row0.token)).toBe(true);
				expect(afterSpend.pendingCancels?.some((e) => e.token === setup.row1.token)).toBe(false);
				const afterSidecar = JSON.parse(readFileSync(`${spendFile}.cancels/__legacy__.json`, "utf8")) as {
					entries: Array<{ token: string }>;
				};
				expect(afterSidecar.entries.some((e) => e.token === setup.row1.token)).toBe(true);
				expect(afterSidecar.entries.some((e) => e.token === setup.row0.token)).toBe(false);
			}

			// (b) Over by 450B with 350B dest free: NO subset fitting dest clears overage -> __legacy__.json untouched and claim refuses atomically.
			{
				const spendFile = join(dir, "spend-b.json");
				const sidecarFile = `${spendFile}.cancels/__legacy__.json`;
				const legacyUnreachableText = buildLegacySidecarPayload(350);
				mkdirSync(`${spendFile}.cancels`, { recursive: true });
				writeFileSync(sidecarFile, legacyUnreachableText);
				const setup = makeExactOverState(450, 300, 500);
				writeFileSync(spendFile, setup.spendJson);

				expect(() => makeMeter(spendFile).claim(keyB, idB, true)).toThrow(
					"Continuous-chat accounting state is full of active or held requests.",
				);
				expect(readFileSync(sidecarFile, "utf8")).toBe(legacyUnreachableText);
				const afterSpend = JSON.parse(readFileSync(spendFile, "utf8")) as {
					pendingCancels?: Array<{ token: string }>;
				};
				expect(afterSpend.pendingCancels?.some((e) => e.token === setup.row0.token)).toBe(true);
				expect(afterSpend.pendingCancels?.some((e) => e.token === setup.row1.token)).toBe(true);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reattaches autonomously after initial synchronous child watch-open EMFILE failure without manual sync (Round 67 Low 2)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r67-low2-"));
		const channelsDir = join(dir, "channels");
		const recoveryDir = join(dir, "recovery");
		mkdirSync(channelsDir, { recursive: true });
		mkdirSync(recoveryDir, { recursive: true });
		let changes = 0;
		const failures: string[] = [];
		const origWatchPath = fsWatch.fsWatchSeam.watchPath;
		let extraFailOnce = true;
		vi.spyOn(fsWatch.fsWatchSeam, "watchPath").mockImplementation((target, options, listener) => {
			if (target === recoveryDir && extraFailOnce) {
				extraFailOnce = false;
				throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
			}
			return origWatchPath(target, options, listener);
		});
		const watch = new JournalDirWatch({
			dir: () => channelsDir,
			extraDirs: () => [recoveryDir],
			onChange: () => {
				changes++;
			},
			onFailure: (reason) => failures.push(reason),
		});
		try {
			watch.sync(true);
			const internal = watch as unknown as {
				watcher: FSWatcher | undefined;
				extraWatchers: Map<string, { watcher: FSWatcher }>;
				extraNeedsCatchUp: Set<string>;
			};
			expect(internal.watcher).toBeDefined();
			expect(internal.extraWatchers.has(recoveryDir)).toBe(false);
			expect(internal.extraNeedsCatchUp.has(recoveryDir)).toBe(true);
			expect(failures).toHaveLength(1);
			expect(failures[0]).toContain("EMFILE");

			// Wait for autonomous 1s reattach timer without any manual sync(true) call.
			for (let i = 0; i < 35 && !internal.extraWatchers.has(recoveryDir); i++)
				await new Promise((r) => setTimeout(r, 80));
			expect(internal.extraWatchers.has(recoveryDir)).toBe(true);
			expect(internal.extraNeedsCatchUp.has(recoveryDir)).toBe(false);

			// Write sidecar with no intervening journal event -> reattached child watcher fires onChange().
			changes = 0;
			writeFileSync(join(recoveryDir, "telegram.json"), '{"version":1,"rollbacks":[],"replies":[]}\n');
			await new Promise((r) => setTimeout(r, 80));
			expect(changes).toBeGreaterThanOrEqual(1);
		} finally {
			watch.sync(false);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("retries active-session holder release against journal when sidecar remains unwritable and prevents stale holder CAS from clearing another process/generation (Round 68 M1 & M2)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r68-m12-"));
		const origUpdate = ChannelJournal.prototype.update;
		const agentDirs: string[] = [];
		try {
			const makeSetup = (sub: string) => {
				const agentDir = join(dir, sub, "agent");
				const cwd = join(dir, sub, "cwd");
				const channelsPath = join(agentDir, "channels");
				agentDirs.push(agentDir);
				mkdirSync(channelsPath, { recursive: true });
				mkdirSync(cwd, { recursive: true });
				writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
					mode: 0o600,
				});
				chmodSync(join(channelsPath, "telegram.token"), 0o600);
				const policies = resolveChannelPolicies([
					{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
				]);
				const resolvedTg = (() => {
					const r = policies.get("telegram")!;
					return r.kind === "policy" ? r.policy : undefined;
				})()!;
				return { agentDir, cwd, channelsPath, policies, resolvedTg };
			};

			// M1: Active-session release fails both sidecar and journal; restoring ONLY journal commits rollback in-journal before clearing holder even while sidecar fails.
			{
				const s = makeSetup("m1");
				const recoveryFile = join(s.channelsPath, "recovery", "telegram.json");
				const currentPolicies = new Map(s.policies);
				let clockNow = 55_000_000;
				const sent: string[] = [];
				let failSend = true;
				let inbound!: (ev: unknown) => Promise<void>;
				const makeTg = (capture: boolean) => {
					let polls = 0;
					const tg = createBuiltInChannelProvider("telegram", s.resolvedTg, {
						agentDir: s.agentDir,
						warn: () => {},
						fetch: async (url, init) => {
							if (String(url).endsWith("/getUpdates")) {
								polls += 1;
								if (polls === 1) {
									return new Response(JSON.stringify({ ok: true, result: [] }), {
										status: 200,
										headers: { "content-type": "application/json" },
									});
								}
								return new Promise<Response>((_res, rej) => {
									const sig = init?.signal;
									if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
									sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
										once: true,
									});
								});
							}
							const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
							sent.push(parsed.text ?? "");
							return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						},
					})!;
					if (capture) {
						const origStart = tg.start.bind(tg);
						tg.start = (onIn, report) => {
							inbound = onIn as (ev: unknown) => Promise<void>;
							return origStart(onIn, report);
						};
						const origSend = tg.send.bind(tg);
						tg.send = async (msg) => {
							if (failSend) throw new ChannelSendError("transient unsent r68 m1", "unsent");
							return origSend(msg);
						};
					}
					return tg;
				};
				const mgr1 = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m1", "sess-1")));
				const ownerMgr = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m1", "sess-owner")));
				const ctrl: OwnerChannelControl = {
					drafts: () => [],
					approve: () => "absent",
					deny: () => "absent",
					waiting: () => ({
						sessionId: mgr1.getSessionId(),
						cwd: s.cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const ownerDeliv = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: () => {},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrl,
				};
				const wakeMap = new Map<number, { cb: () => void; at: number }>();
				let nextTid = 1;
				const wakeTimers: TimerPort = {
					now: () => clockNow,
					setTimeout: (cb, ms) => {
						const id = nextTid++;
						wakeMap.set(id, { cb, at: clockNow + Math.max(0, ms) });
						return id as unknown as ReturnType<typeof setTimeout>;
					},
					clearTimeout: (h) => {
						wakeMap.delete(h as unknown as number);
					},
				};
				const sc1 = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgr1,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => currentPolicies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: ownerDeliv as never,
					ownerControl: () => ctrl,
					now: () => clockNow,
					wakeTimers,
				});
				sc1.registerChannel(makeTg(true));
				sc1.start();
				await new Promise((r) => setTimeout(r, 30));

				let blockJournal = true;
				const origWriteAtomic = controlRecoveryFs.writeFileAtomicSync;
				const spyWrite = vi.spyOn(controlRecoveryFs, "writeFileAtomicSync").mockImplementation((file, content) => {
					if (file === recoveryFile) throw Object.assign(new Error("EACCES sidecar r68 m1"), { code: "EACCES" });
					return origWriteAtomic(file, content);
				});
				const spyErr = vi.spyOn(ChannelJournal.prototype, "update").mockImplementation(function (
					this: ChannelJournal,
					nowArg: number | (() => number),
					fn: (state: ChannelJournalState, lockedNow: number) => unknown,
				) {
					const st = new Error().stack ?? "";
					if (
						blockJournal &&
						(st.includes("applyPendingControlRollback") ||
							st.includes("flushPendingControlRollbacks") ||
							st.includes("releaseHold") ||
							st.includes("releaseChannelHold"))
					) {
						throw new Error("EIO journal r68 m1");
					}
					return origUpdate.call(this, nowArg, fn);
				});
				await inbound({
					conversationKey: "conv-r68-m1",
					text: "status",
					eventId: "ev-r68-m1",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (
					let i = 0;
					i < 30 &&
					(sc1 as unknown as { pendingControlRollbacks: Map<string, unknown> }).pendingControlRollbacks.size < 1;
					i++
				)
					await new Promise((r) => setTimeout(r, 20));

				// Active-session policy removal triggers releaseHold while sc1.started === true and BOTH sidecar & journal fail.
				currentPolicies.delete("telegram");
				sc1.reload();
				await new Promise((r) => setTimeout(r, 20));
				expect(existsSync(recoveryFile)).toBe(false);
				expect(
					(sc1 as unknown as { pendingControlRollbacks: Map<string, unknown> }).pendingControlRollbacks.size,
				).toBe(1);
				const blockedState = new ChannelJournal(s.agentDir, "telegram").read().result;
				expect(blockedState.holder?.sessionId).toBe(mgr1.getSessionId());
				expect(blockedState.pendingControls?.[0]?.replyState).toBe("sending");

				// Restore ONLY telegram.json while sidecar STILL fails -> schedulePendingHolderRelease commits rollback before clearing holder & sc1's map.
				blockJournal = false;
				spyErr.mockRestore();
				for (
					let i = 0;
					i < 40 && new ChannelJournal(s.agentDir, "telegram").read().result.holder !== undefined;
					i++
				)
					await new Promise((r) => setTimeout(r, 80));
				expect(existsSync(recoveryFile)).toBe(false);
				expect(
					(sc1 as unknown as { pendingControlRollbacks: Map<string, unknown> }).pendingControlRollbacks.size,
				).toBe(0);
				const committedState = new ChannelJournal(s.agentDir, "telegram").read().result;
				expect(committedState.holder).toBeUndefined();
				expect(committedState.pendingControls?.[0]?.replyState).toBe("pending");
				expect(committedState.pendingControls?.[0]?.replyRetryAt).toBeDefined();
				spyWrite.mockRestore();

				// Successor acquires custody, advances wake past replyRetryAt, and delivers once cleanly.
				failSend = false;
				const mgr2 = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m1", "sess-2")));
				const sc2 = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgr2,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: ownerDeliv as never,
					ownerControl: () => ctrl,
					now: () => clockNow,
					wakeTimers,
				});
				sc2.registerChannel(makeTg(false));
				sc2.start();
				await new Promise((r) => setTimeout(r, 30));
				for (let step = 0; step < 5 && wakeMap.size > 0 && sent.length < 1; step++) {
					const w = [...wakeMap.entries()].sort((a, b) => a[1].at - b[1].at)[0]!;
					wakeMap.delete(w[0]);
					clockNow = Math.max(clockNow, w[1].at);
					w[1].cb();
					await new Promise((r) => setTimeout(r, 30));
				}
				for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 80));
				expect(sent).toHaveLength(1);
				expect(new ChannelJournal(s.agentDir, "telegram").read().result.pendingControls).toBeUndefined();
				await sc1.stop();
				await sc2.stop();
			}

			// M2: Old process's pending CAS release timer does NOT clear a new process/generation holding the same persisted sessionId.
			{
				const s = makeSetup("m2");
				const recoveryFile = join(s.channelsPath, "recovery", "telegram.json");
				const clockNow = 56_000_000;
				const sent: string[] = [];
				let inbound!: (ev: unknown) => Promise<void>;
				const tg = createBuiltInChannelProvider("telegram", s.resolvedTg, {
					agentDir: s.agentDir,
					warn: () => {},
					fetch: async (url, init) => {
						if (String(url).endsWith("/getUpdates")) {
							return new Promise<Response>((_res, rej) => {
								const sig = init?.signal;
								if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
								sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
									once: true,
								});
							});
						}
						const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
						sent.push(parsed.text ?? "");
						return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					},
				})!;
				const origStart = tg.start.bind(tg);
				tg.start = (onIn, report) => {
					inbound = onIn as (ev: unknown) => Promise<void>;
					return origStart(onIn, report);
				};
				tg.send = async () => {
					throw new ChannelSendError("transient unsent r68 m2", "unsent");
				};

				const mgr1 = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m2", "sess-shared")));
				const sharedSid = mgr1.getSessionId();
				const ownerMgr = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m2", "sess-owner")));
				const ctrl: OwnerChannelControl = {
					drafts: () => [],
					approve: () => "absent",
					deny: () => "absent",
					waiting: () => ({
						sessionId: sharedSid,
						cwd: s.cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const ownerDeliv = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: () => {},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrl,
				};
				const sc1 = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgr1,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: ownerDeliv as never,
					ownerControl: () => ctrl,
					now: () => clockNow,
					wakeTimers: {
						now: () => clockNow,
						setTimeout: () => ({ unref() {} }) as never,
						clearTimeout: () => {},
					},
				});
				sc1.registerChannel(tg);
				sc1.start();
				await new Promise((r) => setTimeout(r, 30));

				let blockSidecar = true;
				const origWriteAtomic = controlRecoveryFs.writeFileAtomicSync;
				const spyWrite = vi.spyOn(controlRecoveryFs, "writeFileAtomicSync").mockImplementation((file, content) => {
					if (file === recoveryFile && blockSidecar)
						throw Object.assign(new Error("EACCES r68 m2"), { code: "EACCES" });
					return origWriteAtomic(file, content);
				});
				const spyErr = vi.spyOn(ChannelJournal.prototype, "update").mockImplementation(function (
					this: ChannelJournal,
					nowArg: number | (() => number),
					fn: (state: ChannelJournalState, lockedNow: number) => unknown,
				) {
					const st = new Error().stack ?? "";
					if (
						st.includes("applyPendingControlRollback") ||
						st.includes("flushPendingControlRollbacks") ||
						st.includes("releaseHold") ||
						st.includes("releaseChannelHold")
					) {
						throw new Error("EIO r68 m2");
					}
					return origUpdate.call(this, nowArg, fn);
				});
				await inbound({
					conversationKey: "conv-r68-m2",
					text: "status",
					eventId: "ev-r68-m2",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (
					let i = 0;
					i < 30 &&
					(sc1 as unknown as { pendingControlRollbacks: Map<string, unknown> }).pendingControlRollbacks.size < 1;
					i++
				)
					await new Promise((r) => setTimeout(r, 20));
				await sc1.stop();
				spyErr.mockRestore();

				const holderAfterStop = new ChannelJournal(s.agentDir, "telegram").read().result.holder;
				expect(holderAfterStop?.sessionId).toBe(sharedSid);
				expect(holderAfterStop?.pid).toBe(process.pid);
				expect(holderAfterStop?.gen).toBeTypeOf("string");

				// Simulate a different process resuming the exact same sharedSid with another pid and generation.
				const newHolder = { sessionId: sharedSid, pid: process.pid + 12345, gen: "other-proc-gen" };
				new ChannelJournal(s.agentDir, "telegram").update(clockNow + 10, (state) => {
					state.holder = newHolder;
				});

				// Restore storage and let sc1's retry timers fire -> sidecar publishes, and newHolder remains untouched!
				blockSidecar = false;
				spyWrite.mockRestore();
				for (let i = 0; i < 35 && !existsSync(recoveryFile); i++) await new Promise((r) => setTimeout(r, 80));
				await new Promise((r) => setTimeout(r, 150));
				expect(existsSync(recoveryFile)).toBe(true);
				expect(new ChannelJournal(s.agentDir, "telegram").read().result.holder).toEqual(newHolder);
				expect(takeOrphanedControlRecovery(s.agentDir)).toBeUndefined();
			}
		} finally {
			for (const ad of agentDirs) takeOrphanedControlRecovery(ad);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("clears abandoned away fences on shutdown, keeps local-session liveness during deferred provider.stop(), and wakes on foreign producer PID death (Round 68 M3)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r68-m3-"));
		const origUpdate = ChannelJournal.prototype.update;
		const agentDirs: string[] = [];
		const children: ReturnType<typeof spawn>[] = [];
		try {
			const makeSetup = (sub: string) => {
				const agentDir = join(dir, sub, "agent");
				const cwd = join(dir, sub, "cwd");
				const channelsPath = join(agentDir, "channels");
				agentDirs.push(agentDir);
				mkdirSync(channelsPath, { recursive: true });
				mkdirSync(cwd, { recursive: true });
				writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
					mode: 0o600,
				});
				chmodSync(join(channelsPath, "telegram.token"), 0o600);
				const policies = resolveChannelPolicies([
					{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
				]);
				const resolvedTg = (() => {
					const r = policies.get("telegram")!;
					return r.kind === "policy" ? r.policy : undefined;
				})()!;
				return { agentDir, cwd, channelsPath, policies, resolvedTg };
			};

			const makeTgFactory = (s: ReturnType<typeof makeSetup>, sent: string[]) => {
				let inbound!: (ev: unknown) => Promise<void>;
				const create = (capture: boolean) => {
					let polls = 0;
					const tg = createBuiltInChannelProvider("telegram", s.resolvedTg, {
						agentDir: s.agentDir,
						warn: () => {},
						fetch: async (url, init) => {
							if (String(url).endsWith("/getUpdates")) {
								polls += 1;
								if (polls === 1) {
									return new Response(JSON.stringify({ ok: true, result: [] }), {
										status: 200,
										headers: { "content-type": "application/json" },
									});
								}
								return new Promise<Response>((_res, rej) => {
									const sig = init?.signal;
									if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
									sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
										once: true,
									});
								});
							}
							const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
							sent.push(parsed.text ?? "");
							return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						},
					})!;
					if (capture) {
						const origStart = tg.start.bind(tg);
						tg.start = (onIn, report) => {
							inbound = onIn as (ev: unknown) => Promise<void>;
							return origStart(onIn, report);
						};
					}
					return tg;
				};
				return { create, getInbound: () => inbound };
			};

			// M3(a): Dropped/unanswered approval during away shutdown clears replyPendingBy while daemon PID stays alive so successor can evaluate immediately.
			{
				const s = makeSetup("m3a");
				let clockNow = 57_000_000;
				const sent: string[] = [];
				const tgFactory = makeTgFactory(s, sent);
				const mgrAway = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m3a", "away")));
				const mgrFg = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m3a", "fg")));
				const ownerMgr = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m3a", "owner")));
				const draftId = "draft-68a0000000000001";
				let awayShuttingDown = false;
				let commitAway: ((committed: boolean) => void) | undefined;
				let draft: OwnerDraftView | undefined = {
					id: draftId,
					classes: [],
					toolName: "bash",
					rendering: "pwd",
					state: "pending",
					preparedAt: new Date(clockNow - 1_000).toISOString(),
					origin: ownerChannelTurnOrigin({ channel: "telegram", ref: "b-r68-m3a" }),
				};
				const ctrlAway: OwnerChannelControl = {
					drafts: () => (draft ? [draft] : []),
					approve: (id) => {
						if (draft && draft.id === id && draft.state === "pending") {
							draft = { ...draft, state: "approved" };
							return "approved";
						}
						return "absent";
					},
					deny: () => "absent",
					waiting: () => ({
						sessionId: mgrAway.getSessionId(),
						cwd: s.cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const delivAway = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: (
						_t: string,
						_o: OwnerChannelOrigin,
						_l: () => boolean,
						accept: (a: boolean) => void,
						_r: string | undefined,
						onCommitted?: (c: boolean) => void,
					) => {
						commitAway = onCommitted;
						accept(true);
					},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrlAway,
				};
				const tgAway = tgFactory.create(true);
				new ChannelJournal(s.agentDir, "telegram").update(clockNow - 2_000, (state) => {
					state.batches.push({
						id: "b-r68-m3a",
						sessionId: mgrAway.getSessionId(),
						pid: process.pid,
						conversationKey: "conv-r68-m3a",
						address: "12345",
						eventDigests: ["d-r68-m3a-seed"],
						allowlisted: true,
						acceptedAt: clockNow - 2_000,
						state: "replied",
						away: true,
						owner: true,
						senderDigest: ownerSenderDigest("telegram", "1001", tgAway)!,
					});
				});
				const wakeTimers: TimerPort = {
					now: () => clockNow,
					setTimeout: () => ({ unref() {} }) as never,
					clearTimeout: () => {},
				};
				const awaySc = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrAway,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					away: {
						capReason: () => undefined,
						isShuttingDown: () => awayShuttingDown,
						settleClosed: () => {},
						hasUnmeteredQuota: () => false,
					} as never,
					ownerDelivery: delivAway as never,
					ownerControl: () => ctrlAway,
					now: () => clockNow,
					wakeTimers,
				});
				awaySc.registerChannel(tgAway);
				awaySc.start();
				await new Promise((r) => setTimeout(r, 30));

				await tgFactory.getInbound()({
					conversationKey: "conv-r68-m3a",
					text: "status",
					eventId: "ev-r68-m3a-status",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && sent.length < 2; i++) await new Promise((r) => setTimeout(r, 80));
				for (
					let i = 0;
					i < 30 && (new ChannelJournal(s.agentDir, "telegram").read().result.pendingControls?.length ?? 0) > 0;
					i++
				)
					await new Promise((r) => setTimeout(r, 40));
				sent.length = 0;
				clockNow += 2_000;

				await tgFactory.getInbound()({
					conversationKey: "conv-r68-m3a",
					text: `approve ${draftId}`,
					eventId: "ev-r68-m3a-approve",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && !commitAway; i++) await new Promise((r) => setTimeout(r, 40));
				expect(
					new ChannelJournal(s.agentDir, "telegram").read().result.pendingControls?.[0]?.replyPendingBy?.sessionId,
				).toBe(mgrAway.getSessionId());

				// Approval drops during away shutdown while daemon PID (process.pid) remains alive -> fence cleared!
				awayShuttingDown = true;
				commitAway!(false);
				await new Promise((r) => setTimeout(r, 20));
				expect(
					new ChannelJournal(s.agentDir, "telegram").read().result.pendingControls?.[0]?.replyPendingBy,
				).toBeUndefined();
				await awaySc.stop();
				if (draft) draft = { ...draft, state: "pending" };

				let fgApproveCalls = 0;
				const ctrlFg: OwnerChannelControl = {
					...ctrlAway,
					approve: () => {
						fgApproveCalls++;
						return "absent";
					},
				};
				const fgSc = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrFg,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: { ...delivAway, control: () => ctrlFg } as never,
					ownerControl: () => ctrlFg,
					now: () => clockNow,
					wakeTimers,
				});
				fgSc.registerChannel(tgFactory.create(false));
				fgSc.start();
				for (let i = 0; i < 30 && fgApproveCalls < 1; i++) await new Promise((r) => setTimeout(r, 60));
				expect(fgApproveCalls).toBe(1);
				await fgSc.stop();
			}

			// M3(b): Same-process away stop() awaiting deferred provider.stop() keeps local-session liveness active until handoff finishes.
			{
				const s = makeSetup("m3b");
				const recoveryFile = join(s.channelsPath, "recovery", "telegram.json");
				let clockNow = 58_000_000;
				const sent: string[] = [];
				const tgFactory = makeTgFactory(s, sent);
				const mgrAway = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m3b", "away")));
				const mgrFg = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m3b", "fg")));
				const ownerMgr = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m3b", "owner")));
				const draftId = "draft-68b0000000000001";
				const approvedReply = `Approved draft ${draftId}; a turn performs it now.`;
				let commitAway: ((committed: boolean) => void) | undefined;
				let draft: OwnerDraftView | undefined = {
					id: draftId,
					classes: [],
					toolName: "bash",
					rendering: "pwd",
					state: "pending",
					preparedAt: new Date(clockNow - 1_000).toISOString(),
					origin: ownerChannelTurnOrigin({ channel: "telegram", ref: "b-r68-m3b" }),
				};
				const ctrlAway: OwnerChannelControl = {
					drafts: () => (draft ? [draft] : []),
					approve: (id) => {
						if (draft && draft.id === id && draft.state === "pending") {
							draft = { ...draft, state: "approved" };
							return "approved";
						}
						return "absent";
					},
					deny: () => "absent",
					waiting: () => ({
						sessionId: mgrAway.getSessionId(),
						cwd: s.cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const delivAway = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: (
						_t: string,
						_o: OwnerChannelOrigin,
						_l: () => boolean,
						accept: (a: boolean) => void,
						_r: string | undefined,
						onCommitted?: (c: boolean) => void,
					) => {
						commitAway = onCommitted;
						accept(true);
					},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrlAway,
				};
				const tgAway = tgFactory.create(true);
				new ChannelJournal(s.agentDir, "telegram").update(clockNow - 2_000, (state) => {
					state.batches.push({
						id: "b-r68-m3b",
						sessionId: mgrAway.getSessionId(),
						pid: process.pid,
						conversationKey: "conv-r68-m3b",
						address: "12345",
						eventDigests: ["d-r68-m3b-seed"],
						allowlisted: true,
						acceptedAt: clockNow - 2_000,
						state: "replied",
						away: true,
						owner: true,
						senderDigest: ownerSenderDigest("telegram", "1001", tgAway)!,
					});
				});
				const wakeTimers: TimerPort = {
					now: () => clockNow,
					setTimeout: () => ({ unref() {} }) as never,
					clearTimeout: () => {},
				};
				const awaySc = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrAway,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					away: {
						capReason: () => undefined,
						isShuttingDown: () => false,
						settleClosed: () => {},
						hasUnmeteredQuota: () => false,
					} as never,
					ownerDelivery: delivAway as never,
					ownerControl: () => ctrlAway,
					now: () => clockNow,
					wakeTimers,
				});
				awaySc.registerChannel(tgAway);
				awaySc.start();
				await new Promise((r) => setTimeout(r, 30));

				await tgFactory.getInbound()({
					conversationKey: "conv-r68-m3b",
					text: "status",
					eventId: "ev-r68-m3b-status",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && sent.length < 2; i++) await new Promise((r) => setTimeout(r, 80));
				for (
					let i = 0;
					i < 30 && (new ChannelJournal(s.agentDir, "telegram").read().result.pendingControls?.length ?? 0) > 0;
					i++
				)
					await new Promise((r) => setTimeout(r, 40));
				sent.length = 0;
				clockNow += 2_000;

				await tgFactory.getInbound()({
					conversationKey: "conv-r68-m3b",
					text: `approve ${draftId}`,
					eventId: "ev-r68-m3b-approve",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && !commitAway; i++) await new Promise((r) => setTimeout(r, 40));

				new ChannelJournal(s.agentDir, "telegram").update(clockNow + 10, (state) => {
					for (const b of state.batches) if (b.approval === draftId) b.state = "replied";
				});
				let blockSidecar = true;
				let blockReplyWrite = true;
				const origWriteAtomic = controlRecoveryFs.writeFileAtomicSync;
				const spyWrite = vi.spyOn(controlRecoveryFs, "writeFileAtomicSync").mockImplementation((file, content) => {
					if (file === recoveryFile && blockSidecar)
						throw Object.assign(new Error("EACCES r68 m3b"), { code: "EACCES" });
					return origWriteAtomic(file, content);
				});
				const spyReply = vi.spyOn(ChannelJournal.prototype, "update").mockImplementation(function (
					this: ChannelJournal,
					nowArg: number | (() => number),
					fn: (state: ChannelJournalState, lockedNow: number) => unknown,
				) {
					const st = new Error().stack ?? "";
					if (
						blockReplyWrite &&
						(st.includes("recordControlDecisionReply") || st.includes("flushPendingDecisionReplies"))
					) {
						throw new Error("EIO r68 m3b");
					}
					return origUpdate.call(this, nowArg, fn);
				});
				commitAway!(true);
				await new Promise((r) => setTimeout(r, 30));

				// Hold provider.stop() open while foreground preempts away custody in the same process.
				let releaseProviderStop!: () => void;
				const providerStopGate = new Promise<void>((r) => {
					releaseProviderStop = r;
				});
				const origTgStop = tgAway.stop.bind(tgAway);
				tgAway.stop = async () => {
					await providerStopGate;
					await origTgStop();
				};
				const stopPromise = awaySc.stop();
				await new Promise((r) => setTimeout(r, 20));

				let fgApproveCalls = 0;
				const ctrlFg: OwnerChannelControl = {
					...ctrlAway,
					approve: () => {
						fgApproveCalls++;
						return "absent";
					},
				};
				const fgSc = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrFg,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: { ...delivAway, control: () => ctrlFg } as never,
					ownerControl: () => ctrlFg,
					now: () => clockNow,
					wakeTimers,
				});
				fgSc.registerChannel(tgFactory.create(false));
				fgSc.start();
				for (
					let i = 0;
					i < 30 &&
					new ChannelJournal(s.agentDir, "telegram").read().result.holder?.sessionId !== mgrFg.getSessionId();
					i++
				)
					await new Promise((r) => setTimeout(r, 20));

				// Even while awaySc.stop() is mid-await inside provider.stop(), replyPendingBy stays fenced!
				expect(fgApproveCalls).toBe(0);
				expect(sent).toHaveLength(0);

				// Let awaySc.stop() finish handoff/sidecar publish, then wake fgSc to deliver once cleanly.
				blockSidecar = false;
				blockReplyWrite = false;
				spyReply.mockRestore();
				spyWrite.mockRestore();
				releaseProviderStop();
				await stopPromise;
				await (fgSc as unknown as { work(): Promise<void> }).work();
				for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 80));
				expect(sent).toEqual([approvedReply]);
				expect(fgApproveCalls).toBe(0);
				await fgSc.stop();
			}

			// M3(c): Silent foreign producer PID exit lifts fence via bounded 15,000ms liveness wake.
			{
				const s = makeSetup("m3c");
				let clockNow = 59_000_000;
				const sent: string[] = [];
				const tgFactory = makeTgFactory(s, sent);
				const tg = tgFactory.create(false);
				const mgrFg = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m3c", "fg")));
				const ownerMgr = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m3c", "owner")));
				const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
				children.push(child);
				const liveChildPid = child.pid!;
				const draftId = "draft-68c0000000000001";
				const senderDigest = ownerSenderDigest("telegram", "1001", tg)!;
				let fgDraftsCalls = 0;
				const ctrlFg: OwnerChannelControl = {
					drafts: () => {
						fgDraftsCalls++;
						return [];
					},
					approve: () => "absent",
					deny: () => "absent",
					waiting: () => ({
						sessionId: mgrFg.getSessionId(),
						cwd: s.cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const delivFg = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: () => {},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrlFg,
				};
				new ChannelJournal(s.agentDir, "telegram").update(clockNow, (state) => {
					state.batches.push({
						id: "b-r68-m3c",
						sessionId: mgrFg.getSessionId(),
						pid: process.pid,
						conversationKey: "conv-r68-m3c",
						address: "12345",
						eventDigests: ["d-r68-m3c-seed"],
						allowlisted: true,
						acceptedAt: clockNow - 2_000,
						state: "replied",
						owner: true,
						senderDigest,
					});
					state.pendingControls = [
						{
							event: {
								conversationKey: "conv-r68-m3c",
								text: `approve ${draftId}`,
								eventId: "ev-r68-m3c-approve",
								senderId: "1001",
								senderLabel: "owner",
								verified: true,
								address: "12345",
								kind: "message",
								receivedAt: clockNow,
								privateChat: true,
								forwarded: false,
							},
							eventDigest: "d-r68-m3c-approve",
							senderDigest,
							control: { kind: "approve", draftId },
							admittedAt: clockNow,
							ownerSessionId: ownerMgr.getSessionId(),
							replyPendingBy: { sessionId: "foreign-proc-sid", pid: liveChildPid, at: clockNow },
						},
					];
				});
				const wakeMap = new Map<number, { cb: () => void; at: number }>();
				let nextTid = 1;
				const wakeTimers: TimerPort = {
					now: () => clockNow,
					setTimeout: (cb, ms) => {
						const id = nextTid++;
						wakeMap.set(id, { cb, at: clockNow + Math.max(0, ms) });
						return id as unknown as ReturnType<typeof setTimeout>;
					},
					clearTimeout: (h) => {
						wakeMap.delete(h as unknown as number);
					},
				};
				const fgSc = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrFg,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: delivFg as never,
					ownerControl: () => ctrlFg,
					now: () => clockNow,
					wakeTimers,
				});
				fgSc.registerChannel(tg);
				fgSc.start();
				for (let i = 0; i < 30 && wakeMap.size < 1; i++) await new Promise((r) => setTimeout(r, 20));
				expect(fgDraftsCalls).toBe(0);
				expect(sent).toHaveLength(0);
				const livenessWake = [...wakeMap.entries()].sort((a, b) => a[1].at - b[1].at)[0]!;
				expect(livenessWake[1].at).toBeLessThanOrEqual(clockNow + 15_000);

				// Foreign producer exits silently; firing bounded liveness wake lifts fence and executes control.
				child.kill("SIGKILL");
				await once(child, "exit");
				wakeMap.delete(livenessWake[0]);
				clockNow = livenessWake[1].at;
				livenessWake[1].cb();
				for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 60));
				expect(fgDraftsCalls).toBeGreaterThanOrEqual(1);
				expect(sent).toEqual([`No held action ${draftId}.`]);
				expect(new ChannelJournal(s.agentDir, "telegram").read().result.pendingControls).toBeUndefined();
				await fgSc.stop();
			}
		} finally {
			for (const c of children) {
				try {
					if (c.exitCode === null) c.kill("SIGKILL");
				} catch {}
			}
			for (const ad of agentDirs) takeOrphanedControlRecovery(ad);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 25_000);

	it("uses exact sparse reachable-sum DP to bypass unfillable 499B prefix across 50 equal 200B rows without DFS cutoff (Round 68 M4)", () => {
		const dir = mkdtempSync(join(tmpdir(), "r68-m4-"));
		try {
			const clockNow = 60_000_000;
			const timers: TimerPort = {
				now: () => clockNow,
				setTimeout: () => ({ unref() {} }) as never,
				clearTimeout: () => {},
			};
			const today = new Date(clockNow).toISOString().slice(0, 10);
			const keyB = createHash("sha256").update("r68-m4-proj-b").digest("hex");
			const idB = {
				sessionId: "sess-r68-m4-b",
				sessionFile: `/virtual-r68-m4/${"b".repeat(1_520)}.jsonl`,
				headerTimestamp: "2026-12-05T00:00:00.000Z",
				persisted: true as const,
			};
			const makeMeter = (file: string) =>
				new ContinuousChatSpendMeter(
					file,
					() => 50,
					timers,
					{
						own: () => ({ pid: 12, startTime: "1", hostname: "h" }),
						judge: () => "alive",
					},
					undefined,
					{
						read: () => ({ kind: "unresolved" }),
						acknowledge: () => {},
						cancelUndispatched: () => {
							throw new Error("EIO legacy cancel unavailable");
						},
						requestRecovery: () => ({ kind: "unknown" }),
					},
				);

			const probeFile = join(dir, "spend-probe.json");
			makeMeter(probeFile).claim(keyB, idB, true);
			const probeBytes = readFileSync(probeFile).byteLength;

			// .cancels/__legacy__.json: 16 entries leaving 1,800 bytes free below 65,536 MAX_SCOPE_PENDING_CANCEL_BYTES.
			const legacyEntries = Array.from({ length: 16 }, (_, i) => ({
				token: `${String(i + 1).padStart(8, "0")}-0000-4000-8000-000000000000`,
				identity: {
					sessionId: `sess-r68-seed-${i}`,
					sessionFile: `/virtual-r68-m4/${"s".repeat(3865)}-${i}.jsonl`,
					headerTimestamp: "2026-12-05T00:00:00.000Z",
					persisted: true as const,
				},
			}));
			const baseLegacy = JSON.stringify({ version: 1, entries: legacyEntries });
			const adjustLegacy = 65_536 - 1_800 - Buffer.byteLength(baseLegacy, "utf8");
			legacyEntries[15]!.identity.sessionFile = `/virtual-r68-m4/${"s".repeat(3865 + adjustLegacy)}-15.jsonl`;
			const legacyText = JSON.stringify({ version: 1, entries: legacyEntries });
			expect(65_536 - Buffer.byteLength(legacyText, "utf8")).toBe(1_800);

			const makeSizedRow = (token: string, sid: string, itemBytesWithComma: number) => {
				const entry = {
					token,
					identity: {
						sessionId: sid,
						sessionFile: "/virtual-r68-m4/x.jsonl",
						headerTimestamp: "2026-12-05T00:00:00.000Z",
						persisted: true as const,
					},
				};
				const pad = itemBytesWithComma - 1 - Buffer.byteLength(JSON.stringify(entry), "utf8");
				entry.identity.sessionFile = `/virtual-r68-m4/${"p".repeat(pad)}x.jsonl`;
				expect(Buffer.byteLength(JSON.stringify(entry), "utf8") + 1).toBe(itemBytesWithComma);
				return entry;
			};

			// 1 leading 499B row + 50 equal 200B rows + large 3,880B unspillable fillers; 9 * 200 = 1,800 clears overage!
			const row499 = makeSizedRow("aaaaaaaa-1111-4111-8111-111111111111", "sess-r68-499", 499);
			const smallRows = Array.from({ length: 50 }, (_, i) =>
				makeSizedRow(`cc${String(i + 10).padStart(6, "0")}-1111-4111-8111-111111111111`, `sess-r68-s-${i}`, 200),
			);
			const fillers = Array.from({ length: 65 }, (_, i) =>
				makeSizedRow(`dd${String(i + 10).padStart(6, "0")}-1111-4111-8111-111111111111`, `sess-r68-f-${i}`, 3_880),
			);
			const pendingCancels = [row499, ...smallRows, ...fillers];
			const withEmptyPending = Buffer.byteLength(
				JSON.stringify({
					schemaVersion: 3,
					day: today,
					usd: 0,
					archivedMeasuredUsd: 0,
					circuits: {},
					pendingCancels: [],
				}),
				"utf8",
			);
			const baseEmpty = Buffer.byteLength(
				JSON.stringify({ schemaVersion: 3, day: today, usd: 0, archivedMeasuredUsd: 0, circuits: {} }),
				"utf8",
			);
			const wrapperOverhead = withEmptyPending - baseEmpty;
			const currentListDelta = wrapperOverhead + Buffer.byteLength(JSON.stringify(pendingCancels), "utf8") - 2;
			const targetDelta = 262_144 + 1_800 - (probeBytes + 320);
			let remainingAdjust = targetDelta - currentListDelta;
			for (let i = fillers.length - 1; i >= 0 && remainingAdjust !== 0; i--) {
				const step = remainingAdjust > 0 ? Math.min(remainingAdjust, 250) : Math.max(remainingAdjust, -250);
				const cur = fillers[i]!;
				const padLen = cur.identity.sessionFile.length - "/virtual-r68-m4/x.jsonl".length + step;
				cur.identity.sessionFile = `/virtual-r68-m4/${"f".repeat(padLen)}x.jsonl`;
				remainingAdjust -= step;
			}
			const finalDelta = wrapperOverhead + Buffer.byteLength(JSON.stringify(pendingCancels), "utf8") - 2;
			expect(probeBytes + 320 + finalDelta - 262_144).toBe(1_800);
			const spendJson = JSON.stringify({
				schemaVersion: 3,
				day: today,
				usd: 0,
				archivedMeasuredUsd: 0,
				circuits: {},
				pendingCancels,
			});
			expect(Buffer.byteLength(spendJson, "utf8")).toBeLessThanOrEqual(262_144);

			const spendFile = join(dir, "spend-dp.json");
			mkdirSync(`${spendFile}.cancels`, { recursive: true });
			writeFileSync(`${spendFile}.cancels/__legacy__.json`, legacyText);
			writeFileSync(spendFile, spendJson);

			const tokB = makeMeter(spendFile).claim(keyB, idB, true);
			expect(tokB).toBeTypeOf("string");
			expect(readFileSync(spendFile).byteLength).toBeLessThanOrEqual(262_144);
			expect(readFileSync(`${spendFile}.cancels/__legacy__.json`).byteLength).toBeLessThanOrEqual(65_536);

			const afterSpend = JSON.parse(readFileSync(spendFile, "utf8")) as {
				pendingCancels: Array<{ token: string }>;
			};
			expect(afterSpend.pendingCancels.some((e) => e.token === row499.token)).toBe(true);
			const afterSidecar = JSON.parse(readFileSync(`${spendFile}.cancels/__legacy__.json`, "utf8")) as {
				entries: Array<{ token: string }>;
			};
			const spilledTokens = new Set(afterSidecar.entries.map((e) => e.token));
			expect(spilledTokens.has(row499.token)).toBe(false);
			const spilledSmallCount = smallRows.filter((r) => spilledTokens.has(r.token)).length;
			expect(spilledSmallCount).toBe(9);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("fires catch-up immediately on primary watch recovery even while optional recovery dir still fails EACCES (Round 68 Low 1)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r68-low1-"));
		const channelsDir = join(dir, "channels");
		const recoveryDir = join(dir, "recovery");
		mkdirSync(channelsDir, { recursive: true });
		mkdirSync(recoveryDir, { recursive: true });
		let changes = 0;
		const failures: string[] = [];
		const origWatchPath = fsWatch.fsWatchSeam.watchPath;
		let blockPrimary = true;
		let blockExtra = true;
		vi.spyOn(fsWatch.fsWatchSeam, "watchPath").mockImplementation((target, options, listener) => {
			if (target === channelsDir && blockPrimary) {
				throw Object.assign(new Error("EMFILE primary open"), { code: "EMFILE" });
			}
			if (target === recoveryDir && blockExtra) {
				throw Object.assign(new Error("EACCES optional open"), { code: "EACCES" });
			}
			return origWatchPath(target, options, listener);
		});
		const watch = new JournalDirWatch({
			dir: () => channelsDir,
			extraDirs: () => [recoveryDir],
			onChange: () => {
				changes++;
			},
			onFailure: (reason) => failures.push(reason),
		});
		try {
			watch.sync(true);
			const internal = watch as unknown as {
				watcher: FSWatcher | undefined;
				extraWatchers: Map<string, { watcher: FSWatcher }>;
				primaryNeedsCatchUp: boolean;
				extraNeedsCatchUp: Set<string>;
			};
			expect(internal.watcher).toBeUndefined();
			expect(internal.primaryNeedsCatchUp).toBe(true);
			expect(internal.extraNeedsCatchUp.has(recoveryDir)).toBe(true);

			// Journal update lands during outage; allow ONLY primary to reopen while recoveryDir STILL throws EACCES.
			writeFileSync(join(channelsDir, "telegram.json"), '{"batches":[],"drafts":[],"gaps":[],"onboarding":[]}\n');
			blockPrimary = false;
			for (let i = 0; i < 35 && internal.watcher === undefined; i++) await new Promise((r) => setTimeout(r, 80));
			await new Promise((r) => setTimeout(r, 30));
			expect(internal.watcher).toBeDefined();
			expect(internal.primaryNeedsCatchUp).toBe(false);
			expect(internal.extraWatchers.has(recoveryDir)).toBe(false);
			expect(internal.extraNeedsCatchUp.has(recoveryDir)).toBe(true);
			expect(changes).toBeGreaterThanOrEqual(1);

			// Sidecar arrives while recoveryDir still fails; once recoveryDir recovers, a second catch-up notification fires.
			changes = 0;
			writeFileSync(join(recoveryDir, "telegram.json"), '{"version":1,"rollbacks":[],"replies":[]}\n');
			blockExtra = false;
			for (let i = 0; i < 35 && !internal.extraWatchers.has(recoveryDir); i++)
				await new Promise((r) => setTimeout(r, 80));
			await new Promise((r) => setTimeout(r, 30));
			expect(internal.extraWatchers.has(recoveryDir)).toBe(true);
			expect(internal.extraNeedsCatchUp.has(recoveryDir)).toBe(false);
			expect(changes).toBeGreaterThanOrEqual(1);
		} finally {
			watch.sync(false);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects stale holder tuple (sessionId, pid, gen) on dual live foreground opens sharing one sessionId (Round 69 M1)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r69-m1-"));
		const agentDirs: string[] = [];
		try {
			const agentDir = join(dir, "agent");
			const cwd = join(dir, "cwd");
			const channelsPath = join(agentDir, "channels");
			agentDirs.push(agentDir);
			mkdirSync(channelsPath, { recursive: true });
			mkdirSync(cwd, { recursive: true });
			writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
				mode: 0o600,
			});
			chmodSync(join(channelsPath, "telegram.token"), 0o600);
			const policies = resolveChannelPolicies([
				{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
			]);
			const resolvedTg = (() => {
				const r = policies.get("telegram")!;
				return r.kind === "policy" ? r.policy : undefined;
			})()!;
			let clockNow = 61_000_000;
			const sentA: string[] = [];
			const sentB: string[] = [];
			const makeTg = (sent: string[]) => {
				let polls = 0;
				const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
					agentDir,
					warn: () => {},
					fetch: async (url, init) => {
						if (String(url).endsWith("/getUpdates")) {
							polls += 1;
							if (polls === 1) {
								return new Response(JSON.stringify({ ok: true, result: [] }), {
									status: 200,
									headers: { "content-type": "application/json" },
								});
							}
							return new Promise<Response>((_res, rej) => {
								const sig = init?.signal;
								if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
								sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
									once: true,
								});
							});
						}
						const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
						sent.push(parsed.text ?? "");
						return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					},
				})!;
				prov.send = async (req) => {
					if (req.authorize && !req.authorize()) throw new ChannelAuthorizationError("telegram");
					sent.push(req.text);
					return undefined;
				};
				return prov;
			};
			const mgrA = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess-shared")));
			const sharedSid = mgrA.getSessionId();
			const mgrB = {
				getSessionId: () => sharedSid,
				getCwd: () => mgrA.getCwd(),
				getSessionFile: () => mgrA.getSessionFile(),
				getBranch: () => mgrA.getBranch(),
				getHeader: () => mgrA.getHeader(),
				getEntries: () => mgrA.getEntries(),
				isPersisted: () => mgrA.isPersisted(),
				isPersistenceStateUncertain: () => mgrA.isPersistenceStateUncertain(),
				getLeafId: () => mgrA.getLeafId(),
				isEntryPersisted: (id: string) => mgrA.isEntryPersisted(id),
				onEntriesPersisted: () => () => {},
			} as unknown as SessionManager;
			const ownerMgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess-owner")));
			const ctrl: OwnerChannelControl = {
				drafts: () => [],
				approve: () => "absent",
				deny: () => "absent",
				waiting: () => ({ sessionId: sharedSid, cwd, work: { busy: false, phase: "idle" }, calls: [] }),
				onDraftHeld: () => () => {},
			};
			const resumedB: string[] = [];
			const deliv = {
				holdsForeground: () => false,
				holdMeteredMoves: () => () => {},
				resumeRecoverableBatch: () => false,
				isOwnerChannelLive: () => true,
				deliver: () => {},
				deliverMessage: () => true,
				deliverApproval: () => {},
				observeRunUsage: () => () => {},
				abortRun: () => {},
				releaseRun: () => {},
				control: () => ctrl,
			};
			const delivB = {
				...deliv,
				hasRecoverableBatch: (_ch: string, id: string) => id === "b-r72-rec-live",
				resumeRecoverableBatch: (origin: OwnerChannelOrigin) => {
					resumedB.push(origin.ref);
					return true;
				},
			};
			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: () => ({ unref() {} }) as never,
				clearTimeout: () => {},
			};
			const tgA = makeTg(sentA);
			const tgB = makeTg(sentB);
			const scA = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgrA,
				getOwnerSessionManager: () => ownerMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: delivB as never,
				ownerControl: () => ctrl,
				now: () => clockNow,
				wakeTimers,
			});
			scA.registerChannel(tgA);
			scA.start();
			for (
				let i = 0;
				i < 30 && new ChannelJournal(agentDir, "telegram").read().result.holder?.sessionId !== sharedSid;
				i++
			)
				await new Promise((r) => setTimeout(r, 20));

			const expectedA = (
				scA as unknown as {
					expectedHolder: (ch: string) => ExpectedChannelHolder;
					holdsJournal: (ch: string) => boolean;
				}
			).expectedHolder("telegram");
			expect((scA as unknown as { holdsJournal: (ch: string) => boolean }).holdsJournal("telegram")).toBe(true);

			// Second live foreground session opens on the exact same sessionId -> acquires new holderGen B.
			const scB = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgrB,
				getOwnerSessionManager: () => ownerMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: delivB as never,
				ownerControl: () => ctrl,
				now: () => clockNow,
				wakeTimers,
			});
			scB.registerChannel(tgB);
			scB.start();
			for (
				let i = 0;
				i < 30 && new ChannelJournal(agentDir, "telegram").read().result.holder?.gen === expectedA.gen;
				i++
			)
				await new Promise((r) => setTimeout(r, 20));
			const expectedB = (scB as unknown as { expectedHolder: (ch: string) => ExpectedChannelHolder }).expectedHolder(
				"telegram",
			);
			expect(expectedB.gen).toBeDefined();
			expect(expectedB.gen).not.toBe(expectedA.gen);

			// Foreground A immediately loses custody despite sharing exact sessionId + pid, while B retains valid hold custody.
			expect((scA as unknown as { holdsJournal: (ch: string) => boolean }).holdsJournal("telegram")).toBe(false);
			expect((scB as unknown as { holdsJournal: (ch: string) => boolean }).holdsJournal("telegram")).toBe(true);
			await expect(
				(scA as unknown as { receive: (ch: string, raw: unknown) => Promise<void> }).receive("telegram", {
					conversationKey: "conv-r69-m1",
					text: "hello from stale A",
					eventId: "ev-r69-m1-stale-a",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				}),
			).rejects.toThrow("Channel telegram is no longer held by this session.");

			// Seed one deferred pending control; verify A's stale holder tuple is rejected across all outbox/control helpers while B succeeds.
			const journal = new ChannelJournal(agentDir, "telegram");
			const senderDigest = ownerSenderDigest("telegram", "1001", tgB)!;
			const eventDigest = "d-r69-m1-ctrl";
			journal.update(clockNow, (state) => {
				state.pendingControls = [
					{
						event: {
							conversationKey: "conv-r69-m1",
							text: "status",
							eventId: "ev-r69-m1-ctrl",
							senderId: "1001",
							senderLabel: "owner",
							verified: true,
							address: "12345",
							kind: "message",
							receivedAt: clockNow,
							privateChat: true,
							forwarded: false,
						},
						eventDigest,
						senderDigest,
						control: { kind: "status" },
						admittedAt: clockNow,
						ownerSessionId: ownerMgr.getSessionId(),
					},
				];
			});
			expect(peekNextDeferredOwnerControl(journal, expectedA, ownerMgr.getSessionId(), clockNow)).toBeUndefined();
			expect(
				readHeldPendingOwnerControl(journal, expectedA, ownerMgr.getSessionId(), eventDigest, clockNow),
			).toBeUndefined();
			expect(recordControlDecisionReply(journal, expectedA, eventDigest, "stale A reply", clockNow)).toBe(
				"not_holder",
			);
			expect(peekNextDeferredOwnerControl(journal, expectedB, ownerMgr.getSessionId(), clockNow)?.eventDigest).toBe(
				eventDigest,
			);
			expect(
				readHeldPendingOwnerControl(journal, expectedB, ownerMgr.getSessionId(), eventDigest, clockNow)
					?.eventDigest,
			).toBe(eventDigest);

			// Commit reply as B on the live journal; also verify liveHolders/reacquisition lock (Round 70 M1) and deliverPendingControlReply without watcher race.
			expect(recordControlDecisionReply(journal, expectedB, eventDigest, "valid B reply", clockNow)).toBe(
				"recorded",
			);
			expect(liveHolders.get(journal.path)).toEqual({ sessionId: sharedSid, gen: expectedB.gen });
			// Trigger A's custody loss via deliverNext -> lostHold -> endChannelHold(true) + refreshChannels() while B is live.
			(scA as unknown as { deliverNext(ch: string, policy: unknown): void }).deliverNext("telegram", resolvedTg);
			expect(liveHolders.get(journal.path)).toEqual({ sessionId: sharedSid, gen: expectedB.gen });
			expect((scB as unknown as { holdsJournal: (ch: string) => boolean }).holdsJournal("telegram")).toBe(true);
			expect(journal.read().result.holder?.gen).toBe(expectedB.gen);
			expect(
				isChannelHeldAgainst(
					journal.path,
					journal.read().result.holder,
					{ sessionId: sharedSid, pid: process.pid, gen: "" },
					false,
				),
			).toBe(true);
			expect(scA.getStates().find((st) => st.name === "telegram")?.state).toBe("served_elsewhere");

			await scA.stop();
			expect(liveHolders.get(journal.path)).toEqual({ sessionId: sharedSid, gen: expectedB.gen });
			expect((scB as unknown as { holdsJournal: (ch: string) => boolean }).holdsJournal("telegram")).toBe(true);
			await scB.stop();
			expect(liveHolders.get(journal.path)).toBeUndefined();

			const directAgentDir = join(dir, "direct-agent");
			mkdirSync(join(directAgentDir, "channels"), { recursive: true });
			const directJournal = new ChannelJournal(directAgentDir, "telegram");
			directJournal.update(clockNow, (state) => {
				state.holder = { sessionId: sharedSid, pid: process.pid, gen: expectedB.gen };
				state.pendingControls = [
					{
						event: {
							conversationKey: "conv-r69-m1",
							text: "status",
							eventId: "ev-r69-m1-ctrl",
							senderId: "1001",
							senderLabel: "owner",
							verified: true,
							address: "12345",
							kind: "message",
							receivedAt: clockNow,
							privateChat: true,
							forwarded: false,
						},
						eventDigest,
						senderDigest,
						control: { kind: "status" },
						admittedAt: clockNow,
						ownerSessionId: ownerMgr.getSessionId(),
						decisionReply: "valid B reply",
						replyState: "pending",
					},
				];
			});
			const sentDirectA: string[] = [];
			const sentDirectB: string[] = [];
			const directTgA = {
				id: "telegram",
				send: async (msg: { text: string }) => {
					sentDirectA.push(msg.text);
				},
			} as never;
			const directTgB = {
				id: "telegram",
				send: async (msg: { text: string }) => {
					sentDirectB.push(msg.text);
				},
			} as never;
			expect(
				await deliverPendingControlReply({
					journal: directJournal,
					sessionId: sharedSid,
					expectedHolder: expectedA,
					name: "telegram",
					provider: directTgA,
					event: { conversationKey: "conv-r69-m1", address: "12345" },
					eventDigest,
					warn: () => {},
					now: () => clockNow,
				}),
			).toBe("skipped");
			expect(sentDirectA).toHaveLength(0);

			clockNow += 1_500;
			expect(
				await deliverPendingControlReply({
					journal: directJournal,
					sessionId: sharedSid,
					expectedHolder: expectedB,
					name: "telegram",
					provider: directTgB,
					event: { conversationKey: "conv-r69-m1", address: "12345" },
					eventDigest,
					warn: () => {},
					now: () => clockNow,
				}),
			).toBe("sent");
			expect(sentDirectB).toEqual(["valid B reply"]);
		} finally {
			for (const ad of agentDirs) takeOrphanedControlRecovery(ad);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("preserves replyPendingBy across stop() with unresolved async approval, settles dropped foreground stop(), and retries failed fence clears (Round 69 M2)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r69-m2-"));
		const origUpdate = ChannelJournal.prototype.update;
		const agentDirs: string[] = [];
		try {
			const makeSetup = (sub: string) => {
				const agentDir = join(dir, sub, "agent");
				const cwd = join(dir, sub, "cwd");
				const channelsPath = join(agentDir, "channels");
				agentDirs.push(agentDir);
				mkdirSync(channelsPath, { recursive: true });
				mkdirSync(cwd, { recursive: true });
				writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
					mode: 0o600,
				});
				chmodSync(join(channelsPath, "telegram.token"), 0o600);
				const policies = resolveChannelPolicies([
					{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
				]);
				const resolvedTg = (() => {
					const r = policies.get("telegram")!;
					return r.kind === "policy" ? r.policy : undefined;
				})()!;
				return { agentDir, cwd, channelsPath, policies, resolvedTg };
			};

			const makeTgFactory = (s: ReturnType<typeof makeSetup>, sent: string[]) => {
				let inbound!: (ev: unknown) => Promise<void>;
				const create = (capture: boolean) => {
					let polls = 0;
					const tg = createBuiltInChannelProvider("telegram", s.resolvedTg, {
						agentDir: s.agentDir,
						warn: () => {},
						fetch: async (url, init) => {
							if (String(url).endsWith("/getUpdates")) {
								polls += 1;
								if (polls === 1) {
									return new Response(JSON.stringify({ ok: true, result: [] }), {
										status: 200,
										headers: { "content-type": "application/json" },
									});
								}
								return new Promise<Response>((_res, rej) => {
									const sig = init?.signal;
									if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
									sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
										once: true,
									});
								});
							}
							const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
							sent.push(parsed.text ?? "");
							return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						},
					})!;
					if (capture) {
						const origStart = tg.start.bind(tg);
						tg.start = (onIn, report) => {
							inbound = onIn as (ev: unknown) => Promise<void>;
							return origStart(onIn, report);
						};
					}
					return tg;
				};
				return { create, getInbound: () => inbound };
			};

			// M2(a): Away stop() with unresolved async deliverApproval preserves replyPendingBy; post-stop commit + sidecar failure re-stamps replyPendingBy so successor fences until settled.
			{
				const s = makeSetup("m2a");
				const recoveryFile = join(s.channelsPath, "recovery", "telegram.json");
				let clockNow = 62_000_000;
				const sent: string[] = [];
				const tgFactory = makeTgFactory(s, sent);
				const mgrAway = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m2a", "away")));
				const mgrFg = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m2a", "fg")));
				const ownerMgr = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m2a", "owner")));
				const draftId = "draft-69a0000000000001";
				const approvedReply = `Approved draft ${draftId}; a turn performs it now.`;
				let commitAway: ((committed: boolean) => void) | undefined;
				let draft: OwnerDraftView | undefined = {
					id: draftId,
					classes: [],
					toolName: "bash",
					rendering: "pwd",
					state: "pending",
					preparedAt: new Date(clockNow - 1_000).toISOString(),
					origin: ownerChannelTurnOrigin({ channel: "telegram", ref: "b-r69-m2a" }),
				};
				const ctrlAway: OwnerChannelControl = {
					drafts: () => (draft ? [draft] : []),
					approve: (id) => {
						if (draft && draft.id === id && draft.state === "pending") {
							draft = { ...draft, state: "approved" };
							return "approved";
						}
						return "absent";
					},
					deny: () => "absent",
					waiting: () => ({
						sessionId: mgrAway.getSessionId(),
						cwd: s.cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const delivAway = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: (
						_t: string,
						_o: OwnerChannelOrigin,
						_l: () => boolean,
						accept: (a: boolean) => void,
						_r: string | undefined,
						onCommitted?: (c: boolean) => void,
					) => {
						commitAway = onCommitted;
						accept(true);
					},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrlAway,
				};
				const tgAway = tgFactory.create(true);
				new ChannelJournal(s.agentDir, "telegram").update(clockNow - 2_000, (state) => {
					state.batches.push({
						id: "b-r69-m2a",
						sessionId: mgrAway.getSessionId(),
						pid: process.pid,
						conversationKey: "conv-r69-m2a",
						address: "12345",
						eventDigests: ["d-r69-m2a-seed"],
						allowlisted: true,
						acceptedAt: clockNow - 2_000,
						state: "replied",
						away: true,
						owner: true,
						senderDigest: ownerSenderDigest("telegram", "1001", tgAway)!,
					});
				});
				const wakeTimers: TimerPort = {
					now: () => clockNow,
					setTimeout: () => ({ unref() {} }) as never,
					clearTimeout: () => {},
				};
				const awaySc = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrAway,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					away: {
						capReason: () => undefined,
						isShuttingDown: () => false,
						settleClosed: () => {},
						hasUnmeteredQuota: () => false,
					} as never,
					ownerDelivery: delivAway as never,
					ownerControl: () => ctrlAway,
					now: () => clockNow,
					wakeTimers,
				});
				awaySc.registerChannel(tgAway);
				awaySc.start();
				await new Promise((r) => setTimeout(r, 30));

				await tgFactory.getInbound()({
					conversationKey: "conv-r69-m2a",
					text: "status",
					eventId: "ev-r69-m2a-status",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && sent.length < 2; i++) await new Promise((r) => setTimeout(r, 80));
				for (
					let i = 0;
					i < 30 && (new ChannelJournal(s.agentDir, "telegram").read().result.pendingControls?.length ?? 0) > 0;
					i++
				)
					await new Promise((r) => setTimeout(r, 40));
				sent.length = 0;
				clockNow += 2_000;

				await tgFactory.getInbound()({
					conversationKey: "conv-r69-m2a",
					text: `approve ${draftId}`,
					eventId: "ev-r69-m2a-approve",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && !commitAway; i++) await new Promise((r) => setTimeout(r, 40));

				// Batch settles before stop(), while async commitAway callback remains unresolved -> stop() keeps replyPendingBy!
				new ChannelJournal(s.agentDir, "telegram").update(clockNow + 5, (state) => {
					for (const b of state.batches) if (b.approval === draftId) b.state = "replied";
				});
				await awaySc.stop();
				expect(
					new ChannelJournal(s.agentDir, "telegram").read().result.pendingControls?.[0]?.replyPendingBy?.sessionId,
				).toBe(mgrAway.getSessionId());

				// Round 70 M3: Successor starts AFTER await awaySc.stop() and BEFORE commitAway fires (even with settled batch).
				// activeApprovalCallbacks keeps replyPendingBy fenced so successor neither reevaluates nor clears it.
				let fgWaitApproveCalls = 0;
				const ctrlFgWait: OwnerChannelControl = {
					...ctrlAway,
					approve: () => {
						fgWaitApproveCalls++;
						return "absent";
					},
				};
				const fgScWait = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrFg,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: { ...delivAway, control: () => ctrlFgWait } as never,
					ownerControl: () => ctrlFgWait,
					now: () => clockNow,
					wakeTimers,
				});
				fgScWait.registerChannel(tgFactory.create(false));
				fgScWait.start();
				await new Promise((r) => setTimeout(r, 40));
				await (fgScWait as unknown as { work(): Promise<void> }).work();
				expect(fgWaitApproveCalls).toBe(0);
				expect(sent).toHaveLength(0);
				expect(
					new ChannelJournal(s.agentDir, "telegram").read().result.pendingControls?.[0]?.replyPendingBy?.sessionId,
				).toBe(mgrAway.getSessionId());
				await fgScWait.stop();
				expect(
					new ChannelJournal(s.agentDir, "telegram").read().result.pendingControls?.[0]?.replyPendingBy?.sessionId,
				).toBe(mgrAway.getSessionId());

				// Post-stop commit fires while sidecar write fails -> !this.started parkRecovery stamps replyPendingBy & parks in orphan store.
				let blockSidecar = true;
				const origWriteAtomic = controlRecoveryFs.writeFileAtomicSync;
				const spyWrite = vi.spyOn(controlRecoveryFs, "writeFileAtomicSync").mockImplementation((file, content) => {
					if (file === recoveryFile && blockSidecar)
						throw Object.assign(new Error("EACCES r69 m2a"), { code: "EACCES" });
					return origWriteAtomic(file, content);
				});
				commitAway!(true);
				await new Promise((r) => setTimeout(r, 20));
				expect(existsSync(recoveryFile)).toBe(false);
				expect(hasOrphanedRecoveryForSession(s.agentDir, mgrAway.getSessionId(), "telegram")).toBe(true);
				const parkedJournal = new ChannelJournal(s.agentDir, "telegram");
				const parkedState = parkedJournal.read().result;
				const approveDigest = parkedState.pendingControls?.[0]?.eventDigest;
				expect(approveDigest).toBeDefined();
				expect(parkedState.pendingControls?.[0]?.replyPendingBy?.sessionId).toBe(mgrAway.getSessionId());
				// While parked in the orphan store (not yet adopted), foreign readers still fence the digest via hasOrphanedReply.
				expect(
					fencedControlDigests({
						state: parkedState,
						holder: { sessionId: mgrFg.getSessionId(), pid: process.pid, gen: "fg-gen-r69" },
						now: clockNow,
						journalPath: parkedJournal.path,
						agentDir: s.agentDir,
						channel: "telegram",
						isLiveBatch: () => false,
						isLiveHolder: () => false,
						hasOrphanedReply: hasOrphanedRecoveryForSession,
					}).has(approveDigest!),
				).toBe(true);

				// Successor starts and adopts the orphaned reply cleanly, delivering approvedReply once without calling ctrlFg.approve.
				blockSidecar = false;
				spyWrite.mockRestore();
				let fgApproveCalls = 0;
				const ctrlFg: OwnerChannelControl = {
					...ctrlAway,
					approve: () => {
						fgApproveCalls++;
						return "absent";
					},
				};
				const fgSc = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrFg,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: { ...delivAway, control: () => ctrlFg } as never,
					ownerControl: () => ctrlFg,
					now: () => clockNow,
					wakeTimers,
				});
				fgSc.registerChannel(tgFactory.create(false));
				fgSc.start();
				for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 80));
				expect(sent).toEqual([approvedReply]);
				expect(fgApproveCalls).toBe(0);
				for (
					let i = 0;
					i < 30 && (new ChannelJournal(s.agentDir, "telegram").read().result.pendingControls?.length ?? 0) > 0;
					i++
				)
					await new Promise((r) => setTimeout(r, 40));
				expect(new ChannelJournal(s.agentDir, "telegram").read().result.pendingControls ?? []).toHaveLength(0);
				await fgSc.stop();
			}

			// M2(b): Dropped foreground approval during stop() runs settleDropped(by.ref) before clearing replyPendingBy so no live accepted batch remains.
			{
				const s = makeSetup("m2b");
				let clockNow = 63_000_000;
				const sent: string[] = [];
				const tgFactory = makeTgFactory(s, sent);
				const mgrFg = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m2b", "fg1")));
				const mgrFg2 = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m2b", "fg2")));
				const ownerMgr = SessionManager.create(s.cwd, ownerSessionStorageRoots(join(dir, "m2b", "owner")));
				const draftId = "draft-69b0000000000001";
				let commitFg: ((committed: boolean) => void) | undefined;
				let draft: OwnerDraftView | undefined = {
					id: draftId,
					classes: [],
					toolName: "bash",
					rendering: "pwd",
					state: "pending",
					preparedAt: new Date(clockNow - 1_000).toISOString(),
					origin: ownerChannelTurnOrigin({ channel: "telegram", ref: "b-r69-m2b" }),
				};
				const ctrlFg: OwnerChannelControl = {
					drafts: () => (draft ? [draft] : []),
					approve: (id) => {
						if (draft && draft.id === id && draft.state === "pending") {
							draft = { ...draft, state: "approved" };
							return "approved";
						}
						return "absent";
					},
					deny: () => "absent",
					waiting: () => ({
						sessionId: mgrFg.getSessionId(),
						cwd: s.cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const delivFg = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: (
						_t: string,
						_o: OwnerChannelOrigin,
						_l: () => boolean,
						accept: (a: boolean) => void,
						_r: string | undefined,
						onCommitted?: (c: boolean) => void,
					) => {
						commitFg = onCommitted;
						accept(true);
					},
					observeRunUsage: () => () => {},
					abortRun: () => {
						commitFg?.(false);
					},
					releaseRun: () => {},
					control: () => ctrlFg,
				};
				const tgFg = tgFactory.create(true);
				new ChannelJournal(s.agentDir, "telegram").update(clockNow - 2_000, (state) => {
					state.batches.push({
						id: "b-r69-m2b",
						sessionId: mgrFg.getSessionId(),
						pid: process.pid,
						conversationKey: "conv-r69-m2b",
						address: "12345",
						eventDigests: ["d-r69-m2b-seed"],
						allowlisted: true,
						acceptedAt: clockNow - 2_000,
						state: "replied",
						owner: true,
						senderDigest: ownerSenderDigest("telegram", "1001", tgFg)!,
					});
				});
				const wakeTimers: TimerPort = {
					now: () => clockNow,
					setTimeout: () => ({ unref() {} }) as never,
					clearTimeout: () => {},
				};
				const fgSc = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrFg,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: delivFg as never,
					ownerControl: () => ctrlFg,
					now: () => clockNow,
					wakeTimers,
				});
				fgSc.registerChannel(tgFg);
				fgSc.start();
				await new Promise((r) => setTimeout(r, 30));

				await tgFactory.getInbound()({
					conversationKey: "conv-r69-m2b",
					text: "status",
					eventId: "ev-r69-m2b-status",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && sent.length < 2; i++) await new Promise((r) => setTimeout(r, 80));
				for (
					let i = 0;
					i < 30 && (new ChannelJournal(s.agentDir, "telegram").read().result.pendingControls?.length ?? 0) > 0;
					i++
				)
					await new Promise((r) => setTimeout(r, 40));
				sent.length = 0;
				clockNow += 2_000;

				await tgFactory.getInbound()({
					conversationKey: "conv-r69-m2b",
					text: `approve ${draftId}`,
					eventId: "ev-r69-m2b-approve",
					sender: { id: "1001", label: "owner", verified: true },
					address: "12345",
					kind: "message",
					receivedAt: clockNow,
					privateChat: true,
					forwarded: false,
				});
				for (let i = 0; i < 30 && !commitFg; i++) await new Promise((r) => setTimeout(r, 40));
				expect(
					new ChannelJournal(s.agentDir, "telegram")
						.read()
						.result.batches.some((b) => b.approval === draftId && b.state === "accepted"),
				).toBe(true);

				// Round 70 M4: Transient journal EIO during shutdown drop settlement lets stop() & ownerRuns finish immediately,
				// then scheduled .unref() settleDroppedApprovalWithRetry clears the dropped batch and matching fence on recovery.
				let failDropJournal = true;
				const spyDropEio = vi.spyOn(ChannelJournal.prototype, "update").mockImplementation(function (
					this: ChannelJournal,
					nowArg: number | (() => number),
					fn: (state: ChannelJournalState, lockedNow: number) => unknown,
				) {
					if (failDropJournal) throw new Error("EIO transient drop settlement");
					return origUpdate.call(this, nowArg, fn);
				});
				await fgSc.stop();
				expect((fgSc as unknown as { ownerRuns: Map<string, unknown> }).ownerRuns.size).toBe(0);
				const duringDropFault = origUpdate.call(new ChannelJournal(s.agentDir, "telegram"), clockNow, (st) =>
					structuredClone(st),
				).result as ChannelJournalState;
				expect(duringDropFault.batches.find((b) => b.approval === draftId)?.state).toBe("accepted");
				expect(duringDropFault.pendingControls?.[0]?.replyPendingBy).toBeDefined();

				failDropJournal = false;
				spyDropEio.mockRestore();
				for (
					let i = 0;
					i < 35 &&
					(new ChannelJournal(s.agentDir, "telegram").read().result.batches.find((b) => b.approval === draftId)
						?.state === "accepted" ||
						new ChannelJournal(s.agentDir, "telegram").read().result.pendingControls?.[0]?.replyPendingBy !==
							undefined);
					i++
				)
					await new Promise((r) => setTimeout(r, 80));
				const afterStop = new ChannelJournal(s.agentDir, "telegram").read().result;
				expect(afterStop.pendingControls?.[0]?.replyPendingBy).toBeUndefined();
				const settledBatch = afterStop.batches.find((b) => b.approval === draftId);
				expect(settledBatch?.state).toBe("unanswered");

				if (draft) draft = { ...draft, state: "pending" };
				let fg2ApproveCalls = 0;
				const ctrlFg2: OwnerChannelControl = {
					...ctrlFg,
					approve: () => {
						fg2ApproveCalls++;
						return "absent";
					},
				};
				const fgSc2 = new SessionChannels({
					getAgentDir: () => s.agentDir,
					getSessionManager: () => mgrFg2,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => s.policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: { ...delivFg, control: () => ctrlFg2 } as never,
					ownerControl: () => ctrlFg2,
					now: () => clockNow,
					wakeTimers,
				});
				fgSc2.registerChannel(tgFactory.create(false));
				fgSc2.start();
				for (let i = 0; i < 30 && fg2ApproveCalls < 1; i++) await new Promise((r) => setTimeout(r, 60));
				expect(fg2ApproveCalls).toBe(1);
				await fgSc2.stop();
			}

			// M2(c): Transient EIO on clearReplyPendingFence and clearSessionUnbufferedReplyFences retries via schedulePendingFenceClear and completes cleanup.
			{
				const s = makeSetup("m2c");
				const clockNow = 64_000_000;
				const journal = new ChannelJournal(s.agentDir, "telegram");
				const sid = "sess-r69-m2c";
				const holder: ExpectedChannelHolder = { sessionId: sid, pid: process.pid };
				const seedPending = (digest: string) => ({
					event: {
						conversationKey: "conv-r69-m2c",
						text: "approve draft-69c",
						eventId: `ev-${digest}`,
						senderId: "1001",
						senderLabel: "owner",
						verified: true,
						address: "12345",
						kind: "message",
						receivedAt: clockNow,
						privateChat: true,
						forwarded: false,
					},
					eventDigest: digest,
					senderDigest: "sd-r69-m2c",
					control: { kind: "approve" as const, draftId: "draft-69c" },
					admittedAt: clockNow,
					ownerSessionId: sid,
					replyPendingBy: { sessionId: sid, pid: process.pid, at: clockNow },
				});
				journal.update(clockNow, (state) => {
					state.pendingControls = [seedPending("dig-1"), seedPending("dig-2")];
				});

				let failFenceClear = true;
				const spyEio = vi.spyOn(ChannelJournal.prototype, "update").mockImplementation(function (
					this: ChannelJournal,
					nowArg: number | (() => number),
					fn: (state: ChannelJournalState, lockedNow: number) => unknown,
				) {
					if (failFenceClear) throw new Error("EIO transient fence clear");
					return origUpdate.call(this, nowArg, fn);
				});

				clearReplyPendingFence(journal, holder, "dig-1", () => clockNow);
				expect(journal.read().result.pendingControls?.[0]?.replyPendingBy).toBeDefined();

				clearSessionUnbufferedReplyFences({
					channels: ["telegram"],
					journal: () => journal,
					agentDir: s.agentDir,
					holder,
					now: () => clockNow,
					replies: new Map(),
					isLiveBatch: () => false,
				});
				expect(journal.read().result.pendingControls?.[1]?.replyPendingBy).toBeDefined();

				// Restore journal writes; 1s schedulePendingFenceClear retries clean both dig-1 and dig-2 automatically.
				failFenceClear = false;
				spyEio.mockRestore();
				for (
					let i = 0;
					i < 35 &&
					(journal.read().result.pendingControls ?? []).some((entry) => entry.replyPendingBy !== undefined);
					i++
				)
					await new Promise((r) => setTimeout(r, 80));
				const cleared = journal.read().result.pendingControls ?? [];
				expect(cleared[0]?.replyPendingBy).toBeUndefined();
				expect(cleared[1]?.replyPendingBy).toBeUndefined();

				// Round 70 M5: Per-acceptance identity protects replacement batch & fence when an older attempt's retry fires later.
				const holderOld: ExpectedChannelHolder = {
					sessionId: sid,
					pid: process.pid,
					gen: "gen-old",
					acceptanceId: "acc-old",
				};
				const holderNew: ExpectedChannelHolder = {
					sessionId: sid,
					pid: process.pid,
					gen: "gen-new",
					acceptanceId: "acc-new",
				};
				journal.update(clockNow, (state) => {
					state.holder = { sessionId: sid, pid: process.pid, gen: "gen-new" };
					state.batches = [
						{
							id: "b-replace",
							sessionId: sid,
							pid: process.pid,
							holderGen: "gen-old",
							acceptanceId: "acc-old",
							conversationKey: "conv-r69-m2c",
							address: "12345",
							eventDigests: ["dig-replace"],
							allowlisted: true,
							acceptedAt: clockNow,
							state: "accepted",
							owner: true,
							senderDigest: "sd-r69-m2c",
							approval: "draft-replace",
						},
					];
					state.pendingControls = [
						{
							...seedPending("dig-replace"),
							replyPendingBy: {
								sessionId: sid,
								pid: process.pid,
								at: clockNow,
								gen: "gen-old",
								acceptanceId: "acc-old",
							},
						},
						{
							...seedPending("dig-stale"),
							replyPendingBy: { sessionId: sid, pid: process.pid, at: clockNow, gen: "gen-old" },
						},
						{
							...seedPending("dig-keep"),
							replyPendingBy: {
								sessionId: sid,
								pid: process.pid,
								at: clockNow,
								gen: "gen-new",
								acceptanceId: "acc-new",
							},
						},
					];
				});

				let failRetryM5 = true;
				const spyEioM5 = vi.spyOn(ChannelJournal.prototype, "update").mockImplementation(function (
					this: ChannelJournal,
					nowArg: number | (() => number),
					fn: (state: ChannelJournalState, lockedNow: number) => unknown,
				) {
					if (failRetryM5) throw new Error("EIO m5 retry");
					return origUpdate.call(this, nowArg, fn);
				});
				settleDroppedApprovalWithRetry({
					journal,
					ref: "b-replace",
					eventDigest: "dig-replace",
					attemptHolder: holderOld,
					clearFence: true,
					now: () => clockNow,
					isHeldInSession: () => false,
					settleBatch: (j, batchId, ts, expectedHolderGen, expectedAcceptanceId) =>
						applyBatchSettlement({
							journal: j,
							name: "telegram",
							batchId,
							state: "unanswered",
							usd: 0,
							draft: undefined,
							from: "accepted",
							now: ts,
							away: false,
							expectedHolderGen,
							expectedAcceptanceId,
						}),
				});
				clearSessionUnbufferedReplyFences({
					channels: ["telegram"],
					journal: () => journal,
					agentDir: s.agentDir,
					holder: { sessionId: sid, pid: process.pid },
					ownedGens: new Set(["gen-old"]),
					now: () => clockNow,
					replies: new Map(),
					isLiveBatch: () => false,
				});

				// Replacement acceptance lands BEFORE journal writes recover; old retry must leave replacement intact while clearing stale gen-old fence.
				origUpdate.call(journal, clockNow + 5, (state) => {
					const batch = state.batches.find((b) => b.id === "b-replace");
					if (batch) {
						state.batches = [
							{
								...batch,
								holderGen: holderNew.gen,
								acceptanceId: holderNew.acceptanceId,
								acceptedAt: clockNow + 5,
							},
						];
					}
					const rep = state.pendingControls?.find((p) => p.eventDigest === "dig-replace");
					if (rep) {
						rep.replyPendingBy = {
							sessionId: sid,
							pid: process.pid,
							at: clockNow + 5,
							gen: holderNew.gen,
							acceptanceId: holderNew.acceptanceId,
						};
					}
				});

				failRetryM5 = false;
				spyEioM5.mockRestore();
				for (
					let i = 0;
					i < 35 &&
					journal.read().result.pendingControls?.find((p) => p.eventDigest === "dig-stale")?.replyPendingBy !==
						undefined;
					i++
				)
					await new Promise((r) => setTimeout(r, 80));

				const finalState = journal.read().result;
				expect(
					finalState.pendingControls?.find((p) => p.eventDigest === "dig-stale")?.replyPendingBy,
				).toBeUndefined();
				expect(finalState.batches.find((b) => b.id === "b-replace")).toMatchObject({
					state: "accepted",
					holderGen: "gen-new",
					acceptanceId: "acc-new",
				});
				expect(
					finalState.pendingControls?.find((p) => p.eventDigest === "dig-replace")?.replyPendingBy,
				).toMatchObject({
					sessionId: sid,
					pid: process.pid,
					gen: "gen-new",
					acceptanceId: "acc-new",
				});
				expect(finalState.pendingControls?.find((p) => p.eventDigest === "dig-keep")?.replyPendingBy).toMatchObject(
					{
						sessionId: sid,
						pid: process.pid,
						gen: "gen-new",
						acceptanceId: "acc-new",
					},
				);
			}
		} finally {
			for (const ad of agentDirs) takeOrphanedControlRecovery(ad);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("rejects impossible partial-spill legacy deficit in O(1) via neededSourceBytes > destLimit without touching sidecar (Round 69 Low 1)", () => {
		const dir = mkdtempSync(join(tmpdir(), "r69-low1-"));
		try {
			const clockNow = 65_000_000;
			const timers: TimerPort = {
				now: () => clockNow,
				setTimeout: () => ({ unref() {} }) as never,
				clearTimeout: () => {},
			};
			const today = new Date(clockNow).toISOString().slice(0, 10);
			const keyB = createHash("sha256").update("r69-low1-proj-b").digest("hex");
			const idB = {
				sessionId: "sess-r69-low1-b",
				sessionFile: `/virtual-r69-low1/${"b".repeat(1_500)}.jsonl`,
				headerTimestamp: "2026-12-05T00:00:00.000Z",
				persisted: true as const,
			};
			const makeMeter = (file: string) =>
				new ContinuousChatSpendMeter(
					file,
					() => 50,
					timers,
					{
						own: () => ({ pid: 12, startTime: "1", hostname: "h" }),
						judge: () => "alive",
					},
					undefined,
					{
						read: () => ({ kind: "unresolved" }),
						acknowledge: () => {},
						cancelUndispatched: () => {
							throw new Error("EIO legacy cancel unavailable");
						},
						requestRecovery: () => ({ kind: "unknown" }),
					},
				);

			const probeFile = join(dir, "spend-probe.json");
			makeMeter(probeFile).claim(keyB, idB, true);
			const probeBytes = readFileSync(probeFile).byteLength;

			// .cancels/__legacy__.json has 1,000 bytes free (destLimit === 1,000), while overage is 1,500 > 1,000!
			const legacyEntries = Array.from({ length: 16 }, (_, i) => ({
				token: `${String(i + 1).padStart(8, "0")}-0000-4000-8000-000000000000`,
				identity: {
					sessionId: `sess-r69-seed-${i}`,
					sessionFile: `/virtual-r69-low1/${"s".repeat(3865)}-${i}.jsonl`,
					headerTimestamp: "2026-12-05T00:00:00.000Z",
					persisted: true as const,
				},
			}));
			const baseLegacy = JSON.stringify({ version: 1, entries: legacyEntries });
			const adjustLegacy = 65_536 - 1_000 - Buffer.byteLength(baseLegacy, "utf8");
			legacyEntries[15]!.identity.sessionFile = `/virtual-r69-low1/${"s".repeat(3865 + adjustLegacy)}-15.jsonl`;
			const legacyText = JSON.stringify({ version: 1, entries: legacyEntries });
			expect(65_536 - Buffer.byteLength(legacyText, "utf8")).toBe(1_000);

			const makeSizedRow = (token: string, sid: string, itemBytesWithComma: number) => {
				const entry = {
					token,
					identity: {
						sessionId: sid,
						sessionFile: "/virtual-r69-low1/x.jsonl",
						headerTimestamp: "2026-12-05T00:00:00.000Z",
						persisted: true as const,
					},
				};
				const pad = itemBytesWithComma - 1 - Buffer.byteLength(JSON.stringify(entry), "utf8");
				entry.identity.sessionFile = `/virtual-r69-low1/${"p".repeat(pad)}x.jsonl`;
				expect(Buffer.byteLength(JSON.stringify(entry), "utf8") + 1).toBe(itemBytesWithComma);
				return entry;
			};

			const smallRows = Array.from({ length: 20 }, (_, i) =>
				makeSizedRow(`aa${String(i + 10).padStart(6, "0")}-1111-4111-8111-111111111111`, `sess-r69-s-${i}`, 200),
			);
			const fillers = Array.from({ length: 66 }, (_, i) =>
				makeSizedRow(`bb${String(i + 10).padStart(6, "0")}-1111-4111-8111-111111111111`, `sess-r69-f-${i}`, 3_880),
			);
			const pendingCancels = [...smallRows, ...fillers];
			const withEmptyPending = Buffer.byteLength(
				JSON.stringify({
					schemaVersion: 3,
					day: today,
					usd: 0,
					archivedMeasuredUsd: 0,
					circuits: {},
					pendingCancels: [],
				}),
				"utf8",
			);
			const baseEmpty = Buffer.byteLength(
				JSON.stringify({ schemaVersion: 3, day: today, usd: 0, archivedMeasuredUsd: 0, circuits: {} }),
				"utf8",
			);
			const wrapperOverhead = withEmptyPending - baseEmpty;
			const currentListDelta = wrapperOverhead + Buffer.byteLength(JSON.stringify(pendingCancels), "utf8") - 2;
			const targetDelta = 262_144 + 1_500 - (probeBytes + 320);
			let remainingAdjust = targetDelta - currentListDelta;
			for (let i = fillers.length - 1; i >= 0 && remainingAdjust !== 0; i--) {
				const step = remainingAdjust > 0 ? Math.min(remainingAdjust, 250) : Math.max(remainingAdjust, -250);
				const cur = fillers[i]!;
				const padLen = cur.identity.sessionFile.length - "/virtual-r69-low1/x.jsonl".length + step;
				cur.identity.sessionFile = `/virtual-r69-low1/${"f".repeat(padLen)}x.jsonl`;
				remainingAdjust -= step;
			}
			const spendJson = JSON.stringify({
				schemaVersion: 3,
				day: today,
				usd: 0,
				archivedMeasuredUsd: 0,
				circuits: {},
				pendingCancels,
			});
			expect(Buffer.byteLength(spendJson, "utf8")).toBeLessThanOrEqual(262_144);

			const spendFile = join(dir, "spend-o1.json");
			const sidecarFile = `${spendFile}.cancels/__legacy__.json`;
			mkdirSync(`${spendFile}.cancels`, { recursive: true });
			writeFileSync(sidecarFile, legacyText);
			writeFileSync(spendFile, spendJson);

			expect(() => makeMeter(spendFile).claim(keyB, idB, true)).toThrow(
				"Continuous-chat accounting state is full of active or held requests.",
			);
			expect(readFileSync(sidecarFile, "utf8")).toBe(legacyText);
			const afterSpend = JSON.parse(readFileSync(spendFile, "utf8")) as {
				pendingCancels: Array<{ token: string }>;
			};
			expect(afterSpend.pendingCancels).toHaveLength(pendingCancels.length);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("enforces yield vs authority denial, OwnerPush custody, batch producer identity, and captured holder tuple across handovers (Round 70 M2)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "r70-m2-"));
		try {
			const agentDir = join(dir, "agent");
			const cwd = join(dir, "cwd");
			const channelsPath = join(agentDir, "channels");
			mkdirSync(channelsPath, { recursive: true });
			mkdirSync(cwd, { recursive: true });
			writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
				mode: 0o600,
			});
			chmodSync(join(channelsPath, "telegram.token"), 0o600);
			const policies = resolveChannelPolicies([
				{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
			]);
			const resolvedTg = (() => {
				const r = policies.get("telegram")!;
				return r.kind === "policy" ? r.policy : undefined;
			})()!;
			const clockNow = 66_000_000;
			const sentA: string[] = [];
			const sentB: string[] = [];
			const makeTg = (sent: string[]) => {
				let polls = 0;
				const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
					agentDir,
					warn: () => {},
					fetch: async (url, init) => {
						if (String(url).endsWith("/getUpdates")) {
							polls += 1;
							if (polls === 1) {
								return new Response(JSON.stringify({ ok: true, result: [] }), {
									status: 200,
									headers: { "content-type": "application/json" },
								});
							}
							return new Promise<Response>((_res, rej) => {
								const sig = init?.signal;
								if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
								sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
									once: true,
								});
							});
						}
						const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
						sent.push(parsed.text ?? "");
						return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					},
				})!;
				prov.send = async (req) => {
					if (req.authorize && !req.authorize()) throw new ChannelAuthorizationError("telegram");
					sent.push(req.text);
					return undefined;
				};
				return prov;
			};
			const mgrA = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess-shared")));
			const sharedSid = mgrA.getSessionId();
			mgrA.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "Late B answer on shared transcript" }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: clockNow - 500,
			});
			const sharedEntries = mgrA.getBranch();
			const firstEntryId = sharedEntries[0]!.id;
			const mgrB = {
				getSessionId: () => sharedSid,
				getCwd: () => mgrA.getCwd(),
				getSessionFile: () => mgrA.getSessionFile(),
				getBranch: () => mgrA.getBranch(),
				getHeader: () => mgrA.getHeader(),
				getEntries: () => mgrA.getEntries(),
				isPersisted: () => mgrA.isPersisted(),
				isPersistenceStateUncertain: () => mgrA.isPersistenceStateUncertain(),
				getLeafId: () => mgrA.getLeafId(),
				isEntryPersisted: (id: string) => mgrA.isEntryPersisted(id),
				onEntriesPersisted: () => () => {},
			} as unknown as SessionManager;
			const ownerMgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess-owner")));

			let commitCanCommit: (() => boolean) | undefined;
			let resolveCommit:
				| ((res: { readonly result: "approved"; readonly decided: true; readonly persisted: true }) => void)
				| undefined;
			let releasedCommitRef: string | undefined;
			const draftCap: OwnerDraftView = {
				id: "draft-r70-push",
				classes: [],
				toolName: "bash",
				rendering: "pwd",
				state: "pending",
				preparedAt: new Date(clockNow - 1_000).toISOString(),
				origin: ownerChannelTurnOrigin({ channel: "telegram", ref: "b-r70-b" }),
			};
			const ctrlA: OwnerChannelControl = {
				drafts: () => [draftCap],
				approve: () => "absent",
				deny: () => "absent",
				commitDecision: (_kind, _draftId, _by, _policy, canCommit) => {
					commitCanCommit = canCommit;
					return new Promise((res) => {
						resolveCommit = res;
					});
				},
				releaseApprovalCommit: (ref) => {
					releasedCommitRef = ref;
				},
				lateAnswer: (_ch, _ref, _after) => ({
					state: "ready",
					text: "Late B answer on shared transcript",
					spend: [],
				}),
				waiting: () => ({ sessionId: sharedSid, cwd, work: { busy: false, phase: "idle" }, calls: [] }),
				onDraftHeld: () => () => {},
			};
			const ctrlB: OwnerChannelControl = { ...ctrlA, commitDecision: undefined };
			const deliv = {
				holdsForeground: () => false,
				holdMeteredMoves: () => () => {},
				isOwnerChannelLive: () => true,
				deliver: () => {},
				deliverMessage: () => true,
				deliverApproval: () => {},
				observeRunUsage: () => () => {},
				abortRun: () => {},
				releaseRun: () => {},
				control: () => ctrlA,
			};
			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: () => ({ unref() {} }) as never,
				clearTimeout: () => {},
			};
			const tgA = makeTg(sentA);
			const tgB = makeTg(sentB);
			const scA = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgrA,
				getOwnerSessionManager: () => ownerMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: deliv as never,
				ownerControl: () => ctrlA,
				now: () => clockNow,
				wakeTimers,
			});
			scA.registerChannel(tgA);
			scA.start();
			for (
				let i = 0;
				i < 40 &&
				(!new ChannelJournal(agentDir, "telegram").read().result.holder?.gen ||
					scA.getStates().find((st) => st.name === "telegram")?.state !== "armed");
				i++
			)
				await new Promise((r) => setTimeout(r, 20));
			expect(scA.getStates().find((st) => st.name === "telegram")?.state).toBe("armed");
			const expectedA1 = (
				scA as unknown as { expectedHolder: (ch: string) => ExpectedChannelHolder }
			).expectedHolder("telegram");
			const gen1 = expectedA1.gen!;

			// Start scB on same sessionId -> gen2 takes custody from scA.
			const scB = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgrB,
				getOwnerSessionManager: () => ownerMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: { ...deliv, control: () => ctrlB } as never,
				ownerControl: () => ctrlB,
				now: () => clockNow,
				wakeTimers,
			});
			scB.registerChannel(tgB);
			scB.start();
			for (
				let i = 0;
				i < 40 &&
				(new ChannelJournal(agentDir, "telegram").read().result.holder?.gen === gen1 ||
					scB.getStates().find((st) => st.name === "telegram")?.state !== "armed");
				i++
			)
				await new Promise((r) => setTimeout(r, 20));
			const expectedB = (scB as unknown as { expectedHolder: (ch: string) => ExpectedChannelHolder }).expectedHolder(
				"telegram",
			);
			expect(expectedB.gen).toBeDefined();
			expect(expectedB.gen).not.toBe(gen1);
			expect(scB.getStates().find((st) => st.name === "telegram")?.state).toBe("armed");

			const journal = new ChannelJournal(agentDir, "telegram");
			const senderDigest = ownerSenderDigest("telegram", "1001", tgB)!;
			const batchB: ChannelBatchRecord = {
				id: "b-r70-b",
				sessionId: sharedSid,
				pid: process.pid,
				holderGen: expectedB.gen,
				acceptanceId: "acc-r70-b",
				conversationKey: "conv-r70-m2",
				address: "12345",
				eventDigests: ["d-r70-b"],
				allowlisted: true,
				acceptedAt: clockNow,
				state: "accepted",
				owner: true,
				senderDigest,
			};
			const batchBLate: ChannelBatchRecord = {
				id: "b-r70-late",
				sessionId: sharedSid,
				pid: process.pid,
				holderGen: expectedB.gen,
				conversationKey: "conv-r70-m2",
				address: "12345",
				eventDigests: ["d-r70-late"],
				allowlisted: true,
				acceptedAt: clockNow - 100,
				state: "replied",
				owner: true,
				senderDigest,
				lateAnswerAfter: firstEntryId,
			};
			const cmdId = digest("cmd-r70-m2");
			journal.update(clockNow, (state) => {
				state.batches.push(batchB, batchBLate);
				state.ownerConversations = [
					{ conversationKey: "conv-r70-m2", address: "12345", senderDigest, at: clockNow },
				];
				state.ownerTaskCommands = [
					{
						id: cmdId,
						selection: { bot: "bot-a", routine: "routine-a", incarnation: "inc-a" },
						sender: senderDigest,
						conversation: "conv-r70-m2",
						address: "12345",
						admittedAt: clockNow,
						policyHash: digest("pol-r70-m2"),
						cwd,
						revision: 1,
						action: "stop",
						occurrenceIds: [],
						state: "pending",
					},
				];
			});

			// 1. Yielding A does NOT mark B's pending task command "finished" even if live() answers false; then B finishes it.
			let stopCalls = 0;
			let consumeCalls = 0;
			const taskPort = {
				getBotTeamStore: () => ({
					getRoutine: (id: string) =>
						id === "routine-a"
							? {
									routineId: "routine-a",
									incarnationId: "inc-a",
									enabled: false,
									target: { kind: "bot" as const, agentId: "bot-a" },
								}
							: undefined,
					getBot: (bot: string) => (bot === "bot-a" ? { retired: false, remote: false } : undefined),
					stopBotTask: () => {
						stopCalls += 1;
						return { kind: "paused" as const, ids: ["occ-1"] };
					},
					consumeTaskStop: () => {
						consumeCalls += 1;
					},
				}),
			} as never;
			await drainTaskControls(
				taskPort,
				journal.read().result.ownerTaskCommands!,
				journal,
				agentDir,
				"telegram",
				clockNow,
				() => false,
				async () => {
					sentA.push("should-not-reply");
				},
				undefined,
				{ expectedHolder: expectedA1, holdsJournal: () => false },
			);
			expect(stopCalls).toBe(0);
			expect(sentA).toHaveLength(0);
			expect(journal.read().result.ownerTaskCommands?.[0]?.state).toBe("pending");

			// 2. Stale A OwnerPush cannot drain B's queued notices, clear suppressed counter, or send status presentations.
			journal.update(clockNow, (state) => {
				state.ownerNotices = [{ key: "n-r70-m2", text: "Queued notice for B", at: clockNow }];
				state.ownerPushSuppressed = 3;
			});
			const pushA = (scA as unknown as { ownerPush: OwnerPush }).ownerPush;
			const pushB = (scB as unknown as { ownerPush: OwnerPush }).ownerPush;
			await pushA.drain("telegram", expectedA1);
			expect(pushA.takeSuppressed("telegram", expectedA1)).toBe(0);
			expect(
				await pushA.present(
					"telegram",
					"draft-r70-push",
					{ text: "Stale A presentation", choices: [] },
					"conv-r70-m2",
					senderDigest,
					false,
					expectedA1,
				),
			).toBe(false);
			expect(sentA).toHaveLength(0);
			expect(journal.read().result.ownerNotices).toHaveLength(1);
			expect(journal.read().result.ownerPushSuppressed).toBe(3);

			// 3. Stale A cannot claim ownership of or settle B's shared-transcript batches.
			expect((scA as unknown as { ownsBatch: (b: ChannelBatchRecord) => boolean }).ownsBatch(batchB)).toBe(false);
			expect((scB as unknown as { ownsBatch: (b: ChannelBatchRecord) => boolean }).ownsBatch(batchB)).toBe(true);
			expect(
				journal.update(clockNow, (st) =>
					applyBatchSettlement({
						journal: st,
						name: "telegram",
						batchId: batchB.id,
						state: "replied",
						usd: 0,
						draft: undefined,
						from: "accepted",
						now: clockNow,
						away: false,
						expectedHolderGen: gen1,
					}),
				).result,
			).toBe(false);
			expect(journal.read().result.batches.find((b) => b.id === batchB.id)?.state).toBe("accepted");
			await routeLateAnswers(
				(scA as unknown as { latePass: (ch: string) => never }).latePass("telegram"),
				[batchBLate],
				async (_b, txt) => {
					sentA.push(txt);
				},
			);
			expect(sentA).toHaveLength(0);
			expect(journal.read().result.batches.find((b) => b.id === batchBLate.id)?.lateAnswerAfter).toBe(firstEntryId);

			// B completes pending task command, push drain, takeSuppressed, and presentation cleanly.
			await drainTaskControls(
				taskPort,
				journal.read().result.ownerTaskCommands!,
				journal,
				agentDir,
				"telegram",
				clockNow,
				() => true,
				async (_chat, _key, text, auth) => {
					if (auth()) sentB.push(text);
				},
				undefined,
				{ expectedHolder: expectedB, holdsJournal: () => true },
			);
			expect(stopCalls).toBe(1);
			expect(consumeCalls).toBe(1);
			expect(journal.read().result.ownerTaskCommands?.[0]?.state).toBe("queued");
			expect(pushB.takeSuppressed("telegram", expectedB)).toBe(3);
			await pushB.drain("telegram", expectedB);
			expect(
				await pushB.present(
					"telegram",
					"draft-r70-push",
					{ text: "Valid B presentation", choices: [] },
					"conv-r70-m2",
					senderDigest,
					false,
					expectedB,
				),
			).toBe(true);
			expect(journal.read().result.ownerNotices).toBeUndefined();
			expect(journal.read().result.ownerPushSuppressed).toBeUndefined();
			expect(sentB).toContain("Queued notice for B");
			expect(sentB).toContain("Valid B presentation");

			// 4. Reacquire A (gen3): callback captured under gen1 STILL fails canCommit/isStillHeld even after A holds gen3.
			await scB.stop();
			(scA as unknown as { refreshChannels: () => void }).refreshChannels();
			for (
				let i = 0;
				i < 40 &&
				(!journal.read().result.holder?.gen ||
					scA.getStates().find((st) => st.name === "telegram")?.state !== "armed");
				i++
			)
				await new Promise((r) => setTimeout(r, 20));
			expect(scA.getStates().find((st) => st.name === "telegram")?.state).toBe("armed");
			const expectedA3 = (
				scA as unknown as { expectedHolder: (ch: string) => ExpectedChannelHolder }
			).expectedHolder("telegram");
			expect(expectedA3.gen).toBeDefined();
			expect(expectedA3.gen).not.toBe(gen1);
			expect(expectedA3.gen).not.toBe(expectedB.gen);

			// Seed pending approve for gen3 vs gen1 check: start runOwnerControl under gen1-equivalent by stopping scA? No:
			// capture runOwnerControl under current expectedA3 (gen3), let a third session take over and drop so A reacquires gen4!
			const ctrlDigest = "d-r70-cap";
			journal.update(clockNow, (state) => {
				state.pendingControls = [
					{
						event: {
							conversationKey: "conv-r70-m2",
							text: `approve ${draftCap.id}`,
							eventId: "ev-r70-cap",
							senderId: "1001",
							senderLabel: "owner",
							verified: true,
							address: "12345",
							kind: "message",
							receivedAt: clockNow,
							privateChat: true,
							forwarded: false,
						},
						eventDigest: ctrlDigest,
						senderDigest,
						control: { kind: "approve", draftId: draftCap.id },
						admittedAt: clockNow,
						ownerSessionId: ownerMgr.getSessionId(),
					},
				];
			});
			const runPending = (
				scA as unknown as {
					runOwnerControl: (ch: string, pending: unknown, prov: unknown) => Promise<boolean>;
				}
			).runOwnerControl("telegram", journal.read().result.pendingControls![0]!, tgA);
			for (let i = 0; i < 30 && !commitCanCommit; i++) await new Promise((r) => setTimeout(r, 20));
			expect(commitCanCommit!()).toBe(true);

			// Preempt A (gen3) via scC, then stop scC and let A reacquire gen4: captured canCommit (bound to gen3) MUST stay false!
			const mgrC = { ...mgrB, getSessionId: () => sharedSid };
			const scC = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgrC as unknown as SessionManager,
				getOwnerSessionManager: () => ownerMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => clockNow,
				wakeTimers,
			});
			scC.registerChannel(makeTg([]));
			scC.start();
			for (let i = 0; i < 30 && journal.read().result.holder?.gen === expectedA3.gen; i++)
				await new Promise((r) => setTimeout(r, 20));
			await scC.stop();
			(scA as unknown as { refreshChannels: () => void }).refreshChannels();
			for (
				let i = 0;
				i < 40 &&
				(!journal.read().result.holder?.gen ||
					scA.getStates().find((st) => st.name === "telegram")?.state !== "armed");
				i++
			)
				await new Promise((r) => setTimeout(r, 20));
			const expectedA4 = (
				scA as unknown as { expectedHolder: (ch: string) => ExpectedChannelHolder }
			).expectedHolder("telegram");
			expect(expectedA4.gen).toBeDefined();
			expect(expectedA4.gen).not.toBe(expectedA3.gen);
			expect((scA as unknown as { holdsJournal: (ch: string) => boolean }).holdsJournal("telegram")).toBe(true);
			expect(commitCanCommit!()).toBe(false);

			resolveCommit!({ result: "approved", decided: true, persisted: true });
			await runPending;
			expect(releasedCommitRef).toBe(digest(`telegram:approval:${draftCap.id}:${ctrlDigest}`).slice(0, 24));
			expect(sentA).toHaveLength(0);
			await scA.stop();
		} finally {
			takeOrphanedControlRecovery(join(dir, "agent"));
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 15_000);

	it("recovers stopped-local and dead-PID tagged batches and terminal late-cursors while protecting live foreground custody on away stop (Round 71 M1 & M2)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-r71-m1m2-"));
		const agentDir = join(dir, "agent");
		const cwd = join(dir, "cwd");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		try {
			const channelsPath = join(agentDir, "channels");
			mkdirSync(channelsPath, { recursive: true });
			writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
				mode: 0o600,
			});
			chmodSync(join(channelsPath, "telegram.token"), 0o600);
			const clockNow = 67_000_000;
			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (fn, ms) => setTimeout(fn, ms) as never,
				clearTimeout: (handle) => clearTimeout(handle as never),
			};
			const policies = resolveChannelPolicies([
				{
					telegram: {
						mode: "explicit",
						allowedSenders: ["1001"],
						ownerSenders: ["1001"],
					},
				},
			]);
			const resolvedTg = (() => {
				const r = policies.get("telegram")!;
				return r.kind === "policy" ? r.policy : undefined;
			})()!;
			const makeTg = (sent: string[]) => {
				let polls = 0;
				const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
					agentDir,
					warn: () => {},
					fetch: async (url, init) => {
						if (String(url).endsWith("/getUpdates")) {
							polls += 1;
							if (polls === 1) {
								return new Response(JSON.stringify({ ok: true, result: [] }), {
									status: 200,
									headers: { "content-type": "application/json" },
								});
							}
							return new Promise<Response>((_res, rej) => {
								const sig = init?.signal;
								if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
								sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
									once: true,
								});
							});
						}
						const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
						sent.push(parsed.text ?? "");
						return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					},
				})!;
				prov.send = async (req) => {
					if (req.authorize && !req.authorize()) throw new ChannelAuthorizationError("telegram");
					sent.push(req.text);
					return undefined;
				};
				return prov;
			};
			const makeUsage = () => ({
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			});
			const mgrShared = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess-shared")));
			const sharedSid = mgrShared.getSessionId();
			const ownerMgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess-owner")));
			const appendOwnerTurn = (ref: string, promptText: string, answerText: string, lateText?: string) => {
				const userMsg = {
					role: "user" as const,
					content: [{ type: "text" as const, text: promptText }],
					timestamp: clockNow - 400,
				};
				stampTurnOrigin(userMsg, ownerChannelTurnOrigin({ channel: "telegram", ref }));
				ownerMgr.appendMessage(userMsg);
				const firstAsstId = ownerMgr.appendMessage({
					role: "assistant",
					content: [{ type: "text", text: answerText }],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					usage: makeUsage(),
					stopReason: lateText ? "toolUse" : "stop",
					timestamp: clockNow - 300,
				});
				if (lateText) {
					ownerMgr.appendMessage({
						role: "assistant",
						content: [{ type: "text", text: lateText }],
						api: "anthropic-messages",
						provider: "anthropic",
						model: "claude-sonnet-4-5",
						usage: makeUsage(),
						stopReason: "stop",
						timestamp: clockNow - 200,
					});
				}
				return firstAsstId;
			};
			const lateFirstA = appendOwnerTurn(
				"b-r71-late-local",
				"late local prompt",
				"Interim local answer",
				"Recovered late answer from stopped local A",
			);
			const lateFirstRemote = appendOwnerTurn(
				"b-r71-late-deadpid",
				"late remote prompt",
				"Interim remote answer",
				"Recovered late answer from dead PID",
			);
			appendOwnerTurn("b-r71-acc-local", "acc local prompt", "Recovered accepted answer from stopped local A");
			appendOwnerTurn("b-r71-acc-deadpid", "acc remote prompt", "Recovered accepted answer from dead PID");

			const mgrAlias = {
				getSessionId: () => sharedSid,
				getCwd: () => mgrShared.getCwd(),
				getSessionFile: () => mgrShared.getSessionFile(),
				getBranch: () => mgrShared.getBranch(),
				getHeader: () => mgrShared.getHeader(),
				getEntries: () => mgrShared.getEntries(),
				isPersisted: () => mgrShared.isPersisted(),
				isPersistenceStateUncertain: () => mgrShared.isPersistenceStateUncertain(),
				getLeafId: () => mgrShared.getLeafId(),
				isEntryPersisted: (id: string) => mgrShared.isEntryPersisted(id),
				onEntriesPersisted: () => () => {},
			} as unknown as SessionManager;

			let onLateQuery: ((ref: string) => void) | undefined;
			const ctrlM1: OwnerChannelControl = {
				drafts: () => [],
				approve: () => "absent",
				deny: () => "absent",
				lateAnswer: (_ch, ref) => {
					onLateQuery?.(ref);
					if (ref === "b-r71-late-local")
						return { state: "ready", text: "Recovered late answer from stopped local A", spend: [] };
					if (ref === "b-r71-late-deadpid")
						return { state: "ready", text: "Recovered late answer from dead PID", spend: [] };
					return { state: "ready", text: "Should NOT send after gen mutation", spend: [] };
				},
				waiting: () => ({ sessionId: sharedSid, cwd, work: { busy: false, phase: "idle" }, calls: [] }),
				onDraftHeld: () => () => {},
			};
			const delivM1 = {
				holdsForeground: () => false,
				holdMeteredMoves: () => () => {},
				isOwnerChannelLive: () => true,
				deliver: () => {},
				deliverMessage: () => true,
				deliverApproval: () => {},
				observeRunUsage: () => () => {},
				abortRun: () => {},
				releaseRun: () => {},
				control: () => ctrlM1,
			};

			// M1: Start scA, record its gen, stop scA cleanly, then seed stopped-local (same sessionId + same pid + genA1)
			// and dead-remote-PID (pid: 999999) accepted & terminal late-cursor batches.
			const sentA: string[] = [];
			const tgA = makeTg(sentA);
			const senderDigest = ownerSenderDigest("telegram", "1001", tgA)!;
			const scA = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgrShared,
				getOwnerSessionManager: () => ownerMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: delivM1 as never,
				ownerControl: () => ctrlM1,
				now: () => clockNow,
				wakeTimers,
			});
			scA.registerChannel(tgA);
			scA.start();
			const journal = new ChannelJournal(agentDir, "telegram");
			for (
				let i = 0;
				i < 40 &&
				(!journal.read().result.holder?.gen ||
					scA.getStates().find((st) => st.name === "telegram")?.state !== "armed");
				i++
			)
				await new Promise((r) => setTimeout(r, 20));
			const genA1 = journal.read().result.holder!.gen!;
			await scA.stop();

			const accLocal: ChannelBatchRecord = {
				id: "b-r71-acc-local",
				sessionId: sharedSid,
				ownerSessionId: ownerMgr.getSessionId(),
				pid: process.pid,
				holderGen: genA1,
				acceptanceId: "acc-r71-1",
				conversationKey: "conv-r71-m1",
				address: "12345",
				eventDigests: ["d-r71-1"],
				allowlisted: true,
				acceptedAt: clockNow - 100,
				state: "accepted",
				owner: true,
				senderDigest,
			};
			const accDeadPid: ChannelBatchRecord = {
				id: "b-r71-acc-deadpid",
				sessionId: sharedSid,
				ownerSessionId: ownerMgr.getSessionId(),
				pid: 999_999,
				holderGen: "dead-remote-gen",
				acceptanceId: "acc-r71-2",
				conversationKey: "conv-r71-m1",
				address: "12345",
				eventDigests: ["d-r71-2"],
				allowlisted: true,
				acceptedAt: clockNow - 90,
				state: "accepted",
				owner: true,
				senderDigest,
			};
			const lateLocal: ChannelBatchRecord = {
				id: "b-r71-late-local",
				sessionId: sharedSid,
				ownerSessionId: ownerMgr.getSessionId(),
				pid: process.pid,
				holderGen: genA1,
				acceptanceId: "acc-r71-3",
				conversationKey: "conv-r71-m1",
				address: "12345",
				eventDigests: ["d-r71-3"],
				allowlisted: true,
				acceptedAt: clockNow - 80,
				state: "replied",
				owner: true,
				senderDigest,
				lateAnswerAfter: lateFirstA,
			};
			const lateDeadPid: ChannelBatchRecord = {
				id: "b-r71-late-deadpid",
				sessionId: sharedSid,
				ownerSessionId: ownerMgr.getSessionId(),
				pid: 999_999,
				holderGen: "dead-remote-gen",
				acceptanceId: "acc-r71-4",
				conversationKey: "conv-r71-m1",
				address: "12345",
				eventDigests: ["d-r71-4"],
				allowlisted: true,
				acceptedAt: clockNow - 70,
				state: "drafted",
				owner: true,
				senderDigest,
				lateAnswerAfter: lateFirstRemote,
			};
			const lateMutated: ChannelBatchRecord = {
				id: "b-r71-late-mutated",
				sessionId: sharedSid,
				ownerSessionId: ownerMgr.getSessionId(),
				pid: process.pid,
				holderGen: "expected-gen-before-race",
				acceptanceId: "acc-before-race",
				conversationKey: "conv-r71-m1",
				address: "12345",
				eventDigests: ["d-r71-5"],
				allowlisted: true,
				acceptedAt: clockNow - 60,
				state: "replied",
				owner: true,
				senderDigest,
				lateAnswerAfter: lateFirstA,
			};
			appendOwnerTurn("b-r71-late-mutated", "mutated prompt", "Interim", "Should NOT send after gen mutation");
			expect(batchMayAnswer(accLocal, accLocal.pid, clockNow)).toBe(false);
			expect(batchMayAnswer(accDeadPid, accDeadPid.pid, clockNow)).toBe(false);

			journal.update(clockNow, (state) => {
				state.batches.push(accLocal, accDeadPid, lateLocal, lateDeadPid);
			});

			// Start scB sharing sharedSid: adopts stopped-local AND dead-PID accepted & terminal late-cursor batches,
			// settles both accepted replies and routes both late answers cleanly.
			const sentB: string[] = [];
			const tgB = makeTg(sentB);
			const scB = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgrAlias,
				getOwnerSessionManager: () => ownerMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: delivM1 as never,
				ownerControl: () => ctrlM1,
				now: () => clockNow,
				wakeTimers,
			});
			scB.registerChannel(tgB);
			scB.start();
			for (
				let i = 0;
				i < 40 && (scB.getStates().find((st) => st.name === "telegram")?.state !== "armed" || sentB.length < 4);
				i++
			)
				await new Promise((r) => setTimeout(r, 30));
			const genB = journal.read().result.holder!.gen!;
			expect(genB).not.toBe(genA1);
			expect(sentB).toEqual(
				expect.arrayContaining([
					expect.stringContaining("Recovered accepted answer from stopped local A"),
					expect.stringContaining("Recovered accepted answer from dead PID"),
					expect.stringContaining("Recovered late answer from stopped local A"),
					expect.stringContaining("Recovered late answer from dead PID"),
				]),
			);
			const afterM1 = journal.read().result.batches;
			for (const id of ["b-r71-acc-local", "b-r71-acc-deadpid", "b-r71-late-local", "b-r71-late-deadpid"]) {
				const b = afterM1.find((row) => row.id === id);
				expect(b?.state).toBe(id === "b-r71-late-deadpid" ? "drafted" : "replied");
				expect(b?.holderGen).toBe(genB);
				expect(b?.lateAnswerAfter).toBeUndefined();
			}

			// Verify routeLateAnswers refuses committing settlement if batch holderGen/acceptanceId mutates mid-flight!
			journal.update(clockNow, (state) => {
				state.batches.push({ ...lateMutated, holderGen: genB });
			});
			const raceRow = journal.read().result.batches.find((b) => b.id === "b-r71-late-mutated")!;
			let lateSendCount = 0;
			// Mutate acceptanceId inside readLateAnswer (before routeLateAnswers enters its locked journal.update)
			// so routeLateAnswers detects the mismatched acceptanceId and refuses both settlement and delivery!
			onLateQuery = (ref) => {
				if (ref !== "b-r71-late-mutated") return;
				journal.update(clockNow, (st) => {
					const row = st.batches.find((b) => b.id === "b-r71-late-mutated");
					if (row) (row as { acceptanceId?: string }).acceptanceId = "acc-after-race";
				});
			};
			await routeLateAnswers(
				(scB as unknown as { latePass: (ch: string) => never }).latePass("telegram"),
				[raceRow],
				async () => {
					lateSendCount += 1;
				},
			);
			onLateQuery = undefined;
			expect(lateSendCount).toBe(0);
			expect(journal.read().result.batches.find((b) => b.id === "b-r71-late-mutated")?.lateAnswerAfter).toBe(
				lateFirstA,
			);

			// M2: Away host sharing sessionId stops while live foreground scB holds channel and accepted batch with genB.
			// scA.stop() triggers settleOnClose -> settleClosedChannelBatches, which MUST leave scB's batch untouched!
			const awaySc = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgrAlias,
				getOwnerSessionManager: () => ownerMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: delivM1 as never,
				ownerControl: () => ctrlM1,
				away: { isShuttingDown: () => false } as never,
				now: () => clockNow,
				wakeTimers,
			});
			awaySc.registerChannel(makeTg([]));
			awaySc.start();
			// Seed an active foreground accepted batch belonging to live scB (holderGen === genB).
			journal.update(clockNow, (state) => {
				state.holder = { sessionId: sharedSid, pid: process.pid, gen: genB };
				state.batches.push({
					id: "b-r71-live-fg",
					sessionId: sharedSid,
					ownerSessionId: ownerMgr.getSessionId(),
					pid: process.pid,
					holderGen: genB,
					acceptanceId: "acc-r71-live-fg",
					conversationKey: "conv-r71-m2",
					address: "12345",
					eventDigests: ["d-r71-live-fg"],
					allowlisted: true,
					acceptedAt: clockNow,
					state: "accepted",
					owner: true,
					senderDigest,
				});
			});
			expect(
				(awaySc as unknown as { ownsBatch: (b: ChannelBatchRecord) => boolean }).ownsBatch(
					journal.read().result.batches.find((b) => b.id === "b-r71-live-fg")!,
				),
			).toBe(false);
			await awaySc.stop();
			const fgBatchAfterAwayStop = journal.read().result.batches.find((b) => b.id === "b-r71-live-fg");
			expect(fgBatchAfterAwayStop?.state).toBe("accepted");
			expect(fgBatchAfterAwayStop?.recovering).toBeUndefined();

			await scB.stop();
		} finally {
			takeOrphanedControlRecovery(join(dir, "agent"));
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("enforces OwnerPush notice drain custody handoff, proved-unsent vs ambiguous push claim release, non-serving push queueing, notice-only EIO fault wake, and stale receiver non-ignition (Round 71 M3 & Low 1)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-r71-m3-low1-"));
		const agentDir = join(dir, "agent");
		const cwd = join(dir, "cwd");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		try {
			const channelsPath = join(agentDir, "channels");
			mkdirSync(channelsPath, { recursive: true });
			writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
				mode: 0o600,
			});
			chmodSync(join(channelsPath, "telegram.token"), 0o600);
			let clockNow = 68_000_000;
			const scheduledWakes: Array<{ cb: () => void; ms: number }> = [];
			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (fn, ms) => {
					scheduledWakes.push({ cb: fn, ms });
					return setTimeout(fn, ms) as never;
				},
				clearTimeout: (handle) => clearTimeout(handle as never),
			};
			const policies = resolveChannelPolicies([
				{
					telegram: {
						mode: "explicit",
						allowedSenders: ["1001"],
						ownerSenders: ["1001"],
						ownerPushPerHour: 10,
					},
				},
			]);
			const resolvedTg = (() => {
				const r = policies.get("telegram")!;
				return r.kind === "policy" ? r.policy : undefined;
			})()!;
			const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess")));
			const ownerMgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess-owner")));

			let releaseFirstSendA: (() => void) | undefined;
			let firstSendEntered = false;
			const sentA: string[] = [];
			const sentB: string[] = [];
			let failBMode: "none" | "unsent" | "unknown" = "none";

			const makeTg = (onSend: (text: string) => Promise<void>) => {
				let polls = 0;
				const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
					agentDir,
					warn: () => {},
					fetch: async (url, init) => {
						if (String(url).endsWith("/getUpdates")) {
							polls += 1;
							if (polls === 1) {
								return new Response(JSON.stringify({ ok: true, result: [] }), {
									status: 200,
									headers: { "content-type": "application/json" },
								});
							}
							return new Promise<Response>((_res, rej) => {
								const sig = init?.signal;
								if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
								sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
									once: true,
								});
							});
						}
						const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
						await onSend(parsed.text ?? "");
						return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					},
				})!;
				// Override send directly so authorize() and typed ChannelSendError / timing bypass SendPacer cleanly.
				const baseSend = prov.send.bind(prov);
				prov.send = async (req) => {
					if (!req.authorize?.()) throw new ChannelAuthorizationError("telegram");
					await onSend(req.text);
					return undefined;
				};
				void baseSend;
				return prov;
			};

			const tgA = makeTg(async (text) => {
				if (!firstSendEntered) {
					firstSendEntered = true;
					await new Promise<void>((res) => {
						releaseFirstSendA = res;
					});
					throw new ChannelAuthorizationError("telegram");
				}
				sentA.push(text);
			});
			const tgB = makeTg(async (text) => {
				if (failBMode === "unsent") throw new ChannelSendError("pre-wire failure", "unsent");
				if (failBMode === "unknown") throw new ChannelSendError("ambiguous timeout", "unknown");
				sentB.push(text);
			});

			const warnsA: string[] = [];
			const warnsB: string[] = [];
			const ctrlM3: OwnerChannelControl = {
				drafts: () => [],
				approve: () => "absent",
				deny: () => "absent",
				waiting: () => ({ sessionId: mgr.getSessionId(), cwd, work: { busy: false, phase: "idle" }, calls: [] }),
				onDraftHeld: () => () => {},
			};
			const delivM3 = {
				holdsForeground: () => false,
				holdMeteredMoves: () => () => {},
				isOwnerChannelLive: () => true,
				deliver: () => {},
				deliverMessage: () => true,
				deliverApproval: () => {},
				observeRunUsage: () => () => {},
				abortRun: () => {},
				releaseRun: () => {},
				control: () => ctrlM3,
			};
			const scA = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr,
				getOwnerSessionManager: () => ownerMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: (m) => warnsA.push(m),
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: delivM3 as never,
				ownerControl: () => ctrlM3,
				now: () => clockNow,
				wakeTimers,
			});
			scA.registerChannel(tgA);
			scA.start();
			const journal = new ChannelJournal(agentDir, "telegram");
			for (
				let i = 0;
				i < 40 &&
				(!journal.read().result.holder?.gen ||
					scA.getStates().find((st) => st.name === "telegram")?.state !== "armed");
				i++
			)
				await new Promise((r) => setTimeout(r, 20));
			const expectedA = (scA as unknown as { expectedHolder: (ch: string) => ExpectedChannelHolder }).expectedHolder(
				"telegram",
			);
			const senderDigest = ownerSenderDigest("telegram", "1001", tgA)!;
			journal.update(clockNow, (state) => {
				state.ownerConversations = [
					{ conversationKey: "conv-r71-m3", address: "12345", senderDigest, at: clockNow },
				];
				state.ownerNotices = [
					{ key: "n-r71-1", text: "Notice one", at: clockNow },
					{ key: "n-r71-2", text: "Notice two", at: clockNow + 1 },
				];
			});

			// M3(a) Part 1: Start A's drain -> pops n-r71-1 and suspends inside tgA.send.
			const pushA = (scA as unknown as { ownerPush: OwnerPush }).ownerPush;
			const drainAPromise = pushA.drain("telegram", expectedA);
			for (let i = 0; i < 40 && !firstSendEntered; i++) await new Promise((r) => setTimeout(r, 10));
			expect(firstSendEntered).toBe(true);

			// Hand off custody to scB while scA's n1 send is in flight.
			const scB = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr,
				getOwnerSessionManager: () => ownerMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: (m) => warnsB.push(m),
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: delivM3 as never,
				ownerControl: () => ctrlM3,
				now: () => clockNow,
				wakeTimers,
			});
			scB.registerChannel(tgB);
			scB.start();
			for (
				let i = 0;
				i < 40 &&
				(journal.read().result.holder?.gen === expectedA.gen ||
					scB.getStates().find((st) => st.name === "telegram")?.state !== "armed");
				i++
			)
				await new Promise((r) => setTimeout(r, 20));
			const expectedB = (scB as unknown as { expectedHolder: (ch: string) => ExpectedChannelHolder }).expectedHolder(
				"telegram",
			);

			// Wait for B's startup drain of n-r71-2 to finish, then release A's suspended n-r71-1 send ->
			// A fails authorization (unsent), releases n-r71-1 claim, re-queues n-r71-1 without consuming n-r71-2, and exits.
			for (let i = 0; i < 20 && sentB.length < 1; i++) await new Promise((r) => setTimeout(r, 20));
			releaseFirstSendA!();
			expect(await drainAPromise).toBe(true);
			expect(sentA).toHaveLength(0);

			// B drains re-queued n-r71-1 cleanly!
			const pushB = (scB as unknown as { ownerPush: OwnerPush }).ownerPush;
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentB).toEqual(["Notice two", "Notice one"]);

			// M3(a) Part 2: Proved-unsent releases push claim & re-queues notice at front; ambiguous failure fences push claim!
			sentB.length = 0;
			journal.update(clockNow, (state) => {
				state.ownerNotices = [
					{ key: "n-r71-unsent", text: "Retryable notice", at: clockNow + 10 },
					{ key: "n-r71-ambig", text: "Ambiguous notice", at: clockNow + 11 },
				];
			});
			failBMode = "unsent";
			await pushB.drain("telegram", expectedB);
			const afterUnsent = journal.read().result;
			expect(afterUnsent.ownerNotices?.map((n) => n.key)).toEqual(["n-r71-unsent", "n-r71-ambig"]);
			expect(afterUnsent.ownerNotices?.find((n) => n.key === "n-r71-unsent")?.attempts).toBe(1);
			expect(afterUnsent.ownerNotices?.find((n) => n.key === "n-r71-unsent")?.retryAt).toBe(68_001_000);
			expect(afterUnsent.ownerPushes?.some((p) => p.k === "push:n-r71-unsent")).toBe(false);

			failBMode = "none";
			// Before backoff elapses, n-r71-unsent remains gated behind retryAt while n-r71-ambig drains cleanly.
			await pushB.drain("telegram", expectedB);
			expect(sentB).toEqual(["Ambiguous notice"]);
			clockNow += 1_000;
			await pushB.drain("telegram", expectedB);
			expect(sentB).toEqual(["Ambiguous notice", "Retryable notice"]);

			// Test ambiguous failure leaves push claim fenced and drops notice so it cannot resend automatically.
			sentB.length = 0;
			journal.update(clockNow, (state) => {
				state.ownerNotices = [{ key: "n-r71-ambig-only", text: "Uncertain notice", at: clockNow + 12 }];
			});
			failBMode = "unknown";
			await pushB.drain("telegram", expectedB);
			failBMode = "none";
			const afterAmbig = journal.read().result;
			expect(afterAmbig.ownerNotices ?? []).toHaveLength(0);
			expect(afterAmbig.ownerPushes?.some((p) => p.k === "push:n-r71-ambig-only")).toBe(true);
			await pushB.drain("telegram", expectedB);
			expect(sentB).toHaveLength(0);

			// M3(b): Non-serving scA calling ownerPush.push queues into ownerNotices instead of claiming ownerPushes,
			// and live scB drains it cleanly!
			expect(await pushA.push("telegram", "n-r71-nonserving", "Queued while non-serving", expectedA)).toBe(false);
			const queuedState = journal.read().result;
			expect(queuedState.ownerNotices?.some((n) => n.key === "n-r71-nonserving")).toBe(true);
			expect(queuedState.ownerPushes?.some((p) => p.k === "push:n-r71-nonserving")).toBe(false);
			await pushB.drain("telegram", expectedB);
			expect(sentB).toContain("Queued while non-serving");

			// Low 1: Stale receiver A delivering an unparsable/invalid event after B took custody MUST NOT increment ignoredTotal or warn!
			await (scA as unknown as { receive: (ch: string, raw: unknown) => Promise<void> }).receive("telegram", {
				invalid: true,
			});
			expect(journal.read().result.ignoredTotal).toBe(0);
			expect(warnsA.filter((w) => w.includes("ignored"))).toHaveLength(0);

			// M3(c): Notice-only watcher EIO triggers onFault -> armFaultWake, and drains once storage recovers!
			sentB.length = 0;
			journal.update(clockNow, (state) => {
				state.ownerNotices = [{ key: "n-r71-eio", text: "Notice after EIO recovery", at: clockNow + 20 }];
			});
			const jB = (scB as unknown as { journal: (ch: string) => ChannelJournal }).journal("telegram");
			const origUpdate = jB.update.bind(jB);
			let injectNoticeEio = true;
			vi.spyOn(jB, "update").mockImplementation((nowArg, fnArg) => {
				if (injectNoticeEio) {
					injectNoticeEio = false;
					throw Object.assign(new Error("EIO"), { code: "EIO" });
				}
				return origUpdate(nowArg, fnArg);
			});
			const prevWakeCount = scheduledWakes.length;
			await (scB as unknown as { work: () => Promise<void> }).work();
			// First drain call hit EIO -> armed fault wake! Clear EIO and re-run work (simulating wake callback).
			expect(scheduledWakes.length).toBeGreaterThan(prevWakeCount);
			clockNow += 1_000;
			await (scB as unknown as { work: () => Promise<void> }).work();
			expect(sentB).toContain("Notice after EIO recovery");

			await scA.stop();
			await scB.stop();
		} finally {
			takeOrphanedControlRecovery(join(dir, "agent"));
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("preserves drop settlement retry across lapse replies, fences drainTaskControls external mutations under cross-holder takeover, and bounds manual settleDraft custody (Round 71 M4, M5 & M6)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-r71-m4m5m6-"));
		const agentDir = join(dir, "agent");
		const cwd = join(dir, "cwd");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		try {
			const channelsPath = join(agentDir, "channels");
			mkdirSync(channelsPath, { recursive: true });
			writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
				mode: 0o600,
			});
			chmodSync(join(channelsPath, "telegram.token"), 0o600);
			const clockNow = 69_000_000;
			const journal = new ChannelJournal(agentDir, "telegram");
			const policies = resolveChannelPolicies([
				{
					telegram: {
						mode: "explicit",
						allowedSenders: ["1001"],
						ownerSenders: ["1001"],
					},
				},
			]);
			const resolvedTg = (() => {
				const r = policies.get("telegram")!;
				return r.kind === "policy" ? r.policy : undefined;
			})()!;

			// M4: Running-session dropped approval settles once EIO clears, even when lapse reply runs in between!
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				const sid = "sess-r71-m4";
				const holderM4: ExpectedChannelHolder = {
					sessionId: sid,
					pid: process.pid,
					gen: "gen-m4",
					acceptanceId: "acc-m4",
				};
				const eventDigest = digest("ev-r71-m4");
				const batchId = "b-r71-m4";
				journal.update(clockNow, (state) => {
					state.holder = { sessionId: sid, pid: process.pid, gen: "gen-m4" };
					state.pendingControls = [
						{
							event: {
								eventId: "ev-r71-m4",
								conversationKey: "conv-m4",
								address: "12345",
								senderId: "1001",
								senderLabel: "owner",
								verified: true,
								kind: "message",
								text: "approve draft-m4",
								receivedAt: clockNow,
								privateChat: true,
								forwarded: false,
							},
							eventDigest,
							senderDigest: "sd-m4",
							control: { kind: "approve", draftId: "draft-m4" },
							admittedAt: clockNow,
							ownerSessionId: sid,
							replyPendingBy: {
								sessionId: sid,
								pid: process.pid,
								at: clockNow,
								gen: "gen-m4",
								acceptanceId: "acc-m4",
							},
						},
					];
					state.batches.push({
						id: batchId,
						sessionId: sid,
						ownerSessionId: sid,
						pid: process.pid,
						holderGen: "gen-m4",
						acceptanceId: "acc-m4",
						conversationKey: "conv-m4",
						address: "12345",
						eventDigests: [eventDigest],
						allowlisted: true,
						acceptedAt: clockNow,
						state: "accepted",
						owner: true,
						senderDigest: "sd-m4",
						approval: "draft-m4",
					});
				});

				const origUpdate = journal.update.bind(journal);
				let failDropWrite = true;
				const updateSpy = vi.spyOn(journal, "update").mockImplementation((ts, fn) => {
					if (failDropWrite) {
						failDropWrite = false;
						throw Object.assign(new Error("EIO"), { code: "EIO" });
					}
					return origUpdate(ts, fn);
				});
				let errorCount = 0;
				settleDroppedApprovalWithRetry({
					journal,
					ref: batchId,
					eventDigest,
					attemptHolder: holderM4,
					clearFence: false,
					now: () => clockNow,
					isHeldInSession: () => false,
					settleBatch: (st, id, ts, expectedGen, expectedAcc) =>
						applyBatchSettlement({
							journal: st,
							name: "telegram",
							batchId: id,
							state: "unanswered",
							usd: 0,
							draft: undefined,
							from: "accepted",
							now: ts,
							away: false,
							expectedHolderGen: expectedGen,
							expectedAcceptanceId: expectedAcc,
						}),
					onError: () => {
						errorCount += 1;
					},
				});
				expect(errorCount).toBe(1);
				updateSpy.mockRestore();

				// Immediate lapse reply + completion calls cancelControlFenceRetries(journal.path, eventDigest).
				// That MUST preserve the `drop:${eventDigest}` settlement retry timer!
				expect(recordControlDecisionReply(journal, holderM4, eventDigest, "Lapsed.", clockNow)).toBe("recorded");
				completeDeferredOwnerControl(journal, eventDigest, clockNow);
				expect(journal.read().result.batches.find((b) => b.id === batchId)?.state).toBe("accepted");

				vi.advanceTimersByTime(1_050);
				expect(journal.read().result.batches.find((b) => b.id === batchId)?.state).toBe("unanswered");

				// Also verify cancelDropSettlementRetry explicitly cancels a pending drop: retry when called directly.
				journal.update(clockNow, (state) => {
					state.batches.push({
						id: "b-r71-m4-cancel",
						sessionId: sid,
						ownerSessionId: sid,
						pid: process.pid,
						holderGen: "gen-m4",
						acceptanceId: "acc-m4-cancel",
						conversationKey: "conv-m4",
						address: "12345",
						eventDigests: ["dig-m4-cancel"],
						allowlisted: true,
						acceptedAt: clockNow,
						state: "accepted",
						owner: true,
						senderDigest: "sd-m4",
						approval: "draft-m4-cancel",
					});
				});
				let failCancelWrite = true;
				const cancelSpy = vi.spyOn(journal, "update").mockImplementation((ts, fn) => {
					if (failCancelWrite) {
						failCancelWrite = false;
						throw Object.assign(new Error("EIO"), { code: "EIO" });
					}
					return origUpdate(ts, fn);
				});
				settleDroppedApprovalWithRetry({
					journal,
					ref: "b-r71-m4-cancel",
					eventDigest: "dig-m4-cancel",
					attemptHolder: holderM4,
					clearFence: false,
					now: () => clockNow,
					isHeldInSession: () => false,
					settleBatch: (st, id, ts, expectedGen, expectedAcc) =>
						applyBatchSettlement({
							journal: st,
							name: "telegram",
							batchId: id,
							state: "unanswered",
							usd: 0,
							draft: undefined,
							from: "accepted",
							now: ts,
							away: false,
							expectedHolderGen: expectedGen,
							expectedAcceptanceId: expectedAcc,
						}),
				});
				cancelSpy.mockRestore();
				cancelDropSettlementRetry(journal.path, "dig-m4-cancel", holderM4);
				vi.advanceTimersByTime(1_050);
				expect(journal.read().result.batches.find((b) => b.id === "b-r71-m4-cancel")?.state).toBe("accepted");
			} finally {
				vi.useRealTimers();
			}

			// M5: drainTaskControls cross-holder takeover, live foreign claimedBy fencing, and dead-claimant recovery.
			{
				const expectedA: ExpectedChannelHolder = { sessionId: "sess-m5-a", pid: process.pid, gen: "gen-m5-a" };
				const expectedB: ExpectedChannelHolder = { sessionId: "sess-m5-b", pid: process.pid, gen: "gen-m5-b" };
				const cmdId = digest("cmd-r71-m5");
				const selection = { bot: "bot-m5", routine: "rt-m5", incarnation: "inc-m5" };
				journal.update(clockNow, (state) => {
					state.holder = { sessionId: expectedA.sessionId, pid: process.pid, gen: expectedA.gen };
					state.ownerTaskCommands = [
						{
							id: cmdId,
							action: "stop",
							selection,
							revision: 1,
							occurrenceIds: [],
							refs: [],
							admittedAt: clockNow,
							conversation: "conv-m5",
							address: "12345",
							sender: "sd-m5",
							policyHash: digest("ph-m5"),
							state: "pending",
							cwd,
						},
					];
				});

				const stopKeys: string[] = [];
				const consumeKeys: string[] = [];
				const taskPort = {
					getBotTeamStore: () => ({
						getRoutine: () => ({ id: "rt-m5", enabled: false }),
						stopBotTask: (req: { readonly key: string }) => {
							stopKeys.push(req.key);
							return { kind: "paused" as const, ids: [] };
						},
						consumeTaskStop: (key: string) => {
							consumeKeys.push(key);
						},
					}),
				} as never;

				// (1) Takeover occurs right before stopBotTask: holdsJournal drops to false inside live(),
				// so drainTaskControls aborts cleanly with ZERO bot/routine mutations and releases claimedBy!
				let holdsA = true;
				const repliesM5: string[] = [];
				await drainTaskControls(
					taskPort,
					journal.read().result.ownerTaskCommands!,
					journal,
					agentDir,
					"telegram",
					clockNow,
					() => {
						holdsA = false;
						journal.update(clockNow, (st) => {
							st.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
						});
						return true;
					},
					async (_c, _k, text) => {
						repliesM5.push(text);
					},
					undefined,
					{ expectedHolder: expectedA, holdsJournal: () => holdsA },
				);
				expect(stopKeys).toHaveLength(0);
				expect(consumeKeys).toHaveLength(0);
				expect(repliesM5).toHaveLength(0);
				// Note: since A lost holder custody when releasing, switch claim to test (2) live foreign claimedBy fencing.
				journal.update(clockNow, (st) => {
					st.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
					st.ownerTaskCommands![0]!.claimedBy = {
						sessionId: "foreign-live-sess",
						pid: process.pid,
						at: clockNow,
						gen: "foreign-live-gen",
					};
				});
				await drainTaskControls(
					taskPort,
					journal.read().result.ownerTaskCommands!,
					journal,
					agentDir,
					"telegram",
					clockNow,
					() => true,
					async (_c, _k, text) => {
						repliesM5.push(text);
					},
					undefined,
					{ expectedHolder: expectedB, holdsJournal: () => true, isClaimLive: () => true },
				);
				expect(stopKeys).toHaveLength(0);
				expect(journal.read().result.ownerTaskCommands?.[0]?.claimedBy?.sessionId).toBe("foreign-live-sess");

				// (3) Dead claimant (!isClaimLive): B takes over, executes deterministic key once, consumes stop, clears claimedBy!
				await drainTaskControls(
					taskPort,
					journal.read().result.ownerTaskCommands!,
					journal,
					agentDir,
					"telegram",
					clockNow,
					() => true,
					async (_c, _k, text, auth) => {
						if (auth()) repliesM5.push(text);
					},
					undefined,
					{ expectedHolder: expectedB, holdsJournal: () => true, isClaimLive: () => false },
				);
				const expectedKey = digest(
					JSON.stringify([
						"telegram",
						cmdId,
						"sd-m5",
						"conv-m5",
						selection.bot,
						selection.routine,
						selection.incarnation,
						1,
					]),
				);
				expect(stopKeys).toEqual([expectedKey]);
				expect(consumeKeys).toEqual([expectedKey]);
				expect(repliesM5).toHaveLength(1);
				expect(journal.read().result.ownerTaskCommands?.[0]?.state).toBe("queued");
				expect(journal.read().result.ownerTaskCommands?.[0]?.claimedBy).toBeUndefined();
			}

			// M6: settleDraft / settleChannelDraft stale holder, mid-flight ChannelAuthorizationError preserving exact sendingBy claim, and dismiss.
			{
				const sentDrafts: string[] = [];
				let releaseDraftSend: (() => void) | undefined;
				let draftSendStarted = false;
				let holdLiveForTest = true;

				const tgDraft = createBuiltInChannelProvider("telegram", resolvedTg, {
					agentDir,
					warn: () => {},
					fetch: async () => new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 }),
				})!;
				tgDraft.send = async (req) => {
					draftSendStarted = true;
					await new Promise<void>((res) => {
						releaseDraftSend = res;
					});
					if (!req.authorize?.()) throw new ChannelAuthorizationError("telegram");
					sentDrafts.push(req.text);
					return undefined;
				};

				const expectedA: ExpectedChannelHolder = { sessionId: "sess-m6-a", pid: process.pid, gen: "gen-m6-a" };
				const expectedB: ExpectedChannelHolder = { sessionId: "sess-m6-b", pid: process.pid, gen: "gen-m6-b" };
				journal.update(clockNow, (state) => {
					state.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
					state.drafts.push(
						{
							id: "draft-m6-send",
							batchId: "b-m6-1",
							conversationKey: "conv-m6",
							address: "12345",
							text: "Draft reply text",
							reason: "held during shutdown",
							createdAt: clockNow,
							state: "pending",
						},
						{
							id: "draft-m6-dismiss",
							batchId: "b-m6-2",
							conversationKey: "conv-m6",
							address: "12345",
							text: "Draft dismiss text",
							reason: "held during shutdown",
							createdAt: clockNow,
							state: "pending",
						},
					);
				});

				// (a) Stale A whose cached holding check passed rejects at locked applyDraftClaim ("not_holder") without sending!
				await expect(
					settleChannelDraft({
						id: "draft-m6-send",
						action: "send",
						listDrafts: () => [
							{
								id: "draft-m6-send",
								channel: "telegram",
								reason: "held during shutdown",
								text: "Draft reply text",
								createdAt: new Date(clockNow).toISOString(),
								status: "waiting",
							},
						],
						getRuntime: () => ({ state: "armed", holding: true }),
						getProvider: () => tgDraft,
						journal: () => journal,
						sessionId: () => expectedA.sessionId,
						expectedHolder: () => expectedA,
						holdsJournal: () => true,
						isDisposed: () => false,
						isShuttingDown: () => false,
						now: () => clockNow,
						warn: () => {},
						scheduleWork: () => {},
					}),
				).rejects.toThrow(/no longer held by this session/);
				expect(draftSendStarted).toBe(false);
				expect(journal.read().result.drafts.find((d) => d.id === "draft-m6-send")?.state).toBe("pending");

				// (b) Valid A claims draft-m6-send (stamping exact sendingBy { sessionId, pid, at, gen, sendId }),
				// then loses custody mid-flight before wire write -> authorize fails -> ChannelAuthorizationError releases back to pending!
				journal.update(clockNow, (state) => {
					state.holder = { sessionId: expectedA.sessionId, pid: process.pid, gen: expectedA.gen };
				});
				const settlePromise = settleChannelDraft({
					id: "draft-m6-send",
					action: "send",
					listDrafts: () => [
						{
							id: "draft-m6-send",
							channel: "telegram",
							reason: "held during shutdown",
							text: "Draft reply text",
							createdAt: new Date(clockNow).toISOString(),
							status: "waiting",
						},
					],
					getRuntime: () => ({ state: "armed", holding: true }),
					getProvider: () => tgDraft,
					journal: () => journal,
					sessionId: () => expectedA.sessionId,
					expectedHolder: () => expectedA,
					holdsJournal: () => holdLiveForTest,
					isDisposed: () => false,
					isShuttingDown: () => false,
					now: () => clockNow,
					warn: () => {},
					scheduleWork: () => {},
				});
				for (let i = 0; i < 30 && !draftSendStarted; i++) await new Promise((r) => setTimeout(r, 10));
				const claimedDraft = journal.read().result.drafts.find((d) => d.id === "draft-m6-send")!;
				expect(claimedDraft.state).toBe("sending");
				expect(claimedDraft.sendingBy?.gen).toBe(expectedA.gen);
				expect(claimedDraft.sendingBy?.sendId).toBeDefined();

				// Also verify releaseDraftSendClaim ignores mismatched sendId and only clears matching sendId!
				journal.update(clockNow, (st) => {
					releaseDraftSendClaim(st, "draft-m6-send", {
						draft: {
							...claimedDraft,
							sendingBy: { ...claimedDraft.sendingBy!, sendId: "wrong-send-id" },
						},
						interrupted: false,
						previous: undefined,
					});
				});
				expect(journal.read().result.drafts.find((d) => d.id === "draft-m6-send")?.state).toBe("sending");

				holdLiveForTest = false;
				journal.update(clockNow, (state) => {
					state.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
				});
				releaseDraftSend!();
				await expect(settlePromise).rejects.toThrow();
				const releasedDraft = journal.read().result.drafts.find((d) => d.id === "draft-m6-send")!;
				expect(releasedDraft.state).toBe("pending");
				expect(releasedDraft.sendingBy).toBeUndefined();
				expect(sentDrafts).toHaveLength(0);

				// (c) Dismiss succeeds even without holding the channel!
				const dismissRes = await settleChannelDraft({
					id: "draft-m6-dismiss",
					action: "dismiss",
					listDrafts: () => [
						{
							id: "draft-m6-dismiss",
							channel: "telegram",
							reason: "held during shutdown",
							text: "Draft dismiss text",
							createdAt: new Date(clockNow).toISOString(),
							status: "waiting",
						},
					],
					getRuntime: () => ({ state: "stopped", holding: false }),
					getProvider: () => undefined,
					journal: () => journal,
					sessionId: () => expectedA.sessionId,
					expectedHolder: () => expectedA,
					holdsJournal: () => false,
					isDisposed: () => false,
					isShuttingDown: () => false,
					now: () => clockNow,
					warn: () => {},
					scheduleWork: () => {},
				});
				expect(dismissRes).toBe("Dismissed draft draft-m6-dismiss.");
				expect(journal.read().result.drafts.find((d) => d.id === "draft-m6-dismiss")?.state).toBe("dismissed");
			}
		} finally {
			takeOrphanedControlRecovery(join(dir, "agent"));
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("preserves live unreleased recovering batch on same-session takeover and wakes local successor on quiet stop with bounded foreign wake (Round 72 M1 & M2)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-r72-m1m2-"));
		const agentDir = join(dir, "agent");
		const cwd = join(dir, "cwd");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		try {
			const channelsPath = join(agentDir, "channels");
			mkdirSync(channelsPath, { recursive: true });
			writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
				mode: 0o600,
			});
			chmodSync(join(channelsPath, "telegram.token"), 0o600);
			const clockNow = 70_000_000;
			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (fn, ms) => setTimeout(fn, ms) as never,
				clearTimeout: (handle) => clearTimeout(handle as never),
			};
			const policies = resolveChannelPolicies([
				{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
			]);
			const resolvedTg = (() => {
				const r = policies.get("telegram")!;
				return r.kind === "policy" ? r.policy : undefined;
			})()!;
			const makeTg = (sent: string[]) => {
				let polls = 0;
				const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
					agentDir,
					warn: () => {},
					fetch: async (url, init) => {
						if (String(url).endsWith("/getUpdates")) {
							polls += 1;
							if (polls === 1) {
								return new Response(JSON.stringify({ ok: true, result: [] }), {
									status: 200,
									headers: { "content-type": "application/json" },
								});
							}
							return new Promise<Response>((_res, rej) => {
								const sig = init?.signal;
								if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
								sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
									once: true,
								});
							});
						}
						return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
					},
				})!;
				prov.send = async (req) => {
					if (req.authorize && !req.authorize()) throw new ChannelAuthorizationError("telegram");
					sent.push(req.text);
					return undefined;
				};
				return prov;
			};
			const makeUsage = () => ({
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			});
			const mgrShared = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess-shared")));
			const sharedSid = mgrShared.getSessionId();
			const ownerMgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess-owner")));
			const appendOwnerTurn = (ref: string, promptText: string, answerText: string, lateText?: string) => {
				const userMsg = {
					role: "user" as const,
					content: [{ type: "text" as const, text: promptText }],
					timestamp: clockNow - 400,
				};
				stampTurnOrigin(userMsg, ownerChannelTurnOrigin({ channel: "telegram", ref }));
				ownerMgr.appendMessage(userMsg);
				const firstAsstId = ownerMgr.appendMessage({
					role: "assistant",
					content: [{ type: "text", text: answerText }],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					usage: makeUsage(),
					stopReason: lateText ? "toolUse" : "stop",
					timestamp: clockNow - 300,
				});
				if (lateText) {
					ownerMgr.appendMessage({
						role: "assistant",
						content: [{ type: "text", text: lateText }],
						api: "anthropic-messages",
						provider: "anthropic",
						model: "claude-sonnet-4-5",
						usage: makeUsage(),
						stopReason: "stop",
						timestamp: clockNow - 200,
					});
				}
				return firstAsstId;
			};
			appendOwnerTurn("b-r72-dep-acc", "departed prompt", "Adopted departed accepted reply");
			const lateFirst = appendOwnerTurn("b-r72-dep-late", "departed late", "Interim", "Adopted departed late reply");

			const mgrAlias = {
				getSessionId: () => sharedSid,
				getCwd: () => mgrShared.getCwd(),
				getSessionFile: () => mgrShared.getSessionFile(),
				getBranch: () => mgrShared.getBranch(),
				getHeader: () => mgrShared.getHeader(),
				getEntries: () => mgrShared.getEntries(),
				isPersisted: () => mgrShared.isPersisted(),
				isPersistenceStateUncertain: () => mgrShared.isPersistenceStateUncertain(),
				getLeafId: () => mgrShared.getLeafId(),
				isEntryPersisted: (id: string) => mgrShared.isEntryPersisted(id),
				onEntriesPersisted: () => () => {},
			} as unknown as SessionManager;

			const ctrl: OwnerChannelControl = {
				drafts: () => [],
				approve: () => "absent",
				deny: () => "absent",
				lateAnswer: (_ch, ref) =>
					ref === "b-r72-dep-late"
						? { state: "ready", text: "Adopted departed late reply", spend: [] }
						: { state: "none", spend: [] },
				waiting: () => ({ sessionId: sharedSid, cwd, work: { busy: false, phase: "idle" }, calls: [] }),
				onDraftHeld: () => () => {},
			};
			const resumedB: string[] = [];
			const deliv = {
				holdsForeground: () => false,
				holdMeteredMoves: () => () => {},
				resumeRecoverableBatch: () => false,
				isOwnerChannelLive: () => true,
				deliver: () => {},
				deliverMessage: () => true,
				deliverApproval: () => {},
				observeRunUsage: () => () => {},
				abortRun: () => {},
				releaseRun: () => {},
				control: () => ctrl,
			};
			const delivB = {
				...deliv,
				hasRecoverableBatch: (_ch: string, id: string) => id === "b-r72-rec-live",
				resumeRecoverableBatch: (origin: OwnerChannelOrigin) => {
					resumedB.push(origin.ref);
					return true;
				},
			};

			const sentA: string[] = [];
			const tgA = makeTg(sentA);
			const senderDigest = ownerSenderDigest("telegram", "1001", tgA)!;
			const scA = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgrShared,
				getOwnerSessionManager: () => ownerMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: delivB as never,
				ownerControl: () => ctrl,
				now: () => clockNow,
				wakeTimers,
			});
			scA.registerChannel(tgA);
			scA.start();
			const journal = new ChannelJournal(agentDir, "telegram");
			for (
				let i = 0;
				i < 40 &&
				(!journal.read().result.holder?.gen ||
					scA.getStates().find((st) => st.name === "telegram")?.state !== "armed");
				i++
			)
				await new Promise((r) => setTimeout(r, 20));
			const genA1 = journal.read().result.holder!.gen!;

			// Seed: (M1) live unreleased recovering batch owned by scA (genA1, NO released flag),
			// and (M2) accepted + terminal late-cursor rows owned by scA (genA1).
			journal.update(clockNow, (state) => {
				state.batches.push(
					{
						id: "b-r72-rec-live",
						sessionId: sharedSid,
						ownerSessionId: ownerMgr.getSessionId(),
						pid: process.pid,
						holderGen: genA1,
						conversationKey: "conv-r72-m1",
						address: "12345",
						eventDigests: ["d-r72-rec-live"],
						allowlisted: true,
						acceptedAt: clockNow - 50,
						state: "accepted",
						owner: true,
						recovering: true,
						quota: true,
						senderDigest,
					},
					{
						id: "b-r72-dep-acc",
						sessionId: sharedSid,
						ownerSessionId: ownerMgr.getSessionId(),
						pid: process.pid,
						holderGen: genA1,
						conversationKey: "conv-r72-m2",
						address: "12345",
						eventDigests: ["d-r72-dep-acc"],
						allowlisted: true,
						acceptedAt: clockNow - 40,
						state: "accepted",
						owner: true,
						senderDigest,
					},
					{
						id: "b-r72-dep-late",
						sessionId: sharedSid,
						ownerSessionId: ownerMgr.getSessionId(),
						pid: process.pid,
						holderGen: genA1,
						conversationKey: "conv-r72-m2",
						address: "12345",
						eventDigests: ["d-r72-dep-late"],
						allowlisted: true,
						acceptedAt: clockNow - 30,
						state: "replied",
						owner: true,
						senderDigest,
						lateAnswerAfter: lateFirst,
					},
				);
			});

			// Same-session takeover by scB while scA remains alive: scB MUST preserve b-r72-rec-live (unreleased recovering)!
			const sentB: string[] = [];
			const scB = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgrAlias,
				getOwnerSessionManager: () => ownerMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: delivB as never,
				ownerControl: () => ctrl,
				now: () => clockNow,
				wakeTimers,
			});
			scB.registerChannel(makeTg(sentB));
			scB.start();
			for (
				let i = 0;
				i < 40 &&
				(journal.read().result.holder?.gen === genA1 ||
					scB.getStates().find((st) => st.name === "telegram")?.state !== "armed");
				i++
			)
				await new Promise((r) => setTimeout(r, 20));
			const genB = journal.read().result.holder!.gen!;
			expect(genB).not.toBe(genA1);

			// M1 assertion: while A stays live, b-r72-rec-live stays untouched (holderGen === genA1, state === "accepted", recovering === true).
			const liveRecRow = journal.read().result.batches.find((b) => b.id === "b-r72-rec-live");
			expect(liveRecRow?.state).toBe("accepted");
			expect(liveRecRow?.holderGen).toBe(genA1);
			expect(liveRecRow?.recovering).toBe(true);
			expect(liveRecRow?.quota).toBe(true);
			expect(resumedB).toEqual([]);
			expect(sentB).toHaveLength(0);

			// M2: channelJournalWakeAt computes bounded now + 15_000 for foreign unowned late-cursor (and accepted) rows!
			const lateWakeOnlyState: ChannelJournalState = {
				...journal.read().result,
				batches: [journal.read().result.batches.find((b) => b.id === "b-r72-dep-late")!],
			};
			expect(
				channelJournalWakeAt(
					"telegram",
					lateWakeOnlyState,
					clockNow,
					false,
					resolvedTg,
					undefined,
					undefined,
					(b) => (scB as unknown as { ownsBatch: (row: ChannelBatchRecord) => boolean }).ownsBatch(b),
				),
			).toBe(clockNow + 15_000);

			// M2: scA stops cleanly with empty recovery state and NO extra inbound/manual wake on scB ->
			// scA.stop() notifies local scB via queueMicrotask(() => other.scheduleWork()), waking scB to adopt & deliver!
			await scA.stop();
			for (let i = 0; i < 40 && sentB.length < 2; i++) await new Promise((r) => setTimeout(r, 25));
			expect(sentB).toEqual(
				expect.arrayContaining(["Adopted departed accepted reply", "Adopted departed late reply"]),
			);
			const afterStopBatches = journal.read().result.batches;
			expect(afterStopBatches.find((b) => b.id === "b-r72-dep-acc")?.state).toBe("replied");
			expect(afterStopBatches.find((b) => b.id === "b-r72-dep-acc")?.holderGen).toBe(genB);
			expect(afterStopBatches.find((b) => b.id === "b-r72-dep-late")?.holderGen).toBe(genB);
			expect(afterStopBatches.find((b) => b.id === "b-r72-dep-late")?.lateAnswerAfter).toBeUndefined();

			await scB.stop();
		} finally {
			takeOrphanedControlRecovery(join(dir, "agent"));
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("handles EIO on proved-unsent finalization, direct push custody loss, multi-target partial handoff, custody-read EIO fault wake, permanent unsent drop, and overflow retry without double suppression (Round 72 M3 & M4)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-r72-m3m4-"));
		const agentDir = join(dir, "agent");
		const cwd = join(dir, "cwd");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		try {
			const channelsPath = join(agentDir, "channels");
			mkdirSync(channelsPath, { recursive: true });
			writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
				mode: 0o600,
			});
			chmodSync(join(channelsPath, "telegram.token"), 0o600);
			let clockNow = 71_000_000;
			const scheduledWakes: Array<{ cb: () => void; ms: number }> = [];
			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (fn, ms) => {
					scheduledWakes.push({ cb: fn, ms });
					return setTimeout(fn, ms) as never;
				},
				clearTimeout: (handle) => clearTimeout(handle as never),
			};
			const policies = resolveChannelPolicies([
				{
					telegram: {
						mode: "explicit",
						allowedSenders: ["1001", "1002"],
						ownerSenders: ["1001", "1002"],
						ownerPushPerHour: 10,
					},
				},
			]);
			const resolvedTg = (() => {
				const r = policies.get("telegram")!;
				return r.kind === "policy" ? r.policy : undefined;
			})()!;
			const journal = new ChannelJournal(agentDir, "telegram");
			const expectedA: ExpectedChannelHolder = { sessionId: "sess-m34-a", pid: process.pid, gen: "gen-m34-a" };
			const expectedB: ExpectedChannelHolder = { sessionId: "sess-m34-b", pid: process.pid, gen: "gen-m34-b" };
			let activeCustody: ExpectedChannelHolder = expectedA;
			let custodyResultOverride: "held" | "not_held" | "fault" | undefined;
			const sentLog: Array<{ by: string; chat: string; text: string }> = [];
			const faults: string[] = [];
			let sendHook: ((chat: string, text: string, auth?: () => boolean) => Promise<void>) | undefined;

			const makeProv = (label: string) => {
				let polls = 0;
				const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
					agentDir,
					warn: () => {},
					fetch: async (url, init) => {
						if (String(url).endsWith("/getUpdates")) {
							polls += 1;
							if (polls === 1) {
								return new Response(JSON.stringify({ ok: true, result: [] }), {
									status: 200,
									headers: { "content-type": "application/json" },
								});
							}
							return new Promise<Response>((_res, rej) => {
								const sig = init?.signal;
								if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
								sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
									once: true,
								});
							});
						}
						return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
					},
				})!;
				prov.send = async (req) => {
					if (sendHook) {
						await sendHook(req.conversationKey, req.text, req.authorize);
						return undefined;
					}
					if (req.authorize && !req.authorize()) throw new ChannelAuthorizationError("telegram");
					sentLog.push({ by: label, chat: req.conversationKey, text: req.text });
					return undefined;
				};
				return prov;
			};
			const provA = makeProv("A");
			const provB = makeProv("B");
			const sd1 = ownerSenderDigest("telegram", "1001", provA)!;
			const sd2 = ownerSenderDigest("telegram", "1002", provA)!;

			const makeOwnerPush = (
				holderRef: ExpectedChannelHolder,
				prov: ReturnType<typeof makeProv>,
				policyRef = resolvedTg,
			) =>
				new OwnerPush({
					journal: () => journal,
					provider: () => prov,
					ownerPolicy: () => policyRef,
					ownerChannels: () => ["telegram"],
					checkCustody: (_ch, exp) => {
						if (custodyResultOverride) return custodyResultOverride;
						const cur = exp ?? holderRef;
						return cur.gen === activeCustody.gen ? "held" : "not_held";
					},
					serves: (_ch, exp) => {
						if (custodyResultOverride === "held") return true;
						if (custodyResultOverride) return false;
						const cur = exp ?? holderRef;
						return cur.gen === activeCustody.gen;
					},
					expectedHolder: () => holderRef,
					onFault: (ch) => faults.push(ch),
					now: () => clockNow,
					warn: () => {},
				});

			const pushA = makeOwnerPush(expectedA, provA);
			const pushB = makeOwnerPush(expectedB, provB);

			journal.update(clockNow, (state) => {
				state.holder = { sessionId: expectedA.sessionId, pid: process.pid, gen: expectedA.gen };
				state.ownerConversations = [
					{ conversationKey: "chat-1", address: "1001", senderDigest: sd1, at: clockNow },
				];
			});

			// M3(a): Transient journal EIO specifically on proved-unsent finalization release write ->
			// pendingNoticeFinalizations preserves release, next drain flushes it, and post-backoff drain delivers once!
			journal.update(clockNow, (state) => {
				state.ownerNotices = [{ key: "n-r72-fin-eio", text: "Survive finalization EIO", at: clockNow }];
			});
			const origUpdate = journal.update.bind(journal);
			let hookRan = false;
			let finalizationAttempt = 0;
			const eioSpy = vi.spyOn(journal, "update").mockImplementation((ts, fn) => {
				// #1 = planPushInState; #2 = preSend chat-1; after sendHook fails unsent:
				// postSend chat-1 (#1 after hook) succeeds, then aggregate runFinalization(false) (#2 after hook) throws EIO!
				if (hookRan) {
					finalizationAttempt += 1;
					if (finalizationAttempt === 2) throw Object.assign(new Error("EIO"), { code: "EIO" });
				}
				return origUpdate(ts, fn);
			});
			sendHook = async () => {
				hookRan = true;
				throw new ChannelSendError("pre-wire failure", "unsent");
			};
			expect(await pushA.drain("telegram", expectedA)).toBe(false);
			expect(finalizationAttempt).toBe(2);
			expect(faults).toContain("telegram");
			const preFlushR72 = journal.read().result.ownerNotices?.find((n) => n.key === "n-r72-fin-eio");
			expect(preFlushR72).toBeDefined();
			expect(preFlushR72?.inFlight).toBeDefined();
			expect(preFlushR72?.retryAt).toBeUndefined();
			eioSpy.mockRestore();
			sendHook = undefined;

			// Next drain flushes pendingNoticeFinalizations (releasing claim + stamping retryAt),
			// then advancing clockNow += 1_000 delivers it exactly once!
			expect(await pushA.drain("telegram", expectedA)).toBe(true);
			expect(sentLog).toHaveLength(0);
			expect(journal.read().result.ownerNotices?.[0]?.retryAt).toBe(clockNow + 1_000);
			clockNow += 1_000;
			expect(await pushA.drain("telegram", expectedA)).toBe(true);
			expect(sentLog).toEqual([{ by: "A", chat: "chat-1", text: "Survive finalization EIO" }]);

			// M3(b): Direct serving push() loses custody right after initial custody check -> durably queued & B delivers!
			sentLog.length = 0;
			sendHook = async (_chat, _text, auth) => {
				activeCustody = expectedB;
				journal.update(clockNow, (st) => {
					st.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
				});
				if (auth && !auth()) throw new ChannelAuthorizationError("telegram");
			};
			expect(await pushA.push("telegram", "n-r72-direct-loss", "Direct push custody loss", expectedA)).toBe(false);
			sendHook = undefined;
			expect(journal.read().result.ownerNotices?.some((n) => n.key === "n-r72-direct-loss")).toBe(true);
			expect(journal.read().result.ownerPushes?.some((p) => p.k === "push:n-r72-direct-loss")).toBe(false);
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentLog).toEqual([{ by: "B", chat: "chat-1", text: "Direct push custody loss" }]);

			// M3(c): Multi-target [chat-1, chat-2] hands off between chat-1 (sent) and chat-2 (ChannelAuthorizationError) ->
			// B delivers ONLY to chat-2 (deliveredTo skips chat-1), and ambiguous failure keeps chat-2 fenced!
			sentLog.length = 0;
			journal.update(clockNow, (state) => {
				state.ownerConversations = [
					{ conversationKey: "chat-1", address: "1001", senderDigest: sd1, at: clockNow },
					{ conversationKey: "chat-2", address: "1002", senderDigest: sd2, at: clockNow + 1 },
				];
				state.ownerNotices = [{ key: "n-r72-multi", text: "Multi-target notice", at: clockNow + 2 }];
			});
			activeCustody = expectedA;
			journal.update(clockNow, (st) => {
				st.holder = { sessionId: expectedA.sessionId, pid: process.pid, gen: expectedA.gen };
			});
			sendHook = async (chat, text, auth) => {
				if (auth && !auth()) throw new ChannelAuthorizationError("telegram");
				sentLog.push({ by: "A", chat, text });
				// Flip custody right after chat-1 succeeds so chat-2 fails authorize!
				activeCustody = expectedB;
				journal.update(clockNow, (st) => {
					st.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
				});
			};
			await pushA.drain("telegram", expectedA);
			sendHook = undefined;
			const afterPartial = journal.read().result.ownerNotices?.find((n) => n.key === "n-r72-multi");
			expect(afterPartial?.deliveredTo).toEqual(["chat-1"]);
			await pushB.drain("telegram", expectedB);
			expect(sentLog).toEqual([
				{ by: "A", chat: "chat-1", text: "Multi-target notice" },
				{ by: "B", chat: "chat-2", text: "Multi-target notice" },
			]);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);

			// Ambiguous failure on chat-2 leaves chat-2 in ambiguousTo / push claim fenced so retry never resends chat-2!
			sentLog.length = 0;
			journal.update(clockNow, (state) => {
				state.ownerNotices = [{ key: "n-r72-multi-ambig", text: "Partial ambiguous", at: clockNow + 3 }];
			});
			sendHook = async (chat, text) => {
				if (chat === "chat-2") throw new ChannelSendError("ambiguous", "unknown");
				sentLog.push({ by: "B", chat, text });
			};
			await pushB.drain("telegram", expectedB);
			sendHook = undefined;
			expect(sentLog).toEqual([{ by: "B", chat: "chat-1", text: "Partial ambiguous" }]);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);
			expect(journal.read().result.ownerPushes?.some((p) => p.k === "push:n-r72-multi-ambig")).toBe(true);

			// M4(b): Permanent unsent refusal drops head notice without hot-looping and immediately delivers subsequent notice!
			sentLog.length = 0;
			journal.update(clockNow, (state) => {
				state.ownerConversations = [
					{ conversationKey: "chat-1", address: "1001", senderDigest: sd1, at: clockNow },
				];
				state.ownerNotices = [
					{ key: "n-r72-perm", text: "Blocked permanently", at: clockNow + 4 },
					{ key: "n-r72-after-perm", text: "After permanent refusal", at: clockNow + 5 },
				];
			});
			sendHook = async (_chat, text) => {
				if (text === "Blocked permanently")
					throw new ChannelSendError("forbidden: bot blocked", "unsent", { permanent: true });
				sentLog.push({ by: "B", chat: "chat-1", text });
			};
			await pushB.drain("telegram", expectedB);
			sendHook = undefined;
			expect(sentLog).toEqual([{ by: "B", chat: "chat-1", text: "After permanent refusal" }]);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);
			expect(journal.read().result.ownerPushes?.some((p) => p.k === "push:n-r72-perm")).toBe(false);

			// M4(c): ownerPushPerHour overflow notice failing proved-unsent releases overflow claim without double-incrementing ownerPushSuppressed!
			sentLog.length = 0;
			const overflowPolicies = resolveChannelPolicies([
				{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"], ownerPushPerHour: 1 } },
			]);
			const overflowTgPolicy = (() => {
				const r = overflowPolicies.get("telegram")!;
				return r.kind === "policy" ? r.policy : undefined;
			})()!;
			const pushOverflow = makeOwnerPush(expectedB, provB, overflowTgPolicy);
			journal.update(clockNow, (state) => {
				state.ownerPushSuppressed = undefined;
				state.ownerPushes = [{ k: "push:earlier-hour", at: clockNow - 100 }];
				state.ownerNotices = [{ key: "n-r72-overflow", text: "Overflow notice", at: clockNow + 6 }];
			});
			sendHook = async () => {
				throw new ChannelSendError("transient", "unsent");
			};
			await pushOverflow.drain("telegram", expectedB);
			sendHook = undefined;
			const afterOverflowFail = journal.read().result;
			expect(afterOverflowFail.ownerPushSuppressed).toBe(1);
			expect(afterOverflowFail.ownerNotices?.[0]?.overflowCounted).toBe(true);
			expect(afterOverflowFail.ownerNotices?.[0]?.attempts).toBe(1);
			expect(afterOverflowFail.ownerNotices?.[0]?.retryAt).toBe(clockNow + 1_000);
			expect(afterOverflowFail.ownerPushes?.some((p) => p.k.startsWith("push:overflow:"))).toBe(false);

			clockNow += 1_000;
			await pushOverflow.drain("telegram", expectedB);
			expect(sentLog).toEqual([
				{
					by: "B",
					chat: "chat-1",
					text: "1 more update(s) waiting past channels.telegram.ownerPushPerHour; send status.",
				},
			]);
			expect(journal.read().result.ownerPushSuppressed).toBe(1);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);

			// M4(a): Idle SessionChannels notice-only watcher encounters single custody-read EIO ->
			// checkCustody -> "fault" -> onFault arms workRetryAt wake, then clears and drains on retry!
			const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess-m4a")));
			const ownerMgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess-m4a-owner")));
			const ctrlM4a: OwnerChannelControl = {
				drafts: () => [],
				approve: () => "absent",
				deny: () => "absent",
				waiting: () => ({ sessionId: mgr.getSessionId(), cwd, work: { busy: false, phase: "idle" }, calls: [] }),
				onDraftHeld: () => () => {},
			};
			const delivM4a = {
				holdsForeground: () => false,
				holdMeteredMoves: () => () => {},
				isOwnerChannelLive: () => true,
				deliver: () => {},
				deliverMessage: () => true,
				deliverApproval: () => {},
				observeRunUsage: () => () => {},
				abortRun: () => {},
				releaseRun: () => {},
				control: () => ctrlM4a,
			};
			const scM4a = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr,
				getOwnerSessionManager: () => ownerMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: delivM4a as never,
				ownerControl: () => ctrlM4a,
				now: () => clockNow,
				wakeTimers,
			});
			const m4aSent: string[] = [];
			const tgM4a = makeProv("M4a");
			tgM4a.send = async (req) => {
				m4aSent.push(req.text);
				return undefined;
			};
			scM4a.registerChannel(tgM4a);
			scM4a.start();
			for (
				let i = 0;
				i < 40 &&
				(!journal.read().result.holder?.gen ||
					scM4a.getStates().find((st) => st.name === "telegram")?.state !== "armed");
				i++
			)
				await new Promise((r) => setTimeout(r, 20));
			const expectedM4a = (
				scM4a as unknown as { expectedHolder: (ch: string) => ExpectedChannelHolder }
			).expectedHolder("telegram");
			journal.update(clockNow, (st) => {
				st.ownerNotices = [{ key: "n-r72-custody-eio", text: "Custody read EIO recovery", at: clockNow }];
			});

			// Inject one-shot EIO on journal.read (exercising checkCustody -> "fault" -> onFault -> armFaultWake).
			const jSc = (scM4a as unknown as { journal: (ch: string) => ChannelJournal }).journal("telegram");
			const origRead = jSc.read.bind(jSc);
			let failCustodyRead = true;
			vi.spyOn(jSc, "read").mockImplementation(() => {
				if (failCustodyRead) {
					failCustodyRead = false;
					throw Object.assign(new Error("EIO"), { code: "EIO" });
				}
				return origRead();
			});
			const wakesBefore = scheduledWakes.length;
			const drainOk = await (scM4a as unknown as { ownerPush: OwnerPush }).ownerPush.drain("telegram", expectedM4a);
			expect(drainOk).toBe(false);
			expect(scheduledWakes.length).toBeGreaterThan(wakesBefore);
			clockNow += 1_000;
			await (scM4a as unknown as { work: () => Promise<void> }).work();
			expect(m4aSent).toContain("Custody read EIO recovery");
			await scM4a.stop();
		} finally {
			takeOrphanedControlRecovery(join(dir, "agent"));
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("releases exact task claimId on clean yield and bot running transition, resumes partial stops deterministically, and rejects settleDraft during active stop while aborting paced in-flight send (Round 72 M5 & M6)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-r72-m5m6-"));
		const agentDir = join(dir, "agent");
		const cwd = join(dir, "cwd");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		try {
			const channelsPath = join(agentDir, "channels");
			mkdirSync(channelsPath, { recursive: true });
			writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
				mode: 0o600,
			});
			chmodSync(join(channelsPath, "telegram.token"), 0o600);
			const clockNow = 72_000_000;
			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (fn, ms) => setTimeout(fn, ms) as never,
				clearTimeout: (handle) => clearTimeout(handle as never),
			};
			const policies = resolveChannelPolicies([
				{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
			]);
			const resolvedTg = (() => {
				const r = policies.get("telegram")!;
				return r.kind === "policy" ? r.policy : undefined;
			})()!;
			const journal = new ChannelJournal(agentDir, "telegram");

			// M5(i): Clean yield after acquiring claimedBy (claimId) + custody flip ->
			// releases exact claimId even without holderMatches(state) and invokes onClaimReleased, letting B finish!
			{
				const expectedA: ExpectedChannelHolder = {
					sessionId: "sess-r72-m5a",
					pid: process.pid,
					gen: "gen-r72-m5a",
				};
				const expectedB: ExpectedChannelHolder = {
					sessionId: "sess-r72-m5b",
					pid: process.pid,
					gen: "gen-r72-m5b",
				};
				const cmdId = digest("cmd-r72-m5-yield");
				const selection = { bot: "bot-r72", routine: "rt-r72", incarnation: "inc-r72" };
				journal.update(clockNow, (st) => {
					st.holder = { sessionId: expectedA.sessionId, pid: process.pid, gen: expectedA.gen };
					st.ownerTaskCommands = [
						{
							id: cmdId,
							action: "stop",
							selection,
							revision: 1,
							occurrenceIds: [],
							refs: [],
							admittedAt: clockNow,
							conversation: "conv-m5",
							address: "12345",
							sender: "sd-m5",
							policyHash: digest("ph-r72-m5"),
							state: "pending",
							cwd,
						},
					];
				});

				const stopKeys: string[] = [];
				const consumeKeys: string[] = [];
				let holdsA = true;
				let releasedCallsA = 0;
				let capturedClaimId: string | undefined;
				const taskPort = {
					getBotTeamStore: () => ({
						getRoutine: () => ({ id: "rt-r72", enabled: false }),
						stopBotTask: (req: { readonly key: string }) => {
							stopKeys.push(req.key);
							return { kind: "paused" as const, ids: [] };
						},
						consumeTaskStop: (key: string) => {
							consumeKeys.push(key);
						},
					}),
				} as never;

				await drainTaskControls(
					taskPort,
					journal.read().result.ownerTaskCommands!,
					journal,
					agentDir,
					"telegram",
					clockNow,
					() => {
						capturedClaimId = journal.read().result.ownerTaskCommands?.[0]?.claimedBy?.claimId;
						// Hand over custody BEFORE external mutation!
						holdsA = false;
						journal.update(clockNow, (st) => {
							st.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
						});
						return true;
					},
					async () => {},
					undefined,
					{
						expectedHolder: expectedA,
						holdsJournal: () => holdsA,
						onClaimReleased: () => {
							releasedCallsA += 1;
						},
					},
				);
				expect(capturedClaimId).toBeDefined();
				expect(stopKeys).toHaveLength(0);
				expect(releasedCallsA).toBe(1);
				expect(journal.read().result.ownerTaskCommands?.[0]?.claimedBy).toBeUndefined();

				// B completes the original command cleanly.
				const repliesB: string[] = [];
				await drainTaskControls(
					taskPort,
					journal.read().result.ownerTaskCommands!,
					journal,
					agentDir,
					"telegram",
					clockNow,
					() => true,
					async (_c, _k, text, auth) => {
						if (auth()) repliesB.push(text);
					},
					undefined,
					{ expectedHolder: expectedB, holdsJournal: () => true },
				);
				expect(stopKeys).toHaveLength(1);
				expect(consumeKeys).toHaveLength(1);
				expect(repliesB).toHaveLength(1);
				expect(journal.read().result.ownerTaskCommands?.[0]?.state).toBe("queued");
			}

			// M5(ii): Partial-stop claim retirement after stopBotTask runs but custody flips before enqueueBotInbox ->
			// retires claimedBy & fires onClaimReleased so B resumes cleanly via deterministic key + stopCaptured!
			{
				const expectedA: ExpectedChannelHolder = {
					sessionId: "sess-r72-part-a",
					pid: process.pid,
					gen: "gen-r72-pa",
				};
				const expectedB: ExpectedChannelHolder = {
					sessionId: "sess-r72-part-b",
					pid: process.pid,
					gen: "gen-r72-pb",
				};
				const cmdId = digest("cmd-r72-m5-partial");
				const selection = { bot: "bot-r72", routine: "rt-r72", incarnation: "inc-r72" };
				journal.update(clockNow, (st) => {
					st.holder = { sessionId: expectedA.sessionId, pid: process.pid, gen: expectedA.gen };
					st.ownerTaskCommands = [
						{
							id: cmdId,
							action: "stop",
							selection,
							revision: 2,
							occurrenceIds: [],
							refs: [],
							admittedAt: clockNow,
							conversation: "conv-m5p",
							address: "12345",
							sender: "sd-m5",
							policyHash: digest("ph-r72-m5p"),
							state: "pending",
							cwd,
						},
					];
				});

				const stopKeys: string[] = [];
				const consumeKeys: string[] = [];
				let holdsA = true;
				let releasedCallsA = 0;
				const taskPort = {
					getBotTeamStore: () => ({
						getRoutine: () => ({ id: "rt-r72", enabled: false }),
						stopBotTask: (req: { readonly key: string }) => {
							stopKeys.push(req.key);
							return { kind: "paused" as const, ids: ["occ-p1"] };
						},
						consumeTaskStop: (key: string) => {
							consumeKeys.push(key);
							// Custody flips to B right after consumeTaskStop (before enqueueBotInbox)!
							holdsA = false;
							journal.update(clockNow, (st) => {
								st.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
							});
						},
					}),
				} as never;

				await drainTaskControls(
					taskPort,
					journal.read().result.ownerTaskCommands!,
					journal,
					agentDir,
					"telegram",
					clockNow,
					() => true,
					async () => {},
					undefined,
					{
						expectedHolder: expectedA,
						holdsJournal: () => holdsA,
						onClaimReleased: () => {
							releasedCallsA += 1;
						},
					},
				);
				expect(stopKeys).toHaveLength(1);
				expect(consumeKeys).toHaveLength(1);
				expect(releasedCallsA).toBe(1);
				const midCmd = journal.read().result.ownerTaskCommands?.[0];
				expect(midCmd?.state).toBe("pending");
				expect(midCmd?.stopCaptured).toBe(true);
				expect(midCmd?.claimedBy).toBeUndefined();

				// B resumes deterministically WITHOUT calling stopBotTask again!
				const repliesB: string[] = [];
				await drainTaskControls(
					taskPort,
					journal.read().result.ownerTaskCommands!,
					journal,
					agentDir,
					"telegram",
					clockNow,
					() => true,
					async (_c, _k, text, auth) => {
						if (auth()) repliesB.push(text);
					},
					undefined,
					{ expectedHolder: expectedB, holdsJournal: () => true },
				);
				expect(stopKeys).toHaveLength(1);
				expect(repliesB).toHaveLength(1);
				expect(journal.read().result.ownerTaskCommands?.[0]?.state).toBe("queued");
			}

			// M5(iii): Bot advancing "pending" -> "running" clears claimedBy (bot-phone-command.ts).
			{
				const cmdId = digest("cmd-r72-m5-bot-running");
				const selection = { bot: "bot-r72", routine: "rt-r72", incarnation: "inc-r72" };
				const pHash = digest(policyFingerprint(resolvedTg));
				const senderDigest = ownerSenderDigest("telegram", "1001", undefined)!;
				journal.update(clockNow, (st) => {
					st.holder = { sessionId: "sess-host", pid: process.pid, gen: "gen-host", ownerPolicy: pHash };
					st.ownerTaskCommands = [
						{
							id: cmdId,
							action: "steer",
							words: "Continue task carefully",
							selection,
							revision: 1,
							occurrenceIds: ["occ-s1"],
							refs: [],
							admittedAt: clockNow,
							conversation: "conv-m5-bot",
							address: "12345",
							sender: senderDigest,
							policyHash: pHash,
							state: "pending",
							claimedBy: {
								sessionId: "sess-host",
								pid: process.pid,
								at: clockNow,
								gen: "gen-host",
								claimId: "stale-claim-id",
							},
							cwd,
						},
					];
				});

				let resolveDeliver: ((accepted: boolean) => void) | undefined;
				let deliverEntered = false;
				const botMgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "bot-sess")));
				const botEntry = {
					agentId: "bot-r72",
					cwd,
					inFlight: 0,
					sessionManager: botMgr,
					builtFor: {
						settings: () => ({
							settings: {
								getChannelPolicies: () => policies,
								getAwayChannelPolicies: () => policies,
								subscribeChanges: () => () => {},
							},
							release: () => {},
						}),
					},
					session: {
						sessionId: botMgr.getSessionId(),
						modelRegistry: undefined,
						backgroundLanes: { listWorkerAgents: () => [] },
						ownerChannel: {
							holdMeteredMoves: () => () => {},
							observeRunUsage: () => () => {},
							abortRun: () => {},
							control: () => ({ onDraftHeld: () => () => {} }),
							deliverTask: async () => {
								deliverEntered = true;
								return await new Promise<boolean>((res) => {
									resolveDeliver = res;
								});
							},
						},
					},
				} as never;
				const fakeStore = {
					subscribe: () => () => {},
					getBot: () => ({
						agentId: "bot-r72",
						routines: [{ routineId: "rt-r72", incarnationId: "inc-r72", enabled: true }],
					}),
					getRoutine: () => ({
						routineId: "rt-r72",
						incarnationId: "inc-r72",
						enabled: true,
						target: { kind: "bot", agentId: "bot-r72" },
					}),
				} as never;
				let settledDone = false;
				await admitBotPhoneCommand(
					botEntry,
					agentDir,
					fakeStore,
					{ channel: "telegram", command: cmdId, action: "steer" },
					() => clockNow,
					false,
					() => {
						settledDone = true;
					},
					() => {},
				);
				for (let i = 0; i < 30 && !deliverEntered; i++) await new Promise((r) => setTimeout(r, 10));
				expect(deliverEntered).toBe(true);
				const runningCmd = journal.read().result.ownerTaskCommands?.[0];
				expect(runningCmd?.state).toBe("running");
				expect(runningCmd?.claimedBy).toBeUndefined();
				resolveDeliver!(false);
				for (let i = 0; i < 30 && !settledDone; i++) await new Promise((r) => setTimeout(r, 10));
				expect(journal.read().result.ownerTaskCommands?.[0]?.state).toBe("finished");
				expect(journal.read().result.ownerTaskCommands?.[0]?.claimedBy).toBeUndefined();
			}

			// M6: Foreground scA.stop() with provider.stop() held open -> fresh settleDraft("send") rejects immediately,
			// already-claimed in-flight send fails authorize with ChannelAuthorizationError ("unsent"), and "dismiss" still succeeds!
			{
				const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess-m6")));
				const ownerMgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess-m6-owner")));
				const ctrlM6: OwnerChannelControl = {
					drafts: () => [],
					approve: () => "absent",
					deny: () => "absent",
					waiting: () => ({ sessionId: mgr.getSessionId(), cwd, work: { busy: false, phase: "idle" }, calls: [] }),
					onDraftHeld: () => () => {},
				};
				const delivM6 = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: () => {},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => ctrlM6,
				};
				const scA = new SessionChannels({
					getAgentDir: () => agentDir,
					getSessionManager: () => mgr,
					getOwnerSessionManager: () => ownerMgr,
					getChannelPolicies: () => policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: delivM6 as never,
					ownerControl: () => ctrlM6,
					now: () => clockNow,
					wakeTimers,
				});
				let polls = 0;
				const provA = createBuiltInChannelProvider("telegram", resolvedTg, {
					agentDir,
					warn: () => {},
					fetch: async (url, init) => {
						if (String(url).endsWith("/getUpdates")) {
							polls += 1;
							if (polls === 1) {
								return new Response(JSON.stringify({ ok: true, result: [] }), {
									status: 200,
									headers: { "content-type": "application/json" },
								});
							}
							return new Promise<Response>((_res, rej) => {
								const sig = init?.signal;
								if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
								sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
									once: true,
								});
							});
						}
						return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
					},
				})!;
				let resolveStopProvider: (() => void) | undefined;
				let stopProviderEntered = false;
				const baseStop = provA.stop.bind(provA);
				provA.stop = async () => {
					stopProviderEntered = true;
					await new Promise<void>((res) => {
						resolveStopProvider = res;
					});
					await baseStop();
				};
				let sendStarted = false;
				let releaseSend: (() => void) | undefined;
				const sentTexts: string[] = [];
				provA.send = async (req) => {
					sendStarted = true;
					await new Promise<void>((res) => {
						releaseSend = res;
					});
					if (req.authorize && !req.authorize()) throw new ChannelAuthorizationError("telegram");
					sentTexts.push(req.text);
					return undefined;
				};
				scA.registerChannel(provA);
				scA.start();
				for (
					let i = 0;
					i < 40 &&
					(!journal.read().result.holder?.gen ||
						scA.getStates().find((st) => st.name === "telegram")?.state !== "armed");
					i++
				)
					await new Promise((r) => setTimeout(r, 20));

				journal.update(clockNow, (st) => {
					st.drafts = [
						{
							id: "d-stop-inflight",
							batchId: "b-stop-1",
							conversationKey: "conv-m6-stop",
							address: "12345",
							text: "In-flight draft",
							reason: "held during shutdown",
							createdAt: clockNow,
							state: "pending",
						},
						{
							id: "d-stop-reject",
							batchId: "b-stop-2",
							conversationKey: "conv-m6-stop",
							address: "12345",
							text: "Fresh draft",
							reason: "held during shutdown",
							createdAt: clockNow,
							state: "pending",
						},
						{
							id: "d-stop-dismiss",
							batchId: "b-stop-3",
							conversationKey: "conv-m6-stop",
							address: "12345",
							text: "Dismiss draft",
							reason: "held during shutdown",
							createdAt: clockNow,
							state: "pending",
						},
					];
				});

				const inflightPromise = scA.settleDraft("d-stop-inflight", "send");
				for (let i = 0; i < 30 && !sendStarted; i++) await new Promise((r) => setTimeout(r, 10));
				expect(sendStarted).toBe(true);

				const stopPromise = scA.stop();
				for (let i = 0; i < 30 && !stopProviderEntered; i++) await new Promise((r) => setTimeout(r, 10));
				expect(stopProviderEntered).toBe(true);

				await expect(scA.settleDraft("d-stop-reject", "send")).rejects.toThrow(/not running/);
				expect(journal.read().result.drafts.find((d) => d.id === "d-stop-reject")?.state).toBe("pending");

				releaseSend!();
				await expect(inflightPromise).rejects.toThrow(/no longer authorized|unsent|nothing was sent/i);
				const afterRelease = journal.read().result.drafts.find((d) => d.id === "d-stop-inflight")!;
				expect(afterRelease.state).toBe("pending");
				expect(afterRelease.sendingBy).toBeUndefined();
				expect(sentTexts).toHaveLength(0);

				await expect(scA.settleDraft("d-stop-dismiss", "dismiss")).resolves.toBe("Dismissed draft d-stop-dismiss.");
				expect(journal.read().result.drafts.find((d) => d.id === "d-stop-dismiss")?.state).toBe("dismissed");

				resolveStopProvider!();
				await stopPromise;
			}
		} finally {
			takeOrphanedControlRecovery(join(dir, "agent"));
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("preserves live recovering batch from superviseRecoverableOwnerBatches across handoff and adopts missing-PID dead-holder batch immediately (Round 73 M1 & M2)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-r73-m1m2-"));
		const agentDir = join(dir, "agent");
		const cwd = join(dir, "cwd");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		try {
			const channelsPath = join(agentDir, "channels");
			mkdirSync(channelsPath, { recursive: true });
			writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
				mode: 0o600,
			});
			chmodSync(join(channelsPath, "telegram.token"), 0o600);
			const clockNow = 73_000_000;
			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (fn, ms) => setTimeout(fn, ms) as never,
				clearTimeout: (handle) => clearTimeout(handle as never),
			};
			const policies = resolveChannelPolicies([
				{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
			]);
			const resolvedTg = (() => {
				const r = policies.get("telegram")!;
				return r.kind === "policy" ? r.policy : undefined;
			})()!;
			const makeTg = (sent: string[]) => {
				let polls = 0;
				const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
					agentDir,
					warn: () => {},
					fetch: async (url, init) => {
						if (String(url).endsWith("/getUpdates")) {
							polls += 1;
							if (polls === 1) {
								return new Response(JSON.stringify({ ok: true, result: [] }), {
									status: 200,
									headers: { "content-type": "application/json" },
								});
							}
							return new Promise<Response>((_res, rej) => {
								const sig = init?.signal;
								if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
								sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
									once: true,
								});
							});
						}
						return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
					},
				})!;
				prov.send = async (req) => {
					if (req.authorize && !req.authorize()) throw new ChannelAuthorizationError("telegram");
					sent.push(req.text);
					return undefined;
				};
				return prov;
			};

			const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess")));
			const ownerMgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess-owner")));
			const userMsg = {
				role: "user" as const,
				content: [{ type: "text" as const, text: "missing pid prompt" }],
				timestamp: clockNow - 400,
			};
			stampTurnOrigin(userMsg, ownerChannelTurnOrigin({ channel: "telegram", ref: "b-r73-nopid" }));
			ownerMgr.appendMessage(userMsg);
			ownerMgr.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "Adopted missing-PID dead-holder reply" }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: clockNow - 300,
			});

			const resumedRefs: string[] = [];
			const abortRefs: string[] = [];
			const ctrl: OwnerChannelControl = {
				drafts: () => [],
				approve: () => "absent",
				deny: () => "absent",
				waiting: () => ({ sessionId: mgr.getSessionId(), cwd, work: { busy: false, phase: "idle" }, calls: [] }),
				onDraftHeld: () => () => {},
			};
			const deliv = {
				holdsForeground: () => false,
				holdMeteredMoves: () => () => {},
				hasRecoverableBatch: (_ch: string, id: string) => id === "b-r73-live-rec",
				resumeRecoverableBatch: (origin: OwnerChannelOrigin) => {
					resumedRefs.push(origin.ref);
					return true;
				},
				isOwnerChannelLive: () => true,
				deliver: () => {},
				deliverMessage: () => true,
				deliverApproval: () => {},
				observeRunUsage: () => () => {},
				abortRun: (ref: string) => abortRefs.push(ref),
				releaseRun: () => {},
				control: () => ctrl,
			};

			// M1: Start scA (alive, holding telegram then yielding) + seed live unreleased recovering batch AND legacy missing-PID dead-holder batch.
			const mgrOther = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess-other")));
			const sentA: string[] = [];
			const tgA = makeTg(sentA);
			const senderDigest = ownerSenderDigest("telegram", "1001", tgA)!;
			const scA = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgrOther,
				getOwnerSessionManager: () => ownerMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: { ...deliv, hasRecoverableBatch: () => false } as never,
				ownerControl: () => ctrl,
				now: () => clockNow,
				wakeTimers,
			});
			scA.registerChannel(tgA);
			scA.start();
			const journal = new ChannelJournal(agentDir, "telegram");
			for (
				let i = 0;
				i < 40 &&
				(!journal.read().result.holder?.gen ||
					scA.getStates().find((st) => st.name === "telegram")?.state !== "armed");
				i++
			)
				await new Promise((r) => setTimeout(r, 20));
			const genA = journal.read().result.holder!.gen!;

			// Seed: live recovering batch owned by scA (not released), PLUS a legacy missing-PID batch from a dead session matching holder!
			journal.update(clockNow, (st) => {
				st.holder = { sessionId: "dead-other-sess", pid: 999_999, gen: "dead-gen" };
				st.batches.push(
					{
						id: "b-r73-live-rec",
						sessionId: mgrOther.getSessionId(),
						ownerSessionId: ownerMgr.getSessionId(),
						pid: process.pid,
						holderGen: genA,
						conversationKey: "conv-r73-m1",
						address: "12345",
						eventDigests: ["d-r73-m1"],
						allowlisted: true,
						acceptedAt: clockNow - 50,
						state: "accepted",
						owner: true,
						recovering: true,
						quota: true,
						senderDigest,
					},
					{
						id: "b-r73-nopid",
						sessionId: "dead-other-sess",
						ownerSessionId: ownerMgr.getSessionId(),
						conversationKey: "conv-r73-m2",
						address: "12345",
						eventDigests: ["d-r73-m2"],
						allowlisted: true,
						acceptedAt: clockNow - 20,
						state: "accepted",
						owner: true,
						senderDigest,
					},
				);
			});

			const sentB: string[] = [];
			const scB = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr,
				getOwnerSessionManager: () => ownerMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: deliv as never,
				ownerControl: () => ctrl,
				now: () => clockNow,
				wakeTimers,
			});
			scB.registerChannel(makeTg(sentB));
			scB.start();
			for (
				let i = 0;
				i < 40 && (scB.getStates().find((st) => st.name === "telegram")?.state !== "armed" || sentB.length < 1);
				i++
			)
				await new Promise((r) => setTimeout(r, 25));
			const genB = journal.read().result.holder!.gen!;

			// M1: scB MUST NOT supervise/resume/mutate/abort live scA's recovering batch!
			expect(resumedRefs).toEqual([]);
			expect(abortRefs).not.toContain("b-r73-live-rec");
			const afterLive = journal.read().result.batches.find((b) => b.id === "b-r73-live-rec");
			expect(afterLive?.state).toBe("accepted");
			expect(afterLive?.holderGen).toBe(genA);
			expect(afterLive?.quota).toBe(true);

			// M2: scB immediately adopted and replied to missing-PID dead previousHolder batch within 20ms (not waiting 24h)!
			expect(sentB).toEqual(["Adopted missing-PID dead-holder reply"]);
			const afterNoPid = journal.read().result.batches.find((b) => b.id === "b-r73-nopid");
			expect(afterNoPid?.state).toBe("replied");
			expect(afterNoPid?.holderGen).toBe(genB);

			await scA.stop();
			await scB.stop();
		} finally {
			takeOrphanedControlRecovery(join(dir, "agent"));
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("enforces durable inFlight notice custody, post-stop EIO recovery, permanentTo/overflowTargets tracking, atomic unanswered ownerNotice, OwnerWaitingNotices EIO retry, and push admission EIO recovery (Round 73 M3 & M4)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-r73-m3m4-"));
		const agentDir = join(dir, "agent");
		const cwd = join(dir, "cwd");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		try {
			const channelsPath = join(agentDir, "channels");
			mkdirSync(channelsPath, { recursive: true });
			writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
				mode: 0o600,
			});
			chmodSync(join(channelsPath, "telegram.token"), 0o600);
			let clockNow = 74_000_000;
			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (fn, ms) => setTimeout(fn, ms) as never,
				clearTimeout: (handle) => clearTimeout(handle as never),
			};
			const policies = resolveChannelPolicies([
				{
					telegram: {
						mode: "explicit",
						allowedSenders: ["1001", "1002"],
						ownerSenders: ["1001", "1002"],
						ownerPushPerHour: 10,
					},
				},
			]);
			const resolvedTg = (() => {
				const r = policies.get("telegram")!;
				return r.kind === "policy" ? r.policy : undefined;
			})()!;
			const journal = new ChannelJournal(agentDir, "telegram");
			const expectedA: ExpectedChannelHolder = { sessionId: "sess-r73-a", pid: process.pid, gen: "gen-r73-a" };
			const expectedB: ExpectedChannelHolder = { sessionId: "sess-r73-b", pid: process.pid, gen: "gen-r73-b" };
			let activeCustody: ExpectedChannelHolder = expectedA;
			const sentLog: Array<{ by: string; chat: string; text: string }> = [];
			let sendHook: ((by: string, chat: string, text: string, auth?: () => boolean) => Promise<void>) | undefined;
			const liveProducers = new Set<string>([`${expectedA.sessionId}\0${process.pid}\0${expectedA.gen}`]);

			const makeProv = (label: string) => {
				let polls = 0;
				const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
					agentDir,
					warn: () => {},
					fetch: async (url, init) => {
						if (String(url).endsWith("/getUpdates")) {
							polls += 1;
							if (polls === 1) {
								return new Response(JSON.stringify({ ok: true, result: [] }), {
									status: 200,
									headers: { "content-type": "application/json" },
								});
							}
							return new Promise<Response>((_res, rej) => {
								const sig = init?.signal;
								if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
								sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
									once: true,
								});
							});
						}
						return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
					},
				})!;
				prov.send = async (req) => {
					if (sendHook) {
						await sendHook(label, req.conversationKey, req.text, req.authorize);
						return undefined;
					}
					if (req.authorize && !req.authorize()) throw new ChannelAuthorizationError("telegram");
					sentLog.push({ by: label, chat: req.conversationKey, text: req.text });
					return undefined;
				};
				return prov;
			};
			const provA = makeProv("A");
			const provB = makeProv("B");
			const sd1 = ownerSenderDigest("telegram", "1001", provA)!;
			const sd2 = ownerSenderDigest("telegram", "1002", provA)!;

			const makePush = (holder: ExpectedChannelHolder, prov: ReturnType<typeof makeProv>, policyRef = resolvedTg) =>
				new OwnerPush({
					journal: () => journal,
					provider: () => prov,
					ownerPolicy: () => policyRef,
					ownerChannels: () => ["telegram"],
					checkCustody: (_ch, exp) => ((exp ?? holder).gen === activeCustody.gen ? "held" : "not_held"),
					serves: (_ch, exp) => (exp ?? holder).gen === activeCustody.gen,
					expectedHolder: () => holder,
					isProducerLive: (sid, pid, gen) => liveProducers.has(`${sid}\0${pid}\0${gen ?? ""}`),
					onFault: () => {},
					now: () => clockNow,
					warn: () => {},
				});

			const pushA = makePush(expectedA, provA);
			const pushB = makePush(expectedB, provB);

			journal.update(clockNow, (st) => {
				st.holder = { sessionId: expectedA.sessionId, pid: process.pid, gen: expectedA.gen };
				st.ownerConversations = [
					{ conversationKey: "chat-1", address: "1001", senderDigest: sd1, at: clockNow },
					{ conversationKey: "chat-2", address: "1002", senderDigest: sd2, at: clockNow + 1 },
				];
				st.ownerNotices = [{ key: "n-r73-inflight", text: "In-flight notice", at: clockNow }];
			});

			// M3(a) Part 1: While A's physical send is still in flight (durable `inFlight`), successor B skips the notice cleanly
			// AND channelJournalWakeAt emits bounded now + 15_000 for notice.inFlight!
			let sendEnteredA = false;
			let releaseSendA: (() => void) | undefined;
			sendHook = async (by, chat, text, auth) => {
				if (by === "A" && !sendEnteredA) {
					sendEnteredA = true;
					await new Promise<void>((res) => {
						releaseSendA = res;
					});
					if (auth && !auth()) throw new ChannelAuthorizationError("telegram");
					sentLog.push({ by, chat, text });
					return;
				}
				if (auth && !auth()) throw new ChannelAuthorizationError("telegram");
				sentLog.push({ by, chat, text });
			};
			const drainAPromise = pushA.drain("telegram", expectedA);
			for (let i = 0; i < 30 && !sendEnteredA; i++) await new Promise((r) => setTimeout(r, 10));
			expect(sendEnteredA).toBe(true);
			const inflightRow = journal.read().result.ownerNotices?.find((n) => n.key === "n-r73-inflight");
			expect(inflightRow?.inFlight?.gen).toBe(expectedA.gen);
			expect(
				channelJournalWakeAt("telegram", journal.read().result, clockNow, false, resolvedTg, undefined, undefined),
			).toBe(clockNow + 15_000);

			// Hand over custody to B while A is suspended mid-send: B MUST skip live inFlight without deleting or double-sending!
			activeCustody = expectedB;
			journal.update(clockNow, (st) => {
				st.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
			});
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentLog).toHaveLength(0);
			expect(journal.read().result.ownerNotices?.some((n) => n.key === "n-r73-inflight")).toBe(true);

			// Release A -> A fails authorize on chat-1 & chat-2 -> releases claim & clears inFlight -> B delivers cleanly!
			releaseSendA!();
			await drainAPromise;
			sendHook = undefined;
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentLog).toEqual([
				{ by: "B", chat: "chat-1", text: "In-flight notice" },
				{ by: "B", chat: "chat-2", text: "In-flight notice" },
			]);

			// M3(a) Part 2: Dead inFlight crash recovery:
			// (i) No partial progress + ownerPushes already holds `push:<key>` -> B removes dead notice without double-sending!
			// (ii) Partial `deliveredTo: ["chat-1"]` + dead inFlight -> B clears stale inFlight & sends ONLY chat-2!
			sentLog.length = 0;
			journal.update(clockNow, (st) => {
				st.ownerPushes = [...(st.ownerPushes ?? []), { k: "push:n-r73-dead-full", at: clockNow - 20 }];
				st.ownerNotices = [
					{
						key: "n-r73-dead-full",
						text: "Dead already pushed",
						at: clockNow - 20,
						inFlight: { attemptAt: clockNow - 20, sessionId: "dead-sess", pid: 999_999, gen: "dead-g" },
					},
					{
						key: "n-r73-dead-partial",
						text: "Dead partial notice",
						at: clockNow - 10,
						deliveredTo: ["chat-1"],
						inFlight: { attemptAt: clockNow - 10, sessionId: "dead-sess", pid: 999_999, gen: "dead-g" },
					},
				];
			});
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentLog).toEqual([{ by: "B", chat: "chat-2", text: "Dead partial notice" }]);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);

			// M3(b): EIO on scA's proved-unsent finalization followed IMMEDIATELY by await scA.stop() ->
			// module-level pendingNoticeFinalizations transfers & recovers on scB / pushB once storage recovers!
			sentLog.length = 0;
			const mgrA = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess-m3b")));
			const ownerMgrA = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess-m3b-owner")));
			const ctrlM3b: OwnerChannelControl = {
				drafts: () => [],
				approve: () => "absent",
				deny: () => "absent",
				waiting: () => ({ sessionId: mgrA.getSessionId(), cwd, work: { busy: false, phase: "idle" }, calls: [] }),
				onDraftHeld: () => () => {},
			};
			const delivM3b = {
				holdsForeground: () => false,
				holdMeteredMoves: () => () => {},
				isOwnerChannelLive: () => true,
				deliver: () => {},
				deliverMessage: () => true,
				deliverApproval: () => {},
				observeRunUsage: () => () => {},
				abortRun: () => {},
				releaseRun: () => {},
				control: () => ctrlM3b,
			};
			const scA = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgrA,
				getOwnerSessionManager: () => ownerMgrA,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: delivM3b as never,
				ownerControl: () => ctrlM3b,
				now: () => clockNow,
				wakeTimers,
			});
			const tgScA = makeProv("scA");
			let failScAUnsent = false;
			let scAChat2Hooked = false;
			sendHook = async (by, chat, text) => {
				if (by === "scA" && chat === "chat-2") scAChat2Hooked = true;
				if (by === "scA" && failScAUnsent) throw new ChannelSendError("temp", "unsent");
				sentLog.push({ by, chat, text });
			};
			scA.registerChannel(tgScA);
			scA.start();
			for (
				let i = 0;
				i < 40 &&
				(!journal.read().result.holder?.gen ||
					scA.getStates().find((st) => st.name === "telegram")?.state !== "armed");
				i++
			)
				await new Promise((r) => setTimeout(r, 20));
			const jScA = (scA as unknown as { journal: (ch: string) => ChannelJournal }).journal("telegram");
			const expectedScA = (
				scA as unknown as { expectedHolder: (ch: string) => ExpectedChannelHolder }
			).expectedHolder("telegram");
			jScA.update(clockNow, (st) => {
				st.ownerNotices = [{ key: "n-r73-stop-eio", text: "Post-stop recovered notice", at: clockNow }];
			});
			const origScAUpdate = jScA.update.bind(jScA);
			let scAFinalizationAttempt = 0;
			const scAEioSpy = vi.spyOn(jScA, "update").mockImplementation((ts, fn) => {
				// After chat-2 sendHook runs: #1 = postSend chat-2, #2 = aggregate runFinalization(false) -> EIO!
				if (scAChat2Hooked) {
					scAFinalizationAttempt += 1;
					if (scAFinalizationAttempt === 2) throw Object.assign(new Error("EIO"), { code: "EIO" });
				}
				return origScAUpdate(ts, fn);
			});
			failScAUnsent = true;
			expect(await (scA as unknown as { ownerPush: OwnerPush }).ownerPush.drain("telegram", expectedScA)).toBe(
				false,
			);
			expect(scAFinalizationAttempt).toBe(2);
			const preFlushNotice = journal.read().result.ownerNotices?.find((n) => n.key === "n-r73-stop-eio");
			expect(preFlushNotice?.inFlight).toBeDefined();
			expect(preFlushNotice?.retryAt).toBeUndefined();
			await scA.stop();
			scAEioSpy.mockRestore();
			failScAUnsent = false;
			sendHook = undefined;

			// Now hand hold to B -> pushB.drain flushes module-level pendingNoticeFinalizations & delivers once after backoff!
			activeCustody = expectedB;
			journal.update(clockNow, (st) => {
				st.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
			});
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(journal.read().result.ownerNotices?.find((n) => n.key === "n-r73-stop-eio")?.retryAt).toBe(
				clockNow + 1_000,
			);
			clockNow += 1_000;
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentLog).toEqual([
				{ by: "B", chat: "chat-1", text: "Post-stop recovered notice" },
				{ by: "B", chat: "chat-2", text: "Post-stop recovered notice" },
			]);

			// M3(c): Mixed outcome [chat-1 permanent, chat-2 transient] -> persists permanentTo:["chat-1"];
			// plus multi-target overflow keeps unfinished recipient in overflowTargets without double-sending delivered target!
			sentLog.length = 0;
			journal.update(clockNow, (st) => {
				st.ownerNotices = [{ key: "n-r73-perm-mix", text: "Mixed permanent/transient", at: clockNow }];
			});
			sendHook = async (_by, chat, text) => {
				if (chat === "chat-1") throw new ChannelSendError("blocked", "unsent", { permanent: true });
				if (text === "Mixed permanent/transient" && chat === "chat-2") throw new ChannelSendError("temp", "unsent");
			};
			await pushB.drain("telegram", expectedB);
			sendHook = undefined;
			const afterMix = journal.read().result.ownerNotices?.find((n) => n.key === "n-r73-perm-mix");
			expect(afterMix?.permanentTo).toEqual(["chat-1"]);
			expect(afterMix?.retryAt).toBe(clockNow + 1_000);
			clockNow += 1_000;
			await pushB.drain("telegram", expectedB);
			expect(sentLog).toEqual([{ by: "B", chat: "chat-2", text: "Mixed permanent/transient" }]);

			sentLog.length = 0;
			const ovPolicies = resolveChannelPolicies([
				{
					telegram: {
						mode: "explicit",
						allowedSenders: ["1001", "1002"],
						ownerSenders: ["1001", "1002"],
						ownerPushPerHour: 1,
					},
				},
			]);
			const ovTgPolicy = (() => {
				const r = ovPolicies.get("telegram")!;
				return r.kind === "policy" ? r.policy : undefined;
			})()!;
			const pushOv = makePush(expectedB, provB, ovTgPolicy);
			journal.update(clockNow, (st) => {
				st.ownerPushSuppressed = undefined;
				st.ownerPushes = [{ k: "push:earlier-ov", at: clockNow - 100 }];
				st.ownerNotices = [{ key: "n-r73-ov-multi", text: "Overflow multi", at: clockNow }];
			});
			let failChat2Transient = true;
			sendHook = async (by, chat, text) => {
				if (chat === "chat-2" && failChat2Transient) throw new ChannelSendError("temp", "unsent");
				sentLog.push({ by, chat, text });
			};
			await pushOv.drain("telegram", expectedB);
			const afterOvPartial = journal.read().result.ownerNotices?.find((n) => n.key === "n-r73-ov-multi");
			expect(afterOvPartial?.overflowTargets?.deliveredTo).toEqual(["chat-1"]);
			expect(afterOvPartial?.overflowTargets?.k.startsWith("push:overflow:")).toBe(true);
			expect(afterOvPartial?.retryAt).toBe(clockNow + 1_000);
			failChat2Transient = false;
			clockNow += 1_000;
			await pushOv.drain("telegram", expectedB);
			sendHook = undefined;
			expect(sentLog).toEqual([
				{
					by: "B",
					chat: "chat-1",
					text: "1 more update(s) waiting past channels.telegram.ownerPushPerHour; send status.",
				},
				{
					by: "B",
					chat: "chat-2",
					text: "1 more update(s) waiting past channels.telegram.ownerPushPerHour; send status.",
				},
			]);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);

			// M4(c): Transient EIO on direct OwnerPush.push admission queues in pendingNoticeAdmissions and recovers on next drain!
			sentLog.length = 0;
			const origUpdate = journal.update.bind(journal);
			let failDirectPushAdmit = true;
			const admitSpy = vi.spyOn(journal, "update").mockImplementation((ts, fn) => {
				if (failDirectPushAdmit) {
					failDirectPushAdmit = false;
					throw Object.assign(new Error("EIO"), { code: "EIO" });
				}
				return origUpdate(ts, fn);
			});
			expect(await pushB.push("telegram", "n-r73-admit-eio", "Recovered direct push", expectedB)).toBe(false);
			admitSpy.mockRestore();
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentLog).toEqual([
				{ by: "B", chat: "chat-1", text: "Recovered direct push" },
				{ by: "B", chat: "chat-2", text: "Recovered direct push" },
			]);

			// M4(b): Transient EIO on OwnerWaitingNotices -> OwnerPush.tell leaves told unset and retries on next alarm!
			sentLog.length = 0;
			const waitAlarms: Array<{ cb: () => void; ms: number }> = [];
			const waitTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (cb, ms) => {
					waitAlarms.push({ cb, ms });
					return setTimeout(cb, 60_000) as never;
				},
				clearTimeout: (h) => clearTimeout(h as never),
			};
			let failTellAdmit = true;
			const tellSpy = vi.spyOn(journal, "update").mockImplementation((ts, fn) => {
				if (failTellAdmit) {
					failTellAdmit = false;
					throw Object.assign(new Error("EIO"), { code: "EIO" });
				}
				return origUpdate(ts, fn);
			});
			const waitingNotices = new OwnerWaitingNotices({
				push: pushB,
				waiting: () => ({
					sessionId: "sess-wait-r73",
					cwd,
					work: { busy: false, phase: "idle" },
					calls: [{ key: "call-r73", what: "Approve deploy", since: clockNow - 180_000 }],
				}),
				timers: waitTimers,
				warn: () => {},
			});
			waitingNotices.touch();
			await new Promise<void>((res) => queueMicrotask(res));
			await new Promise<void>((res) => queueMicrotask(res));
			tellSpy.mockRestore();
			expect(sentLog).toHaveLength(0);
			expect(waitAlarms.some((a) => a.ms === OWNER_WAITING_READ_SPACING_MS)).toBe(true);
			clockNow += OWNER_WAITING_READ_SPACING_MS;
			const lastAlarm = waitAlarms[waitAlarms.length - 1]!;
			lastAlarm.cb();
			await new Promise((r) => setTimeout(r, 20));
			expect(sentLog.length).toBe(2);
			expect(sentLog[0]?.text).toContain("Approve deploy");
			waitingNotices.stop();

			// M4(a): Transient EIO during unanswered owner-batch settlement keeps "accepted", then atomically commits "unanswered" + ownerNotices!
			sentLog.length = 0;
			const unDir = mkdtempSync(join(tmpdir(), "pi-r73-m4a-"));
			try {
				const unAgentDir = join(unDir, "agent");
				mkdirSync(join(unAgentDir, "channels"), { recursive: true });
				writeFileSync(
					join(unAgentDir, "channels", "telegram.token"),
					"123456:validTokenValue1234567890abcdefghij\n",
					{ mode: 0o600 },
				);
				chmodSync(join(unAgentDir, "channels", "telegram.token"), 0o600);
				const unMgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(unDir, "sess")));
				const unOwnerMgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(unDir, "owner")));
				const unUserMsg = {
					role: "user" as const,
					content: [{ type: "text" as const, text: "unanswered q" }],
					timestamp: clockNow - 400,
				};
				stampTurnOrigin(unUserMsg, ownerChannelTurnOrigin({ channel: "telegram", ref: "b-r73-unans" }));
				unOwnerMgr.appendMessage(unUserMsg);
				// Empty assistant stop -> readBatchOutcome returns unanswered("empty")!
				unOwnerMgr.appendMessage({
					role: "assistant",
					content: [],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: clockNow - 300,
				});
				const unCtrl: OwnerChannelControl = {
					drafts: () => [],
					approve: () => "absent",
					deny: () => "absent",
					waiting: () => ({
						sessionId: unMgr.getSessionId(),
						cwd,
						work: { busy: false, phase: "idle" },
						calls: [],
					}),
					onDraftHeld: () => () => {},
				};
				const unDeliv = {
					holdsForeground: () => false,
					holdMeteredMoves: () => () => {},
					isOwnerChannelLive: () => true,
					deliver: () => {},
					deliverMessage: () => true,
					deliverApproval: () => {},
					observeRunUsage: () => () => {},
					abortRun: () => {},
					releaseRun: () => {},
					control: () => unCtrl,
				};
				const scUn = new SessionChannels({
					getAgentDir: () => unAgentDir,
					getSessionManager: () => unMgr,
					getOwnerSessionManager: () => unOwnerMgr,
					getChannelPolicies: () => policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					ownerDelivery: unDeliv as never,
					ownerControl: () => unCtrl,
					now: () => clockNow,
					wakeTimers,
				});
				const unSent: string[] = [];
				const tgUn = makeProv("un");
				tgUn.send = async (req) => {
					unSent.push(req.text);
					return undefined;
				};
				scUn.registerChannel(tgUn);
				scUn.start();
				const unJ = new ChannelJournal(unAgentDir, "telegram");
				for (
					let i = 0;
					i < 40 &&
					(!unJ.read().result.holder?.gen ||
						scUn.getStates().find((st) => st.name === "telegram")?.state !== "armed");
					i++
				)
					await new Promise((r) => setTimeout(r, 20));
				const unGen = unJ.read().result.holder!.gen!;
				unJ.update(clockNow, (st) => {
					st.ownerConversations = [
						{ conversationKey: "chat-1", address: "1001", senderDigest: sd1, at: clockNow },
					];
					st.batches.push({
						id: "b-r73-unans",
						sessionId: unMgr.getSessionId(),
						ownerSessionId: unOwnerMgr.getSessionId(),
						pid: process.pid,
						holderGen: unGen,
						conversationKey: "chat-1",
						address: "1001",
						eventDigests: ["d-r73-unans"],
						allowlisted: true,
						acceptedAt: clockNow - 50,
						state: "accepted",
						owner: true,
						senderDigest: sd1,
					});
				});
				const jUnRef = (scUn as unknown as { journal: (ch: string) => ChannelJournal }).journal("telegram");
				const origUnUpdate = jUnRef.update.bind(jUnRef);
				let failSettle = true;
				const settleSpy = vi.spyOn(jUnRef, "update").mockImplementation((ts, fn) => {
					if (failSettle) {
						failSettle = false;
						throw Object.assign(new Error("EIO"), { code: "EIO" });
					}
					return origUnUpdate(ts, fn);
				});
				await (scUn as unknown as { work: () => Promise<void> }).work();
				settleSpy.mockRestore();
				expect(unJ.read().result.batches.find((b) => b.id === "b-r73-unans")?.state).toBe("accepted");
				expect(unSent).toHaveLength(0);

				clockNow += 1_000;
				await (scUn as unknown as { work: () => Promise<void> }).work();
				expect(unJ.read().result.batches.find((b) => b.id === "b-r73-unans")?.state).toBe("unanswered");
				expect(unSent).toEqual([expect.stringContaining("Your message got no answer")]);
				await scUn.stop();
			} finally {
				rmSync(unDir, { recursive: true, force: true });
			}
		} finally {
			takeOrphanedControlRecovery(join(dir, "agent"));
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("drives backoff retry wake via onRetryScheduled and authorize custody-fault EIO, and recovers task-claim cleanups under EIO across yield and partial stop (Round 73 M5 & M6)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-r73-m5m6-"));
		const agentDir = join(dir, "agent");
		const cwd = join(dir, "cwd");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		try {
			const channelsPath = join(agentDir, "channels");
			mkdirSync(channelsPath, { recursive: true });
			writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
				mode: 0o600,
			});
			chmodSync(join(channelsPath, "telegram.token"), 0o600);
			let clockNow = 75_000_000;
			const wakeEntries: Array<{ cb: () => void; ms: number }> = [];
			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (cb, ms) => {
					wakeEntries.push({ cb, ms });
					return setTimeout(() => {}, ms) as never;
				},
				clearTimeout: (h) => clearTimeout(h as never),
			};
			const policies = resolveChannelPolicies([
				{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
			]);
			const resolvedTg = (() => {
				const r = policies.get("telegram")!;
				return r.kind === "policy" ? r.policy : undefined;
			})()!;

			// M5(a) + (b): Real SessionChannels with onRetryScheduled -> scheduleWork -> armWake -> wake callback drives retry!
			const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess")));
			const ownerMgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess-owner")));
			const ctrl: OwnerChannelControl = {
				drafts: () => [],
				approve: () => "absent",
				deny: () => "absent",
				waiting: () => ({ sessionId: mgr.getSessionId(), cwd, work: { busy: false, phase: "idle" }, calls: [] }),
				onDraftHeld: () => () => {},
			};
			const deliv = {
				holdsForeground: () => false,
				holdMeteredMoves: () => () => {},
				isOwnerChannelLive: () => true,
				deliver: () => {},
				deliverMessage: () => true,
				deliverApproval: () => {},
				observeRunUsage: () => () => {},
				abortRun: () => {},
				releaseRun: () => {},
				control: () => ctrl,
			};
			const sc = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr,
				getOwnerSessionManager: () => ownerMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: deliv as never,
				ownerControl: () => ctrl,
				now: () => clockNow,
				wakeTimers,
			});
			let polls = 0;
			const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
			const sent: string[] = [];
			let failTransientOnce = false;
			let injectAuthCustodyEio = false;
			const jSc = (sc as unknown as { journal: (ch: string) => ChannelJournal }).journal("telegram");
			const origRead = jSc.read.bind(jSc);
			prov.send = async (req) => {
				if (failTransientOnce) {
					failTransientOnce = false;
					throw new ChannelSendError("temp", "unsent");
				}
				if (injectAuthCustodyEio) {
					injectAuthCustodyEio = false;
					const spy = vi.spyOn(jSc, "read").mockImplementationOnce(() => {
						throw Object.assign(new Error("EIO"), { code: "EIO" });
					});
					try {
						if (req.authorize && !req.authorize()) throw new ChannelAuthorizationError("telegram");
					} finally {
						spy.mockRestore();
					}
				} else if (req.authorize && !req.authorize()) {
					throw new ChannelAuthorizationError("telegram");
				}
				sent.push(req.text);
				return undefined;
			};
			void origRead;
			sc.registerChannel(prov);
			sc.start();
			const journal = new ChannelJournal(agentDir, "telegram");
			for (
				let i = 0;
				i < 40 &&
				(!journal.read().result.holder?.gen ||
					sc.getStates().find((st) => st.name === "telegram")?.state !== "armed");
				i++
			)
				await new Promise((r) => setTimeout(r, 20));
			const sd1 = ownerSenderDigest("telegram", "1001", prov)!;
			journal.update(clockNow, (st) => {
				st.ownerConversations = [{ conversationKey: "chat-1", address: "1001", senderDigest: sd1, at: clockNow }];
				st.ownerNotices = [{ key: "n-r73-wake", text: "Auto wake notice", at: clockNow }];
			});

			// M5(a): Initial work() fails transiently -> commits retryAt + triggers onRetryScheduled -> armWake schedules 1000ms timer!
			failTransientOnce = true;
			wakeEntries.length = 0;
			await (sc as unknown as { work: () => Promise<void> }).work();
			await new Promise<void>((res) => queueMicrotask(res));
			await new Promise<void>((res) => queueMicrotask(res));
			expect(sent).toHaveLength(0);
			expect(journal.read().result.ownerNotices?.[0]?.retryAt).toBe(clockNow + 1_000);
			const wakeA = wakeEntries.find((w) => w.ms === 1_000);
			expect(wakeA).toBeDefined();

			// Fire ONLY the scheduled wake callback once retryAt arrives (no manual drain/work call!).
			clockNow += 1_000;
			wakeA!.cb();
			for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 20));
			expect(sent).toEqual(["Auto wake notice"]);

			// M5(b): Custody-read EIO inside per-target authorize() -> custodyFault (NOT authSkipped!) -> retryAt + scheduled wake!
			sent.length = 0;
			journal.update(clockNow, (st) => {
				st.ownerNotices = [{ key: "n-r73-auth-eio", text: "Auth EIO notice", at: clockNow }];
			});
			injectAuthCustodyEio = true;
			wakeEntries.length = 0;
			await (sc as unknown as { work: () => Promise<void> }).work();
			await new Promise<void>((res) => queueMicrotask(res));
			await new Promise<void>((res) => queueMicrotask(res));
			expect(sent).toHaveLength(0);
			const authEioRow = journal.read().result.ownerNotices?.find((n) => n.key === "n-r73-auth-eio");
			expect(authEioRow?.attempts).toBe(1);
			expect(authEioRow?.retryAt).toBe(clockNow + 1_000);
			const wakeB = wakeEntries.find((w) => w.ms === 1_000);
			expect(wakeB).toBeDefined();
			clockNow += 1_000;
			wakeB!.cb();
			for (let i = 0; i < 30 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 20));
			expect(sent).toEqual(["Auth EIO notice"]);
			await sc.stop();

			// M6(i): Transient EIO on releaseOwnClaim() -> pendingTaskClaimCleanups flushes in successor drainTaskControls by exact claimId & wakes B!
			{
				const expectedA: ExpectedChannelHolder = {
					sessionId: "sess-r73-m6a",
					pid: process.pid,
					gen: "gen-r73-m6a",
				};
				const expectedB: ExpectedChannelHolder = {
					sessionId: "sess-r73-m6b",
					pid: process.pid,
					gen: "gen-r73-m6b",
				};
				const cmdId = digest("cmd-r73-m6-yield");
				const selection = { bot: "bot-r73", routine: "rt-r73", incarnation: "inc-r73" };
				journal.update(clockNow, (st) => {
					st.holder = { sessionId: expectedA.sessionId, pid: process.pid, gen: expectedA.gen };
					st.ownerTaskCommands = [
						{
							id: cmdId,
							action: "stop",
							selection,
							revision: 1,
							occurrenceIds: [],
							refs: [],
							admittedAt: clockNow,
							conversation: "conv-m6",
							address: "12345",
							sender: "sd-m6",
							policyHash: digest("ph-r73-m6"),
							state: "pending",
							cwd,
						},
					];
				});
				const stopKeys: string[] = [];
				const consumeKeys: string[] = [];
				let holdsA = true;
				let releasedCallsA = 0;
				const taskPort = {
					getBotTeamStore: () => ({
						getRoutine: () => ({ id: "rt-r73", enabled: false }),
						stopBotTask: (req: { readonly key: string }) => {
							stopKeys.push(req.key);
							return { kind: "paused" as const, ids: [] };
						},
						consumeTaskStop: (key: string) => {
							consumeKeys.push(key);
						},
					}),
				} as never;
				const origUpdate = journal.update.bind(journal);
				let updateIdx = 0;
				const spy = vi.spyOn(journal, "update").mockImplementation((ts, fn) => {
					updateIdx += 1;
					// #1 = claimAttempt; #2 = releaseOwnClaim -> EIO! (live() uses origUpdate directly)
					if (updateIdx === 2) throw Object.assign(new Error("EIO"), { code: "EIO" });
					return origUpdate(ts, fn);
				});
				await drainTaskControls(
					taskPort,
					journal.read().result.ownerTaskCommands!,
					journal,
					agentDir,
					"telegram",
					clockNow,
					() => {
						holdsA = false;
						origUpdate(clockNow, (st) => {
							st.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
						});
						return true;
					},
					async () => {},
					undefined,
					{
						expectedHolder: expectedA,
						holdsJournal: () => holdsA,
						onClaimReleased: () => {
							releasedCallsA += 1;
						},
					},
				);
				spy.mockRestore();
				// Still claimed until flush runs!
				expect(journal.read().result.ownerTaskCommands?.[0]?.claimedBy?.gen).toBe(expectedA.gen);
				expect(stopKeys).toHaveLength(0);

				// Successor B's drainTaskControls flushes pendingTaskClaimCleanups, fires onClaimReleased, and completes command!
				await drainTaskControls(
					taskPort,
					journal.read().result.ownerTaskCommands!,
					journal,
					agentDir,
					"telegram",
					clockNow,
					() => true,
					async () => {},
					undefined,
					{ expectedHolder: expectedB, holdsJournal: () => true },
				);
				expect(releasedCallsA).toBe(1);
				expect(stopKeys).toHaveLength(1);
				expect(consumeKeys).toHaveLength(1);
				expect(journal.read().result.ownerTaskCommands?.[0]?.state).toBe("queued");
				expect(journal.read().result.ownerTaskCommands?.[0]?.claimedBy).toBeUndefined();
			}

			// M6(ii): Transient EIO on BOTH post-stopBotTask `stopCaptured` write AND terminal finalizer write after takeover ->
			// successor flush preserves stopCaptured/occurrenceIds/refs, retires claimedBy, fires onClaimReleased, and B finishes without re-calling stopBotTask!
			{
				const expectedA: ExpectedChannelHolder = {
					sessionId: "sess-r73-p2a",
					pid: process.pid,
					gen: "gen-r73-p2a",
				};
				const expectedB: ExpectedChannelHolder = {
					sessionId: "sess-r73-p2b",
					pid: process.pid,
					gen: "gen-r73-p2b",
				};
				const cmdId = digest("cmd-r73-m6-partial-eio");
				const selection = { bot: "bot-r73", routine: "rt-r73", incarnation: "inc-r73" };
				journal.update(clockNow, (st) => {
					st.holder = { sessionId: expectedA.sessionId, pid: process.pid, gen: expectedA.gen };
					st.ownerTaskCommands = [
						{
							id: cmdId,
							action: "stop",
							selection,
							revision: 2,
							occurrenceIds: [],
							refs: [],
							admittedAt: clockNow,
							conversation: "conv-m6p",
							address: "12345",
							sender: "sd-m6",
							policyHash: digest("ph-r73-m6p"),
							state: "pending",
							cwd,
						},
					];
				});
				const stopKeys: string[] = [];
				const consumeKeys: string[] = [];
				let holdsA = true;
				let releasedCallsA = 0;
				const origUpdate = journal.update.bind(journal);
				let updateIdx = 0;
				const spy = vi.spyOn(journal, "update").mockImplementation((ts, fn) => {
					updateIdx += 1;
					// #1 = claimAttempt; #2 = post-stopBotTask stopCaptured write (EIO!); #3 = runTerminalCleanup (EIO!)
					if (updateIdx === 2 || updateIdx === 3) throw Object.assign(new Error("EIO"), { code: "EIO" });
					return origUpdate(ts, fn);
				});
				const taskPort = {
					getBotTeamStore: () => ({
						getRoutine: () => ({ id: "rt-r73", enabled: false }),
						stopBotTask: (req: { readonly key: string }) => {
							stopKeys.push(req.key);
							holdsA = false;
							origUpdate(clockNow, (st) => {
								st.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
							});
							return { kind: "paused" as const, ids: ["occ-r73-m6"] };
						},
						consumeTaskStop: (key: string) => {
							consumeKeys.push(key);
						},
					}),
				} as never;

				await drainTaskControls(
					taskPort,
					journal.read().result.ownerTaskCommands!,
					journal,
					agentDir,
					"telegram",
					clockNow,
					() => true,
					async () => {},
					undefined,
					{
						expectedHolder: expectedA,
						holdsJournal: () => holdsA,
						onClaimReleased: () => {
							releasedCallsA += 1;
						},
					},
				);
				spy.mockRestore();
				expect(stopKeys).toHaveLength(1);
				expect(consumeKeys).toHaveLength(0);

				// Successor B flushes pendingStopIds + clears claimedBy + skips re-calling stopBotTask!
				await drainTaskControls(
					taskPort,
					journal.read().result.ownerTaskCommands!,
					journal,
					agentDir,
					"telegram",
					clockNow,
					() => true,
					async () => {},
					undefined,
					{ expectedHolder: expectedB, holdsJournal: () => true },
				);
				expect(releasedCallsA).toBe(1);
				expect(stopKeys).toHaveLength(1);
				expect(consumeKeys).toHaveLength(1);
				const doneCmd = journal.read().result.ownerTaskCommands?.[0];
				expect(doneCmd?.state).toBe("queued");
				expect(doneCmd?.stopCaptured).toBe(true);
				expect(doneCmd?.occurrenceIds).toEqual(["occ-r73-m6"]);
				expect(doneCmd?.claimedBy).toBeUndefined();
			}
		} finally {
			takeOrphanedControlRecovery(join(dir, "agent"));
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("recovers dead per-recipient inFlight.target notices with immediate per-target flush, preserves partial hourly quota debits and overflow permanentTo, and retracts partially admitted OwnerWaitingNotices (Round 74 M1, M2 & Low 1)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-r74-m1m2l1-"));
		const agentDir = join(dir, "agent");
		const cwd = join(dir, "cwd");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		try {
			const channelsPath = join(agentDir, "channels");
			mkdirSync(channelsPath, { recursive: true });
			writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
				mode: 0o600,
			});
			chmodSync(join(channelsPath, "telegram.token"), 0o600);
			let clockNow = 76_000_000;
			const policies = resolveChannelPolicies([
				{
					telegram: {
						mode: "explicit",
						allowedSenders: ["1001", "1002", "1003"],
						ownerSenders: ["1001", "1002", "1003"],
						ownerPushPerHour: 10,
					},
				},
			]);
			const resolvedTg = (() => {
				const r = policies.get("telegram")!;
				return r.kind === "policy" ? r.policy : undefined;
			})()!;
			const journal = new ChannelJournal(agentDir, "telegram");
			const expectedB: ExpectedChannelHolder = { sessionId: "sess-r74-b", pid: process.pid, gen: "gen-r74-b" };
			const sentLog: Array<{ chat: string; text: string }> = [];
			let sendHook: ((chat: string, text: string) => Promise<void>) | undefined;

			let polls = 0;
			const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
			prov.send = async (req) => {
				if (req.authorize && !req.authorize()) throw new ChannelAuthorizationError("telegram");
				if (sendHook) {
					await sendHook(req.conversationKey, req.text);
					return undefined;
				}
				sentLog.push({ chat: req.conversationKey, text: req.text });
				return undefined;
			};

			const sd1 = ownerSenderDigest("telegram", "1001", prov)!;
			const sd2 = ownerSenderDigest("telegram", "1002", prov)!;
			const sd3 = ownerSenderDigest("telegram", "1003", prov)!;
			const makePush = (policyRef = resolvedTg) =>
				new OwnerPush({
					journal: () => journal,
					provider: () => prov,
					ownerPolicy: () => policyRef,
					ownerChannels: () => ["telegram"],
					checkCustody: () => "held",
					serves: () => true,
					expectedHolder: () => expectedB,
					isProducerLive: () => false,
					onFault: () => {},
					now: () => clockNow,
					warn: () => {},
				});
			const pushB = makePush();

			journal.update(clockNow, (st) => {
				st.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
				st.ownerConversations = [
					{ conversationKey: "chat-1", address: "1001", senderDigest: sd1, at: clockNow },
					{ conversationKey: "chat-2", address: "1002", senderDigest: sd2, at: clockNow + 1 },
					{ conversationKey: "chat-3", address: "1003", senderDigest: sd3, at: clockNow + 2 },
				];
				// M1(a): Dead inFlight with target:"chat-2" and deliveredTo:["chat-1"] -> B moves ONLY chat-2 to ambiguousTo and sends ONLY chat-3!
				st.ownerNotices = [
					{
						key: "n-r74-dead-partial",
						text: "Dead target-2",
						at: clockNow - 30,
						deliveredTo: ["chat-1"],
						inFlight: {
							attemptAt: clockNow - 30,
							sessionId: "dead-sess",
							pid: 999_999,
							gen: "dead-gen",
							target: "chat-2",
						},
					},
				];
			});
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentLog).toEqual([{ chat: "chat-3", text: "Dead target-2" }]);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);
			expect(journal.read().result.ownerPushes?.some((p) => p.k === "push:n-r74-dead-partial")).toBe(true);

			// M1(b): Dead inFlight with NO prior progress and target:"chat-1" -> moves chat-1 to ambiguousTo and STILL delivers chat-2 + chat-3!
			sentLog.length = 0;
			journal.update(clockNow, (st) => {
				st.ownerNotices = [
					{
						key: "n-r74-dead-first",
						text: "Dead target-1",
						at: clockNow - 20,
						inFlight: {
							attemptAt: clockNow - 20,
							sessionId: "dead-sess",
							pid: 999_999,
							gen: "dead-gen",
							target: "chat-1",
						},
					},
				];
			});
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentLog).toEqual([
				{ chat: "chat-2", text: "Dead target-1" },
				{ chat: "chat-3", text: "Dead target-1" },
			]);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);
			expect(journal.read().result.ownerPushes?.some((p) => p.k === "push:n-r74-dead-first")).toBe(true);

			// M1(c): Live per-recipient inFlight.target stamped before send, and 1-shot EIO on post-send per-target flush halts advancing & recovers!
			sentLog.length = 0;
			journal.update(clockNow, (st) => {
				st.ownerConversations = [
					{ conversationKey: "chat-1", address: "1001", senderDigest: sd1, at: clockNow },
					{ conversationKey: "chat-2", address: "1002", senderDigest: sd2, at: clockNow + 1 },
				];
				st.ownerNotices = [{ key: "n-r74-per-target", text: "Per-target flush", at: clockNow }];
			});
			const origUpdate = journal.update.bind(journal);
			let updateCount = 0;
			let sawStampedTarget: string | undefined;
			let sawDebitBeforeSend = false;
			const eioFlushSpy = vi.spyOn(journal, "update").mockImplementation((ts, fn) => {
				updateCount += 1;
				// #1 = drain claim; #2 = preSend chat-1; #3 = postSend chat-1 -> EIO!
				if (updateCount === 3) throw Object.assign(new Error("EIO"), { code: "EIO" });
				return origUpdate(ts, fn);
			});
			sendHook = async (chat, text) => {
				if (chat === "chat-1") {
					const st = journal.read().result;
					sawStampedTarget = st.ownerNotices?.find((n) => n.key === "n-r74-per-target")?.inFlight?.target;
					sawDebitBeforeSend = st.ownerPushes?.some((p) => p.k === "push:n-r74-per-target") === true;
				}
				sentLog.push({ chat, text });
			};
			expect(await pushB.drain("telegram", expectedB)).toBe(false);
			eioFlushSpy.mockRestore();
			sendHook = undefined;
			// #1 drain claim, #2 preSend chat-1, #3 postSend chat-1 (threw EIO, halting chat-2), #4 aggregate runFinalization(false) succeeded!
			expect(updateCount).toBe(4);
			expect(sawStampedTarget).toBe("chat-1");
			expect(sawDebitBeforeSend).toBe(true);
			// Halted BEFORE attempting chat-2!
			expect(sentLog).toEqual([{ chat: "chat-1", text: "Per-target flush" }]);

			// Aggregate runFinalization(false) (#4) already recorded deliveredTo:["chat-1"], cleared inFlight, and armed retryAt;
			// draining at clockNow stays behind retryAt until backoff elapses, then sends ONLY chat-2!
			const midNotice = journal.read().result.ownerNotices?.find((n) => n.key === "n-r74-per-target");
			expect(midNotice?.deliveredTo).toEqual(["chat-1"]);
			expect(midNotice?.inFlight).toBeUndefined();
			expect(midNotice?.retryAt).toBe(clockNow + 1_000);
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentLog).toEqual([{ chat: "chat-1", text: "Per-target flush" }]);
			clockNow += 1_000;
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentLog).toEqual([
				{ chat: "chat-1", text: "Per-target flush" },
				{ chat: "chat-2", text: "Per-target flush" },
			]);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);

			// M2(a): Partial delivery keeps hourly quota debit in ownerPushes so a 2nd notice overflows (ownerPushPerHour=1),
			// while n1 still finishes chat-2 after backoff without overflowing or double-debiting!
			sentLog.length = 0;
			const ovPolicies = resolveChannelPolicies([
				{
					telegram: {
						mode: "explicit",
						allowedSenders: ["1001", "1002"],
						ownerSenders: ["1001", "1002"],
						ownerPushPerHour: 1,
					},
				},
			]);
			const ovTgPolicy = (() => {
				const r = ovPolicies.get("telegram")!;
				return r.kind === "policy" ? r.policy : undefined;
			})()!;
			const pushCap1 = makePush(ovTgPolicy);
			journal.update(clockNow, (st) => {
				st.ownerPushes = undefined;
				st.ownerPushSuppressed = undefined;
				st.ownerNotices = [
					{ key: "n-r74-m2-1", text: "Notice one partial", at: clockNow },
					{ key: "n-r74-m2-2", text: "Notice two overflows", at: clockNow + 1 },
				];
			});
			sendHook = async (chat, text) => {
				if (text === "Notice one partial" && chat === "chat-2") throw new ChannelSendError("temp", "unsent");
				sentLog.push({ chat, text });
			};
			await pushCap1.drain("telegram", expectedB);
			// Second drain pass at same clockNow skips n1 (behind retryAt) and hits n2 -> overflows!
			await pushCap1.drain("telegram", expectedB);
			sendHook = undefined;
			// n1 delivered chat-1 (preserving push:n-r74-m2-1 debit!), then paused on chat-2 transient;
			// distinct n2 hit ownerPushPerHour=1 overflow instead of sending "Notice two overflows" to chat-1!
			expect(sentLog.some((e) => e.text === "Notice two overflows")).toBe(false);
			expect(journal.read().result.ownerPushes?.some((p) => p.k === "push:n-r74-m2-1")).toBe(true);
			expect(journal.read().result.ownerPushSuppressed).toBe(1);
			expect(sentLog.filter((e) => e.text.includes("1 more update(s) waiting"))).toHaveLength(2);

			// Advance backoff: n1 finishes chat-2 cleanly WITHOUT overflowing or adding a duplicate debit!
			sentLog.length = 0;
			clockNow += 1_000;
			await pushCap1.drain("telegram", expectedB);
			expect(sentLog).toEqual([{ chat: "chat-2", text: "Notice one partial" }]);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);
			expect(journal.read().result.ownerPushes?.filter((p) => p.k === "push:n-r74-m2-1")).toHaveLength(1);

			// M2(b): Overflow notice with [chat-1 permanent, chat-2 transient] releases overflow marker yet preserves overflowTargets.permanentTo:["chat-1"]!
			sentLog.length = 0;
			journal.update(clockNow, (st) => {
				st.ownerPushSuppressed = undefined;
				st.ownerPushes = [{ k: "push:prior-cap", at: clockNow - 50 }];
				st.ownerNotices = [{ key: "n-r74-ov-perm", text: "Overflow perm mix", at: clockNow }];
			});
			let failOvPerm = true;
			sendHook = async (chat, text) => {
				if (failOvPerm && chat === "chat-1") throw new ChannelSendError("blocked", "unsent", { permanent: true });
				if (failOvPerm && chat === "chat-2") throw new ChannelSendError("temp", "unsent");
				sentLog.push({ chat, text });
			};
			await pushCap1.drain("telegram", expectedB);
			failOvPerm = false;
			sendHook = undefined;
			const afterOvMix = journal.read().result;
			expect(afterOvMix.ownerPushes?.some((p) => p.k.startsWith("push:overflow:"))).toBe(false);
			expect(afterOvMix.ownerNotices?.[0]?.overflowTargets?.permanentTo).toEqual(["chat-1"]);
			expect(afterOvMix.ownerNotices?.[0]?.retryAt).toBe(clockNow + 1_000);

			clockNow += 1_000;
			await pushCap1.drain("telegram", expectedB);
			expect(sentLog).toEqual([
				{
					chat: "chat-2",
					text: "1 more update(s) waiting past channels.telegram.ownerPushPerHour; send status.",
				},
			]);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);

			// Low 1: OwnerWaitingNotices partial multi-channel tell (channel A succeeds, channel B throws EIO -> tell returns false),
			// then waiting call resolves before retry -> retract() clears channel A's partially admitted notice!
			const slackJournal = new ChannelJournal(agentDir, "slack");
			const multiPush = new OwnerPush({
				journal: (ch) => (ch === "slack" ? slackJournal : journal),
				provider: () => prov,
				ownerPolicy: () => resolvedTg,
				ownerChannels: () => ["telegram", "slack"],
				checkCustody: () => "not_held",
				serves: () => false,
				expectedHolder: () => expectedB,
				onFault: () => {},
				now: () => clockNow,
				warn: () => {},
			});
			const slackSpy = vi.spyOn(slackJournal, "update").mockImplementation(() => {
				throw Object.assign(new Error("EIO"), { code: "EIO" });
			});
			let waitingCalls: Array<{ key: string; what: string; since?: number }> = [
				{ key: "call-l1", what: "Approve release", since: clockNow - 180_000 },
			];
			const waitAlarms: Array<{ cb: () => void }> = [];
			const waitTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (cb, _ms) => {
					waitAlarms.push({ cb });
					return setTimeout(() => {}, 60_000) as never;
				},
				clearTimeout: (h) => clearTimeout(h as never),
			};
			const waitingNotices = new OwnerWaitingNotices({
				push: multiPush,
				waiting: () => ({
					sessionId: "sess-l1",
					cwd,
					work: { busy: false, phase: "idle" },
					calls: waitingCalls,
				}),
				timers: waitTimers,
				warn: () => {},
			});
			waitingNotices.touch();
			await new Promise<void>((res) => queueMicrotask(res));
			await new Promise<void>((res) => queueMicrotask(res));
			slackSpy.mockRestore();

			// Channel A (telegram) admitted the waiting notice even though tell() returned false due to Slack EIO!
			expect(journal.read().result.ownerNotices?.some((n) => n.key.includes("call-l1"))).toBe(true);

			// Waiting call resolves BEFORE retry alarm fires -> touch() clears the partial notice from telegram!
			waitingCalls = [];
			clockNow += 30_000;
			waitingNotices.touch();
			await new Promise<void>((res) => queueMicrotask(res));
			await new Promise<void>((res) => queueMicrotask(res));
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);
			waitingNotices.stop();
		} finally {
			takeOrphanedControlRecovery(join(dir, "agent"));
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("releases task claimedBy through single post-claim exception boundary on takeover and replays same-holder partial stop via armFaultWake and channelJournalWakeAt (Round 74 M3 & M4)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-r74-m3m4-"));
		const agentDir = join(dir, "agent");
		const cwd = join(dir, "cwd");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		try {
			const channelsPath = join(agentDir, "channels");
			mkdirSync(channelsPath, { recursive: true });
			writeFileSync(join(channelsPath, "telegram.token"), "123456:validTokenValue1234567890abcdefghij\n", {
				mode: 0o600,
			});
			chmodSync(join(channelsPath, "telegram.token"), 0o600);
			let clockNow = 77_000_000;
			const wakeEntries: Array<{ cb: () => void; ms: number }> = [];
			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (cb, ms) => {
					wakeEntries.push({ cb, ms });
					return setTimeout(() => {}, ms) as never;
				},
				clearTimeout: (h) => clearTimeout(h as never),
			};
			const policies = resolveChannelPolicies([
				{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
			]);
			const resolvedTg = (() => {
				const r = policies.get("telegram")!;
				return r.kind === "policy" ? r.policy : undefined;
			})()!;
			const journal = new ChannelJournal(agentDir, "telegram");

			// M3(a): Post-claim exception in lostCustody() followed by takeover while old holder A stays alive ->
			// single exception boundary calls runTerminalCleanup releasing claimedBy so B completes cleanly!
			{
				const expectedA: ExpectedChannelHolder = {
					sessionId: "sess-r74-m3a",
					pid: process.pid,
					gen: "gen-r74-m3a",
				};
				const expectedB: ExpectedChannelHolder = {
					sessionId: "sess-r74-m3b",
					pid: process.pid,
					gen: "gen-r74-m3b",
				};
				const cmdId = digest("cmd-r74-m3-exc");
				const selection = { bot: "bot-r74", routine: "rt-r74", incarnation: "inc-r74" };
				journal.update(clockNow, (st) => {
					st.holder = { sessionId: expectedA.sessionId, pid: process.pid, gen: expectedA.gen };
					st.ownerTaskCommands = [
						{
							id: cmdId,
							action: "stop",
							selection,
							revision: 1,
							occurrenceIds: [],
							refs: [],
							admittedAt: clockNow,
							conversation: "conv-m3",
							address: "12345",
							sender: "sd-m3",
							policyHash: digest("ph-r74-m3"),
							state: "pending",
							cwd,
						},
					];
				});
				const stopKeys: string[] = [];
				const consumeKeys: string[] = [];
				let releasedCallsA = 0;
				const taskPort = {
					getBotTeamStore: () => ({
						getRoutine: () => ({ id: "rt-r74", enabled: false }),
						stopBotTask: (req: { readonly key: string }) => {
							stopKeys.push(req.key);
							return { kind: "paused" as const, ids: ["occ-r74-m3"] };
						},
						consumeTaskStop: (key: string) => {
							consumeKeys.push(key);
						},
					}),
				} as never;

				// Simulate lostCustody() throwing journal EIO AFTER claim acquisition (#1 pre-claim passes, #2 post-claim throws), while custody moves to B!
				let holdsChecks = 0;
				await expect(
					drainTaskControls(
						taskPort,
						journal.read().result.ownerTaskCommands!,
						journal,
						agentDir,
						"telegram",
						clockNow,
						() => true,
						async () => {},
						undefined,
						{
							expectedHolder: expectedA,
							holdsJournal: () => {
								holdsChecks += 1;
								if (holdsChecks === 1) return true;
								journal.update(clockNow, (st) => {
									st.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
								});
								throw Object.assign(new Error("EIO"), { code: "EIO" });
							},
							onClaimReleased: () => {
								releasedCallsA += 1;
							},
						},
					),
				).rejects.toThrow("EIO");
				expect(releasedCallsA).toBe(1);
				expect(journal.read().result.ownerTaskCommands?.[0]?.claimedBy).toBeUndefined();
				expect(stopKeys).toHaveLength(0);

				// B is NOT fenced and completes the command!
				await drainTaskControls(
					taskPort,
					journal.read().result.ownerTaskCommands!,
					journal,
					agentDir,
					"telegram",
					clockNow,
					() => true,
					async () => {},
					undefined,
					{
						expectedHolder: expectedB,
						holdsJournal: () => true,
						isClaimLive: () => true,
					},
				);
				expect(stopKeys).toHaveLength(1);
				expect(consumeKeys).toHaveLength(1);
				expect(journal.read().result.ownerTaskCommands?.[0]?.state).toBe("queued");
			}

			// M3(b): Post-claim store exception + runTerminalCleanup EIO -> .unref() pendingTaskClaimCleanups retires claimedBy & preserves stop!
			{
				const expectedA: ExpectedChannelHolder = {
					sessionId: "sess-r74-m3ba",
					pid: process.pid,
					gen: "gen-r74-m3ba",
				};
				const expectedB: ExpectedChannelHolder = {
					sessionId: "sess-r74-m3bb",
					pid: process.pid,
					gen: "gen-r74-m3bb",
				};
				const cmdId = digest("cmd-r74-m3-store-exc");
				const selection = { bot: "bot-r74", routine: "rt-r74", incarnation: "inc-r74" };
				journal.update(clockNow, (st) => {
					st.holder = { sessionId: expectedA.sessionId, pid: process.pid, gen: expectedA.gen };
					st.ownerTaskCommands = [
						{
							id: cmdId,
							action: "stop",
							selection,
							revision: 2,
							occurrenceIds: [],
							refs: [],
							admittedAt: clockNow,
							conversation: "conv-m3b",
							address: "12345",
							sender: "sd-m3",
							policyHash: digest("ph-r74-m3b"),
							state: "pending",
							cwd,
						},
					];
				});
				const stopKeys: string[] = [];
				let throwOnStop = true;
				const taskPort = {
					getBotTeamStore: () => ({
						getRoutine: () => ({ id: "rt-r74", enabled: false }),
						stopBotTask: (req: { readonly key: string }) => {
							if (throwOnStop) {
								throwOnStop = false;
								journal.update(clockNow, (st) => {
									st.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
								});
								throw new Error("transient store crash");
							}
							stopKeys.push(req.key);
							return { kind: "paused" as const, ids: [] };
						},
						consumeTaskStop: () => {},
					}),
				} as never;
				const origUpdate = journal.update.bind(journal);
				let updateIdx = 0;
				const spy = vi.spyOn(journal, "update").mockImplementation((ts, fn) => {
					updateIdx += 1;
					// #1 = claimAttempt; #2 = holder flip in stopBotTask; #3 = catch runTerminalCleanup -> EIO!
					if (updateIdx === 3) throw Object.assign(new Error("EIO"), { code: "EIO" });
					return origUpdate(ts, fn);
				});
				await expect(
					drainTaskControls(
						taskPort,
						journal.read().result.ownerTaskCommands!,
						journal,
						agentDir,
						"telegram",
						clockNow,
						() => true,
						async () => {},
						undefined,
						{ expectedHolder: expectedA, holdsJournal: () => true },
					),
				).rejects.toThrow("transient store crash");
				spy.mockRestore();
				expect(journal.read().result.ownerTaskCommands?.[0]?.claimedBy?.gen).toBe(expectedA.gen);

				await drainTaskControls(
					taskPort,
					journal.read().result.ownerTaskCommands!,
					journal,
					agentDir,
					"telegram",
					clockNow,
					() => true,
					async () => {},
					undefined,
					{ expectedHolder: expectedB, holdsJournal: () => true, isClaimLive: () => true },
				);
				expect(stopKeys).toHaveLength(1);
				expect(journal.read().result.ownerTaskCommands?.[0]?.state).toBe("queued");
				expect(journal.read().result.ownerTaskCommands?.[0]?.claimedBy).toBeUndefined();
			}

			// M4: Same-holder partial-stop replay wake WITHOUT takeover!
			// 1-shot stopCaptured write EIO on scA -> runTerminalCleanup saves stopCaptured, clears claimedBy, fires onClaimReleased -> armFaultWake(),
			// channelJournalWakeAt emits <= now+15_000, and firing scA's scheduled wake timer finishes from durable stopCaptured without re-calling stopBotTask!
			{
				const m4Dir = mkdtempSync(join(tmpdir(), "pi-r74-m4-"));
				try {
					const m4AgentDir = join(m4Dir, "agent");
					mkdirSync(join(m4AgentDir, "channels"), { recursive: true });
					writeFileSync(
						join(m4AgentDir, "channels", "telegram.token"),
						"123456:validTokenValue1234567890abcdefghij\n",
						{ mode: 0o600 },
					);
					chmodSync(join(m4AgentDir, "channels", "telegram.token"), 0o600);
					const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(m4Dir, "sess")));
					const ownerMgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(m4Dir, "owner")));
					const ctrl: OwnerChannelControl = {
						drafts: () => [],
						approve: () => "absent",
						deny: () => "absent",
						waiting: () => ({
							sessionId: mgr.getSessionId(),
							cwd,
							work: { busy: false, phase: "idle" },
							calls: [],
						}),
						onDraftHeld: () => () => {},
					};
					const deliv = {
						holdsForeground: () => false,
						holdMeteredMoves: () => () => {},
						isOwnerChannelLive: () => true,
						deliver: () => {},
						deliverMessage: () => true,
						deliverApproval: () => {},
						observeRunUsage: () => () => {},
						abortRun: () => {},
						releaseRun: () => {},
						control: () => ctrl,
					};
					const stopCalls: string[] = [];
					const consumeCalls: string[] = [];
					const ownerTasksPort = {
						getBotTeamStore: () => ({
							getRoutine: () => ({ id: "rt-m4", enabled: false }),
							stopBotTask: (req: { readonly key: string }) => {
								stopCalls.push(req.key);
								return { kind: "paused" as const, ids: ["occ-r74-m4"] };
							},
							consumeTaskStop: (key: string) => {
								consumeCalls.push(key);
							},
						}),
					} as never;
					const scA = new SessionChannels({
						getAgentDir: () => m4AgentDir,
						getSessionManager: () => mgr,
						getOwnerSessionManager: () => ownerMgr,
						getChannelPolicies: () => policies,
						subscribeSettings: () => () => {},
						subscribeForegroundActivity: () => () => {},
						isForegroundBusy: () => false,
						sendUserMessage: async () => {},
						observeNotice: () => true,
						warn: () => {},
						isDisposed: () => false,
						servesChannels: () => true,
						isEmergencyStopEngaged: () => false,
						ownerDelivery: deliv as never,
						ownerControl: () => ctrl,
						ownerTasks: ownerTasksPort,
						now: () => clockNow,
						wakeTimers,
					});
					let polls = 0;
					const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
						agentDir: m4AgentDir,
						warn: () => {},
						fetch: async (url, init) => {
							if (String(url).endsWith("/getUpdates")) {
								polls += 1;
								if (polls === 1) {
									return new Response(JSON.stringify({ ok: true, result: [] }), {
										status: 200,
										headers: { "content-type": "application/json" },
									});
								}
								return new Promise<Response>((_res, rej) => {
									const sig = init?.signal;
									if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
									sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
										once: true,
									});
								});
							}
							return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
						},
					})!;
					const m4Replies: string[] = [];
					prov.send = async (req) => {
						m4Replies.push(req.text);
						return undefined;
					};
					scA.registerChannel(prov);
					scA.start();
					const m4J = new ChannelJournal(m4AgentDir, "telegram");
					for (
						let i = 0;
						i < 40 &&
						(!m4J.read().result.holder?.gen ||
							scA.getStates().find((st) => st.name === "telegram")?.state !== "armed");
						i++
					)
						await new Promise((r) => setTimeout(r, 20));
					const sd1 = ownerSenderDigest("telegram", "1001", prov)!;
					const pHash = digest(policyFingerprint(resolvedTg));
					const cmdId = digest("cmd-r74-m4-replay");
					m4J.update(clockNow, (st) => {
						st.holder = { ...st.holder!, ownerPolicy: pHash };
						st.ownerTaskCommands = [
							{
								id: cmdId,
								action: "stop",
								selection: { bot: "bot-r74", routine: "rt-m4", incarnation: "inc-m4" },
								revision: 1,
								occurrenceIds: [],
								refs: [],
								admittedAt: clockNow,
								conversation: "conv-m4",
								address: "1001",
								sender: sd1,
								policyHash: pHash,
								state: "pending",
								cwd,
							},
						];
					});

					const jSc = (scA as unknown as { journal: (ch: string) => ChannelJournal }).journal("telegram");
					const origScUpdate = jSc.update.bind(jSc);
					let scUpdateIdx = 0;
					const spySc = vi.spyOn(jSc, "update").mockImplementation((ts, fn) => {
						scUpdateIdx += 1;
						// #1 = claimAttempt; #2 = post-stopBotTask stopCaptured write -> 1-shot EIO! (#3 = runTerminalCleanup succeeds!)
						if (scUpdateIdx === 2) throw Object.assign(new Error("EIO"), { code: "EIO" });
						return origScUpdate(ts, fn);
					});
					wakeEntries.length = 0;
					await (scA as unknown as { work: () => Promise<void> }).work();
					spySc.mockRestore();

					const midCmd = m4J.read().result.ownerTaskCommands?.[0];
					expect(stopCalls).toHaveLength(1);
					expect(consumeCalls).toHaveLength(0);
					expect(midCmd?.state).toBe("pending");
					expect(midCmd?.stopCaptured).toBe(true);
					expect(midCmd?.occurrenceIds).toEqual(["occ-r74-m4"]);
					expect(midCmd?.claimedBy).toBeUndefined();
					// channelJournalWakeAt considers bounded wake <= now + 15_000 for pending stopCaptured!
					const nextAt = channelJournalWakeAt(
						"telegram",
						m4J.read().result,
						clockNow,
						false,
						resolvedTg,
						undefined,
						undefined,
					);
					expect(nextAt).toBe(clockNow + 15_000);
					const armedFaultWake = wakeEntries.find((w) => w.ms > 0 && w.ms <= 15_000);
					expect(armedFaultWake).toBeDefined();

					// Fire ONLY scA's scheduled wake callback (no takeover, no manual work() call)!
					clockNow += armedFaultWake!.ms;
					armedFaultWake!.cb();
					for (let i = 0; i < 30 && m4Replies.length < 1; i++) await new Promise((r) => setTimeout(r, 20));
					expect(stopCalls).toHaveLength(1);
					expect(consumeCalls).toHaveLength(1);
					expect(m4Replies).toHaveLength(1);
					expect(m4J.read().result.ownerTaskCommands?.[0]?.state).toBe("queued");
					await scA.stop();
				} finally {
					rmSync(m4Dir, { recursive: true, force: true });
				}
			}
		} finally {
			takeOrphanedControlRecovery(join(dir, "agent"));
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R75 M1-M3 + Low 1: target-aware dead inFlight recovery, kind:'own' rollover, zero-cap auth skip, EIO retraction retry, and pre-wire retraction guard", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r75-push-"));
		const HOUR_MS = 60 * 60 * 1000;
		try {
			const cwd = join(dir, "work");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "bot-token-r75", { mode: 0o600 });
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);
			let clockNow = 1_700_750_000_000;
			const makePolicies = (ownerPushPerHour?: number) =>
				resolveChannelPolicies([
					{
						telegram: {
							mode: "explicit",
							allowedSenders: ["1001", "1002", "1003"],
							ownerSenders: ["1001", "1002", "1003"],
							...(ownerPushPerHour !== undefined ? { ownerPushPerHour } : {}),
						},
					},
				]);
			const readTgPolicy = (policies: ReturnType<typeof resolveChannelPolicies>) => {
				const r = policies.get("telegram");
				if (r?.kind !== "policy") throw new Error("missing telegram policy");
				return r.policy;
			};
			let currentPolicy = readTgPolicy(makePolicies());
			const resolvedTg = currentPolicy;
			let polls = 0;
			const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
			const sentLog: Array<{ by: string; chat: string; text: string }> = [];
			let activeBy = "B";
			let sendHook:
				| ((by: string, chat: string, text: string, authorize?: () => boolean) => Promise<void>)
				| undefined;
			prov.send = async (req) => {
				const by = activeBy;
				if (sendHook) {
					await sendHook(by, req.conversationKey, req.text, req.authorize);
					return undefined;
				}
				if (req.authorize && !req.authorize()) throw new ChannelAuthorizationError("telegram");
				sentLog.push({ by, chat: req.conversationKey, text: req.text });
				return undefined;
			};

			const journal = new ChannelJournal(agentDir, "telegram");
			const expectedB: ExpectedChannelHolder = { sessionId: "sess-r75-b", pid: process.pid, gen: "gen-r75-b" };
			const expectedA: ExpectedChannelHolder = { sessionId: "sess-r75-a", pid: process.pid, gen: "gen-r75-a" };
			let activeHolder: ExpectedChannelHolder = expectedB;
			let liveA = false;
			const makePush = (expected = expectedB) =>
				new OwnerPush({
					journal: () => journal,
					provider: () => prov,
					ownerPolicy: () => currentPolicy,
					ownerChannels: () => ["telegram"],
					checkCustody: (_ch, h) => (h?.sessionId === activeHolder.sessionId ? "held" : "not_held"),
					serves: () => true,
					expectedHolder: () => expected,
					isProducerLive: (sid) => sid === activeHolder.sessionId || (sid === expectedA.sessionId && liveA),
					onFault: () => {},
					now: () => clockNow,
					warn: () => {},
				});
			const pushB = makePush(expectedB);
			const sd1 = ownerSenderDigest("telegram", "1001", prov)!;
			const sd2 = ownerSenderDigest("telegram", "1002", prov)!;
			const sd3 = ownerSenderDigest("telegram", "1003", prov)!;

			// M1(a): Dead phase:"target" attempt with target:undefined right after planning (debit in ownerPushes) ->
			// B preserves the notice, releases the wholly-unsent debit, and delivers all 3 recipients!
			journal.update(clockNow, (st) => {
				st.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
				st.ownerConversations = [
					{ conversationKey: "chat-1", address: "1001", senderDigest: sd1, at: clockNow },
					{ conversationKey: "chat-2", address: "1002", senderDigest: sd2, at: clockNow + 1 },
					{ conversationKey: "chat-3", address: "1003", senderDigest: sd3, at: clockNow + 2 },
				];
				st.ownerPushes = [{ k: "push:n-r75-m1a", at: clockNow - 40 }];
				st.ownerNotices = [
					{
						key: "n-r75-m1a",
						text: "Dead phase target before send",
						at: clockNow - 40,
						inFlight: {
							attemptAt: clockNow - 40,
							sessionId: "dead-sess",
							pid: 999_999,
							gen: "dead-gen",
							phase: "target",
							k: "push:n-r75-m1a",
							kind: "own",
						},
					},
				];
			});
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentLog).toEqual([
				{ by: "B", chat: "chat-1", text: "Dead phase target before send" },
				{ by: "B", chat: "chat-2", text: "Dead phase target before send" },
				{ by: "B", chat: "chat-3", text: "Dead phase target before send" },
			]);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);
			// Re-planning after releaseClaimInState assigns attemptAt === clockNow instead of keeping stale clockNow - 40.
			expect(journal.read().result.ownerPushes?.find((p) => p.k === "push:n-r75-m1a")?.at).toBe(clockNow);

			// M1(b): Dead phase:"target" attempt after proved-unsent first send cleared inFlight.target
			// (retryAt <= now, 0 receipts, debit recorded) -> B preserves the notice and completes delivery!
			sentLog.length = 0;
			clockNow += 5_000;
			journal.update(clockNow, (st) => {
				st.ownerPushes = [{ k: "push:n-r75-m1b", at: clockNow - 20 }];
				st.ownerNotices = [
					{
						key: "n-r75-m1b",
						text: "Dead after transient target clear",
						at: clockNow - 30,
						retryAt: clockNow - 10,
						attempts: 1,
						inFlight: {
							attemptAt: clockNow - 20,
							sessionId: "dead-sess",
							pid: 999_999,
							gen: "dead-gen",
							phase: "target",
							k: "push:n-r75-m1b",
							kind: "own",
						},
					},
				];
			});
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentLog).toEqual([
				{ by: "B", chat: "chat-1", text: "Dead after transient target clear" },
				{ by: "B", chat: "chat-2", text: "Dead after transient target clear" },
				{ by: "B", chat: "chat-3", text: "Dead after transient target clear" },
			]);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);
			expect(journal.read().result.ownerPushes?.find((p) => p.k === "push:n-r75-m1b")?.at).toBe(clockNow);

			// M2: Quota rollover with historical overflowTargets + ordinary inFlight.kind:"own":
			// A rolls past HOUR_MS into ordinary dispatch and pauses mid-send on chat-2 ->
			// B sees kind:"own", places chat-2 into ordinary ambiguousTo (NOT overflowTargets.ambiguousTo),
			// does NOT resend chat-2, and delivers chat-3!
			sentLog.length = 0;
			clockNow += 5_000;
			currentPolicy = readTgPolicy(makePolicies(1));
			journal.update(clockNow, (st) => {
				st.holder = { sessionId: expectedA.sessionId, pid: process.pid, gen: expectedA.gen };
				st.ownerPushes = [
					{ k: "push:prior-r75-m2", at: clockNow - HOUR_MS - 2_000 },
					{ k: "push:overflow:900", at: clockNow - HOUR_MS - 1_000 },
				];
				st.ownerPushSuppressed = 1;
				st.ownerNotices = [
					{
						key: "n-r75-m2",
						text: "Rollover own dispatch",
						at: clockNow - HOUR_MS - 1_000,
						overflowCounted: true,
						overflowTargets: { k: "push:overflow:900", deliveredTo: ["chat-1"] },
					},
				];
			});
			activeHolder = expectedA;
			liveA = true;
			activeBy = "A";
			const pushA = makePush(expectedA);
			let releaseHungChat2!: () => void;
			const hungChat2 = new Promise<void>((res) => {
				releaseHungChat2 = res;
			});
			let chat2InFlightKind: string | undefined;
			let chat2InFlightPhase: string | undefined;
			let chat2InFlightK: string | undefined;
			let bMidNoticeBeforeChat3: ReturnType<ChannelJournal["read"]>["result"]["ownerNotices"];
			sendHook = async (by, chat, text, authorize) => {
				if (authorize && !authorize()) throw new ChannelAuthorizationError("telegram");
				if (by === "A" && chat === "chat-2") {
					const cur = journal.read().result.ownerNotices?.find((n) => n.key === "n-r75-m2")?.inFlight;
					chat2InFlightKind = cur?.kind;
					chat2InFlightPhase = cur?.phase;
					chat2InFlightK = cur?.k;
					await hungChat2;
					return;
				}
				if (by === "B" && chat === "chat-3") {
					bMidNoticeBeforeChat3 = structuredClone(journal.read().result.ownerNotices);
				}
				sentLog.push({ by, chat, text });
			};
			const drainAPromise = pushA.drain("telegram", expectedA);
			for (let i = 0; i < 40 && chat2InFlightK === undefined; i++) await new Promise((r) => setTimeout(r, 10));
			expect(chat2InFlightPhase).toBe("target");
			expect(chat2InFlightKind).toBe("own");
			expect(chat2InFlightK).toBe("push:n-r75-m2");

			// Kill A and hand channel to B while chat-2 inFlight.target:"chat-2" is still active on disk!
			liveA = false;
			activeHolder = expectedB;
			activeBy = "B";
			journal.update(clockNow, (st) => {
				st.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
			});
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			releaseHungChat2();
			await drainAPromise;
			sendHook = undefined;

			const bSeenM2 = bMidNoticeBeforeChat3?.find((n) => n.key === "n-r75-m2");
			expect(bSeenM2?.ambiguousTo).toEqual(["chat-2"]);
			expect(bSeenM2?.overflowTargets?.ambiguousTo).toBeUndefined();
			expect(sentLog).toEqual([
				{ by: "A", chat: "chat-1", text: "Rollover own dispatch" },
				{ by: "B", chat: "chat-3", text: "Rollover own dispatch" },
			]);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);

			// M3: ownerPushPerHour = 0 after partial cap-1 delivery skips BOTH at planning AND at authorizeTarget send boundary!
			sentLog.length = 0;
			clockNow += 5_000;
			currentPolicy = readTgPolicy(makePolicies(1));
			journal.update(clockNow, (st) => {
				st.ownerPushes = undefined;
				st.ownerPushSuppressed = undefined;
				st.ownerConversations = [
					{ conversationKey: "chat-1", address: "1001", senderDigest: sd1, at: clockNow },
					{ conversationKey: "chat-2", address: "1002", senderDigest: sd2, at: clockNow + 1 },
				];
				st.ownerNotices = [{ key: "n-r75-m3-plan", text: "Zero cap plan skip", at: clockNow }];
			});
			sendHook = async (by, chat, text, authorize) => {
				if (authorize && !authorize()) throw new ChannelAuthorizationError("telegram");
				if (chat === "chat-2") throw new ChannelSendError("temp", "unsent");
				sentLog.push({ by, chat, text });
			};
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			sendHook = undefined;
			expect(sentLog).toEqual([{ by: "B", chat: "chat-1", text: "Zero cap plan skip" }]);
			expect(journal.read().result.ownerPushes?.some((p) => p.k === "push:n-r75-m3-plan")).toBe(true);

			// Operator updates ownerPushPerHour to 0 before retry backoff elapses -> planPushInState skips!
			sentLog.length = 0;
			currentPolicy = readTgPolicy(makePolicies(0));
			clockNow += 1_000;
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentLog).toHaveLength(0);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);
			expect(journal.read().result.ownerPushes?.some((p) => p.k === "push:n-r75-m3-plan")).toBe(true);

			// Also verify authorizeTarget send boundary blocks chat-2 when ownerPushPerHour drops to 0 mid-drain!
			sentLog.length = 0;
			clockNow += 5_000;
			currentPolicy = readTgPolicy(makePolicies(1));
			journal.update(clockNow, (st) => {
				st.ownerPushes = undefined;
				st.ownerNotices = [{ key: "n-r75-m3-auth", text: "Zero cap auth boundary", at: clockNow }];
			});
			sendHook = async (by, chat, text, authorize) => {
				if (authorize && !authorize()) throw new ChannelAuthorizationError("telegram");
				sentLog.push({ by, chat, text });
				if (chat === "chat-1") currentPolicy = readTgPolicy(makePolicies(0));
			};
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			sendHook = undefined;
			expect(sentLog).toEqual([{ by: "B", chat: "chat-1", text: "Zero cap auth boundary" }]);
			expect(journal.read().result.ownerPushes?.some((p) => p.k === "push:n-r75-m3-auth")).toBe(true);

			// Low 1(a): OwnerWaitingNotices 1-shot EIO on OwnerPush.retract when waiting call resolves ->
			// pendingRetractions keeps pushKey, arms READ_SPACING_MS, and removes notice on next read cycle!
			clockNow += 5_000;
			currentPolicy = resolvedTg;
			journal.update(clockNow, (st) => {
				st.ownerPushes = undefined;
				st.ownerNotices = undefined;
			});
			const heldOffPush = new OwnerPush({
				journal: () => journal,
				provider: () => prov,
				ownerPolicy: () => resolvedTg,
				ownerChannels: () => ["telegram"],
				checkCustody: () => "not_held",
				serves: () => false,
				expectedHolder: () => expectedB,
				onFault: () => {},
				now: () => clockNow,
				warn: () => {},
			});
			let waitingCalls: Array<{ key: string; what: string; since?: number }> = [
				{ key: "call-r75-l1", what: "Approve deployment", since: clockNow - 180_000 },
			];
			const waitAlarms: Array<{ cb: () => void; ms: number }> = [];
			const waitTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (cb, ms) => {
					waitAlarms.push({ cb, ms });
					return setTimeout(() => {}, 60_000) as never;
				},
				clearTimeout: (h) => clearTimeout(h as never),
			};
			const waitingNotices = new OwnerWaitingNotices({
				push: heldOffPush,
				waiting: () => ({
					sessionId: "sess-r75-l1",
					cwd,
					work: { busy: false, phase: "idle" },
					calls: waitingCalls,
				}),
				timers: waitTimers,
				warn: () => {},
			});
			waitingNotices.touch();
			await Promise.resolve();
			expect(journal.read().result.ownerNotices).toHaveLength(1);

			const retractSpy = vi.spyOn(heldOffPush, "retract");
			const origJUpdate = journal.update.bind(journal);
			let failRetractOnce = true;
			const retractEioSpy = vi.spyOn(journal, "update").mockImplementation((ts, fn) => {
				if (failRetractOnce) {
					failRetractOnce = false;
					throw Object.assign(new Error("EIO"), { code: "EIO" });
				}
				return origJUpdate(ts, fn);
			});
			waitingCalls = [];
			waitAlarms.length = 0;
			clockNow += OWNER_WAITING_READ_SPACING_MS;
			waitingNotices.touch();
			await Promise.resolve();
			retractEioSpy.mockRestore();

			expect(retractSpy).toHaveBeenCalledTimes(1);
			expect(retractSpy.mock.results[0]?.value).toBe(false);
			expect(journal.read().result.ownerNotices).toHaveLength(1);
			expect(waitAlarms).toHaveLength(1);
			expect(waitAlarms[0]?.ms).toBe(OWNER_WAITING_READ_SPACING_MS);

			clockNow += OWNER_WAITING_READ_SPACING_MS;
			waitAlarms[0]!.cb();
			expect(retractSpy).toHaveBeenCalledTimes(2);
			expect(retractSpy.mock.results[1]?.value).toBe(true);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);
			waitingNotices.stop();
			retractSpy.mockRestore();

			// Low 1(b): Pause between inFlight.target claim and provider.send authorize() while retract(key) deletes notice ->
			// authorize() rejects with ChannelAuthorizationError ("unsent") and 0 stale alerts are delivered!
			sentLog.length = 0;
			clockNow += 5_000;
			journal.update(clockNow, (st) => {
				st.ownerPushes = undefined;
				st.ownerConversations = [{ conversationKey: "chat-1", address: "1001", senderDigest: sd1, at: clockNow }];
				st.ownerNotices = [{ key: "n-r75-l1b", text: "Stale waiting alert", at: clockNow }];
			});
			let preWireTarget: string | undefined;
			let caughtAuthErr: unknown;
			sendHook = async (by, chat, text, authorize) => {
				await Promise.resolve();
				preWireTarget = journal.read().result.ownerNotices?.find((n) => n.key === "n-r75-l1b")?.inFlight?.target;
				expect(pushB.retract("n-r75-l1b")).toBe(true);
				if (authorize && !authorize()) {
					const err = new ChannelAuthorizationError("telegram");
					caughtAuthErr = err;
					throw err;
				}
				sentLog.push({ by, chat, text });
			};
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			sendHook = undefined;
			expect(preWireTarget).toBe("chat-1");
			expect(caughtAuthErr).toBeInstanceOf(ChannelAuthorizationError);
			expect(isChannelSendUnsent(caughtAuthErr)).toBe(true);
			expect((caughtAuthErr as ChannelAuthorizationError).certainty).toBe("unsent");
			expect(sentLog).toHaveLength(0);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);
		} finally {
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R75 M4 & M5: transient EIO preserves state+resignal on queued/running commands, and quiet cross-process resignal bounded wake completes after claim release", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r75-resignal-"));
		const wakeHandles = new Set<ReturnType<typeof setTimeout>>();
		const extSession = { sessionId: () => "sess-r75-m5-ext-a" };
		try {
			const cwd = join(dir, "work");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "bot-token-r75-t", { mode: 0o600 });
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);
			let clockNow = 1_700_760_000_000;
			const policies = resolveChannelPolicies([
				{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
			]);
			const rTg = policies.get("telegram");
			if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
			const resolvedTg = rTg.policy;
			const wakeEntries: Array<{ ms: number; cb: () => void }> = [];
			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (cb, ms) => {
					wakeEntries.push({ ms, cb });
					const h = setTimeout(() => {}, 60_000);
					wakeHandles.add(h);
					return h as never;
				},
				clearTimeout: (h) => {
					wakeHandles.delete(h as ReturnType<typeof setTimeout>);
					clearTimeout(h as never);
				},
			};
			const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess")));
			const ownerMgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "owner")));
			const ctrl: OwnerChannelControl = {
				drafts: () => [],
				approve: () => "absent",
				deny: () => "absent",
				waiting: () => ({ sessionId: mgr.getSessionId(), cwd, work: { busy: false, phase: "idle" }, calls: [] }),
				onDraftHeld: () => () => {},
			};
			const deliv = {
				holdsForeground: () => false,
				holdMeteredMoves: () => () => {},
				isOwnerChannelLive: () => true,
				deliver: () => {},
				deliverMessage: () => true,
				deliverApproval: () => {},
				observeRunUsage: () => () => {},
				abortRun: () => {},
				releaseRun: () => {},
				control: () => ctrl,
			};
			let failStoreOnce = false;
			const ownerTasksPort = {
				getBotTeamStore: () => {
					if (failStoreOnce) {
						failStoreOnce = false;
						throw Object.assign(new Error("EIO"), { code: "EIO" });
					}
					return {
						getRoutine: () => ({ id: "rt-r75", enabled: false }),
						stopBotTask: () => ({ kind: "paused" as const, ids: [] }),
						consumeTaskStop: () => {},
					};
				},
			} as never;

			const sc = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr,
				getOwnerSessionManager: () => ownerMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: deliv as never,
				ownerControl: () => ctrl,
				ownerTasks: ownerTasksPort,
				now: () => clockNow,
				wakeTimers,
			});
			let polls = 0;
			const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
			sc.registerChannel(prov);
			sc.start();
			const journal = new ChannelJournal(agentDir, "telegram");
			for (
				let i = 0;
				i < 40 &&
				(!journal.read().result.holder?.gen ||
					sc.getStates().find((st) => st.name === "telegram")?.state !== "armed");
				i++
			)
				await new Promise((r) => setTimeout(r, 20));
			const sd1 = ownerSenderDigest("telegram", "1001", prov)!;
			const pHash = digest(policyFingerprint(resolvedTg));
			const m4CmdId = digest("cmd-r75-m4-queued-resignal");

			// M4: Claimant A still holds custody; 1-shot EIO on "queued" resignal:true command ->
			// releases claimedBy, preserves state:"queued" and resignal:true (NOT marked "finished"),
			// and subsequent pass completes resignal!
			journal.update(clockNow, (st) => {
				st.holder = { ...st.holder!, ownerPolicy: pHash };
				st.ownerTaskCommands = [
					{
						id: m4CmdId,
						action: "stop",
						selection: { bot: "bot-r75-m4", routine: "rt-r75", incarnation: "inc-r75-m4" },
						revision: 1,
						occurrenceIds: [],
						refs: [],
						admittedAt: clockNow,
						conversation: "conv-r75",
						address: "1001",
						sender: sd1,
						policyHash: pHash,
						state: "queued",
						resignal: true,
						cwd,
					},
				];
			});
			failStoreOnce = true;
			await (sc as unknown as { work: () => Promise<void> }).work();
			const afterEioM4 = journal.read().result.ownerTaskCommands?.find((c) => c.id === m4CmdId);
			expect(afterEioM4?.claimedBy).toBeUndefined();
			expect(afterEioM4?.state).toBe("queued");
			expect(afterEioM4?.resignal).toBe(true);
			expect(afterEioM4?.settledAt).toBeUndefined();
			expect(readBotInbox(agentDir, "bot-r75-m4", () => {})).toHaveLength(0);

			clockNow += 1_000;
			await (sc as unknown as { work: () => Promise<void> }).work();
			const afterRecoveryM4 = journal.read().result.ownerTaskCommands?.find((c) => c.id === m4CmdId);
			expect(afterRecoveryM4?.claimedBy).toBeUndefined();
			expect(afterRecoveryM4?.state).toBe("queued");
			expect(afterRecoveryM4?.resignal).toBeUndefined();
			expect(
				readBotInbox(agentDir, "bot-r75-m4", () => {}).some((item) => item.message.phone?.command === m4CmdId),
			).toBe(true);

			// M5: Quiet cross-process resignal:true bounded wake:
			// B's channelJournalWakeAt sees a "running" resignal:true command fenced by A's live claim ->
			// returns now + 15_000 bounded wake; A releases claim silently, and B's scheduled wake completes resignal!
			const m5CmdId = digest("cmd-r75-m5-running-resignal");
			setLocalChannelSession(extSession, true);
			journal.update(clockNow, (st) => {
				st.ownerTaskCommands = [
					{
						id: m5CmdId,
						action: "stop",
						selection: { bot: "bot-r75-m5", routine: "rt-r75", incarnation: "inc-r75-m5" },
						revision: 1,
						occurrenceIds: [],
						refs: [],
						admittedAt: clockNow,
						conversation: "conv-r75",
						address: "1001",
						sender: sd1,
						policyHash: pHash,
						state: "running",
						resignal: true,
						claimedBy: {
							sessionId: extSession.sessionId(),
							pid: process.pid,
							at: clockNow,
							claimId: "claim-r75-ext-a",
						},
						cwd,
					},
				];
			});
			expect(
				channelJournalWakeAt("telegram", journal.read().result, clockNow, false, resolvedTg, undefined, undefined),
			).toBe(clockNow + 15_000);
			wakeEntries.length = 0;
			await (sc as unknown as { work: () => Promise<void> }).work();
			const fencedM5 = journal.read().result.ownerTaskCommands?.find((c) => c.id === m5CmdId);
			expect(fencedM5?.resignal).toBe(true);
			expect(fencedM5?.claimedBy?.sessionId).toBe(extSession.sessionId());
			expect(readBotInbox(agentDir, "bot-r75-m5", () => {})).toHaveLength(0);
			const boundedWake = wakeEntries.find((w) => w.ms === 15_000);
			expect(boundedWake).toBeDefined();

			// Cross-process A silently releases its claim without waking B directly; B's 15s wake finishes resignal!
			journal.update(clockNow, (st) => {
				const cmd = st.ownerTaskCommands?.find((c) => c.id === m5CmdId);
				if (cmd) delete cmd.claimedBy;
			});
			setLocalChannelSession(extSession, false);
			clockNow += 15_000;
			boundedWake!.cb();
			for (
				let i = 0;
				i < 40 && journal.read().result.ownerTaskCommands?.find((c) => c.id === m5CmdId)?.resignal === true;
				i++
			)
				await new Promise((r) => setTimeout(r, 20));
			const completedM5 = journal.read().result.ownerTaskCommands?.find((c) => c.id === m5CmdId);
			expect(completedM5?.claimedBy).toBeUndefined();
			expect(completedM5?.state).toBe("running");
			expect(completedM5?.resignal).toBeUndefined();
			expect(
				readBotInbox(agentDir, "bot-r75-m5", () => {}).some((item) => item.message.phone?.command === m5CmdId),
			).toBe(true);

			await sc.stop();
		} finally {
			setLocalChannelSession(extSession, false);
			for (const h of wakeHandles) clearTimeout(h);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R76 M1-M3 + Low 1: exact debitAt release, kindless dual-debit fencing, retracted debit accounting, admittedChannels clear, and pendingNoticeRetractions pre-wire guard", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r76-"));
		const HOUR_MS = 60 * 60 * 1000;
		const timerHandles = new Set<ReturnType<typeof setTimeout>>();
		try {
			const cwd = join(dir, "work");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "bot-token-r76", { mode: 0o600 });
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);
			let clockNow = 1_700_765_000_000;
			const makePolicies = (ownerPushPerHour?: number) =>
				resolveChannelPolicies([
					{
						telegram: {
							mode: "explicit",
							allowedSenders: ["1001", "1002", "1003"],
							ownerSenders: ["1001", "1002", "1003"],
							...(ownerPushPerHour !== undefined ? { ownerPushPerHour } : {}),
						},
					},
				]);
			const readTgPolicy = (policies: ReturnType<typeof resolveChannelPolicies>) => {
				const r = policies.get("telegram");
				if (r?.kind !== "policy") throw new Error("missing telegram policy");
				return r.policy;
			};
			let currentPolicy = readTgPolicy(makePolicies());
			const resolvedTg = currentPolicy;
			let polls = 0;
			const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
			const sentLog: Array<{ by: string; chat: string; text: string }> = [];
			let sendHook:
				| ((by: string, chat: string, text: string, authorize?: () => boolean) => Promise<void>)
				| undefined;
			prov.send = async (req) => {
				if (sendHook) {
					await sendHook("B", req.conversationKey, req.text, req.authorize);
					return undefined;
				}
				if (req.authorize && !req.authorize()) throw new ChannelAuthorizationError("telegram");
				sentLog.push({ by: "B", chat: req.conversationKey, text: req.text });
				return undefined;
			};

			const journal = new ChannelJournal(agentDir, "telegram");
			const expectedB: ExpectedChannelHolder = { sessionId: "sess-r76-b", pid: process.pid, gen: "gen-r76-b" };
			let allowOwnerChannel = true;
			let custodyHeld = true;
			const pushB = new OwnerPush({
				journal: () => journal,
				provider: () => prov,
				ownerPolicy: () => currentPolicy,
				ownerChannels: () => (allowOwnerChannel ? ["telegram"] : []),
				checkCustody: () => (custodyHeld ? "held" : "not_held"),
				serves: () => true,
				expectedHolder: () => expectedB,
				isProducerLive: (sid) => sid === expectedB.sessionId,
				onFault: () => {},
				now: () => clockNow,
				warn: () => {},
			});
			const sd1 = ownerSenderDigest("telegram", "1001", prov)!;
			const sd2 = ownerSenderDigest("telegram", "1002", prov)!;
			const sd3 = ownerSenderDigest("telegram", "1003", prov)!;

			// M1(a): Targetless rollover crash (phase:"target", kind:"own", k:"push:<key>", debitAt, target:undefined)
			// with historical overflowTargets.deliveredTo:["chat-1"] -> releases wholly-unsent ordinary debit (debitAt)
			// and delivers ordinary notice to ALL recipients!
			journal.update(clockNow, (st) => {
				st.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
				st.ownerConversations = [
					{ conversationKey: "chat-1", address: "1001", senderDigest: sd1, at: clockNow },
					{ conversationKey: "chat-2", address: "1002", senderDigest: sd2, at: clockNow + 1 },
				];
				st.ownerPushes = [
					{ k: "push:overflow:500", at: clockNow - HOUR_MS - 1_000 },
					{ k: "push:n-r76-m1a", at: clockNow - 50 },
				];
				st.ownerNotices = [
					{
						key: "n-r76-m1a",
						text: "Targetless rollover ordinary",
						at: clockNow - HOUR_MS - 1_000,
						overflowCounted: true,
						overflowTargets: { k: "push:overflow:500", deliveredTo: ["chat-1"] },
						inFlight: {
							attemptAt: clockNow - 50,
							debitAt: clockNow - 50,
							sessionId: "dead-sess",
							pid: 999_999,
							gen: "dead-gen",
							phase: "target",
							k: "push:n-r76-m1a",
							kind: "own",
						},
					},
				];
			});
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentLog).toEqual([
				{ by: "B", chat: "chat-1", text: "Targetless rollover ordinary" },
				{ by: "B", chat: "chat-2", text: "Targetless rollover ordinary" },
			]);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);
			expect(journal.read().result.ownerPushes?.find((p) => p.k === "push:n-r76-m1a")?.at).toBe(clockNow);

			// M1(b): Targetless crash with permanentTo:["chat-1"] and earlier ownerPushes timestamp (debitAt),
			// followed by all-unsent finalization across remaining recipient chat-2 ->
			// releaseClaimInState compare-deletes exact debitAt and frees cap-1 quota cleanly!
			sentLog.length = 0;
			clockNow += 20_000;
			currentPolicy = readTgPolicy(makePolicies(1));
			const earlierDebitAt = clockNow - 10_000;
			journal.update(clockNow, (st) => {
				st.ownerPushes = [{ k: "push:n-r76-m1b", at: earlierDebitAt }];
				st.ownerNotices = [
					{
						key: "n-r76-m1b",
						text: "Perm-only targetless crash",
						at: earlierDebitAt,
						permanentTo: ["chat-1"],
						inFlight: {
							attemptAt: clockNow - 50,
							debitAt: earlierDebitAt,
							sessionId: "dead-sess",
							pid: 999_999,
							gen: "dead-gen",
							phase: "target",
							k: "push:n-r76-m1b",
							kind: "own",
						},
					},
				];
			});
			// Also cover direct planPushInState reuse of earlier existing.at (debitAt < attemptAt) in finalization:
			let failChat2Perm = true;
			sendHook = async (by, chat, text, authorize) => {
				if (authorize && !authorize()) throw new ChannelAuthorizationError("telegram");
				if (failChat2Perm && chat === "chat-2" && text !== "Follow-up after freed cap")
					throw new ChannelSendError("blocked", "unsent", { permanent: true });
				sentLog.push({ by, chat, text });
			};
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentLog).toHaveLength(0);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);
			expect(journal.read().result.ownerPushes ?? []).toHaveLength(0);

			// Also verify direct planPushInState reusing an earlier existing.at with permanentTo:["chat-1"] ->
			// runFinalization compare-deletes exact debitAt (earlierDebitAt < attemptAt === clockNow)!
			journal.update(clockNow, (st) => {
				st.ownerPushes = [{ k: "push:n-r76-m1b-direct", at: earlierDebitAt }];
				st.ownerNotices = [
					{
						key: "n-r76-m1b-direct",
						text: "Perm-only direct finalization",
						at: earlierDebitAt,
						permanentTo: ["chat-1"],
					},
					{
						key: "n-r76-m1b-next",
						text: "Follow-up after freed cap",
						at: clockNow + 1,
					},
				];
			});
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			failChat2Perm = false;
			sendHook = undefined;
			// Both n-r76-m1b-direct permanent refusal on chat-2 freed quota AND n-r76-m1b-next delivered directly (not overflowed)!
			expect(sentLog).toEqual([
				{ by: "B", chat: "chat-1", text: "Follow-up after freed cap" },
				{ by: "B", chat: "chat-2", text: "Follow-up after freed cap" },
			]);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);
			expect(journal.read().result.ownerPushSuppressed).toBeUndefined();

			// M2: Kindless legacy inFlight.target with BOTH debits present ->
			// B fences chat-2 into BOTH ambiguousTo AND overflowTargets.ambiguousTo, NEVER resends chat-2, delivers chat-3!
			sentLog.length = 0;
			clockNow += 10_000;
			currentPolicy = resolvedTg;
			journal.update(clockNow, (st) => {
				st.ownerPushes = [
					{ k: "push:n-r76-m2", at: clockNow - 100 },
					{ k: "push:overflow:700", at: clockNow - 90 },
				];
				st.ownerConversations = [
					{ conversationKey: "chat-1", address: "1001", senderDigest: sd1, at: clockNow },
					{ conversationKey: "chat-2", address: "1002", senderDigest: sd2, at: clockNow + 1 },
					{ conversationKey: "chat-3", address: "1003", senderDigest: sd3, at: clockNow + 2 },
				];
				st.ownerNotices = [
					{
						key: "n-r76-m2",
						text: "Kindless dual debit",
						at: clockNow - 100,
						deliveredTo: ["chat-1"],
						overflowCounted: true,
						overflowTargets: { k: "push:overflow:700" },
						inFlight: {
							attemptAt: clockNow - 90,
							sessionId: "dead-sess",
							pid: 999_999,
							gen: "dead-gen",
							target: "chat-2",
						},
					},
				];
			});
			let midM2Notice: ReturnType<ChannelJournal["read"]>["result"]["ownerNotices"];
			sendHook = async (by, chat, text, authorize) => {
				if (authorize && !authorize()) throw new ChannelAuthorizationError("telegram");
				if (chat === "chat-3") midM2Notice = structuredClone(journal.read().result.ownerNotices);
				sentLog.push({ by, chat, text });
			};
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			sendHook = undefined;
			const m2Seen = midM2Notice?.find((n) => n.key === "n-r76-m2");
			expect(m2Seen?.ambiguousTo).toEqual(["chat-2"]);
			expect(m2Seen?.overflowTargets?.ambiguousTo).toEqual(["chat-2"]);
			expect(sentLog).toEqual([{ by: "B", chat: "chat-3", text: "Kindless dual debit" }]);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);

			// M3(a): Under ownerPushPerHour = 1, retract(key) between target-1 claim and wire send stamps retracted:true ->
			// authorize() rejects with ChannelAuthorizationError, runFinalization releases unused debit and deletes row,
			// and a subsequent distinct notice delivers cleanly in that same hour!
			sentLog.length = 0;
			clockNow += 10_000;
			currentPolicy = readTgPolicy(makePolicies(1));
			journal.update(clockNow, (st) => {
				st.ownerPushes = undefined;
				st.ownerPushSuppressed = undefined;
				st.ownerConversations = [{ conversationKey: "chat-1", address: "1001", senderDigest: sd1, at: clockNow }];
				st.ownerNotices = [{ key: "n-r76-m3a", text: "Retracted before wire", at: clockNow }];
			});
			let m3aAuthErr: unknown;
			sendHook = async (by, chat, text, authorize) => {
				expect(pushB.retract("n-r76-m3a")).toBe(true);
				expect(journal.read().result.ownerNotices?.find((n) => n.key === "n-r76-m3a")?.retracted).toBe(true);
				if (authorize && !authorize()) {
					m3aAuthErr = new ChannelAuthorizationError("telegram");
					throw m3aAuthErr;
				}
				sentLog.push({ by, chat, text });
			};
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			sendHook = undefined;
			expect(m3aAuthErr).toBeInstanceOf(ChannelAuthorizationError);
			expect(sentLog).toHaveLength(0);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);
			expect(journal.read().result.ownerPushes ?? []).toHaveLength(0);

			// Distinct notice in the same hour delivers normally because retracted notice released its debit!
			journal.update(clockNow, (st) => {
				st.ownerNotices = [{ key: "n-r76-m3a-next", text: "Follow-up after retract release", at: clockNow + 1 }];
			});
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentLog).toEqual([{ by: "B", chat: "chat-1", text: "Follow-up after retract release" }]);

			// M3(b): Under ownerPushPerHour = 1, target 1 delivers BEFORE target 2 retracts pre-wire ->
			// runFinalization deletes retracted row yet PRESERVES debit so subsequent notice overflows per cap 1!
			sentLog.length = 0;
			clockNow += 10_000;
			journal.update(clockNow, (st) => {
				st.ownerPushes = undefined;
				st.ownerPushSuppressed = undefined;
				st.ownerConversations = [
					{ conversationKey: "chat-1", address: "1001", senderDigest: sd1, at: clockNow },
					{ conversationKey: "chat-2", address: "1002", senderDigest: sd2, at: clockNow + 1 },
				];
				st.ownerNotices = [
					{ key: "n-r76-m3b", text: "Delivered then retracted", at: clockNow },
					{ key: "n-r76-m3b-next", text: "Should respect cap 1", at: clockNow + 1 },
				];
			});
			sendHook = async (by, chat, text, authorize) => {
				if (text === "Delivered then retracted" && chat === "chat-2") {
					expect(pushB.retract("n-r76-m3b")).toBe(true);
				}
				if (authorize && !authorize()) throw new ChannelAuthorizationError("telegram");
				sentLog.push({ by, chat, text });
			};
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			// authSkipped on chat-2 ends the first drain pass after deleting n-r76-m3b and preserving its debit;
			// the next drain pass picks up n-r76-m3b-next and hits cap-1 overflow!
			expect(journal.read().result.ownerNotices?.some((n) => n.key === "n-r76-m3b")).toBe(false);
			expect(journal.read().result.ownerPushes?.some((p) => p.k === "push:n-r76-m3b")).toBe(true);
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			sendHook = undefined;
			expect(sentLog.some((e) => e.chat === "chat-1" && e.text === "Delivered then retracted")).toBe(true);
			expect(sentLog.some((e) => e.chat === "chat-2" && e.text === "Delivered then retracted")).toBe(false);
			expect(sentLog.some((e) => e.text === "Should respect cap 1")).toBe(false);
			expect(sentLog.some((e) => e.text.includes("1 more update(s) waiting"))).toBe(true);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);
			expect(journal.read().result.ownerPushes?.some((p) => p.k === "push:n-r76-m3b")).toBe(true);

			// Low 1(a): Waiting alert queued on telegram; telegram loses ownerPolicy (ownerChannels() omits it);
			// waiting call resolves -> retract STILL clears telegram's journal via admittedChannels;
			// re-enabling telegram sends 0 stale alerts!
			sentLog.length = 0;
			clockNow += 10_000;
			currentPolicy = resolvedTg;
			allowOwnerChannel = true;
			custodyHeld = false;
			journal.update(clockNow, (st) => {
				st.ownerPushes = undefined;
				st.ownerPushSuppressed = undefined;
				st.ownerNotices = undefined;
			});
			let waitingCalls: Array<{ key: string; what: string; since?: number }> = [
				{ key: "call-r76-l1a", what: "Approve rollout", since: clockNow - 180_000 },
			];
			const waitTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (_cb, _ms) => {
					const h = setTimeout(() => {}, 60_000);
					timerHandles.add(h);
					return h as never;
				},
				clearTimeout: (h) => {
					timerHandles.delete(h as ReturnType<typeof setTimeout>);
					clearTimeout(h as never);
				},
			};
			const waitingNotices = new OwnerWaitingNotices({
				push: pushB,
				waiting: () => ({
					sessionId: "sess-r76-l1a",
					cwd,
					work: { busy: false, phase: "idle" },
					calls: waitingCalls,
				}),
				timers: waitTimers,
				warn: () => {},
			});
			waitingNotices.touch();
			await Promise.resolve();
			expect(journal.read().result.ownerNotices).toHaveLength(1);

			allowOwnerChannel = false;
			waitingCalls = [];
			clockNow += OWNER_WAITING_READ_SPACING_MS;
			waitingNotices.touch();
			await Promise.resolve();
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);

			allowOwnerChannel = true;
			custodyHeld = true;
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentLog).toHaveLength(0);
			waitingNotices.stop();

			// Low 1(b): retract hits 1-shot EIO (parked in pendingNoticeRetractions) while an active local send
			// pauses before wire -> authorizeTarget rejects IMMEDIATELY via local pendingNoticeRetractions
			// before journal deletion commits, then next drain flushes retraction with 0 alerts sent!
			sentLog.length = 0;
			clockNow += 10_000;
			journal.update(clockNow, (st) => {
				st.ownerPushes = undefined;
				st.ownerConversations = [{ conversationKey: "chat-1", address: "1001", senderDigest: sd1, at: clockNow }];
				st.ownerNotices = [{ key: "n-r76-l1b", text: "Retract EIO pre-wire guard", at: clockNow }];
			});
			const origJUpdate = journal.update.bind(journal);
			let l1bAuthErr: unknown;
			let sawUnretractedOnDisk = false;
			sendHook = async (by, chat, text, authorize) => {
				const eioRetractSpy = vi.spyOn(journal, "update").mockImplementationOnce(() => {
					throw Object.assign(new Error("EIO"), { code: "EIO" });
				});
				expect(pushB.retract("n-r76-l1b")).toBe(false);
				eioRetractSpy.mockRestore();
				sawUnretractedOnDisk =
					journal.read().result.ownerNotices?.find((n) => n.key === "n-r76-l1b")?.retracted === undefined;
				if (authorize && !authorize()) {
					l1bAuthErr = new ChannelAuthorizationError("telegram");
					throw l1bAuthErr;
				}
				sentLog.push({ by, chat, text });
			};
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			sendHook = undefined;
			expect(sawUnretractedOnDisk).toBe(true);
			expect(l1bAuthErr).toBeInstanceOf(ChannelAuthorizationError);
			expect(sentLog).toHaveLength(0);

			// Next drain flushes pendingNoticeRetractions and commits removal cleanly (0 alerts sent)!
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentLog).toHaveLength(0);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);
			expect(origJUpdate).toBeTypeOf("function");
		} finally {
			for (const h of timerHandles) clearTimeout(h);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R77 M1, M2, Low 1: active retracted tombstone survives prune/DAY_MS, expired unclaimed skips quota, legacy phased debitAt guard, and selective admittedChannels", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r77-"));
		const timerHandles = new Set<ReturnType<typeof setTimeout>>();
		try {
			const cwd = join(dir, "work");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "bot-token-r77", { mode: 0o600 });
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);
			let clockNow = 1_700_775_000_000;
			const makePolicies = (ownerPushPerHour?: number) =>
				resolveChannelPolicies([
					{
						telegram: {
							mode: "explicit",
							allowedSenders: ["1001"],
							ownerSenders: ["1001"],
							...(ownerPushPerHour !== undefined ? { ownerPushPerHour } : {}),
						},
					},
				]);
			const readTgPolicy = (policies: ReturnType<typeof resolveChannelPolicies>) => {
				const r = policies.get("telegram");
				if (r?.kind !== "policy") throw new Error("missing telegram policy");
				return r.policy;
			};
			let currentPolicy = readTgPolicy(makePolicies(1));
			const resolvedTg = readTgPolicy(makePolicies());
			let polls = 0;
			const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
			const sentLog: Array<{ chat: string; text: string }> = [];
			let sendHook: ((chat: string, text: string, authorize?: () => boolean) => Promise<void>) | undefined;
			prov.send = async (req) => {
				if (sendHook) {
					await sendHook(req.conversationKey, req.text, req.authorize);
					return undefined;
				}
				if (req.authorize && !req.authorize()) throw new ChannelAuthorizationError("telegram");
				sentLog.push({ chat: req.conversationKey, text: req.text });
				return undefined;
			};

			const journal = new ChannelJournal(agentDir, "telegram");
			const otherJournal = new ChannelJournal(agentDir, "telegram");
			const expectedB: ExpectedChannelHolder = { sessionId: "sess-r77-b", pid: process.pid, gen: "gen-r77-b" };
			let allowOwnerChannel = true;
			let custodyHeld = true;
			const pushB = new OwnerPush({
				journal: () => journal,
				provider: () => prov,
				ownerPolicy: () => currentPolicy,
				ownerChannels: () => (allowOwnerChannel ? ["telegram"] : []),
				checkCustody: () => (custodyHeld ? "held" : "not_held"),
				serves: () => custodyHeld,
				expectedHolder: () => expectedB,
				isProducerLive: (sid) => sid === expectedB.sessionId,
				onFault: () => {},
				now: () => clockNow,
				warn: () => {},
			});
			const sd1 = ownerSenderDigest("telegram", "1001", prov)!;

			// M1(a): Pre-wire cap-1 retraction while provider pauses; another session appends > 32 fresh notices
			// AND clock crosses DAY_MS for the notice -> active retracted tombstone survives prune(), authorize()
			// rejects (0 sends), runFinalization releases exact debit and removes tombstone, and next fresh notice sends under cap 1!
			const nearExpiryAt = clockNow - (DAY_MS - 1_000);
			journal.update(clockNow, (st) => {
				st.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
				st.ownerConversations = [{ conversationKey: "chat-1", address: "1001", senderDigest: sd1, at: clockNow }];
				st.ownerNotices = [{ key: "n-r77-m1a", text: "Retracted near DAY_MS", at: nearExpiryAt }];
			});
			let m1aSurvivedPrune = false;
			let m1aAuthErr: unknown;
			sendHook = async (chat, text, authorize) => {
				expect(pushB.retract("n-r77-m1a")).toBe(true);
				// Cross DAY_MS for nearExpiryAt (only +2s after debitAt so cap-1 HOUR_MS window is still active),
				// and have another session without custody append 33 fresh notices (> MAX_OWNER_NOTICES = 32):
				clockNow += 2_000;
				otherJournal.update(clockNow, (st) => {
					const extra = Array.from({ length: 33 }, (_, i) => ({
						key: `n-r77-extra-${i}`,
						text: `Fresh notice ${i}`,
						at: clockNow + i,
					}));
					st.ownerNotices = [...(st.ownerNotices ?? []), ...extra];
				});
				const afterPrune = journal.read().result.ownerNotices ?? [];
				m1aSurvivedPrune = afterPrune.some((n) => n.key === "n-r77-m1a" && n.retracted === true);
				expect(afterPrune.filter((n) => n.key.startsWith("n-r77-extra-"))).toHaveLength(32);
				if (authorize && !authorize()) {
					m1aAuthErr = new ChannelAuthorizationError("telegram");
					throw m1aAuthErr;
				}
				sentLog.push({ chat, text });
			};
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			sendHook = undefined;
			expect(m1aSurvivedPrune).toBe(true);
			expect(m1aAuthErr).toBeInstanceOf(ChannelAuthorizationError);
			expect(sentLog).toHaveLength(0);
			expect(journal.read().result.ownerNotices?.some((n) => n.key === "n-r77-m1a")).toBe(false);
			expect(journal.read().result.ownerPushes ?? []).toHaveLength(0);

			// Trim extras down to the first fresh notice (keeping it inside the same hour) and verify cap-1 delivers it!
			journal.update(clockNow, (st) => {
				const first = st.ownerNotices?.find((n) => n.key.startsWith("n-r77-extra-"));
				st.ownerNotices = first ? [first] : undefined;
			});
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentLog).toHaveLength(1);
			expect(sentLog[0]?.text).toMatch(/^Fresh notice /);
			expect(journal.read().result.ownerPushSuppressed).toBeUndefined();

			// M1(b): Expired unclaimed notice (now - notice.at >= DAY_MS) persisted while valid then aged past DAY_MS
			// without an intervening write is dropped BEFORE reserving any debit!
			sentLog.length = 0;
			clockNow += 10_000;
			journal.update(clockNow, (st) => {
				st.ownerPushes = undefined;
				st.ownerNotices = [{ key: "n-r77-m1b-exp", text: "Expired unclaimed", at: clockNow - (DAY_MS - 1_000) }];
			});
			expect(journal.read().result.ownerNotices?.some((n) => n.key === "n-r77-m1b-exp")).toBe(true);
			clockNow += 2_000;
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentLog).toHaveLength(0);
			expect(journal.read().result.ownerPushes ?? []).toHaveLength(0);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);

			// M2: Legacy phased targetless dead record (debitAt:undefined) with permanentTo:["chat-1"] and NO remaining
			// eligible recipients releases older marker (existing.at <= attemptAt) so fresh notice uses freed cap-1 quota,
			// while a newer marker (existing.at > attemptAt) is NOT deleted!
			sentLog.length = 0;
			clockNow += 10_000;
			const oldAttemptAt = clockNow - 50;
			const oldMarkerAt = clockNow - 10_000;
			journal.update(clockNow, (st) => {
				st.ownerPushes = [{ k: "push:n-r77-m2-old", at: oldMarkerAt }];
				st.ownerNotices = [
					{
						key: "n-r77-m2-old",
						text: "Legacy phased old marker",
						at: oldMarkerAt,
						permanentTo: ["chat-1"],
						inFlight: {
							attemptAt: oldAttemptAt,
							sessionId: "dead-sess",
							pid: 999_999,
							gen: "dead-gen",
							phase: "target",
							k: "push:n-r77-m2-old",
							kind: "own",
						},
					},
					{ key: "n-r77-m2-fresh", text: "Fresh after legacy M2 release", at: clockNow },
				];
			});
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentLog).toEqual([{ chat: "chat-1", text: "Fresh after legacy M2 release" }]);
			expect(journal.read().result.ownerPushes?.some((p) => p.k === "push:n-r77-m2-old")).toBe(false);
			expect(journal.read().result.ownerPushSuppressed).toBeUndefined();

			// Newer marker (existing.at > attemptAt) MUST NOT be deleted!
			sentLog.length = 0;
			clockNow += 10_000;
			const staleAttemptAt = clockNow - 5_000;
			const newerMarkerAt = clockNow - 1_000;
			journal.update(clockNow, (st) => {
				st.ownerPushes = [{ k: "push:n-r77-m2-new", at: newerMarkerAt }];
				st.ownerNotices = [
					{
						key: "n-r77-m2-new",
						text: "Legacy phased newer marker",
						at: staleAttemptAt,
						permanentTo: ["chat-1"],
						inFlight: {
							attemptAt: staleAttemptAt,
							sessionId: "dead-sess",
							pid: 999_999,
							gen: "dead-gen",
							phase: "target",
							k: "push:n-r77-m2-new",
							kind: "own",
						},
					},
					{ key: "n-r77-m2-follow", text: "Must overflow past kept marker", at: clockNow },
				];
			});
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(
				journal.read().result.ownerPushes?.some((p) => p.k === "push:n-r77-m2-new" && p.at === newerMarkerAt),
			).toBe(true);
			expect(sentLog).toEqual([
				{ chat: "chat-1", text: "1 more update(s) waiting past channels.telegram.ownerPushPerHour; send status." },
			]);

			// Low 1: One-way OwnerPush.push(...) and OwnerWaitingNotices rest: stretch notices do NOT add keys to
			// admittedChannels, whereas retractable waiting-call alerts (tell(..., true)) DO track it and clear on retract!
			sentLog.length = 0;
			clockNow += 10_000;
			currentPolicy = resolvedTg;
			custodyHeld = false;
			allowOwnerChannel = true;
			journal.update(clockNow, (st) => {
				st.ownerPushes = undefined;
				st.ownerPushSuppressed = undefined;
				st.ownerNotices = undefined;
			});
			const admittedMap = (pushB as unknown as { admittedChannels: Map<string, Set<string>> }).admittedChannels;
			admittedMap.clear();
			expect(await pushB.push("telegram", "one-way-r77", "One way notice", expectedB)).toBe(false);
			expect(admittedMap.has("one-way-r77")).toBe(false);
			expect(admittedMap.size).toBe(0);

			let workBusy = true;
			let waitingCalls: Array<{ key: string; what: string; since?: number }> = [];
			const waitTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (_cb, _ms) => {
					const h = setTimeout(() => {}, 60_000);
					timerHandles.add(h);
					return h as never;
				},
				clearTimeout: (h) => {
					timerHandles.delete(h as ReturnType<typeof setTimeout>);
					clearTimeout(h as never);
				},
			};
			const waitingNotices = new OwnerWaitingNotices({
				push: pushB,
				waiting: () => ({
					sessionId: "sess-r77-l1",
					cwd,
					work: { busy: workBusy, phase: workBusy ? "working" : "idle" },
					calls: waitingCalls,
				}),
				timers: waitTimers,
				warn: () => {},
			});
			waitingNotices.touch();
			await Promise.resolve();
			clockNow += OWNER_WAITING_NOTICE_AFTER_MS + 1_000;
			workBusy = false;
			waitingNotices.touch();
			await Promise.resolve();
			clockNow += OWNER_WAITING_NOTICE_AFTER_MS;
			waitingNotices.touch();
			await Promise.resolve();
			expect(journal.read().result.ownerNotices?.some((n) => n.key.startsWith("rest:"))).toBe(true);
			expect(admittedMap.size).toBe(0);

			// Retractable waiting-call alert adds ONLY the waiting key to admittedChannels and clears it upon retract!
			clockNow += OWNER_WAITING_READ_SPACING_MS;
			waitingCalls = [
				{ key: "call-r77-l1", what: "Approve R77", since: clockNow - OWNER_WAITING_NOTICE_AFTER_MS - 1 },
			];
			waitingNotices.touch();
			await Promise.resolve();
			const admittedKeys = [...admittedMap.keys()];
			expect(admittedKeys).toHaveLength(1);
			expect(admittedKeys[0]?.startsWith("waiting:")).toBe(true);

			allowOwnerChannel = false;
			waitingCalls = [];
			clockNow += OWNER_WAITING_READ_SPACING_MS;
			waitingNotices.touch();
			await Promise.resolve();
			expect(admittedMap.size).toBe(0);
			expect(journal.read().result.ownerNotices?.some((n) => n.key.startsWith("waiting:"))).toBe(false);
			expect(journal.read().result.ownerNotices?.some((n) => n.key.startsWith("rest:"))).toBe(true);
			waitingNotices.stop();
		} finally {
			for (const h of timerHandles) clearTimeout(h);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R78 Low 1 & Low 2: lock-contention clock advance across DAY_MS expires notice in-lock, and revoked-authority held drain settles dead inFlight without sending or writing clean channels", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r78-"));
		try {
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "bot-token-r78", { mode: 0o600 });
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);
			let clockNow = 1_700_785_000_000;
			const policies = resolveChannelPolicies([
				{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
			]);
			const rTg = policies.get("telegram");
			if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
			const resolvedTg = rTg.policy;
			let currentPolicy: typeof resolvedTg | undefined = resolvedTg;
			let polls = 0;
			const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
			const sentLog: Array<{ chat: string; text: string }> = [];
			prov.send = async (req) => {
				if (req.authorize && !req.authorize()) throw new ChannelAuthorizationError("telegram");
				sentLog.push({ chat: req.conversationKey, text: req.text });
				return undefined;
			};

			const journal = new ChannelJournal(agentDir, "telegram");
			const expectedB: ExpectedChannelHolder = { sessionId: "sess-r78-b", pid: process.pid, gen: "gen-r78-b" };
			const pushB = new OwnerPush({
				journal: () => journal,
				provider: () => prov,
				ownerPolicy: () => currentPolicy,
				ownerChannels: () => (currentPolicy ? ["telegram"] : []),
				checkCustody: () => "held",
				serves: () => true,
				expectedHolder: () => expectedB,
				isProducerLive: (sid) => sid === expectedB.sessionId,
				onFault: () => {},
				now: () => clockNow,
				warn: () => {},
			});
			const sd1 = ownerSenderDigest("telegram", "1001", prov)!;

			// Low 1: Lock-contention clock advance across DAY_MS between drain() entry and journal.update lock callback ->
			// in-lock lockedNow expires the notice cleanly with 0 debit and 0 outbound sends!
			journal.update(clockNow, (st) => {
				st.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
				st.ownerConversations = [{ conversationKey: "chat-1", address: "1001", senderDigest: sd1, at: clockNow }];
				st.ownerNotices = [{ key: "n-r78-l1", text: "Expires during lock wait", at: clockNow - (DAY_MS - 1_000) }];
			});
			expect(journal.read().result.ownerNotices?.some((n) => n.key === "n-r78-l1")).toBe(true);
			const origUpdate = journal.update.bind(journal);
			const lockWaitSpy = vi.spyOn(journal, "update").mockImplementation((nowOrFn, fn) => {
				clockNow += 2_000;
				return origUpdate(nowOrFn, fn);
			});
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			lockWaitSpy.mockRestore();
			expect(sentLog).toHaveLength(0);
			expect(journal.read().result.ownerPushes ?? []).toHaveLength(0);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);

			// Low 2(a): Revoked-authority (ownerPolicy === undefined) dead inFlight.target takeover under custody === "held" ->
			// settles ambiguousTo:["chat-1"], preserves debit in ownerPushes, sends 0 messages, and clears 15s wake!
			clockNow += 10_000;
			currentPolicy = undefined;
			journal.update(clockNow, (st) => {
				st.ownerPushes = [{ k: "push:n-r78-l2a", at: clockNow - 30 }];
				st.ownerNotices = [
					{
						key: "n-r78-l2a",
						text: "Revoked target in-flight",
						at: clockNow - 30,
						inFlight: {
							attemptAt: clockNow - 30,
							debitAt: clockNow - 30,
							sessionId: "dead-sess",
							pid: 999_999,
							gen: "dead-gen",
							phase: "target",
							k: "push:n-r78-l2a",
							kind: "own",
							target: "chat-1",
						},
					},
				];
			});
			expect(
				channelJournalWakeAt("telegram", journal.read().result, clockNow, false, undefined, undefined, undefined),
			).toBe(clockNow + 15_000);
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentLog).toHaveLength(0);
			const settledL2a = journal.read().result;
			const nL2a = settledL2a.ownerNotices?.[0];
			expect(nL2a?.inFlight).toBeUndefined();
			expect(nL2a?.ambiguousTo).toEqual(["chat-1"]);
			expect(settledL2a.ownerPushes?.some((p) => p.k === "push:n-r78-l2a" && p.at === clockNow - 30)).toBe(true);
			expect(channelJournalWakeAt("telegram", settledL2a, clockNow, false, undefined, undefined, undefined)).toBe(
				(nL2a?.at ?? 0) + DAY_MS,
			);

			// Low 2(b): Revoked-authority targetless wholly-unsent dead inFlight ->
			// releases debit in ownerPushes, clears inFlight, sends 0 messages, and stops returning 15s wake!
			clockNow += 10_000;
			journal.update(clockNow, (st) => {
				st.ownerPushes = [{ k: "push:n-r78-l2b", at: clockNow - 30 }];
				st.ownerNotices = [
					{
						key: "n-r78-l2b",
						text: "Revoked targetless in-flight",
						at: clockNow - 30,
						inFlight: {
							attemptAt: clockNow - 30,
							debitAt: clockNow - 30,
							sessionId: "dead-sess",
							pid: 999_999,
							gen: "dead-gen",
							phase: "target",
							k: "push:n-r78-l2b",
							kind: "own",
						},
					},
				];
			});
			expect(
				channelJournalWakeAt("telegram", journal.read().result, clockNow, false, undefined, undefined, undefined),
			).toBe(clockNow + 15_000);
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(sentLog).toHaveLength(0);
			const settledL2b = journal.read().result;
			const nL2b = settledL2b.ownerNotices?.[0];
			expect(nL2b?.inFlight).toBeUndefined();
			expect(settledL2b.ownerPushes ?? []).toHaveLength(0);
			expect(channelJournalWakeAt("telegram", settledL2b, clockNow, false, undefined, undefined, undefined)).toBe(
				(nL2b?.at ?? 0) + DAY_MS,
			);

			// Low 2(c): Clean channel with !policy performs zero unnecessary journal.update writes!
			journal.update(clockNow, (st) => {
				st.ownerNotices = undefined;
			});
			const cleanUpdateSpy = vi.spyOn(journal, "update");
			expect(await pushB.drain("telegram", expectedB)).toBe(true);
			expect(cleanUpdateSpy).not.toHaveBeenCalled();
			cleanUpdateSpy.mockRestore();
		} finally {
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R79 Medium 1: authorizeTarget rejects on preempted snapshot holder even when cached checkCustody still returns held and inFlight is live", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r79-m1-"));
		try {
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "bot-token-r79-m1", { mode: 0o600 });
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);
			const clockNow = 1_700_790_000_000;
			const policies = resolveChannelPolicies([
				{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
			]);
			const rTg = policies.get("telegram");
			if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
			const resolvedTg = rTg.policy;
			let polls = 0;
			const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
			const journal = new ChannelJournal(agentDir, "telegram");
			const expectedA: ExpectedChannelHolder = { sessionId: "sess-r79-a", pid: process.pid, gen: "gen-r79-a" };
			const expectedB: ExpectedChannelHolder = { sessionId: "sess-r79-b", pid: process.pid, gen: "gen-r79-b" };
			const sentLog: Array<{ chat: string; text: string }> = [];
			let authCallbackResult: boolean | undefined;
			let sawLiveInFlightBeforeAuth = false;
			prov.send = async (req) => {
				// Preempt journal holder to successor B AFTER preSend stamped inFlight.target ("chat-1"),
				// while checkCustody still falsely reports "held" and A's inFlight remains intact + live!
				journal.update(clockNow, (st) => {
					st.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
				});
				const notice = journal.read().result.ownerNotices?.find((n) => n.key === "n-r79-m1");
				sawLiveInFlightBeforeAuth =
					notice?.inFlight?.target === "chat-1" && notice.inFlight?.sessionId === expectedA.sessionId;
				authCallbackResult = req.authorize ? req.authorize() : true;
				if (!authCallbackResult) throw new ChannelAuthorizationError("telegram");
				sentLog.push({ chat: req.conversationKey, text: req.text });
				return undefined;
			};

			const pushA = new OwnerPush({
				journal: () => journal,
				provider: () => prov,
				ownerPolicy: () => resolvedTg,
				ownerChannels: () => ["telegram"],
				checkCustody: () => "held",
				serves: () => true,
				expectedHolder: () => expectedA,
				isProducerLive: (sid) => sid === expectedA.sessionId,
				onFault: () => {},
				now: () => clockNow,
				warn: () => {},
			});
			const sd1 = ownerSenderDigest("telegram", "1001", prov)!;
			journal.update(clockNow, (st) => {
				st.holder = { sessionId: expectedA.sessionId, pid: process.pid, gen: expectedA.gen };
				st.ownerConversations = [{ conversationKey: "chat-1", address: "1001", senderDigest: sd1, at: clockNow }];
				st.ownerNotices = [{ key: "n-r79-m1", text: "Preempted before wire", at: clockNow }];
			});

			expect(await pushA.drain("telegram", expectedA)).toBe(true);
			expect(sawLiveInFlightBeforeAuth).toBe(true);
			expect(authCallbackResult).toBe(false);
			expect(sentLog).toHaveLength(0);
			expect(journal.read().result.ownerNotices?.some((n) => n.key === "n-r79-m1")).toBe(true);
		} finally {
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R79 Low 1: SessionChannels with suspended provider (start rejected) settles dead target and targetless inFlight via held journal custody", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r79-l1-"));
		const wakeHandles = new Set<ReturnType<typeof setTimeout>>();
		try {
			const cwd = join(dir, "work");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "bot-token-r79-l1", { mode: 0o600 });
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);
			const clockNow = 1_700_791_000_000;
			const policies = resolveChannelPolicies([
				{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
			]);
			const rTg = policies.get("telegram");
			if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
			const resolvedTg = rTg.policy;

			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (_cb, _ms) => {
					const h = setTimeout(() => {}, 60_000);
					wakeHandles.add(h);
					return h as never;
				},
				clearTimeout: (h) => {
					wakeHandles.delete(h as ReturnType<typeof setTimeout>);
					clearTimeout(h as never);
				},
			};
			const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess")));
			const ownerMgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "owner")));
			const ctrl: OwnerChannelControl = {
				drafts: () => [],
				approve: () => "absent",
				deny: () => "absent",
				waiting: () => ({ sessionId: mgr.getSessionId(), cwd, work: { busy: false, phase: "idle" }, calls: [] }),
				onDraftHeld: () => () => {},
			};
			const deliv = {
				holdsForeground: () => false,
				holdMeteredMoves: () => () => {},
				isOwnerChannelLive: () => true,
				deliver: () => {},
				deliverMessage: () => true,
				deliverApproval: () => {},
				observeRunUsage: () => () => {},
				abortRun: () => {},
				releaseRun: () => {},
				control: () => ctrl,
			};
			const sc = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr,
				getOwnerSessionManager: () => ownerMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: deliv as never,
				ownerControl: () => ctrl,
				now: () => clockNow,
				wakeTimers,
			});
			const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async () => new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 }),
			})!;
			const sentLog: Array<{ chat: string; text: string }> = [];
			let startCalls = 0;
			prov.start = async () => {
				startCalls += 1;
				throw new Error("provider start failed");
			};
			prov.send = async (req) => {
				sentLog.push({ chat: req.conversationKey, text: req.text });
				return undefined;
			};

			const journal = new ChannelJournal(agentDir, "telegram");
			journal.update(clockNow, (st) => {
				st.ownerPushes = [
					{ k: "push:n-r79-l1-target", at: clockNow - 40 },
					{ k: "push:n-r79-l1-targetless", at: clockNow - 30 },
				];
				st.ownerNotices = [
					{
						key: "n-r79-l1-target",
						text: "Suspended target in-flight",
						at: clockNow - 40,
						inFlight: {
							attemptAt: clockNow - 40,
							debitAt: clockNow - 40,
							sessionId: "dead-sess",
							pid: 999_999,
							gen: "dead-gen",
							phase: "target",
							k: "push:n-r79-l1-target",
							kind: "own",
							target: "chat-1",
						},
					},
					{
						key: "n-r79-l1-targetless",
						text: "Suspended targetless in-flight",
						at: clockNow - 30,
						inFlight: {
							attemptAt: clockNow - 30,
							debitAt: clockNow - 30,
							sessionId: "dead-sess",
							pid: 999_999,
							gen: "dead-gen",
							phase: "target",
							k: "push:n-r79-l1-targetless",
							kind: "own",
						},
					},
				];
			});

			sc.registerChannel(prov);
			sc.start();
			for (
				let i = 0;
				i < 40 &&
				(sc.getStates().find((s) => s.name === "telegram")?.state !== "suspended" ||
					journal.read().result.ownerNotices?.some((n) => n.inFlight !== undefined));
				i++
			) {
				await new Promise((r) => setTimeout(r, 20));
			}

			expect(startCalls).toBe(1);
			expect(sc.getStates().find((s) => s.name === "telegram")?.state).toBe("suspended");
			expect(sentLog).toHaveLength(0);
			const settled = journal.read().result;
			const targetNotice = settled.ownerNotices?.find((n) => n.key === "n-r79-l1-target");
			const targetlessNotice = settled.ownerNotices?.find((n) => n.key === "n-r79-l1-targetless");
			expect(targetNotice?.inFlight).toBeUndefined();
			expect(targetNotice?.ambiguousTo).toEqual(["chat-1"]);
			expect(targetlessNotice?.inFlight).toBeUndefined();
			expect(settled.ownerPushes?.some((p) => p.k === "push:n-r79-l1-target")).toBe(true);
			expect(settled.ownerPushes?.some((p) => p.k === "push:n-r79-l1-targetless")).toBe(false);
			const nextWake = channelJournalWakeAt("telegram", settled, clockNow, false, resolvedTg, undefined, undefined);
			expect(nextWake).toBe(clockNow - 40 + DAY_MS);

			await sc.stop();
		} finally {
			for (const h of wakeHandles) clearTimeout(h);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R79 Low 2: SessionChannels on idle held channel without owner policy arms DAY_MS wake on journalChanged and expires notice cleanly", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r79-l2-"));
		const wakeHandles = new Set<ReturnType<typeof setTimeout>>();
		try {
			const cwd = join(dir, "work");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "bot-token-r79-l2", { mode: 0o600 });
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);
			let clockNow = 1_700_792_000_000;
			// Explicit policy WITHOUT ownerSenders -> channel holds journal custody with NO owner policy.
			const policies = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
			const rTg = policies.get("telegram");
			if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
			const resolvedTg = rTg.policy;

			const wakeEntries: Array<{ ms: number; cb: () => void; cleared: boolean }> = [];
			const wakeMap = new Map<unknown, { ms: number; cb: () => void; cleared: boolean }>();
			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (cb, ms) => {
					const entry = { ms, cb, cleared: false };
					wakeEntries.push(entry);
					const h = setTimeout(() => {}, 60_000);
					wakeHandles.add(h);
					wakeMap.set(h, entry);
					return h as never;
				},
				clearTimeout: (handle) => {
					const entry = wakeMap.get(handle);
					if (entry) entry.cleared = true;
					wakeHandles.delete(handle as ReturnType<typeof setTimeout>);
					clearTimeout(handle as never);
				},
			};
			const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess")));
			const ownerMgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "owner")));
			const ctrl: OwnerChannelControl = {
				drafts: () => [],
				approve: () => "absent",
				deny: () => "absent",
				waiting: () => ({ sessionId: mgr.getSessionId(), cwd, work: { busy: false, phase: "idle" }, calls: [] }),
				onDraftHeld: () => () => {},
			};
			const deliv = {
				holdsForeground: () => false,
				holdMeteredMoves: () => () => {},
				isOwnerChannelLive: () => true,
				deliver: () => {},
				deliverMessage: () => true,
				deliverApproval: () => {},
				observeRunUsage: () => () => {},
				abortRun: () => {},
				releaseRun: () => {},
				control: () => ctrl,
			};
			const sc = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr,
				getOwnerSessionManager: () => ownerMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: deliv as never,
				ownerControl: () => ctrl,
				now: () => clockNow,
				wakeTimers,
			});
			let polls = 0;
			const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
			const sentLog: Array<{ chat: string; text: string }> = [];
			prov.send = async (req) => {
				sentLog.push({ chat: req.conversationKey, text: req.text });
				return undefined;
			};

			sc.registerChannel(prov);
			sc.start();
			const journal = new ChannelJournal(agentDir, "telegram");
			for (
				let i = 0;
				i < 40 &&
				(!journal.read().result.holder?.gen ||
					sc.getStates().find((s) => s.name === "telegram")?.state !== "armed");
				i++
			) {
				await new Promise((r) => setTimeout(r, 20));
			}

			// External session writes a fresh unclaimed notice while sc is idle and holds telegram without ownerPolicy.
			wakeEntries.length = 0;
			const noticeAt = clockNow;
			const externalJournal = new ChannelJournal(agentDir, "telegram");
			externalJournal.update(noticeAt, (st) => {
				st.ownerNotices = [{ key: "n-r79-l2-exp", text: "Idle no-policy expiry", at: noticeAt }];
			});
			// Allow JournalDirWatch / journalChanged to run and arm the 1-day expiry wake.
			for (let i = 0; i < 40 && !wakeEntries.some((w) => !w.cleared && w.ms === DAY_MS); i++) {
				await new Promise((r) => setTimeout(r, 25));
			}
			const expiryWake = wakeEntries.find((w) => !w.cleared && w.ms === DAY_MS);
			expect(expiryWake).toBeDefined();

			// Advance to notice.at + DAY_MS with 0 provider traffic and 0 intervening writes, then fire wake timer!
			clockNow = noticeAt + DAY_MS;
			wakeEntries.length = 0;
			expiryWake!.cb();
			for (let i = 0; i < 40 && (journal.read().result.ownerNotices?.length ?? 0) > 0; i++) {
				await new Promise((r) => setTimeout(r, 20));
			}

			expect(sentLog).toHaveLength(0);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);
			expect(wakeEntries.filter((w) => !w.cleared)).toHaveLength(0);

			await sc.stop();
		} finally {
			for (const h of wakeHandles) clearTimeout(h);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R79 Low 3: proved-unsent overflow send releases push:overflow:* debit so subsequent rated notice delivers overflow summary, while ambiguous failure preserves debit", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r79-l3-"));
		try {
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "bot-token-r79-l3", { mode: 0o600 });
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);
			let clockNow = 1_700_793_000_000;
			const policies = resolveChannelPolicies([
				{
					telegram: {
						mode: "explicit",
						allowedSenders: ["1001"],
						ownerSenders: ["1001"],
						ownerPushPerHour: 1,
					},
				},
			]);
			const rTg = policies.get("telegram");
			if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
			const resolvedTg = rTg.policy;
			let polls = 0;
			const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
			const sentLog: Array<{ chat: string; text: string }> = [];
			let sendMode: "unsent" | "ambiguous" | "ok" = "unsent";
			prov.send = async (req) => {
				if (req.authorize && !req.authorize()) throw new ChannelAuthorizationError("telegram");
				if (sendMode === "unsent") throw new ChannelSendError("pre-wire failure", "unsent");
				if (sendMode === "ambiguous") throw new Error("ambiguous socket drop");
				sentLog.push({ chat: req.conversationKey, text: req.text });
				return undefined;
			};

			const journal = new ChannelJournal(agentDir, "telegram");
			const expectedB: ExpectedChannelHolder = { sessionId: "sess-r79-l3", pid: process.pid, gen: "gen-r79-l3" };
			const warnings: string[] = [];
			const pushB = new OwnerPush({
				journal: () => journal,
				provider: () => prov,
				ownerPolicy: () => resolvedTg,
				ownerChannels: () => ["telegram"],
				checkCustody: () => "held",
				serves: () => true,
				expectedHolder: () => expectedB,
				isProducerLive: (sid) => sid === expectedB.sessionId,
				onFault: () => {},
				now: () => clockNow,
				warn: (message) => warnings.push(message),
			});
			const sd1 = ownerSenderDigest("telegram", "1001", prov)!;
			journal.update(clockNow, (st) => {
				st.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
				st.ownerConversations = [{ conversationKey: "chat-1", address: "1001", senderDigest: sd1, at: clockNow }];
				st.ownerPushes = [{ k: "push:prior-cap", at: clockNow - 10 }];
			});

			const makeView = (id: string): OwnerDraftView => ({
				id,
				classes: ["destructive.fs"],
				toolName: "bash",
				rendering: `echo ${id}`,
				origin: ownerChannelTurnOrigin({ channel: "telegram", ref: `ref-${id}` }),
				state: "pending",
				preparedAt: new Date(clockNow).toISOString(),
			});

			// Proved-unsent overflow send fails before wire -> releases push:overflow:* debit!
			sendMode = "unsent";
			const p1 = presentDraft(makeView("draft-r79-l3-1"), []);
			expect(await pushB.present("telegram", "draft-r79-l3-1", p1, "chat-1", sd1, true, expectedB)).toBe(false);
			expect(warnings.at(-1)).toContain("an update for the owner was not sent");
			expect(journal.read().result.ownerPushes).toEqual([{ k: "push:prior-cap", at: clockNow - 10 }]);

			// Ambiguous failure keeps push:overflow:* debit (tested in isolation), while prior proved-unsent allowed retry!
			sendMode = "ok";
			clockNow += 1_000;
			const p2 = presentDraft(makeView("draft-r79-l3-2"), []);
			expect(await pushB.present("telegram", "draft-r79-l3-2", p2, "chat-1", sd1, true, expectedB)).toBe(true);
			expect(sentLog).toEqual([
				{ chat: "chat-1", text: "2 more update(s) waiting past channels.telegram.ownerPushPerHour; send status." },
			]);
			expect(journal.read().result.ownerPushes?.some((p) => p.k.startsWith("push:overflow:"))).toBe(true);

			// Separate window: ambiguous overflow failure preserves push:overflow:* debit!
			clockNow += 60 * 60 * 1000 + 1_000;
			journal.update(clockNow, (st) => {
				st.ownerPushes = [{ k: "push:prior-cap-2", at: clockNow - 10 }];
				st.ownerPushSuppressed = undefined;
			});
			sendMode = "ambiguous";
			const p3 = presentDraft(makeView("draft-r79-l3-3"), []);
			expect(await pushB.present("telegram", "draft-r79-l3-3", p3, "chat-1", sd1, true, expectedB)).toBe(false);
			expect(warnings.at(-1)).toContain("an update for the owner may have been delivered");
			expect(journal.read().result.ownerPushes?.some((p) => p.k.startsWith("push:overflow:"))).toBe(true);
		} finally {
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R79 Low 4: markShown preserves confirmedAt timestamp across lock-wait second boundary while prune uses lockedNow", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r79-l4-"));
		try {
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "bot-token-r79-l4", { mode: 0o600 });
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);
			let clockNow = 1_700_000_000_900;
			const policies = resolveChannelPolicies([
				{ telegram: { mode: "explicit", allowedSenders: ["1001"], ownerSenders: ["1001"] } },
			]);
			const rTg = policies.get("telegram");
			if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
			const resolvedTg = rTg.policy;
			let polls = 0;
			const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
			prov.send = async (req) => {
				if (req.authorize && !req.authorize()) throw new ChannelAuthorizationError("telegram");
				return undefined;
			};

			const journal = new ChannelJournal(agentDir, "telegram");
			const expectedB: ExpectedChannelHolder = { sessionId: "sess-r79-l4", pid: process.pid, gen: "gen-r79-l4" };
			const pushB = new OwnerPush({
				journal: () => journal,
				provider: () => prov,
				ownerPolicy: () => resolvedTg,
				ownerChannels: () => ["telegram"],
				checkCustody: () => "held",
				serves: () => true,
				expectedHolder: () => expectedB,
				isProducerLive: (sid) => sid === expectedB.sessionId,
				onFault: () => {},
				now: () => clockNow,
				warn: () => {},
			});
			const sd1 = ownerSenderDigest("telegram", "1001", prov)!;
			// Seed an unrelated notice that is NOT expired at 1_700_000_000_900, but expires once lock wait reaches 1_700_000_001_200!
			journal.update(clockNow, (st) => {
				st.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
				st.ownerConversations = [{ conversationKey: "chat-1", address: "1001", senderDigest: sd1, at: clockNow }];
				st.ownerNotices = [{ key: "n-r79-l4-prune", text: "Expires on lockNow", at: 1_700_000_001_200 - DAY_MS }];
			});
			expect(journal.read().result.ownerNotices?.some((n) => n.key === "n-r79-l4-prune")).toBe(true);

			const origUpdate = journal.update.bind(journal);
			let updateCall = 0;
			const lockAdvanceSpy = vi.spyOn(journal, "update").mockImplementation((nowOrFn, fn) => {
				updateCall += 1;
				// #1 = planPushInState at 1_700_000_000_900; #2 = markShown after confirmed send -> simulate lock wait advancing to 1_700_000_001_200!
				if (updateCall === 2) clockNow = 1_700_000_001_200;
				return origUpdate(nowOrFn, fn);
			});

			const view: OwnerDraftView = {
				id: "draft-r79-l4",
				classes: ["destructive.fs"],
				toolName: "bash",
				rendering: "echo ok",
				origin: ownerChannelTurnOrigin({ channel: "telegram", ref: "ref-r79-l4" }),
				state: "pending",
				preparedAt: new Date(clockNow).toISOString(),
			};
			const presentation = presentDraft(view, []);
			expect(await pushB.present("telegram", view.id, presentation, "chat-1", sd1, true, expectedB)).toBe(true);
			lockAdvanceSpy.mockRestore();

			expect(updateCall).toBe(2);
			// Entry timestamp preserved confirmedAt (1_700_000_000_900), while prune used lockedNow (1_700_000_001_200)!
			expect(pushB.presentedAt("telegram", view.id, "chat-1")).toBe(1_700_000_000_900);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);

			// An owner approval stamped in Telegram platform second 1_700_000_000_000 is NOT rejected as preceding delivery!
			const approvedIds: string[] = [];
			const decision = decideOwnerDraft(
				{ kind: "approve", draftId: view.id },
				{
					channel: "telegram",
					control: {
						drafts: () => [view],
						approve: (id) => {
							approvedIds.push(id);
							return "approved";
						},
						deny: () => "absent",
						waiting: () => ({
							sessionId: "sess-r79-l4",
							cwd: "/tmp",
							work: { busy: false, phase: "idle" },
							calls: [],
						}),
						onDraftHeld: () => () => {},
					},
					by: { channel: "telegram", senderDigest: sd1, ref: "ref-r79-l4", eventDigest: "ev-r79-l4" },
					terminalOnlyClasses: [],
					openerOf: () => sd1,
					presentedAt: (id) => pushB.presentedAt("telegram", id, "chat-1"),
					receivedAt: 1_700_000_000_000,
					turnRefusal: () => undefined,
					approvalRunning: () => false,
				},
			);
			expect(decision.decided).toBe("approved");
			expect(approvedIds).toEqual([view.id]);
		} finally {
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R80/R81 Medium 1: failed expiry cleanup honors exponential backoff, isolates healthy second channel, and recovers without 1ms spin", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r80-m1-"));
		const wakeHandles = new Set<ReturnType<typeof setTimeout>>();
		try {
			const cwd = join(dir, "work");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "123456:tokenR80m1_0123456789abcdefghijk", {
				mode: 0o600,
			});
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);
			let clockNow = 1_700_800_000_000;
			const policies = resolveChannelPolicies([
				{
					telegram: { mode: "explicit", allowedSenders: ["1001"] },
					discord: { mode: "explicit", allowedSenders: ["d-1001"] },
				},
			]);
			const rTg = policies.get("telegram");
			if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
			const resolvedTg = rTg.policy;

			const wakeEntries: Array<{ ms: number; cb: () => void; cleared: boolean }> = [];
			const wakeMap = new Map<unknown, { ms: number; cb: () => void; cleared: boolean }>();
			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (cb, ms) => {
					const entry = { ms, cb, cleared: false };
					wakeEntries.push(entry);
					const h = setTimeout(() => {}, 60_000);
					wakeHandles.add(h);
					wakeMap.set(h, entry);
					return h as never;
				},
				clearTimeout: (handle) => {
					const entry = wakeMap.get(handle);
					if (entry) entry.cleared = true;
					wakeHandles.delete(handle as ReturnType<typeof setTimeout>);
					clearTimeout(handle as never);
				},
			};
			const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess")));
			const ownerMgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "owner")));
			const ctrl: OwnerChannelControl = {
				drafts: () => [],
				approve: () => "absent",
				deny: () => "absent",
				waiting: () => ({ sessionId: mgr.getSessionId(), cwd, work: { busy: false, phase: "idle" }, calls: [] }),
				onDraftHeld: () => () => {},
			};
			const deliv = {
				holdsForeground: () => false,
				holdMeteredMoves: () => () => {},
				isOwnerChannelLive: () => true,
				deliver: () => {},
				deliverMessage: () => true,
				deliverApproval: () => {},
				observeRunUsage: () => () => {},
				abortRun: () => {},
				releaseRun: () => {},
				control: () => ctrl,
			};
			const sc = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr,
				getOwnerSessionManager: () => ownerMgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				ownerDelivery: deliv as never,
				ownerControl: () => ctrl,
				now: () => clockNow,
				wakeTimers,
			});
			let polls = 0;
			const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
			const healthyDiscord: ChannelProvider = {
				name: "discord",
				senderIds: { assignedBy: "platform" },
				start: async () => {},
				send: async () => {},
				stop: async () => {},
			};
			sc.registerChannel(prov);
			sc.registerChannel(healthyDiscord);
			sc.start();
			const journal = new ChannelJournal(agentDir, "telegram");
			const discordJournal = new ChannelJournal(agentDir, "discord");
			for (
				let i = 0;
				i < 40 &&
				(!journal.read().result.holder?.gen ||
					!discordJournal.read().result.holder?.gen ||
					sc.getStates().find((s) => s.name === "telegram")?.state !== "armed" ||
					sc.getStates().find((s) => s.name === "discord")?.state !== "armed");
				i++
			) {
				await new Promise((r) => setTimeout(r, 20));
			}

			// Seed notice 1s shy of DAY_MS, then age past DAY_MS so drain tries cleanup and hits EIO on update!
			const otherJournal = new ChannelJournal(agentDir, "telegram");
			otherJournal.update(clockNow, (st) => {
				st.ownerNotices = [{ key: "n-r80-m1", text: "Expired faulted cleanup", at: clockNow - (DAY_MS - 1_000) }];
			});
			clockNow += 2_000;

			const scJournal = (sc as unknown as { journal: (ch: string) => ChannelJournal }).journal("telegram");
			let faultAttempts = 0;
			const updateFaultSpy = vi.spyOn(scJournal, "update").mockImplementation(() => {
				faultAttempts += 1;
				throw Object.assign(new Error("EIO"), { code: "EIO" });
			});

			wakeEntries.length = 0;
			await (sc as unknown as { work: () => Promise<void> }).work();
			const wake1 = wakeEntries.find((w) => !w.cleared);
			expect(wake1?.ms).toBe(1_000);
			expect(faultAttempts).toBe(1);

			clockNow += 1_000;
			wakeEntries.length = 0;
			wake1!.cb();
			for (let i = 0; i < 40 && !wakeEntries.some((w) => !w.cleared); i++)
				await new Promise((r) => setTimeout(r, 15));
			const wake2 = wakeEntries.find((w) => !w.cleared);
			expect(wake2?.ms).toBe(2_000);
			expect(faultAttempts).toBe(2);

			clockNow += 2_000;
			wakeEntries.length = 0;
			wake2!.cb();
			for (let i = 0; i < 40 && !wakeEntries.some((w) => !w.cleared); i++)
				await new Promise((r) => setTimeout(r, 15));
			const wake3 = wakeEntries.find((w) => !w.cleared);
			expect(wake3?.ms).toBe(4_000);
			expect(faultAttempts).toBe(3);

			// Separate healthy channel with a shorter 500ms deadline: failing notice is NOT pruned, healthy channel
			// wakes on time at +500ms without delay, and telegram's failing journal update stays skipped until retry deadline.
			discordJournal.update(clockNow, (st) => {
				st.ownerNotices = [
					{ key: "n-r81-healthy-soon", text: "Discord 500ms expiry", at: clockNow - (DAY_MS - 500) },
				];
			});
			expect(journal.read().result.ownerNotices?.map((n) => n.key)).toEqual(["n-r80-m1"]);
			wakeEntries.length = 0;
			sc.handleExternalJournalChange(["discord"]);
			for (let i = 0; i < 40 && !wakeEntries.some((w) => !w.cleared); i++)
				await new Promise((r) => setTimeout(r, 15));
			const wakeSoon = wakeEntries.find((w) => !w.cleared);
			expect(wakeSoon?.ms).toBe(500);
			expect(faultAttempts).toBe(3);

			// Fire the healthy channel's +500ms wake while telegram still has 3_500ms left in backoff.
			clockNow += 500;
			wakeEntries.length = 0;
			wakeSoon!.cb();
			for (let i = 0; i < 40 && (discordJournal.read().result.ownerNotices?.length ?? 0) > 0; i++) {
				await new Promise((r) => setTimeout(r, 15));
			}
			expect(discordJournal.read().result.ownerNotices ?? []).toHaveLength(0);
			expect(journal.read().result.ownerNotices?.map((n) => n.key)).toEqual(["n-r80-m1"]);
			expect(faultAttempts).toBe(3);
			const remainingWake = wakeEntries.find((w) => !w.cleared);
			expect(remainingWake?.ms).toBe(3_500);

			// An external change on backed-off telegram before its retry deadline MUST skip failing journal updates!
			sc.handleExternalJournalChange(["telegram"]);
			await new Promise((r) => setTimeout(r, 25));
			expect(faultAttempts).toBe(3);
			expect(remainingWake?.cleared).toBe(false);

			// Recover storage and advance to the retry deadline -> expired notice removed and 0 wake timers remain!
			updateFaultSpy.mockRestore();
			clockNow += 3_500;
			wakeEntries.length = 0;
			remainingWake!.cb();
			for (let i = 0; i < 40 && (journal.read().result.ownerNotices?.length ?? 0) > 0; i++) {
				await new Promise((r) => setTimeout(r, 15));
			}
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);
			expect(wakeEntries.filter((w) => !w.cleared)).toHaveLength(0);

			await sc.stop();
		} finally {
			for (const h of wakeHandles) clearTimeout(h);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R81 Medium 1(b): earlier delivery transaction write fault honors exponential backoff over expired notice and recovers cleanly", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r81-m1b-"));
		const wakeHandles = new Set<ReturnType<typeof setTimeout>>();
		try {
			const cwd = join(dir, "work");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "123456:tokenR81m1b_0123456789abcdefghij", {
				mode: 0o600,
			});
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);
			let clockNow = 1_700_800_500_000;
			const policies = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
			const rTg = policies.get("telegram");
			if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
			const resolvedTg = rTg.policy;

			const wakeEntries: Array<{ ms: number; cb: () => void; cleared: boolean }> = [];
			const wakeMap = new Map<unknown, { ms: number; cb: () => void; cleared: boolean }>();
			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (cb, ms) => {
					const entry = { ms, cb, cleared: false };
					wakeEntries.push(entry);
					const h = setTimeout(() => {}, 60_000);
					wakeHandles.add(h);
					wakeMap.set(h, entry);
					return h as never;
				},
				clearTimeout: (handle) => {
					const entry = wakeMap.get(handle);
					if (entry) entry.cleared = true;
					wakeHandles.delete(handle as ReturnType<typeof setTimeout>);
					clearTimeout(handle as never);
				},
			};
			const deliveredTexts: string[] = [];
			const warns: string[] = [];
			const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess")));
			const sc = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async (text, opts) => {
					deliveredTexts.push(text);
					opts.onAccepted?.(true);
				},
				observeNotice: () => true,
				warn: (m) => warns.push(m),
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => clockNow,
				wakeTimers,
			});
			let polls = 0;
			const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
			sc.registerChannel(prov);
			sc.start();
			const journal = new ChannelJournal(agentDir, "telegram");
			const scInternal = sc as unknown as {
				journal: (ch: string) => ChannelJournal;
				routing: boolean;
				drainQueued: boolean;
			};
			for (
				let i = 0;
				i < 40 &&
				(!journal.read().result.holder?.gen ||
					sc.getStates().find((s) => s.name === "telegram")?.state !== "armed" ||
					scInternal.routing ||
					scInternal.drainQueued);
				i++
			) {
				await new Promise((r) => setTimeout(r, 20));
			}
			expect(sc.getStates().find((s) => s.name === "telegram")).toMatchObject({ state: "armed" });

			// Seed notice 1s shy of DAY_MS plus a deliverable inbound batch, then age past DAY_MS so deliverNext() hits EIO first.
			const otherJournal = new ChannelJournal(agentDir, "telegram");
			otherJournal.update(clockNow, (st) => {
				st.ownerNotices = [{ key: "n-r81-m1b-exp", text: "Expired notice", at: clockNow - (DAY_MS - 1_000) }];
				st.pending = [
					{
						eventDigest: digest("ev-r81-m1b"),
						conversationKey: "chat-r81-m1b",
						address: "1001",
						senderId: "1001",
						senderLabel: "Alice",
						verified: true,
						kind: "message",
						text: "deliver after backoff",
						receivedAt: clockNow - 10,
						admittedAt: clockNow - 10,
					},
				];
			});
			clockNow += 2_000;

			const scJournal = scInternal.journal("telegram");
			let faultAttempts = 0;
			const updateFaultSpy = vi.spyOn(scJournal, "update").mockImplementation(() => {
				faultAttempts += 1;
				throw Object.assign(new Error("EIO"), { code: "EIO" });
			});

			wakeEntries.length = 0;
			await (sc as unknown as { work: () => Promise<void> }).work();
			const wake1 = wakeEntries.find((w) => !w.cleared);
			expect(wake1?.ms).toBe(1_000);
			expect(faultAttempts).toBe(1);

			clockNow += 1_000;
			wakeEntries.length = 0;
			wake1!.cb();
			for (let i = 0; i < 40 && !wakeEntries.some((w) => !w.cleared); i++)
				await new Promise((r) => setTimeout(r, 15));
			const wake2 = wakeEntries.find((w) => !w.cleared);
			expect(wake2?.ms).toBe(2_000);
			expect(faultAttempts).toBe(2);

			clockNow += 2_000;
			wakeEntries.length = 0;
			wake2!.cb();
			for (let i = 0; i < 40 && !wakeEntries.some((w) => !w.cleared); i++)
				await new Promise((r) => setTimeout(r, 15));
			const wake3 = wakeEntries.find((w) => !w.cleared);
			expect(wake3?.ms).toBe(4_000);
			expect(faultAttempts).toBe(3);

			updateFaultSpy.mockRestore();
			clockNow += 4_000;
			wakeEntries.length = 0;
			wake3!.cb();
			for (
				let i = 0;
				i < 40 && (deliveredTexts.length === 0 || (journal.read().result.ownerNotices?.length ?? 0) > 0);
				i++
			) {
				await new Promise((r) => setTimeout(r, 15));
			}
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);
			expect(warns).toEqual(Array(3).fill("Channel telegram delivery failed: EIO"));
			expect(sc.getStates().find((s) => s.name === "telegram")).toMatchObject({ state: "armed" });
			expect(journal.read().result.pending).toHaveLength(0);
			expect(deliveredTexts).toHaveLength(1);
			expect(deliveredTexts[0]).toContain("deliver after backoff");
			expect(journal.read().result.pending).toHaveLength(0);
			expect(wakeEntries.filter((w) => !w.cleared && w.ms < DAY_MS)).toHaveLength(0);

			await sc.stop();
		} finally {
			for (const h of wakeHandles) clearTimeout(h);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R81 Medium 2: revoking admission after timeout stops quarantined provider immediately, deduplicated, without blocking later re-admission", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r81-m2-"));
		vi.useFakeTimers();
		try {
			const cwd = join(dir, "work");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "bot-token-r81-m2", { mode: 0o600 });
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);
			const clockNow = 1_700_800_600_000;
			let currentPolicies = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
			const rTg = currentPolicies.get("telegram");
			if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
			const resolvedTg = rTg.policy;

			const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess")));
			const sc = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr,
				getChannelPolicies: () => currentPolicies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => clockNow,
			});
			const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async () => new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 }),
			})!;
			let startCalls = 0;
			let stopCalls = 0;
			let resolveHungStart!: () => void;
			prov.start = () => {
				startCalls += 1;
				if (startCalls === 1) {
					return new Promise<void>((res) => {
						resolveHungStart = res;
					});
				}
				return Promise.resolve();
			};
			prov.stop = async () => {
				stopCalls += 1;
			};

			sc.registerChannel(prov);
			sc.start();
			await vi.advanceTimersByTimeAsync(0);
			expect(startCalls).toBe(1);
			expect(sc.getStates().find((s) => s.name === "telegram")?.state).toBe("starting");

			await vi.advanceTimersByTimeAsync(DEFAULT_GATEWAY_LIFECYCLE_TIMEOUT_MS);
			expect(sc.getStates().find((s) => s.name === "telegram")?.state).toBe("suspended");

			// Revoke policy while hung start is still quarantined -> stop() fires immediately and stays deduplicated!
			currentPolicies = resolveChannelPolicies([{ telegram: { mode: "ignore" } }]);
			sc.refresh();
			sc.refresh();
			await vi.advanceTimersByTimeAsync(0);
			expect(stopCalls).toBe(1);
			expect(sc.getStates().find((s) => s.name === "telegram")?.state).toBe("ignored");

			// Re-calling refresh while still revoked & quarantined does NOT duplicate stop().
			sc.refresh();
			await vi.advanceTimersByTimeAsync(0);
			expect(stopCalls).toBe(1);

			// Re-enable policy while hung start is still unresolved, then resolve hung start -> replacement start arms cleanly.
			currentPolicies = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
			sc.refresh();
			await vi.advanceTimersByTimeAsync(0);
			expect(startCalls).toBe(1);

			resolveHungStart();
			await vi.advanceTimersByTimeAsync(0);
			expect(startCalls).toBe(2);
			expect(sc.getStates().find((s) => s.name === "telegram")?.state).toBe("armed");

			const stopPromise = sc.stop();
			await vi.advanceTimersByTimeAsync(0);
			await stopPromise;
		} finally {
			vi.useRealTimers();
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R81 Low 3: quarantined provider status callback is fenced by start request generation", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r81-l3-"));
		vi.useFakeTimers();
		try {
			const cwd = join(dir, "work");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "bot-token-r81-l3", { mode: 0o600 });
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);
			const clockNow = 1_700_800_700_000;
			const policies = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
			const rTg = policies.get("telegram");
			if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
			const resolvedTg = rTg.policy;

			const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess")));
			const sc = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => clockNow,
			});
			const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async () => new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 }),
			})!;
			const statusReporters: Array<ChannelStatusReporter | undefined> = [];
			let startCalls = 0;
			let resolveHungStart!: () => void;
			let resolveCompensatingStop: (() => void) | undefined;
			prov.start = (_onInbound, report) => {
				startCalls += 1;
				statusReporters.push(report);
				if (startCalls === 1) {
					return new Promise<void>((res) => {
						resolveHungStart = res;
					});
				}
				return Promise.resolve();
			};
			prov.stop = () => {
				if (resolveCompensatingStop === undefined && startCalls === 1) {
					return new Promise<void>((res) => {
						resolveCompensatingStop = res;
					});
				}
				return Promise.resolve();
			};

			sc.registerChannel(prov);
			sc.start();
			await vi.advanceTimersByTimeAsync(0);
			expect(startCalls).toBe(1);
			const report1 = statusReporters[0]!;

			// Time out first attempt -> "suspended" ("its start timed out"), then queue replacement via refresh().
			await vi.advanceTimersByTimeAsync(DEFAULT_GATEWAY_LIFECYCLE_TIMEOUT_MS);
			expect(sc.getStates().find((s) => s.name === "telegram")).toMatchObject({
				state: "suspended",
				detail: "its start timed out",
			});
			sc.refresh();
			await vi.advanceTimersByTimeAsync(0);

			// Stale status callbacks during quarantine MUST NOT overwrite detail or flip state to "armed".
			const oldSuspend: ChannelProviderStatus = { state: "suspended", reason: "old disconnect" };
			report1(oldSuspend);
			expect(sc.getStates().find((s) => s.name === "telegram")).toMatchObject({
				state: "suspended",
				detail: "its start timed out",
			});
			report1({ state: "connected" });
			expect(sc.getStates().find((s) => s.name === "telegram")).toMatchObject({
				state: "suspended",
				detail: "its start timed out",
			});

			// Resolve first start so compensating stop begins; stale callbacks during compensating stop MUST be ignored too.
			resolveHungStart();
			await vi.advanceTimersByTimeAsync(0);
			expect(resolveCompensatingStop).toBeDefined();
			report1(oldSuspend);
			report1({ state: "connected" });
			expect(sc.getStates().find((s) => s.name === "telegram")?.state).toBe("suspended");

			// Complete compensating stop -> replacement start runs and reaches "armed".
			resolveCompensatingStop!();
			await vi.advanceTimersByTimeAsync(0);
			expect(startCalls).toBe(2);
			expect(sc.getStates().find((s) => s.name === "telegram")?.state).toBe("armed");

			// First attempt's status callback remains fenced after replacement, while second attempt transitions normally.
			report1(oldSuspend);
			const afterOldSuspend = sc.getStates().find((s) => s.name === "telegram");
			expect(afterOldSuspend?.state).toBe("armed");
			expect(afterOldSuspend?.detail).toBeUndefined();
			const report2 = statusReporters[1]!;
			report2({ state: "suspended", reason: "live disconnect" });
			expect(sc.getStates().find((s) => s.name === "telegram")).toMatchObject({
				state: "suspended",
				detail: "live disconnect",
			});
			report2({ state: "connected" });
			expect(sc.getStates().find((s) => s.name === "telegram")?.state).toBe("armed");

			const stopPromise = sc.stop();
			await vi.advanceTimersByTimeAsync(0);
			await stopPromise;
		} finally {
			vi.useRealTimers();
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R80 Low 2: AwayChannelHosts daemon-tick refreshHolder and watch.onChange arm DAY_MS wake on external notice and expire it cleanly", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r80-l2-"));
		const wakeHandles = new Set<ReturnType<typeof setTimeout>>();
		let awayHosts: AwayChannelHosts | undefined;
		let scAway: SessionChannels | undefined;
		try {
			const cwd = join(dir, "work");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "bot-token-r80-l2", { mode: 0o600 });
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);
			let clockNow = 1_700_801_000_000;
			const policies = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
			const rTg = policies.get("telegram");
			if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
			const resolvedTg = rTg.policy;

			const wakeEntries: Array<{ ms: number; cb: () => void; cleared: boolean }> = [];
			const wakeMap = new Map<unknown, { ms: number; cb: () => void; cleared: boolean }>();
			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (cb, ms) => {
					const entry = { ms, cb, cleared: false };
					wakeEntries.push(entry);
					const h = setTimeout(() => {}, 60_000);
					wakeHandles.add(h);
					wakeMap.set(h, entry);
					return h as never;
				},
				clearTimeout: (handle) => {
					const entry = wakeMap.get(handle);
					if (entry) entry.cleared = true;
					wakeHandles.delete(handle as ReturnType<typeof setTimeout>);
					clearTimeout(handle as never);
				},
			};
			const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess")));
			scAway = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => clockNow,
				wakeTimers,
				away: {
					capReason: () => undefined,
					spendsMetered: () => false,
					isShuttingDown: () => false,
				},
			});
			let polls = 0;
			const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
			const sentLog: Array<{ chat: string; text: string }> = [];
			prov.send = async (req) => {
				sentLog.push({ chat: req.conversationKey, text: req.text });
				return undefined;
			};
			scAway.registerChannel(prov);
			scAway.start();
			const journal = new ChannelJournal(agentDir, "telegram");
			for (
				let i = 0;
				i < 40 &&
				(!journal.read().result.holder?.gen ||
					scAway.getStates().find((s) => s.name === "telegram")?.state !== "armed");
				i++
			) {
				await new Promise((r) => setTimeout(r, 20));
			}

			const settings = SettingsManager.inMemory({
				routines: { away: { enabled: true } },
				channels: { telegram: { mode: "explicit", allowedSenders: ["1001"], awayCwd: cwd } },
			} as never);
			awayHosts = new AwayChannelHosts({
				agentDir,
				settings,
				timers: {
					port: () => ({
						now: () => clockNow,
						setTimeout: wakeTimers.setTimeout,
						clearTimeout: wakeTimers.clearTimeout,
					}),
					sleepSync: () => {},
				},
				providers: () => undefined,
				routineOccurrences: () => [],
				otherAwayCharges: () => ({ charges: [] }),
				report: () => {},
			});
			const awayInternal = awayHosts as unknown as {
				hosts: Map<string, unknown>;
				watch: { deps: { onChange(): void } };
			};
			awayInternal.hosts.set("telegram", {
				name: "telegram",
				cwd,
				registered: true,
				ownerWanted: false,
				holder: `${mgr.getSessionId()}:${process.pid}:true`,
				controlReplies: "",
				notices: "",
				channels: scAway,
			});

			// (a) Daemon-tick sync() -> refreshHolder(host, false) notice-signature diff arms DAY_MS wake -> expires cleanly!
			const externalJournal = new ChannelJournal(agentDir, "telegram");
			const noticeAt1 = clockNow;
			externalJournal.update(noticeAt1, (st) => {
				st.ownerNotices = [{ key: "n-r80-l2-tick", text: "Away tick notice", at: noticeAt1 }];
			});
			wakeEntries.length = 0;
			awayHosts.sync("stamp-1");
			for (let i = 0; i < 40 && !wakeEntries.some((w) => !w.cleared && w.ms === DAY_MS); i++) {
				await new Promise((r) => setTimeout(r, 15));
			}
			const tickWake = wakeEntries.find((w) => !w.cleared && w.ms === DAY_MS);
			expect(tickWake).toBeDefined();

			clockNow = noticeAt1 + DAY_MS;
			wakeEntries.length = 0;
			tickWake!.cb();
			for (let i = 0; i < 40 && (journal.read().result.ownerNotices?.length ?? 0) > 0; i++) {
				await new Promise((r) => setTimeout(r, 15));
			}
			expect(sentLog).toHaveLength(0);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);
			expect(wakeEntries.filter((w) => !w.cleared)).toHaveLength(0);

			// (b) Watch onChange -> refreshHolder(host, true) -> handleExternalJournalChange arms DAY_MS wake -> expires cleanly!
			const noticeAt2 = clockNow;
			externalJournal.update(noticeAt2, (st) => {
				st.ownerNotices = [{ key: "n-r80-l2-watch", text: "Away watch notice", at: noticeAt2 }];
			});
			wakeEntries.length = 0;
			awayInternal.watch.deps.onChange();
			for (let i = 0; i < 40 && !wakeEntries.some((w) => !w.cleared && w.ms === DAY_MS); i++) {
				await new Promise((r) => setTimeout(r, 15));
			}
			const watchWake = wakeEntries.find((w) => !w.cleared && w.ms === DAY_MS);
			expect(watchWake).toBeDefined();

			clockNow = noticeAt2 + DAY_MS;
			wakeEntries.length = 0;
			watchWake!.cb();
			for (let i = 0; i < 40 && (journal.read().result.ownerNotices?.length ?? 0) > 0; i++) {
				await new Promise((r) => setTimeout(r, 15));
			}
			expect(sentLog).toHaveLength(0);
			expect(journal.read().result.ownerNotices ?? []).toHaveLength(0);
			expect(wakeEntries.filter((w) => !w.cleared)).toHaveLength(0);

			awayInternal.hosts.clear();
			await awayHosts.close();
			await scAway.stop();
		} finally {
			if (awayHosts) {
				(awayHosts as unknown as { hosts: Map<string, unknown> }).hosts.clear();
				await awayHosts.close().catch(() => {});
			}
			if (scAway) await scAway.stop().catch(() => {});
			for (const h of wakeHandles) clearTimeout(h);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R80 Low 3: transient release-write EIO retries exact direct (claimKey, debitAt) rollback without touching newer or ambiguous debits", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r80-l3-"));
		try {
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "bot-token-r80-l3", { mode: 0o600 });
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);
			let clockNow = 1_700_802_000_000;
			const policies = resolveChannelPolicies([
				{
					telegram: {
						mode: "explicit",
						allowedSenders: ["1001"],
						ownerSenders: ["1001"],
						ownerPushPerHour: 1,
					},
				},
			]);
			const rTg = policies.get("telegram");
			if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
			const resolvedTg = rTg.policy;
			let polls = 0;
			const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
			const sentLog: Array<{ chat: string; text: string }> = [];
			let failUnsent = true;
			prov.send = async (req) => {
				if (req.authorize && !req.authorize()) throw new ChannelAuthorizationError("telegram");
				if (failUnsent) throw new ChannelSendError("pre-wire failure", "unsent");
				sentLog.push({ chat: req.conversationKey, text: req.text });
				return undefined;
			};

			const journal = new ChannelJournal(agentDir, "telegram");
			const expectedB: ExpectedChannelHolder = { sessionId: "sess-r80-l3", pid: process.pid, gen: "gen-r80-l3" };
			let faultCount = 0;
			const pushB = new OwnerPush({
				journal: () => journal,
				provider: () => prov,
				ownerPolicy: () => resolvedTg,
				ownerChannels: () => ["telegram"],
				checkCustody: () => "held",
				serves: () => true,
				expectedHolder: () => expectedB,
				isProducerLive: (sid) => sid === expectedB.sessionId,
				onFault: () => {
					faultCount += 1;
				},
				now: () => clockNow,
				warn: () => {},
			});
			const sd1 = ownerSenderDigest("telegram", "1001", prov)!;
			journal.update(clockNow, (st) => {
				st.holder = { sessionId: expectedB.sessionId, pid: process.pid, gen: expectedB.gen };
				st.ownerConversations = [{ conversationKey: "chat-1", address: "1001", senderDigest: sd1, at: clockNow }];
				st.ownerPushes = [{ k: "push:prior-cap", at: clockNow - 10 }];
			});

			const makeView = (id: string): OwnerDraftView => ({
				id,
				classes: ["destructive.fs"],
				toolName: "bash",
				rendering: `echo ${id}`,
				origin: ownerChannelTurnOrigin({ channel: "telegram", ref: `ref-${id}` }),
				state: "pending",
				preparedAt: new Date(clockNow).toISOString(),
			});

			// #1 journal.update = planPushInState (reserves push:overflow:*); #2 = rollback release -> 1-shot EIO!
			const origUpdate = journal.update.bind(journal);
			let updateCall = 0;
			const eioSpy = vi.spyOn(journal, "update").mockImplementation((nowOrFn, fn) => {
				updateCall += 1;
				if (updateCall === 2) throw Object.assign(new Error("EIO"), { code: "EIO" });
				return origUpdate(nowOrFn, fn);
			});
			expect(
				await pushB.present(
					"telegram",
					"draft-r80-l3-1",
					presentDraft(makeView("draft-r80-l3-1"), []),
					"chat-1",
					sd1,
					true,
					expectedB,
				),
			).toBe(false);
			eioSpy.mockRestore();
			expect(faultCount).toBe(1);

			const parkedOv = journal.read().result.ownerPushes?.find((p) => p.k.startsWith("push:overflow:"));
			expect(parkedOv).toBeDefined();

			// Insert distinct newer and ambiguous debits before recovery -> retry MUST delete ONLY exact (ov.k, ov.at)!
			journal.update(clockNow, (st) => {
				st.ownerPushes = [
					...(st.ownerPushes ?? []),
					{ k: "push:distinct-newer", at: parkedOv!.at + 1 },
					{ k: "push:distinct-ambig", at: parkedOv!.at, u: "chat-1" },
				];
			});

			failUnsent = false;
			clockNow += 1_000;
			expect(
				await pushB.present(
					"telegram",
					"draft-r80-l3-2",
					presentDraft(makeView("draft-r80-l3-2"), []),
					"chat-1",
					sd1,
					true,
					expectedB,
				),
			).toBe(true);

			const pushesAfter = journal.read().result.ownerPushes ?? [];
			expect(pushesAfter.some((p) => p.k === parkedOv!.k && p.at === parkedOv!.at)).toBe(false);
			expect(pushesAfter.some((p) => p.k === "push:distinct-newer" && p.at === parkedOv!.at + 1)).toBe(true);
			expect(pushesAfter.some((p) => p.k === "push:distinct-ambig" && p.u === "chat-1")).toBe(true);
			expect(sentLog).toEqual([
				{ chat: "chat-1", text: "2 more update(s) waiting past channels.telegram.ownerPushPerHour; send status." },
			]);

			// R81 Low 4: strengthen releaseClaimInState guard checks flushed via drain() across 3 distinct cases.
			const verifyReleaseGuardOnDrain = async (variant: "newer-at" | "delivered-c" | "ambiguous-u") => {
				const subAgentDir = join(dir, `sub-${variant}`, "agent");
				mkdirSync(join(subAgentDir, "channels"), { recursive: true });
				const subJournal = new ChannelJournal(subAgentDir, "telegram");
				const subExpected: ExpectedChannelHolder = {
					sessionId: `sess-r81-l4-${variant}`,
					pid: process.pid,
					gen: `gen-r81-l4-${variant}`,
				};
				const subProv: ChannelProvider = {
					name: "telegram",
					senderIds: { assignedBy: "platform" },
					start: async () => {},
					send: async (req) => {
						if (req.authorize && !req.authorize()) throw new ChannelAuthorizationError("telegram");
						throw new ChannelSendError("pre-wire failure", "unsent");
					},
					stop: async () => {},
				};
				const subSd = ownerSenderDigest("telegram", "1001", subProv)!;
				subJournal.update(clockNow, (st) => {
					st.holder = { sessionId: subExpected.sessionId, pid: process.pid, gen: subExpected.gen };
					st.ownerConversations = [
						{ conversationKey: "chat-1", address: "1001", senderDigest: subSd, at: clockNow },
					];
					st.ownerPushes = [{ k: "push:prior-cap", at: clockNow - 10 }];
				});
				const pushSub = new OwnerPush({
					journal: () => subJournal,
					provider: () => subProv,
					ownerPolicy: () => resolvedTg,
					ownerChannels: () => ["telegram"],
					checkCustody: () => "held",
					serves: () => true,
					expectedHolder: () => subExpected,
					isProducerLive: (sid) => sid === subExpected.sessionId,
					onFault: () => {},
					now: () => clockNow,
					warn: () => {},
				});
				const origSubUpdate = subJournal.update.bind(subJournal);
				let subCalls = 0;
				const subEio = vi.spyOn(subJournal, "update").mockImplementation((nowOrFn, fn) => {
					subCalls += 1;
					if (subCalls === 2) throw Object.assign(new Error("EIO"), { code: "EIO" });
					return origSubUpdate(nowOrFn, fn);
				});
				expect(
					await pushSub.present(
						"telegram",
						`draft-r81-l4-${variant}`,
						presentDraft(makeView(`draft-r81-l4-${variant}`), []),
						"chat-1",
						subSd,
						true,
						subExpected,
					),
				).toBe(false);
				subEio.mockRestore();

				const parked = subJournal.read().result.ownerPushes?.find((p) => p.k.startsWith("push:overflow:"));
				expect(parked).toBeDefined();
				const parkedKey = parked!.k;
				const parkedDebitAt = parked!.at;
				const preservedEntry =
					variant === "newer-at"
						? { k: parkedKey, at: parkedDebitAt + 500 }
						: variant === "delivered-c"
							? { k: parkedKey, at: parkedDebitAt, c: "chat-1" }
							: { k: parkedKey, at: parkedDebitAt, u: "chat-1" };
				subJournal.update(clockNow, (st) => {
					st.ownerPushes = [...(st.ownerPushes ?? []), preservedEntry];
				});

				expect(await pushSub.drain("telegram", subExpected)).toBe(true);
				const afterDrain = subJournal.read().result.ownerPushes ?? [];
				expect(
					afterDrain.some(
						(p) => p.k === parkedKey && p.at === parkedDebitAt && p.c === undefined && p.u === undefined,
					),
				).toBe(false);
				expect(afterDrain).toContainEqual(preservedEntry);
			};

			await verifyReleaseGuardOnDrain("newer-at");
			await verifyReleaseGuardOnDrain("delivered-c");
			await verifyReleaseGuardOnDrain("ambiguous-u");
		} finally {
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R80 Low 4: refresh during timed-out start preserves suspended quarantine and restarts cleanly after late settlement", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r80-l4-"));
		vi.useFakeTimers();
		try {
			const makeCase = async (caseName: string, callRefreshWhileHung: boolean) => {
				const subDir = join(dir, caseName);
				const cwd = join(subDir, "work");
				mkdirSync(cwd, { recursive: true });
				const agentDir = join(subDir, "agent");
				mkdirSync(join(agentDir, "channels"), { recursive: true });
				writeFileSync(join(agentDir, "channels", "telegram.token"), `bot-token-${caseName}`, { mode: 0o600 });
				chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);
				const clockNow = 1_700_803_000_000;
				const policies = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
				const rTg = policies.get("telegram");
				if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
				const resolvedTg = rTg.policy;

				const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(subDir, "sess")));
				const sc = new SessionChannels({
					getAgentDir: () => agentDir,
					getSessionManager: () => mgr,
					getChannelPolicies: () => policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					now: () => clockNow,
				});
				const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
					agentDir,
					warn: () => {},
					fetch: async () => new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 }),
				})!;
				let startCalls = 0;
				let stopCalls = 0;
				let resolveHungStart!: () => void;
				prov.start = () => {
					startCalls += 1;
					if (startCalls === 1) {
						return new Promise<void>((res) => {
							resolveHungStart = res;
						});
					}
					return Promise.resolve();
				};
				prov.stop = async () => {
					stopCalls += 1;
				};

				sc.registerChannel(prov);
				sc.start();
				await vi.advanceTimersByTimeAsync(0);
				expect(startCalls).toBe(1);
				expect(sc.getStates().find((s) => s.name === "telegram")?.state).toBe("starting");

				// Trigger lifecycle timeout -> transitions to "suspended" ("its start timed out") and quarantines hung attempt.
				await vi.advanceTimersByTimeAsync(DEFAULT_GATEWAY_LIFECYCLE_TIMEOUT_MS);
				const timedOutView = sc.getStates().find((s) => s.name === "telegram");
				expect(timedOutView?.state).toBe("suspended");
				expect(timedOutView?.detail).toBe("its start timed out");

				if (callRefreshWhileHung) {
					sc.refresh();
					await vi.advanceTimersByTimeAsync(0);
					expect(sc.getStates().find((s) => s.name === "telegram")?.state).toBe("suspended");
					expect(startCalls).toBe(1);
				}

				// Late settlement of hung first start stops quarantined attempt cleanly.
				resolveHungStart();
				await vi.advanceTimersByTimeAsync(0);
				expect(stopCalls).toBe(1);

				if (callRefreshWhileHung) {
					expect(startCalls).toBe(2);
					expect(sc.getStates().find((s) => s.name === "telegram")?.state).toBe("armed");
				} else {
					expect(startCalls).toBe(1);
					expect(sc.getStates().find((s) => s.name === "telegram")?.state).toBe("suspended");
					sc.refresh();
					await vi.advanceTimersByTimeAsync(0);
					expect(startCalls).toBe(2);
					expect(sc.getStates().find((s) => s.name === "telegram")?.state).toBe("armed");
				}

				const stopPromise = sc.stop();
				await vi.advanceTimersByTimeAsync(0);
				await stopPromise;
			};

			await makeCase("refreshed-while-hung", true);
			await makeCase("non-refreshed-timeout", false);
		} finally {
			vi.useRealTimers();
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R82 Medium 1: due channel retry survives healthy-channel armWake and notice-only drain preserves work-scoped retries", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r82-m1-"));
		const wakeHandles = new Set<ReturnType<typeof setTimeout>>();
		try {
			const cwd = join(dir, "work");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "123456:tokenR82m1_0123456789abcdefghijk", {
				mode: 0o600,
			});
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);
			let clockNow = 1_700_810_000_000;
			const policies = resolveChannelPolicies([
				{
					telegram: { mode: "explicit", allowedSenders: ["1001"] },
					discord: { mode: "explicit", allowedSenders: ["d-1001"] },
				},
			]);
			const rTg = policies.get("telegram");
			if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
			const resolvedTg = rTg.policy;

			const wakeEntries: Array<{ ms: number; cb: () => void; cleared: boolean }> = [];
			const wakeMap = new Map<unknown, { ms: number; cb: () => void; cleared: boolean }>();
			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (cb, ms) => {
					const entry = { ms, cb, cleared: false };
					wakeEntries.push(entry);
					const h = setTimeout(() => {}, 60_000);
					wakeHandles.add(h);
					wakeMap.set(h, entry);
					return h as never;
				},
				clearTimeout: (handle) => {
					const entry = wakeMap.get(handle);
					if (entry) entry.cleared = true;
					wakeHandles.delete(handle as ReturnType<typeof setTimeout>);
					clearTimeout(handle as never);
				},
			};
			const deliveredTexts: string[] = [];
			const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess")));
			const sc = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async (text, opts) => {
					deliveredTexts.push(text);
					opts.onAccepted?.(true);
				},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => clockNow,
				timers: wakeTimers,
				wakeTimers,
			});
			let polls = 0;
			const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
			const healthyDiscord: ChannelProvider = {
				name: "discord",
				senderIds: { assignedBy: "platform" },
				start: async () => {},
				send: async () => {},
				stop: async () => {},
			};
			sc.registerChannel(prov);
			sc.registerChannel(healthyDiscord);
			sc.start();

			const tgJournal = new ChannelJournal(agentDir, "telegram");
			const discordJournal = new ChannelJournal(agentDir, "discord");
			const scInternal = sc as unknown as {
				journal: (ch: string) => ChannelJournal;
				routing: boolean;
				drainQueued: boolean;
				channelRetries: Map<string, { at: number; ms: number; scope: "notice" | "work" }>;
				work: () => Promise<void>;
			};
			for (
				let i = 0;
				i < 40 &&
				(!tgJournal.read().result.holder?.gen ||
					!discordJournal.read().result.holder?.gen ||
					sc.getStates().find((s) => s.name === "telegram")?.state !== "armed" ||
					sc.getStates().find((s) => s.name === "discord")?.state !== "armed" ||
					scInternal.routing ||
					scInternal.drainQueued);
				i++
			) {
				await new Promise((r) => setTimeout(r, 20));
			}

			// Sub-case A: due "work" retry survives healthy-channel armWake recompute at retry.at without dropping to DAY_MS.
			tgJournal.update(clockNow, (st) => {
				st.ownerNotices = undefined;
				st.pendingControls = undefined;
				st.pending = [
					{
						eventDigest: digest("ev-r82-m1-a"),
						conversationKey: "chat-r82-m1",
						address: "1001",
						senderId: "1001",
						senderLabel: "Alice",
						verified: true,
						kind: "message",
						text: "deliver due retry",
						receivedAt: clockNow - 10,
						admittedAt: clockNow - 10,
					},
				];
			});
			const scTgJournal = scInternal.journal("telegram");
			const origUpdate = scTgJournal.update.bind(scTgJournal);
			let injectEio = true;
			const eioSpy = vi.spyOn(scTgJournal, "update").mockImplementation((nowOrFn, fn) => {
				if (injectEio) {
					injectEio = false;
					throw Object.assign(new Error("EIO"), { code: "EIO" });
				}
				return origUpdate(nowOrFn, fn);
			});

			wakeEntries.length = 0;
			await scInternal.work();
			eioSpy.mockRestore();
			expect(scInternal.channelRetries.get("telegram")).toMatchObject({ at: clockNow + 1_000, scope: "work" });
			const initialWake = wakeEntries.find((w) => !w.cleared);
			expect(initialWake?.ms).toBe(1_000);

			// Advance to retry.at WITHOUT firing initialWake; trigger external change on healthy discord -> arms prompt 1ms wake!
			clockNow += 1_000;
			wakeEntries.length = 0;
			sc.handleExternalJournalChange(["discord"]);
			await new Promise((r) => setTimeout(r, 25));
			const dueWake = wakeEntries.find((w) => !w.cleared);
			expect(dueWake?.ms).toBe(1);

			clockNow += 1;
			wakeEntries.length = 0;
			dueWake!.cb();
			for (let i = 0; i < 40 && deliveredTexts.length < 1; i++) await new Promise((r) => setTimeout(r, 15));
			expect(deliveredTexts).toHaveLength(1);
			expect(deliveredTexts[0]).toContain("deliver due retry");
			expect(scInternal.channelRetries.get("telegram")).toBeUndefined();

			// Sub-case B: notice-only external drain at retry.at MUST NOT clear a "work" retry; work() delivers promptly.
			tgJournal.update(clockNow, (st) => {
				st.batches = [];
				st.pending = [
					{
						eventDigest: digest("ev-r82-m1-b"),
						conversationKey: "chat-r82-m1",
						address: "1001",
						senderId: "1001",
						senderLabel: "Alice",
						verified: true,
						kind: "message",
						text: "survives notice drain",
						receivedAt: clockNow - 10,
						admittedAt: clockNow - 10,
					},
				];
			});
			let injectEioB = true;
			const eioSpyB = vi.spyOn(scTgJournal, "update").mockImplementation((nowOrFn, fn) => {
				if (injectEioB) {
					injectEioB = false;
					throw Object.assign(new Error("EIO"), { code: "EIO" });
				}
				return origUpdate(nowOrFn, fn);
			});
			wakeEntries.length = 0;
			await scInternal.work();
			eioSpyB.mockRestore();
			expect(scInternal.channelRetries.get("telegram")).toMatchObject({ at: clockNow + 1_000, scope: "work" });

			clockNow += 1_000;
			wakeEntries.length = 0;
			sc.handleExternalJournalChange(["telegram"]);
			await new Promise((r) => setTimeout(r, 25));
			expect(scInternal.channelRetries.get("telegram")?.scope).toBe("work");
			const promptWake = wakeEntries.find((w) => !w.cleared);
			expect(promptWake?.ms).toBe(1);

			clockNow += 1;
			promptWake!.cb();
			for (let i = 0; i < 40 && deliveredTexts.length < 2; i++) await new Promise((r) => setTimeout(r, 15));
			expect(deliveredTexts).toHaveLength(2);
			expect(deliveredTexts[1]).toContain("survives notice drain");
			expect(scInternal.channelRetries.get("telegram")).toBeUndefined();

			await sc.stop();
		} finally {
			for (const h of wakeHandles) clearTimeout(h);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R82 Medium 2: pre-timeout start rejection after revoke, shutdown, or scheduler replacement runs compensating stop before restart", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r82-m2-"));
		vi.useFakeTimers();
		try {
			// Case A: revoke + re-admit before timeout, then reject first start -> stop runs strictly before replacement start.
			const subA = join(dir, "case-a");
			const cwdA = join(subA, "work");
			mkdirSync(cwdA, { recursive: true });
			const agentA = join(subA, "agent");
			mkdirSync(join(agentA, "channels"), { recursive: true });
			let policiesA = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
			const mgrA = SessionManager.create(cwdA, ownerSessionStorageRoots(join(subA, "sess")));
			const scA = new SessionChannels({
				getAgentDir: () => agentA,
				getSessionManager: () => mgrA,
				getChannelPolicies: () => policiesA,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => 1_700_811_000_000,
			});
			const eventsA: string[] = [];
			let startCallsA = 0;
			let stopCallsA = 0;
			let rejectFirstA!: (err: Error) => void;
			const provA: ChannelProvider = {
				name: "telegram",
				senderIds: { assignedBy: "platform" },
				start: () => {
					startCallsA += 1;
					eventsA.push(`start:${startCallsA}`);
					if (startCallsA === 1) {
						return new Promise<void>((_res, rej) => {
							rejectFirstA = rej;
						});
					}
					return Promise.resolve();
				},
				send: async () => {},
				stop: async () => {
					stopCallsA += 1;
					eventsA.push(`stop:${stopCallsA}`);
				},
			};
			scA.registerChannel(provA);
			scA.start();
			await vi.advanceTimersByTimeAsync(0);
			expect(startCallsA).toBe(1);

			// Revoke + re-enable BEFORE timeout, then reject pending first start before timeout.
			await vi.advanceTimersByTimeAsync(1_000);
			policiesA = resolveChannelPolicies([{ telegram: { mode: "ignore" } }]);
			scA.refresh();
			policiesA = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
			scA.refresh();
			rejectFirstA(new Error("pre-timeout start failure"));
			await vi.advanceTimersByTimeAsync(0);

			expect(stopCallsA).toBe(1);
			expect(startCallsA).toBe(2);
			expect(eventsA).toEqual(["start:1", "stop:1", "start:2"]);
			expect(scA.getStates().find((s) => s.name === "telegram")?.state).toBe("armed");
			const stopPromiseA = scA.stop();
			await vi.advanceTimersByTimeAsync(0);
			await stopPromiseA;

			// Case B: SessionChannels shutdown before timeout rejection still awaits compensating stop().
			const subB = join(dir, "case-b");
			const cwdB = join(subB, "work");
			mkdirSync(cwdB, { recursive: true });
			const agentB = join(subB, "agent");
			mkdirSync(join(agentB, "channels"), { recursive: true });
			const policiesB = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
			const mgrB = SessionManager.create(cwdB, ownerSessionStorageRoots(join(subB, "sess")));
			const scB = new SessionChannels({
				getAgentDir: () => agentB,
				getSessionManager: () => mgrB,
				getChannelPolicies: () => policiesB,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => 1_700_811_100_000,
			});
			let stopCallsB = 0;
			let rejectFirstB!: (err: Error) => void;
			scB.registerChannel({
				name: "telegram",
				senderIds: { assignedBy: "platform" },
				start: () =>
					new Promise<void>((_res, rej) => {
						rejectFirstB = rej;
					}),
				send: async () => {},
				stop: async () => {
					stopCallsB += 1;
				},
			});
			scB.start();
			await vi.advanceTimersByTimeAsync(0);
			const stopPromiseB = scB.stop();
			rejectFirstB(new Error("abort before timeout"));
			await vi.advanceTimersByTimeAsync(0);
			await stopPromiseB;
			expect(stopCallsB).toBe(1);

			// Case C: GatewayRegistry registerScheduler replacement before timeout rejection stops old scheduler before starting new one.
			const registry = new GatewayRegistry();
			const schedEvents: string[] = [];
			let sched1StopCalls = 0;
			let sched2StartCalls = 0;
			let rejectSched1!: (err: Error) => void;
			const sched1: JobSchedulerProvider = {
				name: "cron",
				schedule: () => {},
				start: () => {
					schedEvents.push("sched1:start");
					return new Promise<void>((_res, rej) => {
						rejectSched1 = rej;
					});
				},
				stop: async () => {
					sched1StopCalls += 1;
					schedEvents.push("sched1:stop");
				},
			};
			const sched2: JobSchedulerProvider = {
				name: "cron",
				schedule: () => {},
				start: async () => {
					sched2StartCalls += 1;
					schedEvents.push("sched2:start");
				},
				stop: async () => {},
			};
			registry.registerScheduler(sched1);
			const regStart = registry.start(() => {});
			await vi.advanceTimersByTimeAsync(0);
			registry.registerScheduler(sched2);
			rejectSched1(new Error("sched1 pre-timeout reject"));
			await vi.advanceTimersByTimeAsync(0);
			await regStart;
			expect(sched1StopCalls).toBe(1);
			expect(sched2StartCalls).toBe(1);
			expect(schedEvents).toEqual(["sched1:start", "sched2:start", "sched1:stop"]);
			const regStop = registry.stop();
			await vi.advanceTimersByTimeAsync(0);
			await regStop;
		} finally {
			vi.useRealTimers();
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R82 Medium 3: retired inbound callbacks are fenced during timeout quarantine and across same-name provider replacement", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r82-m3-"));
		vi.useFakeTimers();
		try {
			// Case A: inbound emitted by quarantined timed-out provider is rejected/ignored with 0 journal admissions.
			const subA = join(dir, "case-a");
			const cwdA = join(subA, "work");
			mkdirSync(cwdA, { recursive: true });
			const agentA = join(subA, "agent");
			mkdirSync(join(agentA, "channels"), { recursive: true });
			const policiesA = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
			const mgrA = SessionManager.create(cwdA, ownerSessionStorageRoots(join(subA, "sess")));
			const scA = new SessionChannels({
				getAgentDir: () => agentA,
				getSessionManager: () => mgrA,
				getChannelPolicies: () => policiesA,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => 1_700_812_000_000,
			});
			let inboundA!: ChannelInboundHandler;
			let resolveHungA!: () => void;
			scA.registerChannel({
				name: "telegram",
				senderIds: { assignedBy: "platform" },
				start: (onInbound) => {
					inboundA = onInbound;
					return new Promise<void>((res) => {
						resolveHungA = res;
					});
				},
				send: async () => {},
				stop: async () => {},
			});
			scA.start();
			await vi.advanceTimersByTimeAsync(DEFAULT_GATEWAY_LIFECYCLE_TIMEOUT_MS);
			expect(scA.getStates().find((s) => s.name === "telegram")?.state).toBe("suspended");

			await expect(
				inboundA({
					conversationKey: "chat-q",
					text: "quarantined inbound",
					eventId: "ev-r82-m3-q",
					sender: { id: "1001", label: "Alice", verified: true },
					address: "1001",
					kind: "message",
				}),
			).rejects.toThrow(/not serving this provider attempt/i);
			const jA = new ChannelJournal(agentA, "telegram").read().result;
			expect(jA.pending).toHaveLength(0);
			expect(jA.seen).toHaveLength(0);
			expect(jA.held).toHaveLength(0);
			expect(jA.heldTotal).toBe(0);
			expect(jA.ignoredTotal).toBe(0);

			resolveHungA();
			const stopA = scA.stop();
			await vi.advanceTimersByTimeAsync(0);
			await stopA;

			// Case B: same-name provider replacement fences old inbound while old stop is pending; new provider admits cleanly.
			const subB = join(dir, "case-b");
			const cwdB = join(subB, "work");
			mkdirSync(cwdB, { recursive: true });
			const agentB = join(subB, "agent");
			mkdirSync(join(agentB, "channels"), { recursive: true });
			const policiesB = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
			const mgrB = SessionManager.create(cwdB, ownerSessionStorageRoots(join(subB, "sess")));
			const scB = new SessionChannels({
				getAgentDir: () => agentB,
				getSessionManager: () => mgrB,
				getChannelPolicies: () => policiesB,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => 1_700_812_100_000,
			});
			let inbound1!: ChannelInboundHandler;
			let resolveStop1!: () => void;
			const prov1: ChannelProvider = {
				name: "telegram",
				senderIds: { assignedBy: "platform" },
				start: async (onInbound) => {
					inbound1 = onInbound;
				},
				send: async () => {},
				stop: () =>
					new Promise<void>((res) => {
						resolveStop1 = res;
					}),
			};
			let inbound2!: ChannelInboundHandler;
			let resolveStart2!: () => void;
			const prov2: ChannelProvider = {
				name: "telegram",
				senderIds: { assignedBy: "platform" },
				start: (onInbound) => {
					inbound2 = onInbound;
					return new Promise<void>((res) => {
						resolveStart2 = res;
					});
				},
				send: async () => {},
				stop: async () => {},
			};
			scB.registerChannel(prov1);
			scB.start();
			await vi.advanceTimersByTimeAsync(0);
			expect(scB.getStates().find((s) => s.name === "telegram")?.state).toBe("armed");

			// Replace prov1 while prov1.stop() stays pending AND prov2.start() is active!
			scB.registerChannel(prov2);
			await vi.advanceTimersByTimeAsync(0);

			await expect(
				inbound1({
					conversationKey: "chat-r1",
					text: "stale prov1 pending stop",
					eventId: "ev-r82-m3-stale-1",
					sender: { id: "1001", label: "Alice", verified: true },
					address: "1001",
					kind: "message",
				}),
			).rejects.toThrow(/not serving this provider attempt/i);
			// Live prov2 inbound during current active start admits cleanly!
			await inbound2({
				conversationKey: "chat-r2",
				text: "live prov2 during start",
				eventId: "ev-r82-m3-live-2",
				sender: { id: "1001", label: "Alice", verified: true },
				address: "1001",
				kind: "message",
			});
			resolveStart2();
			resolveStop1();
			await vi.advanceTimersByTimeAsync(0);
			await expect(
				inbound1({
					conversationKey: "chat-r1",
					text: "stale prov1 post stop",
					eventId: "ev-r82-m3-stale-2",
					sender: { id: "1001", label: "Alice", verified: true },
					address: "1001",
					kind: "message",
				}),
			).rejects.toThrow(/not serving this provider attempt/i);

			const jB = new ChannelJournal(agentB, "telegram").read().result;
			expect(jB.pending.map((p) => p.text)).toEqual(["live prov2 during start"]);
			expect(jB.seen.map((s) => s.d)).toEqual([digest("ev-r82-m3-live-2")]);

			const stopB = scB.stop();
			await vi.advanceTimersByTimeAsync(0);
			await stopB;
		} finally {
			vi.useRealTimers();
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R82 Low 4: backed-off parked control recovery skips healthy wakeups until deadline while stop() flushes ungated", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r82-l4-"));
		const wakeHandles = new Set<ReturnType<typeof setTimeout>>();
		try {
			const cwd = join(dir, "work");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "123456:tokenR82l4_0123456789abcdefghijk", {
				mode: 0o600,
			});
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);
			let clockNow = 1_700_813_000_000;
			const policies = resolveChannelPolicies([
				{
					telegram: { mode: "explicit", allowedSenders: ["1001"] },
					discord: { mode: "explicit", allowedSenders: ["d-1001"] },
				},
			]);
			const rTg = policies.get("telegram");
			if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
			const resolvedTg = rTg.policy;

			const wakeEntries: Array<{ ms: number; cb: () => void; cleared: boolean }> = [];
			const wakeMap = new Map<unknown, { ms: number; cb: () => void; cleared: boolean }>();
			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (cb, ms) => {
					const entry = { ms, cb, cleared: false };
					wakeEntries.push(entry);
					const h = setTimeout(() => {}, 60_000);
					wakeHandles.add(h);
					wakeMap.set(h, entry);
					return h as never;
				},
				clearTimeout: (handle) => {
					const entry = wakeMap.get(handle);
					if (entry) entry.cleared = true;
					wakeHandles.delete(handle as ReturnType<typeof setTimeout>);
					clearTimeout(handle as never);
				},
			};
			const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess")));
			const sc = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => clockNow,
				timers: wakeTimers,
				wakeTimers,
			});
			let polls = 0;
			const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
			const healthyDiscord: ChannelProvider = {
				name: "discord",
				senderIds: { assignedBy: "platform" },
				start: async () => {},
				send: async () => {},
				stop: async () => {},
			};
			sc.registerChannel(prov);
			sc.registerChannel(healthyDiscord);
			sc.start();

			const tgJournal = new ChannelJournal(agentDir, "telegram");
			const discordJournal = new ChannelJournal(agentDir, "discord");
			const scInternal = sc as unknown as {
				journal: (ch: string) => ChannelJournal;
				routing: boolean;
				drainQueued: boolean;
				pendingControlRollbacks: Map<string, PendingControlRollback>;
				channelRetries: Map<string, { at: number; ms: number; scope: "notice" | "work" }>;
				work: () => Promise<void>;
			};
			for (
				let i = 0;
				i < 40 &&
				(!tgJournal.read().result.holder?.gen ||
					!discordJournal.read().result.holder?.gen ||
					sc.getStates().find((s) => s.name === "telegram")?.state !== "armed" ||
					sc.getStates().find((s) => s.name === "discord")?.state !== "armed" ||
					scInternal.routing ||
					scInternal.drainQueued);
				i++
			) {
				await new Promise((r) => setTimeout(r, 20));
			}

			const scTgJournal = scInternal.journal("telegram");
			const origUpdate = scTgJournal.update.bind(scTgJournal);
			let tgUpdateAttempts = 0;
			let failTg = true;
			const tgFaultSpy = vi.spyOn(scTgJournal, "update").mockImplementation((nowOrFn, fn) => {
				tgUpdateAttempts += 1;
				if (failTg) throw Object.assign(new Error("EIO"), { code: "EIO" });
				return origUpdate(nowOrFn, fn);
			});

			const rb1: PendingControlRollback = {
				channel: "telegram",
				eventDigest: "d-r82-l4-1",
				claimSendingAt: clockNow,
				mode: "unsent",
				settledNow: clockNow,
			};
			scInternal.pendingControlRollbacks.set(controlRollbackKey(rb1), rb1);

			wakeEntries.length = 0;
			await scInternal.work();
			expect(tgUpdateAttempts).toBe(1);
			expect(scInternal.pendingControlRollbacks.size).toBe(1);
			expect(scInternal.channelRetries.get("telegram")).toMatchObject({ at: clockNow + 1_000, scope: "work" });
			const wake1 = wakeEntries.find((w) => !w.cleared);
			expect(wake1?.ms).toBe(1_000);

			// Add healthy discord 500ms notice -> discord expires cleanly at +500ms with 0 extra telegram write attempts!
			discordJournal.update(clockNow, (st) => {
				st.ownerNotices = [
					{ key: "n-r82-l4-discord", text: "Discord 500ms expiry", at: clockNow - (DAY_MS - 500) },
				];
			});
			wakeEntries.length = 0;
			sc.handleExternalJournalChange(["discord"]);
			await new Promise((r) => setTimeout(r, 25));
			const wakeSoon = wakeEntries.find((w) => !w.cleared);
			expect(wakeSoon?.ms).toBe(500);
			expect(tgUpdateAttempts).toBe(1);

			clockNow += 500;
			wakeEntries.length = 0;
			wakeSoon!.cb();
			for (let i = 0; i < 40 && (discordJournal.read().result.ownerNotices?.length ?? 0) > 0; i++) {
				await new Promise((r) => setTimeout(r, 15));
			}
			expect(discordJournal.read().result.ownerNotices ?? []).toHaveLength(0);
			expect(tgUpdateAttempts).toBe(1);
			expect(scInternal.pendingControlRollbacks.size).toBe(1);
			const wakeRemain = wakeEntries.find((w) => !w.cleared);
			expect(wakeRemain?.ms).toBe(500);

			// Clear fault and advance to telegram's 1_000ms retry deadline -> parked recovery flushes cleanly!
			failTg = false;
			clockNow += 500;
			wakeRemain!.cb();
			for (let i = 0; i < 40 && scInternal.pendingControlRollbacks.size > 0; i++) {
				await new Promise((r) => setTimeout(r, 15));
			}
			expect(scInternal.pendingControlRollbacks.size).toBe(0);
			expect(tgUpdateAttempts).toBe(2);

			// Shutdown sc.stop() (activeWork = false) flushes recovery even while telegram is currently backed off!
			const sdTg = ownerSenderDigest("telegram", "1001", prov)!;
			tgJournal.update(clockNow, (st) => {
				st.pendingControls = [
					{
						event: {
							eventId: "ev-r83-l5",
							conversationKey: "chat-1",
							address: "1001",
							senderId: "1001",
							senderLabel: "Owner",
							verified: true,
							kind: "message",
							text: "/stop",
							receivedAt: clockNow - 10,
						},
						eventDigest: "d-r82-l4-2",
						senderDigest: sdTg,
						control: { kind: "stop" },
						admittedAt: clockNow - 10,
						decisionReply: "Stopped.",
						replyState: "sending",
						replySendingAt: clockNow,
					},
				];
			});
			failTg = true;
			const rb2: PendingControlRollback = {
				channel: "telegram",
				eventDigest: "d-r82-l4-2",
				claimSendingAt: clockNow,
				mode: "unsent",
				settledNow: clockNow,
			};
			scInternal.pendingControlRollbacks.set(controlRollbackKey(rb2), rb2);
			await scInternal.work();
			expect(tgUpdateAttempts).toBe(3);
			expect(scInternal.channelRetries.get("telegram")?.at).toBe(clockNow + 1_000);
			expect(scInternal.pendingControlRollbacks.size).toBe(1);

			failTg = false;
			tgFaultSpy.mockRestore();
			let stopUpdateCalls = 0;
			const stopUpdateSpy = vi.spyOn(scTgJournal, "update").mockImplementation((nowOrFn, fn) => {
				stopUpdateCalls += 1;
				return origUpdate(nowOrFn, fn);
			});
			await sc.stop();
			stopUpdateSpy.mockRestore();
			expect(scInternal.pendingControlRollbacks.size).toBe(0);
			expect(stopUpdateCalls).toBeGreaterThanOrEqual(1);
			const settledCtrl = tgJournal.read().result.pendingControls?.find((c) => c.eventDigest === "d-r82-l4-2");
			expect(settledCtrl).toMatchObject({
				replyState: "pending",
				replyAttempts: 1,
				replyRetryAt: clockNow + 15_000,
			});
			expect(settledCtrl?.replySendingAt).toBeUndefined();
			expect(loadPersistedControlRecovery(agentDir, "telegram")).toBeUndefined();
		} finally {
			for (const h of wakeHandles) clearTimeout(h);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R83 Medium 1: idle unheld channel with failed park and failed first reclaim retains retry wake and persists on recovery", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r83-m1-"));
		const wakeHandles = new Set<ReturnType<typeof setTimeout>>();
		try {
			const cwd = join(dir, "work");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "123456:tokenR83m1_0123456789abcdefghijk", {
				mode: 0o600,
			});
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);
			let clockNow = 1_700_820_000_000;
			let policiesR83m1 = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
			const rTg = policiesR83m1.get("telegram");
			if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
			const resolvedTg = rTg.policy;

			const wakeEntries: Array<{ ms: number; cb: () => void; cleared: boolean }> = [];
			const wakeMap = new Map<unknown, { ms: number; cb: () => void; cleared: boolean }>();
			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (cb, ms) => {
					const entry = { ms, cb, cleared: false };
					wakeEntries.push(entry);
					const h = setTimeout(() => {}, 60_000);
					wakeHandles.add(h);
					wakeMap.set(h, entry);
					return h as never;
				},
				clearTimeout: (handle) => {
					const entry = wakeMap.get(handle);
					if (entry) entry.cleared = true;
					wakeHandles.delete(handle as ReturnType<typeof setTimeout>);
					clearTimeout(handle as never);
				},
			};
			const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess")));
			const sc = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr,
				getChannelPolicies: () => policiesR83m1,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => clockNow,
				timers: wakeTimers,
				wakeTimers,
			});
			let polls = 0;
			const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
			sc.registerChannel(prov);
			sc.start();

			const tgJournal = new ChannelJournal(agentDir, "telegram");
			const scInternal = sc as unknown as {
				runtimes: Map<string, { holding: boolean; draining?: boolean }>;
				routing: boolean;
				drainQueued: boolean;
				wake: { at: number; handle: unknown } | undefined;
				workRetryAt: number | undefined;
				pendingDecisionReplies: Map<string, PendingDecisionReply>;
				channelRetries: Map<string, { at: number; ms: number; scope: "notice" | "work" }>;
				parkRecovery: (rollback?: PendingControlRollback, reply?: PendingDecisionReply) => void;
				work: () => Promise<void>;
			};
			for (
				let i = 0;
				i < 40 &&
				(!tgJournal.read().result.holder?.gen ||
					sc.getStates().find((s) => s.name === "telegram")?.state !== "armed" ||
					scInternal.routing ||
					scInternal.drainQueued);
				i++
			) {
				await new Promise((r) => setTimeout(r, 20));
			}

			// Release custody cleanly so both runtime.holding and runtime.draining become false.
			policiesR83m1 = resolveChannelPolicies([{ telegram: { mode: "ignore" } }]);
			sc.refresh();
			await scInternal.work();
			for (
				let i = 0;
				i < 40 && (scInternal.routing || scInternal.drainQueued || scInternal.runtimes.get("telegram")?.draining);
				i++
			) {
				await new Promise((r) => setTimeout(r, 15));
			}
			const rt = scInternal.runtimes.get("telegram");
			expect(rt?.holding).toBe(false);
			expect(rt?.draining).toBe(false);

			// Inject sidecar write EIO during late parkRecovery AND during two unheld reclaim passes.
			const origWriteAtomic = controlRecoveryFs.writeFileAtomicSync;
			let failSidecar = true;
			const sidecarSpy = vi.spyOn(controlRecoveryFs, "writeFileAtomicSync").mockImplementation((...args) => {
				if (failSidecar) throw Object.assign(new Error("EIO sidecar"), { code: "EIO" });
				return origWriteAtomic(...args);
			});

			const reply: PendingDecisionReply = {
				channel: "telegram",
				eventDigest: "d-r83-m1",
				sessionId: mgr.getSessionId(),
				replyText: "Recovered after park+reclaim failure",
			};
			wakeEntries.length = 0;
			scInternal.parkRecovery(undefined, reply);
			expect(scInternal.workRetryAt).toBe(clockNow + 1_000);
			expect(scInternal.wake).toBeDefined();
			expect(scInternal.wake?.at).toBe(clockNow + 1_000);
			const retryWake1 = wakeEntries.find((w) => !w.cleared);
			expect(retryWake1?.ms).toBe(1_000);

			// Advance to first retry.at while sidecar STILL fails -> reclaimUnheldControlRecovery records channel retry (1_000ms) and retains wake.
			clockNow += 1_000;
			wakeEntries.length = 0;
			retryWake1!.cb();
			for (let i = 0; i < 40 && (scInternal.routing || !wakeEntries.some((w) => !w.cleared)); i++) {
				await new Promise((r) => setTimeout(r, 15));
			}
			expect(scInternal.channelRetries.get("telegram")).toMatchObject({
				at: clockNow + 1_000,
				ms: 2_000,
				scope: "work",
			});
			expect(scInternal.wake).toBeDefined();
			expect(scInternal.wake?.at).toBe(clockNow + 1_000);
			const retryWake2 = wakeEntries.find((w) => !w.cleared);
			expect(retryWake2?.ms).toBe(1_000);

			// Advance to second retry.at while sidecar STILL fails -> backs off to 2_000ms and retains wake.
			clockNow += 1_000;
			wakeEntries.length = 0;
			retryWake2!.cb();
			for (let i = 0; i < 40 && (scInternal.routing || !wakeEntries.some((w) => !w.cleared)); i++) {
				await new Promise((r) => setTimeout(r, 15));
			}
			expect(scInternal.channelRetries.get("telegram")).toMatchObject({
				at: clockNow + 2_000,
				ms: 4_000,
				scope: "work",
			});
			expect(scInternal.wake).toBeDefined();
			expect(scInternal.wake?.at).toBe(clockNow + 2_000);
			const retryWake3 = wakeEntries.find((w) => !w.cleared);
			expect(retryWake3?.ms).toBe(2_000);

			// Restore sidecar storage, advance to retry.at, and fire recorded wake -> persists cleanly with 0 active wakes.
			failSidecar = false;
			sidecarSpy.mockRestore();
			clockNow += 2_000;
			wakeEntries.length = 0;
			retryWake3!.cb();
			for (let i = 0; i < 40 && (scInternal.routing || scInternal.pendingDecisionReplies.size > 0); i++) {
				await new Promise((r) => setTimeout(r, 15));
			}
			expect(scInternal.pendingDecisionReplies.size).toBe(0);
			expect(scInternal.channelRetries.size).toBe(0);
			expect(scInternal.wake).toBeUndefined();
			expect(wakeEntries.filter((w) => !w.cleared)).toHaveLength(0);
			const persisted = loadPersistedControlRecovery(agentDir, "telegram");
			expect(persisted?.replies.get("telegram:d-r83-m1")?.replyText).toBe("Recovered after park+reclaim failure");

			await sc.stop();
		} finally {
			takeOrphanedControlRecovery(join(dir, "agent"));
			for (const h of wakeHandles) clearTimeout(h);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R83 Medium 2: Slack Socket Mode leaves envelope unacknowledged on rejected retired inbound and Link swallows rejection", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r83-m2-"));
		const linkServer = createServer();
		try {
			// Part A: SlackChannelProviderSocket Mode leaves stale envelope unacknowledged while socket stays OPEN.
			const slackAgentDir = join(dir, "slack-agent");
			mkdirSync(join(slackAgentDir, "channels"), { recursive: true });
			writeFileSync(join(slackAgentDir, "channels", "slack.app-token"), "xapp-1-A12345678901234567890", {
				mode: 0o600,
			});
			writeFileSync(join(slackAgentDir, "channels", "slack.bot-token"), "xoxb-12345678901234567890", {
				mode: 0o600,
			});
			const sentFrames: string[] = [];
			const listeners = new Map<string, Set<(ev: { readonly data?: unknown }) => void>>();
			class MockWebSocket {
				readyState = 1;
				addEventListener(type: string, fn: (ev: { readonly data?: unknown }) => void): void {
					const set = listeners.get(type) ?? new Set();
					set.add(fn);
					listeners.set(type, set);
				}
				removeEventListener(type: string, fn: (ev: { readonly data?: unknown }) => void): void {
					listeners.get(type)?.delete(fn);
				}
				send(payload: string): void {
					sentFrames.push(payload);
				}
				close(): void {
					this.readyState = 3;
				}
			}
			const emitSocketMessage = (data: unknown) => {
				for (const fn of listeners.get("message") ?? []) fn({ data: JSON.stringify(data) });
			};

			const slackProv = new SlackChannelProvider({
				agentDir: slackAgentDir,
				fetch: async () =>
					new Response(JSON.stringify({ ok: true, url: "wss://slack.invalid/socket" }), {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
				webSocket: MockWebSocket as unknown as typeof globalThis.WebSocket,
			});
			const origSlackStop = slackProv.stop.bind(slackProv);
			let releaseSlackStop!: () => void;
			let holdStop = false;
			slackProv.stop = async () => {
				if (holdStop) {
					await new Promise<void>((res) => {
						releaseSlackStop = res;
					});
				}
				return origSlackStop();
			};

			const slackRegistry = new GatewayRegistry({ admitChannel: (name) => name === "slack" });
			const admittedSlack: string[] = [];
			slackRegistry.registerChannel(slackProv);
			await slackRegistry.start(async (_ch, msg) => {
				admittedSlack.push(msg.text);
			});
			await new Promise((r) => setTimeout(r, 20));
			emitSocketMessage({ type: "hello" });

			emitSocketMessage({
				envelope_id: "env-live",
				type: "events_api",
				payload: {
					type: "event_callback",
					event_id: "EvLive1",
					team_id: "T1",
					event: {
						type: "message",
						channel_type: "im",
						user: "U1002",
						channel: "D1002",
						text: "hello slack",
						ts: "1700000000.000100",
					},
				},
			});
			for (let i = 0; i < 40 && sentFrames.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
			expect(admittedSlack).toEqual(["hello slack"]);
			expect(sentFrames).toEqual([JSON.stringify({ envelope_id: "env-live" })]);

			// Unregister slack while stop hangs (socket stays readyState === 1) -> stale envelope MUST reject & NOT ack!
			holdStop = true;
			const unregPromise = slackRegistry.unregisterChannel("slack");
			emitSocketMessage({
				envelope_id: "env-stale",
				type: "events_api",
				payload: {
					type: "event_callback",
					event_id: "EvStale2",
					team_id: "T1",
					event: {
						type: "message",
						channel_type: "im",
						user: "U1002",
						channel: "D1002",
						text: "stale slack",
						ts: "1700000001.000100",
					},
				},
			});
			await new Promise((r) => setTimeout(r, 30));
			expect(admittedSlack).toEqual(["hello slack"]);
			expect(sentFrames).toEqual([JSON.stringify({ envelope_id: "env-live" })]);

			releaseSlackStop();
			await unregPromise;
			await slackRegistry.stop();

			// Part B: LinkChannelProvider swallows rejected retired onInbound without unhandledRejection.
			const hubDir = join(dir, "hub");
			const peerDir = join(dir, "peer");
			mkdirSync(hubDir, { recursive: true });
			mkdirSync(peerDir, { recursive: true });
			await new Promise<void>((res) => linkServer.listen(0, "127.0.0.1", () => res()));
			const port = (linkServer.address() as AddressInfo).port;
			const hubId = renameIdentity(hubDir, "r83-hub");
			const peerId = renameIdentity(peerDir, "r83-peer");
			const inviteToken = inviteHubMachine(hubDir, hubId.name, peerId.name);
			if (!inviteToken || !enrollJoin(peerDir, `127.0.0.1:${port}`, inviteToken)) {
				throw new Error("failed to enroll link join");
			}

			const unhandled: unknown[] = [];
			const onUnhandled = (reason: unknown) => unhandled.push(reason);
			process.on("unhandledRejection", onUnhandled);
			try {
				const linkProv = new LinkChannelProvider({ agentDir: peerDir });
				const linkRegistry = new GatewayRegistry({ admitChannel: (name) => name === "link" });
				linkRegistry.registerChannel(linkProv);
				await linkRegistry.start(async () => {});
				const clients = (
					linkProv as unknown as {
						clients: Map<string, { events: LinkClientEvents }>;
					}
				).clients;
				const client = clients.get(`127.0.0.1:${port}`);
				expect(client).toBeDefined();

				// Unregister link so onInbound returns a rejected promise, then fire LinkClient message event.
				await linkRegistry.unregisterChannel("link");
				client!.events.message("hub-id-1", "r83-hub", "msg-stale-link", "stale link payload");
				await new Promise((r) => setTimeout(r, 30));
				expect(unhandled).toHaveLength(0);
				await linkRegistry.stop();
			} finally {
				process.off("unhandledRejection", onUnhandled);
			}
		} finally {
			await new Promise<void>((res) => linkServer.close(() => res())).catch(() => {});
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R83 Low 3: failed early stop after timeout still triggers compensating stop on late start rejection before replacement", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r83-l3-"));
		vi.useFakeTimers();
		try {
			const cwd = join(dir, "work");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			let currentPolicies = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
			const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess")));
			const sc = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr,
				getChannelPolicies: () => currentPolicies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => 1_700_821_000_000,
			});

			const events: string[] = [];
			let startCalls = 0;
			let stopCalls = 0;
			let rejectHungStart!: (err: Error) => void;
			sc.registerChannel({
				name: "telegram",
				senderIds: { assignedBy: "platform" },
				start: () => {
					startCalls += 1;
					events.push(`start:${startCalls}`);
					if (startCalls === 1) {
						return new Promise<void>((_res, rej) => {
							rejectHungStart = rej;
						});
					}
					return Promise.resolve();
				},
				send: async () => {},
				stop: async () => {
					stopCalls += 1;
					if (stopCalls === 1) {
						events.push("stop:1:reject");
						throw new Error("early stop failed");
					}
					events.push(`stop:${stopCalls}:ok`);
				},
			});

			sc.start();
			await vi.advanceTimersByTimeAsync(0);
			await vi.advanceTimersByTimeAsync(DEFAULT_GATEWAY_LIFECYCLE_TIMEOUT_MS);
			expect(sc.getStates().find((s) => s.name === "telegram")?.state).toBe("suspended");

			// Revoke triggers early stop #1 which rejects -> stopSucceeded remains unset.
			currentPolicies = resolveChannelPolicies([{ telegram: { mode: "ignore" } }]);
			sc.refresh();
			await vi.advanceTimersByTimeAsync(0);
			expect(stopCalls).toBe(1);

			// Re-admit queues replacement, then reject late first start -> compensating stop #2 runs BEFORE start #2!
			currentPolicies = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
			sc.refresh();
			await vi.advanceTimersByTimeAsync(0);
			expect(startCalls).toBe(1);

			rejectHungStart(new Error("late hung rejection"));
			await vi.advanceTimersByTimeAsync(0);

			expect(stopCalls).toBe(2);
			expect(startCalls).toBe(2);
			expect(events).toEqual(["start:1", "stop:1:reject", "stop:2:ok", "start:2"]);
			expect(sc.getStates().find((s) => s.name === "telegram")?.state).toBe("armed");

			const stopPromise = sc.stop();
			await vi.advanceTimersByTimeAsync(0);
			await stopPromise;
		} finally {
			vi.useRealTimers();
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R84 Low 1: compensating stop still runs when start rejects while pending or timed-out early stop subsequently rejects", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r84-l1-"));
		vi.useFakeTimers();
		try {
			for (const scenario of ["overlapping-reject", "timed-out-stop-reject"] as const) {
				const cwd = join(dir, scenario, "work");
				mkdirSync(cwd, { recursive: true });
				const agentDir = join(dir, scenario, "agent");
				mkdirSync(join(agentDir, "channels"), { recursive: true });
				let currentPolicies = resolveChannelPolicies([
					{ telegram: { mode: "explicit", allowedSenders: ["1001"] } },
				]);
				const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, scenario, "sess")));
				const sc = new SessionChannels({
					getAgentDir: () => agentDir,
					getSessionManager: () => mgr,
					getChannelPolicies: () => currentPolicies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					now: () => 1_700_823_000_000,
				});

				const events: string[] = [];
				let startCalls = 0;
				let stopCalls = 0;
				let rejectHungStart!: (err: Error) => void;
				let rejectPendingStop!: (err: Error) => void;
				sc.registerChannel({
					name: "telegram",
					senderIds: { assignedBy: "platform" },
					start: () => {
						startCalls += 1;
						events.push(`start:${startCalls}`);
						if (startCalls === 1) {
							return new Promise<void>((_res, rej) => {
								rejectHungStart = rej;
							});
						}
						return Promise.resolve();
					},
					send: async () => {},
					stop: () => {
						stopCalls += 1;
						if (stopCalls === 1) {
							return new Promise<void>((_res, rej) => {
								rejectPendingStop = rej;
							});
						}
						events.push(`stop:${stopCalls}:ok`);
						return Promise.resolve();
					},
				});

				sc.start();
				await vi.advanceTimersByTimeAsync(0);
				await vi.advanceTimersByTimeAsync(DEFAULT_GATEWAY_LIFECYCLE_TIMEOUT_MS);
				expect(sc.getStates().find((s) => s.name === "telegram")?.state).toBe("suspended");

				// Revoke starts early stop #1 and leaves it pending; re-admit queues replacement start #2.
				currentPolicies = resolveChannelPolicies([{ telegram: { mode: "ignore" } }]);
				sc.refresh();
				await vi.advanceTimersByTimeAsync(0);
				expect(stopCalls).toBe(1);

				currentPolicies = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
				sc.refresh();
				await vi.advanceTimersByTimeAsync(0);
				expect(startCalls).toBe(1);

				// Reject start #1 while early stop #1 is still unresolved -> marks compensating stop needed.
				rejectHungStart(new Error(`late hung rejection (${scenario})`));
				await vi.advanceTimersByTimeAsync(0);
				expect(stopCalls).toBe(1);
				expect(startCalls).toBe(1);

				if (scenario === "timed-out-stop-reject") {
					// Hang early stop #1 past its lifecycle timeout before its raw settlement rejects.
					await vi.advanceTimersByTimeAsync(DEFAULT_GATEWAY_LIFECYCLE_TIMEOUT_MS);
					expect(stopCalls).toBe(1);
					expect(startCalls).toBe(1);
				}

				// Raw settlement rejection of early stop #1 triggers compensating stop #2 BEFORE start #2 launches.
				events.push("stop:1:reject");
				rejectPendingStop(new Error(`early stop failed (${scenario})`));
				await vi.advanceTimersByTimeAsync(0);

				expect(stopCalls).toBe(2);
				expect(startCalls).toBe(2);
				expect(events).toEqual(["start:1", "stop:1:reject", "stop:2:ok", "start:2"]);
				expect(sc.getStates().find((s) => s.name === "telegram")?.state).toBe("armed");

				const stopPromise = sc.stop();
				await vi.advanceTimersByTimeAsync(0);
				await stopPromise;
			}
		} finally {
			vi.useRealTimers();
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R85 Low 1: deferred start fulfilling while deferred successful early stop is pending still runs compensating stop before replacement", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r85-l1-"));
		vi.useFakeTimers();
		try {
			const cwd = join(dir, "work");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			let currentPolicies = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
			const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess")));
			const sc = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr,
				getChannelPolicies: () => currentPolicies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => 1_700_826_000_000,
			});

			const events: string[] = [];
			const activeListeners = new Set<string>();
			let startCalls = 0;
			let stopCalls = 0;
			let resolveHungStart!: () => void;
			let resolvePendingStop1!: () => void;
			sc.registerChannel({
				name: "telegram",
				senderIds: { assignedBy: "platform" },
				start: () => {
					startCalls += 1;
					const tag = `start:${startCalls}`;
					events.push(`${tag}:call`);
					if (startCalls === 1) {
						return new Promise<void>((res) => {
							resolveHungStart = () => {
								activeListeners.add(tag);
								events.push(`${tag}:fulfilled`);
								res();
							};
						});
					}
					activeListeners.add(tag);
					events.push(`${tag}:fulfilled`);
					return Promise.resolve();
				},
				send: async () => {},
				stop: () => {
					stopCalls += 1;
					const callIdx = stopCalls;
					// Snapshot only listeners active at stop() entry (mimics async provider shutdown).
					const capturedAtEntry = [...activeListeners];
					events.push(`stop:${callIdx}:enter(${capturedAtEntry.join(",")})`);
					if (callIdx === 1) {
						return new Promise<void>((res) => {
							resolvePendingStop1 = () => {
								for (const tag of capturedAtEntry) activeListeners.delete(tag);
								events.push("stop:1:resolve");
								res();
							};
						});
					}
					for (const tag of capturedAtEntry) activeListeners.delete(tag);
					events.push(`stop:${callIdx}:ok`);
					return Promise.resolve();
				},
			});

			sc.start();
			await vi.advanceTimersByTimeAsync(0);
			await vi.advanceTimersByTimeAsync(DEFAULT_GATEWAY_LIFECYCLE_TIMEOUT_MS);
			expect(sc.getStates().find((s) => s.name === "telegram")?.state).toBe("suspended");

			// Revoke launches early stop #1 (snapshot is empty) and leaves it pending; re-admit queues start #2.
			currentPolicies = resolveChannelPolicies([{ telegram: { mode: "ignore" } }]);
			sc.refresh();
			await vi.advanceTimersByTimeAsync(0);
			expect(stopCalls).toBe(1);

			currentPolicies = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
			sc.refresh();
			await vi.advanceTimersByTimeAsync(0);
			expect(startCalls).toBe(1);

			// Old start #1 acquires "start:1" and fulfills WHILE stop #1 is still pending -> marks followupStop="always".
			resolveHungStart();
			await vi.advanceTimersByTimeAsync(0);
			expect(activeListeners.has("start:1")).toBe(true);
			expect(stopCalls).toBe(1);
			expect(startCalls).toBe(1);

			// Resolving stop #1 succeeds without closing "start:1", so compensating stop #2 MUST run before start #2!
			resolvePendingStop1();
			await vi.advanceTimersByTimeAsync(0);

			expect(stopCalls).toBe(2);
			expect(startCalls).toBe(2);
			expect(events).toEqual([
				"start:1:call",
				"stop:1:enter()",
				"start:1:fulfilled",
				"stop:1:resolve",
				"stop:2:enter(start:1)",
				"stop:2:ok",
				"start:2:call",
				"start:2:fulfilled",
			]);
			expect([...activeListeners]).toEqual(["start:2"]);
			expect(sc.getStates().find((s) => s.name === "telegram")?.state).toBe("armed");

			const stopPromise = sc.stop();
			await vi.advanceTimersByTimeAsync(0);
			await stopPromise;
		} finally {
			vi.useRealTimers();
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R86 Low 1: timed-out start acquiring listener right before rejecting still runs compensating stop when early stop is pending or already fulfilled", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r86-l1-"));
		vi.useFakeTimers();
		try {
			for (const scenario of ["overlapping-pending-stop", "already-fulfilled-stop"] as const) {
				const cwd = join(dir, scenario, "work");
				mkdirSync(cwd, { recursive: true });
				const agentDir = join(dir, scenario, "agent");
				mkdirSync(join(agentDir, "channels"), { recursive: true });
				let currentPolicies = resolveChannelPolicies([
					{ telegram: { mode: "explicit", allowedSenders: ["1001"] } },
				]);
				const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, scenario, "sess")));
				const sc = new SessionChannels({
					getAgentDir: () => agentDir,
					getSessionManager: () => mgr,
					getChannelPolicies: () => currentPolicies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					now: () => 1_700_828_000_000,
				});

				const events: string[] = [];
				const activeListeners = new Set<string>();
				let startCalls = 0;
				let stopCalls = 0;
				let rejectHungStart!: (err: Error) => void;
				let resolvePendingStop1!: () => void;
				sc.registerChannel({
					name: "telegram",
					senderIds: { assignedBy: "platform" },
					start: () => {
						startCalls += 1;
						const tag = `start:${startCalls}`;
						events.push(`${tag}:call`);
						if (startCalls === 1) {
							return new Promise<void>((_res, rej) => {
								rejectHungStart = (err) => {
									activeListeners.add(tag);
									events.push(`${tag}:acquired-then-reject`);
									rej(err);
								};
							});
						}
						activeListeners.add(tag);
						events.push(`${tag}:fulfilled`);
						return Promise.resolve();
					},
					send: async () => {},
					stop: () => {
						stopCalls += 1;
						const callIdx = stopCalls;
						const capturedAtEntry = [...activeListeners];
						events.push(`stop:${callIdx}:enter(${capturedAtEntry.join(",")})`);
						if (callIdx === 1 && scenario === "overlapping-pending-stop") {
							return new Promise<void>((res) => {
								resolvePendingStop1 = () => {
									for (const tag of capturedAtEntry) activeListeners.delete(tag);
									events.push("stop:1:resolve");
									res();
								};
							});
						}
						for (const tag of capturedAtEntry) activeListeners.delete(tag);
						events.push(`stop:${callIdx}:ok`);
						return Promise.resolve();
					},
				});

				sc.start();
				await vi.advanceTimersByTimeAsync(0);
				await vi.advanceTimersByTimeAsync(DEFAULT_GATEWAY_LIFECYCLE_TIMEOUT_MS);
				expect(sc.getStates().find((s) => s.name === "telegram")?.state).toBe("suspended");

				// Revoke starts early stop #1 (snapshots {}).
				currentPolicies = resolveChannelPolicies([{ telegram: { mode: "ignore" } }]);
				sc.refresh();
				await vi.advanceTimersByTimeAsync(0);
				expect(stopCalls).toBe(1);

				// Re-admit queues start #2 while stop #1 is pending (Case A) or already fulfilled (Case B).
				currentPolicies = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
				sc.refresh();
				await vi.advanceTimersByTimeAsync(0);
				expect(startCalls).toBe(1);

				// Late hung start #1 partially acquires listener "start:1" right before rejecting.
				rejectHungStart(new Error(`late partial acquire then reject (${scenario})`));
				await vi.advanceTimersByTimeAsync(0);

				if (scenario === "overlapping-pending-stop") {
					expect(activeListeners.has("start:1")).toBe(true);
					expect(stopCalls).toBe(1);
					expect(startCalls).toBe(1);
					resolvePendingStop1();
					await vi.advanceTimersByTimeAsync(0);
				}

				expect(stopCalls).toBe(2);
				expect(startCalls).toBe(2);
				expect([...activeListeners]).toEqual(["start:2"]);
				expect(sc.getStates().find((s) => s.name === "telegram")?.state).toBe("armed");
				const stop2Idx = events.indexOf("stop:2:enter(start:1)");
				const start2Idx = events.indexOf("start:2:call");
				expect(stop2Idx).toBeGreaterThan(-1);
				expect(start2Idx).toBeGreaterThan(stop2Idx);

				const stopPromise = sc.stop();
				await vi.advanceTimersByTimeAsync(0);
				await stopPromise;
			}
		} finally {
			vi.useRealTimers();
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R83 Low 4: mid-pass rollback failure retains consumed reply sidecar retirement without replaying committed reply", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r83-l4-"));
		const wakeHandles = new Set<ReturnType<typeof setTimeout>>();
		try {
			const cwd = join(dir, "work");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "123456:tokenR83l4_0123456789abcdefghijk", {
				mode: 0o600,
			});
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);
			let clockNow = 1_700_822_000_000;
			const policies = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
			const rTg = policies.get("telegram");
			if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
			const resolvedTg = rTg.policy;

			const wakeEntries: Array<{ ms: number; cb: () => void; cleared: boolean }> = [];
			const wakeMap = new Map<unknown, { ms: number; cb: () => void; cleared: boolean }>();
			const wakeTimers: TimerPort = {
				now: () => clockNow,
				setTimeout: (cb, ms) => {
					const entry = { ms, cb, cleared: false };
					wakeEntries.push(entry);
					const h = setTimeout(() => {}, 60_000);
					wakeHandles.add(h);
					wakeMap.set(h, entry);
					return h as never;
				},
				clearTimeout: (handle) => {
					const entry = wakeMap.get(handle);
					if (entry) entry.cleared = true;
					wakeHandles.delete(handle as ReturnType<typeof setTimeout>);
					clearTimeout(handle as never);
				},
			};
			const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess")));
			const sc = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => clockNow,
				timers: wakeTimers,
				wakeTimers,
			});
			let polls = 0;
			const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
			sc.registerChannel(prov);
			sc.start();

			const tgJournal = new ChannelJournal(agentDir, "telegram");
			const scInternal = sc as unknown as {
				journal: (ch: string) => ChannelJournal;
				routing: boolean;
				drainQueued: boolean;
				channelRetries: Map<string, { at: number; ms: number; scope: "notice" | "work" }>;
				work: () => Promise<void>;
			};
			for (
				let i = 0;
				i < 40 &&
				(!tgJournal.read().result.holder?.gen ||
					sc.getStates().find((s) => s.name === "telegram")?.state !== "armed" ||
					scInternal.routing ||
					scInternal.drainQueued);
				i++
			) {
				await new Promise((r) => setTimeout(r, 20));
			}

			// Seed both controls in journal + persist both reply and rollback into channels/recovery/telegram.json.
			const sdTg = ownerSenderDigest("telegram", "1001", prov)!;
			tgJournal.update(clockNow, (st) => {
				st.pendingControls = [
					{
						event: {
							eventId: "ev-r83-l4-reply",
							conversationKey: "chat-1",
							address: "1001",
							senderId: "1001",
							senderLabel: "Owner",
							verified: true,
							kind: "message",
							text: "approve",
							receivedAt: clockNow - 20,
						},
						eventDigest: "d-r83-l4-reply",
						senderDigest: sdTg,
						control: { kind: "approve", draftId: "draft-1" },
						admittedAt: clockNow - 20,
					},
					{
						event: {
							eventId: "ev-r83-l4-rb",
							conversationKey: "chat-1",
							address: "1001",
							senderId: "1001",
							senderLabel: "Owner",
							verified: true,
							kind: "message",
							text: "/stop",
							receivedAt: clockNow - 10,
						},
						eventDigest: "d-r83-l4-rb",
						senderDigest: sdTg,
						control: { kind: "stop" },
						admittedAt: clockNow - 10,
						decisionReply: "Prior reply",
						replyState: "sending",
						replySendingAt: clockNow,
					},
				];
			});
			const rb: PendingControlRollback = {
				channel: "telegram",
				eventDigest: "d-r83-l4-rb",
				claimSendingAt: clockNow,
				mode: "unsent",
				settledNow: clockNow,
			};
			const reply: PendingDecisionReply = {
				channel: "telegram",
				eventDigest: "d-r83-l4-reply",
				sessionId: mgr.getSessionId(),
				replyText: "Committed decision reply",
			};
			expect(
				persistControlRecovery(
					agentDir,
					new Map([[controlRollbackKey(rb), rb]]),
					new Map([["telegram:d-r83-l4-reply", reply]]),
					() => {},
				).size,
			).toBe(0);

			// Inject EIO ONLY on the rollback write after the reply commit succeeds in the same pass.
			const scTgJournal = scInternal.journal("telegram");
			const origUpdate = scTgJournal.update.bind(scTgJournal);
			let replyUpdates = 0;
			let rollbackSuccessUpdates = 0;
			let failRollback = true;
			const spyUpdate = vi.spyOn(scTgJournal, "update").mockImplementation((nowOrFn, fn) => {
				const stack = new Error().stack ?? "";
				if (stack.includes("flushPendingDecisionReplies")) {
					replyUpdates += 1;
				} else if (stack.includes("flushPendingControlRollbacks")) {
					if (failRollback) throw Object.assign(new Error("EIO rollback"), { code: "EIO" });
					rollbackSuccessUpdates += 1;
				}
				return origUpdate(nowOrFn, fn);
			});

			wakeEntries.length = 0;
			await scInternal.work();
			expect(replyUpdates).toBe(1);
			expect(rollbackSuccessUpdates).toBe(0);
			expect(scInternal.channelRetries.get("telegram")).toMatchObject({ at: clockNow + 1_000, scope: "work" });
			// Sidecar still exists on disk because retirement was skipped after rollback put telegram in backoff!
			expect(loadPersistedControlRecovery(agentDir, "telegram")?.replies.size).toBe(1);

			// Advance to retry.at, clear fault, and run next work() -> committed reply is NOT replayed; sidecar unlinks!
			failRollback = false;
			clockNow += 1_000;
			await scInternal.work();
			spyUpdate.mockRestore();

			expect(replyUpdates).toBe(1);
			expect(rollbackSuccessUpdates).toBe(1);
			expect(loadPersistedControlRecovery(agentDir, "telegram")).toBeUndefined();
			const afterState = tgJournal.read().result;
			expect(afterState.pendingControls?.find((c) => c.eventDigest === "d-r83-l4-reply")?.decisionReply).toBe(
				"Committed decision reply",
			);
			expect(afterState.pendingControls?.find((c) => c.eventDigest === "d-r83-l4-rb")).toMatchObject({
				replyState: "pending",
				replyAttempts: 1,
			});

			await sc.stop();
		} finally {
			takeOrphanedControlRecovery(join(dir, "agent"));
			for (const h of wakeHandles) clearTimeout(h);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R84 Low 2: sibling work pass stays isolated before A backoff deadline and shutdown retirement failure hands off cleanly", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r84-l2-"));
		const wakeHandles = new Set<ReturnType<typeof setTimeout>>();
		const makeTestTimers = (
			nowRef: () => number,
			entries: Array<{ ms: number; cb: () => void; cleared: boolean }>,
		): TimerPort => {
			const map = new Map<unknown, { ms: number; cb: () => void; cleared: boolean }>();
			return {
				now: nowRef,
				setTimeout: (cb, ms) => {
					const entry = { ms, cb, cleared: false };
					entries.push(entry);
					const h = setTimeout(() => {}, 60_000);
					wakeHandles.add(h);
					map.set(h, entry);
					return h as never;
				},
				clearTimeout: (handle) => {
					const entry = map.get(handle);
					if (entry) entry.cleared = true;
					wakeHandles.delete(handle as ReturnType<typeof setTimeout>);
					clearTimeout(handle as never);
				},
			};
		};
		const makePollingTg = (agentDir: string, resolvedTg: Parameters<typeof createBuiltInChannelProvider>[1]) => {
			let polls = 0;
			return createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
		};
		const waitArmed = async (
			sc: SessionChannels,
			tgJournal: ChannelJournal,
			scInternal: { routing: boolean; drainQueued: boolean },
		) => {
			for (
				let i = 0;
				i < 40 &&
				(!tgJournal.read().result.holder?.gen ||
					sc.getStates().find((s) => s.name === "telegram")?.state !== "armed" ||
					scInternal.routing ||
					scInternal.drainQueued);
				i++
			) {
				await new Promise((r) => setTimeout(r, 20));
			}
		};

		try {
			// Subcase A: sibling Session B work() before Session A backoff deadline does not read/write/retire A's sidecar bucket.
			{
				const subDir = join(dir, "sub-a");
				const cwd = join(subDir, "work");
				mkdirSync(cwd, { recursive: true });
				const agentDir = join(subDir, "agent");
				mkdirSync(join(agentDir, "channels"), { recursive: true });
				writeFileSync(join(agentDir, "channels", "telegram.token"), "123456:tokenR84l2a_0123456789abcdefghijk", {
					mode: 0o600,
				});
				chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);

				let clockNow = 1_700_824_000_000;
				const policies = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
				const rTg = policies.get("telegram");
				if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
				const resolvedTg = rTg.policy;

				const wakeEntriesA: Array<{ ms: number; cb: () => void; cleared: boolean }> = [];
				const wakeEntriesB: Array<{ ms: number; cb: () => void; cleared: boolean }> = [];
				const mgrA = SessionManager.create(cwd, ownerSessionStorageRoots(join(subDir, "sessA")));
				const mgrB = SessionManager.create(cwd, ownerSessionStorageRoots(join(subDir, "sessB")));
				const mkSc = (mgr: SessionManager, timers: TimerPort) =>
					new SessionChannels({
						getAgentDir: () => agentDir,
						getSessionManager: () => mgr,
						getChannelPolicies: () => policies,
						subscribeSettings: () => () => {},
						subscribeForegroundActivity: () => () => {},
						isForegroundBusy: () => false,
						sendUserMessage: async () => {},
						observeNotice: () => true,
						warn: () => {},
						isDisposed: () => false,
						servesChannels: () => true,
						isEmergencyStopEngaged: () => false,
						now: () => clockNow,
						timers,
						wakeTimers: timers,
					});

				const scA = mkSc(
					mgrA,
					makeTestTimers(() => clockNow, wakeEntriesA),
				);
				const provA = makePollingTg(agentDir, resolvedTg);
				scA.registerChannel(provA);
				scA.start();

				const tgJournal = new ChannelJournal(agentDir, "telegram");
				type InternalSc = {
					journal: (ch: string) => ChannelJournal;
					routing: boolean;
					drainQueued: boolean;
					wake: { at: number; handle: unknown } | undefined;
					channelRetries: Map<string, { at: number; ms: number; scope: "notice" | "work" }>;
					work: () => Promise<void>;
				};
				const scAInt = scA as unknown as InternalSc;
				await waitArmed(scA, tgJournal, scAInt);

				const scB = mkSc(
					mgrB,
					makeTestTimers(() => clockNow, wakeEntriesB),
				);
				scB.registerChannel(makePollingTg(agentDir, resolvedTg));
				scB.start();
				const scBInt = scB as unknown as InternalSc;
				for (let i = 0; i < 40 && (scBInt.routing || scBInt.drainQueued); i++) {
					await new Promise((r) => setTimeout(r, 15));
				}

				const sdTg = ownerSenderDigest("telegram", "1001", provA)!;
				tgJournal.update(clockNow, (st) => {
					st.pendingControls = [
						{
							event: {
								eventId: "ev-r84-l2a-reply",
								conversationKey: "chat-1",
								address: "1001",
								senderId: "1001",
								senderLabel: "Owner",
								verified: true,
								kind: "message",
								text: "approve",
								receivedAt: clockNow - 20,
							},
							eventDigest: "d-r84-l2a-reply",
							senderDigest: sdTg,
							control: { kind: "approve", draftId: "draft-1" },
							admittedAt: clockNow - 20,
						},
						{
							event: {
								eventId: "ev-r84-l2a-rb",
								conversationKey: "chat-1",
								address: "1001",
								senderId: "1001",
								senderLabel: "Owner",
								verified: true,
								kind: "message",
								text: "/stop",
								receivedAt: clockNow - 10,
							},
							eventDigest: "d-r84-l2a-rb",
							senderDigest: sdTg,
							control: { kind: "stop" },
							admittedAt: clockNow - 10,
							decisionReply: "Prior reply",
							replyState: "sending",
							replySendingAt: clockNow,
						},
					];
				});
				const rb: PendingControlRollback = {
					channel: "telegram",
					eventDigest: "d-r84-l2a-rb",
					claimSendingAt: clockNow,
					mode: "unsent",
					settledNow: clockNow,
				};
				const reply: PendingDecisionReply = {
					channel: "telegram",
					eventDigest: "d-r84-l2a-reply",
					sessionId: mgrA.getSessionId(),
					replyText: "Committed reply sub-a",
				};
				expect(
					persistControlRecovery(
						agentDir,
						new Map([[controlRollbackKey(rb), rb]]),
						new Map([["telegram:d-r84-l2a-reply", reply]]),
						() => {},
					).size,
				).toBe(0);

				const scATgJournal = scAInt.journal("telegram");
				const origUpdate = scATgJournal.update.bind(scATgJournal);
				let replyUpdates = 0;
				let rollbackSuccessUpdates = 0;
				let failRollback = true;
				const spyUpdate = vi.spyOn(scATgJournal, "update").mockImplementation((nowOrFn, fn) => {
					const stack = new Error().stack ?? "";
					if (stack.includes("flushPendingDecisionReplies")) {
						replyUpdates += 1;
					} else if (stack.includes("flushPendingControlRollbacks")) {
						if (failRollback) throw Object.assign(new Error("EIO rollback sub-a"), { code: "EIO" });
						rollbackSuccessUpdates += 1;
					}
					return origUpdate(nowOrFn, fn);
				});

				await scAInt.work();
				expect(replyUpdates).toBe(1);
				expect(rollbackSuccessUpdates).toBe(0);
				expect(scAInt.channelRetries.get("telegram")).toMatchObject({ at: clockNow + 1_000, scope: "work" });
				expect(loadPersistedControlRecovery(agentDir, "telegram")?.replies.size).toBe(1);

				// Before Session A's 1_000ms deadline, Sibling B runs work() -> 0 sidecar reads/writes/unlinks & 0 retries on B!
				const origReadText = controlRecoveryFs.readText;
				const origWriteAtomic = controlRecoveryFs.writeFileAtomicSync;
				const origUnlink = controlRecoveryFs.unlinkSync;
				let sidecarReadAttempts = 0;
				let sidecarWriteAttempts = 0;
				let sidecarUnlinkAttempts = 0;
				const readSpy = vi.spyOn(controlRecoveryFs, "readText").mockImplementation((file, maxBytes, label) => {
					if (file.endsWith("telegram.json")) sidecarReadAttempts += 1;
					return origReadText(file, maxBytes, label);
				});
				const writeSpy = vi.spyOn(controlRecoveryFs, "writeFileAtomicSync").mockImplementation((file, content) => {
					if (file.endsWith("telegram.json")) sidecarWriteAttempts += 1;
					return origWriteAtomic(file, content);
				});
				const unlinkSpy = vi.spyOn(controlRecoveryFs, "unlinkSync").mockImplementation((file) => {
					if (String(file).endsWith("telegram.json")) sidecarUnlinkAttempts += 1;
					return origUnlink(file);
				});

				clockNow += 500;
				await scBInt.work();
				readSpy.mockRestore();
				writeSpy.mockRestore();
				unlinkSpy.mockRestore();

				expect(sidecarReadAttempts).toBe(0);
				expect(sidecarWriteAttempts).toBe(0);
				expect(sidecarUnlinkAttempts).toBe(0);
				expect(scBInt.channelRetries.size).toBe(0);
				expect(loadPersistedControlRecovery(agentDir, "telegram")?.replies.size).toBe(1);

				// Advance to A's 1_000ms deadline with fault cleared -> A retires cleanly without replaying committed reply.
				failRollback = false;
				clockNow += 500;
				await scAInt.work();
				spyUpdate.mockRestore();

				expect(replyUpdates).toBe(1);
				expect(rollbackSuccessUpdates).toBe(1);
				expect(loadPersistedControlRecovery(agentDir, "telegram")).toBeUndefined();

				await scB.stop();
				await scA.stop();
				takeOrphanedControlRecovery(agentDir);
			}

			// Subcase B: shutdown sidecar unlink failure during scA.stop() hands off unretired bucket so scB adopts cleanly without replay.
			{
				const subDir = join(dir, "sub-b");
				const cwd = join(subDir, "work");
				mkdirSync(cwd, { recursive: true });
				const agentDir = join(subDir, "agent");
				mkdirSync(join(agentDir, "channels"), { recursive: true });
				writeFileSync(join(agentDir, "channels", "telegram.token"), "123456:tokenR84l2b_0123456789abcdefghijk", {
					mode: 0o600,
				});
				chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);

				const clockNow = 1_700_825_000_000;
				const policies = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
				const rTg = policies.get("telegram");
				if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
				const resolvedTg = rTg.policy;

				const wakeEntriesA: Array<{ ms: number; cb: () => void; cleared: boolean }> = [];
				const wakeEntriesB: Array<{ ms: number; cb: () => void; cleared: boolean }> = [];
				const mgrA = SessionManager.create(cwd, ownerSessionStorageRoots(join(subDir, "sessA")));
				const mgrB = SessionManager.create(cwd, ownerSessionStorageRoots(join(subDir, "sessB")));
				const mkSc = (mgr: SessionManager, timers: TimerPort) =>
					new SessionChannels({
						getAgentDir: () => agentDir,
						getSessionManager: () => mgr,
						getChannelPolicies: () => policies,
						subscribeSettings: () => () => {},
						subscribeForegroundActivity: () => () => {},
						isForegroundBusy: () => false,
						sendUserMessage: async () => {},
						observeNotice: () => true,
						warn: () => {},
						isDisposed: () => false,
						servesChannels: () => true,
						isEmergencyStopEngaged: () => false,
						now: () => clockNow,
						timers,
						wakeTimers: timers,
					});

				const scA = mkSc(
					mgrA,
					makeTestTimers(() => clockNow, wakeEntriesA),
				);
				const provA = makePollingTg(agentDir, resolvedTg);
				scA.registerChannel(provA);
				scA.start();

				const tgJournal = new ChannelJournal(agentDir, "telegram");
				type InternalSc = {
					journal: (ch: string) => ChannelJournal;
					routing: boolean;
					drainQueued: boolean;
					wake: { at: number; handle: unknown } | undefined;
					work: () => Promise<void>;
				};
				const scAInt = scA as unknown as InternalSc;
				await waitArmed(scA, tgJournal, scAInt);

				const sdTg = ownerSenderDigest("telegram", "1001", provA)!;
				tgJournal.update(clockNow, (st) => {
					st.pendingControls = [
						{
							event: {
								eventId: "ev-r84-l2b-reply",
								conversationKey: "chat-1",
								address: "1001",
								senderId: "1001",
								senderLabel: "Owner",
								verified: true,
								kind: "message",
								text: "approve",
								receivedAt: clockNow - 20,
							},
							eventDigest: "d-r84-l2b-reply",
							senderDigest: sdTg,
							control: { kind: "approve", draftId: "draft-1" },
							admittedAt: clockNow - 20,
						},
					];
				});
				const reply: PendingDecisionReply = {
					channel: "telegram",
					eventDigest: "d-r84-l2b-reply",
					sessionId: mgrA.getSessionId(),
					replyText: "Committed reply sub-b",
				};
				expect(
					persistControlRecovery(agentDir, new Map(), new Map([["telegram:d-r84-l2b-reply", reply]]), () => {})
						.size,
				).toBe(0);

				let replyUpdates = 0;
				const scATgJournal = scAInt.journal("telegram");
				const origUpdateA = scATgJournal.update.bind(scATgJournal);
				const spyUpdateA = vi.spyOn(scATgJournal, "update").mockImplementation((nowOrFn, fn) => {
					if ((new Error().stack ?? "").includes("flushPendingDecisionReplies")) replyUpdates += 1;
					return origUpdateA(nowOrFn, fn);
				});

				// Stage reply directly on scA without running active work() yet, then fail sidecar unlink during scA.stop().
				scA.adoptPendingControlRecovery({
					rollbacks: new Map(),
					replies: new Map([["telegram:d-r84-l2b-reply", reply]]),
				});
				const origUnlink = controlRecoveryFs.unlinkSync;
				let unlinkAttemptCount = 0;
				const unlinkSpy = vi.spyOn(controlRecoveryFs, "unlinkSync").mockImplementation((file) => {
					if (String(file).endsWith("telegram.json")) {
						unlinkAttemptCount += 1;
						throw Object.assign(new Error("EIO unlink on stop"), { code: "EIO" });
					}
					return origUnlink(file);
				});
				await scA.stop();
				unlinkSpy.mockRestore();
				spyUpdateA.mockRestore();

				expect(unlinkAttemptCount).toBeGreaterThanOrEqual(1);

				expect(replyUpdates).toBe(1);
				// Sidecar still exists on disk because stop() unlink failed, and reply was committed in journal.
				expect(loadPersistedControlRecovery(agentDir, "telegram")?.replies.size).toBe(1);
				expect(
					tgJournal.read().result.pendingControls?.find((c) => c.eventDigest === "d-r84-l2b-reply")?.decisionReply,
				).toBe("Committed reply sub-b");

				// Session B takes over on same agentDir -> adopts unretired bucket without replaying committed reply, unlinks sidecar, leaves 0 wakes.
				const scB = mkSc(
					mgrB,
					makeTestTimers(() => clockNow, wakeEntriesB),
				);
				const scBInt = scB as unknown as InternalSc;
				const scBTgJournal = scBInt.journal("telegram");
				const origUpdateB = scBTgJournal.update.bind(scBTgJournal);
				const spyUpdateB = vi.spyOn(scBTgJournal, "update").mockImplementation((nowOrFn, fn) => {
					if ((new Error().stack ?? "").includes("flushPendingDecisionReplies")) replyUpdates += 1;
					return origUpdateB(nowOrFn, fn);
				});

				scB.registerChannel(makePollingTg(agentDir, resolvedTg));
				scB.start();
				await waitArmed(scB, tgJournal, scBInt);
				await scBInt.work();
				spyUpdateB.mockRestore();

				expect(replyUpdates).toBe(1);
				expect(loadPersistedControlRecovery(agentDir, "telegram")).toBeUndefined();
				expect(scBInt.wake).toBeUndefined();
				expect(wakeEntriesB.filter((w) => !w.cleared)).toHaveLength(0);

				await scB.stop();
				takeOrphanedControlRecovery(agentDir);
			}
		} finally {
			takeOrphanedControlRecovery(join(dir, "sub-a", "agent"));
			takeOrphanedControlRecovery(join(dir, "sub-b", "agent"));
			for (const h of wakeHandles) clearTimeout(h);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R85 Low 2: foreground preemption overlap prunes already-settled reply on handoff without redundant journal update while preserving distinct recovery", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r85-l2-"));
		const wakeHandles = new Set<ReturnType<typeof setTimeout>>();
		const makeTimers = (
			nowRef: () => number,
			entries: Array<{ ms: number; cb: () => void; cleared: boolean }>,
		): TimerPort => {
			const map = new Map<unknown, { ms: number; cb: () => void; cleared: boolean }>();
			return {
				now: nowRef,
				setTimeout: (cb, ms) => {
					const entry = { ms, cb, cleared: false };
					entries.push(entry);
					const h = setTimeout(() => {}, 60_000);
					wakeHandles.add(h);
					map.set(h, entry);
					return h as never;
				},
				clearTimeout: (handle) => {
					const entry = map.get(handle);
					if (entry) entry.cleared = true;
					wakeHandles.delete(handle as ReturnType<typeof setTimeout>);
					clearTimeout(handle as never);
				},
			};
		};
		const makePollingTg = (agentDir: string, resolvedTg: Parameters<typeof createBuiltInChannelProvider>[1]) => {
			let polls = 0;
			return createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
		};

		try {
			const cwd = join(dir, "work");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "123456:tokenR85l2_0123456789abcdefghijk", {
				mode: 0o600,
			});
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);

			const clockNow = 1_700_827_000_000;
			const policies = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
			const rTg = policies.get("telegram");
			if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
			const resolvedTg = rTg.policy;

			const wakeEntriesA: Array<{ ms: number; cb: () => void; cleared: boolean }> = [];
			const wakeEntriesB: Array<{ ms: number; cb: () => void; cleared: boolean }> = [];
			const mgrA = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sessA")));
			const mgrB = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sessB")));

			const scA = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgrA,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				away: {
					capReason: () => undefined,
					isShuttingDown: () => false,
					settleClosed: () => {},
					hasUnmeteredQuota: () => false,
				} as never,
				now: () => clockNow,
				timers: makeTimers(() => clockNow, wakeEntriesA),
				wakeTimers: makeTimers(() => clockNow, wakeEntriesA),
			});
			const provA = makePollingTg(agentDir, resolvedTg);
			scA.registerChannel(provA);
			scA.start();

			const tgJournal = new ChannelJournal(agentDir, "telegram");
			type InternalSc = {
				journal: (ch: string) => ChannelJournal;
				routing: boolean;
				drainQueued: boolean;
				pendingDecisionReplies: Map<string, PendingDecisionReply>;
				pendingControlRollbacks: Map<string, PendingControlRollback>;
				work: () => Promise<void>;
			};
			const scAInt = scA as unknown as InternalSc;
			for (
				let i = 0;
				i < 40 &&
				(!tgJournal.read().result.holder?.gen ||
					scA.getStates().find((s) => s.name === "telegram")?.state !== "armed" ||
					scAInt.routing ||
					scAInt.drainQueued);
				i++
			) {
				await new Promise((r) => setTimeout(r, 20));
			}

			// Seed settled reply + rollback (triggers deferred sidecar retirement on A) AND distinct control on B.
			const sdTg = ownerSenderDigest("telegram", "1001", provA)!;
			tgJournal.update(clockNow, (st) => {
				st.pendingControls = [
					{
						event: {
							eventId: "ev-r85-l2-settled",
							conversationKey: "chat-1",
							address: "1001",
							senderId: "1001",
							senderLabel: "Owner",
							verified: true,
							kind: "message",
							text: "approve",
							receivedAt: clockNow - 30,
						},
						eventDigest: "d-r85-l2-settled",
						senderDigest: sdTg,
						control: { kind: "approve", draftId: "draft-1" },
						admittedAt: clockNow - 30,
					},
					{
						event: {
							eventId: "ev-r85-l2-distinct",
							conversationKey: "chat-1",
							address: "1001",
							senderId: "1001",
							senderLabel: "Owner",
							verified: true,
							kind: "message",
							text: "approve 2",
							receivedAt: clockNow - 20,
						},
						eventDigest: "d-r85-l2-distinct",
						senderDigest: sdTg,
						control: { kind: "approve", draftId: "draft-2" },
						admittedAt: clockNow - 20,
					},
					{
						event: {
							eventId: "ev-r85-l2-rb",
							conversationKey: "chat-1",
							address: "1001",
							senderId: "1001",
							senderLabel: "Owner",
							verified: true,
							kind: "message",
							text: "/stop",
							receivedAt: clockNow - 10,
						},
						eventDigest: "d-r85-l2-rb",
						senderDigest: sdTg,
						control: { kind: "stop" },
						admittedAt: clockNow - 10,
						decisionReply: "Prior reply",
						replyState: "sending",
						replySendingAt: clockNow,
					},
				];
			});
			const rb: PendingControlRollback = {
				channel: "telegram",
				eventDigest: "d-r85-l2-rb",
				claimSendingAt: clockNow,
				mode: "unsent",
				settledNow: clockNow,
			};
			const settledReply: PendingDecisionReply = {
				channel: "telegram",
				eventDigest: "d-r85-l2-settled",
				sessionId: mgrA.getSessionId(),
				replyText: "Committed reply on A",
			};
			const distinctReply: PendingDecisionReply = {
				channel: "telegram",
				eventDigest: "d-r85-l2-distinct",
				sessionId: mgrB.getSessionId(),
				replyText: "Distinct reply on B",
			};
			expect(
				persistControlRecovery(
					agentDir,
					new Map([[controlRollbackKey(rb), rb]]),
					new Map([["telegram:d-r85-l2-settled", settledReply]]),
					() => {},
				).size,
			).toBe(0);

			// Away A commits settledReply but fails rb -> settledReply stays in A's sessionSidecarRetirements.
			const scATgJournal = scAInt.journal("telegram");
			const origUpdateA = scATgJournal.update.bind(scATgJournal);
			let replyUpdatesA = 0;
			const spyUpdateA = vi.spyOn(scATgJournal, "update").mockImplementation((nowOrFn, fn) => {
				const stack = new Error().stack ?? "";
				if (stack.includes("flushPendingDecisionReplies")) {
					replyUpdatesA += 1;
				} else if (stack.includes("flushPendingControlRollbacks")) {
					throw Object.assign(new Error("EIO rollback defer retirement"), { code: "EIO" });
				}
				return origUpdateA(nowOrFn, fn);
			});
			await scAInt.work();
			spyUpdateA.mockRestore();
			expect(replyUpdatesA).toBe(1);
			expect(loadPersistedControlRecovery(agentDir, "telegram")?.replies.size).toBe(1);

			// Foreground B starts -> synchronously preempts A (writes holder) & loads sidecar into B's pendingDecisionReplies BEFORE A notices!
			const timersB = makeTimers(() => clockNow, wakeEntriesB);
			const scB = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgrB,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => clockNow,
				timers: timersB,
				wakeTimers: timersB,
			});
			const scBInt = scB as unknown as InternalSc;
			const scBTgJournal = scBInt.journal("telegram");
			const origUpdateB = scBTgJournal.update.bind(scBTgJournal);
			let replyUpdatesB = 0;
			let rollbackUpdatesB = 0;
			const spyUpdateB = vi.spyOn(scBTgJournal, "update").mockImplementation((nowOrFn, fn) => {
				const stack = new Error().stack ?? "";
				if (stack.includes("flushPendingDecisionReplies")) replyUpdatesB += 1;
				else if (stack.includes("flushPendingControlRollbacks")) rollbackUpdatesB += 1;
				return origUpdateB(nowOrFn, fn);
			});

			scB.registerChannel(makePollingTg(agentDir, resolvedTg));
			scB.start();

			// Synchronously after scB.start() (before microtasks), B owns the journal AND loaded settledReply + rb from sidecar.
			expect(tgJournal.read().result.holder?.sessionId).toBe(mgrB.getSessionId());
			expect(scBInt.pendingDecisionReplies.has("telegram:d-r85-l2-settled")).toBe(true);
			expect(scBInt.pendingControlRollbacks.size).toBe(1);

			// Stage distinctReply in B's pendingDecisionReplies too, then let A detect lost hold & hand off its retirement to B!
			scB.adoptPendingControlRecovery({
				rollbacks: new Map(),
				replies: new Map([["telegram:d-r85-l2-distinct", distinctReply]]),
			});
			expect(scBInt.pendingDecisionReplies.has("telegram:d-r85-l2-distinct")).toBe(true);

			scA.refresh();
			expect(scBInt.pendingDecisionReplies.has("telegram:d-r85-l2-settled")).toBe(false);
			expect(scBInt.pendingDecisionReplies.has("telegram:d-r85-l2-distinct")).toBe(true);
			expect(scBInt.pendingControlRollbacks.size).toBe(1);

			// Flush B's work pass -> 0 redundant journal updates for settledReply, distinctReply + rb commit, and sidecar unlinks cleanly!
			await scBInt.work();
			for (let i = 0; i < 40 && (scBInt.routing || scBInt.drainQueued); i++) {
				await new Promise((r) => setTimeout(r, 15));
			}
			spyUpdateB.mockRestore();

			expect(replyUpdatesB).toBe(1);
			expect(rollbackUpdatesB).toBe(1);
			expect(loadPersistedControlRecovery(agentDir, "telegram")).toBeUndefined();
			const afterState = tgJournal.read().result;
			expect(afterState.pendingControls?.find((c) => c.eventDigest === "d-r85-l2-settled")?.decisionReply).toBe(
				"Committed reply on A",
			);
			expect(afterState.pendingControls?.find((c) => c.eventDigest === "d-r85-l2-distinct")?.decisionReply).toBe(
				"Distinct reply on B",
			);

			await scB.stop();
			await scA.stop();
		} finally {
			takeOrphanedControlRecovery(join(dir, "agent"));
			for (const h of wakeHandles) clearTimeout(h);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R86 Low 2: foreground preemption clears settled replies whether B flushes before A detects lost hold or adopts fault-orphaned retirements", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r86-l2-"));
		const wakeHandles = new Set<ReturnType<typeof setTimeout>>();
		const makeTimers = (
			nowRef: () => number,
			entries: Array<{ ms: number; cb: () => void; cleared: boolean }>,
		): TimerPort => {
			const map = new Map<unknown, { ms: number; cb: () => void; cleared: boolean }>();
			return {
				now: nowRef,
				setTimeout: (cb, ms) => {
					const entry = { ms, cb, cleared: false };
					entries.push(entry);
					const h = setTimeout(() => {}, 60_000);
					wakeHandles.add(h);
					map.set(h, entry);
					return h as never;
				},
				clearTimeout: (handle) => {
					const entry = map.get(handle);
					if (entry) entry.cleared = true;
					wakeHandles.delete(handle as ReturnType<typeof setTimeout>);
					clearTimeout(handle as never);
				},
			};
		};
		const makePollingTg = (agentDir: string, resolvedTg: Parameters<typeof createBuiltInChannelProvider>[1]) => {
			let polls = 0;
			return createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
		};

		try {
			for (const subcase of ["before-a-refresh", "fault-fallback-orphan"] as const) {
				const subDir = join(dir, subcase);
				const cwd = join(subDir, "work");
				mkdirSync(cwd, { recursive: true });
				const agentDir = join(subDir, "agent");
				mkdirSync(join(agentDir, "channels"), { recursive: true });
				writeFileSync(join(agentDir, "channels", "telegram.token"), `123456:tokenR86_${subcase}_0123456789abcd`, {
					mode: 0o600,
				});
				chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);

				const clockNow = 1_700_829_000_000;
				const policies = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
				const rTg = policies.get("telegram");
				if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
				const resolvedTg = rTg.policy;

				const wakeEntriesA: Array<{ ms: number; cb: () => void; cleared: boolean }> = [];
				const wakeEntriesB: Array<{ ms: number; cb: () => void; cleared: boolean }> = [];
				const mgrA = SessionManager.create(cwd, ownerSessionStorageRoots(join(subDir, "sessA")));
				const mgrB = SessionManager.create(cwd, ownerSessionStorageRoots(join(subDir, "sessB")));

				const timersA = makeTimers(() => clockNow, wakeEntriesA);
				const scA = new SessionChannels({
					getAgentDir: () => agentDir,
					getSessionManager: () => mgrA,
					getChannelPolicies: () => policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					away: {
						capReason: () => undefined,
						isShuttingDown: () => false,
						settleClosed: () => {},
						hasUnmeteredQuota: () => false,
					} as never,
					now: () => clockNow,
					timers: timersA,
					wakeTimers: timersA,
				});
				const provA = makePollingTg(agentDir, resolvedTg);
				scA.registerChannel(provA);
				scA.start();

				const tgJournal = new ChannelJournal(agentDir, "telegram");
				type InternalSc = {
					journal: (ch: string) => ChannelJournal;
					routing: boolean;
					drainQueued: boolean;
					pendingDecisionReplies: Map<string, PendingDecisionReply>;
					pendingControlRollbacks: Map<string, PendingControlRollback>;
					work: () => Promise<void>;
				};
				const scAInt = scA as unknown as InternalSc;
				for (
					let i = 0;
					i < 40 &&
					(!tgJournal.read().result.holder?.gen ||
						scA.getStates().find((s) => s.name === "telegram")?.state !== "armed" ||
						scAInt.routing ||
						scAInt.drainQueued);
					i++
				) {
					await new Promise((r) => setTimeout(r, 20));
				}

				const sdTg = ownerSenderDigest("telegram", "1001", provA)!;
				tgJournal.update(clockNow, (st) => {
					st.pendingControls = [
						{
							event: {
								eventId: "ev-r86-l2-settled",
								conversationKey: "chat-1",
								address: "1001",
								senderId: "1001",
								senderLabel: "Owner",
								verified: true,
								kind: "message",
								text: "approve",
								receivedAt: clockNow - 30,
							},
							eventDigest: "d-r86-l2-settled",
							senderDigest: sdTg,
							control: { kind: "approve", draftId: "draft-1" },
							admittedAt: clockNow - 30,
						},
						{
							event: {
								eventId: "ev-r86-l2-distinct",
								conversationKey: "chat-1",
								address: "1001",
								senderId: "1001",
								senderLabel: "Owner",
								verified: true,
								kind: "message",
								text: "approve 2",
								receivedAt: clockNow - 20,
							},
							eventDigest: "d-r86-l2-distinct",
							senderDigest: sdTg,
							control: { kind: "approve", draftId: "draft-2" },
							admittedAt: clockNow - 20,
						},
						{
							event: {
								eventId: "ev-r86-l2-rb",
								conversationKey: "chat-1",
								address: "1001",
								senderId: "1001",
								senderLabel: "Owner",
								verified: true,
								kind: "message",
								text: "/stop",
								receivedAt: clockNow - 10,
							},
							eventDigest: "d-r86-l2-rb",
							senderDigest: sdTg,
							control: { kind: "stop" },
							admittedAt: clockNow - 10,
							decisionReply: "Prior reply",
							replyState: "sending",
							replySendingAt: clockNow,
						},
					];
				});
				const rb: PendingControlRollback = {
					channel: "telegram",
					eventDigest: "d-r86-l2-rb",
					claimSendingAt: clockNow,
					mode: "unsent",
					settledNow: clockNow,
				};
				const settledReply: PendingDecisionReply = {
					channel: "telegram",
					eventDigest: "d-r86-l2-settled",
					sessionId: mgrA.getSessionId(),
					replyText: "Committed reply on A",
				};
				const distinctReply: PendingDecisionReply = {
					channel: "telegram",
					eventDigest: "d-r86-l2-distinct",
					sessionId: mgrB.getSessionId(),
					replyText: "Distinct reply on B",
				};
				expect(
					persistControlRecovery(
						agentDir,
						new Map(),
						new Map([["telegram:d-r86-l2-settled", settledReply]]),
						() => {},
					).size,
				).toBe(0);

				const scATgJournal = scAInt.journal("telegram");
				const origUpdateA = scATgJournal.update.bind(scATgJournal);
				let replyUpdatesA = 0;
				const spyUpdateA = vi.spyOn(scATgJournal, "update").mockImplementation((nowOrFn, fn) => {
					if ((new Error().stack ?? "").includes("flushPendingDecisionReplies")) replyUpdatesA += 1;
					return origUpdateA(nowOrFn, fn);
				});
				const origUnlinkA = controlRecoveryFs.unlinkSync;
				const unlinkSpyA = vi.spyOn(controlRecoveryFs, "unlinkSync").mockImplementation((file) => {
					if (String(file).endsWith("telegram.json"))
						throw Object.assign(new Error("EIO unlink defer retirement"), { code: "EIO" });
					return origUnlinkA(file);
				});
				await scAInt.work();
				unlinkSpyA.mockRestore();
				spyUpdateA.mockRestore();
				expect(replyUpdatesA).toBe(1);

				const timersB = makeTimers(() => clockNow, wakeEntriesB);
				const scB = new SessionChannels({
					getAgentDir: () => agentDir,
					getSessionManager: () => mgrB,
					getChannelPolicies: () => policies,
					subscribeSettings: () => () => {},
					subscribeForegroundActivity: () => () => {},
					isForegroundBusy: () => false,
					sendUserMessage: async () => {},
					observeNotice: () => true,
					warn: () => {},
					isDisposed: () => false,
					servesChannels: () => true,
					isEmergencyStopEngaged: () => false,
					now: () => clockNow,
					timers: timersB,
					wakeTimers: timersB,
				});
				const scBInt = scB as unknown as InternalSc;
				const scBTgJournal = scBInt.journal("telegram");
				const origUpdateB = scBTgJournal.update.bind(scBTgJournal);
				let replyUpdatesB = 0;
				let rollbackUpdatesB = 0;
				const spyUpdateB = vi.spyOn(scBTgJournal, "update").mockImplementation((nowOrFn, fn) => {
					const stack = new Error().stack ?? "";
					if (stack.includes("flushPendingDecisionReplies")) replyUpdatesB += 1;
					else if (stack.includes("flushPendingControlRollbacks")) rollbackUpdatesB += 1;
					return origUpdateB(nowOrFn, fn);
				});

				scB.registerChannel(makePollingTg(agentDir, resolvedTg));
				scB.start();

				// B preempted A and loaded settledReply BEFORE A detected lost hold; stage distinctReply + rb on B.
				expect(tgJournal.read().result.holder?.sessionId).toBe(mgrB.getSessionId());
				expect(scBInt.pendingDecisionReplies.has("telegram:d-r86-l2-settled")).toBe(true);
				scB.adoptPendingControlRecovery({
					rollbacks: new Map([[controlRollbackKey(rb), rb]]),
					replies: new Map([["telegram:d-r86-l2-distinct", distinctReply]]),
				});
				expect(scBInt.pendingControlRollbacks.size).toBe(1);

				if (subcase === "fault-fallback-orphan") {
					// Make A's custodyState check on sibling B throw EIO ("fault") so A falls back to orphanedSidecarRetirements!
					const origRead = ChannelJournal.prototype.read;
					const readSpy = vi.spyOn(ChannelJournal.prototype, "read").mockImplementation(function (
						this: ChannelJournal,
						...args
					) {
						if ((new Error().stack ?? "").includes("custodyState")) {
							throw Object.assign(new Error("EIO custody probe"), { code: "EIO" });
						}
						return origRead.apply(this, args);
					});
					scA.refresh();
					readSpy.mockRestore();
					// B still holds d-r86-l2-settled until B's flushControlRecovery claims the orphan & reconciles via mergeControlRecovery.
					expect(scBInt.pendingDecisionReplies.has("telegram:d-r86-l2-settled")).toBe(true);
				}

				// Notice in "before-a-refresh", scA.refresh() is NEVER called before scBInt.work() runs!
				await scBInt.work();
				for (let i = 0; i < 40 && (scBInt.routing || scBInt.drainQueued); i++) {
					await new Promise((r) => setTimeout(r, 15));
				}
				spyUpdateB.mockRestore();

				expect(scBInt.pendingDecisionReplies.has("telegram:d-r86-l2-settled")).toBe(false);
				expect(replyUpdatesB).toBe(1);
				expect(rollbackUpdatesB).toBe(1);
				expect(loadPersistedControlRecovery(agentDir, "telegram")).toBeUndefined();
				const afterState = tgJournal.read().result;
				expect(afterState.pendingControls?.find((c) => c.eventDigest === "d-r86-l2-settled")?.decisionReply).toBe(
					"Committed reply on A",
				);
				expect(afterState.pendingControls?.find((c) => c.eventDigest === "d-r86-l2-distinct")?.decisionReply).toBe(
					"Distinct reply on B",
				);

				await scB.stop();
				await scA.stop();
				takeOrphanedControlRecovery(agentDir);
			}
		} finally {
			takeOrphanedControlRecovery(join(dir, "before-a-refresh", "agent"));
			takeOrphanedControlRecovery(join(dir, "fault-fallback-orphan", "agent"));
			for (const h of wakeHandles) clearTimeout(h);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R87 Low 1: second-preflight unheld check and cross-process holder swap before rollback lock preserve foreign sending claim", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r87-l1-"));
		try {
			// Subcase A: reclaim sees "held", second preflight sees "unheld" -> 0 journal mutations, rollback handed off cleanly.
			{
				const subDir = join(dir, "sub-a");
				const agentDir = join(subDir, "agent");
				mkdirSync(join(agentDir, "channels"), { recursive: true });
				const clockNow = 1_700_830_000_000;
				const tgJournal = new ChannelJournal(agentDir, "telegram");
				const holderA = { sessionId: "sess-a", pid: process.pid, gen: "gen-a" };
				tgJournal.update(clockNow, (st) => {
					st.holder = { ...holderA };
					st.pendingControls = [
						{
							event: {
								eventId: "ev-r87-l1a",
								conversationKey: "chat-1",
								address: "1001",
								senderId: "1001",
								senderLabel: "Owner",
								verified: true,
								kind: "message",
								text: "/stop",
								receivedAt: clockNow - 10,
							},
							eventDigest: "d-r87-l1a",
							senderDigest: digest("telegram:1001"),
							control: { kind: "stop" },
							admittedAt: clockNow - 10,
							decisionReply: "Prior reply",
							replyState: "sending",
							replySendingAt: clockNow,
							replyAttempts: 0,
						},
					];
				});

				const rb: PendingControlRollback = {
					channel: "telegram",
					eventDigest: "d-r87-l1a",
					claimSendingAt: clockNow,
					mode: "unsent",
					settledNow: clockNow,
				};
				const rollbacks = new Map([[controlRollbackKey(rb), rb]]);
				const replies = new Map<string, PendingDecisionReply>();
				const persistedChannels = new Set<string>();
				const adopted: PendingControlRecovery[] = [];
				const sibling = {
					adoptPendingControlRecovery: (r: PendingControlRecovery) => {
						adopted.push(r);
					},
				};

				const origUpdate = tgJournal.update.bind(tgJournal);
				let journalUpdateCalls = 0;
				vi.spyOn(tgJournal, "update").mockImplementation((nowOrFn, fn) => {
					journalUpdateCalls += 1;
					return origUpdate(nowOrFn, fn);
				});

				let custodyCalls = 0;
				flushControlRecovery({
					replies,
					rollbacks,
					agentDir,
					persistedChannels,
					journal: () => tgJournal,
					now: () => clockNow,
					warn: () => {},
					currentSessionId: "sess-a",
					currentHolder: () => holderA,
					canHold: () => true,
					onFailedChannel: () => {},
					onRetryScheduled: () => {},
					onUnauthorizedApplied: () => {},
					reclaim: {
						custodyState: () => {
							custodyCalls += 1;
							return custodyCalls === 1 ? "held" : "unheld";
						},
						findSibling: () => sibling,
						keepFailedInMaps: true,
					},
				});

				expect(custodyCalls).toBeGreaterThanOrEqual(2);
				expect(journalUpdateCalls).toBe(0);
				expect(rollbacks.size).toBe(0);
				expect(adopted).toHaveLength(1);
				expect(adopted[0]?.rollbacks.get(controlRollbackKey(rb))).toEqual(rb);
				expect(tgJournal.read().result.pendingControls?.[0]).toMatchObject({
					replyState: "sending",
					replySendingAt: clockNow,
					replyAttempts: 0,
				});
			}

			// Subcase B: custodyState returns "held", then foreign holder swaps tgJournal.holder BEFORE rollback lock -> "wait", 0 sending mutation, final reclaim hands off.
			{
				const subDir = join(dir, "sub-b");
				const agentDir = join(subDir, "agent");
				mkdirSync(join(agentDir, "channels"), { recursive: true });
				const clockNow = 1_700_831_000_000;
				const tgJournal = new ChannelJournal(agentDir, "telegram");
				const holderA = { sessionId: "sess-a", pid: process.pid, gen: "gen-a" };
				tgJournal.update(clockNow, (st) => {
					st.holder = { ...holderA };
					st.pendingControls = [
						{
							event: {
								eventId: "ev-r87-l1b",
								conversationKey: "chat-1",
								address: "1001",
								senderId: "1001",
								senderLabel: "Owner",
								verified: true,
								kind: "message",
								text: "/stop",
								receivedAt: clockNow - 10,
							},
							eventDigest: "d-r87-l1b",
							senderDigest: digest("telegram:1001"),
							control: { kind: "stop" },
							admittedAt: clockNow - 10,
							decisionReply: "Prior reply",
							replyState: "sending",
							replySendingAt: clockNow,
							replyAttempts: 0,
						},
					];
				});

				const rb: PendingControlRollback = {
					channel: "telegram",
					eventDigest: "d-r87-l1b",
					claimSendingAt: clockNow,
					mode: "unsent",
					settledNow: clockNow,
				};
				const rollbacks = new Map([[controlRollbackKey(rb), rb]]);
				const replies = new Map<string, PendingDecisionReply>();
				const persistedChannels = new Set<string>();
				const adopted: PendingControlRecovery[] = [];
				const sibling = {
					adoptPendingControlRecovery: (r: PendingControlRecovery) => {
						adopted.push(r);
					},
				};

				const origUpdate = tgJournal.update.bind(tgJournal);
				let swapped = false;
				let rollbackOutcome: unknown;
				vi.spyOn(tgJournal, "update").mockImplementation((nowOrFn, fn) => {
					if (!swapped && (new Error().stack ?? "").includes("flushPendingControlRollbacks")) {
						swapped = true;
						origUpdate(clockNow, (st) => {
							st.holder = {
								sessionId: "sess-foreign",
								pid: process.pid + 1000,
								gen: "gen-foreign",
							};
						});
					}
					const res = origUpdate(nowOrFn, fn);
					if (swapped && (new Error().stack ?? "").includes("flushPendingControlRollbacks")) {
						rollbackOutcome = res.result;
					}
					return res;
				});

				flushControlRecovery({
					replies,
					rollbacks,
					agentDir,
					persistedChannels,
					journal: () => tgJournal,
					now: () => clockNow,
					warn: () => {},
					currentSessionId: "sess-a",
					currentHolder: () => holderA,
					canHold: () => true,
					onFailedChannel: () => {},
					onRetryScheduled: () => {},
					onUnauthorizedApplied: () => {},
					reclaim: {
						custodyState: () => (swapped ? "unheld" : "held"),
						findSibling: () => sibling,
						keepFailedInMaps: true,
					},
				});

				expect(swapped).toBe(true);
				expect(rollbackOutcome).toBe("wait");
				expect(rollbacks.size).toBe(0);
				expect(adopted).toHaveLength(1);
				expect(adopted[0]?.rollbacks.get(controlRollbackKey(rb))).toEqual(rb);
				expect(tgJournal.read().result.pendingControls?.[0]).toMatchObject({
					replyState: "sending",
					replySendingAt: clockNow,
					replyAttempts: 0,
				});
			}
		} finally {
			takeOrphanedControlRecovery(join(dir, "sub-a", "agent"));
			takeOrphanedControlRecovery(join(dir, "sub-b", "agent"));
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R87 Low 2: mixed-recovery late handoff after B settles and retires A failed rollback causes 0 extra updates or requeues", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r87-l2-"));
		const wakeHandles = new Set<ReturnType<typeof setTimeout>>();
		const makeTimers = (
			nowRef: () => number,
			entries: Array<{ ms: number; cb: () => void; cleared: boolean }>,
		): TimerPort => {
			const map = new Map<unknown, { ms: number; cb: () => void; cleared: boolean }>();
			return {
				now: nowRef,
				setTimeout: (cb, ms) => {
					const entry = { ms, cb, cleared: false };
					entries.push(entry);
					const h = setTimeout(() => {}, 60_000);
					wakeHandles.add(h);
					map.set(h, entry);
					return h as never;
				},
				clearTimeout: (handle) => {
					const entry = map.get(handle);
					if (entry) entry.cleared = true;
					wakeHandles.delete(handle as ReturnType<typeof setTimeout>);
					clearTimeout(handle as never);
				},
			};
		};
		const makePollingTg = (agentDir: string, resolvedTg: Parameters<typeof createBuiltInChannelProvider>[1]) => {
			let polls = 0;
			return createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
		};

		try {
			const cwd = join(dir, "work");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "123456:tokenR87l2_0123456789abcdefghijk", {
				mode: 0o600,
			});
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);

			let clockNow = 1_700_832_000_000;
			const policies = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
			const rTg = policies.get("telegram");
			if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
			const resolvedTg = rTg.policy;

			const wakeEntriesA: Array<{ ms: number; cb: () => void; cleared: boolean }> = [];
			const wakeEntriesB: Array<{ ms: number; cb: () => void; cleared: boolean }> = [];
			const mgrA = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sessA")));
			const mgrB = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sessB")));

			const timersA = makeTimers(() => clockNow, wakeEntriesA);
			const scA = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgrA,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				away: {
					capReason: () => undefined,
					isShuttingDown: () => false,
					settleClosed: () => {},
					hasUnmeteredQuota: () => false,
				} as never,
				now: () => clockNow,
				timers: timersA,
				wakeTimers: timersA,
			});
			const provA = makePollingTg(agentDir, resolvedTg);
			scA.registerChannel(provA);
			scA.start();

			const tgJournal = new ChannelJournal(agentDir, "telegram");
			type InternalSc = {
				journal: (ch: string) => ChannelJournal;
				routing: boolean;
				drainQueued: boolean;
				pendingDecisionReplies: Map<string, PendingDecisionReply>;
				pendingControlRollbacks: Map<string, PendingControlRollback>;
				work: () => Promise<void>;
			};
			const scAInt = scA as unknown as InternalSc;
			for (
				let i = 0;
				i < 40 &&
				(!tgJournal.read().result.holder?.gen ||
					scA.getStates().find((s) => s.name === "telegram")?.state !== "armed" ||
					scAInt.routing ||
					scAInt.drainQueued);
				i++
			) {
				await new Promise((r) => setTimeout(r, 20));
			}

			// Mixed recovery on A: settledReply + rollback rb seeded together; A commits settledReply but fails rb.
			const sdTg = ownerSenderDigest("telegram", "1001", provA)!;
			tgJournal.update(clockNow, (st) => {
				st.pendingControls = [
					{
						event: {
							eventId: "ev-r87-l2-settled",
							conversationKey: "chat-1",
							address: "1001",
							senderId: "1001",
							senderLabel: "Owner",
							verified: true,
							kind: "message",
							text: "approve",
							receivedAt: clockNow - 20,
						},
						eventDigest: "d-r87-l2-settled",
						senderDigest: sdTg,
						control: { kind: "approve", draftId: "draft-1" },
						admittedAt: clockNow - 20,
					},
					{
						event: {
							eventId: "ev-r87-l2-rb",
							conversationKey: "chat-1",
							address: "1001",
							senderId: "1001",
							senderLabel: "Owner",
							verified: true,
							kind: "message",
							text: "/stop",
							receivedAt: clockNow - 10,
						},
						eventDigest: "d-r87-l2-rb",
						senderDigest: sdTg,
						control: { kind: "stop" },
						admittedAt: clockNow - 10,
						decisionReply: "Prior reply",
						replyState: "sending",
						replySendingAt: clockNow,
					},
				];
			});
			const rb: PendingControlRollback = {
				channel: "telegram",
				eventDigest: "d-r87-l2-rb",
				claimSendingAt: clockNow,
				mode: "unsent",
				settledNow: clockNow,
			};
			const settledReply: PendingDecisionReply = {
				channel: "telegram",
				eventDigest: "d-r87-l2-settled",
				sessionId: mgrA.getSessionId(),
				replyText: "Committed reply on A",
			};
			expect(
				persistControlRecovery(
					agentDir,
					new Map([[controlRollbackKey(rb), rb]]),
					new Map([["telegram:d-r87-l2-settled", settledReply]]),
					() => {},
				).size,
			).toBe(0);

			const scATgJournal = scAInt.journal("telegram");
			const origUpdateA = scATgJournal.update.bind(scATgJournal);
			let replyUpdatesA = 0;
			const spyUpdateA = vi.spyOn(scATgJournal, "update").mockImplementation((nowOrFn, fn) => {
				const stack = new Error().stack ?? "";
				if (stack.includes("flushPendingDecisionReplies")) replyUpdatesA += 1;
				else if (stack.includes("flushPendingControlRollbacks"))
					throw Object.assign(new Error("EIO rollback mixed recovery"), { code: "EIO" });
				return origUpdateA(nowOrFn, fn);
			});
			await scAInt.work();
			spyUpdateA.mockRestore();
			expect(replyUpdatesA).toBe(1);
			expect(scAInt.pendingControlRollbacks.size).toBe(1);
			expect(loadPersistedControlRecovery(agentDir, "telegram")?.replies.size).toBe(1);
			expect(loadPersistedControlRecovery(agentDir, "telegram")?.rollbacks.size).toBe(1);

			// Foreground B preempts A, loads BOTH records from sidecar, and runs scBInt.work() BEFORE A calls scA.refresh().
			const timersB = makeTimers(() => clockNow, wakeEntriesB);
			const scB = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgrB,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => clockNow,
				timers: timersB,
				wakeTimers: timersB,
			});
			const scBInt = scB as unknown as InternalSc;
			const scBTgJournal = scBInt.journal("telegram");
			const origUpdateB = scBTgJournal.update.bind(scBTgJournal);
			let replyUpdatesB = 0;
			let rollbackUpdatesB = 0;
			const spyUpdateB = vi.spyOn(scBTgJournal, "update").mockImplementation((nowOrFn, fn) => {
				const stack = new Error().stack ?? "";
				if (stack.includes("flushPendingDecisionReplies")) replyUpdatesB += 1;
				else if (stack.includes("flushPendingControlRollbacks")) rollbackUpdatesB += 1;
				return origUpdateB(nowOrFn, fn);
			});

			scB.registerChannel(makePollingTg(agentDir, resolvedTg));
			scB.start();
			expect(tgJournal.read().result.holder?.sessionId).toBe(mgrB.getSessionId());
			expect(scBInt.pendingDecisionReplies.has("telegram:d-r87-l2-settled")).toBe(true);
			expect(scBInt.pendingControlRollbacks.size).toBe(1);

			await scBInt.work();
			for (let i = 0; i < 40 && (scBInt.routing || scBInt.drainQueued); i++) {
				await new Promise((r) => setTimeout(r, 15));
			}

			expect(replyUpdatesB).toBe(0);
			expect(rollbackUpdatesB).toBe(1);
			expect(scBInt.pendingDecisionReplies.size).toBe(0);
			expect(scBInt.pendingControlRollbacks.size).toBe(0);
			expect(scAInt.pendingControlRollbacks.size).toBe(0);
			expect(loadPersistedControlRecovery(agentDir, "telegram")).toBeUndefined();

			// Now A detects lost hold & hands off, followed by another scBInt.work() pass -> 0 requeues & 0 extra journal updates!
			clockNow += 1_000;
			scA.refresh();
			await scBInt.work();
			for (let i = 0; i < 40 && (scBInt.routing || scBInt.drainQueued); i++) {
				await new Promise((r) => setTimeout(r, 15));
			}
			spyUpdateB.mockRestore();

			expect(scBInt.pendingControlRollbacks.size).toBe(0);
			expect(scBInt.pendingDecisionReplies.size).toBe(0);
			expect(replyUpdatesB).toBe(0);
			expect(rollbackUpdatesB).toBe(1);
			expect(loadPersistedControlRecovery(agentDir, "telegram")).toBeUndefined();

			await scB.stop();
			await scA.stop();
		} finally {
			takeOrphanedControlRecovery(join(dir, "agent"));
			for (const h of wakeHandles) clearTimeout(h);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R88 Low 1: startup-to-takeover before Away Session A first flush claims persisted rollback once with 0 requeues after A refresh", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r88-l1-"));
		const wakeHandles = new Set<ReturnType<typeof setTimeout>>();
		const makeTimers = (
			nowRef: () => number,
			entries: Array<{ ms: number; cb: () => void; cleared: boolean }>,
		): TimerPort => {
			const map = new Map<unknown, { ms: number; cb: () => void; cleared: boolean }>();
			return {
				now: nowRef,
				setTimeout: (cb, ms) => {
					const entry = { ms, cb, cleared: false };
					entries.push(entry);
					const h = setTimeout(() => {}, 60_000);
					wakeHandles.add(h);
					map.set(h, entry);
					return h as never;
				},
				clearTimeout: (handle) => {
					const entry = map.get(handle);
					if (entry) entry.cleared = true;
					wakeHandles.delete(handle as ReturnType<typeof setTimeout>);
					clearTimeout(handle as never);
				},
			};
		};
		const makePollingTg = (agentDir: string, resolvedTg: Parameters<typeof createBuiltInChannelProvider>[1]) => {
			let polls = 0;
			return createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
		};

		try {
			const cwd = join(dir, "work");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "123456:tokenR88l1_0123456789abcdefghijk", {
				mode: 0o600,
			});
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);

			let clockNow = 1_700_833_000_000;
			const policies = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
			const rTg = policies.get("telegram");
			if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
			const resolvedTg = rTg.policy;

			const wakeEntriesA: Array<{ ms: number; cb: () => void; cleared: boolean }> = [];
			const wakeEntriesB: Array<{ ms: number; cb: () => void; cleared: boolean }> = [];
			const mgrA = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sessA")));
			const mgrB = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sessB")));

			const provA = makePollingTg(agentDir, resolvedTg);
			const tgJournal = new ChannelJournal(agentDir, "telegram");
			const sdTg = ownerSenderDigest("telegram", "1001", provA)!;
			tgJournal.update(clockNow, (st) => {
				st.pendingControls = [
					{
						event: {
							eventId: "ev-r88-l1-rb",
							conversationKey: "chat-1",
							address: "1001",
							senderId: "1001",
							senderLabel: "Owner",
							verified: true,
							kind: "message",
							text: "/stop",
							receivedAt: clockNow - 10,
						},
						eventDigest: "d-r88-l1-rb",
						senderDigest: sdTg,
						control: { kind: "stop" },
						admittedAt: clockNow - 10,
						decisionReply: "Prior reply",
						replyState: "sending",
						replySendingAt: clockNow,
					},
				];
			});
			const rb: PendingControlRollback = {
				channel: "telegram",
				eventDigest: "d-r88-l1-rb",
				claimSendingAt: clockNow,
				mode: "unsent",
				settledNow: clockNow,
			};
			expect(
				persistControlRecovery(agentDir, new Map([[controlRollbackKey(rb), rb]]), new Map(), () => {}).size,
			).toBe(0);

			const timersA = makeTimers(() => clockNow, wakeEntriesA);
			const scA = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgrA,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				away: {
					capReason: () => undefined,
					isShuttingDown: () => false,
					settleClosed: () => {},
					hasUnmeteredQuota: () => false,
				} as never,
				now: () => clockNow,
				timers: timersA,
				wakeTimers: timersA,
			});
			type InternalSc = {
				journal: (ch: string) => ChannelJournal;
				routing: boolean;
				drainQueued: boolean;
				pendingControlRollbacks: Map<string, PendingControlRollback>;
				work: () => Promise<void>;
			};
			const scAInt = scA as unknown as InternalSc;
			scA.registerChannel(provA);
			scA.start();

			// Synchronously after scA.start() (during admit/start, BEFORE A's initial flush/work runs), A indexed the adopted rollback.
			expect(scAInt.pendingControlRollbacks.size).toBe(1);
			expect(trackedRecoverySessionCount(agentDir)).toBe(1);

			const timersB = makeTimers(() => clockNow, wakeEntriesB);
			const scB = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgrB,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => clockNow,
				timers: timersB,
				wakeTimers: timersB,
			});
			const scBInt = scB as unknown as InternalSc;
			const scBTgJournal = scBInt.journal("telegram");
			const origUpdateB = scBTgJournal.update.bind(scBTgJournal);
			let rollbackUpdatesB = 0;
			const spyUpdateB = vi.spyOn(scBTgJournal, "update").mockImplementation((nowOrFn, fn) => {
				if ((new Error().stack ?? "").includes("flushPendingControlRollbacks")) rollbackUpdatesB += 1;
				return origUpdateB(nowOrFn, fn);
			});

			scB.registerChannel(makePollingTg(agentDir, resolvedTg));
			scB.start();
			expect(tgJournal.read().result.holder?.sessionId).toBe(mgrB.getSessionId());

			// Run scBInt.work() BEFORE A's initial flush or scA.refresh() has run.
			await scBInt.work();
			for (let i = 0; i < 40 && (scBInt.routing || scBInt.drainQueued); i++) {
				await new Promise((r) => setTimeout(r, 15));
			}

			expect(rollbackUpdatesB).toBe(1);
			expect(loadPersistedControlRecovery(agentDir, "telegram")).toBeUndefined();
			expect(scBInt.pendingControlRollbacks.size).toBe(0);
			expect(scAInt.pendingControlRollbacks.size).toBe(0);

			// Subsequent scA.refresh() + scBInt.work() causes 0 requeues and 0 extra updates.
			clockNow += 1_000;
			scA.refresh();
			await scBInt.work();
			for (let i = 0; i < 40 && (scBInt.routing || scBInt.drainQueued); i++) {
				await new Promise((r) => setTimeout(r, 15));
			}
			spyUpdateB.mockRestore();

			expect(rollbackUpdatesB).toBe(1);
			expect(scBInt.pendingControlRollbacks.size).toBe(0);
			expect(loadPersistedControlRecovery(agentDir, "telegram")).toBeUndefined();

			await scB.stop();
			await scA.stop();
		} finally {
			takeOrphanedControlRecovery(join(dir, "agent"));
			for (const h of wakeHandles) clearTimeout(h);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R88 Low 2: pending-only rollback shutdown persists sidecar and clears trackedRecoverySessionCount to 0", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r88-l2-"));
		const wakeHandles = new Set<ReturnType<typeof setTimeout>>();
		try {
			const cwd = join(dir, "work");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "123456:tokenR88l2_0123456789abcdefghijk", {
				mode: 0o600,
			});
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);

			const clockNow = 1_700_834_000_000;
			const policies = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
			const rTg = policies.get("telegram");
			if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
			const resolvedTg = rTg.policy;

			const mgr = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sess")));
			const wakeEntries: Array<{ ms: number; cb: () => void; cleared: boolean }> = [];
			const wakeMap = new Map<unknown, { ms: number; cb: () => void; cleared: boolean }>();
			const timers: TimerPort = {
				now: () => clockNow,
				setTimeout: (cb, ms) => {
					const entry = { ms, cb, cleared: false };
					wakeEntries.push(entry);
					const h = setTimeout(() => {}, 60_000);
					wakeHandles.add(h);
					wakeMap.set(h, entry);
					return h as never;
				},
				clearTimeout: (handle) => {
					const entry = wakeMap.get(handle);
					if (entry) entry.cleared = true;
					wakeHandles.delete(handle as ReturnType<typeof setTimeout>);
					clearTimeout(handle as never);
				},
			};
			const scA = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgr,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => clockNow,
				timers,
				wakeTimers: timers,
			});
			let polls = 0;
			const prov = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
			scA.registerChannel(prov);
			scA.start();

			const tgJournal = new ChannelJournal(agentDir, "telegram");
			const scInt = scA as unknown as {
				journal: (ch: string) => ChannelJournal;
				routing: boolean;
				drainQueued: boolean;
			};
			for (
				let i = 0;
				i < 40 &&
				(!tgJournal.read().result.holder?.gen ||
					scA.getStates().find((s) => s.name === "telegram")?.state !== "armed" ||
					scInt.routing ||
					scInt.drainQueued);
				i++
			) {
				await new Promise((r) => setTimeout(r, 20));
			}

			const sdTg = ownerSenderDigest("telegram", "1001", prov)!;
			tgJournal.update(clockNow, (st) => {
				st.pendingControls = [
					{
						event: {
							eventId: "ev-r88-l2",
							conversationKey: "chat-1",
							address: "1001",
							senderId: "1001",
							senderLabel: "Owner",
							verified: true,
							kind: "message",
							text: "/stop",
							receivedAt: clockNow - 10,
						},
						eventDigest: "d-r88-l2",
						senderDigest: sdTg,
						control: { kind: "stop" },
						admittedAt: clockNow - 10,
						decisionReply: "Prior reply",
						replyState: "sending",
						replySendingAt: clockNow,
					},
				];
			});
			const rb: PendingControlRollback = {
				channel: "telegram",
				eventDigest: "d-r88-l2",
				claimSendingAt: clockNow,
				mode: "unsent",
				settledNow: clockNow,
			};

			// Stage pending rollback ONLY (no sidecar retirement bucket yet).
			scA.adoptPendingControlRecovery({
				rollbacks: new Map([[controlRollbackKey(rb), rb]]),
				replies: new Map(),
			});
			expect(trackedRecoverySessionCount(agentDir)).toBe(1);

			// Fail journal update during scA.stop()'s flushRecoveryPass(false) so handoffRecovery() persists sidecar.
			const scTgJournal = scInt.journal("telegram");
			const origUpdate = scTgJournal.update.bind(scTgJournal);
			const spyUpdate = vi.spyOn(scTgJournal, "update").mockImplementation((nowOrFn, fn) => {
				if ((new Error().stack ?? "").includes("flushPendingControlRollbacks")) {
					throw Object.assign(new Error("EIO rollback on stop"), { code: "EIO" });
				}
				return origUpdate(nowOrFn, fn);
			});

			await scA.stop();
			spyUpdate.mockRestore();

			expect(trackedRecoverySessionCount(agentDir)).toBe(0);
			expect(loadPersistedControlRecovery(agentDir, "telegram")?.rollbacks.size).toBe(1);
		} finally {
			takeOrphanedControlRecovery(join(dir, "agent"));
			for (const h of wakeHandles) clearTimeout(h);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R88 Low 3: unrelated Peer Session B (discord only) never creates telegram runtime or reads telegram.json across start, work, and stop", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r88-l3-"));
		const wakeHandles = new Set<ReturnType<typeof setTimeout>>();
		try {
			const cwd = join(dir, "work");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "123456:tokenR88l3_0123456789abcdefghijk", {
				mode: 0o600,
			});
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);

			const clockNow = 1_700_835_000_000;
			const policiesA = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
			const policiesB = resolveChannelPolicies([{ discord: { mode: "explicit", allowedSenders: ["u1"] } }]);
			const rTg = policiesA.get("telegram");
			if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
			const resolvedTg = rTg.policy;

			const mgrA = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sessA")));
			const mgrB = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sessB")));
			const scA = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgrA,
				getChannelPolicies: () => policiesA,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => clockNow,
			});
			let polls = 0;
			const provA = createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
			scA.registerChannel(provA);
			scA.start();

			const tgJournal = new ChannelJournal(agentDir, "telegram");
			const scAInt = scA as unknown as { routing: boolean; drainQueued: boolean };
			for (
				let i = 0;
				i < 40 &&
				(!tgJournal.read().result.holder?.gen ||
					scA.getStates().find((s) => s.name === "telegram")?.state !== "armed" ||
					scAInt.routing ||
					scAInt.drainQueued);
				i++
			) {
				await new Promise((r) => setTimeout(r, 20));
			}

			// A holds indexed pending recovery for telegram (and sidecar file exists on disk).
			const rb: PendingControlRollback = {
				channel: "telegram",
				eventDigest: "d-r88-l3",
				claimSendingAt: clockNow,
				mode: "unsent",
				settledNow: clockNow,
			};
			expect(
				persistControlRecovery(agentDir, new Map([[controlRollbackKey(rb), rb]]), new Map(), () => {}).size,
			).toBe(0);
			scA.adoptPendingControlRecovery({
				rollbacks: new Map([[controlRollbackKey(rb), rb]]),
				replies: new Map(),
			});
			expect(trackedRecoverySessionCount(agentDir)).toBe(1);

			// Unrelated Peer Session B (discord only) starts, works, and stops while watching all telegram.json reads.
			const scB = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgrB,
				getChannelPolicies: () => policiesB,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => clockNow,
			});
			scB.registerChannel({
				name: "discord",
				senderIds: { assignedBy: "platform" },
				start: async () => {},
				send: async () => {},
				stop: async () => {},
			});
			const scBInt = scB as unknown as {
				runtimes: Map<string, unknown>;
				routing: boolean;
				drainQueued: boolean;
				work: () => Promise<void>;
			};

			let telegramReadsByB = 0;
			let inBSync = 0;
			const origReadText = controlRecoveryFs.readText;
			const readTextSpy = vi.spyOn(controlRecoveryFs, "readText").mockImplementation((file, maxBytes, label) => {
				if (inBSync > 0 && String(file).endsWith("telegram.json")) telegramReadsByB += 1;
				return origReadText(file, maxBytes, label);
			});
			const origJournalRead = ChannelJournal.prototype.read;
			const journalReadSpy = vi.spyOn(ChannelJournal.prototype, "read").mockImplementation(function (
				this: ChannelJournal,
				...args
			) {
				if (inBSync > 0 && this.path.endsWith("telegram.json")) telegramReadsByB += 1;
				return origJournalRead.apply(this, args);
			});
			const scProto = SessionChannels.prototype as unknown as {
				journal: (name: string) => ChannelJournal;
				flushRecoveryPass: (activeWork: boolean, onFailedChannel: (ch: string) => void) => void;
				adoptChannelRecovery: (name: string) => boolean;
				custodyState: (name: string) => string;
				holdsJournal: (name: string, expected?: ExpectedChannelHolder) => boolean;
				nextWakeAt: (now: number) => unknown;
			};
			const origGetJournal = scProto.journal;
			const scJournalSpy = vi.spyOn(scProto, "journal").mockImplementation(function (
				this: SessionChannels,
				name: string,
			) {
				if (this === scB && name === "telegram") telegramReadsByB += 1;
				return origGetJournal.call(this, name);
			});
			const origFlush = scProto.flushRecoveryPass;
			const flushSpy = vi.spyOn(scProto, "flushRecoveryPass").mockImplementation(function (
				this: SessionChannels,
				...args
			) {
				if (this === scB) inBSync += 1;
				try {
					return origFlush.apply(this, args);
				} finally {
					if (this === scB) inBSync -= 1;
				}
			});
			const origAdopt = scProto.adoptChannelRecovery;
			const adoptSpy = vi.spyOn(scProto, "adoptChannelRecovery").mockImplementation(function (
				this: SessionChannels,
				...args
			) {
				if (this === scB) inBSync += 1;
				try {
					return origAdopt.apply(this, args);
				} finally {
					if (this === scB) inBSync -= 1;
				}
			});
			const origCustody = scProto.custodyState;
			const custodySpy = vi.spyOn(scProto, "custodyState").mockImplementation(function (
				this: SessionChannels,
				...args
			) {
				if (this === scB) inBSync += 1;
				try {
					return origCustody.apply(this, args);
				} finally {
					if (this === scB) inBSync -= 1;
				}
			});
			const origHolds = scProto.holdsJournal;
			const holdsSpy = vi.spyOn(scProto, "holdsJournal").mockImplementation(function (
				this: SessionChannels,
				...args
			) {
				if (this === scB) inBSync += 1;
				try {
					return origHolds.apply(this, args);
				} finally {
					if (this === scB) inBSync -= 1;
				}
			});
			const origNextWake = scProto.nextWakeAt;
			const nextWakeSpy = vi.spyOn(scProto, "nextWakeAt").mockImplementation(function (
				this: SessionChannels,
				...args
			) {
				if (this === scB) inBSync += 1;
				try {
					return origNextWake.apply(this, args);
				} finally {
					if (this === scB) inBSync -= 1;
				}
			});

			inBSync += 1;
			try {
				scB.start();
			} finally {
				inBSync -= 1;
			}
			for (let i = 0; i < 40 && (scBInt.routing || scBInt.drainQueued); i++) {
				await new Promise((r) => setTimeout(r, 15));
			}
			expect(scBInt.runtimes.has("telegram")).toBe(false);

			await scBInt.work();
			for (let i = 0; i < 40 && (scBInt.routing || scBInt.drainQueued); i++) {
				await new Promise((r) => setTimeout(r, 15));
			}
			expect(scBInt.runtimes.has("telegram")).toBe(false);

			await scB.stop();
			readTextSpy.mockRestore();
			journalReadSpy.mockRestore();
			scJournalSpy.mockRestore();
			flushSpy.mockRestore();
			adoptSpy.mockRestore();
			custodySpy.mockRestore();
			holdsSpy.mockRestore();
			nextWakeSpy.mockRestore();

			expect(scBInt.runtimes.has("telegram")).toBe(false);
			expect(telegramReadsByB).toBe(0);

			await scA.stop();
		} finally {
			takeOrphanedControlRecovery(join(dir, "agent"));
			for (const h of wakeHandles) clearTimeout(h);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);

	it("R89 Low 1: statSync lookup fault keeps sidecar un-unlinked on shutdown while successor retires cleanly without extra journal updates", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-outbox-r89-l1-"));
		const wakeHandles = new Set<ReturnType<typeof setTimeout>>();
		const makeTimers = (
			nowRef: () => number,
			entries: Array<{ ms: number; cb: () => void; cleared: boolean }>,
		): TimerPort => {
			const map = new Map<unknown, { ms: number; cb: () => void; cleared: boolean }>();
			return {
				now: nowRef,
				setTimeout: (cb, ms) => {
					const entry = { ms, cb, cleared: false };
					entries.push(entry);
					const h = setTimeout(() => {}, 60_000);
					wakeHandles.add(h);
					map.set(h, entry);
					return h as never;
				},
				clearTimeout: (handle) => {
					const entry = map.get(handle);
					if (entry) entry.cleared = true;
					wakeHandles.delete(handle as ReturnType<typeof setTimeout>);
					clearTimeout(handle as never);
				},
			};
		};
		const makePollingTg = (agentDir: string, resolvedTg: Parameters<typeof createBuiltInChannelProvider>[1]) => {
			let polls = 0;
			return createBuiltInChannelProvider("telegram", resolvedTg, {
				agentDir,
				warn: () => {},
				fetch: async (url, init) => {
					if (String(url).endsWith("/getUpdates")) {
						polls += 1;
						if (polls === 1) {
							return new Response(JSON.stringify({ ok: true, result: [] }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Promise<Response>((_res, rej) => {
							const sig = init?.signal;
							if (sig?.aborted) return void rej(new DOMException("aborted", "AbortError"));
							sig?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), {
								once: true,
							});
						});
					}
					return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
				},
			})!;
		};
		const waitArmed = async (
			sc: SessionChannels,
			tgJournal: ChannelJournal,
			scInternal: { routing: boolean; drainQueued: boolean },
		) => {
			for (
				let i = 0;
				i < 40 &&
				(!tgJournal.read().result.holder?.gen ||
					sc.getStates().find((s) => s.name === "telegram")?.state !== "armed" ||
					scInternal.routing ||
					scInternal.drainQueued);
				i++
			) {
				await new Promise((r) => setTimeout(r, 20));
			}
		};

		try {
			const cwd = join(dir, "work");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(dir, "agent");
			mkdirSync(join(agentDir, "channels"), { recursive: true });
			writeFileSync(join(agentDir, "channels", "telegram.token"), "123456:tokenR89l1_0123456789abcdefghijk", {
				mode: 0o600,
			});
			chmodSync(join(agentDir, "channels", "telegram.token"), 0o600);

			const clockNow = 1_700_836_000_000;
			const policies = resolveChannelPolicies([{ telegram: { mode: "explicit", allowedSenders: ["1001"] } }]);
			const rTg = policies.get("telegram");
			if (rTg?.kind !== "policy") throw new Error("missing telegram policy");
			const resolvedTg = rTg.policy;

			const wakeEntriesA: Array<{ ms: number; cb: () => void; cleared: boolean }> = [];
			const wakeEntriesB: Array<{ ms: number; cb: () => void; cleared: boolean }> = [];
			const mgrA = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sessA")));
			const mgrB = SessionManager.create(cwd, ownerSessionStorageRoots(join(dir, "sessB")));

			const provA = makePollingTg(agentDir, resolvedTg);
			const tgJournal = new ChannelJournal(agentDir, "telegram");
			const sdTg = ownerSenderDigest("telegram", "1001", provA)!;
			tgJournal.update(clockNow, (st) => {
				st.pendingControls = [
					{
						event: {
							eventId: "ev-r89-l1",
							conversationKey: "chat-1",
							address: "1001",
							senderId: "1001",
							senderLabel: "Owner",
							verified: true,
							kind: "message",
							text: "/stop",
							receivedAt: clockNow - 10,
						},
						eventDigest: "d-r89-l1",
						senderDigest: sdTg,
						control: { kind: "stop" },
						admittedAt: clockNow - 10,
						decisionReply: "Prior reply",
						replyState: "sending",
						replySendingAt: clockNow,
					},
				];
			});
			const rb: PendingControlRollback = {
				channel: "telegram",
				eventDigest: "d-r89-l1",
				claimSendingAt: clockNow,
				mode: "permanent_unsent",
				settledNow: clockNow,
			};
			expect(
				persistControlRecovery(agentDir, new Map([[controlRollbackKey(rb), rb]]), new Map(), () => {}).size,
			).toBe(0);

			const timersA = makeTimers(() => clockNow, wakeEntriesA);
			const scA = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgrA,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => clockNow,
				timers: timersA,
				wakeTimers: timersA,
			});
			type InternalSc = {
				journal: (ch: string) => ChannelJournal;
				routing: boolean;
				drainQueued: boolean;
				wake: { at: number; handle: unknown } | undefined;
				persistedRecoveryChannels: Set<string>;
				pendingControlRollbacks: Map<string, PendingControlRollback>;
				work: () => Promise<void>;
			};
			const scAInt = scA as unknown as InternalSc;
			const scATgJournal = scAInt.journal("telegram");
			const origUpdateA = scATgJournal.update.bind(scATgJournal);
			let failInitialRollback = true;
			let rollbackUpdatesA = 0;
			const spyUpdateA = vi.spyOn(scATgJournal, "update").mockImplementation((nowOrFn, fn) => {
				if ((new Error().stack ?? "").includes("flushPendingControlRollbacks")) {
					if (failInitialRollback) throw Object.assign(new Error("EIO initial rollback"), { code: "EIO" });
					rollbackUpdatesA += 1;
				}
				return origUpdateA(nowOrFn, fn);
			});

			scA.registerChannel(provA);
			scA.start();
			await waitArmed(scA, tgJournal, scAInt);

			expect(scAInt.persistedRecoveryChannels.has("telegram")).toBe(true);
			expect(scAInt.pendingControlRollbacks.size).toBe(1);
			expect(tgJournal.read().result.holder?.sessionId).toBe(mgrA.getSessionId());

			// Allow shutdown rollback write to settle journal, while injecting EACCES on sidecar statSync lookup.
			failInitialRollback = false;
			let statFailCount = 0;
			let unlinkAttemptCount = 0;
			const origStatSync = controlRecoveryFs.statSync;
			const statSpy = vi.spyOn(controlRecoveryFs, "statSync").mockImplementation(((
				file: string,
				...rest: unknown[]
			) => {
				if (String(file).endsWith("telegram.json")) {
					statFailCount += 1;
					throw Object.assign(new Error("EACCES: permission denied, stat"), { code: "EACCES" });
				}
				return Reflect.apply(origStatSync, controlRecoveryFs, [file, ...rest]);
			}) as typeof controlRecoveryFs.statSync);
			const origUnlink = controlRecoveryFs.unlinkSync;
			const unlinkSpy = vi.spyOn(controlRecoveryFs, "unlinkSync").mockImplementation((file) => {
				if (String(file).endsWith("telegram.json")) unlinkAttemptCount += 1;
				return origUnlink(file);
			});

			await scA.stop();
			spyUpdateA.mockRestore();

			expect(rollbackUpdatesA).toBe(1);
			expect(statFailCount).toBeGreaterThanOrEqual(1);
			expect(unlinkAttemptCount).toBe(0);
			expect(() => hasPersistedControlRecovery(agentDir, "telegram")).toThrow(/EACCES/);

			statSpy.mockRestore();
			unlinkSpy.mockRestore();

			expect(hasPersistedControlRecovery(agentDir, "telegram")).toBe(true);
			expect(loadPersistedControlRecovery(agentDir, "telegram")?.rollbacks.size).toBe(1);

			// Successor Session B adopts & retires sidecar cleanly with 0 extra journal updates and 0 pending wakes.
			const timersB = makeTimers(() => clockNow, wakeEntriesB);
			const scB = new SessionChannels({
				getAgentDir: () => agentDir,
				getSessionManager: () => mgrB,
				getChannelPolicies: () => policies,
				subscribeSettings: () => () => {},
				subscribeForegroundActivity: () => () => {},
				isForegroundBusy: () => false,
				sendUserMessage: async () => {},
				observeNotice: () => true,
				warn: () => {},
				isDisposed: () => false,
				servesChannels: () => true,
				isEmergencyStopEngaged: () => false,
				now: () => clockNow,
				timers: timersB,
				wakeTimers: timersB,
			});
			const scBInt = scB as unknown as InternalSc;
			const scBTgJournal = scBInt.journal("telegram");
			const origUpdateB = scBTgJournal.update.bind(scBTgJournal);
			let rollbackUpdatesB = 0;
			const spyUpdateB = vi.spyOn(scBTgJournal, "update").mockImplementation((nowOrFn, fn) => {
				if ((new Error().stack ?? "").includes("flushPendingControlRollbacks")) rollbackUpdatesB += 1;
				return origUpdateB(nowOrFn, fn);
			});

			scB.registerChannel(makePollingTg(agentDir, resolvedTg));
			scB.start();
			await waitArmed(scB, tgJournal, scBInt);
			await scBInt.work();
			spyUpdateB.mockRestore();

			expect(rollbackUpdatesB).toBe(0);
			expect(loadPersistedControlRecovery(agentDir, "telegram")).toBeUndefined();
			expect(hasPersistedControlRecovery(agentDir, "telegram")).toBe(false);
			expect(scBInt.wake).toBeUndefined();
			expect(wakeEntriesB.filter((w) => !w.cleared)).toHaveLength(0);

			await scB.stop();
		} finally {
			takeOrphanedControlRecovery(join(dir, "agent"));
			for (const h of wakeHandles) clearTimeout(h);
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);
});
