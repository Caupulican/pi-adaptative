import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ContinuousChatRuntime } from "../src/core/memory/continuous-chat-runtime.ts";
import {
	ContinuousChatAccountingBusy,
	ContinuousChatAccountingClaimWriteError,
	ContinuousChatAccountingUnresolved,
	ContinuousChatSpendMeter,
} from "../src/core/memory/continuous-chat-spend.ts";
import { MAX_CIRCUITS, MAX_STATE_BYTES } from "../src/core/memory/continuous-chat-spend-recovery.ts";
import { ContinuousChatStore } from "../src/core/memory/continuous-chat-store.ts";
import { MAX_SUMMARY_REQUESTS_PER_WAVE } from "../src/core/memory/continuous-chat-summary-demand.ts";
import type { OwnerStanding } from "../src/kernel/reliability/owner-identity.ts";
import { type FaultableFs, nodeFs } from "../src/kernel/storage/faultable-fs.ts";
import { MAX_DATE_EPOCH_MS } from "../src/kernel/utils/bounded-value.ts";
import { sha256Json } from "../src/kernel/utils/sha256.ts";

const directories: string[] = [];
afterEach(() => {
	for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});
function setup() {
	const dir = mkdtempSync(join(tmpdir(), "pi-summary-spend-"));
	directories.push(dir);
	const file = join(dir, "spend.json");
	let now = Date.UTC(2026, 0, 1, 23, 59, 0);
	let standing: OwnerStanding = "alive";
	const owners = { own: () => ({ pid: 123, hostname: "test" }), judge: () => standing };
	const timers = { now: () => now, setTimeout: () => 0, clearTimeout: () => {} };
	const receipts = new Map<string, { costUsd: number; observedAtMs: number; pending: boolean }>();
	const identity = {
		sessionId: "session-a",
		sessionFile: join(dir, "session.jsonl"),
		headerTimestamp: "2026-01-01T00:00:00.000Z",
		persisted: true as const,
	};
	const journal = {
		requestRecovery: () => {},
		cancelUndispatched: (_identity: unknown, token: string) => {
			if (receipts.has(token)) throw new Error("known receipt cannot be cancelled");
		},
		read: (_identity: unknown, token: string) => {
			const receipt = receipts.get(token);
			return receipt
				? {
						kind: "known" as const,
						costUsd: receipt.costUsd,
						observedAtMs: receipt.observedAtMs,
						summarySpendPending: receipt.pending,
					}
				: { kind: "missing" as const };
		},
		acknowledge: (_identity: unknown, token: string) => {
			const receipt = receipts.get(token);
			if (receipt) receipt.pending = false;
		},
	};
	const meter = (fs?: FaultableFs) => {
		const instance = new ContinuousChatSpendMeter(file, () => 100, timers, owners, fs, journal);
		const claim = instance.claim.bind(instance);
		instance.claim = (key, identity) => {
			const token = claim(key, identity);
			instance.attempt(key, token);
			return token;
		};
		const settle = instance.settle.bind(instance);
		instance.settle = (key, token, healthy, cost, observed, physical) => {
			if (cost !== undefined && observed !== undefined)
				receipts.set(token, { costUsd: cost, observedAtMs: observed, pending: true });
			return settle(key, token, healthy, cost, observed, physical);
		};
		return instance;
	};
	return {
		file,
		meter,
		identity,
		receipts,
		journal,
		timers,
		owners,
		now: () => now,
		advance: (ms: number) => {
			now += ms;
		},
		standing: (value: OwnerStanding) => {
			standing = value;
		},
	};
}
const key = "a".repeat(64);

