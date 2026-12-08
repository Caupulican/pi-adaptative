import { XAI_CLIENT_CONFIG } from "./xai-client-config.generated.ts";

export const XAI_CLI_PROXY_BASE_URL = "https://cli-chat-proxy.grok.com/v1";
export const XAI_CLI_VERSION_HEADERS = { "x-grok-client-version": XAI_CLIENT_CONFIG.version } as const;

/** Exact reviewed Grok CLI images: a reported version alone cannot admit unreviewed OAuth or request headers. */
export const REVIEWED_XAI_INSTALLATIONS = Object.freeze([
	Object.freeze({
		version: "1.0.62",
		sha256: "2a46d9e4d7ebd7a9cff7f95716714b19dad5f21dd2a497822400b1fb128969aa",
	}),
	Object.freeze({
		version: "1.0.70",
		sha256: "22d281c5964c5444147328096ba2a221f3f0874c6858e27c825656a80f6e58e9",
	}),
	Object.freeze({
		version: "1.0.77",
		sha256: "b702950aa5827d855e493278ab6215a4e0f5bceb5bba6c6243a9f55cdd143b0a",
	}),
	Object.freeze({
		version: "1.0.85",
		sha256: "a8302a0651289f8b6e6cd519977c8cf7941ba2ad7dce6c674cd2a7b34cb4eb66",
	}),
	Object.freeze({
		version: "1.0.92",
		sha256: "add4d201dbf2c0bd6077a36feb55a76939de30bae48dbb06f16b2307d38ceacb",
	}),
	Object.freeze({
		version: "1.0.96",
		sha256: "1b4b99dd057eed06065988c046f3045bb3da27f698cc9a2e5d1f934b08f5ea1f",
	}),
	Object.freeze({
		version: "1.0.106",
		sha256: "73e6e0dcb737e85ead1f463073fae12662262493e4bbc4df5368042ae0bfa1cd",
	}),
]);

/** Headers shared by Grok inference and billing requests. */
export function xaiCliHeaders(userId?: string): Record<string, string> {
	return {
		...XAI_CLI_VERSION_HEADERS,
		"X-XAI-Token-Auth": "xai-grok-cli",
		"x-grok-client-mode": "interactive",
		...(userId ? { "x-userid": userId } : {}),
	};
}
