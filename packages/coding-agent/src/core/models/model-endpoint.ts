import type { Api, Model } from "@caupulican/pi-ai";

const LOCAL_DNS_SUFFIXES = [".local", ".home.arpa", ".lan"] as const;

type Ipv4Octets = readonly [number, number, number, number];

function normalizeHostname(baseUrl: string): string | undefined {
	try {
		const raw = new URL(baseUrl).hostname.toLowerCase();
		const unbracketed = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
		const zoneIndex = unbracketed.indexOf("%");
		const withoutZone = zoneIndex === -1 ? unbracketed : unbracketed.slice(0, zoneIndex);
		return withoutZone.endsWith(".") ? withoutZone.slice(0, -1) : withoutZone;
	} catch {
		return undefined;
	}
}

function parseIpv4Octets(host: string): Ipv4Octets | undefined {
	const parts = host.split(".");
	if (parts.length !== 4) return undefined;
	const octets: number[] = [];
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return undefined;
		const value = Number(part);
		if (value > 255) return undefined;
		octets.push(value);
	}
	return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isPrivateIpv4Octets([a, b]: Ipv4Octets): boolean {
	if (a === 10 || a === 127) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 192 && b === 168) return true;
	if (a === 100 && b >= 64 && b <= 127) return true;
	if (a === 169 && b === 254) return true;
	return false;
}

function parseIpv6Hextets(host: string): number[] | undefined {
	const doubleColon = host.indexOf("::");
	if (doubleColon !== -1 && host.indexOf("::", doubleColon + 2) !== -1) return undefined;
	const expandSide = (side: string): number[] | undefined => {
		if (!side) return [];
		const parts = side.split(":");
		const out: number[] = [];
		for (let i = 0; i < parts.length; i++) {
			const part = parts[i]!;
			if (i === parts.length - 1 && part.includes(".")) {
				const ipv4 = parseIpv4Octets(part);
				if (!ipv4) return undefined;
				out.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
			} else {
				if (!/^[0-9a-f]{1,4}$/.test(part)) return undefined;
				out.push(Number.parseInt(part, 16));
			}
		}
		return out;
	};
	if (doubleColon === -1) {
		const groups = expandSide(host);
		return groups && groups.length === 8 ? groups : undefined;
	}
	const left = expandSide(host.slice(0, doubleColon));
	const right = expandSide(host.slice(doubleColon + 2));
	if (!left || !right) return undefined;
	const missing = 8 - left.length - right.length;
	if (missing < 1) return undefined;
	return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateIpv6Host(host: string): boolean {
	if (!host.includes(":")) return false;
	const g = parseIpv6Hextets(host);
	if (!g) return false;
	const isLoopback =
		g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1;
	if (isLoopback) return true;
	// Unique-local fc00::/7 or link-local fe80::/10
	if ((g[0]! & 0xfe00) === 0xfc00 || (g[0]! & 0xffc0) === 0xfe80) return true;
	// IPv4-mapped ::ffff:0:0/96
	const isIpv4Mapped = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff;
	if (isIpv4Mapped) {
		return isPrivateIpv4Octets([(g[6]! >>> 8) & 0xff, g[6]! & 0xff, (g[7]! >>> 8) & 0xff, g[7]! & 0xff]);
	}
	return false;
}

function isLoopbackHost(host: string): boolean {
	if (host === "localhost" || (host.endsWith(".localhost") && host.length > ".localhost".length)) return true;
	if (host === "::1") return true;
	const ipv4 = parseIpv4Octets(host);
	return ipv4 !== undefined && ipv4[0] === 127;
}

/** Strict same-machine loopback classification for process spawning, client-RAM residency, and local media. */
export function isLoopbackModelEndpoint(baseUrl: string): boolean {
	const host = normalizeHostname(baseUrl);
	return host !== undefined && isLoopbackHost(host);
}

/** Private-network classification (loopback, RFC1918, CGNAT/Tailscale, link-local, ULA, and local DNS suffixes). */
export function isPrivateNetworkModelEndpoint(baseUrl: string): boolean {
	const host = normalizeHostname(baseUrl);
	if (host === undefined) return false;
	if (isLoopbackHost(host)) return true;
	const ipv4 = parseIpv4Octets(host);
	if (ipv4) return isPrivateIpv4Octets(ipv4);
	if (isPrivateIpv6Host(host)) return true;
	return LOCAL_DNS_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length);
}

/** Local execution: a local-runtime provider or a loopback/LAN private-network endpoint. */
export function isLocalExecutionModel(model: Pick<Model<Api>, "provider" | "baseUrl">): boolean {
	if (model.provider === "ollama" || model.provider === "transformers" || model.provider === "llama-cpp") {
		return true;
	}
	return isPrivateNetworkModelEndpoint(model.baseUrl);
}
