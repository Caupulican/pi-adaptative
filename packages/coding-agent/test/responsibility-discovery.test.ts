import { expect, it, vi } from "vitest";
import {
	CANDIDATE_LIMIT,
	type CandidateDiscoveryDeps,
	CandidateDiscoveryService,
	ResponsibilityRegistry,
	SemanticResponsibilityController,
	WaiverStore,
} from "../src/core/dedup/index.ts";
import { SystemOneSteeringPlane } from "../src/core/steering/system-one-steering-plane.ts";
import type { SteeringCertificate } from "../src/core/steering/types.ts";

const scope = { objectiveId: "objective", taskId: "worker" };
const proposed = { statement: "Match the cache refresh policy with earlier owners", targetLocation: "planned.ts" };
const existing = {
	schema_version: "1.0",
	responsibility_id: "search_shared.ts_1",
	statement: "Independent owner",
	owner_locations: ["actual.ts"],
	source_revision: "rev",
	evidence_refs: [],
	status: "active",
} as const;

function fixture(providers: Omit<CandidateDiscoveryDeps, "registry"> = {}, choice = "unique") {
	const registry = new ResponsibilityRegistry();
	const discovery = new CandidateDiscoveryService({ registry, ...providers });
	const steering = new SystemOneSteeringPlane();
	const ref = { id: "fixture", version: "1", digest: "fixture" };
	const ask = vi.spyOn(steering, "requireCertificate").mockImplementation(
		async (id): Promise<SteeringCertificate> => ({
			schema_version: "1.0",
			certificate_id: id,
			objective_id: scope.objectiveId,
			checkpoint_id: id,
			state_digest: "fixture",
			evidence_revision: 1,
			policy: ref,
			question_pack: ref,
			engine: { provider: "fixture", model: "fixture" },
			directive: "continue",
			created_at: new Date(0).toISOString(),
			answers: { recommended_disposition: { choice }, duplicate_responsibility_introduced: false },
		}),
	);
	const askCerts = vi.spyOn(steering, "requireCertificates").mockImplementation(
		async (checkpoints): Promise<PromiseSettledResult<SteeringCertificate>[]> =>
			checkpoints.map((id) => ({
				status: "fulfilled" as const,
				value: {
					schema_version: "1.0",
					certificate_id: id,
					objective_id: scope.objectiveId,
					checkpoint_id: id,
					state_digest: "fixture",
					evidence_revision: 1,
					policy: ref,
					question_pack: ref,
					engine: { provider: "fixture", model: "fixture" },
					directive: "continue",
					created_at: new Date(0).toISOString(),
					answers: { recommended_disposition: { choice }, duplicate_responsibility_introduced: false },
				},
			})),
	);
	const controller = new SemanticResponsibilityController({
		registry,
		discovery,
		steering,
		waivers: new WaiverStore(),
	});
	return { controller, registry, discovery, ask, askCerts };
}

it("preserves provider order, compact keys, bounded symbols and partial hits under the candidate cap", async () => {
	const searchKeywords = vi.fn(async (_keywords: readonly string[]) => [
		{ file: "shared.ts", line: 1, snippet: "collision" },
		{ file: "a", line: 2, snippet: "first" },
		{ file: "a", line: 2, snippet: "second" },
	]);
	const findReferences = vi.fn(async (symbol: string) => {
		if (symbol === "cache") throw new Error("partial");
		return [{ file: "b", line: 3 }];
	});
	const { controller, registry, discovery } = fixture({
		codeSearcher: { searchKeywords },
		cloneChecker: { findClones: async () => [{ targetFile: "c", similarity: 0.95 }] },
		symbolGraph: { findReferences },
		astAnalyzer: { findStructuralMatches: async () => [{ file: "d", matchType: "block" }] },
		semanticIndex: {
			searchSemantic: async () =>
				Array.from({ length: 20 }, (_, i) => ({ id: String(i), text: "related", score: 0.5 })),
		},
	});
	registry.register(existing);
	const results = await discovery.findCandidates({ ...proposed, targetLocation: "actual.ts" });
	expect(controller.discoveryMethods).toEqual([
		"responsibility_registry",
		"repo_search",
		"textual_clone",
		"symbol_graph",
		"structural_ast",
		"semantic_index",
	]);
	expect(searchKeywords).toHaveBeenCalledWith(["match", "cache", "refresh", "policy"]);
	expect(findReferences.mock.calls).toEqual([["match"], ["cache"]]);
	expect(results.coverage).toEqual({
		attemptedMethods: controller.discoveryMethods,
		succeededMethods: controller.discoveryMethods.filter((method) => method !== "symbol_graph"),
		failures: [{ method: "symbol_graph", error: "partial" }],
		candidateCount: CANDIDATE_LIMIT,
		coverageClass: "degraded",
	});
	expect(results).toHaveLength(CANDIDATE_LIMIT);
	expect(results.slice(0, 6).map((candidate) => candidate.compact)).toEqual([
		{
			id: existing.responsibility_id,
			statement: existing.statement,
			locations: existing.owner_locations,
			source_revision: "rev",
		},
		{ id: "clone_c", targetFile: "c", similarity: 0.95 },
		{ id: "ast_d", file: "d", matchType: "block" },
		{ id: "search_a_2", file: "a", line: 2, snippet: "first" },
		{ id: "sym_b_3", file: "b", line: 3, symbol: "match" },
		{ id: "sem_0", text: "related", score: 0.5 },
	]);
});

