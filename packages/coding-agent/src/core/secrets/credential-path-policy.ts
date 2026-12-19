import { isProvablyObservationalToolCall } from "../../kernel/boundary-ports.ts";
import { isPathWithinScopeWithDialect } from "../../kernel/path-scope.ts";
import { requireSynchronousPreflight } from "../../kernel/preflight.ts";
import {
	assertExecutionAbsolutePath,
	type ExecutionPathFlavor,
	executionPathApi,
	resolveExecutionPath,
} from "../../kernel/utils/paths.ts";
import { isDotenvFilename } from "./secret-dotenv.ts";

export interface CredentialPathProtection {
	protectedFiles?: readonly string[];
	protectedDirectories?: readonly string[];
	/**
	 * Directories inside an ancestor `protectedDirectories` root that provably read-only inspections may read
	 * (for example this session's own `outputs/tool-streams/<run>` directory). Never exempts `protectedFiles`,
	 * credential or private-key filenames, more-specific `protectedDirectories` children, or mutating calls.
	 */
	exemptReadDirectories?: readonly string[];
	/**
	 * Protected files a recursive search may pass through: denied to a read that names them, but project files rather
	 * than storage (a project's own settings file), so a search root containing one is not refused for it.
	 */
	searchableFiles?: readonly string[];
	/** Native harness storage, not an implicit home on a foreign backend. */
	agentDir?: string;
}

/** Read-only backend facts. Unknown is not proof of a regular file or a native filesystem grant. */
export interface CredentialPathProbe {
	canonicalPath(path: string, signal?: AbortSignal): Promise<string | undefined> | string | undefined;
	isFile(path: string, signal?: AbortSignal): Promise<boolean | undefined> | boolean | undefined;
	readonly homeDir?: string;
	readonly harnessRoots?: readonly string[];
	readonly harnessFiles?: readonly string[];
}

/** `~`, `$HOME`/`${HOME}` (POSIX shells) and `$USERPROFILE`/`$env:USERPROFILE`/`%USERPROFILE%` (Windows shells) at a path's start. */
const HOME_PREFIX_RE = /^(?:~|\$HOME|\$\{HOME\})(?=$|[\\/])/u;
const WINDOWS_HOME_PREFIX_RE = /^(?:\$USERPROFILE|\$\{USERPROFILE\}|\$env:USERPROFILE|%USERPROFILE%)(?=$|[\\/])/iu;
/**
 * `/proc/<pid>[/task/<tid>]/{environ,mem}`: the environment or memory of whichever process it names (another session's
 * environment can carry credentials). A command line stays readable: `ps` prints every one anyway.
 */
const PROCESS_SECRET_FILE_RE = /^\/proc\/[^/]+(?:\/task\/[^/]+)?\/(?:environ|mem)$/u;
const NEVER_EXEMPT_FILENAMES = new Set([
	".npmrc",
	".netrc",
	"_netrc",
	".git-credentials",
	".pypirc",
	"id_rsa",
	"id_ed25519",
	"id_ecdsa",
	"id_dsa",
]);
const NEVER_EXEMPT_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx", ".kdbx"]);

/** Dotenv, registry-credential and private-key filenames never inherit a directory-level read exemption. */
export function isNeverExemptReadPath(
	filePath: string,
	flavor: ExecutionPathFlavor = process.platform === "win32" ? "win32" : "posix",
): boolean {
	const paths = executionPathApi(flavor);
	const lowerName = paths.basename(filePath).toLowerCase();
	if (isDotenvFilename(lowerName)) return true;
	return NEVER_EXEMPT_FILENAMES.has(lowerName) || NEVER_EXEMPT_EXTENSIONS.has(paths.extname(lowerName));
}

/** Protection entries with every spelling the policy compares: as written and canonical. */
interface ProtectionRoots {
	readonly files: readonly string[];
	readonly directories: readonly string[];
	readonly exemptReadDirectories: readonly string[];
	/** Every protected file and directory except the searchable files: what a search root must not contain. */
	readonly storage: readonly string[];
}

export type CredentialPathQueryKind = "protected" | "token" | "file" | "storage" | "extension";

