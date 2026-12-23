import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@caupulican/pi-ai/models";
import type { Api, Model } from "@caupulican/pi-ai/types";
import { Value } from "typebox/value";
import { expect, it } from "vitest";
import { parseAntigravityModels } from "../../ai/src/utils/antigravity.ts";
import { resolveExpertBinding } from "../src/core/adaptive/execution-ports.ts";
import { BackgroundLaneController } from "../src/core/background-lane-controller.ts";
import { NativeProviderRegistry } from "../src/core/collaboration/native-provider.ts";
import { normalizeNativeProviderSelection } from "../src/core/collaboration/native-selection.ts";
import {
	resolveWorkerAuthority,
	type WorkerAuthorityResolverModelSource,
	workerForegroundLevel,
} from "../src/core/delegation/worker-authority-resolver.ts";
import {
	decideNextAction,
	escalationSignature,
	type LadderFacts,
} from "../src/core/delegation/worker-escalation-policy.ts";
import { buildWorkerUserPromptParts } from "../src/core/delegation/worker-runner.ts";
import { workerRequestForDispatch } from "../src/core/delegation/worker-start-phases.ts";
import { CapacityExhaustedError, ExpertCapacityService } from "../src/core/expert-routing/capacity.ts";
import {
	type ExpertBinding,
	expertBindingSchema,
	expertDescriptorSchema,
	expertOutcomeSchema,
	expertOutcomeV11Schema,
	expertSelectionTraceSchema,
	workerCapabilityRequestSchema,
} from "../src/core/expert-routing/contracts.ts";
import { ExpertOutcomeRecorder } from "../src/core/expert-routing/outcome-recorder.ts";
import { ExpertOutcomeStore } from "../src/core/expert-routing/outcome-store.ts";
import { buildWorkerCapabilityRequest } from "../src/core/expert-routing/request-builder.ts";
import { ExpertSelectionService } from "../src/core/expert-routing/service.ts";
import type { FleetDispatch } from "../src/core/fleet/fleet-types.ts";
import { resolveHostTurnThinkingLevel } from "../src/core/host-turn-reasoning.ts";
import { ModelAdaptationStore } from "../src/core/models/adaptation-store.ts";
import { compileWorkerModelPinPolicy } from "../src/core/orchestration/worker-model-pins.ts";
import { AuthStorage } from "../src/core/storage/auth-storage.ts";
import { ScriptedProvider } from "./fixtures/harness/scripted-provider.ts";

it("spends a same-model rung only on a supported increase in provider effort", () => {
	const facts: LadderFacts = {
		scope: "lane",
		nodeId: "task",
		status: "partial",
		blocker: "requirement_uncovered",
		coverage: {
			required: ["done", "todo"],
			covered: [{ id: "done", by: "host_verdict" }],
			uncovered: [{ id: "todo", reason: "partial" }],
		},
		writeCapable: false,
		modelRef: "harness/primary",
		thinking: "minimal",
		thinkingLevels: {
			supportedLevels: ["minimal", "low", "high"],
			effortMap: { minimal: "low", low: "LOW", medium: null, high: "HIGH" },
		},
		modelBound: true,
		candidates: [{ modelRef: "harness/fallback" }],
		triedModelRefs: [],
		escalations: [],
		settings: { enabled: true, maxRungs: 2 },
		executor: true,
		hostCheckable: [],
		budgetLeft: true,
	};
	const action = (overrides: Partial<LadderFacts>) => decideNextAction({ ...facts, ...overrides }).nextAction;
	expect(action({})).toMatchObject({ kind: "rerun_uncovered", rung: 1, thinking: "high", requirementIds: ["todo"] });
	expect(action({ thinkingLevels: { supportedLevels: ["minimal", "low"] } })).toMatchObject({ thinking: "low" });
	expect(action({ thinkingLevels: undefined }).kind).toBe("ask_owner");
	expect(action({ thinking: "high" }).kind).toBe("ask_owner");
	expect(action({ thinking: "high", modelBound: false })).toMatchObject({ rung: 2, modelRef: "harness/fallback" });
	expect(
		action({ thinkingLevels: { supportedLevels: ["minimal", "low"], effortMap: { minimal: "opaque" } } }).kind,
	).toBe("ask_owner");
	expect(action({ budgetLeft: false }).kind).toBe("ask_owner");
	const signature = escalationSignature(facts.nodeId, ["todo"], facts.modelRef, "high");
	expect(action({ escalations: [{ rung: 1, signature }] }).kind).toBe("ask_owner");
	expect(action({ blocker: "time_exhausted" })).toMatchObject({ rung: 1, thinking: "minimal" });
	expect(action({ blocker: "time_exhausted", thinking: undefined }).kind).toBe("ask_owner");
	expect(action({ blocker: "time_exhausted", thinkingLevels: { supportedLevels: ["low"] } }).kind).toBe("ask_owner");
});

