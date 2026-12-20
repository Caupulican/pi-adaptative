/**
 * `/remote`: the owner's side of the link between machines. Any machine can listen as a hub, join a hub, or both; nothing
 * here names a machine or a path.
 */

import { interfaceText } from "../../core/language/interface-text.ts";
import { hostDescription, type RemoteHubController } from "../../core/remote/hub-controller.ts";
import { type JoinLinkState, joinStateFor } from "../../core/remote/link-context.ts";
import { isMachineName } from "../../core/remote/protocol.ts";
import { enrollJoin, listJoins, parseAddress, removeJoin, renameIdentity } from "../../core/remote/registry.ts";
import { SEALED_FEATURE } from "../../core/remote/session-keys.ts";
import { type InspectionOverlayUi, presentInspectionReport } from "./components/inspection-overlay.ts";
import { isJobCommand, runJobCommand } from "./remote-job-commands.ts";

export interface RemoteCommandPort {
	readonly hub: RemoteHubController;
	/** Reads the channel policies again (a hub was joined or left). */
	reloadChannels(): void;
}

export interface RemoteCommandHost {
	readonly session?: object;
	readonly ui?: InspectionOverlayUi;
	showStatus(text: string): void;
	showWarning(text: string): void;
}

function isLoopback(host: string): boolean {
	return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

function joinStateText(link: JoinLinkState): string {
	const words = interfaceText().machines.remote;
	if (link.state !== "connected") return link.state;
	return link.features?.includes(SEALED_FEATURE) ? words.connected : words.connectedUnsealed;
}

function statusText(port: RemoteCommandPort): string {
	const words = interfaceText().machines.remote;
	const { hub } = port;
	const status = hub.status();
	const joins = listJoins(hub.agentDir);
	const fleet = new Map(hub.jobs?.machines.list().map((machine) => [machine.name, machine]));
	const machines =
		status.machines.length > 0
			? words.status.machinesSome(
					status.machines
						.map(
							(m) =>
								`${m.name} ${
									m.revoked
										? words.status.machineRevoked
										: m.connected
											? m.sealed
												? words.status.machineConnectedSealed + jobScope(m.name)
												: words.status.machineConnectedUnsealed
											: words.status.machineOffline
								}`,
						)
						.join(", "),
				)
			: words.status.machinesNone;
	function jobScope(name: string): string {
		const facts = fleet.get(name)?.facts;
		if (!facts) return "";
		if (!facts.accepts.jobs) return words.status.jobsOff;
		return words.status.readScope(facts.checkouts.map((c) => c.repoKey.slice(0, 12)).join(", "), facts.room);
	}
	const joined =
		joins.length > 0
			? words.status.joinedSome(
					joins
						.map((j) =>
							words.status.jobJoined({
								hubName: j.hubName,
								address: j.address,
								name: j.name,
								state: joinStateText(joinStateFor(hub.agentDir, j.address)),
							}),
						)
						.join(", "),
				)
			: words.status.joinedNone;
	return [
		words.status.thisMachine(status.name),
		status.listening
			? words.status.listening(status.listening.host, status.listening.port)
			: status.hostedBy
				? words.status.hostedBy(hostDescription(status.hostedBy))
				: words.status.notListening,
		machines,
		joined,
	].join("\n");
}

export async function runRemoteCommand(
	rawText: string,
	port: RemoteCommandPort,
	host: RemoteCommandHost,
): Promise<void> {
	const words = interfaceText().machines.remote;
	const usage = words.usage(interfaceText().machines.jobs.usage);
	const [, sub = "", ...rest] = rawText.trim().split(/\s+/);
	const { hub } = port;
	try {
		switch (sub) {
			case "":
			case "status":
				return presentInspectionReport(host.session, host.ui, "/remote", statusText(port), (body) =>
					host.showStatus(body),
				);
			case "listen": {
				const bound = await hub.listen(rest[1] ?? "127.0.0.1", rest[0] === undefined ? undefined : Number(rest[0]));
				const where = hub.status().listening;
				host.showStatus(
					`${words.listen.listening(where?.host ?? "127.0.0.1", bound)} ${
						where && !isLoopback(where.host) ? words.listen.publicNote : words.listen.loopbackNote
					}`,
				);
				return;
			}
			case "stop":
				await hub.stopListening();
				host.showStatus(words.listen.stopped);
				return;
			case "pair": {
				const [name, address = ""] = rest;
				const endpoint = parseAddress(address);
				if (
					rest.length !== 2 ||
					!isMachineName(name) ||
					!endpoint ||
					endpoint.host === "0.0.0.0" ||
					endpoint.host === "::"
				)
					return host.showWarning(words.add.pairUsage);
				const where = hub.status().listening;
				if (
					where &&
					(where.port !== endpoint.port ||
						(where.host !== endpoint.host && where.host !== "0.0.0.0" && where.host !== "::"))
				)
					return host.showWarning(words.add.differentListener(where.host, where.port));
				if (!where) await hub.listen(endpoint.host, endpoint.port);
				const { token } = hub.add(name);
				host.showStatus(words.add.added({ name, address, token, listening: true }));
				return;
			}
			case "add": {
				const name = rest[0] ?? "";
				if (!isMachineName(name)) return host.showWarning(words.add.usage(usage));
				const { token, address } = hub.add(name);
				host.showStatus(words.add.added({ name, address, token, listening: Boolean(hub.status().listening) }));
				return;
			}
			case "revoke": {
				const name = rest[0] ?? "";
				host.showStatus(hub.revoke(name) ? words.add.revoked(name) : words.add.unknown(name));
				return;
			}
			case "join": {
				const address = rest[0] ?? "";
				const legacy = rest.length === 3 && rest[2] === "--legacy";
				const token = rest.length === 2 || legacy ? enrollJoin(hub.agentDir, address, rest[1]!, legacy) : undefined;
				if (!token) return host.showWarning(words.join.usage);
				port.reloadChannels();
				// A joined machine runs the hub's jobs by default: placement and the runner start now, not at the next start.
				hub.jobs?.start();
				host.showStatus(words.join.joined({ hubName: token.hubName, address, name: token.name }));
				return;
			}
			case "leave": {
				const left = removeJoin(hub.agentDir, rest[0] ?? "");
				port.reloadChannels();
				host.showStatus(left ? words.join.left : words.join.notJoined);
				return;
			}
			case "name": {
				const identity = renameIdentity(hub.agentDir, rest[0] ?? "");
				host.showStatus(words.rename(identity.name));
				return;
			}
			default:
				if (isJobCommand(sub)) return await runJobCommand(sub, rest, hub, host);
				host.showWarning(words.unknownCommand(usage));
		}
	} catch (error) {
		host.showWarning(error instanceof Error ? error.message : words.failed);
	}
}
