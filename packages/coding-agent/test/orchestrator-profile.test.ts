import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@caupulican/pi-ai/models";
import type { Api, Model } from "@caupulican/pi-ai/types";
import { describe, expect, it } from "vitest";
import {
	resolveWorkerAuthority,
	type WorkerAuthorityResolverModelSource,
} from "../src/core/delegation/worker-authority-resolver.ts";
import { WorkerProfileResolver } from "../src/core/delegation/worker-profile-resolver.ts";
import { ExecutionRuntime, runCompiledOrchestratorProfile } from "../src/core/execution/runtime.ts";
import {
	compileOrchestratorProfile,
	getBundledOrchestratorProfilesDir,
	loadOrchestratorProfiles,
	OrchestrationContextStore,
	parseOrchestratorProfileV2,
} from "../src/core/execution/swarm/index.ts";
import {
	areProvidersIndependent,
	assertProviderIndependence,
	hasProfileIndependenceConflict,
	resolveProfileWorkerModel,
} from "../src/core/execution/swarm/orchestrator-profile-compiler.ts";
import { parseOrchestrationProfile } from "../src/core/orchestration/profile-registry.ts";
import {
	createWorkerExecutionContract,
	parseWorkerExecutionContract,
} from "../src/core/orchestration/worker-execution-contract.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { AuthStorage } from "../src/core/storage/auth-storage.ts";
import { handleOrchestratorCommand } from "../src/modes/interactive/orchestrator-commands.ts";

const EXPECTED_BUNDLED_PROFILES = ["balanced-swarm", "budget-fleet", "cross-provider-verify", "solo-fast"] as const;

