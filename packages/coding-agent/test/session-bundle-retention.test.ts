import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it } from "vitest";
import { botHomeOf } from "../src/core/bots/bot-home.ts";
import { obligationLedgerFile } from "../src/core/delegation/obligation-ledger.ts";
import { SessionRootMailbox } from "../src/core/delegation/session-root-mailbox.ts";
import { WorkerAgentMailbox } from "../src/core/delegation/worker-agent-control.ts";
import { workerMailboxPath, writeWorkerMailboxRecord } from "../src/core/delegation/worker-mailbox-record.ts";
import { interfaceText } from "../src/core/language/interface-text.ts";
import { SESSION_BUNDLE_MAX_AGE_MS, sweepSessionBundles } from "../src/core/session-bundle-retention.ts";
import {
	orchestrationSessionDir,
	orchestrationSessionsDir,
	ownerOrchestrationHome,
	sessionRootMailboxFile,
} from "../src/core/storage/agent-paths.ts";

it("holds all obligations until both inboxes are readable and independently settleable", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-retention-mailboxes-"));
	try {
		const orchestrationHome = ownerOrchestrationHome(agentDir);
		const parentSessionId = "parent";
		const agentId = "worker";
		const options = { agentDir, orchestrationHome, parentSessionId, agentId };
		const root = new SessionRootMailbox(options);
		root.enqueueReply({ sourceAgentId: agentId, requestMessageId: "request", content: "Reply" });
		new WorkerAgentMailbox(options).enqueue({ kind: "follow_up", content: "Continue" });
		const bundle = orchestrationSessionDir(orchestrationHome, parentSessionId);
		const ledger = obligationLedgerFile(orchestrationHome);
		const rootFile = sessionRootMailboxFile(orchestrationHome, parentSessionId);
		const workerFile = workerMailboxPath(orchestrationHome, parentSessionId, agentId);
		const rootText = readFileSync(rootFile, "utf8");
		const workerText = readFileSync(workerFile, "utf8");
		const sweep = (age: number) =>
			sweepSessionBundles({ agentDir, currentSessionId: "current", now: Date.now() + age });
		const expired = SESSION_BUNDLE_MAX_AGE_MS + 86_400_000;
		expect(await sweep(SESSION_BUNDLE_MAX_AGE_MS / 2)).toMatchObject({ removed: 0, expiredObligations: 0 });
		writeWorkerMailboxRecord(workerFile, { messages: [], replyAcknowledgements: [] });
		expect(await sweep(expired)).toMatchObject({ removed: 0, expiredObligations: 0 });
		expect(readFileSync(rootFile, "utf8")).toBe(rootText);
		writeWorkerMailboxRecord(workerFile, JSON.parse(workerText), {
			parentSessionId,
			logicalAgentId: agentId,
			sessionId: "specialist",
			sessionFile: join(bundle, "specialist.jsonl"),
		});
		expect(await sweep(expired)).toMatchObject({ removed: 0, expiredObligations: 0 });
		expect(readFileSync(rootFile, "utf8")).toBe(rootText);
		writeFileSync(workerFile, workerText);
		writeFileSync(rootFile, JSON.stringify({ version: 1, parentSessionId: "elsewhere", replies: [] }));
		expect(await sweep(expired)).toMatchObject({ removed: 0, expiredObligations: 0 });
		expect(readFileSync(workerFile, "utf8")).toBe(workerText);
		expect(existsSync(ledger)).toBe(false);

		writeFileSync(rootFile, rootText);
		expect(await sweep(expired)).toMatchObject({ removed: 1, expiredObligations: 2 });
		expect(existsSync(bundle)).toBe(false);
		const records = readFileSync(ledger, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(records).toMatchObject([
			{ parentSessionId, kind: "session_root_mailbox", count: 1 },
			{ parentSessionId, agentId, kind: "worker_mailbox", count: 1 },
		]);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("reports one bot home failure when both session and bundle listings fail", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-retention-homes-"));
	try {
		const home = botHomeOf(agentDir, "bot");
		mkdirSync(home.orchestrationHome.root, { recursive: true });
		writeFileSync(home.sessionsDir, "unreadable as a directory");
		writeFileSync(orchestrationSessionsDir(home.orchestrationHome), "unreadable as a directory");
		const result = await sweepSessionBundles({ agentDir, currentSessionId: "current" });
		const warning = interfaceText().botTeam.botHomeRetentionFailed(basename(home.dir));
		expect(result.diagnostics.filter((message) => message === warning)).toHaveLength(1);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});
