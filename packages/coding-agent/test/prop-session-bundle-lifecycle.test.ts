import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
	inspectSessionBundleRetention,
	markSessionBundleRemoving,
	type OrchestrationHome,
	ownerOrchestrationHome,
	pendingSessionBundleRetention,
	reserveSessionBundleDeletion,
	type SessionBundleDeletionPolicy,
	type SessionBundleDeletionReservation,
	sessionBundleDeletionPolicy,
	settleSessionBundleDeletion,
	withPermanentSessionBundleDeletion,
	withSessionBundleRetention,
} from "../src/kernel/session/session-bundle-lifecycle.ts";

interface BundleModel {
	tombstone: "none" | "retention_reserved" | "retention_removing" | "permanent";
	active: SessionBundleDeletionReservation | undefined;
	staleTokens: SessionBundleDeletionReservation[];
}

interface BundleEnv {
	home: OrchestrationHome;
	sessionId: string;
}

class ReserveCmd implements fc.Command<BundleModel, BundleEnv> {
	readonly policy: SessionBundleDeletionPolicy;
	readonly requireExistingRetention: boolean;
	constructor(policy: SessionBundleDeletionPolicy, requireExistingRetention: boolean) {
		this.policy = policy;
		this.requireExistingRetention = requireExistingRetention;
	}
	check(m: Readonly<BundleModel>): boolean {
		return m.active === undefined;
	}
	run(m: BundleModel, r: BundleEnv): void {
		const res = reserveSessionBundleDeletion(
			r.home,
			r.sessionId,
			this.policy,
			() => true,
			this.requireExistingRetention,
		);
		const shouldFail =
			(this.requireExistingRetention && m.tombstone !== "retention_removing") ||
			(m.tombstone === "permanent" && this.policy === "retention");
		if (shouldFail) {
			expect(res).toBeUndefined();
			return;
		}
		expect(res).toBeDefined();
		if (!res) return;
		m.active = res;
		if (this.policy === "permanent") {
			m.tombstone = "permanent";
		} else if (m.tombstone === "none") {
			m.tombstone = "retention_reserved";
		}
		expect(sessionBundleDeletionPolicy(r.home, r.sessionId)).toBe(this.policy);
	}
	toString(): string {
		return `Reserve(${this.policy}, reqExisting=${this.requireExistingRetention})`;
	}
}

class MarkRemovingCmd implements fc.Command<BundleModel, BundleEnv> {
	check(m: Readonly<BundleModel>): boolean {
		return m.active !== undefined && m.tombstone !== "permanent";
	}
	run(m: BundleModel, r: BundleEnv): void {
		if (!m.active) return;
		markSessionBundleRemoving(r.home, m.active);
		m.tombstone = "retention_removing";
		expect(pendingSessionBundleRetention(r.home, r.sessionId)).toBe("removing");
	}
	toString(): string {
		return "MarkRemoving";
	}
}

class WithReservedWorkCmd implements fc.Command<BundleModel, BundleEnv> {
	check(m: Readonly<BundleModel>): boolean {
		return m.active !== undefined;
	}
	run(m: BundleModel, r: BundleEnv): void {
		if (!m.active) return;
		if (m.tombstone === "permanent") {
			const val = withPermanentSessionBundleDeletion(r.home, m.active, () => 42);
			expect(val).toBe(42);
		} else {
			const val = withSessionBundleRetention(r.home, r.sessionId, m.active, () => 43);
			expect(val).toBe(43);
		}
	}
	toString(): string {
		return "WithReservedWork";
	}
}

class StaleTokenCmd implements fc.Command<BundleModel, BundleEnv> {
	check(m: Readonly<BundleModel>): boolean {
		return m.staleTokens.length > 0;
	}
	run(m: BundleModel, r: BundleEnv): void {
		const stale = m.staleTokens[0];
		if (!stale) return;
		expect(() => withSessionBundleRetention(r.home, r.sessionId, stale, () => 1)).toThrow();
	}
	toString(): string {
		return "StaleToken";
	}
}

class SettleCmd implements fc.Command<BundleModel, BundleEnv> {
	readonly outcome: "removed" | "deferred" | "retained" | "released";
	constructor(outcome: "removed" | "deferred" | "retained" | "released") {
		this.outcome = outcome;
	}
	check(m: Readonly<BundleModel>): boolean {
		return m.active !== undefined;
	}
	run(m: BundleModel, r: BundleEnv): void {
		const reservation = m.active;
		if (!reservation) return;
		const cannotRelease = this.outcome === "released" && m.tombstone !== "retention_reserved";
		if (cannotRelease) {
			expect(() => settleSessionBundleDeletion(r.home, reservation, this.outcome)).toThrow();
			m.staleTokens.push(reservation);
			m.active = undefined;
			return;
		}
		settleSessionBundleDeletion(r.home, reservation, this.outcome);
		m.staleTokens.push(reservation);
		m.active = undefined;
		if (m.tombstone !== "permanent") {
			if (
				this.outcome === "removed" ||
				this.outcome === "released" ||
				(this.outcome === "deferred" && m.tombstone === "retention_reserved")
			) {
				m.tombstone = "none";
				expect(sessionBundleDeletionPolicy(r.home, r.sessionId)).toBeUndefined();
			} else {
				m.tombstone = "retention_removing";
			}
		}
	}
	toString(): string {
		return `Settle(${this.outcome})`;
	}
}

class InspectRetentionCmd implements fc.Command<BundleModel, BundleEnv> {
	check(m: Readonly<BundleModel>): boolean {
		return m.active === undefined;
	}
	run(m: BundleModel, r: BundleEnv): void {
		const status = inspectSessionBundleRetention(r.home, r.sessionId);
		if (m.tombstone === "none" || m.tombstone === "permanent") {
			expect(status.kind).toBe("none");
		} else if (m.tombstone === "retention_reserved") {
			expect(status.kind).toBe("released");
			m.tombstone = "none";
		} else {
			expect(status.kind).toBe("pending");
		}
	}
	toString(): string {
		return "InspectRetention";
	}
}

describe("prop: session-bundle-lifecycle deletion ownership & phase invariants", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("preserves tombstone monotonicity, irreversible removing phase, and exclusive token custody", () => {
		const cmds = fc.commands(
			[
				fc
					.tuple(fc.constantFrom<SessionBundleDeletionPolicy>("retention", "permanent"), fc.boolean())
					.map(([p, req]) => new ReserveCmd(p, req)),
				fc.constant(new MarkRemovingCmd()),
				fc.constant(new WithReservedWorkCmd()),
				fc.constant(new StaleTokenCmd()),
				fc
					.constantFrom<"removed" | "deferred" | "retained" | "released">(
						"removed",
						"deferred",
						"retained",
						"released",
					)
					.map((o) => new SettleCmd(o)),
				fc.constant(new InspectRetentionCmd()),
			],
			{ maxCommands: 20 },
		);

		fc.assert(
			fc.property(cmds, (commands) => {
				const dir = mkdtempSync(join(tmpdir(), "pi-prop-bundle-"));
				tempDirs.push(dir);
				const env: BundleEnv = {
					home: ownerOrchestrationHome(dir),
					sessionId: "11111111-1111-4111-8111-111111111111",
				};
				const model: BundleModel = {
					tombstone: "none",
					active: undefined,
					staleTokens: [],
				};
				try {
					fc.modelRun(() => ({ model, real: env }), commands);
				} finally {
					if (model.active) {
						try {
							settleSessionBundleDeletion(env.home, model.active, "retained");
						} catch {
							// Already settled/consumed
						}
					}
				}
			}),
			{ numRuns: 45 },
		);
	});
});
