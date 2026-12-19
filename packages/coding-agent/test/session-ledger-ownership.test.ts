import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readGoalMailSpentUsd, WorkerMailLedger } from "../src/core/delegation/worker-mail-ledger.ts";
import { deleteForegroundSessionBundle } from "../src/core/session-artifact-bundle.ts";
import { ownerOrchestrationHome } from "../src/core/storage/agent-paths.ts";
import { readSessionLedger } from "../src/core/storage/session-ledger.ts";
import { readSessionWatchWork, SessionWatchLedger } from "../src/core/watches/session-watch-ledger.ts";

it("distinguishes absent ledgers, malformed data and invalid paths", () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-ledger-read-"));
	try {
		const file = join(directory, "mail.json");
		expect(readSessionLedger(file, 1)).toBeUndefined();
		writeFileSync(file, "");
		expect(readSessionLedger(file, 1)).toBeNull();
		expect(() => readSessionLedger(`${file}\0`, 1)).toThrow();
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("keeps observation read-only, recovers only malformed ledgers and deletes the session's own files together", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-ledgers-"));
	try {
		const sessionPath = join(agentDir, "work.jsonl");
		const mail = join(agentDir, "work.worker-mail.json");
		const watch = join(agentDir, "work.watches.json");
		writeFileSync(
			sessionPath,
			`${JSON.stringify({ type: "session", id: "work", cwd: agentDir, timestamp: new Date().toISOString() })}\n`,
		);
		writeFileSync(mail, "{");
		writeFileSync(watch, '{"version":99}');
		writeFileSync(join(agentDir, "work.other.watches.json"), "{}");
		expect(readGoalMailSpentUsd(sessionPath, "work", "goal")).toBe(0);
		expect(readSessionWatchWork(sessionPath, 20)).toEqual({ live: 0, owed: false });
		expect(readFileSync(mail, "utf8")).toBe("{");
		const warnings: string[] = [];
		const deps = { now: () => 20, warn: (message: string) => warnings.push(message) };
		new SessionWatchLedger({ ...deps, sessionId: "work", path: () => watch });
		const openMail = () =>
			new WorkerMailLedger({
				...deps,
				sessionId: () => "work",
				sessionFile: () => sessionPath,
				replyTurnOver: () => false,
			}).goalSpentUsd("goal");
		expect(openMail()).toBe(0);
		writeFileSync(mail, "[");
		expect(openMail()).toBe(0);
		expect(warnings).toHaveLength(3);
		expect(readFileSync(watch, "utf8")).toBe('{"version":99}');
		expect(readFileSync(mail, "utf8")).toBe("[");
		const aside = `${mail}.unreadable-20`;
		expect(readFileSync(aside, "utf8")).toBe("{");
		const removed: string[] = [];
		const result = await deleteForegroundSessionBundle({
			agentDir,
			sessionPath,
			parentSessionId: "work",
			orchestrationHome: ownerOrchestrationHome(agentDir),
			removePath: async (path) => {
				removed.push(path);
				return { ok: true, method: "trash" };
			},
		});
		expect(result.complete).toBe(true);
		expect(removed.sort()).toEqual([sessionPath, watch, mail, aside].sort());
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});
