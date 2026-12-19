/** Pure Layer 0 presentation contracts shared across L3/L4 runtime modules and L5 presentation. Zero outgoing imports to L1–L6 so `core/extensions/*`, `core/export-html/*`, `core/resource-loader.ts`, and `core/session-analytics.ts` never import `presentation/*` upward. */

import type { ColorDepth } from "@caupulican/pi-tui";
import type { ThinkingLevel } from "./index.ts";
import type { SourceInfo } from "./source-info.ts";

export type ColorMode = ColorDepth;
export type ThemeBg =
	| "selectedBg"
	| "userMessageBg"
	| "customMessageBg"
	| "toolPendingBg"
	| "toolSuccessBg"
	| "toolErrorBg"
	| "workbenchSurface"
	| "toolDiffAddedBg"
	| "toolDiffRemovedBg"
	| "codeBlockBg"
	| "codeBlockActiveBg"
	| "inlineCodeBg"
	| "selectionBg";

export type ThemeColor =
	| "accent"
	| "border"
	| "borderAccent"
	| "borderMuted"
	| "success"
	| "error"
	| "warning"
	| "muted"
	| "dim"
	| "text"
	| "thinkingText"
	| "userMessageText"
	| "customMessageText"
	| "customMessageLabel"
	| "toolTitle"
	| "toolOutput"
	| "mdHeading"
	| "mdLink"
	| "mdLinkUrl"
	| "mdCode"
	| "mdCodeBlock"
	| "mdCodeBlockBorder"
	| "mdQuote"
	| "mdQuoteBorder"
	| "mdHr"
	| "mdListBullet"
	| "mdBold"
	| "mdItalic"
	| "mdReference"
	| "toolDiffAdded"
	| "toolDiffRemoved"
	| "toolDiffContext"
	| "syntaxComment"
	| "syntaxKeyword"
	| "syntaxFunction"
	| "syntaxVariable"
	| "syntaxString"
	| "syntaxNumber"
	| "syntaxType"
	| "syntaxOperator"
	| "syntaxPunctuation"
	| "thinkingOff"
	| "thinkingMinimal"
	| "thinkingLow"
	| "thinkingMedium"
	| "thinkingHigh"
	| "thinkingXhigh"
	| "bashMode";

/** Structural surface contract implemented by `presentation/theme-model.ts`'s `Theme` class. */
export interface ThemeContract {
	readonly name?: string;
	readonly sourcePath?: string;
	sourceInfo?: SourceInfo;
	fg(color: ThemeColor, text: string): string;
	bg(color: ThemeBg, text: string): string;
	hasFg(color: ThemeColor): boolean;
	hasBg(color: ThemeBg): boolean;
	bold(text: string): string;
	italic(text: string): string;
	underline(text: string): string;
	inverse(text: string): string;
	strikethrough(text: string): string;
	getFgAnsi(color: ThemeColor): string;
	getBgAnsi(color: ThemeBg): string;
	getColorMode(): ColorMode;
	getThinkingBorderColor(level: ThinkingLevel): (str: string) => string;
	getBashModeBorderColor(): (str: string) => string;
}

export type { ThemeContract as Theme };

/** Shared globalThis keys so tsx and jiti module instances see the same initialized theme. */
export const THEME_KEY = Symbol.for("@caupulican/pi-adaptative:theme");
export const THEME_KEY_OLD = Symbol.for("@mariozechner/pi-coding-agent:theme");

/** Lazy proxy reading the currently initialized global theme from `globalThis[THEME_KEY]`. */
export const theme: ThemeContract = new Proxy({} as ThemeContract, {
	get(_target, prop) {
		const t = (globalThis as Record<symbol, ThemeContract>)[THEME_KEY];
		if (!t) throw new Error("Theme not initialized. Call initTheme() first.");
		const value = (t as unknown as Record<string | symbol, unknown>)[prop];
		return typeof value === "function" ? value.bind(t) : value;
	},
});

export function setGlobalTheme(t: ThemeContract): void {
	(globalThis as Record<symbol, ThemeContract>)[THEME_KEY] = t;
	(globalThis as Record<symbol, ThemeContract>)[THEME_KEY_OLD] = t;
}

/** Export palette colors returned by the L5 theme loader for HTML export. */
export interface ThemeExportColors {
	pageBg?: string;
	cardBg?: string;
	infoBg?: string;
}

/** L5 theme-loader operations injected into L0 so L3/L4 never import `presentation/theme/theme.ts`. */
export interface ThemeLoaderPort {
	getResolvedThemeColors(themeName?: string): Record<string, string>;
	getThemeExportColors(themeName?: string): ThemeExportColors;
	loadThemeFromPath(themePath: string, mode?: ColorMode): ThemeContract;
}

let registeredThemeLoader: ThemeLoaderPort | undefined;

export function registerThemeLoaderPort(port: ThemeLoaderPort): void {
	registeredThemeLoader = port;
}

function requireThemeLoaderPort(): ThemeLoaderPort {
	if (!registeredThemeLoader) {
		throw new Error(
			"ThemeLoaderPort is not registered. Import presentation/theme/theme.ts or call registerThemeLoaderPort() from composition bootstrap.",
		);
	}
	return registeredThemeLoader;
}

export function getResolvedThemeColors(themeName?: string): Record<string, string> {
	return requireThemeLoaderPort().getResolvedThemeColors(themeName);
}

export function getThemeExportColors(themeName?: string): ThemeExportColors {
	return requireThemeLoaderPort().getThemeExportColors(themeName);
}

export function loadThemeFromPath(themePath: string, mode?: ColorMode): ThemeContract {
	return requireThemeLoaderPort().loadThemeFromPath(themePath, mode);
}
