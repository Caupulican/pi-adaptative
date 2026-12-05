import * as os from "node:os";
import { dirname } from "node:path";
import {
	type Component,
	Container,
	type Focusable,
	getKeybindings,
	Input,
	Spacer,
	Text,
	truncateToWidth,
	visibleWidth,
} from "@caupulican/pi-tui";
import { KeybindingsManager } from "../../../core/keybindings.ts";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { canonicalPath, sessionStorageRootsOfFile } from "../../../core/orchestration-homes.ts";
import { deleteForegroundSessionBundle } from "../../../core/session-artifact-bundle.ts";
import { harnessLog } from "../../../kernel/harness-log.ts";
import type { SessionInfo, SessionListProgress } from "../../../kernel/node.ts";
import { keyHint, keyText } from "../../../presentation/keybinding-hints.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { canonicalizePath as _canonicalizePath } from "../../../utils/paths.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import {
	type AllScopeMode,
	beginSessionListLoad,
	finishSessionListLoad,
	getCachedSessionList,
	invalidateSessionCacheEpoch,
	publishSessionListCache,
	removeDeletedSessionFromSharedCache,
	type SessionScope,
	sessionCacheKey,
} from "./session-selector-cache.ts";
import { filterAndSortSessions, hasSessionName, type NameFilter, type SortMode } from "./session-selector-search.ts";

function shortenPath(path: string): string {
	const home = os.homedir();
	if (!path) return path;
	if (path.startsWith(home)) {
		return `~${path.slice(home.length)}`;
	}
	return path;
}

function formatSessionDate(date: Date): string {
	const now = new Date();
	const diffMs = now.getTime() - date.getTime();
	const diffMins = Math.floor(diffMs / 60000);
	const diffHours = Math.floor(diffMs / 3600000);
	const diffDays = Math.floor(diffMs / 86400000);
	const age = interfaceText().selectors.session.date;

	if (diffMins < 1) return age.now;
	if (diffMins < 60) return age.minutes(diffMins);
	if (diffHours < 24) return age.hours(diffHours);
	if (diffDays < 7) return age.days(diffDays);
	if (diffDays < 30) return age.weeks(Math.floor(diffDays / 7));
	if (diffDays < 365) return age.months(Math.floor(diffDays / 30));
	return age.years(Math.floor(diffDays / 365));
}

/** A session operation's raw error text goes to the harness log; the owner sees a plain sentence instead. */
function logSessionError(message: string, error: string | undefined): void {
	harnessLog.debug("ui", message, () => ({ error }));
}

function canonicalizePath(path: string | undefined): string | undefined {
	if (!path) return path;
	return _canonicalizePath(path);
}

class SessionSelectorHeader implements Component {
	private scope: SessionScope;
	private sortMode: SortMode;
	private nameFilter: NameFilter;
	private requestRender: () => void;
	private loading = false;
	private loadProgress: { loaded: number; total: number } | null = null;
	private showPath = false;
	private confirmingDeletePath: string | null = null;
	private statusMessage: { type: "info" | "error"; message: string } | null = null;
	private statusTimeout: ReturnType<typeof setTimeout> | null = null;
	private showRenameHint = false;

	constructor(scope: SessionScope, sortMode: SortMode, nameFilter: NameFilter, requestRender: () => void) {
		this.scope = scope;
		this.sortMode = sortMode;
		this.nameFilter = nameFilter;
		this.requestRender = requestRender;
	}

	setScope(scope: SessionScope): void {
		this.scope = scope;
	}

	setSortMode(sortMode: SortMode): void {
		this.sortMode = sortMode;
	}

	setNameFilter(nameFilter: NameFilter): void {
		this.nameFilter = nameFilter;
	}

	setLoading(loading: boolean): void {
		this.loading = loading;
		// Progress is scoped to the current load; clear whenever the loading state is set
		this.loadProgress = null;
	}

	setProgress(loaded: number, total: number): void {
		this.loadProgress = { loaded, total };
	}

	setShowPath(showPath: boolean): void {
		this.showPath = showPath;
	}

	setShowRenameHint(show: boolean): void {
		this.showRenameHint = show;
	}

	setConfirmingDeletePath(path: string | null): void {
		this.confirmingDeletePath = path;
	}

	private clearStatusTimeout(): void {
		if (!this.statusTimeout) return;
		clearTimeout(this.statusTimeout);
		this.statusTimeout = null;
	}

	setStatusMessage(msg: { type: "info" | "error"; message: string } | null, autoHideMs?: number): void {
		this.clearStatusTimeout();
		this.statusMessage = msg;
		if (!msg || !autoHideMs) return;

		this.statusTimeout = setTimeout(() => {
			this.statusMessage = null;
			this.statusTimeout = null;
			this.requestRender();
		}, autoHideMs);
	}

	invalidate(): void {}

