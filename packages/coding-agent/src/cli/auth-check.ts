import { findEnvKeys, getEnvApiKey } from "@caupulican/pi-ai/env-api-keys";
import { getProviders } from "@caupulican/pi-ai/models";
import { getOAuthProvider } from "@caupulican/pi-ai/oauth";
import chalk from "chalk";
import { ModelRegistry } from "../core/models/model-registry.ts";
import { resolveCliModel } from "../core/models/model-resolver.ts";
import { AuthStorage } from "../core/storage/auth-storage.ts";
import type { StoredOAuthStatus } from "../core/storage/oauth-credential-status.ts";

export interface ProviderAuthReport extends Partial<Omit<StoredOAuthStatus, "status">> {
	provider: string;
	configured: boolean;
	source: "stored" | "session" | "runtime" | "environment" | "none";
	type?: "api_key" | "oauth";
	status: "valid" | "expired" | "expiring_soon" | "missing" | "error";
	tokenRefreshed?: boolean;
}

export interface AuthCheckOptions {
	provider?: string;
	model?: string;
	json?: boolean;
	noRefresh?: boolean;
}

export interface AuthCheckResult {
	success: boolean;
	providers: ProviderAuthReport[];
}

export function parseAuthCheckArgs(args: string[]): AuthCheckOptions {
	const options: AuthCheckOptions = {};
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--json") {
			options.json = true;
		} else if (arg === "--no-refresh") {
			options.noRefresh = true;
		} else if (arg === "--provider" && i + 1 < args.length) {
			options.provider = args[++i];
		} else if (arg.startsWith("--provider=")) {
			options.provider = arg.slice("--provider=".length);
		} else if (arg === "--model" && i + 1 < args.length) {
			options.model = args[++i];
		} else if (arg.startsWith("--model=")) {
			options.model = arg.slice("--model=".length);
		}
	}
	return options;
}

/** Upgrade stored, provider-owned model catalogs before CLI model selection on an online launch. */
export async function refreshStaleModelCatalogs(storage: AuthStorage): Promise<void> {
	const staleProviders: string[] = [];
	const seen = new Set<string>();
	for (const provider of storage.getOAuthProviders()) {
		if (seen.has(provider.id)) continue;
		if (!provider.modifyModels || storage.get(provider.id)?.type !== "oauth") continue;
		if (!storage.getAuthStatus(provider.id).oauth?.metadataStale) continue;
		seen.add(provider.id);
		staleProviders.push(provider.id);
	}
	const results = await Promise.all(
		staleProviders.map(async (providerId) => ({
			providerId,
			report: await checkProviderAuth(providerId, storage),
		})),
	);
	for (const { providerId, report } of results) {
		if (report.error || report.metadataStale) {
			console.error(`Could not refresh the ${providerId} model catalog. Using cached models.`);
		}
	}
}

/** Project only public status fields. Never run command-backed keys or account discovery here. */
function localProviderAuth(provider: string, storage: AuthStorage): ProviderAuthReport {
	if (storage.getRuntimeApiKey(provider)) {
		return { provider, configured: true, source: "runtime", type: "api_key", status: "valid" };
	}
	const stored = storage.get(provider);
	if (stored) {
		const { source, oauth } = storage.getAuthStatus(provider);
		const saved = {
			provider,
			configured: true,
			source: source === "session" ? ("session" as const) : ("stored" as const),
		};
		if (stored.type === "api_key") return { ...saved, type: "api_key", status: "valid" };
		if (oauth) return { ...saved, type: "oauth", ...oauth, tokenRefreshed: false };
		return { ...saved, status: "error", error: "Invalid stored credential" };
	}
	if (findEnvKeys(provider)?.[0] && getEnvApiKey(provider)) {
		return { provider, configured: true, source: "environment", type: "api_key", status: "valid" };
	}
	return { provider, configured: false, source: "none", status: "missing" };
}