it("does not downgrade a host turn to a higher or equivalent advertised effort", () => {
	const levels = ["off", "low", "high", "xhigh", "max", "ultra"] as const;
	const map = { off: "none", xhigh: "xhigh", max: "max", ultra: "xhigh" };
	expect(resolveHostTurnThinkingLevel("ultra", undefined, levels, map)).toBe("high");
	expect(resolveHostTurnThinkingLevel("ultra", "max", levels, map)).toBe("ultra");
	expect(resolveHostTurnThinkingLevel("low", undefined, levels, map)).toBe("low");
	expect(resolveHostTurnThinkingLevel("low", "off", levels, map)).toBe("off");
	expect(resolveHostTurnThinkingLevel("high", undefined, ["off", "high"])).toBe("high");
});

it("respects effort aliases and keeps persistent opt-in for implicit and named bot dispatch", () => {
	const model = {
		...new ScriptedProvider().model("astra"),
		api: "openai-codex-responses" as const,
		provider: "openai-codex",
		reasoning: true,
		thinkingLevelMap: { xhigh: "xhigh", max: "max", ultra: "xhigh", persistent: "disabled" },
	};
	let thinking = "persistent";
	const lanes: BackgroundLaneController = Object.assign(Object.create(BackgroundLaneController.prototype), {
		previewWorkerModel: () => model,
		deps: {
			getModel: () => model,
			getForegroundThinkingLevel: () => thinking,
			getModelRegistry: () => ({ getAvailable: () => [model], hasConfiguredAuth: () => true }),
		},
	});
	expect(lanes.resolveModelSpec().thinkingLevel).toBe("low");
	expect(lanes.resolveModelSpec("astra").thinkingLevel).toBe("medium");
	expect(lanes.resolveModelSpec("astra:persistent").thinkingLevel).toBe("persistent");
	expect(workerForegroundLevel(model, "persistent", "inherit")).toBe("persistent");
	thinking = "ultra";
	expect(lanes.resolveModelSpec().thinkingLevel).toBe("high");
});

function routingRegistry(models: Model<Api>[]): WorkerAuthorityResolverModelSource {
	return {
		authStorage: AuthStorage.inMemory(),
		find: (provider, id) => models.find((model) => model.provider === provider && model.id === id),
		getAvailable: () => models,
		isModelInProviderScope: () => true,
		hasConfiguredAuth: () => true,
	};
}