	render(width: number): string[] {
		const text = interfaceText().selectors.session;
		const title = this.scope === "current" ? text.titleCurrent : text.titleAll;
		const leftText = theme.bold(title);

		const sortLabel =
			this.sortMode === "threaded"
				? text.sortThreaded
				: this.sortMode === "recent"
					? text.sortRecent
					: text.sortFuzzy;
		const sortText = theme.fg("muted", text.sortLabel) + theme.fg("accent", sortLabel);

		const nameLabel = this.nameFilter === "all" ? text.nameAll : text.nameNamed;
		const nameText = theme.fg("muted", text.nameLabel) + theme.fg("accent", nameLabel);

		let scopeText: string;
		if (this.loading) {
			const progressText = this.loadProgress ? `${this.loadProgress.loaded}/${this.loadProgress.total}` : "...";
			scopeText = `${theme.fg("muted", text.scopeCurrentOff)}${theme.fg("accent", text.loading(progressText))}`;
		} else if (this.scope === "current") {
			scopeText = `${theme.fg("accent", text.scopeCurrentOn)}${theme.fg("muted", text.scopeAllOff)}`;
		} else {
			scopeText = `${theme.fg("muted", text.scopeCurrentOff)}${theme.fg("accent", text.scopeAllOn)}`;
		}

		const rightText = truncateToWidth(`${scopeText}  ${nameText}  ${sortText}`, width, "");
		const availableLeft = Math.max(0, width - visibleWidth(rightText) - 1);
		const left = truncateToWidth(leftText, availableLeft, "");
		const spacing = Math.max(0, width - visibleWidth(left) - visibleWidth(rightText));

		// Build hint lines - changes based on state (all branches truncate to width)
		let hintLine1: string;
		let hintLine2: string;
		if (this.confirmingDeletePath !== null) {
			const hints = interfaceText().selectors.shared;
			const confirmHint = text.deletionConfirm(
				`${keyHint("tui.select.confirm", hints.confirm)} · ${keyHint("tui.select.cancel", hints.cancel)}`,
			);
			hintLine1 = theme.fg("error", truncateToWidth(confirmHint, width, "…"));
			hintLine2 = "";
		} else if (this.statusMessage) {
			const color = this.statusMessage.type === "error" ? "error" : "accent";
			hintLine1 = theme.fg(color, truncateToWidth(this.statusMessage.message, width, "…"));
			hintLine2 = "";
		} else {
			const pathState = this.showPath ? text.stateOn : text.stateOff;
			const sep = theme.fg("muted", " · ");
			const hint1 = keyHint("tui.input.tab", text.hintScope) + sep + theme.fg("muted", text.hintPatterns);
			const hint2Parts = [
				keyHint("app.session.toggleSort", text.hintSort),
				keyHint("app.session.toggleNamedFilter", text.hintNamed),
				keyHint("app.session.delete", text.hintDelete),
				keyHint("app.session.togglePath", text.hintPath(pathState)),
			];
			if (this.showRenameHint) {
				hint2Parts.push(keyHint("app.session.rename", text.hintRename));
			}
			const hint2 = hint2Parts.join(sep);
			hintLine1 = truncateToWidth(hint1, width, "…");
			hintLine2 = truncateToWidth(hint2, width, "…");
		}

		return [`${left}${" ".repeat(spacing)}${rightText}`, hintLine1, hintLine2];
	}
}

/** A session tree node for hierarchical display */
interface SessionTreeNode {
	session: SessionInfo;
	children: SessionTreeNode[];
}

/** Flattened node for display with tree structure info */
interface FlatSessionNode {
	session: SessionInfo;
	depth: number;
	isLast: boolean;
	/** For each ancestor level, whether there are more siblings after it */
	ancestorContinues: boolean[];
}

/**
 * Build a tree structure from sessions based on parentSessionPath.
 * Returns root nodes sorted by modified date (descending).
 */
function buildSessionTree(sessions: SessionInfo[]): SessionTreeNode[] {
	const byPath = new Map<string, SessionTreeNode>();

	for (const session of sessions) {
		const sessionPath = canonicalizePath(session.path) ?? session.path;
		byPath.set(sessionPath, { session, children: [] });
	}

	const roots: SessionTreeNode[] = [];

	for (const session of sessions) {
		const sessionPath = canonicalizePath(session.path) ?? session.path;
		const node = byPath.get(sessionPath)!;
		const parentPath = canonicalizePath(session.parentSessionPath);

		if (parentPath && byPath.has(parentPath)) {
			byPath.get(parentPath)!.children.push(node);
		} else {
			roots.push(node);
		}
	}

	// Sort children and roots by modified date (descending)
	const sortNodes = (nodes: SessionTreeNode[]): void => {
		nodes.sort((a, b) => b.session.modified.getTime() - a.session.modified.getTime());
		for (const node of nodes) {
			sortNodes(node.children);
		}
	};
	sortNodes(roots);

	return roots;
}

/**
 * Flatten tree into display list with tree structure metadata.
 */
