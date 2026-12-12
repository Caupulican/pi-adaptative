/** Transport rules for Grok authentication requests. */
import { readBoundedResponseText } from "../../providers/account-request.ts";

export const XAI_LOCAL_ISSUER = "http://localhost:22255";
export const readXaiAuthBody = (response: Response) => readBoundedResponseText(response, 64 * 1024);

export async function fetchXaiAuth(url: string, init: RequestInit, caller?: AbortSignal): Promise<Response> {
	try {
		return await fetch(url, { ...init, redirect: "error" });
	} catch (error) {
		caller?.throwIfAborted();
		throw error;
	}
}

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
