import "./setup-tool-catalog.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, createEmptyUsage, type Usage } from "@caupulican/pi-ai";
import { getModel } from "@caupulican/pi-ai/models";
import { expect, it, onTestFinished, vi } from "vitest";
import {
	CompletionAccountingError,
	type CompletionAccountingSettlement,
	CompletionResponseUsage,
} from "../src/core/cost/completion-response-usage.ts";
import { sessionSemanticUsageOf } from "../src/core/cost/semantic-usage-delivery.ts";
import { journalSlotOf, readJournal, readSummarySpendReceipt } from "../src/core/cost/semantic-usage-journal.ts";
import { SEMANTIC_USAGE_CUSTOM_TYPE, semanticUsageReportOf } from "../src/core/cost/usage-records.ts";
import {
	readContinuousChatSettings,
	validateContinuousChatSummaryModel,
} from "../src/core/memory/continuous-chat-settings.ts";
import {
	ContinuousChatAccountingUnresolved,
	ContinuousChatSpendMeter,
} from "../src/core/memory/continuous-chat-spend.ts";
import { readContinuousChatSpendState } from "../src/core/memory/continuous-chat-spend-recovery.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

const model = getModel("openai-codex", "gpt-6.1-terra")!;
const key = "a".repeat(64);

it("accepts medium compaction on the Codex catalog model only with external summary egress enabled", () => {
	const settings = readContinuousChatSettings({
		getMemorySystem: () => "icm",
		getMemoryHistorySettings: () => ({
			summaryModel: "openai-codex/gpt-6.1-terra",
			compactionThinkingLevel: "medium",
			allowExternalSummaryEgress: true,
		}),
	});
	const catalog = {
		resolveModel: (reference: string) => (reference === `${model.provider}/${model.id}` ? model : undefined),
		isMeteredSpend: () => false,
	};
	expect(validateContinuousChatSummaryModel(settings, catalog)).toMatchObject({
		ok: true,
		reference: settings.summaryModel,
		thinkingLevel: "medium",
	});
	expect(validateContinuousChatSummaryModel({ ...settings, allowExternalSummaryEgress: false }, catalog).ok).toBe(
		false,
	);
});

function abortSummary(metered: boolean, usage: Usage | undefined, stoppedAt: "prewire" | "wire" | "crash" = "wire") {
	const directory = mkdtempSync(join(tmpdir(), "pi-summary-abort-"));
	const roots = ownerSessionStorageRoots(join(directory, "agent"));
	const manager = SessionManager.create(directory, roots, join(directory, "sessions"));
	manager.appendMessage({ role: "user", content: "Summarize.", timestamp: 1 });
	manager.flushBufferedEntries();
	const timers = { now: () => 1_000, setTimeout: () => 1, clearTimeout: () => {} };
	const delivery = sessionSemanticUsageOf(manager, timers);
	onTestFinished(() => {
		delivery.dispose();
		rmSync(directory, { recursive: true, force: true });
	});
	const identity = delivery.summarySpendIdentity();
	const file = join(directory, "spend.json");
	const openMeter = (pid: number) =>
		new ContinuousChatSpendMeter(file, () => 10, timers, {
			own: () => ({ pid, hostname: "test" }),
			judge: (owner) => (owner.pid === pid ? "alive" : "dead"),
		});
	const meter = openMeter(1);
	const receiptId = meter.claim(key, identity, metered);
	const observer = new CompletionResponseUsage(delivery, "history_summary", 1);
	const settle = vi.fn((result: CompletionAccountingSettlement) => {
		if (stoppedAt === "crash") return false;
		meter.settle(key, receiptId, !result.error, result.measuredCostUsd, 2, !result.undispatched, metered);
		return true;
	});
	const closing = new AbortController();
	const ticket = observer.begin(model, closing.signal, settle, {
		receiptId,
		metered,
		admitPhysical: () => meter.attempt(key, receiptId, metered),
		observedAtMs: () => 2,
	});
	const raw = () => JSON.parse(readFileSync(file, "utf8"));
	expect(raw()).toStrictEqual({
		schemaVersion: 3,
		day: "1970-01-01",
		usd: 0,
		archivedMeasuredUsd: 0,
		circuits: { [key]: { status: "flight", token: receiptId, identity, owner: { pid: 1, hostname: "test" } } },
	});
	expect(existsSync(`${file}.subscriptions.json`)).toBe(!metered);
	ticket.markPreWire!();
	if (stoppedAt !== "prewire") ticket.markWireSent!();
	closing.abort();
	observer.release();
	expect(readSummarySpendReceipt(identity, receiptId).kind).toBe("unresolved");
	const message: AssistantMessage = {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content: [],
		usage: usage ?? createEmptyUsage(),
		stopReason: "aborted",
		timestamp: 2,
	};
	if (!usage) Reflect.deleteProperty(message, "usage");
	ticket.complete(message);
	ticket.complete(message);
	expect(settle).toHaveBeenCalledTimes(1);
	expect(settle).toHaveReturnedWith(stoppedAt !== "crash");
	return {
		delivery,
		identity,
		settle,
		receiptId,
		manager,
		raw,
		reopen: () => openMeter(2),
		state: () => readContinuousChatSpendState(file, () => "1970-01-01"),
	};
}