it("raises a deep plan's normal worker effort once on the selected model and its fallbacks", () => {
	const astra = getModel("openai-codex", "gpt-6.3-astra")!;
	const claude = getModel("anthropic", "claude-opus-4-7")!;
	const dispatch: FleetDispatch = {
		idempotencyKey: "plan:p:read:v1",
		plan: { planId: "p", nodeId: "read", version: 1 },
		demand: {
			nodeId: "read",
			objectiveId: "obj",
			subtreeId: "",
			priority: 1,
			onCriticalPath: false,
			writes: false,
			heavy: true,
		},
		instructions: "Review the change.",
		writeScope: [],
		isolation: "shared",
		requirementIds: [],
		dependsOnTaskIds: [],
		thinking: "raise_one",
	};
	const request = workerRequestForDispatch(dispatch, process.cwd());
	expect(request.messageReplayKey).toBe("fleet:plan:p:read:v1");
	expect(request.authority).toEqual({ readOnly: true });
	const input = {
		authority: request.authority,
		planStep: request.planStep,
		foregroundModel: astra,
		foregroundThinkingLevel: "high" as const,
		modelRegistry: routingRegistry([astra, claude]),
		modelUnusableCause: () => undefined,
		accountRouting: { account: "same" as const, routeProviders: [] },
	};
	const ordinary = resolveWorkerAuthority({ ...input, planStep: undefined });
	const deep = resolveWorkerAuthority(input);
	if (!ordinary.ok || !deep.ok) throw new Error("expected both plan workers to be admitted");
	expect(ordinary.shipment.modelBinding.thinkingLevel).toBe("medium");
	expect(deep.shipment.modelBinding.thinkingLevel).toBe("high");
	const selected = deep.shipment.modelBinding;
	expect(resolveWorkerAuthority({ ...input, routeChoice: selected })).toMatchObject({
		ok: true,
		shipment: { modelBinding: selected, profile: { profileId: deep.shipment.profile.profileId } },
	});
	const pinned = ordinary.shipment.modelBinding;
	for (const choice of [
		{ modelPin: pinned },
		{ base: ordinary.shipment },
		{ authority: { thinkingLevel: pinned.thinkingLevel } },
	])
		expect(resolveWorkerAuthority({ ...input, ...choice })).toMatchObject({
			ok: true,
			shipment: { modelBinding: pinned },
		});
	expect(
		resolveWorkerAuthority({ ...input, foregroundThinkingPolicy: "inherit", foregroundThinkingLevel: "max" }),
	).toMatchObject({ ok: true, shipment: { modelBinding: { thinkingLevel: "max" } } });
	// Claude's minimal and low are aliases. Astra lacks minimal, so its ordinary routed effort clamps to low.
	const routed = resolveWorkerAuthority({
		...input,
		foregroundModel: claude,
		foregroundThinkingLevel: "minimal",
		accountRouting: { account: "other", routeProviders: ["openai-codex/gpt-6.3-astra"] },
	});
	expect(routed).toMatchObject({
		ok: true,
		shipment: {
			profile: {
				modelPolicy: {
					candidates: [
						{ modelId: astra.id, thinkingLevel: "medium" },
						{ modelId: claude.id, thinkingLevel: "medium" },
					],
				},
			},
		},
	});
});

it("steps down before routing, preserves the reasoning floor and refuses conflicting pins", () => {
	const source = {
		...new ScriptedProvider().model("source", 100000),
		reasoning: true,
		thinkingLevelMap: { minimal: null, xhigh: "xhigh", max: "max", ultra: "xhigh" },
	};
	const target = { ...source, provider: "other", id: "target", thinkingLevelMap: { high: null } };
	const input = {
		foregroundModel: source,
		foregroundThinkingLevel: "ultra" as const,
		modelRegistry: routingRegistry([source, target]),
		modelUnusableCause: () => undefined,
		accountRouting: { account: "same" as const, routeProviders: [] },
	};
	const bound = (modelId: string, thinkingLevel: string) => ({
		ok: true,
		shipment: { modelBinding: { modelId, thinkingLevel } },
	});
	expect(resolveWorkerAuthority(input)).toMatchObject(bound("source", "high"));
	expect(resolveWorkerAuthority({ ...input, foregroundThinkingPolicy: "inherit" })).toMatchObject(
		bound("source", "ultra"),
	);
	expect(resolveWorkerAuthority({ ...input, foregroundThinkingLevel: "low" })).toMatchObject(bound("source", "low"));
	expect(resolveWorkerAuthority({ ...input, foregroundThinkingLevel: "off" })).toMatchObject(bound("source", "off"));
	expect(
		resolveWorkerAuthority({ ...input, accountRouting: { account: "other", routeProviders: ["other/target"] } }),
	).toMatchObject(bound("target", "medium"));
	const modelPin = { provider: source.provider, modelId: source.id, thinkingLevel: "max" as const };
	expect(resolveWorkerAuthority({ ...input, modelPin })).toMatchObject(bound("source", "max"));
	expect(resolveWorkerAuthority({ ...input, modelPin, authority: { thinkingLevel: "ultra" } })).toEqual({
		ok: false,
		reason: "worker_model_pin_conflict:implementer",
	});
});

