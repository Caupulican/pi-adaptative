import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getBundledOrchestratorProfilesDir } from "../src/core/execution/swarm/orchestrator-profile.ts";
import { explicitAdvisorRef } from "../src/core/settings/model-routing-settings.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { CONFIG_DIR_NAME } from "../src/core/storage/runtime-config.ts";
import { handleOrchestratorCommand } from "../src/modes/interactive/orchestrator-commands.ts";

describe("effective orchestrator settings", () => {
	it("keeps selected defaults out of saved routes, advisor pins and worker authority", () => {
		const settings = SettingsManager.inMemory({ orchestratorProfile: "cross-provider-verify" });
		expect(settings.getModelRouterSettings()).toMatchObject({
			selectionMode: "hybrid",
			hmoeTeamStrategy: "independent_verifier",
			hmoeIndependence: "distinct_provider",
		});
		expect(settings.getModelRouterSettings("global").hmoeTeamStrategy).toBeUndefined();
		expect(settings.getGlobalSettings().modelRouter).toBeUndefined();
		expect(settings.getAdvisorSettingsForScope("global")).toEqual({});
		expect(settings.getAdvisorSettings()).toMatchObject({ enabled: true, model: "xai/grok-4.7", timeoutMs: 120000 });
		expect(explicitAdvisorRef(settings.settings, "xai/grok-4.7")).toBeUndefined();
		expect(settings.getWorkerModelPinPolicy().status).toBe("absent");
		const revision = settings.getAdvisorSettingsRevision();
		settings.setAdvisorSettings({ ...settings.getAdvisorSettings() });
		expect(settings.getAdvisorSettingsRevision()).toBeGreaterThan(revision);
		expect(explicitAdvisorRef(settings.settings, "xai/grok-4.7")).toBe("xai/grok-4.7");
		expect(explicitAdvisorRef(settings.settings, "other/model")).toBeUndefined();
		settings.clearAdvisorSettings();
		settings.setOrchestratorProfile("solo-fast");
		expect(settings.getAdvisorSettings().enabled).toBe(false);
		settings.setOrchestratorProfile(undefined);
		expect(settings.getAdvisorSettings()).toEqual({ enabled: true });
		expect(settings.getModelRouterSettings().cheapModel).toBeUndefined();
	});

	it("preserves explicit choices and fails closed on malformed peer settings", () => {
		const settings = SettingsManager.inMemory({
			orchestratorProfile: "cross-provider-verify",
			modelRouter: {
				enabled: false,
				cheapModel: "owner/cheap",
				selectionMode: "manual",
				hmoeTeamStrategy: "single",
			},
			advisor: { enabled: false },
		});
		expect(settings.getModelRouterSettings()).toMatchObject({
			enabled: false,
			cheapModel: "owner/cheap",
			selectionMode: "manual",
			hmoeTeamStrategy: "single",
			mediumThinking: "high",
		});
		expect(settings.getAdvisorSettings().enabled).toBe(false);
		expect(settings.getAdvisorSettings().model).toBeUndefined();
		const status: string[] = [];
		handleOrchestratorCommand(
			{
				settingsManager: settings,
				showStatus: (message) => status.push(message),
				showError: (message) => {
					throw new Error(message);
				},
			},
			"/orchestrator status",
		);
		expect(status[0]).toContain("Model router · disabled");
		expect(status[0]).toContain("Peer review · disabled");
		expect(status[0]).toContain("Worker role candidates and limits");
		expect(status[0]).toContain("Direct handoff graph · separate Swarm runtime");
		expect(status[0]).toContain("Selecting a profile does not start direct handoffs.");
		settings.setAdvisorSettings({ enabled: true, model: "invalid" });
		expect(settings.getAdvisorSettings()).toMatchObject({ enabled: false, error: expect.stringMatching(/model/) });
		settings.clearAdvisorSettings();
		expect(settings.getAdvisorSettings().model).toBe("xai/grok-4.7");
	});

	it("rebinds one ID when trust or files change, and restores the previous generation after a failed reload", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-orchestrator-settings-"));
		const cwd = join(root, "project");
		const dir = join(cwd, CONFIG_DIR_NAME, "profiles", "orchestrators");
		const settings = SettingsManager.create(cwd, join(root, "agent"), { projectTrusted: true });
		try {
			mkdirSync(dir, { recursive: true });
			const id = "solo-fast";
			const bundled = JSON.parse(readFileSync(join(getBundledOrchestratorProfilesDir(), `${id}.json`), "utf8"));
			const publish = (model: string) =>
				writeFileSync(
					join(dir, "local.json"),
					JSON.stringify({
						...bundled,
						warmSpecialistLimit: 7,
						advisor: { enabled: true, model },
						modelRouter: { ...bundled.modelRouter, cheapModel: model },
					}),
				);
			publish("local/one");
			settings.setOrchestratorProfile(id);
			const observed: Array<string | undefined> = [];
			const unsubscribe = settings.subscribeChanges(() => {
				observed.push(settings.getAdvisorSettings().model);
			});
			expect(settings.getCompiledOrchestratorProfile()?.warmSpecialistLimit).toBe(7);
			const revision = settings.getAdvisorSettingsRevision();
			settings.setProjectTrusted(false);
			expect(settings.getCompiledOrchestratorProfile()?.warmSpecialistLimit).toBe(2);
			expect(settings.getAdvisorSettings().enabled).toBe(false);
			expect(settings.getAdvisorSettingsRevision()).toBeGreaterThan(revision);
			settings.setProjectTrusted(true);
			const previous = settings.createReloadSnapshot();
			publish("local/two");
			await settings.reload();
			expect(settings.getModelRouterSettings().cheapModel).toBe("local/two");
			settings.restoreReloadSnapshot(previous);
			expect(settings.getModelRouterSettings().cheapModel).toBe("local/one");
			expect(observed).toEqual([undefined, "local/one", "local/two", "local/one"]);
			unsubscribe();
		} finally {
			await settings.flush();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects untrusted project writes without changing the selected global profile", () => {
		const settings = SettingsManager.inMemory({ orchestratorProfile: "solo-fast" });
		settings.setProjectTrusted(false);
		const errors: string[] = [];
		const host = {
			settingsManager: settings,
			showStatus: () => {
				throw new Error("Unexpected successful write");
			},
			showError: (message: string) => errors.push(message),
		};
		handleOrchestratorCommand(host, "/orchestrator use balanced-swarm --project");
		handleOrchestratorCommand(host, "/orchestrator clear --project");
		expect(errors).toEqual([expect.stringMatching(/not trusted/), expect.stringMatching(/not trusted/)]);
		expect(settings.getProjectSettings().orchestratorProfile).toBeUndefined();
		expect(settings.getCompiledOrchestratorProfile()?.profileId).toBe("solo-fast");
	});
});
