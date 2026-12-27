import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sanitizeDeliveryErrorText } from "../../kernel/delivery-intent.ts";
import { defineMachine } from "../../kernel/machine-spec.ts";
import { spawnProcess, waitForChildProcessWithTermination } from "../../utils/child-process.ts";
import { redactKnownSecrets } from "../security/secret-text.ts";
import { createRollingOutputBuffer } from "../util/exec.ts";
import type { DeployProofObservation, PublishProofObservation } from "./delivery-bundle.ts";
import type { PreparedPackageArtifact } from "./delivery-coordinator.ts";
import { formatDeliveryReceiptRegistry, type PackagePublishIntent, readPackageIdentity } from "./delivery-intent.ts";
import { npmExec } from "./npm-exec.ts";

type DeployBindingPhase = "idle" | "bound" | "deployed" | "observed" | "failed";
type DeployBindingEvent =
	| "bind"
	| "reject_resolve"
	| "dispatch_ok"
	| "dispatch_fail"
	| "observe_ok"
	| "binding_invalid"
	| "observe_fail";
export const DEPLOY_BINDING_MACHINE = defineMachine<DeployBindingPhase, DeployBindingEvent>({
	name: "deploy-binding",
	states: ["idle", "bound", "deployed", "observed", "failed"],
	initial: "idle",
	transitions: {
		idle: { bind: "bound", reject_resolve: "failed" },
		bound: { dispatch_ok: "deployed", dispatch_fail: "failed", binding_invalid: "failed" },
		deployed: { observe_ok: "observed", binding_invalid: "failed", observe_fail: "failed" },
		observed: {},
		failed: {},
	},
});

export interface TrustedDeployAdapter {
	readonly id: string;
	readonly targets: readonly string[];
	deploy(target: string, options?: { readonly signal?: AbortSignal }): Promise<{ id: string }>;
	/** Independent of deploy()'s return value. Stdout from deploy is not proof. */
	observe(
		target: string,
		options?: { readonly signal?: AbortSignal },
	): Promise<{ deploymentId: string; deployedRevision?: string; artifactDigest?: string }>;
}

export class TrustedDeployAdapterRegistry {
	private readonly adapters: TrustedDeployAdapter[] = [];

	register(adapter: TrustedDeployAdapter): void {
		const existing = this.adapters.findIndex((entry) => entry.id === adapter.id);
		if (existing >= 0) this.adapters[existing] = adapter;
		else this.adapters.push(adapter);
	}

	find(adapterId: string, target: string): TrustedDeployAdapter | undefined {
		return this.adapters.find((adapter) => adapter.id === adapterId && adapter.targets.includes(target));
	}

	list(): readonly TrustedDeployAdapter[] {
		return this.adapters;
	}
}

