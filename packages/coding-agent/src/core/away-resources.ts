/** Unattended sessions use fresh owner settings and never install packages or run extensions. */
import { DefaultResourceLoader } from "./resource-loader.ts";
import { SettingsManager } from "./settings/settings-manager.ts";

export async function loadAwayResources(cwd: string, agentDir: string, role: "parent" | "phone" | "vehicle") {
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		installMissingPackages: false,
		noSkills: role === "vehicle",
		noContextFiles: role === "vehicle",
		noPromptTemplates: role !== "parent",
		noThemes: role !== "parent",
	});
	await resourceLoader.reload();
	return { settingsManager, resourceLoader };
}
