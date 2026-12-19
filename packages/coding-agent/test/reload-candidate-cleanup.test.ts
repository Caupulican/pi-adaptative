import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { getPendingReloadBlockers, getReloadCoordinationDir } from "../src/core/util/reload-blockers.ts";
import { createEventBus } from "../src/kernel/event-bus.ts";

it("disposes an unpublished reload candidate while the last good extension remains live", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-reload-generation-"));
	const eventBus = createEventBus();
	const events: number[] = [];
	const disposals: number[] = [];
	let generation = 0;
	const loader = new DefaultResourceLoader({
		cwd: root,
		agentDir: root,
		eventBus,
		settingsManager: SettingsManager.inMemory({}),
		noExtensions: true,
		noContextFiles: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		installMissingPackages: false,
		extensionFactories: [
			(pi) => {
				const current = ++generation;
				pi.events.on("fixture:reload", () => {
					events.push(current);
				});
				pi.onDispose(() => {
					disposals.push(current);
				});
			},
			() => {
				if (generation === 2) throw new Error("candidate failed");
			},
		],
	});
	try {
		await loader.reload({ failOnExtensionErrors: true });
		const accepted = loader.getExtensions();
		await expect(loader.reload({ failOnExtensionErrors: true })).rejects.toThrow("candidate failed");
		expect(loader.getExtensions()).toBe(accepted);
		eventBus.emit("fixture:reload", null);
		expect(events).toEqual([1]);
		expect(disposals).toEqual([2]);
	} finally {
		await loader.dispose();
		rmSync(root, { force: true, recursive: true });
	}
});

it("counts a live peer once across registries and keeps active and coordinator expiry separate", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-reload-blockers-"));
	try {
		const dir = getReloadCoordinationDir(agentDir);
		const peer = { pid: 11, active: true, updatedAt: 90, sessionId: "peer" };
		const excluded = {
			self: { ...peer, pid: 99 },
			learn: { ...peer, sessionId: "auto-learn-work" },
			dead: { ...peer, pid: 12 },
		};
		writeFileSync(
			join(dir, "active-turns.json"),
			JSON.stringify({ sessions: { peer, ...excluded, old: { ...peer, updatedAt: 89 } } }),
		);
		writeFileSync(
			join(dir, "auto-reload-state.json"),
			JSON.stringify({
				changes: {
					stale: { firstSeenAt: 79, reason: "stale", sessions: { other: peer } },
					fresh: {
						firstSeenAt: 80,
						reason: "reload",
						sessions: { peer, ...excluded, done: { ...peer, reloadedAt: 0 }, idle: { pid: 11, active: false } },
					},
				},
			}),
		);
		const result = getPendingReloadBlockers({
			agentDir,
			now: 100,
			activeTurnTtlMs: 10,
			coordinatorTtlMs: 20,
			ownPid: 99,
			isProcessAlive: (pid) => pid !== 12,
		});
		expect(result.reason).toBe("reload");
		expect(result.blockers.map(({ key, source }) => [key, source])).toEqual([
			["idle", "coordinator"],
			["peer", "active-turn"],
		]);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});