describe("durable continuous-chat accounting", () => {
	it("fences other owners, reparks a dead owner, and admits exactly one recovery after cooldown", () => {
		const h = setup();
		const first = h.meter();
		const other = h.meter();
		const old = first.claim(key, h.identity);
		expect(other.accountingWait(key)).toBe("in-flight");
		expect(() => other.claim(key, h.identity)).toThrow(ContinuousChatAccountingBusy);
		h.standing("unknown");
		expect(() => other.accountingWait(key)).toThrow(ContinuousChatAccountingUnresolved);
		expect(() => other.claim("b".repeat(64), h.identity)).toThrow(ContinuousChatAccountingUnresolved);
		h.standing("foreign");
		expect(() => other.accountingWait(key)).toThrow(ContinuousChatAccountingUnresolved);
		h.standing("dead");
		expect(() => other.accountingWait(key)).toThrow(ContinuousChatAccountingUnresolved);
		h.advance(120_000);
		expect(() => other.claim("b".repeat(64), h.identity)).toThrow(ContinuousChatAccountingUnresolved);
		h.receipts.set(old, { costUsd: 0.25, observedAtMs: h.now(), pending: true });
		expect(other.accountingWait(key)).toBe(120_000);
		h.advance(120_000);
		h.standing("alive");
		const recovery = other.claim(key, h.identity);
		first.settle(key, old, true, 99, h.now());
		expect(() => first.claim(key, h.identity)).toThrow(ContinuousChatAccountingBusy);
		other.settle(key, recovery, true, 2, h.now());
		expect(first.accountingWait(key)).toBe(0);
		expect(JSON.parse(readFileSync(h.file, "utf8")).usd).toBe(2.25);
	});
	it("reparks a dead reservation that never reached physical admission", () => {
		const h = setup();
		const meter = new ContinuousChatSpendMeter(
			h.file,
			() => 100,
			{ now: h.now, setTimeout: () => 0, clearTimeout: () => {} },
			{ own: () => ({ pid: 123, hostname: "test" }), judge: () => "dead" },
			undefined,
			h.journal,
		);
		const token = meter.claim(key, h.identity);
		expect(meter.accountingWait(key)).toBe(120_000);
		expect(() => meter.attempt(key, token)).toThrow();
		expect(JSON.parse(readFileSync(h.file, "utf8")).usd).toBe(0);
	});

	it("keeps a dead reservation fenced until journal cancellation succeeds", () => {
		const h = setup();
		let refuse = true;
		const canceled: string[] = [];
		const journal = {
			...h.journal,
			cancelUndispatched: (_identity: unknown, canceledToken: string) => {
				if (refuse) throw new Error("journal unavailable");
				canceled.push(canceledToken);
			},
		};
		const timers = { now: h.now, setTimeout: () => 0, clearTimeout: () => {} };
		const owners = { own: () => ({ pid: 123, hostname: "test" }), judge: () => "dead" as const };
		const meter = new ContinuousChatSpendMeter(h.file, () => 100, timers, owners, undefined, journal);
		const token = meter.claim(key, h.identity);
		expect(meter.accountingWait(key)).toBe(120_000);
		expect(JSON.parse(readFileSync(h.file, "utf8")).circuits[key]).toMatchObject({
			status: "held",
			token,
			pendingCancel: h.identity,
		});
		expect(canceled).toEqual([]);
		refuse = false;
		expect(meter.accountingWait(key)).toBe(120_000);
		expect(canceled).toEqual([token]);
		const settled = JSON.parse(readFileSync(h.file, "utf8")).circuits[key];
		expect(settled).toMatchObject({ status: "held", token });
		expect(settled.pendingCancel).toBeUndefined();
	});

	it("keeps an ambiguously stamped but undispatched token until journal cancellation succeeds", () => {
		const h = setup();
		let refuse = true;
		const canceled: string[] = [];
		const journal = {
			...h.journal,
			cancelUndispatched: (_identity: unknown, canceledToken: string) => {
				if (refuse) throw new Error("journal unavailable");
				canceled.push(canceledToken);
			},
		};
		const timers = { now: h.now, setTimeout: () => 0, clearTimeout: () => {} };
		const meter = new ContinuousChatSpendMeter(h.file, () => 100, timers, undefined, undefined, journal);
		const token = meter.claim(key, h.identity);
		meter.attempt(key, token);
		expect(() => meter.settle(key, token, false, undefined, undefined, false)).not.toThrow();
		expect(JSON.parse(readFileSync(h.file, "utf8")).circuits[key]).toMatchObject({
			status: "held",
			token,
			pendingCancel: h.identity,
		});
		expect(canceled).toEqual([]);
		refuse = false;
		meter.settle(key, token, false, undefined, undefined, false);
		expect(canceled).toEqual([token]);
		const settled = JSON.parse(readFileSync(h.file, "utf8")).circuits[key];
		expect(settled).toMatchObject({ status: "held", token });
		expect(settled.pendingCancel).toBeUndefined();
		expect(meter.accountingWait(key)).toBe(120_000);
	});

	it("counts a live owner's retained receipt before another key's cap decision", () => {
		const h = setup();
		const first = h.meter();
		const token = first.claim(key, h.identity);
		h.receipts.set(token, { costUsd: 100, observedAtMs: h.now(), pending: true });
		expect(() => h.meter().claim("b".repeat(64), h.identity)).toThrow(ContinuousChatAccountingBusy);
		expect(JSON.parse(readFileSync(h.file, "utf8")).usd).toBe(100);
		first.settle(key, token, true, 100, h.now());
		expect(JSON.parse(readFileSync(h.file, "utf8")).usd).toBe(100);
	});

	it("retains held claims at midnight and counts physical cost only once", () => {
		const h = setup();
		const meter = h.meter();
		const token = meter.claim(key, h.identity);
		meter.settle(key, token, false, 3, h.now());
		h.advance(60_000);
		expect(meter.accountingWait(key)).toBeGreaterThan(0);
		h.advance(60_000);
		const recovery = h.meter().claim(key, h.identity);
		meter.settle(key, recovery, true, 4, h.now());
		meter.settle(key, recovery, true, 4, h.now());
		const state = JSON.parse(readFileSync(h.file, "utf8"));
		expect(state.usd).toBe(4);
		expect(state.archivedMeasuredUsd).toBe(3);
		expect(state.circuits[key].status).toBe("settled");
	});
	it("keeps a claim fenced while state is unreadable and accepts settlement after recovery", () => {
		const h = setup();
		const first = h.meter();
		const other = h.meter();
		const token = first.claim(key, h.identity);
		const saved = `${h.file}.saved`;
		renameSync(h.file, saved);
		mkdirSync(h.file);
		expect(() => first.settle(key, token, true, 2, h.now())).toThrow();
		rmSync(h.file, { recursive: true });
		renameSync(saved, h.file);
		expect(() => other.claim(key, h.identity)).toThrow(ContinuousChatAccountingBusy);
		first.settle(key, token, true, 2, h.now());
		// The other admission already recovered the retained receipt conservatively.
		expect(other.accountingWait(key)).toBe(120_000);
		expect(JSON.parse(readFileSync(h.file, "utf8")).usd).toBe(2);
	});

	it("counts once when replacement commits but reports an error before acknowledgment", () => {
		const h = setup();
		let failAfterRename = false;
		const fs: FaultableFs = {
			...nodeFs,
			renameSync: (from, to) => {
				nodeFs.renameSync(from, to);
				if (failAfterRename) {
					failAfterRename = false;
					throw new Error("ambiguous replacement");
				}
			},
		};
		const meter = h.meter(fs);
		const token = meter.claim(key, h.identity);
		failAfterRename = true;
		expect(() => meter.settle(key, token, true, 2, h.now())).toThrow("ambiguous replacement");
		meter.settle(key, token, true, 2, h.now());
		expect(JSON.parse(readFileSync(h.file, "utf8")).usd).toBe(2);
	});

	it("recovers after semantic acknowledgment succeeds but meter cleanup fails", () => {
		const h = setup();
		let failCleanup = false;
		const fs: FaultableFs = {
			...nodeFs,
			renameSync: (from, to) => {
				if (failCleanup) {
					failCleanup = false;
					throw new Error("cleanup write unavailable");
				}
				nodeFs.renameSync(from, to);
			},
		};
		const journal = {
			...h.journal,
			acknowledge: (identity: unknown, token: string) => {
				h.journal.acknowledge(identity, token);
				failCleanup = true;
			},
		};
		const meter = new ContinuousChatSpendMeter(
			h.file,
			() => 100,
			{ now: h.now, setTimeout: () => 0, clearTimeout: () => {} },
			undefined,
			fs,
			journal,
		);
		const token = meter.claim(key, h.identity);
		meter.attempt(key, token);
		h.receipts.set(token, { costUsd: 2, observedAtMs: h.now(), pending: true });
		expect(() => meter.settle(key, token, true, 2, h.now())).toThrow("cleanup write unavailable");
		expect(JSON.parse(readFileSync(h.file, "utf8")).usd).toBe(2);
		expect(h.meter().accountingWait(key)).toBe(0);
		const recovered = JSON.parse(readFileSync(h.file, "utf8"));
		expect(recovered.usd).toBe(2);
		expect(recovered.circuits[key].pendingAck).toBeUndefined();
	});

	it("retains the attempted token when an admission replacement commits before reporting failure", () => {
		const h = setup();
		let failAfterRename = true;
		const fs: FaultableFs = {
			...nodeFs,
			renameSync: (from, to) => {
				nodeFs.renameSync(from, to);
				if (failAfterRename) {
					failAfterRename = false;
					throw new Error("ambiguous claim");
				}
			},
		};
		const meter = h.meter(fs);
		let error: unknown;
		try {
			meter.claim(key, h.identity);
		} catch (cause) {
			error = cause;
		}
		expect(error).toBeInstanceOf(ContinuousChatAccountingClaimWriteError);
		meter.settle(key, (error as ContinuousChatAccountingClaimWriteError).token, false, undefined, undefined, false);
		expect(h.meter().accountingWait(key)).toBeGreaterThan(0);
	});
	it("migrates legacy spend on the next write and rejects corrupt evidence", () => {
		const h = setup();
		writeFileSync(h.file, JSON.stringify({ day: "2026-01-01", usd: 5 }));
		const meter = h.meter();
		const token = meter.claim(key, h.identity);
		meter.settle(key, token, true, 1, h.now());
		const migrated = JSON.parse(readFileSync(h.file, "utf8"));
		expect(migrated).toMatchObject({ schemaVersion: 3, usd: 6, archivedMeasuredUsd: 0 });
		writeFileSync(h.file, "{broken");
		expect(() => meter.claim(key, h.identity)).toThrow();
		expect(readFileSync(h.file, "utf8")).toBe("{broken");
		writeFileSync(h.file, JSON.stringify({ schemaVersion: 4, day: "2026-01-01", usd: 0, circuits: {} }));
		const unknownVersion = readFileSync(h.file, "utf8");
		expect(() => meter.claim(key, h.identity)).toThrow();
		expect(readFileSync(h.file, "utf8")).toBe(unknownVersion);
	});

	it("migrates schema 1 and rejects malformed schema 2 without replacing evidence", () => {
		const h = setup();
		writeFileSync(h.file, JSON.stringify({ schemaVersion: 1, day: "2026-01-01", usd: 5, circuits: {} }));
		const meter = h.meter();
		const token = meter.claim(key, h.identity);
		meter.settle(key, token, true, 1, h.now());
		expect(JSON.parse(readFileSync(h.file, "utf8"))).toMatchObject({
			schemaVersion: 3,
			usd: 6,
			archivedMeasuredUsd: 0,
		});
		const invalidStates = [
			{ schemaVersion: 2, day: "2026-01-01", usd: 1, circuits: {} },
			{ schemaVersion: 2, day: "2026-01-01", usd: 1, archivedMeasuredUsd: -1, circuits: {} },
			{ schemaVersion: 2, day: "2026-01-01", usd: 1, archivedMeasuredUsd: 0, circuits: {}, extra: true },
			{ day: "2026-01-01", usd: 1, extra: true },
			{ schemaVersion: 1, day: "2026-01-01", usd: 1, circuits: {}, extra: true },
			{
				schemaVersion: 2,
				day: "2026-01-01",
				usd: 1,
				archivedMeasuredUsd: 0,
				circuits: {
					[key]: { status: "settled", token: "-".repeat(36) },
				},
			},
		];
		for (const invalid of invalidStates) {
			const evidence = JSON.stringify(invalid);
			writeFileSync(h.file, evidence);
			expect(() => meter.claim(key, h.identity)).toThrow();
			expect(readFileSync(h.file, "utf8")).toBe(evidence);
		}
	});

	it("validates repeated cancellation tokens before deduplication in both durable locations", () => {
		const h = setup();
		const meter = h.meter();
		const valid = { token: "aaaaaaaa-0000-4000-8000-000000000001", identity: h.identity };
		const entries = [valid, { ...valid, identity: null }];
		const state = { schemaVersion: 3, day: "2026-01-01", usd: 0, archivedMeasuredUsd: 0, circuits: {} };
		writeFileSync(h.file, JSON.stringify({ ...state, pendingCancels: entries }));
		expect(() => meter.claim(key, h.identity)).toThrow("Continuous-chat accounting state is invalid.");
		writeFileSync(h.file, JSON.stringify(state));
		mkdirSync(`${h.file}.cancels`);
		const path = join(`${h.file}.cancels`, `${key}.json`);
		const content = JSON.stringify({ version: 1, entries });
		writeFileSync(path, content);
		expect(() => meter.claim(key, h.identity)).toThrow("Continuous-chat scope cancellations are invalid.");
		expect(readFileSync(path, "utf8")).toBe(content);
	});

	it("refuses backward clock movement without erasing or re-dating recorded spend", () => {
		const h = setup();
		const meter = h.meter();
		const first = meter.claim(key, h.identity);
		meter.settle(key, first, true, 3, h.now());
		h.advance(60_000);
		const second = meter.claim(key, h.identity);
		meter.settle(key, second, true, 4, h.now());
		const before = readFileSync(h.file, "utf8");
		h.advance(-60_000);
		expect(() => meter.claim("b".repeat(64), h.identity)).toThrow("clock moved before");
		expect(readFileSync(h.file, "utf8")).toBe(before);
		h.advance(60_000);
		expect(meter.accountingWait(key)).toBe(0);
	});

	it("keeps the physical claim until an observation timestamp ahead of the clock becomes current", () => {
		const h = setup();
		const meter = h.meter();
		const token = meter.claim(key, h.identity);
		const before = readFileSync(h.file, "utf8");
		for (const invalid of [undefined, -1, 0.5, MAX_DATE_EPOCH_MS + 1]) {
			expect(() => meter.settle(key, token, true, 1, invalid)).toThrow("valid observation time");
		}
		expect(readFileSync(h.file, "utf8")).toBe(before);
		const observedAt = h.now() + 1000;
		expect(() => meter.settle(key, token, true, 1, observedAt)).toThrow(
			"clock moved before the response observation",
		);
		expect(readFileSync(h.file, "utf8")).toBe(before);
		h.advance(1000);
		meter.settle(key, token, true, 1, observedAt);
		expect(JSON.parse(readFileSync(h.file, "utf8")).usd).toBe(1);
	});

	it("rechecks the daily spend limit while claiming a different identity", () => {
		const h = setup();
		const meter = h.meter();
		const token = meter.claim(key, h.identity);
		meter.settle(key, token, true, 100, h.now());
		expect(() => h.meter().claim("b".repeat(64), h.identity)).toThrow(ContinuousChatAccountingBusy);
	});

	it.each(["hold", "claim", "attempt"] as const)(
		"keeps the validated day for %s when the clock rolls back",
		(operation) => {
			const h = setup();
			const normal = new ContinuousChatSpendMeter(h.file, () => 100, h.timers, h.owners, undefined, h.journal);
			const reserved = operation === "attempt" ? normal.claim("b".repeat(64), h.identity) : undefined;
			const meter = h.meter();
			const token = meter.claim(key, h.identity);
			meter.settle(key, token, true, 100, h.now());
			let armed = false;
			const timers = {
				...h.timers,
				now: () => {
					const current = h.now();
					if (armed) {
						armed = false;
						h.advance(-86_400_000);
					}
					return current;
				},
			};
			const changing = new ContinuousChatSpendMeter(
				h.file,
				() => {
					if (operation === "hold") armed = true;
					else h.advance(-86_400_000);
					return 100;
				},
				timers,
				h.owners,
				undefined,
				h.journal,
			);
			if (operation === "hold") expect(changing.hold()).toContain("paused for today");
			else if (operation === "claim")
				expect(() => changing.claim("b".repeat(64), h.identity)).toThrow(ContinuousChatAccountingBusy);
			else expect(() => changing.attempt("b".repeat(64), reserved!)).toThrow(ContinuousChatAccountingBusy);
			expect(() => normal.hold()).toThrow("clock moved before");
			h.advance(86_520_000);
			expect(normal.hold()).toBeUndefined();
			if (reserved) expect(() => normal.attempt("b".repeat(64), reserved)).not.toThrow();
			else expect(() => normal.claim("c".repeat(64), h.identity)).not.toThrow();
		},
	);

	it.each(["subscription", "flight"] as const)("restarts safely after a failed %s write", (stage) => {
		const h = setup();
		const sidecar = `${h.file}.subscriptions.json`;
		let failing = false;
		const fs: FaultableFs = {
			...nodeFs,
			renameSync: (from, to) => {
				if (failing && to === (stage === "flight" ? h.file : sidecar)) throw new Error("write refused");
				nodeFs.renameSync(from, to);
			},
		};
		const meter = new ContinuousChatSpendMeter(h.file, () => 100, h.timers, h.owners, fs, h.journal);
		const token = meter.claim(key, h.identity, false);
		failing = true;
		expect(() => meter.attempt(key, token, false)).toThrow("write refused");
		expect(JSON.parse(readFileSync(h.file, "utf8")).circuits[key].status).toBe("reserved");
		if (stage === "flight") expect(readFileSync(sidecar, "utf8")).toContain(token);
		h.standing("dead");
		const restarted = new ContinuousChatSpendMeter(h.file, () => 100, h.timers, h.owners, undefined, h.journal);
		expect(restarted.accountingWait(key)).toBe(120_000);
		h.standing("alive");
		h.advance(120_000);
		const next = restarted.claim(key, h.identity, false);
		restarted.attempt(key, next, false);
		expect(JSON.parse(readFileSync(sidecar, "utf8")).attempts).toEqual({ [next]: sha256Json(h.identity) });
	});

	it.each(["missing", "malformed", "mismatched"] as const)(
		"keeps a v3 unknown inspectable and fenced with %s subscription evidence",
		(problem) => {
			const h = setup();
			const meter = new ContinuousChatSpendMeter(h.file, () => 100, h.timers, h.owners, undefined, h.journal);
			const token = meter.claim(key, h.identity, false);
			meter.attempt(key, token, false);
			meter.settle(key, token, false, undefined, undefined, true, false);
			expect(meter.inspectUnresolved()).toMatchObject([{ token, ownerActionable: false }]);
			const sidecar = `${h.file}.subscriptions.json`;
			if (problem === "missing") rmSync(sidecar);
			else if (problem === "malformed") writeFileSync(sidecar, "{");
			else writeFileSync(sidecar, JSON.stringify({ version: 1, attempts: { [token]: "f".repeat(64) } }));
			const restarted = h.meter();
			expect(restarted.inspectUnresolved()).toMatchObject([{ token, ownerActionable: true }]);
			expect(() => restarted.hold(false)).toThrow(ContinuousChatAccountingUnresolved);
		},
	);

	it.each(["count", "bytes"] as const)("exposes one subscription hold only when %s capacity is exhausted", (limit) => {
		const h = setup();
		const meter = new ContinuousChatSpendMeter(h.file, () => 100, h.timers, h.owners, undefined, h.journal);
		const identity =
			limit === "bytes"
				? { ...h.identity, sessionFile: join(h.identity.sessionFile, "a".repeat(3500)) }
				: h.identity;
		const circuits: Record<string, unknown> = {};
		const attempts: Record<string, string> = {};
		const save = () =>
			JSON.stringify({ schemaVersion: 3, day: "2026-01-01", usd: 0, archivedMeasuredUsd: 0, circuits });
		for (let index = 0; index < MAX_CIRCUITS; index++) {
			const id = index.toString(16).padStart(64, "0");
			const token = `11111111-1111-4111-8111-${index.toString(16).padStart(12, "0")}`;
			circuits[id] = { status: "unknown", token, identity };
			if (Buffer.byteLength(save()) > MAX_STATE_BYTES) {
				delete circuits[id];
				break;
			}
			attempts[token] = sha256Json(identity);
		}
		writeFileSync(h.file, save());
		writeFileSync(`${h.file}.subscriptions.json`, JSON.stringify({ version: 1, attempts }));
		const count = Object.keys(circuits).length;
		if (limit === "bytes") {
			expect(count).toBeLessThan(MAX_CIRCUITS);
			expect(() => meter.claim(key, identity, false)).toThrow("full of active or held requests");
		}
		expect(() => meter.hold(false)).toThrow(ContinuousChatAccountingUnresolved);
		const holds = meter.inspectUnresolved().filter((entry) => entry.ownerActionable);
		expect(holds).toHaveLength(1);
		expect(meter.acknowledgeUnresolved()).toEqual({ cleared: 1, remaining: 0, tokens: [holds[0]!.token] });
		expect(meter.inspectUnresolved()).toHaveLength(count - 1);
		expect(meter.acknowledgeUnresolved().cleared).toBe(0);
		expect(meter.hold(false)).toBeUndefined();
		if (limit === "count") expect(meter.claim(key, identity, false)).toBeTypeOf("string");
	});

	it("prunes only expired holds when circuit capacity is exhausted", () => {
		const h = setup();
		const until = Date.UTC(2026, 0, 2, 0, 1, 0);
		const circuits = Object.fromEntries(
			Array.from({ length: 256 }, (_, index) => [
				index.toString(16).padStart(64, "0"),
				{ status: "held", token: "11111111-1111-1111-1111-111111111111", until },
			]),
		);
		writeFileSync(
			h.file,
			JSON.stringify({ schemaVersion: 2, day: "2026-01-01", usd: 1, archivedMeasuredUsd: 3, circuits }),
		);
		expect(() => h.meter().claim(key, h.identity)).toThrow("full of active or held requests");
		h.advance(120_000);
		expect(h.meter().claim(key, h.identity)).toEqual(expect.any(String));
		expect(JSON.parse(readFileSync(h.file, "utf8"))).toMatchObject({ usd: 1, archivedMeasuredUsd: 3 });
	});

	it("prunes clean expired holds on UTC day rollover while keeping active and unexpired entries", () => {
		const h = setup();
		const expiredKey = "1".repeat(64);
		const unexpiredKey = "2".repeat(64);
		const pendingKey = "3".repeat(64);
		const liveKey = "4".repeat(64);
		const token = "11111111-1111-1111-1111-111111111111";
		const unexpiredToken = "22222222-2222-2222-2222-222222222222";
		const pendingToken = "33333333-3333-3333-3333-333333333333";
		const expiredUntil = Date.UTC(2026, 0, 1, 23, 0, 0);
		const unexpiredUntil = Date.UTC(2026, 0, 2, 1, 0, 0);
		writeFileSync(
			h.file,
			JSON.stringify({
				schemaVersion: 3,
				day: "2026-01-01",
				usd: 2,
				archivedMeasuredUsd: 1,
				circuits: {
					[expiredKey]: { status: "held", token, until: expiredUntil },
					[unexpiredKey]: { status: "held", token: unexpiredToken, until: unexpiredUntil },
					[pendingKey]: {
						status: "held",
						token: pendingToken,
						until: expiredUntil,
						pendingCancel: h.identity,
					},
				},
			}),
		);
		h.journal.cancelUndispatched = () => {
			throw new Error("cancel unavailable");
		};
		h.advance(120_000); // 2026-01-02T00:01:00Z
		const meter = h.meter();
		const liveToken = meter.claim(liveKey, h.identity);
		const observedAtMs = Date.UTC(2026, 0, 2, 0, 1, 0);
		meter.settle(liveKey, liveToken, true, 0.5, observedAtMs, true, true);
		const saved = JSON.parse(readFileSync(h.file, "utf8")) as {
			day: string;
			usd: number;
			archivedMeasuredUsd: number;
			circuits: Record<string, unknown>;
		};
		expect(saved.day).toBe("2026-01-02");
		expect(saved.archivedMeasuredUsd).toBe(3);
		expect(saved.usd).toBe(0.5);
		expect(saved.circuits[expiredKey]).toBeUndefined();
		expect(saved.circuits[unexpiredKey]).toBeDefined();
		expect(saved.circuits[pendingKey]).toBeDefined();
		expect(saved.circuits[liveKey]).toBeDefined();
	});

	it("prunes expired clean holds during reconcile/claim on the same UTC day", () => {
		const h = setup();
		const expiredKey = "a".repeat(64);
		const unexpiredKey = "b".repeat(64);
		const token = "11111111-1111-1111-1111-111111111111";
		const expiredUntil = Date.UTC(2026, 0, 1, 23, 59, 0);
		const unexpiredUntil = Date.UTC(2026, 0, 2, 0, 5, 0);
		writeFileSync(
			h.file,
			JSON.stringify({
				schemaVersion: 3,
				day: "2026-01-02",
				usd: 0,
				archivedMeasuredUsd: 0,
				circuits: {
					[expiredKey]: { status: "held", token, until: expiredUntil },
					[unexpiredKey]: { status: "held", token: "22222222-2222-2222-2222-222222222222", until: unexpiredUntil },
				},
			}),
		);
		h.advance(120_000); // 2026-01-02T00:01:00Z
		h.meter().hold();
		const saved = JSON.parse(readFileSync(h.file, "utf8")) as { circuits: Record<string, unknown> };
		expect(saved.circuits[expiredKey]).toBeUndefined();
		expect(saved.circuits[unexpiredKey]).toBeDefined();
	});

	it("bounds each local scan and preserves fresh and deferred claim order across batches", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-local-scan-"));
		directories.push(dir);
		const store = new ContinuousChatStore({ agentDir: dir, projectKey: "0123456789abcdef" });
		await store.acquireRuntimeLease({ label: "scan", onLost: () => {} });
		try {
			await store.appendMany(
				Array.from({ length: 20 }, (_, id) => ({
					kind: "user" as const,
					text: id === 19 ? "short" : "x".repeat(700),
					sourceKey: `scan-${id}`,
					date: "2026-12-22T00:00:00.000Z",
				})),
			);
			const fresh = { firstMessage: 1, end: 2 };
			expect(await store.claimWork(fresh)).toBe("advanced");
			expect((await store.readQueue()).nextLeaf).toBe(1);
			expect(await store.claimWork(fresh)).toMatchObject({ level: 0, ordinal: 1 });
			expect(await store.claimWork("local")).toBe("advanced");
			expect(await store.readQueue()).toMatchObject({ nextLeaf: 18, running: [{ ordinal: 1 }] });
			expect(await store.claimWork("local")).toMatchObject({ level: 0, ordinal: 19 });
			expect(await store.claimWork("all")).toMatchObject({ level: 0, ordinal: 0 });
		} finally {
			await store.releaseRuntimeLease();
		}
	});

	it("exposes batchPending on snapshotTurn and admits bounded metered backlog catch-up", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-batch-pending-"));
		// Finished hooks run in reverse order, even if the test times out before idle.
		onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
		const store = new ContinuousChatStore({ agentDir: dir, projectKey: "0123456789abcdef" });
		await store.acquireRuntimeLease({ label: "test-session", onLost: () => {} });
		const makeBatch = (offset: number, count: number) =>
			Array.from({ length: count }, (_, i) => ({
				kind: "user" as const,
				text: "x".repeat(700),
				sourceKey: `hist-${offset + i}`,
				date: "2026-12-22T00:00:00.000Z",
			}));
		try {
			await store.appendMany(makeBatch(0, 4));
			expect((await store.snapshotTurn()).batchPending).toBe(false);
			// Cross CONTINUOUS_CHAT_CAUSAL_VIEW_HIGH_BYTES (32,000 bytes) with unsummarized pending leaf lines.
			const batchSize = 240;
			for (let batch = 0; batch < 4; batch++) {
				await store.appendMany(makeBatch(4 + batch * batchSize, batchSize));
			}
			expect((await store.snapshotTurn()).batchPending).toBe(true);
		} finally {
			await store.releaseRuntimeLease();
		}

		const started: number[] = [];
		const runtime = await ContinuousChatRuntime.open({
			store: new ContinuousChatStore({ agentDir: dir, projectKey: "0123456789abcdef" }),
			prefixHead: () => ({ systemPrompt: "", tools: [] }),
			warn: vi.fn(),
			port: {
				open: (_prefix, target) => ({
					send: async () => {
						started.push(target.ordinal);
						return "summary";
					},
				}),
			},
		});
		const idle = Promise.withResolvers<void>();
		const unsubscribe = runtime.subscribe((event) => {
			if (event.type === "failed") idle.reject(new Error(event.reason));
			if (event.type === "idle") idle.resolve();
		});
		onTestFinished(async () => {
			unsubscribe();
			await runtime.stop();
		});
		(await runtime.reserveTurnBoundary()).release();
		runtime.start();
		await idle.promise;
		expect(started).toHaveLength(MAX_SUMMARY_REQUESTS_PER_WAVE);
		expect(new Set(started).size).toBe(MAX_SUMMARY_REQUESTS_PER_WAVE);
	});
});