export async function checkProviderAuth(
	provider: string,
	authStorage: AuthStorage,
	options: { noRefresh?: boolean } = {},
): Promise<ProviderAuthReport> {
	const initial = localProviderAuth(provider, authStorage);
	const original = authStorage.get(provider);
	if (
		options.noRefresh ||
		initial.type !== "oauth" ||
		original?.type !== "oauth" ||
		initial.status === "error" ||
		initial.source === "session" ||
		initial.refreshRefused ||
		(initial.status === "expired" && !initial.refreshable) ||
		(!initial.metadataStale && initial.status !== "expired" && initial.status !== "expiring_soon")
	)
		return initial;

	// The storage owner decides whether to rotate or update metadata under the provider lock. A logout,
	// replacement or new runtime override while it runs wins over a stale report, including on failure.
	const adapter = getOAuthProvider(provider);
	let resolved: string | undefined;
	try {
		resolved = await authStorage.getOAuthApiKey(provider);
	} catch {
		// Provider errors can include response bodies or secrets. Project a bounded diagnostic below.
	}
	const report = localProviderAuth(provider, authStorage);
	const current = authStorage.get(provider);
	if (report.type !== "oauth" || current?.type !== "oauth" || report.status === "error") return report;
	if (!adapter || adapter !== getOAuthProvider(provider)) return report;
	try {
		if (resolved && adapter.getApiKey(current) !== resolved) resolved = undefined;
	} catch {
		resolved = undefined;
	}
	if (!resolved) {
		if (current !== original || report.refreshRefused) return report;
		return { ...report, status: "error", error: "OAuth credential refresh failed" };
	}
	report.tokenRefreshed = current.access !== original.access || current.expires !== original.expires;
	if (report.metadataStale) {
		return { ...report, status: "error", error: "Provider account metadata could not be refreshed" };
	}
	return report;
}

export async function runAuthCheck(
	args: string[],
	storage: AuthStorage = AuthStorage.create(),
	modelRegistry: ModelRegistry = ModelRegistry.create(storage),
): Promise<AuthCheckResult> {
	const options = parseAuthCheckArgs(args);
	const providersToCheck = new Set<string>();
	const reports: ProviderAuthReport[] = [];

	if (options.provider) {
		providersToCheck.add(options.provider);
	} else if (options.model) {
		// Route through the same model resolver every other --model consumer uses, instead of
		// guessing the provider from string shape: a bare id like "gpt-4o" has no slash and is not
		// itself a provider name.
		const resolved = resolveCliModel({ cliModel: options.model, modelRegistry });
		if (resolved.model) {
			providersToCheck.add(resolved.model.provider);
		} else {
			reports.push({
				provider: options.model,
				configured: false,
				source: "none",
				status: "error",
				error: resolved.error ?? `No model matches "${options.model}"`,
			});
		}
	} else {
		for (const p of storage.list()) {
			providersToCheck.add(p);
		}
		for (const p of storage.getOAuthProviders()) {
			providersToCheck.add(p.id);
		}
		for (const p of getProviders()) {
			if (getEnvApiKey(p)) {
				providersToCheck.add(p);
			}
		}
	}

	const checked = await Promise.all(
		Array.from(providersToCheck)
			.sort()
			.map((provider) => checkProviderAuth(provider, storage, { noRefresh: options.noRefresh })),
	);
	reports.push(...checked);

	const success = reports.every(
		(r) =>
			r.status !== "error" && r.status !== "expired" && (options.provider || options.model ? r.configured : true),
	);

	if (options.json) {
		console.log(JSON.stringify({ success, providers: reports }, null, 2));
	} else {
		for (const r of reports) {
			const statusBadge =
				r.status === "valid"
					? chalk.green("✓ valid")
					: r.status === "expiring_soon"
						? chalk.yellow("▲ expiring soon")
						: r.status === "expired"
							? chalk.red("✗ expired")
							: r.status === "error"
								? chalk.red(`✗ error (${r.error})`)
								: chalk.dim("○ not configured");

			const details = [
				r.type ? chalk.dim(`[${r.type}]`) : "",
				r.source ? chalk.dim(`(source: ${r.source})`) : "",
				r.tokenRefreshed ? chalk.cyan("[refreshed]") : "",
				r.permanent ? chalk.dim("[no expiry]") : "",
				r.type === "oauth" ? chalk.dim("[local status]") : "",
				r.refreshRefused ? chalk.yellow("[refresh refused, sign in again]") : "",
				r.metadataStale ? chalk.yellow("[account metadata needs refresh]") : "",
				r.expiresAt ? chalk.dim(`expires: ${r.expiresAt}`) : "",
			]
				.filter(Boolean)
				.join(" ");

			console.log(`  ${chalk.bold(r.provider.padEnd(16))} ${statusBadge} ${details}`);
		}
	}

	return { success, providers: reports };
}

export async function handleAuthCommand(args: string[]): Promise<boolean> {
	if (args[0] !== "auth") return false;

	if (args[1] === "check") {
		const result = await runAuthCheck(args.slice(2));
		if (!result.success) {
			process.exitCode = 1;
		}
		return true;
	}

	if (args[1] === "--help" || args[1] === "-h" || !args[1]) {
		console.log(`Usage: pi auth check [options]

Inspect credentials and OAuth token status without starting an interactive session.

Options:
  --provider <name>   Inspect a specific provider
  --model <pattern>   Inspect the provider for a model pattern
  --json              Output report in JSON format
  --no-refresh        Read stored credentials without refreshing tokens or provider account metadata
  --help, -h          Show this help message
`);
		return true;
	}

	return false;
}
