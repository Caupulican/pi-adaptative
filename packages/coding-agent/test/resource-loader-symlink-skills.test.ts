import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadAwayResources } from "../src/core/away-resources.ts";
import { loadSkills } from "../src/core/context/skills.ts";
import { DefaultPackageManager } from "../src/core/package-manager.ts";
import { DefaultResourceLoader, loadRawProjectContextFiles } from "../src/core/resource-loader.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { admitNamedResource, type ResourceDiagnostic } from "../src/kernel/diagnostics.ts";
import { resolveResourceEditPath } from "../src/modes/interactive/components/profile-resource-editor.ts";

const tempDirs: string[] = [];

afterEach(() => {
	vi.unstubAllEnvs();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function writeSkillFile(dir: string, name: string, description: string): string {
	const skillDir = join(dir, name);
	mkdirSync(skillDir, { recursive: true });
	const filePath = join(skillDir, "SKILL.md");
	writeFileSync(filePath, `---\nname: ${name}\ndescription: ${description}\n---\n\nSteps for ${name}.\n`, "utf8");
	return filePath;
}

it("keeps plain manifests exhaustive and applies explicit filters to conventional package files", async () => {
	const home = mkdtempSync(join(tmpdir(), "pi-package-resources-"));
	tempDirs.push(home);
	vi.stubEnv("HOME", home);
	const source = join(home, "package");
	const agentDir = join(home, "agent");
	for (const dir of ["prompts", "themes"]) mkdirSync(join(source, dir), { recursive: true });
	const prompt = join(source, "prompts", "local.md");
	const theme = join(source, "themes", "local.json");
	writeFileSync(prompt, "Review");
	writeFileSync(theme, "{}");
	writeFileSync(join(source, "package.json"), JSON.stringify({ pi: { prompts: [] } }));
	const settingsManager = SettingsManager.inMemory({ packages: [source] });
	const manager = new DefaultPackageManager({ cwd: home, agentDir, settingsManager });
	expect(await manager.resolve()).toMatchObject({ prompts: [], themes: [] });
	settingsManager.setPackages([{ source }]);
	expect(await manager.resolve()).toMatchObject({ prompts: [], themes: [{ path: theme, enabled: true }] });
	settingsManager.setPackages([{ source, prompts: [], themes: [] }]);
	expect(await manager.resolve()).toMatchObject({
		prompts: [{ path: prompt, enabled: false }],
		themes: [{ path: theme, enabled: false }],
	});
});

it("stops project skill discovery at the first Git marker and keeps user skills separate", async () => {
	const home = mkdtempSync(join(tmpdir(), "pi-skill-boundary-"));
	tempDirs.push(home);
	const agentDir = join(home, "agent");
	const root = join(home, "outside", "repo");
	const cwd = join(root, "nested");
	mkdirSync(cwd, { recursive: true });
	writeFileSync(join(root, ".git"), "gitdir: missing");
	writeSkillFile(join(home, "outside", ".agents", "skills"), "outside", "Beyond the marker");
	const project = writeSkillFile(join(root, ".agents", "skills"), "project", "At the marker");
	const user = writeSkillFile(join(home, ".agents", "skills"), "user", "User skill");
	vi.stubEnv("HOME", home);
	for (const mode of ["off", "on-demand"] as const) {
		const settingsManager = SettingsManager.inMemory({ projectContextFiles: mode });
		const { skills } = await new DefaultPackageManager({ cwd, agentDir, settingsManager }).resolve();
		expect(skills.map(({ path }) => path)).toEqual(mode === "off" ? [user] : [project, user]);
	}
});

it("keeps away phone and parent skills out of the independent vehicle", async () => {
	const home = mkdtempSync(join(tmpdir(), "pi-away-resources-"));
	tempDirs.push(home);
	const cwd = join(home, "project"),
		agentDir = join(home, "agent");
	mkdirSync(cwd);
	writeSkillFile(join(agentDir, "skills"), "away-skill", "Owner skill.");
	mkdirSync(join(agentDir, "prompts"));
	writeFileSync(join(agentDir, "prompts", "away-note.md"), "Owner prompt");
	for (const role of ["phone", "vehicle", "parent"] as const) {
		const { resourceLoader } = await loadAwayResources(cwd, agentDir, role);
		try {
			expect(resourceLoader.getExtensions().extensions).toHaveLength(0);
			expect(resourceLoader.getSkills().skills.some((skill) => skill.name === "away-skill")).toBe(
				role !== "vehicle",
			);
			expect(resourceLoader.getPrompts().prompts.some((prompt) => prompt.name === "away-note")).toBe(
				role === "parent",
			);
		} finally {
			await resourceLoader.dispose();
		}
	}
});

describe("DefaultResourceLoader symlinked global user skills", () => {
	it("admits symlinked user skills under agentDir when projectContextFiles is off while still blocking project-local skills and project-targeted symlinks", async () => {
		const home = mkdtempSync(join(tmpdir(), "pi-symlink-user-skills-"));
		tempDirs.push(home);
		const agentDir = join(home, ".pi", "agent");
		const externalSkillsRoot = join(home, ".agents", "skills");
		const cwd = join(home, "workspace", "my-project");
		mkdirSync(join(agentDir, "skills"), { recursive: true });
		mkdirSync(externalSkillsRoot, { recursive: true });
		mkdirSync(join(cwd, ".git"), { recursive: true });

		// Legitimate global user skill symlinked from ~/.pi/agent/skills/<name> -> ~/.agents/skills/<name>
		const targetUserSkillDir = join(externalSkillsRoot, "global-symlink-skill");
		writeSkillFile(externalSkillsRoot, "global-symlink-skill", "Global user skill reached via symlink.");
		const alias = join(agentDir, "skills", "global-symlink-skill");
		symlinkSync(targetUserSkillDir, alias, "junction");
		expect(resolveResourceEditPath("global-symlink-skill", alias, "skills")).toBe(join(alias, "SKILL.md"));
		expect(resolveResourceEditPath("collection", externalSkillsRoot, "skills")).toBe(externalSkillsRoot);

		// Project-local skill under <cwd>/.pi/skills/ (must stay blocked while projectContextFiles === "off")
		writeSkillFile(join(cwd, ".pi", "skills"), "project-local-skill", "Untrusted project skill.");

		// Symlink inside ~/.pi/agent/skills/ pointing into the untrusted project (must stay blocked)
		const evilProjectSkillDir = join(cwd, ".pi", "skills", "evil-project-target");
		writeSkillFile(join(cwd, ".pi", "skills"), "evil-project-target", "Evil target inside project.");
		symlinkSync(evilProjectSkillDir, join(agentDir, "skills", "evil-symlink-skill"), "junction");

		const settingsManager = SettingsManager.inMemory({
			projectContextFiles: "off",
		});
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			installMissingPackages: false,
			noExtensions: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		try {
			await loader.reload();
			const names = loader.getSkills().skills.map((skill) => skill.name);
			expect(names).toContain("global-symlink-skill");
			expect(names).not.toContain("project-local-skill");
			expect(names).not.toContain("evil-symlink-skill");
			expect(names).not.toContain("evil-project-target");
		} finally {
			await loader.dispose();
		}
	});
});

it("falls back together for blocked base and append prompts while honoring an explicit empty append list", async () => {
	const home = mkdtempSync(join(tmpdir(), "pi-resource-prompts-"));
	tempDirs.push(home);
	const agentDir = join(home, "agent");
	const cwd = join(home, "project");
	const project = join(cwd, ".pi");
	mkdirSync(agentDir);
	mkdirSync(project, { recursive: true });
	for (const name of ["SYSTEM.md", "APPEND_SYSTEM.md"]) {
		writeFileSync(join(project, name), "project");
		writeFileSync(join(agentDir, name), name);
	}
	for (const suppress of [false, true]) {
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory({ projectContextFiles: "off" }),
			installMissingPackages: false,
			noExtensions: true,
			noSkills: true,
			noThemes: true,
			noPromptTemplates: true,
			systemPrompt: join(project, "SYSTEM.md"),
			appendSystemPrompt: suppress ? [] : [join(project, "APPEND_SYSTEM.md")],
		});
		try {
			await loader.reload();
			expect(loader.getSystemPrompt()).toBe("SYSTEM.md");
			expect(loader.getAppendSystemPrompt()).toEqual(suppress ? [] : ["APPEND_SYSTEM.md"]);
		} finally {
			await loader.dispose();
		}
	}
});

