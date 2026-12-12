import * as fs from "node:fs";
import * as path from "node:path";
import { isAbsolute, resolve } from "node:path";
import { getKeybindings, Key, matchesKey, Spacer, Text } from "@caupulican/pi-tui";
import { resolveExtensionIndexEntry } from "../../../core/extensions/entry-resolution.ts";
import { interfaceText } from "../../../core/language/interface-text.ts";
import {
	decodeResourceSelection,
	detectResourceFraming,
	encodeResourceSelectionWithFraming,
	type ResourceFraming,
	remapResourceSelectionFilter,
} from "../../../core/profile-resource-selection.ts";
import { matchesResourceProfilePattern } from "../../../core/settings/settings-rules.ts";
import type {
	ResourceProfileFilterSettings,
	ResourceProfileKind,
	ResourceProfileSettings,
} from "../../../core/settings/settings-schema.ts";
import { resolveSkillEntryPath } from "../../../core/skill-discovery.ts";
import { keyText } from "../../../presentation/keybinding-hints.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import {
	formatDirtySelectorFooter,
	mountSelectorStatusFooter,
	SearchableListSurface,
	SelectorListState,
} from "./selector-list.ts";

export interface ProfileResourceItem {
	/** Collision-safe value persisted into the profile filter. */
	id: string;
	/** Human-facing name; defaults to id. */
	label?: string;
	path?: string;
	description?: string;
}

export interface ProfileResourceEditorKind {
	kind: ResourceProfileKind; // "tools" | "skills" | "extensions" | "agents" | "prompts" | "themes"
	label: string; // display label, e.g. "Tools"
	items: ProfileResourceItem[]; // the available items of this kind
}

export interface ProfileResourceEditorOptions {
	profileName: string;
	profileScope: string; // e.g. "directory" | "project" | "global" | "session" | "reusable-file"
	initialResources: ResourceProfileSettings; // existing profile.resources; may be {}
	kinds: ProfileResourceEditorKind[]; // the six kinds, with their universes
	onSave: (resources: ResourceProfileSettings) => void; // called on ctrl+s with the encoded result
	onCancel: () => void; // called on esc
	onScopeChange?: () => void;
	onEdit?: (id: string, path: string, kind: ResourceProfileKind) => void;
	cwd?: string;
	agentDir?: string;
	externalResourceRoots?: string[];
}

interface ResourceItem {
	id: string;
	label: string;
	enabled: boolean;
	path?: string;
	description?: string;
	sourceLabel?: "catalog" | "user" | "project" | "bundled";
	isMissing?: boolean;
}

/** The owner's words for a profile scope; a scope the profile menu does not name shows its id with spaces. */
function scopeWord(scope: string): string {
	const scopes = interfaceText().profilesScreen.menu.scopes;
	const known = scopes[scope as keyof typeof scopes];
	return known?.label ?? scope.replace(/-/g, " ");
}

/** What a built-in tool does, as the library lists it; a tool the catalogue does not describe shows none. */
function toolDescription(id: string): string | undefined {
	const descriptions: Readonly<Record<string, string>> = interfaceText().profilesScreen.editor.toolDescriptions;
	return descriptions[id];
}

export function resolveResourceEditPath(
	_id: string,
	filePath: string | undefined,
	kind: ResourceProfileKind,
): string | undefined {
	if (kind === "tools" || !filePath) return undefined;
	if (kind !== "extensions" && kind !== "skills") return filePath;
	try {
		if (kind === "skills") return resolveSkillEntryPath(filePath);
		if (!fs.statSync(filePath).isDirectory()) return filePath;
		const index = resolveExtensionIndexEntry(filePath);
		if (index) return index;
		const pkgJsonPath = path.join(filePath, "package.json");
		if (fs.existsSync(pkgJsonPath)) {
			try {
				const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf-8"));
				if (typeof pkg.main === "string") {
					const main = path.resolve(filePath, pkg.main);
					if (fs.existsSync(main)) return main;
				}
			} catch {}
		}
		return path.join(filePath, "index.ts");
	} catch {
		return filePath;
	}
}

export function classifyResourceSource(
	filePath: string | undefined,
	cwd: string,
	agentDir: string,
	externalRoots: string[],
): "catalog" | "user" | "project" | "bundled" {
	if (!filePath) {
		return "bundled";
	}

	const absolutePath = isAbsolute(filePath) ? filePath : resolve(cwd, filePath);
	const normPath = resolve(absolutePath);
	const normCwd = resolve(cwd);
	const normAgentDir = agentDir ? resolve(agentDir) : "";

	for (const extRoot of externalRoots) {
		const normExt = resolve(extRoot);
		if (normPath.startsWith(normExt)) {
			return "catalog";
		}
	}

	if (normAgentDir && normPath.startsWith(normAgentDir)) {
		return "user";
	}

	if (normPath.startsWith(normCwd)) {
		return "project";
	}

	return "bundled";
}

