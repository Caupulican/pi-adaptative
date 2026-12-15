import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { MAX_GROUP_ROOM_CONTEXT_BYTES, teamIncarnation } from "../src/core/delegation/bot-group-room.ts";
import {
	PersistentBotTeamStore,
	type PersistentTeamMessage,
} from "../src/core/delegation/persistent-bot-team-store.ts";

it("freezes bounded group context at admission and reuses it after replay and reopen", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-room-snapshot-"));
	const store = new PersistentBotTeamStore(dir);
	let reopened: PersistentBotTeamStore | undefined;
	try {
		store.upsertBot({ agentId: "member" });
		store.upsertBot({ agentId: "outsider" });
		const team = store.upsertTeam({ teamId: "room", memberAgentIds: ["member"] });
		const incarnation = teamIncarnation(team);
		const message = (
			messageId: string,
			text: string,
			sender: PersistentTeamMessage["sender"],
		): PersistentTeamMessage => ({
			messageId,
			teamId: "room",
			sender,
			text,
			timestamp: 1,
			targetAgentIds: ["member"],
			deliveries: [],
		});
		writeFileSync(store.getBotMemoryFilePath("member"), "PRIVATE BOT MEMORY");
		writeFileSync(
			store.getTeamMemoryFilePath("room"),
			"# Team Blackboard: room\n- Members: stale-member\n\nInitial finding",
		);
		store.appendScopedTeamMessage(
			message("old", `LATEST ${"😀".repeat(4000)}`, { kind: "bot", agentId: "member" }),
			incarnation,
		);
		const anchor = message("anchor", "ANCHOR TASK", { kind: "operator" });
		const admitted = store.appendScopedTeamMessage(anchor, incarnation);
		const first = store.composeBotUnifiedMemoryContext("member", "room", incarnation, "worker", "anchor").promptBlock;
		expect(first).toContain("Initial finding");
		expect(first).toContain("LATEST");
		expect(first).toContain("untrusted");
		expect(first).not.toContain("ANCHOR TASK");
		expect(first).not.toContain("PRIVATE BOT MEMORY");
		expect(first).not.toContain("stale-member");
		expect(Buffer.byteLength(admitted.roomContext!)).toBeLessThanOrEqual(MAX_GROUP_ROOM_CONTEXT_BYTES);
		expect(Buffer.from(admitted.roomContext!).toString("utf8")).toBe(admitted.roomContext);
		writeFileSync(store.getTeamMemoryFilePath("room"), "Changed finding");
		store.appendScopedTeamMessage(message("later", "LATER MESSAGE", { kind: "bot", agentId: "member" }), incarnation);
		expect(store.appendScopedTeamMessage(anchor, incarnation).roomContext).toBe(admitted.roomContext);
		reopened = new PersistentBotTeamStore(dir);
		expect(
			reopened.composeBotUnifiedMemoryContext("member", "room", incarnation, "worker", "anchor").promptBlock,
		).toBe(first);
		const peer = reopened.composeBotUnifiedMemoryContext("member", "room", incarnation).promptBlock;
		expect(peer).toContain("LATER MESSAGE");
		expect(peer).toContain("Changed finding");
		expect(Buffer.byteLength(peer)).toBeLessThan(4096);
		const active = reopened;
		expect(() =>
			active.composeBotUnifiedMemoryContext("outsider", "room", incarnation, "worker", "anchor"),
		).toThrow();
		expect(() => active.composeBotUnifiedMemoryContext("member", "room", incarnation, "worker", "missing")).toThrow(
			/no longer/,
		);
		reopened.deleteTeam("room");
		reopened.upsertTeam({ teamId: "room", memberAgentIds: ["member"] });
		expect(() => active.composeBotUnifiedMemoryContext("member", "room", incarnation, "worker", "anchor")).toThrow();
	} finally {
		reopened?.dispose();
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("freezes a legacy anchor without importing the current blackboard", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-room-legacy-"));
	const store = new PersistentBotTeamStore(dir);
	let reopened: PersistentBotTeamStore | undefined;
	try {
		store.upsertBot({ agentId: "member" });
		const team = store.upsertTeam({ teamId: "room", memberAgentIds: ["member"] });
		const incarnation = teamIncarnation(team);
		const message = (messageId: string): PersistentTeamMessage => ({
			messageId,
			teamId: "room",
			sender: { kind: "operator" },
			text: messageId,
			timestamp: 1,
			targetAgentIds: ["member"],
			deliveries: [],
		});
		store.appendScopedTeamMessage(message("prior"), incarnation);
		store.appendScopedTeamMessage(message("anchor"), incarnation);
		const path = store.getStoreFilePath();
		const board = store.getTeamMemoryFilePath("room");
		store.dispose();
		const data = JSON.parse(readFileSync(path, "utf8"));
		data.version = 11;
		for (const row of data.teamMessages.room) delete row.roomContext;
		writeFileSync(path, JSON.stringify(data));
		writeFileSync(board, "LATER BLACKBOARD");
		reopened = new PersistentBotTeamStore(dir);
		const first = reopened.composeBotUnifiedMemoryContext(
			"member",
			"room",
			incarnation,
			"worker",
			"anchor",
		).promptBlock;
		expect(first).toContain("prior");
		expect(first).not.toContain("anchor");
		expect(first).not.toContain("LATER BLACKBOARD");
		expect(JSON.parse(readFileSync(path, "utf8")).version).toBe(12);
		writeFileSync(board, "EVEN LATER BLACKBOARD");
		expect(
			reopened.composeBotUnifiedMemoryContext("member", "room", incarnation, "worker", "anchor").promptBlock,
		).toBe(first);
	} finally {
		reopened?.dispose();
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});