it("selects an admitted preset in the same Flash family for a deep assignment", () => {
	const catalog = Object.fromEntries(
		["Low", "High"].map((effort, index) => [
			`gemini-test-${effort.toLowerCase()}`,
			{
				displayName: `Gemini Test (${effort})`,
				maxTokens: 100000,
				maxOutputTokens: 8000,
				supportsThinking: true,
				thinkingLevel: index === 0 ? 1 : 3,
			},
		]),
	);
	const flash = parseAntigravityModels(catalog);
	const root = new ScriptedProvider().model("root", 100000);
	const input = {
		foregroundModel: root,
		modelRegistry: routingRegistry([root, ...flash]),
		modelUnusableCause: () => undefined,
		accountRouting: {
			account: "other" as const,
			routeProviders: flash.map((model) => `${model.provider}/${model.id}`),
		},
	};
	const ordinary = resolveWorkerAuthority(input);
	const deep = resolveWorkerAuthority({ ...input, authority: { thinkingLevel: "high" } });
	expect(ordinary).toMatchObject({
		ok: true,
		shipment: { modelBinding: { modelId: "gemini-test-low", thinkingLevel: "low" } },
	});
	expect(deep).toMatchObject({
		ok: true,
		shipment: { modelBinding: { modelId: "gemini-test-high", thinkingLevel: "high" } },
	});
	const unavailable = resolveWorkerAuthority({
		...input,
		isModelLimited: (model) => model.id === "gemini-test-high",
		authority: { thinkingLevel: "high" },
	});
	expect(unavailable).toMatchObject({ ok: true, shipment: { modelBinding: { modelId: "gemini-test-low" } } });
});

it("routes a bare Gemini account to Hydrogen at the requested effort and keeps an explicit Flash route", () => {
	const models = parseAntigravityModels(
		Object.fromEntries(
			[
				"gemini-3.8-flash-high",
				...["low", "medium", "high", "xhigh"].map((level) => `gemini-4-hydrogen-${level}`),
			].map((id) => [
				id,
				{
					displayName: id,
					maxTokens: 100000,
					maxOutputTokens: 8000,
					supportsThinking: true,
					thinkingLevel: id.endsWith("-xhigh") ? 100 : id.endsWith("-high") ? 3 : id.endsWith("-medium") ? 2 : 1,
				},
			]),
		),
	);
	const root = new ScriptedProvider().model("root");
	const input = {
		foregroundModel: root,
		modelRegistry: {
			...routingRegistry(models),
			getAvailable: () =>
				models.map((model) => ({
					...model,
					cost: { ...model.cost, output: model.id.endsWith("-xhigh") ? 10 : 1 },
				})),
		},
		modelUnusableCause: () => undefined,
		accountRouting: { account: "other" as const, routeProviders: ["google-antigravity"] },
		authority: { thinkingLevel: "xhigh" as const },
	};
	expect(resolveWorkerAuthority(input)).toMatchObject({
		ok: true,
		shipment: { modelBinding: { modelId: "gemini-4-hydrogen-xhigh", thinkingLevel: "xhigh" } },
	});
	expect(resolveWorkerAuthority({ ...input, isModelLimited: (model) => model.id.endsWith("-xhigh") })).toMatchObject({
		ok: true,
		shipment: { modelBinding: { modelId: "gemini-4-hydrogen-high", thinkingLevel: "high" } },
	});
	expect(
		resolveWorkerAuthority({
			...input,
			accountRouting: { account: "other", routeProviders: ["google-antigravity/gemini-3.8-flash-high"] },
		}),
	).toMatchObject({ ok: true, shipment: { modelBinding: { modelId: "gemini-3.8-flash-high" } } });
});

it("binds native Agy workers to the authenticated catalog at launch", async () => {
	const registry = new NativeProviderRegistry(async (_executable, args) => ({
		code: 0,
		reason: "exited",
		stderr: "",
		stdout: args.includes("models")
			? [
					"gemini-3.8-flash-high\tGemini 3.8 Flash (High)",
					"gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)",
					"gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
				].join("\n")
			: "",
	}));
	const tier = normalizeNativeProviderSelection("agy", ["--effort", "high"], { modelTier: "workhorse" });
	const result = await registry.inspect("agy", tier.selection);
	expect(result.status).toBe("ready");
	expect(result.launchArgs).toEqual(expect.arrayContaining(["--model", "gemini-4-hydrogen-high"]));
	expect((await registry.inspect("agy", { model: "gemini-3.8-flash-high" })).status).toBe("ready");
	expect(await registry.inspect("agy", { modelTier: "workhorse", effort: "low" })).toMatchObject({
		status: "model-unavailable",
		authenticated: true,
		launchArgs: [],
	});
	expect(() =>
		normalizeNativeProviderSelection("agy", ["--model", "gemini-3.8-flash-high"], {
			modelTier: "workhorse",
		}),
	).toThrow();
});

