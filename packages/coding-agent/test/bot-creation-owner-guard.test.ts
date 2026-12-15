import { expect, it } from "vitest";
import { ownerBotCreationGuard } from "../src/core/delegation/bot-creation-owner-guard.ts";
import type { OwnerEvidenceRecord } from "../src/core/learning/owner-evidence-ledger.ts";

function fixture(text: string, pasted?: OwnerEvidenceRecord["pasted"]) {
	let source: OwnerEvidenceRecord | undefined = {
		sessionId: "parent",
		sourceId: "parent/one",
		entryId: "one",
		text,
		chars: text.length,
		digest: "first",
		createdAt: "2026-12-15T00:00:00.000Z",
		...(pasted ? { pasted } : {}),
	};
	let current = ["parent/one"];
	return {
		ledger: {
			currentTurnSources: () => current,
			findSource: (id: string) => (source?.sourceId === id ? source : undefined),
		},
		leaveTurn: () => {
			current = [];
		},
		steer: () => {
			current = ["parent/one", "parent/two"];
		},
		change: () => {
			if (source) source = { ...source, digest: "changed" };
		},
	};
}

it.each([
	["Create bot analyst with write access", { agentId: "analyst", canWrite: true }],
	["Create bot Atlas with write access.", { displayName: "Atlas", canWrite: true }],
	[
		'Create bot Atlas with write access for "Compare monthly budget entries and flag inconsistencies".',
		{ displayName: "Atlas", canWrite: true },
	],
	[
		"Crie um bot chamado Ana com acesso de escrita para “Conferir os dados do relatório”",
		{ displayName: "Ana", canWrite: true },
	],
	["Create bot Atlas with write access to inspect logs.", { displayName: "Atlas", canWrite: true }],
	["Create bot Atlas with write access to analyze arbitrary documents", { displayName: "Atlas", canWrite: true }],
	["Create a bot named Atlas that can edit files to review retry limits", { displayName: "Atlas", canWrite: true }],
	['Create a bot named "Release Editor" with write access.', { displayName: "Release Editor", canWrite: true }],
	["Create bot Atlas with write access for leader lee.", { displayName: "Atlas", canWrite: true, forLeader: "lee" }],
	["Could you create bot named Atlas with write access?", { displayName: "Atlas", canWrite: true }],
	[
		"Crie um bot chamado Atlas com permissão para editar arquivos para revisar relatórios.",
		{ displayName: "Atlas", canWrite: true },
	],
	["Create a bot called Analyst with write access to review reports", { displayName: "Analyst", canWrite: true }],
	[
		"Crie um bot chamado Analista com permissão para editar arquivos e revisar relatórios",
		{ displayName: "Analista", canWrite: true },
	],
	["Create a leader bot called Analyst", { displayName: "Analyst", leader: true }],
	[
		"Create a bot called Analyst with write access and as a leader",
		{ displayName: "Analyst", canWrite: true, leader: true },
	],
	["Could you create bot named analyst that can edit files?", { agentId: "analyst", canWrite: true }],
	["Crie um bot chamado analista que pode editar arquivos", { agentId: "analista", canWrite: true }],
	['Crie um bot chamado "analista" com permissão para editar arquivos', { agentId: "analista", canWrite: true }],
	["Create a leader bot named analyst", { agentId: "analyst", leader: true }],
	["Crie um bot chamado analista como líder", { agentId: "analista", leader: true }],
	["Crie um bot líder chamado analista", { agentId: "analista", leader: true }],
])("admits direct elevated creation: %s", (text, request) => {
	const f = fixture(text);
	expect(ownerBotCreationGuard(f.ledger, request, "parent")).toBeTypeOf("function");
});

