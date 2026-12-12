import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { renderAutoLearnPrompt } from "../src/core/learning/auto-learn-prompt.ts";
import { getAutoLearnPreset } from "../src/core/learning/auto-learn-settings.ts";
import {
	AutoLearnController,
	type AutoLearnControllerDeps,
	pruneAutoLearnConversationHistory,
} from "../src/modes/interactive/auto-learn-controller.ts";

it("prunes old learner artifacts only with confirmed session identity and no live owner", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-learner-history-"));
	try {
		const dataDir = join(root, "history");
		const active = join(dataDir, "sessions", "running");
		mkdirSync(active, { recursive: true });
		const header = (id: string) => `${JSON.stringify({ type: "session", id })}\n`;
		const retained = [
			[join(dataDir, "fake_auto-learn-old.jsonl"), "{"],
			[join(dataDir, "user_auto-learn-old.jsonl"), header("ordinary")],
			[join(dataDir, "current.jsonl"), header("auto-learn-current")],
			[join(active, "pending.jsonl"), header("auto-learn-pending")],
			[join(dataDir, "running.log"), "active"],
		] as const;
		for (const [path, content] of retained) writeFileSync(path, content);
		const expired = ["old.log", "old.prompt.md", "old.jsonl"];
		for (const name of expired) writeFileSync(join(dataDir, name), header("auto-learn-old"));
		const result = pruneAutoLearnConversationHistory({
			dataDir,
			accountingDir: join(root, "charges"),
			now: Date.now() + 60_000,
			retentionMs: 1000,
			activeRunIds: ["running"],
			activeSessionIds: ["auto-learn-current"],
		});
		expect(result).toEqual({ promptFiles: 1, logFiles: 1, sessionFiles: 1, errors: 1 });
		for (const [path] of retained) expect(existsSync(path)).toBe(true);
		for (const name of expired) expect(existsSync(join(dataDir, name))).toBe(false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("keeps unreadable reservations intact instead of treating them as an empty tenant", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-learner-ledger-"));
	try {
		const ledger = join(root, "state.json");
		const controller = new AutoLearnController({
			getSessionManager: () => ({ getCwd: () => root }),
			getSession: () => ({ sessionId: "owner" }),
		} as unknown as AutoLearnControllerDeps);
		controller.getAutoLearnDataDir = () => root;
		for (const corrupt of ["{", "null", '{"runs":[]}', '{"runs":{"active":{"tenant":"owner","status":"running"}}}']) {
			writeFileSync(ledger, corrupt);
			expect(() => controller.getRunStatus(getAutoLearnPreset("full"))).toThrow();
			expect(readFileSync(ledger, "utf-8")).toBe(corrupt);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("offers only settings with live consumers to the manual learner", () => {
	const prompt = renderAutoLearnPrompt("", getAutoLearnPreset("full"));
	expect(prompt).toContain("Trigger: manual.");
	expect(prompt).toContain('"key":"leaseMinutes|maxConcurrentLearners|reflectionReview|complexTaskToolCalls"');
});