it("names the granted edit targets without adding them to the worker's task body", () => {
	const cwd = process.cwd();
	const instructions = "Fix the adapter.";
	const { prompt, body } = buildWorkerUserPromptParts(
		{
			id: "worker",
			instructions,
			route: { tier: "cheap", reasonCode: "fixture", reasons: [], confidence: 1, risk: "scoped-write" },
			envelope: { id: "grant", capabilities: ["filesystem.write"], allowedPaths: [join(cwd, "adapter.ts")] },
		},
		{ cwd, reportTool: true },
	);
	expect(prompt.slice(body.from, body.to)).toBe(instructions);
	expect(prompt).toContain('Write grant (change only what the task requests): ["adapter.ts"]');
});

it("releases only the exact reservation, even when a plan is reused", async () => {
	const capacity = new ExpertCapacityService({ maxSlotsPerExpert: 2 });
	const binding: ExpertBinding = {
		schema_version: "1.0",
		selection_id: "same-plan",
		request_id: "req",
		expert_id: "shared",
		provider: "fixture",
		model_id: "model",
		thinking_level: "ultra",
		selection_trace_id: "trace",
	};
	expect(resolveExpertBinding("build", binding).thinkingLevel).toBe("ultra");
	const first = await capacity.reserve([binding], { task_id: "first" });
	const second = await capacity.reserve([binding], { task_id: "second" });
	capacity.release(second);
	capacity.release(second);
	capacity.release([{ ...first[0], fencing_token: second[0].fencing_token }]);
	await expect(capacity.reserve([binding, binding], { task_id: "team" })).rejects.toBeInstanceOf(
		CapacityExhaustedError,
	);
	expect(capacity.getAllActiveLeases()).toEqual(first);
	capacity.release(first);
	expect(capacity.getAllActiveLeases()).toEqual([]);
});

it("uses the current expert contract fields in its runtime schemas", () => {
	const binding: ExpertBinding = {
		schema_version: "1.0",
		selection_id: "selection",
		request_id: "request",
		expert_id: "expert",
		provider: "fixture",
		model_id: "model",
		thinking_level: "off",
		selection_trace_id: "trace",
		profile_id: "reader",
		family: "family",
		expected_cost_usd: 0,
		expected_latency_ms: null,
	};
	expect(Value.Check(expertBindingSchema, binding)).toBe(true);
	expect(Value.Check(JSON.parse(JSON.stringify(expertBindingSchema)), binding)).toBe(true);
	expect(Value.Check(expertBindingSchema, { ...binding, parent_authority: "owner" })).toBe(false);
	expect(
		Value.Check(expertDescriptorSchema, {
			schema_version: "1.0",
			expert_id: "expert",
			provider: "fixture",
			model_id: "model",
			role: "reader",
			thinking_level: "off",
			runtime_kind: "remote",
			model_family: "family",
			tool_names: ["read"],
		}),
	).toBe(true);
	expect(
		Value.Check(workerCapabilityRequestSchema, {
			schema_version: "1.0",
			request_id: "request",
			objective_id: "objective",
			task_id: "task",
			work_class: "review",
			worker_role: "reader",
			consequence: "high",
			routing_band: "cheap",
			allowed_model_refs: ["fixture/model"],
			excluded_model_refs: ["fixture/other"],
			prefer_subscription: true,
			prefer_local: false,
			hmoe_preset: "custom",
			hmoe_weights: { cost: 0, ability: 1 },
			team_strategy: "adaptive_team",
		}),
	).toBe(true);
	expect(
		Value.Check(expertSelectionTraceSchema, {
			schema_version: "1.0",
			trace_id: "trace",
			request_digest: "request",
			policy_version: "1",
			candidates: [],
			selected_expert_ids: ["expert"],
			effective_policy: { preset: "custom" },
		}),
	).toBe(true);
	const outcome = {
		outcome_id: "outcome",
		expert_id: "expert",
		request_digest: "request",
		task_id: "task",
		work_class: "review",
		success_class: "accepted",
		failure_cause: null,
	};
	expect(Value.Check(expertOutcomeSchema, { ...outcome, schema_version: "1.0", evidence_refs: ["receipt"] })).toBe(
		true,
	);
	expect(Value.Check(expertOutcomeV11Schema, { ...outcome, schema_version: "1.1" })).toBe(true);
	expect([
		Reflect.get(expertBindingSchema, "$id"),
		Reflect.get(expertDescriptorSchema, "$id"),
		Reflect.get(workerCapabilityRequestSchema, "$id"),
		Reflect.get(expertSelectionTraceSchema, "$id"),
		Reflect.get(expertOutcomeSchema, "$id"),
		Reflect.get(expertOutcomeV11Schema, "$id"),
	]).toEqual([
		"urn:pi:hmoe:expert-binding:1.0",
		"urn:pi:hmoe:expert-descriptor:1.0",
		"urn:pi:hmoe:worker-capability-request:1.0",
		"urn:pi:hmoe:selection-trace:1.0",
		"urn:pi:hmoe:expert-outcome:1.0",
		"urn:pi:hmoe:expert-outcome:1.1",
	]);
});

