import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	ACCOUNT_WINDOW_SEED,
	AccountWindows,
	STALE_CONGESTION_DECAY_MS,
} from "../src/core/fleet/capacity/account-window.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
	const dir = mkdtempSync(join(tmpdir(), "pi-account-window-decay-"));
	dirs.push(dir);
	return dir;
}

function writeAccounts(dir: string, accounts: Record<string, unknown>) {
	const folder = join(dir, "state", "fleet");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "accounts.json"), JSON.stringify({ v: 1, accounts }));
}

describe("AccountWindows stale ssthresh decay and TimeClip guard", () => {
	it("ignores corrupted out-of-range timestamps without throwing RangeError", () => {
		const dir = tempDir();
		writeAccounts(dir, {
			badBlock: { w: 2, ssthresh: 1, lastDecreaseAt: 1_000, updatedAt: 1_000, blockedUntil: 1e20 },
			badDecrease: { w: 1, ssthresh: 1, lastDecreaseAt: 1e20, updatedAt: 1_000 },
		});
		const windows = new AccountWindows(dir);
		const caller = { now: () => 2_000, ceiling: () => 8 };
		expect(() => windows.term("badBlock", undefined, caller)).not.toThrow();
		expect(windows.term("badBlock", undefined, caller).room).toBe(2);
		expect(windows.term("badDecrease", undefined, caller).room).toBe(ACCOUNT_WINDOW_SEED);
	});

	it("restores stale ssthresh toward seed*2 then ceiling while keeping lastDecreaseAt unchanged", async () => {
		const dir = tempDir();
		const decreaseAt = 1_000_000;
		writeAccounts(dir, {
			acct: { w: 1, ssthresh: 1, lastDecreaseAt: decreaseAt, updatedAt: decreaseAt },
		});
		const windows = new AccountWindows(dir);
		const afterOneWindow = { now: () => decreaseAt + STALE_CONGESTION_DECAY_MS, ceiling: () => 16 };
		const first = windows.snapshot(afterOneWindow).find((row) => row.accountKey === "acct");
		expect(first?.ssthresh).toBe(ACCOUNT_WINDOW_SEED);

		// A foreground success (!inUse) lifts w back toward ACCOUNT_WINDOW_SEED when stale.
		const settle = windows.begin("acct", afterOneWindow);
		settle({ kind: "success" });
		expect(windows.snapshot(afterOneWindow).find((row) => row.accountKey === "acct")?.window).toBe(2);

		const afterTwoWindows = { now: () => decreaseAt + 2 * STALE_CONGESTION_DECAY_MS, ceiling: () => 16 };
		const second = windows.snapshot(afterTwoWindows).find((row) => row.accountKey === "acct");
		expect(second?.ssthresh).toBe(16);

		await Promise.resolve();
		// Persisted file keeps lastDecreaseAt intact and advances updatedAt so stale peers cannot resurrect ssthresh=1.
		const onDisk = JSON.parse(readFileSync(join(dir, "state", "fleet", "accounts.json"), "utf8")) as {
			accounts: Record<string, { lastDecreaseAt: number; updatedAt: number; ssthresh: number }>;
		};
		expect(onDisk.accounts.acct?.lastDecreaseAt).toBe(decreaseAt);
		expect(onDisk.accounts.acct?.updatedAt).toBe(afterTwoWindows.now());
		expect(onDisk.accounts.acct?.ssthresh).toBe(16);
	});
});
