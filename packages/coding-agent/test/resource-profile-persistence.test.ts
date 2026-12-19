import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import type { AgentSession } from "../src/core/agent-session.ts";
import { getExtensionDescription } from "../src/core/extension-metadata.ts";
import { resolveLaunchedChildModel, resolveModelScopeWithDiagnostics } from "../src/core/models/model-resolver.ts";
import { decodeResourceSelection } from "../src/core/profile-resource-selection.ts";
import { applyResourceProfileOptions } from "../src/core/settings/resource-profile-blocks.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { selectResourcePaths } from "../src/core/settings/settings-rules.ts";
import { FileSettingsStorage, InMemorySettingsStorage } from "../src/core/settings/settings-storage.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { buildSessionOptions } from "../src/main.ts";
import {
	ProfileMenuController,
	type ProfileMenuControllerUi,
} from "../src/modes/interactive/profile-menu-controller.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";

it("distinguishes a missing kind from an explicit filter and applies blocks to every allow form", () => {
	const ids = ["a", "b", "c"];
	expect([...decodeResourceSelection(undefined, ids)]).toEqual([]);
	expect([...decodeResourceSelection({}, ids)]).toEqual(ids);
	expect([...decodeResourceSelection({ allow: ["c", "missing", "b", "a"], block: ["b"] }, ids)]).toEqual(["c", "a"]);
	expect([...decodeResourceSelection({ allow: ["*"], block: ["b"] }, ids)]).toEqual(["a", "c"]);
	expect([...decodeResourceSelection({ allow: ["*"], block: ["*"] }, ids)]).toEqual([]);
});