it("keeps installed search methods separate from attempts when no symbols qualify", async () => {
	const { controller, discovery } = fixture({ codeSearcher: { searchKeywords: async () => [] } });
	expect(controller.discoveryMethods).toEqual(["responsibility_registry", "repo_search"]);
	expect((await discovery.findCandidates({ ...proposed, statement: "the and" })).coverage).toMatchObject({
		attemptedMethods: ["responsibility_registry"],
		coverageClass: "degraded",
	});
	expect((await discovery.findCandidates(proposed)).coverage.coverageClass).toBe("full");
});

it("reports registry-only coverage on each judgment and looks up the actual mutated file", async () => {
	const { controller, registry, ask, askCerts } = fixture();
	registry.register(existing);
	expect(controller.discoveryMethods).toEqual(["responsibility_registry"]);
	const verdict = await controller.postMutation({ ...scope, responsibility: proposed, mutatedFile: "actual.ts" });
	expect(verdict.reason).toContain("limited discovery coverage");
	expect(verdict.duplicateResponsibilityId).toBe(existing.responsibility_id);
	await controller.preImplementation({ ...scope, proposed });
	expect(ask.mock.calls.map(([checkpoint]) => checkpoint)).toEqual(["JEV-043"]);
	expect(askCerts.mock.calls.map(([checkpoints]) => checkpoints)).toEqual([["JEV-041", "JEV-042"]]);
	for (const [, state] of [...ask.mock.calls, ...askCerts.mock.calls])
		expect(state).toMatchObject({
			coverage: { coverageClass: "degraded", succeededMethods: ["responsibility_registry"] },
		});
	expect(ask.mock.calls[0]?.[1]).toMatchObject({
		responsibility: proposed,
		mutatedFile: "actual.ts",
		coverage: { candidateCount: 1 },
	});
	expect(askCerts.mock.calls[0]?.[1]).toMatchObject({ candidates: [], coverage: { candidateCount: 0 } });
});

it("refuses both checks before requesting a certificate if every discovery source failed", async () => {
	const { controller, registry, ask } = fixture();
	vi.spyOn(registry, "findCandidates").mockImplementation(() => {
		throw new Error("unavailable");
	});
	await expect(controller.preImplementation({ ...scope, proposed })).rejects.toMatchObject({
		checkpointId: "JEV-041",
	});
	await expect(
		controller.postMutation({ ...scope, responsibility: proposed, mutatedFile: "actual.ts" }),
	).rejects.toMatchObject({ checkpointId: "JEV-043" });
	expect(ask).not.toHaveBeenCalled();
	expect(registry.listActive()).toEqual([]);
});

it.each(["unknown", "constructor", "__proto__"])(
	"never turns an unknown disposition %s into a new owner",
	async (choice) => {
		const { controller, registry } = fixture({}, choice);
		await expect(controller.preImplementation({ ...scope, proposed })).rejects.toMatchObject({
			checkpointId: "JEV-042",
		});
		expect(registry.listActive()).toEqual([]);
	},
);
