/**
 * One-time migrations that run on startup.
 */

import chalk from "chalk";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	unlinkSync,
	writeFileSync,
} from "fs";
import { dirname, join } from "path";
import {
	isRealDirectory,
	migrateLegacyContextStores,
	pruneContextStores,
} from "./core/context/context-store-retention.ts";
import {
	botTeamStoreFile,
	configBackupsDir,
	directoryProfilesDir,
	extensionStateDir,
	isCanonicalAgentRootEntry,
	managedMemoryStateFile,
	ownerFollowUpsDir,
	ownerRulesDir,
	sessionsDir,
	stateFile,
	steeringCertificatesFile,
} from "./core/storage/agent-paths.ts";
import { CONFIG_DIR_NAME, getAgentDir, getBinDir } from "./core/storage/runtime-config.ts";
import { readTrustFile, TRUST_FILE, writeTrustFile } from "./core/trust-manager.ts";
import { withFileLockSync } from "./core/util/atomic-file.ts";
import { readKeybindingsConfig } from "./core/util/keybindings.ts";
import { isLegacyEnvVarNameConfigValue } from "./core/util/resolve-config-value.ts";
import { legacySessionDirName } from "./kernel/session/session-default-dirs.ts";
import { readSessionHeaderResult } from "./kernel/session/session-header.ts";
import { isRecordObject } from "./kernel/utils/value-guards.ts";
import { stripJsonComments } from "./utils/json.ts";
import { waitForStdinEvent } from "./utils/stdin-events.ts";
import { stripBom } from "./utils/text.ts";

const MIGRATION_GUIDE_URL =
	"https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/CHANGELOG.md#extensions-migration";
const EXTENSIONS_DOC_URL =
	"https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/docs/extensions.md";

/**
 * Migrate legacy oauth.json and settings.json apiKeys to auth.json.
 *
 * @returns Array of provider names that were migrated
 *
 * @deprecated Moves credentials from the legacy oauth.json and settings.json apiKeys into auth.json; remove when runMigrations drops the oldest supported install layout.
 */
export function migrateAuthToAuthJson(): string[] {
	const agentDir = getAgentDir();
	const authPath = join(agentDir, "auth.json");
	const oauthPath = join(agentDir, "oauth.json");
	const settingsPath = join(agentDir, "settings.json");

	// Skip if auth.json already exists
	if (existsSync(authPath)) return [];

	const migrated: Record<string, unknown> = {};
	const providers: string[] = [];

	// Migrate oauth.json
	if (existsSync(oauthPath)) {
		try {
			const oauth = JSON.parse(stripBom(readFileSync(oauthPath, "utf-8")));
			for (const [provider, cred] of Object.entries(oauth)) {
				migrated[provider] = { type: "oauth", ...(cred as object) };
				providers.push(provider);
			}
			renameSync(oauthPath, `${oauthPath}.migrated`);
		} catch {
			// Skip on error
		}
	}

	// Migrate settings.json apiKeys
	if (existsSync(settingsPath)) {
		try {
			const content = readFileSync(settingsPath, "utf-8");
			const settings = JSON.parse(stripBom(content));
			if (settings.apiKeys && typeof settings.apiKeys === "object") {
				for (const [provider, key] of Object.entries(settings.apiKeys)) {
					if (!migrated[provider] && typeof key === "string") {
						migrated[provider] = { type: "api_key", key };
						providers.push(provider);
					}
				}
				delete settings.apiKeys;
				writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
			}
		} catch {
			// Skip on error
		}
	}

	if (Object.keys(migrated).length > 0) {
		mkdirSync(dirname(authPath), { recursive: true });
		writeFileSync(authPath, JSON.stringify(migrated, null, 2), { mode: 0o600 });
	}

	return providers;
}

interface ConfigValueMigration {
	location: string;
	from: string;
	to: string;
}