it("uses one ordered snapshot for active grants, diagnostics and named or relative references", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-profile-snapshot-")));
	try {
		const dir = join(root, "profiles");
		mkdirSync(dir);
		const first = join(dir, "a.json");
		const definition = { name: "focus", model: "first", resources: { skills: { allow: ["./one"] } } };
		writeFileSync(first, JSON.stringify(definition));
		writeFileSync(join(dir, "b.json"), JSON.stringify({ ...definition, model: "second" }));
		writeFileSync(join(dir, "broken.json"), "{");
		writeFileSync(
			join(root, "settings.json"),
			JSON.stringify({
				activeResourceProfiles: ["focus", "missing"],
				resourceProfiles: { focus: { model: "external", resources: {} } },
			}),
		);
		const settings = SettingsManager.inMemory({
			externalResourceRoots: [root],
			trustedResourceRoots: [root],
			resourceProfiles: { focus: { model: "global", resources: {} } },
		});
		const snapshot = settings.getProfileRegistry();
		const winner = snapshot.getProfile("focus");
		expect(winner).toMatchObject({
			model: "first",
			source: "profile-file",
			resources: { skills: { allow: [join(dir, "one")] } },
		});
		expect(snapshot.active).toEqual([
			{ ref: "focus", profile: winner },
			{ ref: "missing", profile: undefined },
		]);
		expect(snapshot.listDiagnostics()).toHaveLength(1);
		expect(settings.isResourceDeniedByActiveProfile("tools", "shell")).toBe(true);
		writeFileSync(first, JSON.stringify({ ...definition, model: "changed" }));
		expect(snapshot.resolveProfileRef("./profiles/a.json", root)).toBe(winner);
		expect(snapshot.listProfiles().find((item) => item.name === "focus")).toBe(winner);
		expect(settings.resolveProfileRef("focus")?.model).toBe("changed");
		settings.setRuntimeResourceProfiles([]);
		expect(settings.isResourceDeniedByActiveProfile("tools", "shell")).toBe(false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("keeps documentation out of the profile label when the extension has no package description", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-profile-extension-"));
	try {
		const entry = join(dir, "index.ts");
		writeFileSync(entry, "// Entry");
		writeFileSync(join(dir, "README.md"), "# Guide");
		expect(getExtensionDescription(entry, "package")).toBeUndefined();
		expect(getExtensionDescription(entry)).toBe("Guide");
		writeFileSync(join(dir, "package.json"), JSON.stringify({ description: " Title " }));
		expect(getExtensionDescription(dir, "package")).toBe(" Title ");
		expect(getExtensionDescription(entry)).toBe("Title");
		expect(getExtensionDescription(join(dir, "gone.ts"), "package")).toBeUndefined();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("keeps resource selector order and gives literal exclusions the final say", () => {
	const base = join(tmpdir(), "profiles");
	const [restored, blocked, ordinary, other] = ["one", "two", "three", "four"].map((name) =>
		join(base, name, "SKILL.md"),
	) as [string, string, string, string];
	const paths = [restored, blocked, ordinary, other];
	expect([...selectResourcePaths(paths, ["one", "three", "!one", "+./one", "+two", "-two"], base)]).toEqual([
		ordinary,
		restored,
	]);
	expect([...selectResourcePaths(paths, ["!*/SKILL.md", "+one/SKILL.md"], base)]).toEqual([restored]);
	expect([...selectResourcePaths(paths, [], base)]).toEqual(paths);
});

it.each(["global", "project", "directory"] as const)(
	"persists %s profile changes together with active selections",
	async (scope) => {
		const settings = SettingsManager.inMemory();
		const read = () => {
			const reloaded = settings.sibling();
			return scope === "global"
				? reloaded.getGlobalSettings()
				: scope === "project"
					? reloaded.getProjectSettings()
					: reloaded.getDirectoryResourceProfileSettings();
		};
		settings.setProfileDefinition("initial", { resources: { skills: { allow: ["*"], block: ["hidden"] } } }, scope);
		settings.setActiveProfile("initial", scope);
		await settings.flush();
		expect(read()).toMatchObject({ activeResourceProfile: "initial", activeResourceProfiles: ["initial"] });
		expect(settings.isResourceAllowedByProfile("skills", "ordinary")).toBe(true);
		expect(settings.isResourceAllowedByProfile("skills", "hidden")).toBe(false);
		settings.renameProfile("initial", "renamed", scope);
		await settings.flush();
		expect(read()).toMatchObject({ activeResourceProfile: "renamed", activeResourceProfiles: ["renamed"] });
		settings.deleteProfile("renamed", scope);
		await settings.flush();
		const saved = read();
		expect(saved.resourceProfiles).toBeUndefined();
		expect(saved.activeResourceProfile).toBeUndefined();
		expect(saved.activeResourceProfiles).toBeUndefined();
	},
);

it("rewrites legacy array references without losing an explicit empty selection", async () => {
	const settings = SettingsManager.inMemory({
		activeResourceProfile: ["other", "initial"],
		activeResourceProfiles: [],
	});
	settings.deleteProfile("initial", "global");
	await settings.flush();
	expect(settings.sibling().getGlobalSettings()).toMatchObject({
		activeResourceProfile: ["other"],
		activeResourceProfiles: [],
	});
});

it("keeps untrusted project profile changes out of storage", () => {
	const settings = SettingsManager.fromStorage(new InMemorySettingsStorage(), { projectTrusted: false });
	expect(() => settings.setActiveProfile("example", "project")).toThrow("Project is not trusted");
	expect(() => settings.deleteProfile("example", "project")).toThrow("Project is not trusted");
});

it("records profile selection and clearing only after a successful runtime reload", async () => {
	const settings = SettingsManager.inMemory();
	settings.setProfileDefinition("focus", { resources: { skills: { allow: ["*"] } } }, "session");
	const session = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	const record = vi.spyOn(session, "appendCustomEntry");
	const handleReloadCommand = vi.fn(async () => true);
	const ui = {
		handleReloadCommand,
		showStatus: vi.fn(),
		footerDataProvider: { setExtensionStatus: vi.fn() },
		invalidateFooter: vi.fn(),
		updateEditorBorderColor: vi.fn(),
	} as unknown as ProfileMenuControllerUi;
	const menu = new ProfileMenuController({
		getSettingsManager: () => settings,
		getSessionManager: () => session,
		getSession: vi.fn(),
		getModelRegistry: vi.fn(),
		ui,
	});
	await menu.handleProfilesCommand("focus");
	handleReloadCommand.mockResolvedValueOnce(false);
	await menu.handleProfilesCommand("none");
	expect(settings.getActiveResourceProfileNames()).toEqual(["focus"]);
	expect(settings.sibling().getGlobalSettings().activeResourceProfiles).toEqual(["focus"]);
	await menu.handleProfilesCommand("(none)");
	expect(settings.sibling().getGlobalSettings().activeResourceProfiles).toEqual([]);
	expect(record.mock.calls).toEqual([
		["pi.activeResourceProfiles", { profiles: ["focus"] }],
		["pi.activeResourceProfiles", { profiles: [] }],
	]);
	record.mockClear();
	const actions = menu as unknown as {
		applyProfile(name: string, edit: boolean): Promise<void>;
		openLibraryEditorForProfile(name: string): Promise<void>;
	};
	const edit = vi.spyOn(actions, "openLibraryEditorForProfile").mockResolvedValue(undefined);
	handleReloadCommand.mockResolvedValueOnce(false);
	await actions.applyProfile("focus", true);
	expect(edit).not.toHaveBeenCalled();
	expect(record).not.toHaveBeenCalled();
	await actions.applyProfile("focus", true);
	expect(edit).toHaveBeenCalledExactlyOnceWith("focus");
	expect(record.mock.invocationCallOrder[0]).toBeLessThan(edit.mock.invocationCallOrder[0]!);
});

it("uses the canonical empty selection for profile diagnostics as well as grants", () => {
	const storage = new InMemorySettingsStorage();
	storage.withLock("project", () => JSON.stringify({ activeResourceProfiles: [], activeResourceProfile: "stale" }));
	const settings = SettingsManager.fromStorage(storage);
	expect(settings.getActiveResourceProfileNames()).toEqual([]);
	expect(settings.drainErrors().map((entry) => entry.error.message)).not.toContain("Active profile not found: stale");
});

it("validates edits to a managed path through the overlay and keeps an external namesake read-only", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-profile-edit-"));
	initTheme("dark");
	try {
		const settings = SettingsManager.create(dir, dir);
		const local = "./profiles/focus.json";
		const external = "./external.json";
		const original = { name: "focus", resources: { tools: { allow: ["read"] } } };
		settings.setProfileDefinition("focus", original, "reusable-file");
		writeFileSync(join(dir, "external.json"), JSON.stringify(original));
		settings.setRuntimeResourceProfiles([local]);
		const originalFile = readFileSync(join(dir, local), "utf8");
		const showSelector = vi.fn();
		const input = vi.fn((create: Parameters<ProfileMenuControllerUi["showSelector"]>[0], value?: string) => {
			const { focus } = create(vi.fn());
			if (value === undefined) focus.handleInput?.("\x1b");
			else {
				focus.handleInput?.(value);
				focus.handleInput?.("\n");
			}
		});
		const showError = vi.fn();
		let approve = false;
		const seen: string[][] = [];
		const reload = vi.fn(async () => {
			seen.push(settings.getActiveResourceProfileNames());
			expect(settings.resolveProfileRef("focus")?.model).toBe("new-model");
			expect(readFileSync(join(dir, local), "utf8")).toBe(originalFile);
			return approve;
		});
		const menu = new ProfileMenuController({
			getSettingsManager: () => settings,
			getSessionManager: vi.fn(),
			getModelRegistry: vi.fn(),
			getSession: () =>
				({
					resourceLoader: {
						getDiscoverableExtensionPaths: async () => [],
						getSkills: () => ({ skills: [] }),
						getDiscoverableSkillPaths: () => [],
						getPrompts: () => ({ prompts: [] }),
						getDiscoverablePromptPaths: () => [],
						getAgentsFiles: () => ({ agentsFiles: [] }),
						getDiscoverableAgentsFilePaths: () => [],
					},
					getAllTools: () => [],
				}) as unknown as AgentSession,
			ui: {
				showSelector,
				showError,
				handleReloadCommand: reload,
				showStatus: vi.fn(),
				requestRender: vi.fn(),
				footerDataProvider: { setExtensionStatus: vi.fn() },
				invalidateFooter: vi.fn(),
				updateEditorBorderColor: vi.fn(),
			} as unknown as ProfileMenuControllerUi,
		});
		const flows = menu as unknown as {
			openLibraryManagerFlow(): Promise<void>;
			createProfileFlow(activate: boolean): Promise<void>;
			saveProfileResources(
				profile: NonNullable<ReturnType<SettingsManager["resolveProfileRef"]>>,
				resources: typeof original.resources,
				scope: "reusable-file" | "session",
			): Promise<void>;
			selectProfileModel(): Promise<string>;
			editProfileModel(name: string): Promise<void>;
		};
		flows.selectProfileModel = async () => "new-model";
		await flows.openLibraryManagerFlow();
		expect(showSelector).toHaveBeenCalledTimes(1);
		await flows.editProfileModel("focus");
		expect(settings.getActiveResourceProfileNames()).toEqual([local]);
		expect(readFileSync(join(dir, local), "utf8")).toBe(originalFile);
		approve = true;
		await flows.editProfileModel("focus");
		expect(seen).toEqual([["focus"], ["focus"]]);
		expect(settings.getActiveResourceProfileNames()).toEqual([local]);
		expect(settings.resolveProfileRef(local)?.model).toBe("new-model");
		expect(showError).not.toHaveBeenCalled();

		settings.setRuntimeResourceProfiles([external]);
		await flows.openLibraryManagerFlow();
		expect(showSelector).toHaveBeenCalledTimes(1);
		expect(showError).toHaveBeenCalledTimes(1);
		flows.selectProfileModel = async () => "inactive-edit";
		await flows.editProfileModel("focus");
		expect(settings.resolveProfileRef(local)?.model).toBe("inactive-edit");
		expect(reload).toHaveBeenCalledTimes(2);
		expect(settings.getActiveResourceProfileNames()).toEqual([external]);
		expect(settings.resolveProfileRef(external)?.model).toBeUndefined();

		settings.setProfileDefinition("focus", { ...original, model: "inline" }, "session");
		settings.setRuntimeResourceProfiles([local, "focus"]);
		const before = readFileSync(join(dir, local), "utf8");
		await flows.saveProfileResources(
			settings.resolveProfileRef(local)!,
			{ tools: { allow: ["write"] } },
			"reusable-file",
		);
		await flows.saveProfileResources(settings.resolveProfileRef(local)!, original.resources, "session");
		expect(showError).toHaveBeenCalledTimes(3);
		expect(settings.getActiveResourceProfileNames()).toEqual([local, "focus"]);
		expect(settings.resolveProfileRef("focus")?.model).toBe("inline");
		expect(reload).toHaveBeenCalledTimes(2);
		showSelector
			.mockImplementationOnce((create) => input(create, "focus"))
			.mockImplementationOnce((create) => input(create));
		await flows.createProfileFlow(true);
		expect(showError).toHaveBeenCalledTimes(4);
		expect(input).toHaveBeenCalledTimes(2);
		expect(readFileSync(join(dir, local), "utf8")).toBe(before);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("only replaces the selected project section and retains its sibling memory settings", async () => {
	const settings = SettingsManager.inMemory({ externalResourceRoots: ["global"] });
	settings.setExternalResourceRoots(["local"], "project");
	settings.setMemoryHistorySettings({ summaryModel: "provider/one" }, "project");
	settings.setMemoryRetrievalSettings({ maxResults: 3 }, "project");
	settings.setMemoryHistorySettings({ summaryModel: "provider/two" }, "project");
	await settings.flush();
	const saved = settings.sibling();
	expect(saved.getProjectSettings()).toMatchObject({
		externalResourceRoots: ["local"],
		contextPolicy: { memory: { maxResults: 3, history: { summaryModel: "provider/two" } } },
	});
	expect(saved.getGlobalSettings()).toEqual({ externalResourceRoots: ["global"] });
	saved.setProjectTrusted(false);
	expect(() => saved.setExternalResourceRoots(["denied"], "project")).toThrow("Project is not trusted");
});

it("keeps concurrent edits in unrelated directory settings sections", async () => {
	const first = SettingsManager.inMemory();
	first.setMemorySystem("okf", "directoryProfile");
	await first.flush();
	const second = first.sibling();
	first.setMemorySystem("icm", "directoryProfile");
	await first.flush();
	second.setProjectContextFiles("off", "directoryProfile");
	second.setProfileDefinition("focus", { resources: { tools: { allow: ["read"] } } }, "directory");
	await second.flush();
	expect(first.sibling().getDirectoryResourceProfileSettings()).toMatchObject({
		memorySystem: "icm",
		projectContextFiles: "off",
	});
});

it("keeps session profile order unique and refreshes diagnostics only after updating references", () => {
	const settings = SettingsManager.inMemory();
	settings.setProfileDefinition("first", { resources: { skills: { allow: ["*"] } } }, "session");
	settings.setProfileDefinition("other", { resources: { skills: { block: ["hidden"] } } }, "session");
	settings.setRuntimeResourceProfiles(["first,other", "first"]);
	const snapshot = settings.createReloadSnapshot();
	settings.restoreReloadSnapshot({ ...snapshot, runtimeResourceProfiles: ["first", "other", "first"] });
	expect(settings.getActiveResourceProfileNames()).toEqual(["first", "other"]);
	settings.drainErrors();
	settings.renameProfile("first", "next", "session");
	expect(settings.getActiveResourceProfileNames()).toEqual(["next", "other"]);
	expect(settings.isResourceExplicitlyDisabled("skills", "hidden")).toBe(true);
	settings.deleteProfile("next", "session");
	expect(settings.getActiveResourceProfileNames()).toEqual(["other"]);
	expect(settings.drainErrors().map((entry) => entry.error.message)).not.toContain("Active profile not found: next");
});

it("applies inline launch profiles in order and retains the orchestration selection through parse errors", () => {
	const settings = SettingsManager.inMemory({});
	const warnings: string[] = [];
	expect(applyResourceProfileOptions(settings, {})).toBe(false);
	expect(
		applyResourceProfileOptions(
			settings,
			{
				resourceProfileDefinitions: { focus: { skills: { block: ["a"] } } },
				resourceProfileJson: ["{", '{"focus":{"skills":{"block":["b"]}}}'],
				resourceProfiles: ["other"],
			},
			["focus"],
			(message) => warnings.push(message),
		),
	).toBe(true);
	expect(warnings).toHaveLength(1);
	expect(settings.getActiveResourceProfileNames()).toEqual(["focus"]);
	expect(settings.getResourceProfileFilter("skills")?.block).toEqual(["a", "b"]);
	expect(applyResourceProfileOptions(settings, { resourceProfiles: [] })).toBe(true);
	expect(settings.getActiveResourceProfileNames()).toEqual([]);
});

it("keeps explicit thinking above profiles and shares the saved in-scope model with child startup", async () => {
	const settings = SettingsManager.inMemory();
	settings.setProfileDefinition("focus", { resources: {}, thinking: "low" }, "global");
	settings.setActiveProfile("focus", "global");
	const model = getModel("anthropic", "claude-opus-4-6");
	const other = getModel("openai", "gpt-4o");
	if (!model || !other) throw new Error("Expected both catalog models");
	const all = [other, model];
	const registry = {
		getAll: () => all,
		getAvailable: () => all,
		find: (provider: string, id: string) => all.find((m) => m.provider === provider && m.id === id),
		hasConfiguredAuth: () => true,
	};
	const launch = (args: string[]) =>
		buildSessionOptions(parseArgs(args), undefined, false, registry, settings, process.cwd()).options;
	const flags = ["--model", "anthropic/claude-opus-4-6:high"];
	expect(launch(flags)).toMatchObject({ model, thinkingLevel: "high", isExplicitThinking: true });
	expect(launch([...flags, "--thinking", "off"])).toMatchObject({ thinkingLevel: "off", isExplicitThinking: true });
	expect(launch(["--provider", "anthropic"])).toMatchObject({
		model,
		thinkingLevel: "low",
		isExplicitThinking: false,
	});
	settings.setDefaultModelAndProvider(model.provider, model.id);
	settings.setEnabledModels(all.map((m) => m.id));
	const scoped = buildSessionOptions(
		parseArgs([]),
		await resolveModelScopeWithDiagnostics(settings.getEnabledModels()!, registry),
		false,
		registry,
		settings,
		process.cwd(),
	);
	expect(scoped.options.model).toBe(model);
	expect(await resolveLaunchedChildModel({ settings, modelRegistry: registry })).toBe(model);
});

it("does not clear a failed project write when an unrelated directory write commits", async () => {
	const storage = new InMemorySettingsStorage();
	const settings = SettingsManager.fromStorage(storage);
	storage.withLock("project", () => "{");
	settings.setActiveProfile("focus", "project");
	settings.setProjectContextFiles("off", "directoryProfile");
	await settings.flush();
	expect(settings.drainErrors().map((item) => item.scope)).toContain("project");
	expect(settings.createReloadSnapshot().modifiedProjectFields.has("activeResourceProfile")).toBe(true);
	storage.withLock("project", () => "{}");
	settings.setExternalResourceRoots(["local"], "project");
	await settings.flush();
	expect(settings.sibling().getProjectSettings()).toMatchObject({
		activeResourceProfile: "focus",
		externalResourceRoots: ["local"],
	});
});

it("keeps an unresolved profile in the active grant", () => {
	const settings = SettingsManager.inMemory();
	settings.setRuntimeResourceProfiles(["missing"]);
	expect(settings.resolveActiveResourceProfiles()).toEqual([undefined]);
	expect(settings.isResourceAllowedByProfile("tools", "read")).toBe(false);
});

it("preserves another writer's first settings file while a missing-file update is being prepared", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-first-write-"));
	try {
		const first = new FileSettingsStorage(root, root);
		const second = new FileSettingsStorage(root, root);
		const winner = JSON.stringify({ theme: "winner" });
		const update = vi.fn(() => {
			second.withLock("global", () => winner);
			return JSON.stringify({ theme: "stale" });
		});
		expect(() => first.withLock("global", update)).toThrow("Settings appeared");
		expect(update).toHaveBeenCalledOnce();
		expect(readFileSync(join(root, "settings.json"), "utf8")).toBe(winner);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("derives packing stride from the effective window and rejects coerced history settings", () => {
	const history = JSON.parse(
		'{"compactionThinkingLevel":["low"],"summaryModel":1,"hierarchy":"true","allowExternalSummaryEgress":"true","frontierMaxBytes":12}',
	);
	const settings = SettingsManager.inMemory({
		contextGc: { preserveRecentMessages: 8 },
		contextPolicy: { memory: { history } },
	});
	expect(settings.getContextGcSettings().packStrideMessages).toBe(4);
	expect(settings.getContextPromptEnforcementSettings().preserveRecentMessages).toBe(8);
	expect(settings.getMemoryHistorySettings()).toMatchObject({
		hierarchy: false,
		summaryModel: undefined,
		compactionThinkingLevel: undefined,
		allowExternalSummaryEgress: false,
		frontierMaxBytes: 1024,
	});
});
