/** Defines the theme JSON schema and derives foreground and background tokens for all theme consumers. */

import { type Static, Type } from "typebox";

const ColorValueSchema = Type.Union([
	Type.String(), // hex "#ff0000", var ref "primary", or empty ""
	Type.Integer({ minimum: 0, maximum: 255 }), // 256-color index
]);

export type ColorValue = Static<typeof ColorValueSchema>;

export const ThemeJsonSchema = Type.Object({
	$schema: Type.Optional(Type.String()),
	name: Type.String(),
	vars: Type.Optional(Type.Record(Type.String(), ColorValueSchema)),
	colors: Type.Object({
		// Core UI
		accent: ColorValueSchema,
		border: ColorValueSchema,
		borderAccent: ColorValueSchema,
		borderMuted: ColorValueSchema,
		success: ColorValueSchema,
		error: ColorValueSchema,
		warning: ColorValueSchema,
		muted: ColorValueSchema,
		dim: ColorValueSchema,
		text: ColorValueSchema,
		thinkingText: ColorValueSchema,
		// Backgrounds & Content Text
		selectedBg: ColorValueSchema,
		userMessageBg: ColorValueSchema,
		userMessageText: ColorValueSchema,
		customMessageBg: ColorValueSchema,
		customMessageText: ColorValueSchema,
		customMessageLabel: ColorValueSchema,
		toolPendingBg: ColorValueSchema,
		toolSuccessBg: ColorValueSchema,
		toolErrorBg: ColorValueSchema,
		/** Surface tone under Workbench panes; optional, defaults to customMessageBg. */
		workbenchSurface: Type.Optional(ColorValueSchema),
		toolTitle: ColorValueSchema,
		toolOutput: ColorValueSchema,
		// Markdown
		mdHeading: ColorValueSchema,
		mdLink: ColorValueSchema,
		mdLinkUrl: ColorValueSchema,
		mdCode: ColorValueSchema,
		mdCodeBlock: ColorValueSchema,
		mdCodeBlockBorder: ColorValueSchema,
		mdQuote: ColorValueSchema,
		mdQuoteBorder: ColorValueSchema,
		mdHr: ColorValueSchema,
		mdListBullet: ColorValueSchema,
		/** Tone of inline **strong** text; optional, strong text keeps the body colour in bold without it. */
		mdBold: Type.Optional(ColorValueSchema),
		/** Tone of inline *emphasis*; optional, emphasis keeps the body colour in italic without it. */
		mdItalic: Type.Optional(ColorValueSchema),
		/** Tone of file paths (`src/a.ts:12`) and issue numbers (`#42`) in plain text; optional, they stay unstyled without it. */
		mdReference: Type.Optional(ColorValueSchema),
		// Tool Diffs
		toolDiffAdded: ColorValueSchema,
		toolDiffRemoved: ColorValueSchema,
		toolDiffContext: ColorValueSchema,
		/** Surface tones under added/removed diff rows; optional, rows keep foreground-only colouring without them. */
		toolDiffAddedBg: Type.Optional(ColorValueSchema),
		toolDiffRemovedBg: Type.Optional(ColorValueSchema),
		/** Surface tone under fenced code blocks (editor, markdown); optional, code blocks stay untinted without it. */
		codeBlockBg: Type.Optional(ColorValueSchema),
		/** Surface tone under the code row holding the editor cursor; falls back to codeBlockBg. */
		codeBlockActiveBg: Type.Optional(ColorValueSchema),
		/** Pill tone under inline `code`; optional, inline code is foreground-only without it. */
		inlineCodeBg: Type.Optional(ColorValueSchema),
		/** Wash painted over mouse-selected conversation cells; optional, selection falls back to reverse video without it. */
		selectionBg: Type.Optional(ColorValueSchema),
		// Syntax Highlighting
		syntaxComment: ColorValueSchema,
		syntaxKeyword: ColorValueSchema,
		syntaxFunction: ColorValueSchema,
		syntaxVariable: ColorValueSchema,
		syntaxString: ColorValueSchema,
		syntaxNumber: ColorValueSchema,
		syntaxType: ColorValueSchema,
		syntaxOperator: ColorValueSchema,
		syntaxPunctuation: ColorValueSchema,
		// Thinking Level Borders (xhigh/max/ultra/persistent share the highest-intensity token)
		thinkingOff: ColorValueSchema,
		thinkingMinimal: ColorValueSchema,
		thinkingLow: ColorValueSchema,
		thinkingMedium: ColorValueSchema,
		thinkingHigh: ColorValueSchema,
		thinkingXhigh: ColorValueSchema,
		// Bash Mode
		bashMode: ColorValueSchema,
	}),
	export: Type.Optional(
		Type.Object({
			pageBg: Type.Optional(ColorValueSchema),
			cardBg: Type.Optional(ColorValueSchema),
			infoBg: Type.Optional(ColorValueSchema),
		}),
	),
});

export type ThemeJson = Static<typeof ThemeJsonSchema>;

type ThemeToken = keyof ThemeJson["colors"];
const BACKGROUND_TOKENS = [
	"selectedBg",
	"userMessageBg",
	"customMessageBg",
	"toolPendingBg",
	"toolSuccessBg",
	"toolErrorBg",
	"workbenchSurface",
	"toolDiffAddedBg",
	"toolDiffRemovedBg",
	"codeBlockBg",
	"codeBlockActiveBg",
	"inlineCodeBg",
	"selectionBg",
] as const satisfies readonly ThemeToken[];

export type ThemeBg = (typeof BACKGROUND_TOKENS)[number];
export type ThemeColor = Exclude<ThemeToken, ThemeBg>;

const backgrounds: ReadonlySet<string> = new Set(BACKGROUND_TOKENS);

export function isThemeBackground(token: string): token is ThemeBg {
	return backgrounds.has(token);
}
