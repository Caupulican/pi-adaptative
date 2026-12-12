/**
 * TUI config selector for `pi config` command
 */

import type { ResolvedPaths } from "../core/package-manager.ts";
import type { PackageSource, Settings } from "../core/settings/settings-schema.ts";
import { ConfigSelectorComponent } from "../modes/interactive/components/config-selector.ts";
import { runStandaloneScreen, type StandaloneScreenSettings } from "./standalone-screen.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface ConfigSelectorSettingsSource extends StandaloneScreenSettings {
	getGlobalSettings(): Settings;
	getProjectSettings(): Settings;
	setExtensionPaths(paths: string[]): void;
	setPackages(packages: PackageSource[]): void;
	setProjectExtensionPaths(paths: string[]): void;
	setProjectPackages(packages: PackageSource[]): void;
	setProjectPromptTemplatePaths(paths: string[]): void;
	setProjectSkillPaths(paths: string[]): void;
	setProjectThemePaths(paths: string[]): void;
	setPromptTemplatePaths(paths: string[]): void;
	setSkillPaths(paths: string[]): void;
	setThemePaths(paths: string[]): void;
}

export interface ConfigSelectorOptions {
	resolvedPaths: ResolvedPaths;
	settingsManager: ConfigSelectorSettingsSource;
	cwd: string;
	agentDir: string;
}

/** Show TUI config selector and return when closed */
export async function selectConfig(options: ConfigSelectorOptions): Promise<void> {
	const exit = await runStandaloneScreen<boolean>(
		options.settingsManager,
		(ui, finish) => {
			const component = new ConfigSelectorComponent(
				options.resolvedPaths,
				options.settingsManager,
				options.cwd,
				options.agentDir,
				() => finish(false),
				() => finish(true),
				() => ui.requestRender(),
				ui.terminal.rows,
			);
			return { component, focus: component.getResourceList() };
		},
		true,
		options.agentDir,
	);
	if (exit) process.exit(0);
}
