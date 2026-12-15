import { expect, it, vi } from "vitest";
import { BotSessionHost } from "../src/core/bots/bot-session-host.ts";
import { botExecutionRoute, botToolListEntry } from "../src/core/delegation/bot-creation.ts";
import type { PersistentBotRecord } from "../src/core/delegation/persistent-bot-team-store.ts";
import { interfaceText } from "../src/core/language/interface-text.ts";
import { createBotToolDefinition } from "../src/core/tools/bot.ts";
import { formatBotList } from "../src/modes/interactive/bot-team-lines.ts";

it("lists the actual direct route, including supervised profiles, leaders and unavailable bots", async () => {
	const base: PersistentBotRecord = {
		agentId: "helper",
		displayName: "Helper",
		provider: "fixture",
		modelId: "model",
		createdBy: "root",
		createdAt: "2026-01-01T00:00:00Z",
		updatedAt: "2026-01-01T00:00:00Z",
	};
	const sender = {
		compileProfile: () => ({
			ok: true,
			profile: { requireIndependentVerification: true },
			contract: { worker: {} },
			plan: {},
		}),
	};
	const host = new BotSessionHost(
		{ sender: () => sender, warn: vi.fn() } as never,
		{ links: {}, unrecorded: {} } as never,
	);
	const sessionRoute = vi.spyOn(host, "runsAsSession");
	const records: PersistentBotRecord[] = [
		base,
		{ ...base, agentId: "leader", leader: true, canWrite: true },
		{ ...base, agentId: "leader-child", createdBy: "leader" },
		{ ...base, agentId: "profile", profileId: "verified" },
		{ ...base, agentId: "remote", remote: true },
		{ ...base, agentId: "retired", remote: true, retired: true },
	];
	const route = (bot: PersistentBotRecord) => botExecutionRoute(bot, (record) => host.runsAsSession(record));
	expect(route(records[4]!)).toBe("linked");
	expect(route(records[5]!)).toBe("retired");
	expect(sessionRoute).not.toHaveBeenCalled();
	const list = () => records.map((bot) => botToolListEntry(bot, route(bot)));
	const tool = createBotToolDefinition({
		teams: { list: () => [], read: vi.fn() as never, create: vi.fn() as never, ask: vi.fn() as never },
		create: vi.fn() as never,
		ask: vi.fn(),
		retire: vi.fn() as never,
		lead: vi.fn() as never,
		list,
	});
	const result = await tool.execute("list", { action: "list" }, undefined, undefined, {} as never);
	const projected = list().map(({ agentId, executionRoute }) => [agentId, executionRoute]);
	expect(projected).toEqual([
		["helper", "session"],
		["leader", "worker"],
		["leader-child", "worker"],
		["profile", "worker"],
		["remote", "linked"],
		["retired", "retired"],
	]);
	expect(JSON.stringify(result)).toContain('"executionRoute":"worker"');
	expect(JSON.stringify(result)).toContain('"canWrite":true');
	expect(JSON.stringify(result)).toContain('"canWrite":false');
	const line = formatBotList([{ agentId: "helper", modelRef: "fixture/model", state: "idle" } as never], () =>
		route(base),
	);
	expect(line).toContain(interfaceText().botTeam.executionRoute("session"));
});

it("lists the stored write grant without exposing standing instructions", () => {
	const base: PersistentBotRecord = {
		agentId: "helper",
		displayName: "Helper",
		provider: "fixture",
		modelId: "model",
		soul: "Private standing instructions",
		createdAt: "2026-01-01T00:00:00Z",
		updatedAt: "2026-01-01T00:00:00Z",
	};
	expect(botToolListEntry(base, "session")).toMatchObject({ canWrite: false });
	expect(botToolListEntry({ ...base, canWrite: false }, "worker")).toMatchObject({ canWrite: false });
	const retired = botToolListEntry({ ...base, canWrite: true, retired: true }, "retired");
	expect(retired).toMatchObject({ canWrite: true, retired: true });
	expect(retired).not.toHaveProperty("soul");
});
