/** Configure terminal capabilities before constructing anything that can cache them. */
import { applyTerminalSettings, type Terminal, TUI } from "@caupulican/pi-tui";
import type { SettingsManager } from "../../core/settings/settings-manager.ts";

export type TerminalSettings = Pick<
	SettingsManager,
	"getTerminalHyperlinks" | "getTerminalImages" | "getTerminalTrueColor" | "getShowHardwareCursor" | "getClearOnShrink"
>;

export function createConfiguredTui(settings: TerminalSettings, createTerminal: () => Terminal): TUI {
	applyTerminalSettings({
		hyperlinks: settings.getTerminalHyperlinks(),
		images: settings.getTerminalImages(),
		trueColor: settings.getTerminalTrueColor(),
	});
	const ui = new TUI(createTerminal(), settings.getShowHardwareCursor());
	ui.setClearOnShrink(settings.getClearOnShrink());
	return ui;
}