function flattenSessionTree(roots: SessionTreeNode[]): FlatSessionNode[] {
	const result: FlatSessionNode[] = [];

	const walk = (node: SessionTreeNode, depth: number, ancestorContinues: boolean[], isLast: boolean): void => {
		result.push({ session: node.session, depth, isLast, ancestorContinues });

		for (let i = 0; i < node.children.length; i++) {
			const childIsLast = i === node.children.length - 1;
			// Only show continuation line for non-root ancestors
			const continues = depth > 0 ? !isLast : false;
			walk(node.children[i]!, depth + 1, [...ancestorContinues, continues], childIsLast);
		}
	};

	for (let i = 0; i < roots.length; i++) {
		walk(roots[i]!, 0, [], i === roots.length - 1);
	}

	return result;
}

/**
 * Custom session list component with multi-line items and search
 */
class SessionList implements Component, Focusable {
	public getSelectedSessionPath(): string | undefined {
		const selected = this.filteredSessions[this.selectedIndex];
		return selected?.session.path;
	}
	private allSessions: SessionInfo[] = [];
	private filteredSessions: FlatSessionNode[] = [];
	private selectedIndex: number = 0;
	private searchInput: Input;
	private showCwd = false;
	private sortMode: SortMode = "threaded";
	private nameFilter: NameFilter = "all";
	private keybindings: KeybindingsManager;
	private showPath = false;
	private confirmingDeletePath: string | null = null;
	private currentSessionCanonicalPath?: string;
	private loading = false;
	public onSelect?: (sessionPath: string) => void;
	public onCancel?: () => void;
	public onExit: () => void = () => {};
	public onToggleScope?: () => void;
	public onToggleSort?: () => void;
	public onToggleNameFilter?: () => void;
	public onTogglePath?: (showPath: boolean) => void;
	public onDeleteConfirmationChange?: (path: string | null) => void;
	public onDeleteSession?: (sessionPath: string) => Promise<void>;
	public onRenameSession?: (sessionPath: string) => void;
	public onError?: (message: string) => void;
	private maxVisible: number = 10; // Max sessions visible (one line each)

