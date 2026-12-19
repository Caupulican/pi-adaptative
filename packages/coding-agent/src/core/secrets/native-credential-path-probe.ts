import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ExecutionContext, ExecutionPathAuthority } from "../../kernel/index.ts";
import { physicalPathSync } from "../../kernel/path-scope.ts";
import { getWorkTenantDir } from "../storage/agent-paths.ts";
import {
	CredentialPathPolicy,
	type CredentialPathProbe,
	type CredentialPathProtection,
} from "./credential-path-policy.ts";

/** Native defaults stay in this adapter; an explicit probe never falls back to operator I/O. */
export function createCredentialPathPolicy(
	cwd: string,
	protection?: CredentialPathProtection,
	context?: ExecutionContext,
	explicitProbe?: CredentialPathProbe,
	pathAuthority?: ExecutionPathAuthority,
	lexicalOnly = false,
): CredentialPathPolicy {
	const nativeFlavor = process.platform === "win32" ? "win32" : "posix";
	const flavor = context?.attachment.flavor ?? pathAuthority?.flavor ?? nativeFlavor;
	let probe = explicitProbe;
	if (!probe && pathAuthority) {
		probe = {
			canonicalPath: lexicalOnly ? () => undefined : (path, signal) => pathAuthority.canonicalPath(path, signal),
			isFile:
				!lexicalOnly && pathAuthority.isFile
					? (path, signal) => pathAuthority.isFile!(path, signal)
					: () => undefined,
			homeDir: pathAuthority.homeDir,
			harnessRoots: pathAuthority.harnessRoots,
			harnessFiles: pathAuthority.harnessFiles,
		};
	}
	const native =
		explicitProbe === undefined &&
		pathAuthority === undefined &&
		flavor === nativeFlavor &&
		(context === undefined || context.attachment.attachmentId.startsWith("native:"));
	if (!probe && native) {
		const homeDir = homedir();
		const agentDir = resolve(protection?.agentDir ?? join(homeDir, ".pi", "agent"));
		probe = {
			canonicalPath: lexicalOnly
				? () => undefined
				: (path) => {
						try {
							return realpathSync.native(path);
						} catch {
							// A missing path or new write target: its longest existing prefix canonical, the rest as written (a `..`
							// after a link still leaves the link's target). A link cycle keeps the lexical check only.
							try {
								return physicalPathSync(path, path);
							} catch {
								return undefined;
							}
						}
					},
			isFile: lexicalOnly ? () => undefined : (path) => statSync(path).isFile(),
			homeDir,
			harnessRoots: [
				join(agentDir, "okf-memory"),
				join(agentDir, "skills"),
				join(agentDir, "sessions"),
				join(agentDir, "memory"),
				getWorkTenantDir(agentDir, "context", "sessions"),
			],
			harnessFiles: [join(agentDir, "MEMORY.md"), join(agentDir, "USER.md")],
		};
	}
	if (lexicalOnly && probe) {
		probe = { ...probe, canonicalPath: () => undefined, isFile: () => undefined };
	}
	return new CredentialPathPolicy({
		cwd: context?.cwd ?? resolve(cwd),
		flavor,
		caseSensitive: context?.attachment.caseSensitive ?? pathAuthority?.caseSensitive ?? flavor !== "win32",
		protection,
		protectionCwd: native ? process.cwd() : undefined,
		probe: probe ?? { canonicalPath: () => undefined, isFile: () => undefined },
		...(lexicalOnly ? { lexicalOnly: true } : {}),
	});
}
