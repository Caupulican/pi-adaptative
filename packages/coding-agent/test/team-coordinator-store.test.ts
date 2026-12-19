import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { PersistentBotTeamStore } from "../src/core/delegation/persistent-bot-team-store.ts";
import { botTeamStoreFile } from "../src/core/storage/agent-paths.ts";

it("persists a team coordinator at creation and keeps it immutable across roster edits", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-team-coordinator-"));
	const store = new PersistentBotTeamStore(dir);
	let reopened: PersistentBotTeamStore | undefined;
	try {
		store.upsertBot({ agentId: "lead" });
		store.upsertBot({ agentId: "member" });
		store.upsertBot({ agentId: "retired" });
		store.retireBot("retired");
		store.upsertBot({ agentId: "remote", remote: true });
		const input = { teamId: "review", memberAgentIds: ["lead", "member"], coordinatorAgentId: "lead" };
		expect(() => store.createTeam({ ...input, teamId: "invalid", coordinatorAgentId: "Lead" })).toThrow(
			/coordinator/i,
		);
		expect(() =>
			store.createTeam({ ...input, teamId: "retired", memberAgentIds: ["retired"], coordinatorAgentId: "retired" }),
		).toThrow();
		expect(() =>
			store.createTeam({ ...input, teamId: "remote", memberAgentIds: ["remote"], coordinatorAgentId: "remote" }),
		).toThrow();
		const receipt = { key: "a".repeat(64), intent: "b".repeat(64) };
		const saved = store.createTeam(input, receipt);
		expect(store.createTeam(input, receipt).coordinatorAgentId).toBe("lead");
		expect(() => store.createTeam({ ...input, coordinatorAgentId: "member" }, receipt)).toThrow(
			/changed since creation/i,
		);
		expect(saved.coordinatorAgentId).toBe("lead");
		expect(JSON.parse(readFileSync(botTeamStoreFile(dir), "utf8")).version).toBe(13);
		expect(store.upsertTeam({ ...input, name: "Renamed", coordinatorAgentId: undefined }).coordinatorAgentId).toBe(
			"lead",
		);
		expect(() => store.upsertTeam({ ...input, coordinatorAgentId: "member" })).toThrow(/fixed/i);
		expect(() => store.setTeamMembers("review", ["member"])).toThrow(/coordinator/i);
		expect(store.getTeam("review")?.coordinatorAgentId).toBe("lead");
		store.createTeam({ teamId: "ordinary", memberAgentIds: ["member"] });
		expect(() =>
			store.upsertTeam({ teamId: "ordinary", memberAgentIds: ["member"], coordinatorAgentId: "member" }),
		).toThrow(/fixed/i);
		reopened = new PersistentBotTeamStore(dir);
		expect(reopened.getTeam("review")?.coordinatorAgentId).toBe("lead");
		expect(reopened.getTeam("ordinary")?.coordinatorAgentId).toBeUndefined();
	} finally {
		reopened?.dispose();
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("refuses malformed or downgraded coordinator records without dropping the loaded roster", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-team-coordinator-invalid-"));
	const store = new PersistentBotTeamStore(dir);
	try {
		store.upsertBot({ agentId: "lead" });
		store.createTeam({ teamId: "review", memberAgentIds: ["lead"], coordinatorAgentId: "lead" });
		const path = botTeamStoreFile(dir);
		const valid = JSON.parse(readFileSync(path, "utf8"));
		for (const replacement of ["missing", null, " lead ", 7]) {
			const bad = structuredClone(valid);
			bad.teams[0].coordinatorAgentId = replacement;
			writeFileSync(path, JSON.stringify(bad));
			expect(() => store.reload(true)).toThrow(/coordinator|roster/i);
			expect(store.getTeam("review")?.coordinatorAgentId).toBe("lead");
		}
		const downgraded = structuredClone(valid);
		downgraded.version = 12;
		writeFileSync(path, JSON.stringify(downgraded));
		expect(() => store.reload(true)).toThrow(/coordinator|format/i);
	} finally {
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("keeps the old format for a team without a coordinator", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-team-ordinary-"));
	const store = new PersistentBotTeamStore(dir);
	try {
		store.upsertBot({ agentId: "member" });
		store.createTeam({ teamId: "ordinary", memberAgentIds: ["member"] });
		expect(JSON.parse(readFileSync(botTeamStoreFile(dir), "utf8")).version).toBe(3);
	} finally {
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});
