import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ExecutionRuntime, runCompiledOrchestratorProfile } from "../src/core/execution/runtime.ts";
import {
	compileOrchestratorProfile,
	getBundledOrchestratorProfilesDir,
	loadOrchestratorProfiles,
	OrchestrationContextStore,
} from "../src/core/execution/swarm/index.ts";
import {
	applyOrchestratorProfilePolicy,
	areProvidersIndependent,
	assertProviderIndependence,
	hasProfileIndependenceConflict,
	resolveProfileWorkerModel,
} from "../src/core/execution/swarm/orchestrator-profile-compiler.ts";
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

describe("bundled orchestrator profiles (v2)", () => {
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

		const applied = applyOrchestratorProfilePolicy(compiled, {
			modelPinPolicy: {
				status: "active",
				byRole: {
					implementer: {
						binding: { provider: "xai", modelId: "grok-4.7", thinkingLevel: "high" },
						source: "global",
						tier: "role",
					},
				},
			},
		});
		expect(applied.hasCrossProviderConstraint).toBe(true);
		expect(applied.modelRouter.hmoeTeamStrategy).toBe("independent_verifier");
		expect(applied.advisor.enabled).toBe(true);
		expect(applied.modelPinPolicy.status).toBe("active");
		if (applied.modelPinPolicy.status === "active") {
			// Explicit owner pin wins for implementer; profile fills verifier.
			expect(applied.modelPinPolicy.byRole.implementer?.source).toBe("global");
			expect(applied.modelPinPolicy.byRole.verifier?.binding.provider).toBe("google-antigravity");
			expect(applied.modelPinPolicy.byRole.verifier?.source).toBe("directoryProfile");
		}

		const invalidBase = applyOrchestratorProfilePolicy(compiled, {
			modelPinPolicy: { status: "invalid", diagnostics: ["bad pin"] },
		});
		expect(invalidBase.modelPinPolicy).toEqual({ status: "invalid", diagnostics: ["bad pin"] });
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

	it("persists --project scope in /orchestrator use and clear", () => {
		const calls: Array<{ id: string | undefined; scope: string | undefined }> = [];
		const messages: string[] = [];
		const root = mkdtempSync(join(tmpdir(), "pi-orch-cmd-"));
		try {
			const host = {
				agentDir: join(root, "agent"),
				cwd: join(root, "project"),
				isProjectTrusted: () => false,
				settingsManager: {
					setOrchestratorProfile: (id: string | undefined, scope?: "global" | "project") => {
						calls.push({ id, scope });
					},
				},
				getActiveProfileId: () => undefined,
				setActiveProfile: () => {},
				showStatus: (msg: string) => messages.push(msg),
				showError: (msg: string) => messages.push(`ERR:${msg}`),
			};
			handleOrchestratorCommand(host, "/orchestrator use cross-provider-verify --project");
			handleOrchestratorCommand(host, "/orchestrator clear --project");
			expect(calls).toEqual([
				{ id: "cross-provider-verify", scope: "project" },
				{ id: undefined, scope: "project" },
			]);
			expect(messages.some((m) => m.startsWith("ERR:"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
