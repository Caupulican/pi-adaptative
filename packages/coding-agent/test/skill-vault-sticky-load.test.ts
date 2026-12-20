import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { loadSkillsFromDir } from "../src/core/context/skills.ts";
import { SkillVaultController } from "../src/core/skill-vault.ts";
import { createSkillVaultToolDefinition } from "../src/core/tools/skill.ts";

function writeSkill(root: string, name: string, body: string): string {
	const directory = join(root, name);
	mkdirSync(directory, { recursive: true });
	const path = join(directory, "SKILL.md");
	writeFileSync(path, `---\nname: ${name}\ndescription: Guidance for ${name}\n---\n\n${body}\n`);
	return path;
}

it("keeps the accepted skill body, pin and usage across repeated loads", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-sticky-skill-"));
	try {
		writeSkill(root, "fixture", "Original guidance.");
		const { skills } = loadSkillsFromDir({ dir: root, source: "user" });
		const onSkillUsed = vi.fn();
		let now = 0;
		const vault = new SkillVaultController({ getSkills: () => skills, now: () => now, onSkillUsed });

		expect(vault.load("fixture", "user", true)).toMatchObject({ state: "loaded_pending", pinned: true });
		const sections = vault.commitSkillSections();
		const revision = vault.getContextRevision();
		now = 100;
		expect(vault.load("fixture", "model")).toMatchObject({ state: "active", pinned: true });
		expect(vault.getContextRevision()).toBe(revision);
		expect(vault.commitSkillSections()).toEqual(sections);
		expect(vault.status().slots[0]).toMatchObject({ loadedAtMs: 0, useCount: 2, pinned: true });
		expect(onSkillUsed).toHaveBeenCalledTimes(1);

		writeSkill(root, "fixture", "The file now contains different guidance.");
		expect(vault.previewSkillSections()[0]?.section).toContain("different guidance");
		expect(vault.load("fixture", "model")).toMatchObject({ state: "active", pinned: true });
		expect(vault.status().slots[0]).toMatchObject({ loadedAtMs: 0, useCount: 2 });
		expect(onSkillUsed).toHaveBeenCalledTimes(1);
		expect(vault.getContextRevision()).toBeGreaterThan(revision);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("coalesces warm skill commands once without publishing pending pins or losing live usage", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-warm-skills-"));
	try {
		for (const name of ["owner", "first", "second", "third", "fourth"]) writeSkill(root, name, name);
		const { skills } = loadSkillsFromDir({ dir: root, source: "user" });
		const vault = new SkillVaultController({ getSkills: () => skills, isWarmTurn: () => true });
		const tool = createSkillVaultToolDefinition(vault);
		expect(vault.load("owner", "user", true).ok).toBe(true);
		expect(vault.loadMany(["first", "second"], "model").ok).toBe(true);
		vault.commitSkillSections();
		const before = vault.captureRequestContext();
		const queued = await tool.execute(
			"replace",
			{ action: "load", name: "third", pin: true },
			undefined,
			undefined,
			undefined as never,
		);
		expect(queued.content).toMatchObject([{ text: expect.stringContaining("queued") }]);
		expect(queued.details).toMatchObject({ result: { deferred: true, pinned: false } });
		expect(queued.details).not.toHaveProperty("result.evicted");
		const unload = await tool.execute(
			"unload",
			{ action: "unload", name: "second" },
			undefined,
			undefined,
			undefined as never,
		);
		expect(unload.content).toMatchObject([{ text: expect.stringContaining("queued") }]);
		expect(vault.load("fourth", "model")).toMatchObject({ deferred: true });
		expect(vault.captureRequestContext()).toBe(before);
		expect(vault.getLoadedSkillNames()).toEqual(["owner", "first", "second"]);
		vault.acceptRequestContext(before);
		expect(vault.pendingDeferredCount()).toBe(1);
		expect(vault.drainDeferredAtColdMoment()).toEqual(["cold_skill_swap"]);
		expect(vault.drainDeferredAtColdMoment()).toEqual([]);
		expect(vault.getContextRevision()).toBe(before.revision + 1);
		expect(vault.status().slots).toMatchObject([
			{ name: "owner", useCount: 2, pinned: true },
			{ name: "third", state: "loaded_pending", pinned: true },
			{ name: "fourth", state: "loaded_pending" },
		]);
		expect(vault.unload("owner")).toMatchObject({ deferred: true });
		expect(vault.load("first", "user")).toMatchObject({ ok: true, evicted: ["fourth"] });
		expect(vault.pendingDeferredCount()).toBe(0);
		expect(vault.previewSkillSections().map((slot) => slot.name)).toEqual(["owner", "third", "first"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("drops deferred skill changes when the target is revoked or the session changes", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-warm-skill-policy-"));
	try {
		for (const name of ["first", "second", "third", "replacement"]) writeSkill(root, name, name);
		const { skills } = loadSkillsFromDir({ dir: root, source: "user" });
		let sessionId = "original";
		const vault = new SkillVaultController({
			getSkills: () => skills,
			isWarmTurn: () => true,
			getSessionManager: () => ({
				getSessionId: () => sessionId,
				getEntryCount: () => 0,
				getEntriesSince: () => [],
			}),
		});
		expect(vault.loadMany(["first", "second", "third"], "model").ok).toBe(true);
		const initial = vault.commitSkillSections();
		expect(vault.load("replacement", "model")).toMatchObject({ deferred: true });
		writeSkill(root, "replacement", "Changed while this selection was queued.");
		expect(vault.drainDeferredAtColdMoment()).toEqual([]);
		expect(vault.previewSkillSections()).toBe(initial);
		expect(vault.load("replacement", "model")).toMatchObject({ deferred: true });
		sessionId = "next";
		expect(vault.drainDeferredAtColdMoment()).toEqual([]);
		expect(vault.previewSkillSections()).toEqual([]);
		expect(vault.getLoadedSkillNames()).toEqual([]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("reauthorizes model loads after a batch lookup refreshes the catalog", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-skill-admission-"));
	try {
		writeSkill(root, "owner-skill", "Owner guidance.");
		const discover = () => loadSkillsFromDir({ dir: root, source: "user" }).skills;
		let skills = discover();
		const vault = new SkillVaultController({
			getSkills: () => skills,
			refreshSkills: () => {
				skills = discover().map((skill) =>
					skill.name === "owner-skill" ? { ...skill, disableModelInvocation: true } : skill,
				);
			},
		});
		expect(vault.load("owner-skill", "user")).toMatchObject({ ok: true });
		writeSkill(root, "new-skill", "New guidance.");
		expect(vault.loadMany(["owner-skill", "new-skill"], "model")).toMatchObject({ ok: false });
		expect(vault.previewSkillSections().map((section) => section.name)).toEqual(["owner-skill"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it.each([
	["effects", "effects: [network]"],
	["model invocation", "disable-model-invocation: true"],
	["workflow triggers", "triggers: [deploy workflow]"],
	["name", "name: replacement"],
])("rejects stale %s metadata before returning a changed skill body", (_label, changed) => {
	const root = mkdtempSync(join(tmpdir(), "pi-skill-policy-change-"));
	try {
		const path = writeSkill(root, "fixture", "Original guidance.");
		const discover = () => loadSkillsFromDir({ dir: root, source: "user" }).skills;
		let skills = discover();
		const vault = new SkillVaultController({ getSkills: () => skills });
		const name = changed.startsWith("name:") ? "" : "name: fixture\n";
		writeFileSync(path, `---\n${name}description: Guidance for fixture\n${changed}\n---\n\nNew guidance.\n`);
		expect(vault.read("fixture", "model", true)).toMatchObject({ ok: false, reason: "invalid_body" });
		expect(vault.load("fixture", "model")).toMatchObject({ ok: false, reason: "invalid_body" });
		skills = discover();
		if (changed.startsWith("triggers:")) expect(vault.load("fixture", "model")).toMatchObject({ ok: true });
		if (changed.startsWith("effects:")) expect(vault.read("fixture", "model", true)).toMatchObject({ ok: false });
		if (changed.startsWith("disable-model")) expect(vault.load("fixture", "model")).toMatchObject({ ok: false });
		if (changed.startsWith("name:")) expect(vault.load("fixture", "model")).toMatchObject({ ok: false });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("preserves an owner selection ahead of unpinned model skills under capacity pressure", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-owner-skill-capacity-"));
	try {
		for (const name of ["owner", "model-first", "model-second", "workflow"]) writeSkill(root, name, name);
		writeFileSync(
			join(root, "workflow", "SKILL.md"),
			"---\nname: workflow\ndescription: Guidance for workflow\ntriggers: [workflow]\n---\n\nworkflow\n",
		);
		const skills = loadSkillsFromDir({ dir: root, source: "user" }).skills;
		let now = 0;
		const vault = new SkillVaultController({ getSkills: () => skills, now: () => now++ });
		expect(vault.load("owner", "user").ok).toBe(true);
		expect(vault.load("model-first", "model").ok).toBe(true);
		expect(vault.load("model-second", "model").ok).toBe(true);
		expect(vault.load("workflow", "model")).toMatchObject({ ok: true, evicted: ["model-first"] });
		expect(vault.previewSkillSections().map((section) => section.name)).toEqual([
			"owner",
			"model-second",
			"workflow",
		]);
		const pinnedVault = new SkillVaultController({ getSkills: () => skills, now: () => now++ });
		expect(pinnedVault.load("model-first", "model", true).ok).toBe(true);
		expect(pinnedVault.load("model-second", "model", true).ok).toBe(true);
		expect(pinnedVault.load("owner", "user").ok).toBe(true);
		expect(pinnedVault.load("workflow", "model")).toMatchObject({ ok: true, evicted: ["owner"] });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("allocates pins released by the same batch's evictions", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-skill-pins-"));
	try {
		for (const name of ["old-first", "old-second", "retained", "new-first", "new-second"]) {
			writeSkill(root, name, "Skill guidance.");
		}
		const { skills } = loadSkillsFromDir({ dir: root, source: "user" });
		const vault = new SkillVaultController({ getSkills: () => skills });
		expect(vault.loadMany(["old-first", "old-second"], "model", true)).toMatchObject({ ok: true });
		expect(vault.load("retained", "model")).toMatchObject({ ok: true });

		expect(vault.loadMany(["retained", "new-first", "new-second"], "model", true)).toMatchObject({
			ok: true,
			results: [
				{ name: "retained", pinned: true },
				{ name: "new-first", pinned: true },
				{ name: "new-second", pinned: false, pinCapReached: true },
			],
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("rechecks earlier skills against the catalog refreshed by a later file change", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-vault-reconcile-"));
	try {
		writeSkill(root, "first", "Earlier guidance.");
		writeSkill(root, "second", "Later guidance.");
		const discover = () => loadSkillsFromDir({ dir: root, source: "user" }).skills;
		let skills = discover();
		const refreshSkills = vi.fn(() => {
			skills = discover().filter((skill) => skill.name !== "first");
		});
		const vault = new SkillVaultController({ getSkills: () => skills, refreshSkills });
		expect(vault.loadMany(["first", "second"], "model")).toMatchObject({ ok: true });
		writeSkill(root, "second", "Revised later guidance.");
		const sections = vault.previewSkillSections();
		expect(sections.map((section) => section.name)).toEqual(["second"]);
		expect(sections[0]?.section).toContain("Revised later guidance.");
		expect(refreshSkills).toHaveBeenCalledOnce();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("switches an unpinned model workflow only after a successful replacement while keeping deliberate context", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-workflow-scope-"));
	try {
		for (const name of ["owner", "first", "second", "third"]) {
			const path = writeSkill(root, name, name);
			writeFileSync(
				path,
				`---\nname: ${name}\ndescription: Guidance for ${name}\ntriggers: [${name}]\n---\n\n${name}\n`,
			);
		}
		const skills = loadSkillsFromDir({ dir: root, source: "user" }).skills;
		const vault = new SkillVaultController({ getSkills: () => skills });
		const names = () => vault.previewSkillSections().map((section) => section.name);
		expect(vault.load("owner", "user").ok).toBe(true);
		expect(vault.load("owner", "model").ok).toBe(true);
		expect(vault.load("first", "model").ok).toBe(true);
		vault.commitSkillSections();
		expect(vault.load("missing", "model").ok).toBe(false);
		expect(names()).toEqual(["owner", "first"]);
		expect(vault.load("second", "model", true)).toMatchObject({ ok: true, evicted: ["first"] });
		expect(names()).toEqual(["owner", "second"]);
		expect(vault.load("third", "model").ok).toBe(true);
		expect(names()).toEqual(["owner", "second", "third"]);
		vault.unload();
		expect(vault.loadMany(["first", "second"], "model").ok).toBe(true);
		expect(names()).toEqual(["first", "second"]);
		const pair = vault.commitSkillSections();
		expect(vault.load("second", "model")).toMatchObject({ ok: true, evicted: ["first"] });
		expect(names()).toEqual(["second"]);
		expect(vault.previewSkillSections()[0]).toBe(pair[1]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("stops projecting a removed skill even if refreshing its inventory must wait for the turn", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-skill-revocation-"));
	try {
		const path = writeSkill(root, "old-workflow", "Retired instructions.");
		let skills = loadSkillsFromDir({ dir: root, source: "user" }).skills;
		const pending: Array<() => void> = [];
		const vault = new SkillVaultController({
			getSkills: () => skills,
			refreshSkills: () => {
				skills = loadSkillsFromDir({ dir: root, source: "user" }).skills;
			},
			requestLiveRefresh: (apply) => {
				pending.push(apply);
				return true;
			},
		});
		expect(vault.load("old-workflow", "model").ok).toBe(true);
		expect(vault.commitSkillSections()).toHaveLength(1);
		rmSync(path);
		expect(vault.previewSkillSections()).toEqual([]);
		expect(pending).toHaveLength(1);
		pending[0]!();
		expect(vault.commitSkillSections()).toEqual([]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