	// Focusable implementation - propagate to searchInput for IME cursor positioning
	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}

	constructor(
		sessions: SessionInfo[],
		showCwd: boolean,
		sortMode: SortMode,
		nameFilter: NameFilter,
		keybindings: KeybindingsManager,
		currentSessionFilePath?: string,
	) {
		this.allSessions = sessions;
		this.filteredSessions = [];
		this.searchInput = new Input();
		this.showCwd = showCwd;
		this.sortMode = sortMode;
		this.nameFilter = nameFilter;
		this.keybindings = keybindings;
		this.currentSessionCanonicalPath = canonicalizePath(currentSessionFilePath);
		this.filterSessions("");

		// Handle Enter in search input - select current item
		this.searchInput.onSubmit = () => {
			if (this.filteredSessions[this.selectedIndex]) {
				const selected = this.filteredSessions[this.selectedIndex];
				if (this.onSelect) {
					this.onSelect(selected.session.path);
				}
			}
		};
	}

	setSortMode(sortMode: SortMode): void {
		this.sortMode = sortMode;
		this.filterSessions(this.searchInput.getValue());
	}

	setNameFilter(nameFilter: NameFilter): void {
		this.nameFilter = nameFilter;
		this.filterSessions(this.searchInput.getValue());
	}

	setSessions(sessions: SessionInfo[], showCwd: boolean): void {
		this.allSessions = sessions;
		this.showCwd = showCwd;
		this.filterSessions(this.searchInput.getValue());
	}

	setLoading(loading: boolean): void {
		this.loading = loading;
	}

	private filterSessions(query: string): void {
		const previousPath = this.filteredSessions[this.selectedIndex]?.session.path;
		const trimmed = query.trim();
		const nameFiltered =
			this.nameFilter === "all" ? this.allSessions : this.allSessions.filter((session) => hasSessionName(session));

		if (this.sortMode === "threaded" && !trimmed) {
			// Threaded mode without search: show tree structure
			const roots = buildSessionTree(nameFiltered);
			this.filteredSessions = flattenSessionTree(roots);
		} else {
			// Other modes or with search: flat list
			const filtered = filterAndSortSessions(nameFiltered, query, this.sortMode, "all");
			this.filteredSessions = filtered.map((session) => ({
				session,
				depth: 0,
				isLast: true,
				ancestorContinues: [],
			}));
		}
		const keptIndex = previousPath
			? this.filteredSessions.findIndex((node) => node.session.path === previousPath)
			: -1;
		this.selectedIndex =
			keptIndex >= 0 ? keptIndex : Math.min(this.selectedIndex, Math.max(0, this.filteredSessions.length - 1));
	}

	private setConfirmingDeletePath(path: string | null): void {
		this.confirmingDeletePath = path;
		this.onDeleteConfirmationChange?.(path);
	}

	private startDeleteConfirmationForSelectedSession(): void {
		const selected = this.filteredSessions[this.selectedIndex];
		if (!selected) return;

		// Prevent deleting current session
		if (this.isCurrentSessionPath(selected.session.path)) {
			this.onError?.(interfaceText().selectors.session.cannotDeleteActive);
			return;
		}

		this.setConfirmingDeletePath(selected.session.path);
	}

	private isCurrentSessionPath(path: string): boolean {
		if (!this.currentSessionCanonicalPath) return false;
		return (canonicalizePath(path) ?? path) === this.currentSessionCanonicalPath;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const lines: string[] = [];

		// Render search input
		lines.push(...this.searchInput.render(width));
		lines.push(""); // Blank line after search

		if (this.filteredSessions.length === 0) {
			if (this.loading) {
				lines.push(theme.fg("dim", "  ░░░░░░░░░░░░░░░░░░░░░░░░  ···"));
				lines.push(theme.fg("dim", "  ░░░░░░░░░░░░░░░░░░  ···"));
				lines.push(theme.fg("dim", "  ░░░░░░░░░░░░░░░░░░░░  ···"));
				return lines;
			}
			const text = interfaceText().selectors.session;
			let emptyMessage: string;
			if (this.nameFilter === "named") {
				const toggleKey = keyText("app.session.toggleNamedFilter");
				if (this.showCwd) {
					emptyMessage = text.emptyNamedEverywhere(toggleKey);
				} else {
					emptyMessage = text.emptyNamedHere(toggleKey);
				}
			} else if (this.showCwd) {
				// "All" scope - no sessions anywhere that match filter
				emptyMessage = text.emptyEverywhere;
			} else {
				// "Current folder" scope - hint to try "all"
				emptyMessage = text.emptyHere;
			}
			lines.push(theme.fg("muted", truncateToWidth(emptyMessage, width, "…")));
			return lines;
		}

		// Calculate visible range with scrolling
		const startIndex = Math.max(
			0,
			Math.min(this.selectedIndex - Math.floor(this.maxVisible / 2), this.filteredSessions.length - this.maxVisible),
		);
		const endIndex = Math.min(startIndex + this.maxVisible, this.filteredSessions.length);

		// Render visible sessions (one line each with tree structure)
		for (let i = startIndex; i < endIndex; i++) {
			const node = this.filteredSessions[i]!;
			const session = node.session;
			const isSelected = i === this.selectedIndex;
			const isConfirmingDelete = session.path === this.confirmingDeletePath;
			const isCurrent = this.isCurrentSessionPath(session.path);

			// Build tree prefix
			const prefix = this.buildTreePrefix(node);

			// Session display text (name or first message)
			const hasName = !!session.name;
			const displayText = session.name ?? session.firstMessage;
			const normalizedMessage = displayText.replace(/[\x00-\x1f\x7f]/g, " ").trim();

			// Right side: message count and age
			const age = formatSessionDate(session.modified);
			const msgCount = String(session.messageCount);
			let rightPart = `${msgCount} ${age}`;
			if (this.showCwd && session.cwd) {
				rightPart = `${shortenPath(session.cwd)} ${rightPart}`;
			}
			if (this.showPath) {
				rightPart = `${shortenPath(session.path)} ${rightPart}`;
			}

			// Cursor
			const cursor = isSelected ? theme.fg("accent", "› ") : "  ";

			// Calculate available width for message
			const prefixWidth = visibleWidth(prefix);
			const rightWidth = visibleWidth(rightPart) + 2; // +2 for spacing
			const availableForMsg = width - 2 - prefixWidth - rightWidth; // -2 for cursor

			const truncatedMsg = truncateToWidth(normalizedMessage, Math.max(10, availableForMsg), "…");

			// Style message
			let messageColor: "error" | "warning" | "accent" | null = null;
			if (isConfirmingDelete) {
				messageColor = "error";
			} else if (isCurrent) {
				messageColor = "accent";
			} else if (hasName) {
				messageColor = "warning";
			}
			let styledMsg = messageColor ? theme.fg(messageColor, truncatedMsg) : truncatedMsg;
			if (isSelected) {
				styledMsg = theme.bold(styledMsg);
			}

			// Build line
			const leftPart = cursor + theme.fg("dim", prefix) + styledMsg;
			const leftWidth = visibleWidth(leftPart);
			const spacing = Math.max(1, width - leftWidth - visibleWidth(rightPart));
			const styledRight = theme.fg(isConfirmingDelete ? "error" : "dim", rightPart);

			let line = leftPart + " ".repeat(spacing) + styledRight;
			if (isSelected) {
				line = theme.bg("selectedBg", line);
			}
			lines.push(truncateToWidth(line, width));
		}

		// Add scroll indicator if needed
		if (startIndex > 0 || endIndex < this.filteredSessions.length) {
			const scrollText = `  (${this.selectedIndex + 1}/${this.filteredSessions.length})`;
			const scrollInfo = theme.fg("muted", truncateToWidth(scrollText, width, ""));
			lines.push(scrollInfo);
		}

		return lines;
	}

	private buildTreePrefix(node: FlatSessionNode): string {
		if (node.depth === 0) {
			return "";
		}

		const parts = node.ancestorContinues.map((continues) => (continues ? "│  " : "   "));
		const branch = node.isLast ? "└─ " : "├─ ";
		return parts.join("") + branch;
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();

		// Handle delete confirmation state first - intercept all keys
		if (this.confirmingDeletePath !== null) {
			if (kb.matches(keyData, "tui.select.confirm")) {
				const pathToDelete = this.confirmingDeletePath;
				this.setConfirmingDeletePath(null);
				void this.onDeleteSession?.(pathToDelete);
				return;
			}
			if (kb.matches(keyData, "tui.select.cancel")) {
				this.setConfirmingDeletePath(null);
				return;
			}
			// Ignore all other keys while confirming
			return;
		}

		if (kb.matches(keyData, "tui.input.tab")) {
			if (this.onToggleScope) {
				this.onToggleScope();
			}
			return;
		}

		if (kb.matches(keyData, "app.session.toggleSort")) {
			this.onToggleSort?.();
			return;
		}

		if (this.keybindings.matches(keyData, "app.session.toggleNamedFilter")) {
			this.onToggleNameFilter?.();
			return;
		}

		// Ctrl+P: toggle path display
		if (kb.matches(keyData, "app.session.togglePath")) {
			this.showPath = !this.showPath;
			this.onTogglePath?.(this.showPath);
			return;
		}

		// Rename selected session
		if (kb.matches(keyData, "app.session.rename")) {
			const selected = this.filteredSessions[this.selectedIndex];
			if (selected) {
				this.onRenameSession?.(selected.session.path);
			}
			return;
		}

		// Delete shortcuts only open confirmation when search is empty so editing text never deletes a session
		if (kb.matches(keyData, "app.session.delete") || kb.matches(keyData, "app.session.deleteNoninvasive")) {
			if (this.searchInput.getValue().length > 0) {
				this.searchInput.handleInput(keyData);
				this.filterSessions(this.searchInput.getValue());
				return;
			}
			this.startDeleteConfirmationForSelectedSession();
			return;
		}

		// Up arrow
		if (kb.matches(keyData, "tui.select.up")) {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
		}
		// Down arrow
		else if (kb.matches(keyData, "tui.select.down")) {
			this.selectedIndex = Math.min(this.filteredSessions.length - 1, this.selectedIndex + 1);
		}
		// Page up - jump up by maxVisible items
		else if (kb.matches(keyData, "tui.select.pageUp")) {
			this.selectedIndex = Math.max(0, this.selectedIndex - this.maxVisible);
		}
		// Page down - jump down by maxVisible items
		else if (kb.matches(keyData, "tui.select.pageDown")) {
			this.selectedIndex = Math.min(this.filteredSessions.length - 1, this.selectedIndex + this.maxVisible);
		}
		// Enter
		else if (kb.matches(keyData, "tui.select.confirm")) {
			const selected = this.filteredSessions[this.selectedIndex];
			if (selected && this.onSelect) {
				this.onSelect(selected.session.path);
			}
		}
		// Escape - cancel
		else if (kb.matches(keyData, "tui.select.cancel")) {
			if (this.onCancel) {
				this.onCancel();
			}
		}
		// Pass everything else to search input
		else {
			this.searchInput.handleInput(keyData);
			this.filterSessions(this.searchInput.getValue());
		}
	}
}

