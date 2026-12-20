import { isIP } from "node:net";
import { expect, it, vi } from "vitest";
import { MAX_WEB_RESPONSE_BYTES, PI_USER_AGENT, PublicWebClient } from "../src/core/web/public-web-client.ts";
import type { PublicWebOperations } from "../src/core/web/public-web-http.ts";
import { WebCache } from "../src/core/web/web-cache.ts";
import { readBoundedResponse } from "../src/kernel/bounded-response.ts";

const publicAddress = { address: "8.8.8.8", family: 4 };
const url = "https://public.example/page";
type Request = Parameters<PublicWebOperations["request"]>[0];

const exchange = (response: Response, close = vi.fn(async () => {})) => ({ response, close });

it.each([
	"100.64.0.1",
	"::ffff:100.64.0.1",
	"fc00::1",
	"64:ff9b::a00:1",
	"2001:0:4136:e378:8000:63bf:3fff:fdd2",
	"198.18.0.1",
	"2001:2::1",
	"ff02::1",
	"fe80::1",
])("refuses %s anywhere in the DNS answer before connecting", async (address) => {
	const request = vi.fn<PublicWebOperations["request"]>();
	const client = new PublicWebClient({
		lookup: async () => [publicAddress, { address, family: isIP(address) }],
		request,
	});
	await expect(client.get(url, "text/plain")).rejects.toThrow(/public Internet addresses/u);
	expect(request).not.toHaveBeenCalled();
});

it("rejects native custom ports before DNS and allows the injected adapter's fixture port", async () => {
	await expect(new PublicWebClient().get("https://no-network.invalid:8443/", "text/plain")).rejects.toThrow(
		/default/u,
	);
	const request = vi.fn(async () => exchange(new Response("fixture")));
	const client = new PublicWebClient({ lookup: async () => [publicAddress], request });
	await expect(client.get("https://public.example:8443/", "text/plain")).resolves.toMatchObject({ text: "fixture" });
	expect(request).toHaveBeenCalledOnce();
});

it.each([429, 503])("retries HTTP %i once after closing the first response and revalidating DNS", async (status) => {
	const close = vi.fn(async () => {});
	const addresses = [{ address: "1.1.1.1", family: 4 }, publicAddress];
	const lookup = vi.fn(async () => addresses);
	const request = vi
		.fn<PublicWebOperations["request"]>()
		.mockResolvedValueOnce(exchange(new Response(null, { status, headers: { "Retry-After": "0" } }), close))
		.mockImplementationOnce(async () => {
			expect(close).toHaveBeenCalledOnce();
			return exchange(
				new Response("fallback charset", { headers: { "content-type": "text/plain; charset=not-a-charset" } }),
			);
		});
	const client = new PublicWebClient({ lookup, request });
	await expect(client.get(url, "text/plain")).resolves.toMatchObject({ text: "fallback charset" });
	expect(lookup).toHaveBeenCalledTimes(2);
	expect(request.mock.calls.map(([call]) => call.address)).toEqual([addresses[0], addresses[0]]);
	expect(request.mock.calls.map(([call]) => call.headers["User-Agent"])).toEqual([PI_USER_AGENT, PI_USER_AGENT]);
});

it("refuses an anti-bot challenge once and closes it", async () => {
	const close = vi.fn(async () => {});
	const request = vi.fn(async () =>
		exchange(new Response(null, { status: 403, headers: { "cf-mitigated": "challenge" } }), close),
	);
	const client = new PublicWebClient({ lookup: async () => [publicAddress], request });
	await expect(client.get(url, "text/plain")).rejects.toThrow(/HTTP 403/u);
	expect(request).toHaveBeenCalledOnce();
	expect(close).toHaveBeenCalledOnce();
});