export class ProfileResourceEditorComponent extends SearchableListSurface {
	private profileName: string;
	private profileScope: string;
	private kinds: ProfileResourceEditorKind[];
	private enabledByKind: Map<ResourceProfileKind, Set<string>> = new Map();
	private framingByKind: Map<ResourceProfileKind, ResourceFraming> = new Map();
	private missingIdsByKind: Map<ResourceProfileKind, Set<string>> = new Map();
	/** The filter each kind was decoded from, so an all-enabled save preserves an enumerated grant
	 *  (or an already-wildcard grant) instead of widening it to allow:["*"]. */
	private originalFilterByKind: Map<ResourceProfileKind, ResourceProfileFilterSettings | undefined> = new Map();
	private currentKindIndex = 0;

	private cwd: string;
	private agentDir: string;
	private externalResourceRoots: string[];

	private readonly listState = new SelectorListState<ResourceItem>(() => this.updateList());
	private kindHeaderText: Text;
	private descriptionText: Text;
	private footerText: Text;
	private isDirty = false;
	private maxVisible = 8;

	private onSave: (resources: ResourceProfileSettings) => void;
	private onCancel: () => void;
	private onScopeChange?: () => void;
	private onEdit?: (id: string, path: string, kind: ResourceProfileKind) => void;

	constructor(options: ProfileResourceEditorOptions) {
		super();
		this.profileName = options.profileName;
		this.profileScope = options.profileScope;
		this.kinds = options.kinds;
		this.onSave = options.onSave;
		this.onCancel = options.onCancel;
		this.onScopeChange = options.onScopeChange;
		this.onEdit = options.onEdit;
		this.cwd = options.cwd || process.cwd();
		this.agentDir = options.agentDir || "";
		this.externalResourceRoots = options.externalResourceRoots || [];

		// Initialize enabled, framing, and missing sets for each kind
		for (const kind of this.kinds) {
			const filter = options.initialResources[kind.kind];
			const remapped = remapResourceSelectionFilter(filter, kind.items, (item, pattern) => {
				if (item.id === pattern) return true;
				return item.path ? matchesResourceProfilePattern(item.path, [pattern], this.cwd) : false;
			});
			this.missingIdsByKind.set(kind.kind, remapped.missingIds);

			// Decode against concrete collision-safe ids plus genuinely missing profile entries. Legacy
			// basename/parent/glob patterns are expanded to the resources they currently match, so saving
			// migrates ambiguous patterns such as "index.ts" instead of retaining a multi-extension toggle.
			const allIds = kind.items.map((item) => item.id);
			const enabledSet = decodeResourceSelection(remapped.filter, [...allIds, ...remapped.missingIds]);
			this.enabledByKind.set(kind.kind, enabledSet);
			this.framingByKind.set(kind.kind, detectResourceFraming(filter));
			this.originalFilterByKind.set(kind.kind, filter);
		}

		// Header
		const text = interfaceText().profilesScreen.editor;
		this.addChild(new DynamicBorder());
		this.addChild(
			new Text(theme.fg("accent", theme.bold(text.title(this.profileName, scopeWord(this.profileScope)))), 0, 0),
		);
		this.addChild(
			new Text(
				theme.fg(
					"muted",
					text.hints(
						keyText("tui.input.tab"),
						keyText("tui.select.confirm"),
						theme.fg("accent", "a"),
						theme.fg("accent", "b"),
						theme.fg("accent", "s"),
						theme.fg("accent", "e"),
						keyText("app.profiles.enableAll"),
						keyText("app.profiles.clearAll"),
					),
				),
				0,
				0,
			),
		);
		this.addChild(new Spacer(1));

		// Kind selector header
		this.kindHeaderText = new Text("", 0, 0);
		this.addChild(this.kindHeaderText);
		this.mountSearch();

		this.descriptionText = new Text("", 0, 0);
		this.footerText = mountSelectorStatusFooter(this, this.descriptionText);
		this.refresh();
	}

