import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as config from "../src/config.ts";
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
	const bundled = join(dir, "bundled");
	vi.spyOn(config, "getBundledSkillsDir").mockReturnValue(bundled);
	const agentDir = join(dir, "agent");
	writeSkill(bundled, "removed");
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
		rmSync(join(bundled, "removed"), { recursive: true });
		writeSkill(bundled, "replacement");
		writeSkill(bundled, "blocked");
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
	const bundled = join(dir, "bundled");
	vi.spyOn(config, "getBundledSkillsDir").mockReturnValue(bundled);
	const additional = join(dir, "additional", "SKILL.md");
	const primary = join(dir, "primary", "SKILL.md");
	writeSkill(bundled, "replacement");
	const replacement = join(bundled, "replacement", "SKILL.md");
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
		expect(
			replaceBundledSkillPaths([primary, additional], bundled, discoverBundledSkillPaths(bundled), [additional]),
		).toEqual([primary, replacement, additional]);
		await loader.reload();
		loader.refreshSkills();
		expect(loader.getActiveSkills()).toEqual([]);
	} finally {
		await loader.dispose();
		rmSync(dir, { recursive: true, force: true });
		vi.restoreAllMocks();
	}
});