it("retires a proven pre-wire abort after the meter has accepted cancellation", () => {
	const { delivery, identity, settle, receiptId } = abortSummary(false, createEmptyUsage(), "prewire");
	expect(settle).toHaveBeenCalledWith({ undispatched: true });
	expect(delivery.snapshot().unresolved).toBe(0);
	expect(delivery.hasUsageReceipt(receiptId)).toBe(false);
	expect(readJournal(journalSlotOf(identity)!)).toBeUndefined();
});

it.each([
	{ reason: "metered zero totals", metered: true, usage: createEmptyUsage() },
	{ reason: "subscription zero totals", metered: false, usage: createEmptyUsage() },
	{ reason: "invalid count", metered: false, usage: { ...createEmptyUsage(), input: -1 } },
	{ reason: "missing usage", metered: false, usage: undefined },
])("keeps the dispatched abort unresolved for $reason", ({ metered, usage }) => {
	const { delivery, identity, settle, receiptId, raw, reopen } = abortSummary(metered, usage);
	expect(settle).toHaveBeenCalledWith({ error: expect.any(CompletionAccountingError) });
	expect(delivery.snapshot().unresolved).toBe(1);
	expect(delivery.hasUsageReceipt(receiptId)).toBe(false);
	expect(readSummarySpendReceipt(identity, receiptId).kind).toBe("unresolved");
	expect(Object.values(raw().circuits)).toStrictEqual([{ status: "unknown", token: receiptId, identity }]);
	expect(reopen().inspectUnresolved()).toMatchObject([
		{ reason: "unknown_usage", token: receiptId, ownerActionable: metered },
	]);
});

it("keeps a metered abort fenced after restart", () => {
	const { reopen } = abortSummary(true, createEmptyUsage());
	expect(() => reopen().hold()).toThrow(ContinuousChatAccountingUnresolved);
});

it.each(["wire", "crash"] as const)(
	"recovers late subscription usage after %s without blocking another claim",
	async (stoppedAt) => {
		const { delivery, manager, identity, receiptId, reopen, state } = abortSummary(
			false,
			createEmptyUsage(),
			stoppedAt,
		);
		const request = readJournal(journalSlotOf(identity)!)!.unresolved![0]!;
		delivery.dispose();
		const usage = createEmptyUsage();
		usage.input = usage.totalTokens = 1;
		usage.cost.input = usage.cost.total = 0.2;
		manager.appendCustomEntry(
			SEMANTIC_USAGE_CUSTOM_TYPE,
			semanticUsageReportOf({
				receiptId,
				provider: model.provider,
				model: model.id,
				origin: request.origin,
				route: "history_summary",
				attempt: 1,
				priceKnown: true,
				summaryAccounting: { observedAtMs: 2 },
				usage,
				costStatus: "catalog_priced",
			}),
		);
		manager.flushBufferedEntries();
		const restarted = reopen();
		const next = restarted.claim(key, identity, false);
		expect(next).not.toBe(receiptId);
		expect(readSummarySpendReceipt(identity, receiptId).kind).toBe("unresolved");
		await vi.waitFor(() => expect(readSummarySpendReceipt(identity, receiptId).kind).toBe("known"), {
			timeout: 5_000,
		});
		expect(restarted.hold(false)).toBeUndefined();
		expect(readSummarySpendReceipt(identity, receiptId).kind).toBe("missing");
		expect(state()).toMatchObject({ usd: 0, circuits: { [key]: { status: "reserved", token: next } } });
	},
);

it.each([
	{ tokens: 1, cost: 0 },
	{ tokens: 0, cost: 0.01 },
])("retains a subscription abort reporting $tokens tokens and $cost cost", ({ tokens, cost }) => {
	const usage = createEmptyUsage();
	usage.input = usage.totalTokens = tokens;
	usage.cost.input = usage.cost.total = cost;
	const { delivery, manager, receiptId, settle } = abortSummary(false, usage);
	expect(settle).toHaveBeenCalledWith(expect.objectContaining({ measuredCostUsd: cost }));
	expect(delivery.hasUsageReceipt(receiptId)).toBe(true);
	expect(manager.getEntries()).toContainEqual(
		expect.objectContaining({
			customType: SEMANTIC_USAGE_CUSTOM_TYPE,
			data: expect.objectContaining({ reportId: receiptId, usage }),
		}),
	);
});