	private getKindHeaderText(): string {
		const kind = this.kinds[this.currentKindIndex]!;
		const enabledSet = this.enabledByKind.get(kind.kind)!;
		const framing = this.framingByKind.get(kind.kind)!;
		const text = interfaceText().profilesScreen.editor;
		const framingText = framing === "allow" ? text.framingAllow : text.framingBlock;
		const countText = text.enabledCount(enabledSet.size, kind.items.length, framingText);
		const kindIndicator = this.kinds
			.map((k, i) => {
				const marker = i === this.currentKindIndex ? "●" : "○";
				return theme.fg(i === this.currentKindIndex ? "accent" : "muted", `${marker} ${k.label}`);
			})
			.join(" ");
		return `${kindIndicator}  ${theme.fg("muted", countText)}`;
	}

	private getCurrentKind(): ProfileResourceEditorKind {
		return this.kinds[this.currentKindIndex]!;
	}

	private getCurrentEnabledSet(): Set<string> {
		const kind = this.getCurrentKind();
		return this.enabledByKind.get(kind.kind)!;
	}

	private buildItems(): ResourceItem[] {
		const kind = this.getCurrentKind();
		const enabledSet = this.getCurrentEnabledSet();

		const items: ResourceItem[] = [];

		// Add all available items
		for (const availableItem of kind.items) {
			const isEnabled = enabledSet.has(availableItem.id);
			let desc = availableItem.description;
			if (kind.kind === "tools" && !desc) {
				desc = toolDescription(availableItem.id);
			}
			items.push({
				id: availableItem.id,
				label: availableItem.label ?? availableItem.id,
				enabled: isEnabled,
				path: availableItem.path,
				description: desc,
				sourceLabel: classifyResourceSource(
					availableItem.path,
					this.cwd,
					this.agentDir,
					this.externalResourceRoots,
				),
				isMissing: false,
			});
		}

		// Add missing items
		const missingSet = this.missingIdsByKind.get(kind.kind) || new Set<string>();
		for (const missingId of missingSet) {
			const isEnabled = enabledSet.has(missingId);
			items.push({
				id: missingId,
				label: missingId,
				enabled: isEnabled,
				isMissing: true,
				description: interfaceText().profilesScreen.editor.missingDescription,
			});
		}

		// Sort: enabled first, then disabled
		const enabled: ResourceItem[] = [];
		const disabled: ResourceItem[] = [];
		for (const item of items) {
			if (item.enabled) {
				enabled.push(item);
			} else {
				disabled.push(item);
			}
		}
		return [...enabled, ...disabled];
	}

	private getFooterText(): string {
		const kind = this.getCurrentKind();
		const enabledSet = this.getCurrentEnabledSet();
		const text = interfaceText().profilesScreen.editor;
		const countText = text.enabledTotal(enabledSet.size, kind.items.length);
		const parts = [
			`${keyText("tui.select.confirm")} ${text.toggleHint}`,
			`${keyText("tui.input.tab")} ${text.kindHint}`,
			`${keyText("app.models.save")} ${text.saveHint}`,
			`${theme.fg("accent", "e")} ${text.editHint}`,
			`${theme.fg("accent", "Ctrl+Q")}/${keyText("app.interrupt")} ${text.cancelHint}`,
			countText,
		];
		return formatDirtySelectorFooter(parts, this.isDirty);
	}

	private refresh(): void {
		this.kindHeaderText.setText(this.getKindHeaderText());
		this.listState.refresh(
			this.filterItems(this.buildItems(), (item) => `${item.label} ${item.id} ${item.description ?? ""}`),
		);
		this.footerText.setText(this.getFooterText());
	}