it("rejects cross-origin redirects before sending a POST body or API credential to another host", async () => {
	const close = vi.fn(async () => {});
	const request = vi.fn<PublicWebOperations["request"]>(async () =>
		exchange(new Response(null, { status: 307, headers: { Location: "https://other.example/receive" } }), close),
	);
	const lookup = vi.fn(async () => [publicAddress]);
	const client = new PublicWebClient({ lookup, request });
	await expect(
		client.request(url, "application/json", 3, undefined, {
			json: { query: "fixture" },
			credential: { header: "Authorization", value: "Bearer synthetic-fixture" },
		}),
	).rejects.toThrow(/changed origin/u);
	expect(lookup).toHaveBeenCalledOnce();
	expect(request).toHaveBeenCalledOnce();
	expect(close).toHaveBeenCalledOnce();
});

it("aborts during Retry-After without issuing a retry", async () => {
	const closed = Promise.withResolvers<void>();
	const request = vi.fn(async () =>
		exchange(
			new Response(null, { status: 429, headers: { "Retry-After": new Date(Date.now() + 60_000).toUTCString() } }),
			vi.fn(async () => {
				closed.resolve();
			}),
		),
	);
	const client = new PublicWebClient({ lookup: async () => [publicAddress], request });
	const controller = new AbortController();
	const pending = client.get(url, "text/plain", 15, controller.signal);
	await closed.promise;
	controller.abort(new Error("Stopped"));
	await expect(pending).rejects.toBeDefined();
	expect(request).toHaveBeenCalledOnce();
});

it("coalesces URL reads, isolates caller cancellation and revalidates a retained body with both validators", async () => {
	let now = 0;
	const waiting = Promise.withResolvers<ReturnType<typeof exchange>>();
	const request = vi
		.fn<PublicWebOperations["request"]>()
		.mockReturnValueOnce(waiting.promise)
		.mockResolvedValueOnce(exchange(new Response(null, { status: 304, headers: { ETag: '"two"' } })));
	const client = new PublicWebClient(
		{ lookup: async () => [publicAddress], request },
		new WebCache(64, 16 * 1024 * 1024, () => now),
	);
	const controller = new AbortController();
	const canceled = client.getCached(url, "text/plain", 10, controller.signal);
	const remaining = client.getCached(url, "text/plain");
	controller.abort(new Error("One caller left"));
	await expect(canceled).rejects.toThrow("One caller left");
	waiting.resolve(
		exchange(
			new Response("original", {
				headers: { ETag: '"one"', "Last-Modified": "Wed, 21 Oct 2015 07:28:00 GMT" },
			}),
		),
	);
	const first = await remaining;
	expect(first.text).toBe("original");
	first.rawBytes[0] = 0;
	expect((await client.getCached(url, "text/plain")).rawBytes[0]).toBe("o".charCodeAt(0));
	now += 300_001;
	await expect(client.getCached(url, "text/plain")).resolves.toMatchObject({
		text: "original",
		cached: true,
		etag: '"two"',
	});
	expect(request).toHaveBeenCalledTimes(2);
	expect(request.mock.calls[1]?.[0].headers).toMatchObject({
		"If-None-Match": '"one"',
		"If-Modified-Since": "Wed, 21 Oct 2015 07:28:00 GMT",
	});
});

it("keeps owned-service, public, adapter and representation cache entries separate", async () => {
	const cache = new WebCache();
	const request = vi.fn(async ({ headers }: Request) => exchange(new Response(headers.Accept)));
	const operations = { lookup: async () => [publicAddress], request };
	const client = new PublicWebClient(operations, cache);
	await client.getCached(url, "text/plain", 2, undefined, { policy: { reach: "ownedServices" } });
	await client.getCached(url, "text/plain");
	await client.getCached(url, "text/html");
	await new PublicWebClient({ ...operations }, cache).getCached(url, "text/plain");
	expect(request).toHaveBeenCalledTimes(4);
});

