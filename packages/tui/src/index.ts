export { RenderRevision } from "./container-cache.ts";
// Core TUI interfaces and classes

// Autocomplete support
export {
	type AutocompleteItem,
	type AutocompleteProvider,
	type AutocompleteSuggestions,
	CombinedAutocompleteProvider,
	type SlashCommand,
} from "./autocomplete.ts";
export { pasteIntoEditor, wrapBracketedPaste } from "./bracketed-paste.ts";
export { type ColorDepth, detectColorDepth } from "./color-depth.ts";
// Components
export { Box } from "./components/box.ts";
export { CancellableLoader } from "./components/cancellable-loader.ts";
export { Editor, type EditorOptions, type EditorTheme } from "./components/editor.ts";
export type { EditorCodeTheme } from "./components/editor-code.ts";
export { Image, type ImageOptions, type ImageTheme } from "./components/image.ts";
export { Input, type InputOptions } from "./components/input.ts";
export { Loader, type LoaderIndicatorOptions } from "./components/loader.ts";
export {
	type DefaultTextStyle,
	Markdown,
	type MarkdownAlertKind,
	type MarkdownOptions,
	type MarkdownTheme,
} from "./components/markdown.ts";
export {
	type SelectItem,
	SelectList,
	type SelectListLayoutOptions,
	type SelectListTheme,
	type SelectListTruncatePrimaryContext,
} from "./components/select-list.ts";
export { type SettingItem, SettingsList, type SettingsListTheme } from "./components/settings-list.ts";
export { Spacer } from "./components/spacer.ts";
export { Text } from "./components/text.ts";
export { TruncatedText } from "./components/truncated-text.ts";
export { VisibilityContainer } from "./components/visibility-container.ts";
// Editor component interface (for custom editors)
export {
	carryTextRanges,
	type EditorChangeSummary,
	type EditorComponent,
	type EditorHistoryEntry,
	type EditorTextRange,
	firstNonWhitespaceCharacter,
	mergeTextRanges,
} from "./editor-component.ts";
// Fuzzy matching
export { type FuzzyMatch, fuzzyFilter, fuzzyMatch } from "./fuzzy.ts";
// Keybindings
export {
	getKeybindings,
	type Keybinding,
	type KeybindingConflict,
	type KeybindingDefinition,
	type KeybindingDefinitions,
	type Keybindings,
	type KeybindingsConfig,
	KeybindingsManager,
	setKeybindings,
	TUI_KEYBINDINGS,
} from "./keybindings.ts";
// Keyboard input handling
export {
	decodeKittyPrintable,
	isKeyRelease,
	isKeyRepeat,
	isKittyProtocolActive,
	isLegacyMultilineNewline,
	Key,
	type KeyEventType,
	type KeyId,
	matchesKey,
	parseKey,
	setKittyProtocolActive,
} from "./keys.ts";
// The words the library draws itself, which the host sets for the interface language
export {
	type AlertKind,
	ENGLISH_LIBRARY_TEXT,
	type LibraryText,
	libraryText,
	setLibraryText,
} from "./library-text.ts";
export {
	type CenteredVisibleRange,
	getCenteredVisibleRange,
	listNavigationIndex,
	listPositionText,
} from "./list-window.ts";
export { renderMermaidBox } from "./mermaid-box.ts";
// Mouse input handling
export {
	isMouseSequence,
	type MouseAction,
	type MouseButton,
	parseMouseSequence,
	type TerminalMouseEvent,
} from "./mouse.ts";
export { isReducedMotion } from "./reduced-motion.ts";
// Input buffering for batch splitting
export { StdinBuffer, type StdinBufferEventMap, type StdinBufferOptions } from "./stdin-buffer.ts";
// Terminal interface and implementations
export { InputOnlyTerminal, ProcessTerminal, type Terminal } from "./terminal.ts";
// Terminal image support
export {
	allocateImageId,
	applyTerminalSettings,
	type CellDimensions,
	calculateImageRows,
	deleteAllKittyImages,
	deleteKittyImage,
	detectCapabilities,
	encodeITerm2,
	encodeKitty,
	getCapabilities,
	getCellDimensions,
	getGifDimensions,
	getImageDimensions,
	getJpegDimensions,
	getPngDimensions,
	getWebpDimensions,
	hyperlink,
	type ImageDimensions,
	type ImageProtocol,
	type ImageRenderOptions,
	imageFallback,
	isImageLine,
	renderImage,
	resetCapabilitiesCache,
	setCapabilities,
	setCellDimensions,
	type TerminalCapabilities,
	type TerminalCapabilityOverrides,
} from "./terminal-image.ts";
export {
	borrowComponentRows,
	collectTerminalRows,
	componentTerminalRows,
	joinTerminalRows,
	type TerminalRows,
} from "./terminal-rows.ts";
export {
	type Component,
	Container,
	CURSOR_MARKER,
	type Focusable,
	isFocusable,
	type OverlayAnchor,
	type OverlayHandle,
	type OverlayMargin,
	type OverlayOptions,
	type OverlayUnfocusOptions,
	type SizeValue,
	TUI,
} from "./tui.ts";
// Utilities
export {
	fitToWidth,
	getAmbiguousWidthMode,
	sanitizeTerminalLine,
	setAmbiguousWidthMode,
	sliceByColumn,
	styleColumnRange,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "./utils.ts";