export interface RepoReleaseDelivery {
	preparePublish?(): Promise<PreparedPackageArtifact>;
	publish?(): Promise<{ id: string; integrity: string; packageName: string; version: string; registry: string }>;
	provePublish?(publicationId: string): Promise<PublishProofObservation>;
	deploy?(target: string, adapterId?: string): Promise<{ id: string }>;
	proveDeploy?(target: string, adapterId?: string): Promise<DeployProofObservation>;
}
const RELEASE_TIMEOUT_MS = 120_000;
const RELEASE_OUTPUT_MAX_BYTES = 1_048_576;
const RELEASE_KILL_GRACE_MS = 5_000;
/** Runs through `spawnProcess` so a Windows `npm.cmd` shim is launched (cross-spawn), never via `process.execPath`. */
async function run(
	command: string,
	args: readonly string[],
	cwd: string,
	signal?: AbortSignal,
	redactRegistry?: { readonly raw: string; readonly clean: string },
): Promise<string> {
	const child = spawnProcess(command, [...args], {
		cwd,
		detached: process.platform !== "win32",
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, NPM_CONFIG_YES: "false", GIT_TERMINAL_PROMPT: "0" },
	});
	const stdout = createRollingOutputBuffer(RELEASE_OUTPUT_MAX_BYTES);
	const stderr = createRollingOutputBuffer(RELEASE_OUTPUT_MAX_BYTES);
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (data: string) => stdout.push(data));
	child.stderr.on("data", (data: string) => stderr.push(data));
	const terminal = await waitForChildProcessWithTermination(child, {
		signal,
		timeoutMs: RELEASE_TIMEOUT_MS,
		killGraceMs: RELEASE_KILL_GRACE_MS,
	});
	const redact = (text: string) => {
		let out = text;
		if (redactRegistry?.raw) {
			const raw = redactRegistry.raw;
			const replacement = redactRegistry.clean || "[REDACTED]";
			const variants = raw.endsWith("/") ? [raw, raw.slice(0, -1)] : [raw, `${raw}/`];
			for (const variant of variants) {
				if (variant) out = out.replaceAll(variant, replacement);
			}
		}
		return redactKnownSecrets(sanitizeDeliveryErrorText(out));
	};
	const commandLine = redact(`${command} ${args.join(" ")}`);
	if (terminal.reason === "timeout") throw new Error(`${commandLine} timed out after ${RELEASE_TIMEOUT_MS}ms`);
	if (terminal.reason === "aborted") throw new Error(`${commandLine} was aborted`);
	if (terminal.code !== 0) {
		const exitStatus = terminal.code === null ? `signal ${child.signalCode ?? "unknown"}` : `code ${terminal.code}`;
		const detail = redact(stderr.text().trim()).slice(0, 500);
		throw new Error(detail || `${commandLine} failed with ${exitStatus}`);
	}
	// Callers parse stdout (`pack --json`, `view --json`): a truncated tail would corrupt the result.
	if (stdout.truncated())
		throw new Error(`${commandLine} produced more than ${RELEASE_OUTPUT_MAX_BYTES} bytes of output`);
	return stdout.text().trim();
}
function artifactIdentity(bytes: Buffer): { shasum: string; integrity: string } {
	return {
		shasum: createHash("sha1").update(bytes).digest("hex"),
		integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
	};
}
/**
 * Publish the admission package intent, and deploy only through trusted adapters.
 * A package.json `deploy` script is an ordinary npm script. It is not a deployment adapter.
 * A public manifest does not grant publish. The registry is the one frozen on the intent.
 * Publish packs once with scripts disabled and uploads that tarball. Proof compares registry bytes.
 */
