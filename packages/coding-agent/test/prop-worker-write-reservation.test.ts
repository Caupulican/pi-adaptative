import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalWorkerProcessOwnerId } from "../src/core/delegation/worker-process-owner.ts";
import {
	validateWorkerWriteReservationScopes,
	type WorkerWriteReservationLease,
	WorkerWriteReservationScopeError,
	WorkerWriteReservationStore,
} from "../src/core/delegation/worker-write-reservation.ts";

interface ModelLease {
	lease: WorkerWriteReservationLease;
	execId: string;
	scopes: string[];
	tupleKey: string;
}

interface ReservationModel {
	leases: ModelLease[];
}

interface ReservationEnv {
	store: WorkerWriteReservationStore;
	repoRoot: string;
	execRoots: Record<"repo" | "wt1", string>;
}

const OWNER_A = createLocalWorkerProcessOwnerId(1001, "11111111-1111-4111-8111-111111111111");
const OWNER_B = createLocalWorkerProcessOwnerId(1002, "22222222-2222-4222-8222-222222222222");

function scopesOverlap(a: readonly string[], b: readonly string[]): boolean {
	for (const sa of a) {
		for (const sb of b) {
			if (sa === sb || sa.startsWith(`${sb}/`) || sb.startsWith(`${sa}/`)) {
				return true;
			}
		}
	}
	return false;
}

class AcquireWriteCmd implements fc.Command<ReservationModel, ReservationEnv> {
	readonly ownerTag: "A" | "B";
	readonly execTag: "repo" | "wt1";
	readonly taskNum: number;
	readonly relScopes: readonly string[];
	readonly fencingToken: number;
	constructor(
		ownerTag: "A" | "B",
		execTag: "repo" | "wt1",
		taskNum: number,
		relScopes: readonly string[],
		fencingToken: number,
	) {
		this.ownerTag = ownerTag;
		this.execTag = execTag;
		this.taskNum = taskNum;
		this.relScopes = relScopes;
		this.fencingToken = fencingToken;
	}
	check(): boolean {
		return true;
	}
	run(m: ReservationModel, r: ReservationEnv): void {
		const ownerId = this.ownerTag === "A" ? OWNER_A : OWNER_B;
		const execRoot = r.execRoots[this.execTag];
		const absScopes = this.relScopes.map((s) => join(execRoot, s));
		const taskId = `task-${this.taskNum}`;
		const attemptId = `attempt-${this.taskNum}`;
		const tupleKey = `${ownerId}|${taskId}|${attemptId}|${this.fencingToken}`;

		const sortedScopes = [...new Set(absScopes)].sort();
		const matching = m.leases.find((l) => l.tupleKey === tupleKey);

		const res = r.store.acquire({
			parentSessionId: "parent-prop",
			ownerId,
			taskId,
			attemptId,
			fencingToken: this.fencingToken,
			access: "write",
			workspace: {
				repositoryRoot: r.repoRoot,
				executionRoot: execRoot,
				...(this.execTag === "wt1" ? { isolatedWorktreeId: "wt1" } : {}),
			},
			writeScopes: absScopes,
		});

		if (matching) {
			const sameShape =
				matching.execId === this.execTag &&
				matching.scopes.length === sortedScopes.length &&
				matching.scopes.every((s, idx) => s === sortedScopes[idx]);
			if (sameShape) {
				expect(res.kind).toBe("granted");
			} else {
				expect(res.kind).toBe("blocked");
				if (res.kind === "blocked") {
					expect(res.reasonCode).toBe("attempt_reservation_conflict");
				}
			}
			return;
		}

		const conflicts = m.leases.some((l) => l.execId === this.execTag && scopesOverlap(l.scopes, sortedScopes));
		if (conflicts) {
			expect(res.kind).toBe("blocked");
			if (res.kind === "blocked") {
				expect(res.reasonCode).toBe("overlapping_write_scope");
			}
			return;
		}

		expect(res.kind).toBe("granted");
		if (res.kind === "granted" && res.lease) {
			m.leases.push({
				lease: res.lease,
				execId: this.execTag,
				scopes: sortedScopes,
				tupleKey,
			});
		}
	}
	toString(): string {
		return `AcquireWrite(${this.ownerTag}, ${this.execTag}, t${this.taskNum}, fence=${this.fencingToken}, [${this.relScopes.join(",")}])`;
	}
}