function migrateStringProperty(
	record: Record<string, unknown>,
	key: string,
	location: string,
	migrations: ConfigValueMigration[],
): void {
	const value = record[key];
	if (typeof value !== "string" || !isLegacyEnvVarNameConfigValue(value)) return;
	const migrated = `$${value}`;
	record[key] = migrated;
	migrations.push({ location, from: value, to: migrated });
}

function migrateHeadersConfig(headers: unknown, location: string, migrations: ConfigValueMigration[]): void {
	if (!isRecordObject(headers)) return;
	for (const key of Object.keys(headers))
		migrateStringProperty(headers, key, `${location}[${JSON.stringify(key)}]`, migrations);
}

function migrateAuthJsonConfigValues(agentDir: string): ConfigValueMigration[] {
	const authPath = join(agentDir, "auth.json");
	if (!existsSync(authPath)) return [];

	try {
		const parsed = JSON.parse(stripBom(readFileSync(authPath, "utf-8"))) as unknown;
		if (!isRecordObject(parsed)) return [];

		const migrations: ConfigValueMigration[] = [];
		for (const [provider, credential] of Object.entries(parsed)) {
			if (!isRecordObject(credential) || credential.type !== "api_key") continue;
			migrateStringProperty(credential, "key", `auth.json[${JSON.stringify(provider)}].key`, migrations);
		}

		if (migrations.length === 0) return [];
		writeFileSync(authPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf-8");
		chmodSync(authPath, 0o600);
		return migrations;
	} catch {
		return [];
	}
}

function migrateModelsJsonConfigValues(agentDir: string): ConfigValueMigration[] {
	const modelsPath = join(agentDir, "models.json");
	if (!existsSync(modelsPath)) return [];

	let parsed: unknown;
	try {
		parsed = JSON.parse(stripBom(stripJsonComments(readFileSync(modelsPath, "utf-8")))) as unknown;
	} catch {
		return [];
	}
	if (!isRecordObject(parsed)) return [];
	const providers = parsed.providers;
	if (!isRecordObject(providers)) return [];

	const migrations: ConfigValueMigration[] = [];
	for (const [provider, providerConfig] of Object.entries(providers)) {
		if (!isRecordObject(providerConfig)) continue;
		const providerLocation = `models.json.providers[${JSON.stringify(provider)}]`;
		migrateStringProperty(providerConfig, "apiKey", `${providerLocation}.apiKey`, migrations);
		migrateHeadersConfig(providerConfig.headers, `${providerLocation}.headers`, migrations);

		if (Array.isArray(providerConfig.models)) {
			for (let index = 0; index < providerConfig.models.length; index++) {
				const modelConfig = providerConfig.models[index];
				if (!isRecordObject(modelConfig)) continue;
				const modelKey = typeof modelConfig.id === "string" ? JSON.stringify(modelConfig.id) : String(index);
				migrateHeadersConfig(modelConfig.headers, `${providerLocation}.models[${modelKey}].headers`, migrations);
			}
		}

		const modelOverrides = providerConfig.modelOverrides;
		if (isRecordObject(modelOverrides)) {
			for (const [modelId, modelOverride] of Object.entries(modelOverrides)) {
				if (!isRecordObject(modelOverride)) continue;
				migrateHeadersConfig(
					modelOverride.headers,
					`${providerLocation}.modelOverrides[${JSON.stringify(modelId)}].headers`,
					migrations,
				);
			}
		}
	}

	if (migrations.length === 0) return [];
	writeFileSync(modelsPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf-8");
	return migrations;
}

function migrateExplicitEnvVarConfigValues(): void {
	const agentDir = getAgentDir();
	const migrations = [...migrateAuthJsonConfigValues(agentDir), ...migrateModelsJsonConfigValues(agentDir)];
	if (migrations.length === 0) return;

	const details = migrations.map((migration) => `  - ${migration.location}: ${migration.from} -> ${migration.to}`);
	console.log(
		chalk.yellow(
			[
				"Warning: Migrated API key/header environment references to explicit $ENV_VAR syntax. Plain strings will be treated as literals.",
				...details,
			].join("\n"),
		),
	);
}

/** Leave occupied targets, including dangling links, for a future migration attempt. */
function moveIfVacant(source: string, target: string): boolean {
	if (lstatSync(target, { throwIfNoEntry: false })) return false;
	renameSync(source, target);
	return true;
}

function prepareMigrationDirectory(path: string): boolean {
	mkdirSync(path, { recursive: true });
	return isRealDirectory(path);
}

/** v0.30.0 saved transcripts at the root. Leave any unrecognized JSONL in place. */
export function migrateRootSession(
	agentDir: string,
	name: string,
	dryRun = false,
): { cwd: string; targetDir: string } | { skipped: string } {
	if (!name.endsWith(".jsonl") || /[/\\:\0]/u.test(name)) return { skipped: "invalid session file name" };
	const file = join(agentDir, name);
	const read = readSessionHeaderResult(file);
	if (!read.ok) return { skipped: read.reason === "unreadable" ? "cannot read file" : "invalid session header" };
	if (typeof read.header.cwd !== "string" || !read.header.cwd) return { skipped: "no cwd in session header" };
	const root = sessionsDir(agentDir);
	const target = join(root, legacySessionDirName(read.header.cwd));
	const destination = join(target, name);
	if (lstatSync(destination, { throwIfNoEntry: false })) return { skipped: "target already exists" };
	for (const directory of [root, target])
		if (lstatSync(directory, { throwIfNoEntry: false }) && !isRealDirectory(directory))
			return { skipped: "session directory is not a real directory" };
	if (
		!dryRun &&
		!(prepareMigrationDirectory(root) && prepareMigrationDirectory(target) && moveIfVacant(file, destination))
	)
		return { skipped: "target already exists" };
	return { cwd: read.header.cwd, targetDir: target };
}

/** The commands directory may be a symlink. Move the link itself. */
function migrateCommandsToPrompts(baseDir: string, label: string): void {
	const source = join(baseDir, "commands");
	if (!existsSync(source)) return;
	try {
		if (moveIfVacant(source, join(baseDir, "prompts")))
			console.log(chalk.green(`Migrated ${label} commands/ → prompts/`));
	} catch (err) {
		console.log(
			chalk.yellow(
				`Warning: Could not migrate ${label} commands/ to prompts/: ${err instanceof Error ? err.message : err}`,
			),
		);
	}
}

function migrateKeybindingsConfigFile(): void {
	const configPath = join(getAgentDir(), "keybindings.json");
	try {
		const result = readKeybindingsConfig(configPath);
		if (result?.migrated) writeFileSync(configPath, `${JSON.stringify(result.config, null, 2)}\n`, "utf-8");
	} catch {
		// Ignore malformed files during migration
	}
}

/**
 * Move fd/rg binaries from tools/ to bin/ if they exist.
 */
const MANAGED_BINARIES = ["fd", "rg", "fd.exe", "rg.exe"];

function migrateToolsToBin(): void {
	const agentDir = getAgentDir();
	const toolsDir = join(agentDir, "tools");
	const binDir = getBinDir();

	if (!isRealDirectory(toolsDir)) return;
	let movedAny = false;

	for (const bin of MANAGED_BINARIES) {
		const oldPath = join(toolsDir, bin);
		const newPath = join(binDir, bin);

		try {
			if (!lstatSync(oldPath, { throwIfNoEntry: false })?.isFile()) continue;
			if (prepareMigrationDirectory(binDir) && moveIfVacant(oldPath, newPath)) movedAny = true;
		} catch {}
	}

	if (movedAny) {
		console.log(chalk.green(`Migrated managed binaries tools/ → bin/`));
	}
}

const MAX_SESSION_NAMESPACES_TO_PRUNE = 10_000;
const MAX_LEGACY_DIRECTORY_ENTRIES_TO_MIGRATE = 10_000;
const MAX_MIGRATION_CONFLICT_SUFFIXES = 1_000;

/** Merge only two readable stores under the canonical lock. Canonical decisions win conflicts. */
function migrateTrustState(agentDir: string): void {
	const oldPath = join(agentDir, TRUST_FILE);
	if (!existsSync(oldPath)) return;
	const newPath = stateFile(agentDir, TRUST_FILE);
	// A concurrent writer may publish a canonical decision while this process waits for the lock.
	const merging = existsSync(newPath);
	withFileLockSync(newPath, () => {
		if (!merging && !lstatSync(newPath, { throwIfNoEntry: false })) {
			renameSync(oldPath, newPath);
			return;
		}
		const legacy = readTrustFile(oldPath);
		const canonical = readTrustFile(newPath);
		if (!legacy || !canonical) return;
		writeTrustFile(newPath, { ...legacy, ...canonical });
		unlinkSync(oldPath);
	});
}

function migrationDestination(
	agentDir: string,
	canonical: string,
	legacyName: string,
	entryName: string,
): string | undefined {
	if (!lstatSync(canonical, { throwIfNoEntry: false })) return canonical;
	const conflictDir = stateFile(agentDir, "migration-conflicts", legacyName);
	for (let suffix = 0; suffix < MAX_MIGRATION_CONFLICT_SUFFIXES; suffix++) {
		const name = suffix === 0 ? entryName : `${entryName}.legacy-${suffix}`;
		const candidate = join(conflictDir, name);
		if (lstatSync(candidate, { throwIfNoEntry: false })) continue;
		mkdirSync(conflictDir, { recursive: true });
		return candidate;
	}
	return undefined;
}

/**
 * Relocate one known legacy root without traversing its contents. A whole-root rename is O(1);
 * partial migrations scan a bounded number of top-level entries and preserve collisions under
 * state/migration-conflicts instead of overwriting either copy.
 */
function migrateLegacyAgentDirectory(agentDir: string, legacyName: string, canonicalDir: string): void {
	const legacyDir = join(agentDir, legacyName);
	if (!isRealDirectory(legacyDir)) return;
	const canonicalStats = lstatSync(canonicalDir, { throwIfNoEntry: false });
	if (!canonicalStats) {
		mkdirSync(dirname(canonicalDir), { recursive: true });
		renameSync(legacyDir, canonicalDir);
		return;
	}

	if (!canonicalStats.isDirectory() || canonicalStats.isSymbolicLink()) return;
	const entries = readdirSync(legacyDir).slice(0, MAX_LEGACY_DIRECTORY_ENTRIES_TO_MIGRATE);
	for (const entry of entries) {
		try {
			const target = migrationDestination(agentDir, join(canonicalDir, entry), legacyName, entry);
			if (target) renameSync(join(legacyDir, entry), target);
		} catch {}
	}

	try {
		rmdirSync(legacyDir);
	} catch {}
}

function migrateLegacyAgentFile(agentDir: string, legacyName: string, canonicalPath: string): void {
	const legacyPath = join(agentDir, legacyName);
	if (!lstatSync(legacyPath, { throwIfNoEntry: false })?.isFile()) return;
	mkdirSync(dirname(canonicalPath), { recursive: true });
	const target = migrationDestination(agentDir, canonicalPath, "root-files", legacyName.replaceAll(":", "."));
	if (!target) return;
	try {
		renameSync(legacyPath, target);
	} catch (renameError) {
		// Windows cannot rename an NTFS alternate data stream into a regular file. Preserve the
		// bytes first, then remove only the named stream; never move or rewrite the owning auth file.
		writeFileSync(target, readFileSync(legacyPath), { flag: "wx" });
		try {
			unlinkSync(legacyPath);
		} catch {
			try {
				unlinkSync(target);
			} catch {}
			throw renameError;
		}
	}
}

/** Restore memory as a unit. Channels only own files, remote also owns chat directories. */
function restoreArchivedRootEntries(agentDir: string, name: "memory" | "channels" | "remote"): void {
	if (!isCanonicalAgentRootEntry(name)) return;
	const archived = stateFile(agentDir, "legacy-layout", name);
	if (!isRealDirectory(archived)) return;
	const live = join(agentDir, name);
	if (name === "memory") {
		moveIfVacant(archived, live);
		return;
	}
	if (!prepareMigrationDirectory(live)) return;
	for (const entry of readdirSync(archived).slice(0, MAX_LEGACY_DIRECTORY_ENTRIES_TO_MIGRATE)) {
		const source = join(archived, entry);
		const target = join(live, entry);
		try {
			const stats = lstatSync(source);
			if (stats.isFile() || (name === "remote" && stats.isDirectory())) moveIfVacant(source, target);
		} catch {}
	}
	try {
		rmdirSync(archived);
	} catch {}
}

/** Remove only empty real per-project session directories; transcript files are never retention-pruned. */
export function pruneEmptySessionNamespaces(agentDir: string): string[] {
	const root = sessionsDir(agentDir);
	if (!isRealDirectory(root)) return [];
	let candidates: string[];
	try {
		candidates = readdirSync(root, { withFileTypes: true })
			.slice(0, MAX_SESSION_NAMESPACES_TO_PRUNE)
			.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
			.map((entry) => join(root, entry.name));
	} catch {
		return [];
	}

	const removed: string[] = [];
	for (const candidate of candidates) {
		try {
			if (!isRealDirectory(candidate) || readdirSync(candidate).length > 0) continue;
			rmdirSync(candidate);
			removed.push(candidate);
		} catch {}
	}
	return removed;
}

/**
 * Consolidate known machine-managed layout generations. Each migration is independently guarded:
 * an unprocessed source stays with its owner for retry instead of being archived by the fallback.
 */
export function migrateAgentDirLayout(agentDir: string): void {
	try {
		migrateTrustState(agentDir);
	} catch {
		// Best-effort: startup must not fail because one straggler could not be relocated.
	}
	try {
		migrateLegacyContextStores(agentDir);
		pruneContextStores(agentDir);
	} catch {}
	// Try known sources directly, including streams absent from directory listings.
	const owned = new Set<string>([TRUST_FILE]);
	for (const [move, legacyName, target] of [
		[migrateLegacyAgentDirectory, "backups", configBackupsDir(agentDir)],
		[migrateLegacyAgentDirectory, "resource-profiles", directoryProfilesDir(agentDir)],
		[migrateLegacyAgentDirectory, "auto-learn", stateFile(agentDir, "legacy-layout", "auto-learn")],
		[migrateLegacyAgentDirectory, "tmp", stateFile(agentDir, "legacy-layout", "tmp")],
		[
			migrateLegacyAgentFile,
			"auth.json:Zone.Identifier",
			stateFile(agentDir, "legacy-layout", "sidecars", "auth.json.Zone.Identifier"),
		],
		[migrateLegacyAgentFile, "MEMORY.md.pi-managed.json", managedMemoryStateFile(agentDir, "MEMORY.md")],
		[migrateLegacyAgentFile, "USER.md.pi-managed.json", managedMemoryStateFile(agentDir, "USER.md")],
		[migrateLegacyAgentFile, "certificates.json", steeringCertificatesFile(agentDir)],
		[migrateLegacyAgentFile, "bots-and-teams.json", botTeamStoreFile(agentDir)],
		[migrateLegacyAgentDirectory, "follow-ups", ownerFollowUpsDir(agentDir)],
		[migrateLegacyAgentDirectory, "owner-rules", ownerRulesDir(agentDir)],
		[migrateLegacyAgentDirectory, "runtime", stateFile(agentDir, "runtime")],
	] as const) {
		owned.add(legacyName);
		try {
			move(agentDir, legacyName, target);
		} catch {}
	}
	try {
		for (const entry of readdirSync(agentDir, { withFileTypes: true })) {
			const { name } = entry;
			if (owned.has(name) || isCanonicalAgentRootEntry(name)) continue;
			try {
				if (entry.isDirectory()) {
					// The context and extension migrations own any unprocessed inputs.
					if (["context-gc", "context-artifacts", "commands", "tools", "hooks"].includes(name)) continue;
					const target = ["automator", "gh-scavenger", "trello"].includes(name)
						? extensionStateDir(agentDir, name)
						: stateFile(agentDir, "legacy-layout", name);
					migrateLegacyAgentDirectory(agentDir, name, target);
				} else if (entry.isFile()) {
					if (name.endsWith(".jsonl")) migrateRootSession(agentDir, name);
					else migrateLegacyAgentFile(agentDir, name, stateFile(agentDir, "legacy-layout", "root-files", name));
				}
			} catch {}
		}
	} catch {}
	for (const name of ["memory", "channels", "remote"] as const) {
		try {
			restoreArchivedRootEntries(agentDir, name);
		} catch {}
	}
	pruneEmptySessionNamespaces(agentDir);
}

/**
 * Check for deprecated hooks/ and tools/ directories.
 * Note: tools/ may contain fd/rg binaries extracted by pi, so only warn if it has other files.
 */
function checkDeprecatedExtensionDirs(baseDir: string, label: string): string[] {
	const hooksDir = join(baseDir, "hooks");
	const toolsDir = join(baseDir, "tools");
	const warnings: string[] = [];

	if (existsSync(hooksDir)) {
		warnings.push(`${label} hooks/ directory found. Hooks have been renamed to extensions.`);
	}

	if (existsSync(toolsDir)) {
		// Check if tools/ contains anything other than fd/rg (which are auto-extracted binaries)
		try {
			const entries = readdirSync(toolsDir);
			if (entries.some((e) => !e.startsWith(".") && !MANAGED_BINARIES.includes(e.toLowerCase()))) {
				warnings.push(
					`${label} tools/ directory contains custom tools. Custom tools have been merged into extensions.`,
				);
			}
		} catch {
			// Ignore read errors
		}
	}

	return warnings;
}

/**
 * Run extension system migrations (commands→prompts) and collect warnings about deprecated directories.
 */
function migrateExtensionSystem(cwd: string): string[] {
	const agentDir = getAgentDir();
	const projectDir = join(cwd, CONFIG_DIR_NAME);

	// Migrate commands/ to prompts/
	migrateCommandsToPrompts(agentDir, "Global");
	migrateCommandsToPrompts(projectDir, "Project");

	// Check for deprecated directories
	const warnings = [
		...checkDeprecatedExtensionDirs(agentDir, "Global"),
		...checkDeprecatedExtensionDirs(projectDir, "Project"),
	];

	return warnings;
}

/**
 * Print deprecation warnings and wait for keypress.
 */
export async function showDeprecationWarnings(warnings: string[]): Promise<void> {
	if (warnings.length === 0) return;

	for (const warning of warnings) {
		console.log(chalk.yellow(`Warning: ${warning}`));
	}
	console.log(chalk.yellow(`\nMove your extensions to the extensions/ directory.`));
	console.log(chalk.yellow(`Migration guide: ${MIGRATION_GUIDE_URL}`));
	console.log(chalk.yellow(`Documentation: ${EXTENSIONS_DOC_URL}`));
	if (!process.stdin.isTTY || !process.stdout.isTTY) {
		console.log();
		return;
	}
	console.log(chalk.dim(`\nPress any key to continue...`));

	process.stdin.setRawMode?.(true);
	process.stdin.resume();
	await waitForStdinEvent();
	process.stdin.setRawMode?.(false);
	process.stdin.pause();
	console.log();
}

/**
 * Run all migrations. Called once on startup.
 *
 * @returns Object with migration results and deprecation warnings
 */
export function runMigrations(cwd: string): {
	migratedAuthProviders: string[];
	deprecationWarnings: string[];
} {
	migrateAgentDirLayout(getAgentDir());
	const migratedAuthProviders = migrateAuthToAuthJson();
	migrateExplicitEnvVarConfigValues();
	migrateToolsToBin();
	migrateKeybindingsConfigFile();
	const deprecationWarnings = migrateExtensionSystem(cwd);
	return { migratedAuthProviders, deprecationWarnings };
}
