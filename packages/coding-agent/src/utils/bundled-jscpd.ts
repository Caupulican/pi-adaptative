import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { arch, platform } from "node:os";
import { dirname, join } from "node:path";
import { hostTransitionsFile } from "../core/storage/agent-paths.ts";
import { getAgentDir, getBinDir, getPackageDependencyVersion } from "../core/storage/runtime-config.ts";
import { publishHostFile } from "./host-tree-publication.ts";
import { runVersionChecksSync, type ToolVersionChecks } from "./managed-tool-probes.ts";
import { type ModuleRequire, nativeModuleRoots } from "./native-module-roots.ts";

export const JSCPD_VERSION = getPackageDependencyVersion("jscpd");

export interface BundledJscpdSource {
	sourcePath: string;
	sourceVersion: string;
}

export interface InstallBundledJscpdBinaryOptions extends BundledJscpdSource {
	managedBinDir: string;
	targetPlatform: string;
	probeVersion?: (path: string) => string | undefined;
}

const moduleRoots = nativeModuleRoots(import.meta.url);
let cachedManagedPath: { path: string; mtimeMs: number } | undefined;

export function resolveJscpdPlatformPackage(
	targetPlatform: string,
	targetArchitecture: string,
	libc: "glibc" | "musl" = "glibc",
): string | undefined {
	if (targetPlatform === "darwin" && (targetArchitecture === "arm64" || targetArchitecture === "x64")) {
		return `jscpd-darwin-${targetArchitecture}`;
	}
	if (targetPlatform === "linux" && targetArchitecture === "x64") {
		return libc === "musl" ? "jscpd-linux-x64-musl" : "jscpd-linux-x64-gnu";
	}
	if (targetPlatform === "linux" && targetArchitecture === "arm64" && libc === "glibc") {
		return "jscpd-linux-arm64-gnu";
	}
	if (targetPlatform === "win32" && (targetArchitecture === "arm64" || targetArchitecture === "x64")) {
		// Upstream publishes x64 only. Windows on Arm supports x64 application emulation.
		return "jscpd-windows-x64-msvc";
	}
	return undefined;
}

function detectRuntimeLibc(): "glibc" | "musl" {
	if (platform() !== "linux") return "glibc";
	const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
	return report?.header?.glibcVersionRuntime ? "glibc" : "musl";
}

function binaryName(targetPlatform: string): string {
	return targetPlatform === "win32" ? "jscpd.exe" : "jscpd";
}

function readSourceFromPackage(
	packageName: string,
	requires: readonly ModuleRequire[],
): BundledJscpdSource | undefined {
	for (const requireFrom of requires) {
		try {
			const packageJsonPath = requireFrom.resolve?.(`${packageName}/package.json`);
			if (!packageJsonPath) continue;
			const manifest = JSON.parse(readFileSync(packageJsonPath, "utf8")) as { version?: unknown };
			const sourcePath = join(dirname(packageJsonPath), "bin", binaryName(platform()));
			if (typeof manifest.version === "string" && existsSync(sourcePath)) {
				return { sourcePath, sourceVersion: manifest.version };
			}
		} catch {
			// Try the next package-resolution root.
		}
	}
	return undefined;
}

export function resolveBundledJscpdSource(
	targetPlatform: string = platform(),
	targetArchitecture: string = arch(),
	requires: readonly ModuleRequire[] = moduleRoots,
): BundledJscpdSource | undefined {
	const standaloneBinary = join(dirname(process.execPath), "bundled-tools", binaryName(targetPlatform));
	const standaloneVersion = join(dirname(process.execPath), "bundled-tools", "jscpd.version");
	if (targetPlatform === platform() && existsSync(standaloneBinary) && existsSync(standaloneVersion)) {
		return {
			sourcePath: standaloneBinary,
			sourceVersion: readFileSync(standaloneVersion, "utf8").trim(),
		};
	}
	const packageName = resolveJscpdPlatformPackage(targetPlatform, targetArchitecture, detectRuntimeLibc());
	return packageName ? readSourceFromPackage(packageName, requires) : undefined;
}

export function probeJscpdVersion(path: string): string | undefined {
	return runVersionChecksSync(jscpdVersion(path));
}

function* jscpdVersion(path: string): ToolVersionChecks<string | undefined> {
	const result = yield path;
	return result?.code === 0 ? result.output : undefined;
}

function isExactVersion(output: string | undefined): boolean {
	return output?.split(/\s+/).includes(JSCPD_VERSION) === true;
}

export function installBundledJscpdBinary(options: InstallBundledJscpdBinaryOptions): string {
	return runVersionChecksSync(installBundledJscpd(options));
}

function* installBundledJscpd(options: InstallBundledJscpdBinaryOptions): ToolVersionChecks<string> {
	if (options.sourceVersion !== JSCPD_VERSION) {
		throw new Error(`Pi requires bundled jscpd ${JSCPD_VERSION}; found ${options.sourceVersion || "unknown"}.`);
	}
	const targetPath = join(options.managedBinDir, binaryName(options.targetPlatform));
	const agentDir = getAgentDir();
	const stagingRoot = join(agentDir, "npm");
	mkdirSync(stagingRoot, { recursive: true });
	const temporaryDir = mkdtempSync(join(stagingRoot, "jscpd-stage-"));
	const temporaryPath = join(temporaryDir, binaryName(options.targetPlatform));
	try {
		copyFileSync(options.sourcePath, temporaryPath);
		if (options.targetPlatform !== "win32") chmodSync(temporaryPath, 0o755);
		const version = options.probeVersion ? options.probeVersion(temporaryPath) : yield* jscpdVersion(temporaryPath);
		if (!isExactVersion(version)) {
			throw new Error(
				`Pi requires bundled jscpd ${JSCPD_VERSION}; installed binary reported ${version ?? "no version"}.`,
			);
		}
		const publication = publishHostFile(
			temporaryPath,
			targetPath,
			join(agentDir, "npm"),
			hostTransitionsFile(agentDir),
			{ replaceExisting: true },
		);
		if (publication.status === "failed") throw new Error(publication.reason);
		if (!publication.attributed) throw new Error("Published bundled jscpd could not be attributed.");
		return targetPath;
	} finally {
		rmSync(temporaryDir, { recursive: true, force: true });
	}
}

export function ensureManagedJscpd(managedBinDir: string = getBinDir()): string {
	return runVersionChecksSync(managedJscpdChecks(managedBinDir));
}

export function* managedJscpdChecks(managedBinDir: string = getBinDir()): ToolVersionChecks<string> {
	const targetPath = join(managedBinDir, binaryName(platform()));
	if (cachedManagedPath?.path === targetPath) {
		try {
			if (statSync(cachedManagedPath.path).mtimeMs === cachedManagedPath.mtimeMs) return cachedManagedPath.path;
		} catch {
			cachedManagedPath = undefined;
		}
	}
	if (existsSync(targetPath) && isExactVersion(yield* jscpdVersion(targetPath))) {
		cachedManagedPath = { path: targetPath, mtimeMs: statSync(targetPath).mtimeMs };
		return targetPath;
	}
	const source = resolveBundledJscpdSource();
	if (!source) {
		throw new Error(
			`Bundled jscpd ${JSCPD_VERSION} is unavailable for ${platform()}/${arch()}. Reinstall Pi for this platform.`,
		);
	}
	const installed = yield* installBundledJscpd({
		...source,
		managedBinDir,
		targetPlatform: platform(),
	});
	cachedManagedPath = { path: installed, mtimeMs: statSync(installed).mtimeMs };
	return installed;
}
