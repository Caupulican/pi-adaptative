import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	catalogWorkerResourcePointers,
	workerResourcePointerId,
} from "../src/core/delegation/worker-resource-catalog.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { discoverBundledSkillPaths, replaceBundledSkillPaths } from "../src/core/skill-discovery.ts";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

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
	vi.stubEnv("PI_PACKAGE_DIR", dir);
	const bundled = join(dir, "dist", "bundled-resources", "skills");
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
	}
});

it("preserves other source precedence and does not add bundled skills when skills are disabled", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-bundled-precedence-"));
	vi.stubEnv("PI_PACKAGE_DIR", dir);
	const bundled = join(dir, "dist", "bundled-resources", "skills");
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
		expect(loader.getDiscoverableSkillPaths()).toEqual([]);
		expect(
			catalogWorkerResourcePointers({
				cwd: dir,
				resourceLoader: loader,
				resourceProfiles: [{ resources: { skills: { allow: ["**"] } } }],
			}),
		).toEqual([]);
	} finally {
		await loader.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it.each([true, false])(
	"respects noSkills=%s for extension contributions while preserving explicit skills and other resources",
	async (noSkills) => {
		const dir = mkdtempSync(join(tmpdir(), "pi-extension-skills-"));
		const agentDir = join(dir, "agent");
		const skills = join(agentDir, "skills-fixture");
		writeSkill(skills, "explicit-skill");
		writeSkill(skills, "extension-skill");
		const extensionPackage = join(agentDir, "cli-package");
		const projectPackage = join(dir, "project-package");
		writeSkill(join(extensionPackage, "skills"), "package-skill");
		writeSkill(join(projectPackage, "skills"), "project-skill");
		const explicit = join(skills, "explicit-skill", "SKILL.md");
		const contributed = join(skills, "extension-skill", "SKILL.md");
		const prompt = join(agentDir, "extension-prompt.md");
		const theme = join(agentDir, "extension-theme.json");
		writeFileSync(prompt, "---\ndescription: Extension prompt\n---\n\nFollow the prompt.\n");
		copyFileSync(join(import.meta.dirname, "../src/presentation/theme/dark.json"), theme);
		const loader = new DefaultResourceLoader({
			cwd: dir,
			agentDir,
			settingsManager: SettingsManager.inMemory({}),
			additionalExtensionPaths: [extensionPackage, projectPackage],
			additionalSkillPaths: [explicit],
			noSkills,
			noExtensions: true,
			installMissingPackages: false,
		});
		const metadata = { source: "extension", scope: "user" as const, origin: "top-level" as const };
		const contribute = () =>
			loader.extendResources({
				skillPaths: [{ path: contributed, metadata }],
				promptPaths: [{ path: prompt, metadata }],
				themePaths: [{ path: theme, metadata }],
			});
		try {
			await loader.reload();
			contribute();
			const names = loader.getActiveSkills().map((skill) => skill.name);
			expect(names).toContain("explicit-skill");
			expect(names.includes("extension-skill")).toBe(!noSkills);
			expect(names.includes("package-skill")).toBe(!noSkills);
			expect(names).not.toContain("project-skill");
			expect(loader.getPrompts().prompts.some((item) => item.filePath === prompt)).toBe(true);
			expect(loader.getThemes().themes.some((item) => item.sourcePath === theme)).toBe(true);
			loader.refreshSkills();
			expect(loader.getActiveSkills().some((skill) => skill.name === "extension-skill")).toBe(!noSkills);
			if (noSkills) {
				expect(loader.getDiscoverableSkillPaths()).toEqual([explicit]);
				const pointers = catalogWorkerResourcePointers({
					cwd: dir,
					resourceLoader: loader,
					resourceProfiles: [{ resources: { skills: { allow: ["**"] } } }],
				});
				expect(pointers.map((pointer) => pointer.id)).toEqual([workerResourcePointerId("skill", explicit)]);
			}
		} finally {
			await loader.dispose();
			rmSync(dir, { recursive: true, force: true });
		}
	},
);