it.each([
	["Create bot reviewer with write access", { agentId: "analyst", canWrite: true }],
	["Create bot Atlas with write access only after I approve", { displayName: "Atlas", canWrite: true }],
	[
		'Create bot Atlas with write access for "Review changes" only after approval',
		{ displayName: "Atlas", canWrite: true },
	],
	["Create bot Atlas with write access disabled", { displayName: "Atlas", canWrite: true }],
	["Create bot Atlas with write access starting tomorrow", { displayName: "Atlas", canWrite: true }],
	["Create bot Atlas with write access but do not enable it", { displayName: "Atlas", canWrite: true }],
	["Create bot Atlas with write access for example", { displayName: "Atlas", canWrite: true }],
	[
		"Create bot Atlas with write access to review reports only after I approve",
		{ displayName: "Atlas", canWrite: true },
	],
	[
		"Crie um bot chamado Atlas com permissão para editar arquivos só depois da minha aprovação",
		{ displayName: "Atlas", canWrite: true },
	],
	["Create a leader bot named Atlas but keep leadership disabled", { displayName: "Atlas", leader: true }],
	["Create bot Atlas with write access to review only draft files", { displayName: "Atlas", canWrite: true }],
	["Create bot Atlas with write access to review reports if approved", { displayName: "Atlas", canWrite: true }],
	["Create bot Atlas if approved with write access", { displayName: "Atlas if approved", canWrite: true }],
	["Create bot Atlas with write access for leader lee", { displayName: "Atlas", canWrite: true, forLeader: "kim" }],
	["Create bot Atlas with write access", { displayName: "Atlas", canWrite: true, forLeader: "lee" }],
	["Create a report about bot named Analyst with write access", { displayName: "Analyst", canWrite: true }],
	[
		"Crie um relatório sobre bot chamado Analista com permissão para editar arquivos",
		{ displayName: "Analista", canWrite: true },
	],
	["Create bot named Analyst with write access", { displayName: "Danger", canWrite: true }],
	["Create bot named Analyst with write access", { agentId: "analyst", displayName: "Danger", canWrite: true }],
	["Create a bot named Analyst to review accounts with write access", { displayName: "Analyst", canWrite: true }],
	["Create a bot called X that reviews changes as a leader", { displayName: "X", leader: true }],
	[
		"Create a bot called Analyst with write access to review reports as a leader",
		{ displayName: "Analyst", canWrite: true, leader: true },
	],
	["Create bot Analyst with write access", { canWrite: true }],
	["Create bot named analyst with write access", { canWrite: true }],
	["Please explain how to create bot analyst with write access", { agentId: "analyst", canWrite: true }],
	["Should I create bot analyst with write access?", { agentId: "analyst", canWrite: true }],
	["Create bot analyst without write access", { agentId: "analyst", canWrite: true }],
	["Create bot analyst with write access if I ask", { agentId: "analyst", canWrite: true }],
	["Create bot analyst with write access as an example", { agentId: "analyst", canWrite: true }],
	["Create bot analyst for reports and appoint someone else as a leader", { agentId: "analyst", leader: true }],
	["Create bot analyst, then ask another person with write access", { agentId: "analyst", canWrite: true }],
	["Create bot analyst read-only and with write access", { agentId: "analyst", canWrite: true }],
	["Create bot analyst and bot reviewer as leader", { agentId: "analyst", leader: true }],
	['My colleague said: "Create bot analyst with write access"', { agentId: "analyst", canWrite: true }],
	["Create bot analyst for reviewing", { agentId: "analyst", leader: true }],
])("refuses unrelated, conditional or shown elevation: %s", (text, request) => {
	const f = fixture(text);
	expect(() => ownerBotCreationGuard(f.ledger, request, "parent")).toThrow();
});

it("rejects pasted directives and pasted names", () => {
	const text = "Create bot analyst with write access";
	const all = fixture(text, [{ start: 0, end: text.length }]);
	expect(() => ownerBotCreationGuard(all.ledger, { agentId: "analyst", canWrite: true }, "parent")).toThrow();
	const partial = fixture(text, [{ start: text.indexOf("write"), end: text.length }]);
	expect(() => ownerBotCreationGuard(partial.ledger, { agentId: "analyst", canWrite: true }, "parent")).toThrow();
	const name = fixture(text, [{ start: text.indexOf("analyst"), end: text.indexOf("analyst") + "analyst".length }]);
	expect(() => ownerBotCreationGuard(name.ledger, { agentId: "analyst", canWrite: true }, "parent")).toThrow();
});

it.each(["leaveTurn", "steer", "change"] as const)("revalidates owner evidence when %s occurs", (event) => {
	const f = fixture("Create bot analyst with write access");
	const guard = ownerBotCreationGuard(f.ledger, { agentId: "analyst", canWrite: true }, "parent")!;
	f[event]();
	expect(guard).toThrow(/changed/);
});

it("does not gate ordinary read-only creation", () => {
	const f = fixture("Hello");
	expect(ownerBotCreationGuard(f.ledger, { agentId: "analyst" }, "parent")).toBeUndefined();
});
