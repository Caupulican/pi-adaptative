import "./setup-tool-catalog.ts";
import { expect, it } from "vitest";
import {
	resolveActivatableKind,
	UnsupportedCapabilityKindError,
} from "../src/core/adaptive/adaptive-capability-controller.ts";
import { createTestAdaptiveRuntimeStack } from "../src/core/adaptive/adaptive-runtime-factory.ts";
import { AdaptiveRuntimeReadiness } from "../src/core/adaptive/adaptive-runtime-readiness.ts";
import {
	resolveCapabilityKindSupport,
	supportedCapabilityKinds,
} from "../src/core/adaptive/capability-kind-support.ts";
import { validateTypeSafeInput } from "../src/core/review/typesafe-contract.ts";
import { compileDecisionProgramForCheckpoint } from "../src/core/steering/programs.ts";
import { SystemOneSteeringPlane } from "../src/core/steering/system-one-steering-plane.ts";

it("reports only bound discovery sources and blocks runtime patches without a transactional adapter", () => {
	const { adaptiveCapabilities, readiness } = createTestAdaptiveRuntimeStack();
	const status = readiness.getStatus();
	expect(status.responsibilityDiscoveryMethods).toEqual(["responsibility_registry"]);
	expect(status.capabilityKindSupport.find(({ kind }) => kind === "runtime_patch")).toMatchObject({
		available: false,
		owner: null,
		activationMode: "unsupported",
	});
	expect(() => resolveActivatableKind("runtime_patch", adaptiveCapabilities.kindSupport)).toThrow(
		UnsupportedCapabilityKindError,
	);
});

it.each([
	["JEV-008", "which_candidate", "gap_remains"],
	["JEV-032", "best_candidate", "new_specialist_required"],
])("%s asks for a ranking only when candidates exist", (checkpoint, ranking, gate) => {
	const compile = (...ids: string[]) =>
		compileDecisionProgramForCheckpoint(checkpoint, { candidates: ids.map((id) => ({ id })) }).decisions;
	expect(compile().map((decision) => decision.id)).toEqual([gate]);
	for (const ids of [["first"], ["first", "second"]]) {
		const decisions = compile(...ids);
		expect(decisions.map((decision) => decision.id)).toEqual([...ids.map((id) => `fits::${id}`), ranking, gate]);
		const choice = decisions.find((decision) => decision.kind === "choice");
		expect(Object.keys(choice?.options ?? {})).toEqual(["first", ids[1] ?? "none"]);
	}
	expect(() => compile("none")).toThrow(/candidate ID/);
});

it("offers only live capability kinds at JEV-010 and refuses an empty choice", () => {
	const choices = (suggestedLevels: unknown) => {
		const [choice, risk] = compileDecisionProgramForCheckpoint("JEV-010", { suggestedLevels }).decisions;
		expect(risk?.id).toBe("risk_acceptable");
		if (choice?.kind !== "choice") throw new Error("Missing adaptation choice");
		return choice.options;
	};
	const single = choices([...supportedCapabilityKinds(resolveCapabilityKindSupport()), "__proto__", "constructor", 3]);
	expect(Object.keys(single)).toEqual(["ephemeral_script", "none"]);
	expect(single.constructor).toBeUndefined();
	const enabled = resolveCapabilityKindSupport({ projectInstructionsEnabled: true, transactionalPatches: true });
	expect(Object.keys(choices(supportedCapabilityKinds(enabled)))).toEqual([
		"ephemeral_script",
		"extension",
		"runtime_patch",
	]);
	for (const levels of [undefined, [], "extension", ["extension_or_tool"]]) {
		expect(() => choices(levels)).toThrow(/No supported adaptation class/);
	}
});

it("blocks synthesis when the only live kind is inadequate even if risk is acceptable", async () => {
	const plane = new SystemOneSteeringPlane({
		adapter: {
			async evaluate(request) {
				validateTypeSafeInput("evaluation", request);
				return {
					model: request.model ?? "fixture",
					latency_ms: 1,
					answers: {
						adaptation_class: {
							type: "choice",
							choice: "none",
							confidence: 0.99,
							probabilities: { ephemeral_script: 0.01, none: 0.99 },
						},
						risk_acceptable: { type: "noul", noul: 0.99 },
					},
				};
			},
		},
	});
	const state = { suggestedLevels: ["ephemeral_script"] };
	expect((await plane.evaluate("JEV-010", state)).directive.action).toBe("replan");
	await expect(plane.requireCertificate("JEV-010", state)).rejects.toMatchObject({
		outcome: "block",
		failedPredicates: ["adaptation_class"],
	});
});

it("rejects incomplete production ports and reports no discovery without its owner", () => {
	const status = new AdaptiveRuntimeReadiness({
		provenance: "production-live",
		capabilityBuilder: { isDummy: true },
		mechanicalVerifier: { verifyCandidate() {}, verifyActivation() {} },
	}).getStatus();
	expect(status.ready).toBe(false);
	expect(status.responsibilityDiscoveryMethods).toEqual([]);
	expect(status.issues).toEqual(
		expect.arrayContaining([
			expect.stringContaining("workerDispatcher is not wired"),
			expect.stringMatching(/capabilityBuilder .*dummy/),
			expect.stringContaining("mechanicalVerifier lacks runTaskSpecificProof"),
		]),
	);
});