/** One path-classification owner for file, process, shell, Python and search credential checks. */
export class CredentialPathPolicy {
	private readonly cwd: string;
	private readonly protection: CredentialPathProtection | undefined;
	private readonly paths: ReturnType<typeof executionPathApi>;
	private readonly flavor: ExecutionPathFlavor;
	private readonly caseSensitive: boolean;
	private readonly probe: CredentialPathProbe;
	private readonly protectionCwd: string | undefined;
	private readonly allowExemptRead: boolean;
	readonly lexicalOnly: boolean;
	/** The synchronous protection roots, resolved once per policy (search-output masking asks per output line). */
	private synchronousRoots: ProtectionRoots | undefined;
	/** The asynchronous protection roots, resolved once per policy after all canonical-path probes succeed. */
	private asyncRoots: ProtectionRoots | undefined;

	constructor(options: {
		cwd: string;
		flavor: ExecutionPathFlavor;
		caseSensitive: boolean;
		protection?: CredentialPathProtection;
		protectionCwd?: string;
		probe: CredentialPathProbe;
		allowExemptRead?: boolean;
		lexicalOnly?: boolean;
	}) {
		this.cwd = options.cwd;
		this.protection = options.protection;
		this.flavor = options.flavor;
		this.paths = executionPathApi(options.flavor);
		this.caseSensitive = options.caseSensitive;
		this.probe = options.probe;
		this.protectionCwd = options.protectionCwd;
		this.allowExemptRead = options.allowExemptRead === true;
		this.lexicalOnly = options.lexicalOnly === true;
	}

	private derive(cwd: string, allowExemptRead: boolean): CredentialPathPolicy {
		const next = new CredentialPathPolicy({
			cwd,
			flavor: this.flavor,
			caseSensitive: this.caseSensitive,
			protection: this.protection,
			protectionCwd: this.protectionCwd,
			probe: this.probe,
			allowExemptRead,
			lexicalOnly: this.lexicalOnly,
		});
		next.synchronousRoots = this.synchronousRoots;
		next.asyncRoots = this.asyncRoots;
		return next;
	}

	/** The same policy judging paths from `cwd` instead: a command line that changed directory before naming a path. */
	withCwd(cwd: string): CredentialPathPolicy {
		return this.derive(this.resolvePath(cwd), this.allowExemptRead);
	}

	/** Same policy for a provably read-only inspection, admitting `exemptReadDirectories` under ancestor protected roots. */
	asReadOnly(): CredentialPathPolicy {
		return this.allowExemptRead ? this : this.derive(this.cwd, true);
	}

	/** Scope read-only directory exemptions strictly to provably observational tool calls. */
	forToolCall(toolName: string, args: unknown): CredentialPathPolicy {
		return toolName.toLowerCase() === "repo_read" || isProvablyObservationalToolCall(toolName, args)
			? this.asReadOnly()
			: this;
	}

	/** Where this policy resolves relative paths. */
	get workingDirectory(): string {
		return this.cwd;
	}

	/**
	 * A path written with the home directory's shell spelling, expanded the way the shell that runs it expands it. With
	 * no known home (a foreign backend), the path stays literal.
	 */
	private expandHome(rawPath: string): string {
		const home = this.probe.homeDir;
		if (home === undefined) return rawPath;
		return rawPath.replace(HOME_PREFIX_RE, home).replace(WINDOWS_HOME_PREFIX_RE, home);
	}

	private resolvePath(rawPath: string): string {
		return resolveExecutionPath(this.expandHome(rawPath), this.cwd, this.flavor);
	}

	private samePath(first: string, second: string): boolean {
		return this.caseSensitive ? first === second : first.toLowerCase() === second.toLowerCase();
	}

	private isInside(root: string, target: string): boolean {
		return isPathWithinScopeWithDialect(target, root, this.flavor, this.caseSensitive);
	}