export function createRepoReleaseDelivery(
	repoRoot: string,
	options?: {
		readonly npmCommand?: readonly string[];
		readonly packageIntent?: PackagePublishIntent | false;
		readonly adapters?: readonly TrustedDeployAdapter[] | TrustedDeployAdapterRegistry;
		readonly signal?: AbortSignal;
	},
): RepoReleaseDelivery | undefined {
	const intent = options?.packageIntent;
	const grantedIntent = intent === false || intent === undefined ? undefined : intent;
	const publishIdentity =
		grantedIntent?.packageName && grantedIntent.version && grantedIntent.registry
			? { name: grantedIntent.packageName, version: grantedIntent.version, registry: grantedIntent.registry }
			: undefined;
	const publicRegistry = publishIdentity ? formatDeliveryReceiptRegistry(publishIdentity.registry) : undefined;
	const adapters = options?.adapters;
	const liveRegistry = adapters && isAdapterRegistry(adapters) ? adapters : undefined;
	const staticAdapters = Array.isArray(adapters) ? [...adapters] : [];
	if (!publishIdentity && !liveRegistry && staticAdapters.length === 0) return undefined;
	let npmCommand: ReturnType<typeof npmExec> | undefined;
	let prepared: PreparedPackageArtifact | undefined;
	let preparedDir: string | undefined;

	function getNpmCommand(): ReturnType<typeof npmExec> {
		// Standalone sessions and deploy adapters do not require a Node/npm installation.
		npmCommand ??= npmExec(options?.npmCommand);
		return npmCommand;
	}

	function runRegistry(args: readonly string[], registry: string | undefined): Promise<string> {
		const npm = getNpmCommand();
		return run(
			npm.command,
			[...npm.args, ...args, "--workspaces=false", ...(registry ? ["--registry", registry] : [])],
			repoRoot,
			options?.signal,
			registry ? { raw: registry, clean: publicRegistry ?? "" } : undefined,
		);
	}

	const bindings = new Map<
		string,
		{ adapter: TrustedDeployAdapter; adapterId: string; explicitAdapterId?: string; phase: DeployBindingPhase }
	>();
	function resolveAdapter(target: string, adapterId?: string): TrustedDeployAdapter | undefined {
		if (adapterId !== undefined)
			return liveRegistry
				? liveRegistry.find(adapterId, target)
				: staticAdapters.find((a) => a.id === adapterId && a.targets.includes(target));
		const matches = (liveRegistry ? liveRegistry.list() : staticAdapters).filter((a) => a.targets.includes(target));
		return matches.length === 1 ? matches[0] : undefined;
	}
	function clearPreparedDirectory(): void {
		if (preparedDir) rmSync(preparedDir, { recursive: true, force: true });
		preparedDir = undefined;
	}

	function assertPackageIdentity(name: string, version: string): void {
		const current = readPackageIdentity(repoRoot);
		if (!current || current.privatePackage || current.name !== name || current.version !== version)
			throw new Error("package_identity_mismatch");
	}

	async function prepare(): Promise<PreparedPackageArtifact> {
		if (!publishIdentity) throw new Error("package_identity_unavailable");
		if (prepared) return prepared;
		assertPackageIdentity(publishIdentity.name, publishIdentity.version);
		const npm = getNpmCommand();
		const directory = mkdtempSync(join(tmpdir(), "pi-publish-"));
		preparedDir = directory;
		try {
			const packed = await run(
				npm.command,
				[...npm.args, "pack", "--ignore-scripts", "--workspaces=false", "--json", "--pack-destination", directory],
				repoRoot,
				options?.signal,
			);
			const filename = packedTarballName(packed);
			if (!filename) throw new Error("package_artifact_unavailable");
			const tarball = join(directory, filename);
			const bytes = readFileSync(tarball);
			const identity = artifactIdentity(bytes);
			prepared = {
				id: `${publishIdentity.name}@${publishIdentity.version}`,
				packageName: publishIdentity.name,
				version: publishIdentity.version,
				...(publicRegistry ? { registry: publicRegistry } : {}),
				integrity: identity.integrity,
				shasum: identity.shasum,
			};
			return prepared;
		} catch (error) {
			clearPreparedDirectory();
			throw error;
		}
	}

	return {
		...(publishIdentity
			? {
					preparePublish: prepare,
					async publish() {
						let published = false;
						try {
							const artifact = await prepare();
							assertPackageIdentity(artifact.packageName, artifact.version);
							if (!preparedDir) throw new Error("package_artifact_unavailable");
							const packedName = findPackedTarball(preparedDir);
							if (!packedName) throw new Error("package_artifact_unavailable");
							const bytes = readFileSync(join(preparedDir, packedName));
							const identity = artifactIdentity(bytes);
							if (identity.integrity !== artifact.integrity || identity.shasum !== artifact.shasum) {
								throw new Error("package_artifact_mismatch");
							}
							await runRegistry(
								["publish", join(preparedDir, packedName), "--ignore-scripts"],
								publishIdentity.registry,
							);
							published = true;
							return {
								id: artifact.id,
								integrity: artifact.integrity,
								packageName: artifact.packageName,
								version: artifact.version,
								registry: publicRegistry ?? "",
							};
						} finally {
							clearPreparedDirectory();
							if (!published) prepared = undefined;
						}
					},
					async provePublish(publicationId: string) {
						if (!prepared) throw new Error("publish_proof_unavailable");
						if (publicationId !== prepared.id) throw new Error("publish_id_mismatch");
						const parsed = JSON.parse(
							await runRegistry(["view", prepared.id, "dist", "--json"], publishIdentity.registry),
						) as { integrity?: unknown; shasum?: unknown };
						if (parsed.integrity !== prepared.integrity || parsed.shasum !== prepared.shasum) {
							throw new Error("publish_integrity_mismatch");
						}
						return {
							publicationId: prepared.id,
							packageName: prepared.packageName,
							version: prepared.version,
							registry: publicRegistry ?? "",
							integrity: prepared.integrity,
							shasum: prepared.shasum,
						};
					},
				}
			: {}),
		...(liveRegistry || staticAdapters.length > 0
			? {
					async deploy(target: string, adapterId?: string) {
						bindings.delete(target);
						const adapter = resolveAdapter(target, adapterId);
						if (!adapter) throw new Error("deploy_adapter_unavailable");
						const bound = {
							adapter,
							adapterId: adapter.id,
							explicitAdapterId: adapterId,
							phase: DEPLOY_BINDING_MACHINE.next("idle", "bind")!,
						};
						bindings.set(target, bound);
						try {
							const deployed = await adapter.deploy(target, { signal: options?.signal });
							const id = deployed?.id;
							if (!id) throw new Error("Deploy adapter did not report a deployment id");
							if (bindings.get(target) !== bound) {
								bound.phase = DEPLOY_BINDING_MACHINE.next(bound.phase, "binding_invalid") ?? "failed";
								throw new Error("deploy_binding_invalid");
							}
							bound.phase = DEPLOY_BINDING_MACHINE.next(bound.phase, "dispatch_ok")!;
							return { id };
						} catch (error) {
							if (bound.phase === "bound")
								bound.phase = DEPLOY_BINDING_MACHINE.next(bound.phase, "dispatch_fail")!;
							if (bindings.get(target) === bound) bindings.delete(target);
							throw error;
						}
					},
					async proveDeploy(target: string, adapterId?: string) {
						const bound = bindings.get(target);
						bindings.delete(target);
						if (!bound) throw new Error("deploy_proof_unavailable");
						if (
							bound.phase !== "deployed" ||
							(adapterId !== undefined && adapterId !== bound.adapterId) ||
							resolveAdapter(target, bound.adapterId) !== bound.adapter ||
							(bound.explicitAdapterId === undefined && resolveAdapter(target) !== bound.adapter)
						) {
							bound.phase = DEPLOY_BINDING_MACHINE.next(bound.phase, "binding_invalid") ?? "failed";
							throw new Error("deploy_binding_invalid");
						}
						try {
							const observed = await bound.adapter.observe(target, { signal: options?.signal });
							const deploymentId = observed.deploymentId,
								deployedRevision = observed.deployedRevision,
								artifactDigest = observed.artifactDigest;
							if (!deploymentId) throw new Error("deploy_proof_unavailable");
							bound.phase = DEPLOY_BINDING_MACHINE.next(bound.phase, "observe_ok")!;
							return {
								target,
								deploymentId,
								...(deployedRevision !== undefined ? { deployedRevision } : {}),
								...(artifactDigest !== undefined ? { artifactDigest } : {}),
							};
						} catch (error) {
							bound.phase = DEPLOY_BINDING_MACHINE.next(bound.phase, "observe_fail")!;
							throw error;
						}
					},
				}
			: {}),
	};
}
function isAdapterRegistry(
	value: readonly TrustedDeployAdapter[] | TrustedDeployAdapterRegistry,
): value is TrustedDeployAdapterRegistry {
	return !Array.isArray(value);
}
function packedTarballName(packed: string): string | undefined {
	const start = packed.indexOf("[");
	const json = start >= 0 ? packed.slice(start) : packed;
	try {
		const parsed = JSON.parse(json) as unknown;
		const entry = Array.isArray(parsed) ? parsed[0] : parsed;
		if (typeof entry === "string" && entry.endsWith(".tgz")) return entry.split(/[\\/]/u).pop();
		if (entry && typeof entry === "object" && "filename" in entry) {
			const filename = (entry as { filename?: unknown }).filename;
			if (typeof filename === "string" && filename.endsWith(".tgz")) return filename.split(/[\\/]/u).pop();
		}
	} catch {
		// Fall through to a plain filename line.
	}
	const line = packed
		.split(/\r?\n/u)
		.map((entry) => entry.trim())
		.find((entry) => entry.endsWith(".tgz"));
	return line?.split(/[\\/]/u).pop();
}
function findPackedTarball(directory: string): string | undefined {
	return readdirSync(directory).find((name) => name.endsWith(".tgz"));
}