type SessionsLoader = (onProgress?: SessionListProgress) => Promise<SessionInfo[]>;

/**
 * Component that renders a session selector
 */
export class SessionSelectorComponent extends Container implements Focusable {
	handleInput(data: string): void {
		if (this.mode === "rename") {
			const kb = getKeybindings();
			if (kb.matches(data, "tui.select.cancel")) {
				this.exitRenameMode();
				return;
			}
			this.renameInput.handleInput(data);
			return;
		}

		this.sessionList.handleInput(data);
	}

	private canRename = true;
	private sessionList: SessionList;
	private header: SessionSelectorHeader;
	private keybindings: KeybindingsManager;
	private scope: SessionScope = "current";
	private sortMode: SortMode = "threaded";
	private nameFilter: NameFilter = "all";
	private currentSessions: SessionInfo[] | null = null;
	private allSessions: SessionInfo[] | null = null;
	private currentSessionsLoader: SessionsLoader;
	private allSessionsLoader: SessionsLoader;
	private onCancel: () => void;
	private requestRender: () => void;
	private renameSession?: (sessionPath: string, currentName: string | undefined) => Promise<void>;
	private currentLoading = false;
	private allLoading = false;
	private currentLoadSeq = 0;
	private allLoadSeq = 0;

	private mode: "list" | "rename" = "list";
	private renameInput = new Input();
	private renameTargetPath: string | null = null;
	private renameStatusText = new Text("", 1, 0);
	private deletingPath: string | null = null;
	private readonly agentDir: string;
	private readonly cwdRoot: string;
	private readonly sessionDirRoot: string;
	private readonly allSessionDirRoot: string;
	private readonly allScopeMode: AllScopeMode;
	private readonly revalidatedScopes = new Set<SessionScope>();
	private readonly activeLoadEpochs = new Map<SessionScope, { key: string; epoch: number }>();
	private disposed = false;