	/**
	 * Every spelling a written path is compared by: resolved from the cwd, and, when it walks `..`, the same words joined
	 * to the cwd unnormalized. A `..` after a symbolic link leaves the link's target, not its lexical parent
	 * (`node_modules/linked/../../x`), which only the probe's canonical form of the unnormalized spelling shows.
	 */
	private spellings(rawPath: string): string[] {
		const expanded = this.expandHome(rawPath);
		const resolved = resolveExecutionPath(expanded, this.cwd, this.flavor);
		if (!expanded.split(this.flavor === "win32" ? /[\\/]/u : /\//u).includes("..")) return [resolved];
		return [resolved, this.paths.isAbsolute(expanded) ? expanded : `${this.cwd}${this.paths.sep}${expanded}`];
	}

	/** The first spelling as written, then the canonical form of each spelling the probe resolves. */
	private candidates(spellings: readonly string[]): string[] {
		const candidates = [spellings[0]];
		for (const spelling of spellings) {
			const canonical = requireSynchronousPreflight(this.probe.canonicalPath(spelling));
			if (typeof canonical === "string" && !candidates.includes(canonical)) candidates.push(canonical);
		}
		return candidates;
	}

	private async candidatesAsync(spellings: readonly string[], signal?: AbortSignal): Promise<string[]> {
		const candidates = [spellings[0]];
		for (const spelling of spellings) {
			signal?.throwIfAborted();
			const canonical = await this.probe.canonicalPath(spelling, signal);
			signal?.throwIfAborted();
			if (canonical !== undefined && !candidates.includes(canonical)) candidates.push(canonical);
		}
		return candidates;
	}

	/** The protection entries resolved the way they are compared, before canonical forms are added. */
	private protectionEntries(): {
		files: string[];
		directories: string[];
		exemptReadDirectories: string[];
		storage: string[];
	} {
		const resolve = (values: readonly string[] | undefined) =>
			(values ?? []).flatMap((path) => {
				if (this.protectionCwd === undefined) {
					try {
						assertExecutionAbsolutePath(path, this.flavor);
					} catch {
						return [];
					}
					return [this.paths.normalize(path)];
				}
				return [resolveExecutionPath(path, this.protectionCwd, this.flavor)];
			});
		const files = resolve(this.protection?.protectedFiles);
		const directories = resolve(this.protection?.protectedDirectories);
		const exemptReadDirectories = resolve(this.protection?.exemptReadDirectories);
		const searchable = resolve(this.protection?.searchableFiles);
		const storage = [...new Set([...files, ...directories])].filter(
			(entry) => !searchable.some((file) => this.samePath(file, entry)),
		);
		return { files, directories, exemptReadDirectories, storage };
	}

	private roots(): ProtectionRoots {
		if (this.synchronousRoots === undefined) {
			const entries = this.protectionEntries();
			const canonical = (values: readonly string[]) => values.flatMap((value) => this.candidates([value]));
			this.synchronousRoots = {
				files: canonical(entries.files),
				directories: canonical(entries.directories),
				exemptReadDirectories: canonical(entries.exemptReadDirectories),
				storage: canonical(entries.storage),
			};
		}
		return this.synchronousRoots;
	}

	private async rootsAsync(signal?: AbortSignal): Promise<ProtectionRoots> {
		if (this.asyncRoots !== undefined) return this.asyncRoots;
		const entries = this.protectionEntries();
		const seen = new Map<string, string[]>();
		const canonical = async (values: readonly string[]) => {
			const collected: string[] = [];
			for (const value of values) {
				let cached = seen.get(value);
				if (cached === undefined) {
					cached = await this.candidatesAsync([value], signal);
					seen.set(value, cached);
				}
				collected.push(...cached);
			}
			return collected;
		};
		const resolved: ProtectionRoots = {
			files: await canonical(entries.files),
			directories: await canonical(entries.directories),
			exemptReadDirectories: await canonical(entries.exemptReadDirectories),
			storage: await canonical(entries.storage),
		};
		this.asyncRoots = resolved;
		return resolved;
	}

	private hasCredentialFilename(path: string): boolean {
		const name = this.paths.basename(path);
		return isDotenvFilename(this.caseSensitive ? name : name.toLowerCase());
	}

	/** Opaque argv/code literals without a drive cwd get a lexical verdict instead of an invented path. */
	private tokenTarget(rawToken: string): string | boolean {
		const token = this.expandHome(rawToken);
		const root = this.paths.parse(token).root;
		if (this.flavor !== "win32" || !root.endsWith(":") || this.paths.isAbsolute(token)) return token;
		// With no drive cwd, only lexical evidence is available. Known credential filenames and
		// protected-directory components remain conservative refusals, never filesystem grants.
		const name = this.paths.basename(token);
		const components = this.paths.normalize(token.slice(root.length)).split(this.paths.sep);
		return (
			this.hasCredentialFilename(token) ||
			(this.protection?.protectedFiles ?? []).some((file) => this.samePath(this.paths.basename(file), name)) ||
			(this.protection?.protectedDirectories ?? []).some((directory) =>
				components.some((component) => this.samePath(component, this.paths.basename(directory))),
			)
		);
	}

	private matchesProtectionCriteria(
		kind: "protected" | "storage",
		candidates: readonly string[],
		roots: ProtectionRoots,
	): boolean {
		// Recursive searches check for storage below the target. Searchable project files are excluded here only.
		if (kind === "storage") {
			return candidates.some((candidate) => roots.storage.some((entry) => this.isInside(candidate, entry)));
		}
		return candidates.some(
			(candidate) =>
				roots.files.some((file) => this.samePath(file, candidate)) ||
				roots.directories.some(
					(root) =>
						this.isInside(root, candidate) &&
						!(
							this.allowExemptRead &&
							!isNeverExemptReadPath(candidate, this.flavor) &&
							roots.exemptReadDirectories.some(
								(exempt) => this.isInside(exempt, candidate) && this.isInside(root, exempt),
							)
						),
				) ||
				this.hasCredentialFilename(candidate) ||
				(this.flavor === "posix" && PROCESS_SECRET_FILE_RE.test(candidate)),
		);
	}

	private extension(path: string): string {
		return this.paths.extname(path).toLowerCase();
	}

	/** Extension agreement is unknown unless the probe identifies both a regular file and its canonical path. */
	private fileAnswer(
		kind: "file" | "extension",
		resolved: string,
		isFile: unknown,
		canonical: unknown,
	): boolean | undefined {
		if (kind === "file") return typeof isFile === "boolean" ? isFile : undefined;
		if (isFile !== true || typeof canonical !== "string") return undefined;
		return this.extension(resolved) === this.extension(canonical);
	}

	isProtected(rawPath: string): boolean {
		return this.query("protected", rawPath);
	}

	query(kind: "protected" | "storage" | "token", rawPath: string): boolean;
	query(kind: CredentialPathQueryKind, rawPath: string): boolean | undefined;
	query(kind: CredentialPathQueryKind, rawPath: string): boolean | undefined {
		if (kind === "token") {
			const target = this.tokenTarget(rawPath);
			return typeof target === "boolean" ? target : this.isProtected(target);
		}
		if (kind === "file" || kind === "extension") {
			const resolved = this.resolvePath(rawPath);
			const file = requireSynchronousPreflight(this.probe.isFile(resolved));
			const canonical =
				kind === "extension" ? requireSynchronousPreflight(this.probe.canonicalPath(resolved)) : undefined;
			return this.fileAnswer(kind, resolved, file, canonical);
		}
		return this.matchesProtectionCriteria(kind, this.candidates(this.spellings(rawPath)), this.roots());
	}

	async queryAsync(
		kind: CredentialPathQueryKind,
		rawPath: string,
		signal?: AbortSignal,
	): Promise<boolean | undefined> {
		signal?.throwIfAborted();
		if (kind === "token") {
			const target = this.tokenTarget(rawPath);
			return typeof target === "boolean" ? target : this.queryAsync("protected", target, signal);
		}
		if (kind === "file" || kind === "extension") {
			const resolved = this.resolvePath(rawPath);
			const file = await this.probe.isFile(resolved, signal);
			signal?.throwIfAborted();
			let canonical: string | undefined;
			if (kind === "extension") {
				canonical = await this.probe.canonicalPath(resolved, signal);
				signal?.throwIfAborted();
			}
			return this.fileAnswer(kind, resolved, file, canonical);
		}
		const candidates = await this.candidatesAsync(this.spellings(rawPath), signal);
		return this.matchesProtectionCriteria(kind, candidates, await this.rootsAsync(signal));
	}

	isHarnessOwnedSearchTarget(rawPath: string): boolean {
		const target = this.resolvePath(rawPath);
		return (
			(this.probe.harnessRoots ?? []).some((root) => this.isInside(root, target)) ||
			(this.probe.harnessFiles ?? []).some((file) => this.samePath(target, file))
		);
	}

	executableName(path: string): string {
		return this.paths
			.basename(path)
			.toLowerCase()
			.replace(/\.exe$/u, "");
	}
}