it("restores only complete expert leases before counting capacity and advancing fencing tokens", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-expert-leases-"));
	try {
		const path = join(dir, "leases.json");
		const limits = { maxSlotsPerExpert: 1 };
		const binding: ExpertBinding = {
			schema_version: "1.0",
			selection_id: "selection",
			request_id: "request",
			expert_id: "expert",
			provider: "fixture",
			model_id: "model",
			thinking_level: "off",
			selection_trace_id: "trace",
		};
		const original = new ExpertCapacityService(limits, path);
		const first = await original.reserve([binding], { task_id: "first" });
		writeFileSync(
			path,
			JSON.stringify([
				...first,
				{ lease_id: "incomplete", fencing_token: 999, expires_at: new Date(Date.now() + 600000).toISOString() },
			]),
		);
		const restored = new ExpertCapacityService(limits, path);
		expect(restored.getAllActiveLeases()).toEqual(first);
		await expect(restored.reserve([binding], { task_id: "full" })).rejects.toBeInstanceOf(CapacityExhaustedError);
		restored.release(first);
		const second = await restored.reserve([binding], { task_id: "second" });
		expect(second[0]?.fencing_token).toBe(first[0]!.fencing_token + 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("ranks shared model IDs by provider evidence and the selected expert's own work history", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-expert-evidence-"));
	const adaptationStore = new ModelAdaptationStore(join(dir, "adaptation.json"));
	try {
		const model = new ScriptedProvider().model("shared");
		const models = ["first", "second"].map((provider) => ({ ...model, provider }));
		const at = new Date().toISOString();
		adaptationStore.setToolProbe("shared", { version: 1, status: "native", probedAt: at });
		adaptationStore.setToolProbe("first/shared", { version: 1, status: "none", probedAt: at });
		adaptationStore.setCapabilityTier("first/shared", { tier: "strong", reason: "runaway_stop", at });
		adaptationStore.setCapabilityTier("second/shared", {
			tier: "strong",
			reason: "expired",
			at: new Date(0).toISOString(),
		});
		const outcomes = new ExpertOutcomeStore();
		const { expertService } = ExpertSelectionService.assemble(
			{ getCandidateModels: () => models, adaptationStore },
			undefined,
			outcomes,
		);
		const request = buildWorkerCapabilityRequest({ role: "implementer" });
		const initial = await expertService.plan(request);
		expect(initial.primary.provider).toBe("second");
		expect(initial.trace.candidates).toMatchObject([
			{ provider: "first", features: { toolReliability: 0.2, capabilityFit: 0.8 } },
			{ provider: "second", features: { toolReliability: 0.9, capabilityFit: 1 } },
		]);
		await new ExpertOutcomeRecorder(outcomes).record({ binding: initial.primary, request, verifierRejected: true });
		const retry = await expertService.plan(request);
		expect(retry.primary.provider).toBe("first");
		expect(retry.trace.candidates).toMatchObject([
			{ provider: "first", features: { taskOutcomeFitness: 0.5 } },
			{ provider: "second", features: { taskOutcomeFitness: 0, verifierRejectionPenalty: 0.1 } },
		]);
		expect((await expertService.plan({ ...request, work_class: "review" })).primary.provider).toBe("second");
	} finally {
		adaptationStore.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("honors a supplied role pin within the allowed pool and leaves other roles unpinned", async () => {
	const model = new ScriptedProvider().model("shared");
	const models = ["first", "second"].map((provider) => ({ ...model, provider, reasoning: true }));
	const pin = { provider: "second", modelId: model.id, thinkingLevel: "low" };
	const deps = {
		getCandidateModels: () => models,
		modelPinPolicy: compileWorkerModelPinPolicy({ global: { roles: { implementer: pin } } }),
	};
	const { expertService } = ExpertSelectionService.assemble(deps, () => ({ evaluateRouteChoice: async () => ({}) }));
	const request = buildWorkerCapabilityRequest({ role: "implementer" });
	expect(await expertService.plan(request)).toMatchObject({
		primary: { provider: "second", thinking_level: "low" },
		ownerPinApplied: true,
		trace: { owner_pin_applied: true },
	});
	await expect(expertService.plan({ ...request, allowed_model_refs: ["first/shared"] })).rejects.toThrow(
		"owner_pin_mismatch",
	);
	const invalid = ExpertSelectionService.assemble({
		...deps,
		modelPinPolicy: compileWorkerModelPinPolicy({ global: { default: { ...pin, thinkingLevel: "invalid" } } }),
	});
	await expect(invalid.expertService.plan(request)).rejects.toThrow("worker_model_pins_invalid");
	const unjudged = ExpertSelectionService.assemble(deps).expertService;
	expect(await unjudged.plan({ ...request, worker_role: "explorer" })).toMatchObject({
		primary: { provider: "first" },
		ownerPinApplied: false,
	});
});

it("filters expert outcomes by their recorded worker role before applying the result limit", async () => {
	const store = new ExpertOutcomeStore();
	const input = {
		expert_id: "expert",
		request_digest: "request",
		task_id: "task",
		work_class: "review",
		success_class: "accepted" as const,
		failure_cause: null,
	};
	const reviewer = await store.record({ ...input, role: "reviewer" });
	const implementer = await store.record({ ...input, role: "implementer" });
	expect(await store.getOutcomes({ role: "reviewer", limit: 1 })).toEqual([reviewer]);
	expect(await store.getOutcomes({ role: "implementer" })).toEqual([implementer]);
	expect(await store.getOutcomes({ role: "absent" })).toEqual([]);
	expect(await store.getOutcomes()).toEqual([reviewer, implementer]);
});

it("skips E14 and E15 for non-model blockers and asks the owner at E18", () => {
	const base: LadderFacts = {
		scope: "lane",
		nodeId: "task",
		status: "blocked",
		blocker: "worker_reported_blocker",
		coverage: {
			required: ["r1"],
			covered: [],
			uncovered: [{ id: "r1", reason: "not_met" }],
		},
		writeCapable: false,
		modelRef: "harness/primary",
		thinking: "low",
		thinkingLevels: { supportedLevels: ["low", "high"] },
		modelBound: false,
		candidates: [{ modelRef: "harness/fallback" }],
		triedModelRefs: [],
		escalations: [],
		settings: { enabled: true, maxRungs: 2 },
		executor: true,
		hostCheckable: [],
		budgetLeft: true,
	};
	for (const blocker of [
		"worker_reported_blocker",
		"external_unavailable",
		"result_unverifiable",
		"unclassified",
	] as const) {
		const decision = decideNextAction({ ...base, blocker });
		expect(decision.nextAction.kind).toBe("ask_owner");
		expect(decision.exit).toBe("E18");
		expect(decision.trace).toEqual(expect.arrayContaining(["E14:non_model_blocker", "E15:non_model_blocker", "E18"]));
	}
});