function loadBundledProfiles() {
	const root = mkdtempSync(join(tmpdir(), "pi-orch-profile-"));
	try {
		return loadOrchestratorProfiles({
			agentDir: join(root, "agent"),
			cwd: join(root, "project"),
			projectTrusted: false,
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function workerRouting(profileId: string) {
	const compiled = compileOrchestratorProfile(loadBundledProfiles().byId.get(profileId)!);
	const active: { current: typeof compiled | undefined } = { current: compiled };
	const models: Model<Api>[] = [getModel("xai", "grok-4.7")!, getModel("openai-codex", "gpt-6.3-astra")!];
	const registry: WorkerAuthorityResolverModelSource = {
		authStorage: AuthStorage.inMemory(),
		find: (provider, id) => models.find((model) => model.provider === provider && model.id === id),
		getAvailable: () => models,
		isModelInProviderScope: () => true,
		hasConfiguredAuth: () => true,
	};
	const unavailable = new Set<string>();
	const denied = new Set<string>();
	const limited = new Set<string>();
	const host = {
		modelRegistry: registry,
		modelUnusableCause: (model: Model<Api>) =>
			unavailable.has(model.provider) ? ("model_quota_exhausted" as const) : undefined,
		isModelAllowed: (model: Model<Api>) => !denied.has(model.provider),
		foregroundToolNames: ["read"],
	};
	const unused = (): never => {
		throw new Error("An active role does not require a legacy profile lookup");
	};
	const resolver = new WorkerProfileResolver({
		agentDir: "/agent",
		cwd: "/workspace",
		getCompiledOrchestratorProfile: () => active.current,
		getModelRegistry: () => registry,
		isModelAllowed: host.isModelAllowed,
		isModelLimited: (model) => limited.has(model.provider),
		modelUnusableCause: host.modelUnusableCause,
		getSettingsManager: () => ({
			getModelCapabilitySettings: () => ({ mode: "off" }),
			getProfileRegistry: unused,
			isProjectTrusted: unused,
		}),
		getResourceLoader: unused,
		getTaskProfileStore: unused,
		onDiagnostic: unused,
	});
	return { resolver, host, compiled, active, denied, limited, unavailable };
}

describe("bundled orchestrator profiles (v2)", () => {
	it("admits the first usable ordered model and retains fallbacks without expanding the worker grant", () => {
		const { resolver, host, compiled, denied, limited, unavailable } = workerRouting("solo-fast");
		const bound = resolver.bindWorkerPolicy(undefined, "implementer");
		if (!bound.ok) throw new Error(bound.reason);
		const admission = resolveWorkerAuthority({ ...host, ...bound });
		if (!admission.ok) throw new Error(admission.reason);
		const { profile } = admission.shipment;
		expect(profile.modelPolicy.mode).toBe("ordered-fallback");
		expect(profile.modelPolicy.candidates.map((item) => item.provider)).toEqual(["xai", "openai-codex"]);
		expect(profile.toolNames).toContain("read");
		expect(profile.toolNames).not.toContain("write");
		const exact = resolveWorkerAuthority({
			...host,
			...bound,
			authority: { model: { provider: "xai", modelId: "grok-4.7" }, modelChosenBy: "owner" },
		});
		expect(exact).toMatchObject({ ok: true, shipment: { profile: { modelPolicy: { mode: "fixed" } } } });
		for (const exclusion of [unavailable, limited, denied]) {
			exclusion.add("xai");
			expect(resolver.bindOrchestratorRole("implementer")).toMatchObject({
				ok: true,
				resolved: { model: { provider: "openai-codex" } },
			});
			exclusion.clear();
		}
		expect(compiled.roleProfiles.implementer!.modelPolicy.candidates[0]!.provider).toBe("google-antigravity");
	});

	it.each([false, true])("keeps the explorer grant read-only under a writable foreground (YOLO %s)", (yolo) => {
		const { resolver, host } = workerRouting("balanced-swarm");
		const bound = resolver.bindWorkerPolicy(undefined, "explorer");
		if (!bound.ok) throw new Error(bound.reason);
		const admission = resolveWorkerAuthority({
			...host,
			...bound,
			yolo,
			foregroundToolNames: ["read", "write", "edit"],
			authority: { role: "explorer" },
		});
		if (!admission.ok) throw new Error(admission.reason);
		const { profile } = admission.shipment;
		expect(profile).toMatchObject({
			role: "explorer",
			readOnly: true,
			maxConcurrent: 3,
			budget: { maxTokens: 80_000, maxWallClockMs: 180_000, maxToolCalls: 40 },
		});
		expect(profile.leaseTtlMs).toBeLessThanOrEqual(240_000);
		expect(profile.capabilityCeiling).not.toContain("filesystem.write");
		expect(profile.toolNames).toContain("read");
		expect(profile.toolNames).not.toContain("write");
		expect(profile.toolNames).not.toContain("edit");
	});

	it("keeps a recovered worker within its saved role after clearing the active profile", () => {
		const { resolver, host } = workerRouting("balanced-swarm");
		const bound = resolver.bindWorkerPolicy(undefined, "explorer");
		if (!bound.ok) throw new Error(bound.reason);
		const initial = resolveWorkerAuthority({ ...host, ...bound, authority: { role: "explorer" } });
		if (!initial.ok) throw new Error(initial.reason);
		const profile = parseOrchestrationProfile(JSON.parse(JSON.stringify(initial.shipment.profile)));
		expect(profile.preserveExecutionCeiling).toBe(true);
		const retry = resolveWorkerAuthority({
			...host,
			yolo: true,
			foregroundToolNames: ["read", "write", "edit", "bash"],
			base: { ...initial.shipment, profile },
		});
		if (!retry.ok) throw new Error(retry.reason);
		const restored = retry.shipment.profile;
		expect(restored.toolNames).toEqual(profile.toolNames);
		expect(restored.readOnly).toBe(true);
		expect(restored.maxConcurrent).toBe(profile.maxConcurrent);
		expect(restored.leaseTtlMs).toBeLessThanOrEqual(profile.leaseTtlMs);
		expect(restored.budget).toEqual(profile.budget);
	});

	it("intersects explicit caller limits, a stricter base and the active role", () => {
		const { resolver, host } = workerRouting("balanced-swarm");
		const bound = resolver.bindWorkerPolicy(undefined, "explorer");
		if (!bound.ok || !bound.orchestratorRole) throw new Error("Missing explorer");
		const base = bound.orchestratorRole;
		const admission = resolveWorkerAuthority({
			...host,
			...bound,
			base: {
				...base,
				profile: {
					...base.profile,
					maxConcurrent: 1,
					budget: { maxWallClockMs: 60_000 },
					toolNames: ["read", "write"],
					capabilityCeiling: ["filesystem.read", "filesystem.write"],
					readOnly: false,
				},
			},
			authority: {
				role: "explorer",
				readOnly: false,
				capabilities: ["filesystem.read", "filesystem.write"],
				toolNames: ["read", "write"],
				budget: { maxToolCalls: 2, maxTokens: 100_000 },
			},
		});
		if (!admission.ok) throw new Error(admission.reason);
		const { profile } = admission.shipment;
		expect(profile).toMatchObject({
			readOnly: true,
			maxConcurrent: 1,
			budget: { maxTokens: 80_000, maxWallClockMs: 60_000, maxToolCalls: 2 },
		});
		expect(profile.toolNames).toEqual(expect.arrayContaining(["read", "bash"]));
		expect(profile.capabilityCeiling).toEqual(expect.arrayContaining(["filesystem.read", "process.exec"]));
		expect(profile.toolNames).not.toContain("write");
		expect(profile.capabilityCeiling).not.toContain("filesystem.write");
	});

	it("retains the admitted verifier's provider constraint across recovery, profile replacement and clearing", () => {
		const { resolver, host, compiled, active } = workerRouting("cross-provider-verify");
		const optional = { ...compiled.roleProfiles.verifier!, profileId: "cross-provider-verify.optional" };
		active.current = { ...compiled, roleProfiles: { optional, ...compiled.roleProfiles } };
		const bound = resolver.resolveVerifier(compiled.roleProfiles.implementer!, undefined, "google-antigravity");
		if (!bound.ok) throw new Error(bound.reason);
		const admission = resolveWorkerAuthority({ ...host, base: bound.resolved });
		if (!admission.ok) throw new Error(admission.reason);
		const saved = createWorkerExecutionContract({
			worker: {
				...admission.shipment,
				authority: {
					capabilities: ["filesystem.read"],
					toolNames: ["read"],
					readPaths: [tmpdir()],
					writePaths: [],
					deniedPaths: [],
					budget: admission.shipment.profile.budget,
				},
			},
		});
		const contract = parseWorkerExecutionContract(JSON.parse(JSON.stringify(saved))).worker;
		expect(contract.verifierProviderPolicy).toEqual({ agentId: "verifier", requireIndependentProvider: true });
		expect(contract.modelBinding.provider).toBe("xai");
		for (const replacement of [active.current, { ...compiled, independenceConstraints: {} }, undefined]) {
			active.current = replacement;
			const retry = resolver.resolveContract(contract, undefined, undefined, ["xai"]);
			if (!retry.ok) throw new Error(retry.reason);
			expect(retry.resolved.model.provider).toBe("openai-codex");
			expect(retry.resolved.profile.modelPolicy).toEqual(contract.profile.modelPolicy);
			expect(retry.resolved.verifierProviderPolicy).toEqual(contract.verifierProviderPolicy);
		}
		expect(
			resolver.resolveContract(contract, undefined, undefined, ["xai", "openai-codex", "google-antigravity"]),
		).toEqual({ ok: false, reason: "provider_collision" });
		expect(resolver.resolveContract(contract)).toEqual({
			ok: false,
			reason: "independent_verifier_subject_provider_unknown",
		});
		const fixed = {
			...contract,
			profile: { ...contract.profile, modelPolicy: { mode: "fixed" as const, candidates: [contract.modelBinding] } },
		};
		expect(resolver.resolveContract(fixed, undefined, undefined, [" XAI "])).toEqual({
			ok: false,
			reason: "provider_collision",
		});
		const relaxed = {
			...contract,
			verifierProviderPolicy: { agentId: "verifier", requireIndependentProvider: false },
		};
		active.current = compiled;
		expect(resolver.resolveContract(relaxed, undefined, undefined, ["xai"])).toMatchObject({
			ok: true,
			resolved: {
				model: { provider: "openai-codex" },
				verifierProviderPolicy: { requireIndependentProvider: true },
			},
		});
		expect(() =>
			parseWorkerExecutionContract({
				...saved,
				worker: {
					...contract,
					verifierProviderPolicy: { agentId: "verifier", requireIndependentProvider: "false" },
				},
			}),
		).toThrow(/verifier provider policy/);
	});

	it("keeps owner pins fixed and binds the required reviewer to an independent eligible provider", () => {
		const { resolver, host, compiled } = workerRouting("cross-provider-verify");
		const pin = { provider: "xai", modelId: "grok-4.7", thinkingLevel: "high" } as const;
		const basePinPolicy = {
			status: "active",
			byRole: { implementer: { binding: pin, source: "global", tier: "role" } },
		} as const;
		expect(resolveProfileWorkerModel(compiled, { role: "implementer", basePinPolicy })).toMatchObject({
			source: "base-pin",
			candidates: [pin],
		});
		expect(
			resolveProfileWorkerModel(compiled, { role: "implementer", basePinPolicy, excludedProviders: ["xai"] })
				.candidates,
		).toEqual([]);
		const bound = resolver.bindWorkerPolicy(undefined, "implementer", pin);
		if (!bound.ok) throw new Error(bound.reason);
		const admission = resolveWorkerAuthority({ ...host, ...bound, modelPin: pin });
		if (!admission.ok) throw new Error(admission.reason);
		const { profile } = admission.shipment;
		expect(profile.modelPolicy).toEqual({ mode: "fixed", candidates: [pin] });
		expect(profile.requireIndependentVerification).toBe(true);
		expect(profile.verificationProfileId).toBe("cross-provider-verify.verifier");
		const reviewer = resolver.resolveVerifier(profile, undefined, pin.provider);
		if (!reviewer.ok) throw new Error(reviewer.reason);
		expect(reviewer.resolved.model.provider).toBe("openai-codex");
		expect(reviewer.resolved.profile.modelPolicy.candidates.map((item) => item.provider)).not.toContain(pin.provider);
		expect(resolver.resolveVerifier(profile, pin, pin.provider)).toEqual({ ok: false, reason: "provider_collision" });
		expect(resolver.bindOrchestratorRole("implementer", { ...pin, modelId: "missing" })).toMatchObject({ ok: false });
	});

	it("rejects missing, recursive, and non-verifier review targets before compilation", () => {
		const {
			sourcePath: _path,
			sourceScope: _scope,
			...profile
		} = loadBundledProfiles().byId.get("cross-provider-verify")!;
		const invalid = (agent: string, changes: object) => () =>
			parseOrchestratorProfileV2({
				...profile,
				agents: { ...profile.agents, [agent]: { ...profile.agents[agent], ...changes } },
			});
		expect(invalid("implementer", { verificationAgentId: "missing" })).toThrow(/verificationAgentId/);
		expect(invalid("implementer", { verificationAgentId: "planner" })).toThrow(/verificationAgentId/);
		expect(invalid("verifier", { requireIndependentVerification: true, verificationAgentId: "verifier" })).toThrow(
			/cannot require another verifier/,
		);
	});

	it("resolves the bundled profiles directory and loads all 4 presets cleanly", () => {
		const bundledDir = getBundledOrchestratorProfilesDir();
		expect(existsSync(bundledDir)).toBe(true);

		const loaded = loadBundledProfiles();
		expect(loaded.diagnostics).toEqual([]);
		expect(loaded.profiles.map((p) => p.profileId)).toEqual([...EXPECTED_BUNDLED_PROFILES]);

		for (const profile of loaded.profiles) {
			const compiled = compileOrchestratorProfile(profile);
			expect(compiled.profileId).toBe(profile.profileId);
			expect(compiled.entryAgent).toBe(profile.entryAgent);
			expect(Object.keys(compiled.swarmAgents).length).toBe(Object.keys(profile.agents).length);
			expect(Object.keys(compiled.roleProfiles).length).toBe(Object.keys(profile.agents).length);
		}
	});

	it("enforces cross-provider-verify independence constraints across policy and model helpers", () => {
		const loaded = loadBundledProfiles();
		const profile = loaded.byId.get("cross-provider-verify");
		expect(profile).toBeDefined();
		const compiled = compileOrchestratorProfile(profile!);

		expect(compiled.independenceConstraints.verifier).toEqual(["implementer"]);
		expect(areProvidersIndependent("openai-codex", "google-antigravity")).toBe(true);
		expect(areProvidersIndependent(" OpenAI-Codex ", "openai-codex")).toBe(false);

		expect(() => assertProviderIndependence("openai-codex", ["google-antigravity"], "verifier")).not.toThrow();
		expect(() => assertProviderIndependence("openai-codex", ["openai-codex"], "verifier")).toThrow(
			/Provider independence violation/,
		);

		expect(hasProfileIndependenceConflict(compiled, "verifier", "openai-codex", ["openai-codex"])).toBe(true);
		expect(hasProfileIndependenceConflict(compiled, "verifier", "google-antigravity", ["openai-codex"])).toBe(false);
		expect(hasProfileIndependenceConflict(compiled, "implementer", "openai-codex", ["openai-codex"])).toBe(false);

		const picked = resolveProfileWorkerModel(compiled, {
			role: "verifier",
			excludedProviders: ["openai-codex"],
		});
		expect(picked.source).toBe("agent-candidate");
		expect(picked.binding?.provider).toBe("google-antigravity");
		expect(picked.independentFromProviders).toEqual(["implementer"]);

		const fallback = resolveProfileWorkerModel(compiled, {
			role: "verifier",
			excludedProviders: ["openai-codex", "google-antigravity"],
		});
		expect(fallback.binding?.provider).toBe("xai");

		const exhausted = resolveProfileWorkerModel(compiled, {
			role: "verifier",
			excludedProviders: ["openai-codex", "google-antigravity", "xai"],
		});
		expect(exhausted.binding).toBeUndefined();
		expect(exhausted.candidates).toEqual([]);

		expect(compiled.modelRouterOverlay.hmoeTeamStrategy).toBe("independent_verifier");
		expect(compiled.advisorOverlay.enabled).toBe(true);
		expect(compiled.workerModelPins.roles?.verifier?.provider).toBe("google-antigravity");
		expect(
			resolveProfileWorkerModel(compiled, {
				role: "verifier",
				basePinPolicy: { status: "invalid", diagnostics: ["bad pin"] },
			}).candidates,
		).toEqual([]);
	});

	it("executes a compiled profile handoff sequence through SwarmHandoffLoop and OrchestrationContextStore", async () => {
		const loaded = loadBundledProfiles();
		const compiled = compileOrchestratorProfile(loaded.byId.get("cross-provider-verify")!);
		const contextStore = new OrchestrationContextStore();
		const visited: string[] = [];

		const result = await runCompiledOrchestratorProfile({
			profile: compiled,
			contextStore,
			input: "Implement and independently verify a fix.",
			runAgentTurn: async ({ agent, contextVariables }) => {
				visited.push(agent.id);
				if (agent.id === "orchestrator") {
					return {
						text: "Dispatching to implementer.",
						toolCalls: [
							{
								name: "transfer_to_implementer",
								arguments: {
									reason: "Apply the patch",
									contextPatch: { stage: "implementing" },
								},
							},
						],
					};
				}
				if (agent.id === "implementer") {
					return {
						text: "Patch ready; handing to verifier.",
						toolCalls: [
							{
								name: "handoff",
								arguments: {
									target: "verifier",
									reason: "Verify independently",
									contextPatch: { stage: "verifying", changedFiles: ["a.ts"] },
								},
							},
						],
					};
				}
				expect(contextVariables.stage).toBe("verifying");
				return { text: "Verified cleanly." };
			},
		});

		expect(result.error).toBeUndefined();
		expect(visited).toEqual(["orchestrator", "implementer", "verifier"]);
		expect(result.finalAgentId).toBe("verifier");
		expect(result.finalText).toBe("Verified cleanly.");
		expect(result.handoffCount).toBe(2);
		expect(result.contextSnapshot.variables.stage).toBe("verifying");
		expect(result.contextSnapshot.variables.changedFiles).toEqual(["a.ts"]);
		expect(result.events.some((event) => event.type === "handoff")).toBe(true);

		const runtime = new ExecutionRuntime();
		const solo = compileOrchestratorProfile(loaded.byId.get("solo-fast")!);
		const soloResult = await runtime.runProfile({
			profile: solo,
			input: "Quick edit.",
			runAgentTurn: async ({ agent }) => ({ text: `Handled by ${agent.id}` }),
		});
		expect(soloResult.error).toBeUndefined();
		expect(soloResult.finalAgentId).toBe("implementer");
		expect(soloResult.handoffCount).toBe(0);
	});

	it("persists only the requested layer and reports the effective orchestrator on use and clear", async () => {
		const settings = SettingsManager.inMemory({ orchestratorProfile: "solo-fast" });
		const messages: string[] = [];
		const host = {
			settingsManager: settings,
			showStatus: (message: string) => messages.push(message),
			showError: (message: string) => {
				throw new Error(message);
			},
		};
		handleOrchestratorCommand(host, "/orchestrator use cross-provider-verify --project");
		await settings.flush();
		expect(settings.sibling().getProjectSettings().orchestratorProfile).toBe("cross-provider-verify");
		expect(settings.getGlobalSettings().orchestratorProfile).toBe("solo-fast");
		handleOrchestratorCommand(host, "/orchestrator use budget-fleet");
		expect(messages.at(-1)).toContain("Active orchestrator: cross-provider-verify");
		handleOrchestratorCommand(host, "/orchestrator clear --project");
		await settings.flush();
		expect(settings.sibling().getProjectSettings().orchestratorProfile).toBeUndefined();
		expect(settings.getCompiledOrchestratorProfile()?.profileId).toBe("budget-fleet");
		expect(messages.at(-1)).toContain("Active orchestrator: budget-fleet");
	});
});
