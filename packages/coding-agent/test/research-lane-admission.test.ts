import { expect, it, vi } from "vitest";
import { LaneTracker } from "../src/core/autonomy/lane-tracker.ts";
import type { LaneModelResolver } from "../src/core/research/lane-model-resolver.ts";
import {
	ResearchLaneController,
	type ResearchLaneControllerDeps,
} from "../src/core/research/research-lane-controller.ts";
import { runtimeGenerationAdmission } from "../src/core/util/runtime-generation-admission.ts";

it.each(["research_lane_disabled", "autonomy_mode_off"])(
	"rechecks %s after an idle run waits for replacement but leaves manual research available",
	async (skipReason) => {
		const agentDir = `research-admission-${skipReason}`;
		const runtime = runtimeGenerationAdmission(agentDir);
		const settings = { enabled: true, idleDelayMs: 10, maxRunsPerSession: 1 };
		let mode = "full";
		const deps = {
			standing: { runsResearchLane: true },
			isDisposed: () => false,
			getAgentDir: () => agentDir,
			getSessionManager: () => ({ getEntries: () => [] }),
			getSettingsManager: () => ({
				getResearchLaneSettings: () => settings,
				getAutonomySettings: () => ({ mode }),
			}),
			getGoalStateSnapshot: () => ({ status: "active", goalId: "g", requirements: [{ id: "r", status: "open" }] }),
			getEvidenceBundleSnapshot: () => undefined,
		};
		const resolveShipment = vi
			.fn()
			.mockReturnValueOnce({ ok: true, model: {} })
			.mockReturnValue({ ok: false, skipReason: "no_research_model" });
		const models = { resolveShipment, capabilityProfile: () => ({ backgroundLanesEnabled: true }) };
		const controller = new ResearchLaneController(
			deps as unknown as ResearchLaneControllerDeps,
			new LaneTracker(),
			models as unknown as LaneModelResolver,
		);
		const run = vi.spyOn(controller, "runOnce");
		const admit = vi.spyOn(runtime, "admitWork");
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const writer = runtime.tryBeginMutation({ action: "reload" });
		try {
			controller.scheduleFromIdle();
			vi.advanceTimersByTime(10);
			expect(admit).toHaveBeenCalledOnce();
			if (skipReason === "research_lane_disabled") settings.enabled = false;
			else mode = "off";
			writer.release();
			await expect(run.mock.results[0]?.value).resolves.toEqual({ started: false, skipReason });
			expect(resolveShipment).toHaveBeenCalledOnce();
			await expect(controller.runOnce()).resolves.toEqual({ started: false, skipReason: "no_research_model" });
			expect(resolveShipment).toHaveBeenCalledTimes(2);
		} finally {
			controller.abort();
			if (runtime.isReplacing) writer.release();
			admit.mockRestore();
			run.mockRestore();
			vi.useRealTimers();
		}
	},
);
