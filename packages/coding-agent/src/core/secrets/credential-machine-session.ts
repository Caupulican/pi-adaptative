import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stateFile } from "../storage/agent-paths.ts";
import {
	type CredentialStorageProvider,
	type MachineCredentialSession,
	validSessionKey,
} from "./credential-manager.ts";
import { readBoundedCredentialFile } from "./credential-migration-source.ts";
import { parseDotenvDocument } from "./secret-dotenv.ts";

const MAX_BOOTSTRAP_FILES = 16;
const MAX_BOOTSTRAP_FILE_BYTES = 16 * 1024;
const PROVIDER_ENVIRONMENT_NAMES: ReadonlyArray<{
	name: "BWS_ACCESS_TOKEN" | "BW_SESSION";
	provider: CredentialStorageProvider;
}> = [
	{ name: "BWS_ACCESS_TOKEN", provider: "bitwarden_secrets_manager" },
	{ name: "BW_SESSION", provider: "bitwarden_password_manager" },
];

export interface MachineCredentialSessionDiscoveryOptions {
	environment?: NodeJS.ProcessEnv;
	candidateFiles?: readonly string[];
	signal?: AbortSignal;
}

function sessionFromVariables(read: (name: string) => string | undefined): MachineCredentialSession | undefined {
	for (const candidate of PROVIDER_ENVIRONMENT_NAMES) {
		const sessionKey = validSessionKey(read(candidate.name));
		if (sessionKey) return { provider: candidate.provider, sessionKey };
	}
	return undefined;
}

function sessionFromDocument(document: string): MachineCredentialSession | undefined {
	let variables: ReturnType<typeof parseDotenvDocument>["variables"] = [];
	try {
		variables = parseDotenvDocument(document).variables;
		const byName = new Map(variables.map((variable) => [variable.name, variable.value]));
		return sessionFromVariables((name) => byName.get(name));
	} catch {
		return undefined;
	} finally {
		for (const variable of variables) variable.value = "";
		variables = [];
	}
}

function machineConfigRoot(environment: NodeJS.ProcessEnv): string {
	return environment.XDG_CONFIG_HOME ? resolve(environment.XDG_CONFIG_HOME) : join(homedir(), ".config");
}

/** Raw session files have an explicit format; unrelated bootstrap documents remain dotenv-only. */
function passwordManagerSessionFiles(environment: NodeJS.ProcessEnv): string[] {
	return [
		...(environment.BW_SESSION_FILE ? [resolve(environment.BW_SESSION_FILE)] : []),
		join(machineConfigRoot(environment), "bitwarden", "session"),
	];
}

/** Find a machine-owned Bitwarden bootstrap without projecting its value into model-visible metadata. */
export async function discoverMachineCredentialSession(
	options: MachineCredentialSessionDiscoveryOptions = {},
): Promise<MachineCredentialSession | undefined> {
	if (options.signal?.aborted) return undefined;
	const environment = options.environment ?? process.env;
	const processSession = sessionFromVariables((name) => environment[name]);
	if (processSession) return processSession;

	const rawSessionFiles = new Set(passwordManagerSessionFiles(environment));
	const files = [...new Set((options.candidateFiles ?? []).map((path) => resolve(path)))].slice(
		0,
		MAX_BOOTSTRAP_FILES,
	);
	let passwordManagerSession: MachineCredentialSession | undefined;
	for (const file of files) {
		if (options.signal?.aborted) return undefined;
		let document = await readBoundedCredentialFile(file, MAX_BOOTSTRAP_FILE_BYTES, options.signal).catch(
			() => undefined,
		);
		if (document === undefined) continue;
		try {
			if (options.signal?.aborted) return undefined;
			let session: MachineCredentialSession | undefined;
			if (rawSessionFiles.has(file)) {
				const sessionKey = validSessionKey(document.replace(/\r?\n$/u, ""));
				if (sessionKey && /^[A-Za-z0-9+/_-]+={0,2}$/u.test(sessionKey)) {
					session = { provider: "bitwarden_password_manager", sessionKey };
				}
			} else {
				session = sessionFromDocument(document);
			}
			if (session?.provider === "bitwarden_secrets_manager") return session;
			passwordManagerSession ??= session;
		} finally {
			document = "";
		}
	}
	return passwordManagerSession;
}

/** Exact bootstrap files the runtime may consume and must deny to model-facing file tools. */
export function getMachineCredentialBootstrapFiles(
	agentDir: string,
	environment: NodeJS.ProcessEnv = process.env,
): string[] {
	const userHome = homedir();
	const configRoot = machineConfigRoot(environment);
	return [
		stateFile(agentDir, "secrets", "bws.env"),
		stateFile(agentDir, "secrets", "bw.env"),
		join(agentDir, "bws.env"),
		join(configRoot, "bws", "bws.env"),
		join(configRoot, "bws", "env"),
		join(configRoot, "bitwarden", "bws.env"),
		join(configRoot, "bitwarden-sm", "bws.env"),
		join(userHome, ".bws", "bws.env"),
		...passwordManagerSessionFiles(environment),
	];
}

/** Bounded machine roots searched for migratable credential files after the project tree. */
export function getMachineCredentialDiscoveryRoots(
	agentDir: string,
	environment: NodeJS.ProcessEnv = process.env,
): string[] {
	return [
		agentDir,
		...new Set(getMachineCredentialBootstrapFiles(agentDir, environment).map((path) => dirname(path))),
	];
}
