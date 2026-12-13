import { sha256Hex } from "../../kernel/utils/sha256.ts";
import type { ExtensionAPI } from "../extensions/types.ts";
import { type RuntimeIdentity, resolveIdentity } from "./identity.ts";
import { peerStanding } from "./incoming.ts";
import type { ChatMesh, ChatMeshStatus, DeliveryTarget } from "./mesh.ts";
import { AgentSendParameters, ListPeersParameters } from "./schemas.ts";
import { appendChatAudit, readChatIdentity } from "./state.ts";
import { normalizeAgentSendInput } from "./validation.ts";

export type ChatRuntime = {
	stateRoot: string;
	identity: RuntimeIdentity;
	mesh: ChatMesh;
	/** The reply-chain depth of the latest message each peer sent this agent. */
	inboundHops: Map<string, { hops: number; at: number }>;
};

export function currentChatIdentity(runtime: ChatRuntime): RuntimeIdentity {
	return resolveIdentity(runtime.identity, readChatIdentity(runtime.stateRoot));
}

export function meshLabel(status: ChatMeshStatus): string {
	if (!status.supported) return "unsupported";
	const transport = process.platform === "win32" ? "named pipe" : "unix";
	return status.brokerActive ? `${transport} broker` : status.connected ? `${transport} client` : "not connected";
}

function formatSendResult(targets: readonly DeliveryTarget[]): string {
	return [
		"pi-chat send result:",
		...targets.map((target) => `- ${target.target}: ${target.status}${target.reply ? ` (${target.reply})` : ""}`),
	].join("\n");
}

function toolNameTaken(pi: ExtensionAPI, name: string): boolean {
	try {
		return pi.getAllTools().some((tool) => tool.name === name);
	} catch {
		// Some runtimes forbid tool introspection while an extension loads; registration is then idempotent.
		return false;
	}
}

/** Registers `list_peers` and `agent_send` unless another extension already owns the name. */
export function registerChatTools(pi: ExtensionAPI, runtime: ChatRuntime): void {
	if (!toolNameTaken(pi, "list_peers")) {
		pi.registerTool({
			name: "list_peers",
			label: "List Peers",
			description: "List the pi-chat peer agents on this machine's local mesh with id, standing and busy state.",
			promptSnippet: "List pi-chat peers",
			parameters: ListPeersParameters,
			async execute(_toolCallId, params) {
				await runtime.mesh.start();
				const self = currentChatIdentity(runtime);
				const status = runtime.mesh.status();
				const peers = runtime.mesh.knownPeers(params.includeSelf);
				const lines = [
					`pi-chat mesh: ${meshLabel(status)}; ${peers.length} peer(s) shown`,
					`self: ${self.name} (${self.id})`,
					status.endpoint ? `endpoint: ${status.endpoint}` : undefined,
				].filter((line): line is string => line !== undefined);
				if (peers.length > 0) {
					lines.push("", "id | name (self-declared label) | standing | state | last seen");
					for (const peer of peers) {
						const state = runtime.mesh.peerState(peer);
						lines.push(
							`${peer.id} | ${peer.name} | ${peerStanding(peer)} | ${state} | ${peer.lastSeen ?? "unknown"}`,
						);
					}
				} else {
					lines.push("No peers are connected. Keep another pi session with pi-chat running for discovery.");
				}
				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: { self: { id: self.id, name: self.name, pcLabel: self.pcLabel }, peers, mesh: status },
				};
			},
		});
	}

	if (!toolNameTaken(pi, "agent_send")) {
		pi.registerTool({
			name: "agent_send",
			label: "Agent Send",
			description:
				"Send a text message to a peer found with list_peers, on this machine's local mesh. pi-chat is a message channel, not shared memory or a transcript; it executes nothing and is not encrypted, so send no secrets. Broadcasts are live only. A named peer that is off the mesh gets the message when its session is next on it, within 24 hours (status queued); send again with the same messageId to learn its fate. Busy, offline and timeout are normal delivery outcomes: report them instead of retrying blindly.",
			promptSnippet: "Message a pi-chat peer",
			parameters: AgentSendParameters,
			async execute(toolCallId, rawParams) {
				const input = normalizeAgentSendInput(rawParams);
				const messageId = input.messageId ?? `tool:${sha256Hex(toolCallId)}`;
				const result = await runtime.mesh.send({ ...input, messageId }, runtime.inboundHops);
				appendChatAudit(runtime.stateRoot, {
					kind: "agent_send",
					id: result.id,
					targets: result.targets.map((target) => ({ target: target.target, status: target.status })),
					expectReply: input.expectReply,
				});
				return { content: [{ type: "text", text: formatSendResult(result.targets) }], details: result };
			},
		});
	}
}