it("ignores repeated paths before reporting distinct skills that compete for a name", () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-resource-names-"));
	tempDirs.push(cwd);
	const first = writeSkillFile(join(cwd, "left"), "shared", "First skill.");
	const second = writeSkillFile(join(cwd, "right"), "shared", "Second skill.");
	const result = loadSkills({ cwd, agentDir: cwd, skillPaths: [first, first, second], includeDefaults: false });
	expect(result.skills.map((skill) => skill.filePath)).toEqual([first]);
	expect(result.diagnostics.filter((d) => d.type === "collision")).toEqual([
		{
			type: "collision",
			message: 'name "shared" collision',
			path: second,
			collision: { resourceType: "skill", name: "shared", winnerPath: first, loserPath: second },
		},
	]);
});

it("reports prompt slashes and built-in theme origins without replacing the first resource", () => {
	const diagnostics: ResourceDiagnostic[] = [];
	const prompts = new Map<string, { name: string; filePath: string }>();
	const themes = new Map<string, { name?: string; sourcePath?: string }>();
	admitNamedResource("prompt", prompts, { name: "check", filePath: "a" }, diagnostics);
	admitNamedResource("prompt", prompts, { name: "check", filePath: "b" }, diagnostics);
	admitNamedResource("theme", themes, {}, diagnostics);
	admitNamedResource("theme", themes, { sourcePath: "c" }, diagnostics);
	expect(prompts.get("check")?.filePath).toBe("a");
	expect(themes.get("unnamed")).toEqual({});
	expect(diagnostics).toMatchObject([
		{
			message: 'name "/check" collision',
			path: "b",
			collision: { resourceType: "prompt", winnerPath: "a", loserPath: "b" },
		},
		{
			message: 'name "unnamed" collision',
			path: "c",
			collision: { resourceType: "theme", winnerPath: "<builtin>", loserPath: "c" },
		},
	]);
});

it("keeps the global context first and an ancestor only once when it also owns the agent directory", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-context-order-"));
	tempDirs.push(agentDir);
	const cwd = join(agentDir, "project");
	mkdirSync(cwd);
	const global = join(agentDir, "AGENTS.md");
	const local = join(cwd, "AGENTS.md");
	writeFileSync(global, "global");
	writeFileSync(local, "local");
	const read = (projectTrusted: boolean) =>
		loadRawProjectContextFiles({ agentDir, cwd, includeProject: true, projectTrusted })
			.map((file) => file.path)
			.filter((path) => path === global || path === local);
	expect(read(true)).toEqual([global, local]);
	expect(read(false)).toEqual([global]);
});
