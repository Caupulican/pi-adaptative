import { afterEach, describe, expect, it, vi } from "vitest";
import { BotDaemonKeeper, type BotDaemonKeeperPorts } from "../src/core/delegation/bot-daemon-keeper.ts";
import { launchDetachedBotDaemon } from "../src/core/delegation/bot-daemon-launch.ts";
import { DAEMON_STALE_MS, OWN_DAEMON_BUILD } from "../src/core/delegation/bot-team-routine-helpers.ts";
import type { PersistentBotTeamStore } from "../src/core/delegation/persistent-bot-team-store.ts";
import type { AwayService } from "../src/core/routines/away-service.ts";
import type { SettingsManager } from "../src/core/settings/settings-manager.ts";

vi.mock("../src/core/delegation/bot-daemon-launch.ts", () => ({ launchDetachedBotDaemon: vi.fn() }));
vi.mock("../src/core/remote/registry.ts", () => ({ readHubConfig: () => undefined }));
vi.mock("../src/kernel/boundary-ports.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/kernel/boundary-ports.ts")>()),
	getSessionRole: () => "main",
}));

afterEach(() => {
	vi.useRealTimers();
	vi.resetAllMocks();
});

function fixture(enabled: boolean) {
	let owed = 0;
	let running = true;
	const reconcile = vi.fn();
	const settings = {
		getGlobalSettings: () => ({ routines: { away: { enabled } } }),
		getRoutineAwaySettings: () => ({ enabled }),
		getAwayChannelPolicies: () => new Map(),
	} as unknown as SettingsManager;
	const store = {
		getRoutineRevision: () => 0,
		getAgentDir: () => "/agent",
		getDaemonStatus: () => ({
			running,
			build: OWN_DAEMON_BUILD,
			lastHeartbeatAt: Date.now(),
			activeRoutines: 0,
		}),
		daemonLeaseBelongsTo: () => false,
	} as unknown as PersistentBotTeamStore;
	const ports: BotDaemonKeeperPorts = {
		builtStore: () => store,
		store: () => store,
		settings: () => settings,
		clock: () => ({
			now: () => Date.now(),
			setTimeout: (callback, delay) => setTimeout(callback, delay),
			clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
		}),
		cwd: () => "/project",
		isDisposed: () => false,
		keepsDaemon: () => true,
		channelsHostedByDaemon: () => false,
		ownsHostDuties: () => true,
		awayService: () => ({ reconcile }) as unknown as AwayService,
		botsOwed: () => owed,
		warn: vi.fn(),
	};
	vi.mocked(launchDetachedBotDaemon).mockImplementation(() => {
		running = true;
		return { started: true, held: false, token: "new-lease", detail: "started" } as ReturnType<
			typeof launchDetachedBotDaemon
		>;
	});
	return {
		keeper: new BotDaemonKeeper(ports),
		reconcile,
		setOwed: (count: number) => {
			owed = count;
		},
		setRunning: (value: boolean) => {
			running = value;
		},
	};
}

describe("bot daemon keeper", () => {
	it("rediscovers bot demand after a daemon dies without a host event or roster", () => {
		vi.useFakeTimers();
		const f = fixture(true);
		f.keeper.ensure(); // The daemon owns the bot, so no bot is counted as unhosted.
		vi.advanceTimersByTime(DAEMON_STALE_MS);
		expect(launchDetachedBotDaemon).not.toHaveBeenCalled();
		f.setRunning(false);
		f.setOwed(1);
		vi.advanceTimersByTime(DAEMON_STALE_MS);
		expect(launchDetachedBotDaemon).toHaveBeenCalledTimes(1);
		expect(f.reconcile).toHaveBeenLastCalledWith(1);
		f.setOwed(0); // The replacement took the bot; no second daemon is launched.
		vi.advanceTimersByTime(2 * DAEMON_STALE_MS);
		expect(launchDetachedBotDaemon).toHaveBeenCalledTimes(1);
		f.keeper.stopRecheck();
	});

	it("does not supervise bot-only demand while away work is disabled", () => {
		vi.useFakeTimers();
		const f = fixture(false);
		f.setRunning(false);
		f.setOwed(1);
		f.keeper.ensure();
		vi.advanceTimersByTime(2 * DAEMON_STALE_MS);
		expect(launchDetachedBotDaemon).not.toHaveBeenCalled();
		expect(f.reconcile).toHaveBeenLastCalledWith(0);
		f.keeper.stopRecheck();
	});

	it("reconciles bot-only demand when the last host detaches", () => {
		vi.useFakeTimers();
		const f = fixture(true);
		f.setRunning(false);
		f.setOwed(1);
		f.keeper.botsLetGo(true);
		expect(launchDetachedBotDaemon).toHaveBeenCalledTimes(1);
		expect(f.reconcile).toHaveBeenCalledWith(1);
		f.keeper.stopRecheck();
	});

	it("reconciles bot-only demand when another host releases the bot", async () => {
		vi.useFakeTimers();
		const f = fixture(true);
		f.setRunning(false);
		f.setOwed(1);
		f.keeper.botsLetGo(false);
		f.keeper.botsLetGo(false);
		expect(launchDetachedBotDaemon).not.toHaveBeenCalled();
		await Promise.resolve();
		expect(launchDetachedBotDaemon).toHaveBeenCalledTimes(1);
		expect(f.reconcile).toHaveBeenCalledWith(1);
		f.keeper.stopRecheck();
	});
});