	private cacheKey(scope: SessionScope): string {
		return sessionCacheKey({
			agentDir: this.agentDir,
			scope,
			cwdRoot: this.cwdRoot,
			sessionDirRoot: this.sessionDirRoot,
			allSessionDirRoot: this.allSessionDirRoot,
			allScopeMode: this.allScopeMode,
		});
	}

	/** Invalidate any in-flight shared cache publication owned by this selector (on close, selection, or superseding). */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.header.setStatusMessage(null);
		for (const { key, epoch } of this.activeLoadEpochs.values()) {
			invalidateSessionCacheEpoch(key, epoch);
		}
		this.activeLoadEpochs.clear();
	}

	// Focusable implementation - propagate to sessionList for IME cursor positioning
	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.sessionList.focused = value;
		this.renameInput.focused = value;
		if (value && this.mode === "rename") {
			this.renameInput.focused = true;
		}
	}

	private buildBaseLayout(content: Component, options?: { showHeader?: boolean }): void {
		this.clear();
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder((s) => theme.fg("accent", s)));
		this.addChild(new Spacer(1));
		if (options?.showHeader ?? true) {
			this.addChild(this.header);
			this.addChild(new Spacer(1));
		}
		this.addChild(content);
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder((s) => theme.fg("accent", s)));
	}

	constructor(
		currentSessionsLoader: SessionsLoader,
		allSessionsLoader: SessionsLoader,
		onSelect: (sessionPath: string) => void,
		onCancel: () => void,
		onExit: () => void,
		requestRender: () => void,
		options: {
			agentDir: string;
			cwd?: string;
			sessionDir?: string;
			allSessionDir?: string;
			allScopeMode?: AllScopeMode;
			renameSession?: (sessionPath: string, currentName: string | undefined) => Promise<void>;
			showRenameHint?: boolean;
			keybindings?: KeybindingsManager;
		},
		currentSessionFilePath?: string,
	) {
		super();
		this.keybindings = options?.keybindings ?? KeybindingsManager.create();
		this.agentDir = options.agentDir;
		this.cwdRoot = canonicalPath(options?.cwd ?? process.cwd());
		this.sessionDirRoot = options?.sessionDir
			? canonicalPath(options.sessionDir)
			: currentSessionFilePath
				? dirname(canonicalPath(currentSessionFilePath))
				: "";
		this.allSessionDirRoot = options?.allSessionDir ? canonicalPath(options.allSessionDir) : "";
		this.allScopeMode = options?.allScopeMode ?? "recursive";
		this.currentSessionsLoader = currentSessionsLoader;
		this.allSessionsLoader = allSessionsLoader;
		this.onCancel = onCancel;
		this.requestRender = requestRender;
		this.header = new SessionSelectorHeader(this.scope, this.sortMode, this.nameFilter, this.requestRender);
		const renameSession = options?.renameSession;
		this.renameSession = renameSession;
		this.canRename = !!renameSession;
		this.header.setShowRenameHint(options?.showRenameHint ?? this.canRename);

		const cachedCurrent = getCachedSessionList(this.cacheKey("current")) ?? null;
		const cachedAll = getCachedSessionList(this.cacheKey("all")) ?? null;
		this.currentSessions = cachedCurrent;
		this.allSessions = cachedAll;

		// Create session list (starts with cached SWR entries when available)
		this.sessionList = new SessionList(
			cachedCurrent ?? [],
			false,
			this.sortMode,
			this.nameFilter,
			this.keybindings,
			currentSessionFilePath,
		);
		this.sessionList.setLoading(!cachedCurrent);

		this.buildBaseLayout(this.sessionList);

		this.renameInput.onSubmit = (value) => {
			void this.confirmRename(value);
		};

		// Ensure header status timeouts and pending publication ownership are cleared when leaving the selector
		const clearStatusMessage = () => this.dispose();
		this.sessionList.onSelect = (sessionPath) => {
			clearStatusMessage();
			onSelect(sessionPath);
		};
		this.sessionList.onCancel = () => {
			clearStatusMessage();
			onCancel();
		};
		this.sessionList.onExit = () => {
			clearStatusMessage();
			onExit();
		};
		this.sessionList.onToggleScope = () => this.toggleScope();
		this.sessionList.onToggleSort = () => this.toggleSortMode();
		this.sessionList.onToggleNameFilter = () => this.toggleNameFilter();
		this.sessionList.onRenameSession = (sessionPath) => {
			if (!renameSession) return;
			if (this.scope === "current" && this.currentLoading) return;
			if (this.scope === "all" && this.allLoading) return;

			const sessions = this.scope === "all" ? (this.allSessions ?? []) : (this.currentSessions ?? []);
			const session = sessions.find((s) => s.path === sessionPath);
			this.enterRenameMode(sessionPath, session?.name);
		};

		// Sync list events to header
		this.sessionList.onTogglePath = (showPath) => {
			this.header.setShowPath(showPath);
			this.requestRender();
		};
		this.sessionList.onDeleteConfirmationChange = (path) => {
			this.header.setConfirmingDeletePath(path);
			this.requestRender();
		};
		this.sessionList.onError = (msg) => {
			this.header.setStatusMessage({ type: "error", message: msg }, 3000);
			this.requestRender();
		};

		// Handle session deletion
		this.sessionList.onDeleteSession = async (sessionPath: string) => {
			if (this.deletingPath) return;
			const listedSessions = [...(this.currentSessions ?? []), ...(this.allSessions ?? [])];
			const selected = listedSessions.find((session) => session.path === sessionPath);
			if (!selected) {
				this.header.setStatusMessage(
					{ type: "error", message: interfaceText().selectors.session.deleteTargetGone },
					3000,
				);
				this.requestRender();
				return;
			}
			this.deletingPath = sessionPath;
			try {
				const result = await deleteForegroundSessionBundle({
					agentDir: options.agentDir,
					// The bundle lives in the home of the directory the file lies in.
					orchestrationHome: sessionStorageRootsOfFile(options.agentDir, sessionPath).orchestrationHome,
					parentSessionId: selected.id,
					sessionPath,
				});

				if (result.foreground.ok) {
					const affectedKeys = [this.cacheKey("current"), this.cacheKey("all")];
					removeDeletedSessionFromSharedCache(affectedKeys, sessionPath);
					if (this.disposed) return;

					if (this.currentSessions) {
						this.currentSessions =
							getCachedSessionList(this.cacheKey("current")) ??
							this.currentSessions.filter((s) => s.path !== sessionPath);
					}
					if (this.allSessions) {
						this.allSessions =
							getCachedSessionList(this.cacheKey("all")) ??
							this.allSessions.filter((s) => s.path !== sessionPath);
					}

					const sessions = this.scope === "all" ? (this.allSessions ?? []) : (this.currentSessions ?? []);
					const showCwd = this.scope === "all";
					this.sessionList.setSessions(sessions, showCwd);

					const text = interfaceText().selectors.session;
					if (result.complete) {
						const msg = result.foreground.method === "trash" ? text.movedToTrash : text.deleted;
						this.header.setStatusMessage({ type: "info", message: msg }, 2000);
					} else {
						// The identifiers name what stayed behind in the log; the labels are what the owner reads.
						const parts = [
							{ id: "journal", label: text.remainderJournals, part: result.journal },
							{ id: "watches", label: text.remainderWatches, part: result.watches },
							{ id: "workerArtifacts", label: text.remainderWorkerArtifacts, part: result.workerArtifacts },
						];
						const remaining = parts.filter((entry) => !entry.part.ok);
						for (const { id, part } of remaining) {
							logSessionError(`a session ${id} could not be removed`, "error" in part ? part.error : undefined);
						}
						const detail = text.remainder(remaining.map((entry) => entry.label));
						this.header.setStatusMessage(
							{
								type: "error",
								message: text.removedWithRemainder(detail),
							},
							5000,
						);
					}
					await this.refreshSessionsAfterMutation();
				} else {
					if (this.disposed) return;
					logSessionError("the session's files could not be deleted", result.foreground.error);
					this.header.setStatusMessage(
						{ type: "error", message: interfaceText().selectors.session.deleteFailed },
						3000,
					);
				}
			} catch (error) {
				// A remover or settlement may fail after partial effects. Refresh actual state, never claim success.
				logSessionError(
					"a session deletion did not finish",
					error instanceof Error ? error.message : String(error),
				);
				if (this.disposed) return;
				await this.refreshSessionsAfterMutation();
				this.header.setStatusMessage(
					{
						type: "error",
						message: interfaceText().selectors.session.deleteUnfinished,
					},
					5000,
				);
			} finally {
				this.deletingPath = null;
			}

			if (!this.disposed) this.requestRender();
		};

		// Start loading current sessions immediately
		this.loadCurrentSessions();
	}

	private loadCurrentSessions(): void {
		void this.loadScope("current", "initial");
	}

	private enterRenameMode(sessionPath: string, currentName: string | undefined): void {
		this.mode = "rename";
		this.renameTargetPath = sessionPath;
		this.renameInput.setValue(currentName ?? "");
		this.renameInput.focused = true;

		this.renameStatusText.setText("");
		const panel = new Container();
		const text = interfaceText().selectors.session;
		panel.addChild(new Text(theme.bold(text.renameTitle), 1, 0));
		panel.addChild(new Spacer(1));
		panel.addChild(this.renameInput);
		panel.addChild(new Spacer(1));
		panel.addChild(
			new Text(
				theme.fg("muted", text.renameHint(keyText("tui.select.confirm"), keyText("tui.select.cancel"))),
				1,
				0,
			),
		);
		panel.addChild(this.renameStatusText);

		this.buildBaseLayout(panel, { showHeader: false });
		this.requestRender();
	}

	private exitRenameMode(): void {
		this.mode = "list";
		this.renameTargetPath = null;
		this.renameStatusText.setText("");

		this.buildBaseLayout(this.sessionList);

		this.requestRender();
	}

	private async confirmRename(value: string): Promise<void> {
		const next = value.trim();
		if (!next) {
			this.renameStatusText.setText(theme.fg("error", interfaceText().selectors.session.renameTitle));
			this.requestRender();
			return;
		}
		const target = this.renameTargetPath;
		if (!target) {
			this.exitRenameMode();
			return;
		}

		// Find current name for callback
		const renameSession = this.renameSession;
		if (!renameSession) {
			this.exitRenameMode();
			return;
		}

		try {
			await renameSession(target, next);
			await this.refreshSessionsAfterMutation();
			this.exitRenameMode();
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			logSessionError("the session could not be renamed", detail);
			this.renameStatusText.setText(theme.fg("error", detail || interfaceText().selectors.session.loadFailed));
			this.requestRender();
		}
	}

	private async loadScope(scope: SessionScope, reason: "initial" | "refresh" | "toggle"): Promise<void> {
		if (this.disposed) return;
		const showCwd = scope === "all";

		// Mark loading
		if (scope === "current") {
			this.currentLoading = true;
		} else {
			this.allLoading = true;
		}

		const seq = scope === "all" ? ++this.allLoadSeq : ++this.currentLoadSeq;
		const key = this.cacheKey(scope);
		const epoch = beginSessionListLoad(key);
		this.activeLoadEpochs.set(scope, { key, epoch });
		const isCurrentSeq = () =>
			!this.disposed && (scope === "current" ? seq === this.currentLoadSeq : seq === this.allLoadSeq);
		const cached = getCachedSessionList(key);
		this.header.setScope(scope);
		this.header.setLoading(true);
		this.sessionList.setLoading(!cached && !(scope === "all" ? this.allSessions : this.currentSessions)?.length);
		this.requestRender();

		const onProgress = (loaded: number, total: number) => {
			if (scope !== this.scope || !isCurrentSeq()) return;
			this.header.setProgress(loaded, total);
			this.requestRender();
		};

		try {
			const sessions = await (scope === "current"
				? this.currentSessionsLoader(onProgress)
				: this.allSessionsLoader(onProgress));

			if (this.disposed || !isCurrentSeq()) return;

			// Fence shared cache writes by shared epoch while always settling a live selector's own UI state.
			publishSessionListCache(key, epoch, sessions);
			this.revalidatedScopes.add(scope);
			if (scope === "current") {
				this.currentSessions = sessions;
				this.currentLoading = false;
			} else {
				this.allSessions = sessions;
				this.allLoading = false;
			}

			if (scope !== this.scope) return;

			this.header.setLoading(false);
			this.sessionList.setLoading(false);
			this.sessionList.setSessions(sessions, showCwd);
			this.requestRender();

			if (scope === "all" && sessions.length === 0 && (this.currentSessions?.length ?? 0) === 0) {
				this.onCancel();
			}
		} catch (err) {
			if (!isCurrentSeq()) return;
			if (scope === "current") {
				this.currentLoading = false;
			} else {
				this.allLoading = false;
			}

			if (scope !== this.scope) return;

			logSessionError("the session list could not be loaded", err instanceof Error ? err.message : String(err));
			this.header.setLoading(false);
			this.sessionList.setLoading(false);
			this.header.setStatusMessage({ type: "error", message: interfaceText().selectors.session.loadFailed }, 4000);

			if (reason === "initial") {
				this.sessionList.setSessions([], showCwd);
			}
			this.requestRender();
		} finally {
			if (this.activeLoadEpochs.get(scope)?.epoch === epoch) {
				this.activeLoadEpochs.delete(scope);
			}
			finishSessionListLoad(key);
		}
	}

	private toggleSortMode(): void {
		// Cycle: threaded -> recent -> relevance -> threaded
		this.sortMode = this.sortMode === "threaded" ? "recent" : this.sortMode === "recent" ? "relevance" : "threaded";
		this.header.setSortMode(this.sortMode);
		this.sessionList.setSortMode(this.sortMode);
		this.requestRender();
	}

	private toggleNameFilter(): void {
		this.nameFilter = this.nameFilter === "all" ? "named" : "all";
		this.header.setNameFilter(this.nameFilter);
		this.sessionList.setNameFilter(this.nameFilter);
		this.requestRender();
	}

	private async refreshSessionsAfterMutation(): Promise<void> {
		this.revalidatedScopes.clear();
		await this.loadScope(this.scope, "refresh");
	}

	private toggleScope(): void {
		if (this.scope === "current") {
			this.scope = "all";
			this.header.setScope(this.scope);

			if (this.allSessions !== null) {
				this.sessionList.setSessions(this.allSessions, true);
			}

			if (!this.revalidatedScopes.has("all") && !this.allLoading) {
				void this.loadScope("all", "toggle");
				return;
			}

			this.header.setLoading(this.allLoading);
			if (this.allSessions !== null) this.requestRender();
			return;
		}

		this.scope = "current";
		this.header.setScope(this.scope);
		this.sessionList.setSessions(this.currentSessions ?? [], false);
		if (!this.revalidatedScopes.has("current") && !this.currentLoading) {
			void this.loadScope("current", "toggle");
			return;
		}
		this.header.setLoading(this.currentLoading);
		this.requestRender();
	}

	getSessionList(): SessionList {
		return this.sessionList;
	}
}
