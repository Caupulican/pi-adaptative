import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
	getSelfLaunchTarget,
	normalizeSelfLaunchTarget,
	type StableSelfLaunchTarget,
} from "../core/process-matrix/self-launch-target.ts";
import { type RuntimeChild, RuntimeSupervisor } from "../core/runtime-supervisor.ts";
import { pruneInactiveRuntimeGenerations } from "../core/storage/agent-disk-retention.ts";
import { getAgentDir, getPackageDir, isBunBinary } from "../core/storage/runtime-config.ts";
import { printTimings, time } from "../core/timings.ts";
import { writeFileAtomicSync } from "../core/util/atomic-file.ts";
import { RUNTIME_SUPERVISOR_ENV } from "../kernel/harness-environment.ts";
import { acquireWorkRun, getWorkTenantDir } from "../utils/work-directory.ts";
import { RuntimeArtifactStore, type RuntimeOrigin } from "./runtime-artifact-store.ts";
import { getRuntimeChildChannel } from "./runtime-channel.ts";
import { launchRuntimeChild } from "./runtime-child-process.ts";
import { createStandaloneRuntimeOrigin } from "./runtime-origin.ts";

/** The parent never opens a session file or reads the terminal. Each child owns both exclusively. */
export async function superviseInteractiveRuntime(args: readonly string[]): Promise<boolean> {
	if (getRuntimeChildChannel()) return false;
	const target = getSelfLaunchTarget();
	if (!target) throw new Error("Cannot capture this runtime's launch target.");
	if (/--(?:require|import|loader)\b/.test(process.env.NODE_OPTIONS ?? ""))
		throw new Error("Runtime supervision requires loader paths in argv, not external NODE_OPTIONS loaders.");
	const packageDir = getPackageDir();
	const source = !isBunBinary && existsSync(join(packageDir, "src", "cli.ts"));
	const root = source ? resolve(packageDir, "..", "..") : packageDir;
	const entries = source
		? [
				"node_modules",
				// node_modules links the vendored dependency forks (source-map-js, magicast, braces) into vendor/.
				"vendor",
				"package.json",
				"tsconfig.json",
				"tsconfig.base.json",
				...["agent", "ai", "coding-agent", "tui"].flatMap((name) =>
					[
						"src",
						"dist",
						"node_modules",
						"package.json",
						"docs",
						"examples",
						"scripts",
						"README.md",
						"CHANGELOG.md",
					].map((entry) => `packages/${name}/${entry}`),
				),
			]
		: [];
	const origin: RuntimeOrigin = { root, entries: entries.filter((entry) => existsSync(join(root, entry))), target };
	const installed = source ? undefined : await createStandaloneRuntimeOrigin(packageDir, target);
	const originalRoot = installed ? await realpath(packageDir) : undefined;
	// Managed releases under <installRoot>/releases/vX.Y.Z are immutable, so boot directly from them
	// as a non-owned knownGood artifact without copying/hardlinking files at startup.
	const managed =
		installed !== undefined &&
		originalRoot !== undefined &&
		installed.origin !== originalRoot &&
		basename(dirname(originalRoot)) === "releases" &&
		installed.origin === dirname(dirname(originalRoot));
	const external =
		managed && originalRoot !== undefined
			? {
					artifact: originalRoot,
					target: {
						executable: join(originalRoot, basename(target.executable)),
						argsPrefix: [...target.argsPrefix],
					},
				}
			: undefined;
	const stableLaunch = source ? normalizeSelfLaunchTarget(target, root) : installed?.stableTarget;
	const stableTarget: StableSelfLaunchTarget | null = stableLaunch
		? {
				...stableLaunch,
				environment: {
					PI_PACKAGE_DIR: source ? packageDir : "",
					TSX_TSCONFIG_PATH: source ? join(root, "tsconfig.json") : "",
				},
			}
		: null;
	const agentDir = getAgentDir();
	const lease = acquireWorkRun({ agentDir, category: "runtime", tenant: "generations", retention: false });
	const store = new RuntimeArtifactStore(
		installed?.capture ?? origin,
		lease.path,
		getWorkTenantDir(agentDir, "runtime", "pool"),
	);
	let supervisor: RuntimeSupervisor | undefined;
	const stopping = () => supervisor?.stop();
	try {
		const initial = external ? external.artifact : await store.capture();
		time(external ? "supervisor direct managed boot" : "supervisor runtime capture");
		printTimings();
		supervisor = new RuntimeSupervisor({
			capture: () => store.capture(),
			retire: (artifact) =>
				external && artifact === external.artifact ? Promise.resolve() : store.retire(artifact),
			record: (record) =>
				writeFileAtomicSync(join(lease.path, "handoff.json"), JSON.stringify(record), { mode: 0o600 }),
			watch: (milliseconds, expired) => {
				const timer = setTimeout(expired, milliseconds);
				return () => clearTimeout(timer);
			},
			report: (message) => process.stderr.write(`${message}\n`),
			launch: (artifact, handoff): RuntimeChild => {
				const launch =
					external && artifact === external.artifact
						? { executable: external.target.executable, argsPrefix: [...external.target.argsPrefix] }
						: store.target(artifact);
				const env: NodeJS.ProcessEnv = {
					...process.env,
					PI_PACKAGE_DIR: source ? join(artifact, "packages", "coding-agent") : artifact,
					[RUNTIME_SUPERVISOR_ENV]: JSON.stringify({
						parentPid: process.pid,
						origin: installed?.origin ?? root,
						stableTarget,
						handoff,
					}),
				};
				if (source) env.TSX_TSCONFIG_PATH = join(artifact, "tsconfig.json");
				return launchRuntimeChild(launch, args, { cwd: process.cwd(), env });
			},
		});
		process.once("SIGTERM", stopping);
		// Inherited terminal children receive the terminal's SIGINT themselves. Do not turn Escape/
		// Ctrl+C cancellation into a parent-driven teardown while the child is still flushing state.
		const ignoreTerminalInterrupt = () => {};
		process.on("SIGINT", ignoreTerminalInterrupt);
		const runPromise = supervisor.run(initial);
		const pruneTimer = setImmediate(() => {
			try {
				pruneInactiveRuntimeGenerations(agentDir, { maxRuns: 0 });
			} catch {
				// Best-effort retention after child spawn; never abort an active session.
			}
		});
		pruneTimer.unref?.();
		try {
			process.exitCode = await runPromise;
		} finally {
			clearImmediate(pruneTimer);
			process.off("SIGINT", ignoreTerminalInterrupt);
		}
		return true;
	} finally {
		process.off("SIGTERM", stopping);
		try {
			await store.settle();
		} finally {
			lease.release();
		}
	}
}