	private updateList(): void {
		const { listContainer } = this;
		listContainer.clear();

		const kind = this.getCurrentKind();
		const text = interfaceText().profilesScreen.editor;
		const missingSet = this.missingIdsByKind.get(kind.kind) || new Set<string>();
		const totalAvailableCount = kind.items.length + missingSet.size;

		if (this.listState.items.length === 0) {
			const message = totalAvailableCount === 0 ? text.emptyNone : text.emptyMatching;
			listContainer.addChild(new Text(theme.fg("muted", message), 0, 0));
			this.descriptionText.setText(theme.fg("muted", text.noDescription));
			return;
		}

		const range = this.listState.visitVisible(this.maxVisible, (item, _index, isSelected) => {
			let resourceText = isSelected ? theme.fg("accent", item.label) : item.label;

			if (item.isMissing) {
				resourceText = theme.fg("muted", text.missing(item.label));
			} else if (item.sourceLabel) {
				const labelColor =
					item.sourceLabel === "catalog"
						? "thinkingText"
						: item.sourceLabel === "project"
							? "success"
							: item.sourceLabel === "user"
								? "warning"
								: "muted";
				const labelText = theme.fg(labelColor, ` [${text.sources[item.sourceLabel]}]`);
				resourceText = `${resourceText}${labelText}`;
			}

			this.appendToggleRow(isSelected, resourceText, item.enabled);
		});

		this.listState.appendScrollInfo(listContainer, range);

		// Update description area for current selection
		const selectedItem = this.listState.selected;
		if (selectedItem?.description) {
			this.descriptionText.setText(theme.fg("muted", text.description(selectedItem.description)));
		} else if (selectedItem && selectedItem.label !== selectedItem.id) {
			this.descriptionText.setText(theme.fg("muted", text.resource(selectedItem.id)));
		} else {
			this.descriptionText.setText(theme.fg("muted", text.noDescription));
		}
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (this.listState.handleNavigation(data, "wrap", kb)) return;

		// Switch kind with Tab (cycles forward)
		if (kb.matches(data, "tui.input.tab")) {
			this.currentKindIndex = (this.currentKindIndex + 1) % this.kinds.length;
			this.listState.selectedIndex = 0;
			this.searchInput.setValue("");
			this.refresh();
			return;
		}

		const empty = !this.searchInput.getValue();
		const allow = matchesKey(data, Key.ctrl("a")) || (empty && data === "a");
		if (allow || matchesKey(data, Key.ctrl("b")) || (empty && data === "b")) {
			this.framingByKind.set(this.getCurrentKind().kind, allow ? "allow" : "block");
			this.isDirty = true;
			this.refresh();
			return;
		}

		// Edit highlighted resource
		if (data === "e" && empty) {
			const item = this.listState.selected;
			if (item && !item.isMissing && item.path) this.onEdit?.(item.id, item.path, this.getCurrentKind().kind);
			return;
		}

		// Switch scope: Scope selector
		if (matchesKey(data, Key.ctrl("o")) || (empty && data === "s")) {
			this.onScopeChange?.();
			return;
		}

		// Toggle on space/enter
		if (kb.matches(data, "tui.select.confirm")) {
			const item = this.listState.selected;
			if (item) {
				const enabledSet = this.getCurrentEnabledSet();
				if (enabledSet.has(item.id)) {
					enabledSet.delete(item.id);
				} else {
					enabledSet.add(item.id);
				}
				this.isDirty = true;
				this.refresh();
			}
			return;
		}

		// Save/persist to settings
		if (kb.matches(data, "app.models.save")) {
			this.persistChanges();
			return;
		}

		if (this.handleClear(data, () => this.refresh(), this.onCancel)) return;

		// Escape / Ctrl+Q - cancel (unconditional)
		if (
			kb.matches(data, "app.interrupt") ||
			matchesKey(data, Key.escape) ||
			matchesKey(data, Key.esc) ||
			matchesKey(data, "ctrl+q")
		) {
			this.onCancel();
			return;
		}

		// Bulk actions: enable/clear every currently-listed item (the filtered subset when a search
		// query is active, otherwise the whole kind including missing entries).
		const enable = kb.matches(data, "app.profiles.enableAll");
		if (enable || kb.matches(data, "app.profiles.clearAll")) {
			const enabledSet = this.getCurrentEnabledSet();
			for (const item of this.listState.items) {
				if (enable) enabledSet.add(item.id);
				else enabledSet.delete(item.id);
			}
			this.isDirty = true;
			this.refresh();
			return;
		}

		// Pass everything else to search input
		this.searchInput.handleInput(data);
		this.refresh();
	}

	private persistChanges(): void {
		const resources: ResourceProfileSettings = {};
		for (const kind of this.kinds) {
			const enabledSet = this.enabledByKind.get(kind.kind)!;
			const framing = this.framingByKind.get(kind.kind)!;
			// Persist against the same widened universe used at decode time: profile-referenced
			// ids that are not currently discoverable must survive a save untouched.
			const missingSet = this.missingIdsByKind.get(kind.kind) ?? new Set<string>();
			const allIds = [...new Set([...kind.items.map((item) => item.id), ...missingSet])];
			// Pass the original filter so an all-enabled save preserves an enumerated grant (and only
			// keeps a wildcard when the grant was already a wildcard) — never widening it silently.
			const encoded = encodeResourceSelectionWithFraming(enabledSet, allIds, framing, {
				originalFilter: this.originalFilterByKind.get(kind.kind),
			});
			if (encoded !== undefined) {
				resources[kind.kind] = encoded;
			}
		}
		this.onSave(resources);
		this.isDirty = false;
		this.footerText.setText(this.getFooterText());
	}
}
