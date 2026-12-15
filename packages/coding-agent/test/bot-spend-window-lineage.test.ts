import { describe, expect, it } from "vitest";
import type { BotSpendLedger, SpendWindowRecord } from "../src/core/bots/bot-spend-ledger.ts";
import { BotSpendWindows } from "../src/core/bots/bot-spend-window.ts";
import type { TaskRuntimeProjection } from "../src/core/orchestration/task-runtime-state.ts";
import { ROUTINE_COMPLETION_TYPE } from "../src/core/routines/routine-parent-input.ts";
import { agentMailTurnOrigin } from "../src/core/turn-origin.ts";
import type { SessionEntry } from "../src/kernel/session/session-entries.ts";

function entry(id: string, parentId: string | null, customType: string, details?: unknown): SessionEntry {
	return {
		type: "custom_message",
		id,
		parentId,
		timestamp: "2026-01-01T00:00:00Z",
		customType,
		content: "",
		display: false,
		details,
	};
}

function setup(entries: SessionEntry[], amounts: Record<string, number>, snapshot?: TaskRuntimeProjection) {
	const byId = new Map(entries.map((item) => [item.id, item]));
	const windows = new Map<string, SpendWindowRecord>();
	for (const [id, usd] of Object.entries(amounts)) {
		windows.set(`session/${id}`, {
			id: `session/${id}`,
			input: id,
			kind: "routine",
			foregroundUsd: usd,
			meteredForegroundUsd: usd,
			attemptIds: [],
			updatedAt: 0,
		});
	}
	const ledger = { windows, touch() {}, flush() {} } as unknown as BotSpendLedger;
	let projection = snapshot;
	const spend = new BotSpendWindows(
		ledger,
		{
			getEntry: (id) => byId.get(id),
			getLeafId: () => entries.at(-1)?.id ?? null,
			getSessionId: () => "session",
		},
		{ snapshot: () => projection, attemptMetered: () => false, now: () => 0 },
	);
	return {
		spend,
		setSnapshot: (value: TaskRuntimeProjection) => {
			projection = value;
		},
	};
}

function projection(origins: Record<string, string>): TaskRuntimeProjection {
	return {
		attempts: Object.fromEntries(
			Object.entries(origins).map(([id, leafId]) => [
				id,
				{ attemptId: id, checkpointIds: [], dispatch: { receiptOrigin: { sessionId: "session", leafId } } },
			]),
		),
		checkpoints: {},
	} as unknown as TaskRuntimeProjection;
}

const served = (leafId: string) => ({ served: { sessionId: "session", leafId } });

describe("bot spend window lineage", () => {
	it("recognizes only the live fenced worker serving the exact mail", () => {
		const mail = (id: string, parentId: string | null): SessionEntry => ({
			type: "message",
			id,
			parentId,
			timestamp: "2026-01-01T00:00:00Z",
			message: { role: "user", content: id, timestamp: 1 },
			turnOrigin: agentMailTurnOrigin({
				from: "worker:root:writer",
				ref: `mail:${id}`,
				hop: 1,
				shown: id,
				thirdParty: false,
			}),
		});
		const entries = [
			mail("mail-a", null),
			entry("dispatch-a", "mail-a", "extension"),
			mail("mail-b", "dispatch-a"),
			entry("dispatch-b", "mail-b", "extension"),
		];
		const worker = {
			attemptId: "attempt",
			taskId: "task",
			agentId: "worker",
			status: "running",
			lease: { ownerId: "pi-worker:123:00000000-0000-4000-8000-000000000001", expiresAt: "2026-01-01T00:01:00Z" },
			dispatch: { receiptOrigin: { sessionId: "session", leafId: "dispatch-a" } },
		};
		const snapshot = {
			attempts: { attempt: worker },
			tasks: { task: { task: { status: "running" } } },
			agents: { worker: { status: "active", activeAttemptId: "attempt" } },
			checkpoints: {},
		} as unknown as TaskRuntimeProjection;
		const now = Date.parse("2026-01-01T00:00:00Z");
		const { spend } = setup(entries, {});
		expect(spend.hasRunningWorkerForEntry("mail-a", snapshot, now, 123)).toBe(true);
		expect(spend.hasRunningWorkerForEntry("mail-b", snapshot, now, 123)).toBe(false);
		expect(spend.hasRunningWorkerForEntry("mail-a", snapshot, now, 456)).toBe(false);
		expect(spend.hasRunningWorkerForEntry("mail-a", snapshot, now + 60_000, 123)).toBe(false);
		expect(
			spend.hasRunningWorkerForEntry(
				"mail-a",
				{ ...snapshot, tasks: { task: { task: { status: "cancelled" } } } } as unknown as TaskRuntimeProjection,
				now,
				123,
			),
		).toBe(false);
	});
	it("restores the original window across a long cold watch chain without recursion", () => {
		const entries: SessionEntry[] = [entry("root", null, ROUTINE_COMPLETION_TYPE)];
		for (let i = 0; i < 12000; i++) {
			const previous = i === 0 ? "root" : `watch-${i - 1}`;
			entries.push(entry(`watch-${i}`, previous, ROUTINE_COMPLETION_TYPE, served(previous)));
		}
		const { spend } = setup(entries, { root: 7 });
		expect(spend.meteredSpendOfEntry("watch-11999")).toBe(7);
	});

	it("terminates on cyclic served references", () => {
		const entries = [
			entry("a", null, ROUTINE_COMPLETION_TYPE, served("b")),
			entry("b", "a", ROUTINE_COMPLETION_TYPE, served("a")),
		];
		const { spend } = setup(entries, { b: 3 });
		expect(spend.meteredSpendOfEntry("a")).toBe(3);
	});

	it("preserves delivered attempt priority and retries an unsettled handoff when attempts arrive", () => {
		const entries = [
			entry("first", null, ROUTINE_COMPLETION_TYPE),
			entry("second", "first", ROUTINE_COMPLETION_TYPE),
			entry("handoff", "second", "plan-update", { records: [{ attemptId: "one" }, { attemptId: "two" }] }),
		];
		const { spend, setSnapshot } = setup(entries, { first: 2, second: 5 }, projection({}));
		expect(spend.meteredSpendOfEntry("handoff")).toBe(5);
		setSnapshot(projection({ one: "first", two: "second" }));
		expect(spend.meteredSpendOfEntry("handoff")).toBe(2);
	});
});