class ReleaseCmd implements fc.Command<ReservationModel, ReservationEnv> {
	readonly indexPick: number;
	readonly staleFence: boolean;
	constructor(indexPick: number, staleFence: boolean) {
		this.indexPick = indexPick;
		this.staleFence = staleFence;
	}
	check(m: Readonly<ReservationModel>): boolean {
		return m.leases.length > 0;
	}
	run(m: ReservationModel, r: ReservationEnv): void {
		const idx = this.indexPick % m.leases.length;
		const target = m.leases[idx]!;
		const leaseArg: WorkerWriteReservationLease = this.staleFence
			? { ...target.lease, fencingToken: target.lease.fencingToken + 999 }
			: target.lease;
		const res = r.store.release(leaseArg);
		if (this.staleFence) {
			expect(res.kind).toBe("stale_fence");
			return;
		}
		expect(res.kind).toBe("released");
		m.leases.splice(idx, 1);
	}
	toString(): string {
		return `Release(idx=${this.indexPick}, stale=${this.staleFence})`;
	}
}

describe("prop: WorkerWriteReservationStore isolation, scope validation, and fencing", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects escaping write scopes before persistence", () => {
		const escapeArb = fc.constantFrom("../outside.ts", "../../etc/passwd", "/tmp/unrelated/file.ts");
		fc.assert(
			fc.property(escapeArb, (badScope) => {
				const base = mkdtempSync(join(tmpdir(), "pi-prop-resv-esc-"));
				tempDirs.push(base);
				const execRoot = join(base, "repo");
				mkdirSync(execRoot, { recursive: true });
				const validation = validateWorkerWriteReservationScopes([resolve(execRoot, badScope)], execRoot);
				expect(validation.ok).toBe(false);

				const store = new WorkerWriteReservationStore({
					agentDir: join(base, "agent"),
					watchDirectory: () => ({ close() {} }) as never,
				});
				expect(() =>
					store.acquire({
						parentSessionId: "p1",
						ownerId: OWNER_A,
						taskId: "t1",
						attemptId: "a1",
						fencingToken: 1,
						access: "write",
						workspace: { repositoryRoot: execRoot, executionRoot: execRoot },
						writeScopes: [resolve(execRoot, badScope)],
					}),
				).toThrow(WorkerWriteReservationScopeError);
			}),
			{ numRuns: 15 },
		);
	});

	it("enforces disjoint active scopes per executionIdentity and fence-checked releases", () => {
		const scopePool = ["src", "src/a.ts", "src/b.ts", "docs/readme.md", "test/unit"];
		const cmds = fc.commands(
			[
				fc
					.tuple(
						fc.constantFrom<"A" | "B">("A", "B"),
						fc.constantFrom<"repo" | "wt1">("repo", "wt1"),
						fc.integer({ min: 1, max: 4 }),
						fc.uniqueArray(fc.constantFrom(...scopePool), { minLength: 1, maxLength: 2 }),
						fc.integer({ min: 1, max: 3 }),
					)
					.map(([o, e, t, s, f]) => new AcquireWriteCmd(o, e, t, s, f)),
				fc.tuple(fc.integer({ min: 0, max: 10 }), fc.boolean()).map(([i, stale]) => new ReleaseCmd(i, stale)),
			],
			{ maxCommands: 20 },
		);

		fc.assert(
			fc.property(cmds, (commands) => {
				const base = mkdtempSync(join(tmpdir(), `pi-prop-resv-${randomUUID().slice(0, 8)}-`));
				tempDirs.push(base);
				const repoRoot = join(base, "repo");
				const wt1Root = join(base, "wt1");
				mkdirSync(join(repoRoot, "src"), { recursive: true });
				mkdirSync(join(wt1Root, "src"), { recursive: true });

				const env: ReservationEnv = {
					store: new WorkerWriteReservationStore({
						agentDir: join(base, "agent"),
						watchDirectory: () => ({ close() {} }) as never,
					}),
					repoRoot,
					execRoots: { repo: repoRoot, wt1: wt1Root },
				};
				const model: ReservationModel = { leases: [] };
				fc.modelRun(() => ({ model, real: env }), commands);
			}),
			{ numRuns: 45 },
		);
	});
});