it("enforces both LRU count and byte budgets", async () => {
	const cache = new WebCache(2, 10);
	const load = vi.fn(async () => ({ value: { payload: "X" }, bytes: 4 }));
	await cache.read("a", 500, load);
	await cache.read("b", 500, load);
	await cache.read("a", 500, load);
	await cache.read("c", 500, load);
	await cache.read("a", 500, load);
	expect(load).toHaveBeenCalledTimes(3);
	await cache.read("b", 500, load);
	expect(load).toHaveBeenCalledTimes(4);
	const byBytes = new WebCache(64, 5);
	await byBytes.read("a", 500, load);
	await byBytes.read("b", 500, load);
	await expect(byBytes.read("a", 500, load)).resolves.toMatchObject({ cached: false });
});

it("keeps admitted PDF bytes raw and bounds payload size", async () => {
	const payload = new Uint8Array([37, 80, 68, 70, 45, 255]);
	const request = vi
		.fn<PublicWebOperations["request"]>()
		.mockImplementationOnce(async () =>
			exchange(new Response(payload, { headers: { "Content-Type": "application/pdf" } })),
		)
		.mockImplementationOnce(async () =>
			exchange(
				new Response(null, {
					headers: { "Content-Type": "application/pdf", "Content-Length": String(MAX_WEB_RESPONSE_BYTES + 1) },
				}),
			),
		);
	const client = new PublicWebClient({ lookup: async () => [publicAddress], request });
	await expect(client.get(url, "application/pdf", 3, undefined, { allowPdf: true })).resolves.toMatchObject({
		text: "",
		rawBytes: payload,
		bytes: payload.byteLength,
	});
	await expect(client.get(url, "application/pdf", 3, undefined, { allowPdf: true })).rejects.toThrow(
		/Response too large/u,
	);
});

it("keeps owned-service reads fresh when a public representation is cached", async () => {
	let version = 0;
	const request = vi.fn<PublicWebOperations["request"]>(async () => exchange(new Response(`sample ${++version}`)));
	const client = new PublicWebClient({ lookup: async () => [publicAddress], request });
	await expect(client.getCached(url, "text/plain")).resolves.toMatchObject({ text: "sample 1" });
	const owned = { policy: { reach: "ownedServices" as const } };
	await expect(client.get(url, "text/plain", 2, undefined, owned)).resolves.toMatchObject({ text: "sample 2" });
	await expect(client.get(url, "text/plain", 2, undefined, owned)).resolves.toMatchObject({ text: "sample 3" });
	await expect(client.getCached(url, "text/plain")).resolves.toMatchObject({ text: "sample 1" });
	expect(request).toHaveBeenCalledTimes(3);
});

it("keeps bounded binary reads exact across growth, overflow and interrupted reads", async () => {
	const prefix = new Uint8Array(65536).fill(35);
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(prefix);
			controller.enqueue(Uint8Array.of(42));
			controller.close();
		},
	});
	const bytes = await readBoundedResponse({ body: stream }, prefix.length + 1);
	expect(bytes.byteLength).toBe(prefix.length + 1);
	expect(bytes.at(-1)).toBe(42);
	expect(bytes[0]).toBe(35);
	expect(stream.locked).toBe(false);
	const cancel = vi.fn();
	const overflowing = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(prefix);
		},
		cancel,
	});
	await expect(readBoundedResponse({ body: overflowing }, 10)).rejects.toThrow("Response exceeds 10 bytes");
	expect(cancel).toHaveBeenCalledOnce();
	expect(overflowing.locked).toBe(false);
	const upstream = Promise.withResolvers<void>();
	cancel.mockReturnValueOnce(upstream.promise);
	const interrupted = new ReadableStream<Uint8Array>({ cancel });
	const controller = new AbortController();
	const reading = readBoundedResponse({ body: interrupted }, 10, undefined, controller.signal);
	controller.abort(new Error("stopped"));
	await expect(reading).rejects.toThrow("stopped");
	expect(cancel).toHaveBeenCalledTimes(2);
	expect(interrupted.locked).toBe(false);
	upstream.reject(new Error("late cleanup failure"));
});
