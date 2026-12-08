import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function writeSkillFile(dir: string, name: string, description: string): string {
	const skillDir = join(dir, name);
	mkdirSync(skillDir, { recursive: true });
	const filePath = join(skillDir, "SKILL.md");
	writeFileSync(filePath, `---\nname: ${name}\ndescription: ${description}\n---\n\nSteps for ${name}.\n`, "utf8");
	return filePath;
}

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
		symlinkSync(targetUserSkillDir, join(agentDir, "skills", "global-symlink-skill"), "junction");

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
