import { expect, it } from "vitest";
import { mergeWorkerDelegationLayers, normalizeWorkerDelegationLayer } from "../src/core/settings/settings-rules.ts";
import {
	resolveWorkerAccountRouting,
	resolveWorkerDelegationSettings,
} from "../src/core/settings/worker-delegation-settings.ts";

it("drops malformed worker overrides before merging, preserving limits, opt-outs and explicit empty routes", () => {
	const workerDelegation = mergeWorkerDelegationLayers(
		{
			enabled: false,
			writeEnabled: false,
			reportHandshake: false,
			maxUsd: 0.25,
			maxWallClockMs: 75,
			haltReportDeadlineMs: 5,
			routeProviders: ["global"],
			routeProvidersByRole: { verifier: ["  a/b  "] },
		},
		{
			enabled: 1,
			writeEnabled: "yes",
			maxUsd: Infinity,
			maxWallClockMs: 1.2,
			haltReportDeadlineMs: 0,
			orchestrationProfile: "  batch  ",
			routeProviders: [],
			routeProvidersByRole: { verifier: [], explorer: [" "] },
		},
	);
	expect(resolveWorkerDelegationSettings({ workerDelegation })).toEqual({
		enabled: false,
		writeEnabled: false,
		reportHandshake: false,
		maxUsd: 0.25,
		maxWallClockMs: 75,
		haltReportDeadlineMs: 5,
		orchestrationProfile: "batch",
	});
	expect(resolveWorkerAccountRouting({ workerDelegation })).toMatchObject({
		routeProviders: [],
		routeProvidersByRole: { verifier: ["a/b"] },
	});
});

it("applies the same candidate bounds globally and per role and reads a supplied limit only once", () => {
	const diagnostics: string[] = [];
	const tooLong = ["x".repeat(201)];
	let reads = 0;
	const layer = normalizeWorkerDelegationLayer(
		{
			get maxUsd() {
				return ++reads === 1 ? 0.5 : -1;
			},
			routeProviders: tooLong,
			routeProvidersByRole: { verifier: tooLong },
		},
		(message) => diagnostics.push(message),
	);
	expect(layer).toEqual({ maxUsd: 0.5 });
	expect(reads).toBe(1);
	expect(diagnostics.map((message) => message.split(" ")[0])).toEqual([
		"workerDelegation.routeProviders",
		"workerDelegation.routeProvidersByRole",
	]);
});
