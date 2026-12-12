/**
 * The transports Pi ships. A built-in channel starts hands-off under an explicit `channels.<name>` policy unless a
 * deployment wrapper registered a provider of the same name (the wrapper's wins). Every other transport still comes
 * from a wrapper.
 */

import type { ChannelProvider } from "../gateways/channel-provider.ts";
import { boundedRedactedDiagnosticText } from "../security/secret-text.ts";
import type { ResolvedChannelPolicy } from "./channel-policy.ts";
import type { ChannelTransportOptions } from "./channel-transport.ts";
import { GMAIL_CHANNEL, GmailChannelProvider } from "./gmail-channel-provider.ts";
import { LINK_CHANNEL, LinkChannelProvider } from "./link-channel-provider.ts";
import { SLACK_CHANNEL, SlackChannelProvider } from "./slack-channel-provider.ts";
import { TELEGRAM_CHANNEL, TelegramChannelProvider } from "./telegram-channel-provider.ts";

export interface BuiltInChannelProviderDeps extends ChannelTransportOptions {
	readonly agentDir: string;
	/** The WebSocket constructor a socket transport (Slack) opens its connection with; the runtime's global one when omitted. */
	readonly webSocket?: typeof globalThis.WebSocket;
	readonly warn: (message: string) => void;
}

/** Whether `name` has a shipped transport. */
export function isBuiltInChannel(name: string): boolean {
	return name === TELEGRAM_CHANNEL || name === SLACK_CHANNEL || name === GMAIL_CHANNEL || name === LINK_CHANNEL;
}

/** The providers this module built: only these are Pi's own transports, however they were registered. */
const shippedProviders = new WeakSet<ChannelProvider>();

/**
 * Whether `provider` is a transport Pi ships, built by {@link createBuiltInChannelProvider}: its errors and start
 * rejections are Pi's own words. A wrapper's provider is not, whatever it declares, and neither is one that wraps a
 * shipped provider.
 */
export function isShippedChannelProvider(provider: ChannelProvider | undefined): boolean {
	return provider !== undefined && shippedProviders.has(provider);
}

/** Only a shipped transport may supply diagnostic text, even if a wrapper uses its name. */
export function shippedChannelDiagnostic(provider: ChannelProvider | undefined, error: unknown): string | undefined {
	if (!isShippedChannelProvider(provider)) return undefined;
	return boundedRedactedDiagnosticText(error instanceof Error ? error.message : String(error));
}

function buildShipped(channel: string, deps: BuiltInChannelProviderDeps): ChannelProvider | undefined {
	// Only Gmail uses the injected poll schedule. Every transport receives the send clock.
	const { timers: _poll, ...transport } = deps;
	if (channel === TELEGRAM_CHANNEL) return new TelegramChannelProvider(transport);
	if (channel === SLACK_CHANNEL) return new SlackChannelProvider(transport);
	if (channel === LINK_CHANNEL) return new LinkChannelProvider({ agentDir: deps.agentDir });
	if (channel === GMAIL_CHANNEL) return new GmailChannelProvider(deps);
	return undefined;
}

/** The shipped transport for `channel`, or undefined for a name that is not built in. Starts nothing by itself. */
export function createBuiltInChannelProvider(
	channel: string,
	_policy: ResolvedChannelPolicy,
	deps: BuiltInChannelProviderDeps,
): ChannelProvider | undefined {
	const provider = buildShipped(channel, deps);
	if (provider) shippedProviders.add(provider);
	return provider;
}
