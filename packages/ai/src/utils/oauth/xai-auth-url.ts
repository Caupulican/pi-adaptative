/** Transport rules for Grok authentication URLs. */

export const XAI_LOCAL_ISSUER = "http://localhost:22255";

export function trustedXaiAuthUrl(raw: string, field: string, allowLoopbackHttp: boolean): URL {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(`Invalid xAI OAuth ${field}`);
	}
	const trustedProtocol =
		url.protocol === "https:" || (allowLoopbackHttp && url.protocol === "http:" && url.hostname === "localhost");
	if (!trustedProtocol || url.username || url.password || raw.includes("#")) {
		throw new Error(`Untrusted xAI OAuth ${field}`);
	}
	return url;
}

export function xaiIssuerBase(issuer: string): string {
	const base = issuer.replace(/\/+$/, "");
	const url = trustedXaiAuthUrl(base, "issuer", base === XAI_LOCAL_ISSUER);
	if (base.includes("?")) throw new Error("Invalid xAI OAuth issuer");
	return url.href.replace(/\/+$/, "");
}
