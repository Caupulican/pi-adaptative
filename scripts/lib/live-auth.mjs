/** Live acceptance keeps each agent's writable login copy separate from the owner's file. */
import { chmodSync, copyFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const ownerAuthPath = () => join(homedir(), ".pi", "agent", "auth.json");

export function stageLiveAuth(agentDir, source = ownerAuthPath()) {
	const target = join(agentDir, "auth.json");
	copyFileSync(source, target);
	chmodSync(target, 0o600);
	return target;
}

/** Copies every OAuth login a run refreshed (a later expiry) from its auth file back into the owner's, atomically and mode 600. */
export function handBackLogins(ownerFile, authFile) {
	try {
		const owner = JSON.parse(readFileSync(ownerFile, "utf8"));
		const used = JSON.parse(readFileSync(authFile, "utf8"));
		let changed = false;
		for (const [provider, login] of Object.entries(used)) {
			const current = owner[provider];
			if (login?.type === "oauth" && current?.type === "oauth" && (login.expires ?? 0) > (current.expires ?? 0)) {
				owner[provider] = login;
				changed = true;
			}
		}
		if (!changed) return;
		const temporary = `${ownerFile}.${process.pid}.tmp`;
		writeFileSync(temporary, `${JSON.stringify(owner, null, 2)}\n`, { mode: 0o600 });
		renameSync(temporary, ownerFile);
	} catch {
		// An unreadable auth file hands back nothing; the owner's file is never rewritten from a partial read.
	}
}
