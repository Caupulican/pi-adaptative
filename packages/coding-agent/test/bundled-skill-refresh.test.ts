import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ bundled: "" }));
vi.mock("../src/config.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/config.ts")>()),
	getBundledSkillsDir: () => fixture.bundled,
}));

import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { discoverBundledSkillPaths, replaceBundledSkillPaths } from "../src/core/skill-discovery.ts";

function writeSkill(root: string, name: string): void {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "SKILL.md"),
		`---\nname: ${name}\ndescription: Guidance for ${name}\n---\n\nFollow ${name}.\n`,
	);
}

it("refreshes bundled inventory after removal and addition without bypassing the resource profile", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-bundled-refresh-"));
	fixture.bundled = join(dir, "bundled");
	const agentDir = join(dir, "agent");
	writeSkill(fixture.bundled, "removed");
	const settingsManager = SettingsManager.inMemory({});
	vi.spyOn(settingsManager, "isResourceAllowedByProfile").mockImplementation(
		(kind, path) => kind !== "skills" || !path.includes("blocked"),
	);
	const loader = new DefaultResourceLoader({
		cwd: dir,
		agentDir,
		settingsManager,
		noExtensions: true,
		installMissingPackages: false,
	});
	try {
		await loader.reload();
		expect(loader.getActiveSkills().map((skill) => skill.name)).toContain("removed");
		rmSync(join(fixture.bundled, "removed"), { recursive: true });
		writeSkill(fixture.bundled, "replacement");
		writeSkill(fixture.bundled, "blocked");
		loader.refreshSkills();
		const names = loader.getActiveSkills().map((skill) => skill.name);
		expect(names).toContain("replacement");
		expect(names).not.toContain("removed");
		expect(names).not.toContain("blocked");
	} finally {
		await loader.dispose();
		rmSync(dir, { recursive: true, force: true });
		vi.restoreAllMocks();
	}
});

it("preserves other source precedence and does not add bundled skills when skills are disabled", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-bundled-precedence-"));
	fixture.bundled = join(dir, "bundled");
	const additional = join(dir, "additional", "SKILL.md");
	const primary = join(dir, "primary", "SKILL.md");
	writeSkill(fixture.bundled, "replacement");
	const replacement = join(fixture.bundled, "replacement", "SKILL.md");
	expect(
		replaceBundledSkillPaths([primary, additional], fixture.bundled, discoverBundledSkillPaths(fixture.bundled), [
			additional,
		]),
	).toEqual([primary, replacement, additional]);
	const settingsManager = SettingsManager.inMemory({});
	const loader = new DefaultResourceLoader({
		cwd: dir,
		agentDir: join(dir, "agent"),
		settingsManager,
		noSkills: true,
		noExtensions: true,
		installMissingPackages: false,
	});
	try {
		await loader.reload();
		loader.refreshSkills();
		expect(loader.getActiveSkills()).toEqual([]);
	} finally {
		await loader.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});
