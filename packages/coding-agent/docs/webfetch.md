# Public web tools

`web_search` finds public pages using configured providers or Wikipedia by default. See [environment variables](usage.md#environment-variables) to enable Brave, Tavily, Exa, or SearXNG.

## Fetching pages

`webfetch` reads public pages and PDFs when the model and active profile allow it. The tool requires `network.http` on both root and worker surfaces.

```json
{"url":"https://example.com/docs","format":"markdown","timeout":30}
```

Use `url` for a single page or `urls` for a batch of up to eight pages. A batch runs up to four fetches at once and reports success or failure for each page. The deadline is per URL, defaults to 30 seconds, and accepts positive values up to 120 seconds. It covers DNS, redirects, any retry, and response-body consumption.

## Network boundary

Pi identifies itself as `Pi-Adaptative-WebFetch`. Access denials and anti-bot challenges end the request. An HTTP 429 or 503 response without a challenge may be retried once per destination, after its connection closes. The retry accepts `Retry-After` seconds or an HTTP date, with a five-second cap and the original deadline.

Public requests use HTTP on port 80 or HTTPS on port 443. Every DNS answer must be a public address. The connection uses a validated address while retaining the hostname for the Host header and TLS verification. Pi rechecks each redirect and retry, rejects loops and HTTPS-to-HTTP downgrades, and follows at most five redirects. The transport bypasses environment proxies.

Pi rejects credentials embedded in URLs. Fetching pages uses no cookies, authorization headers, browser state, or subresource requests. Authenticated search-provider requests require HTTPS and stay on the original origin.

## Reading pages

`format` accepts `markdown` (the default), `text`, or `html`. Markdown converts headings, links, code, and GitHub-flavored tables. HTML conversion selects the main readable content by default. Set `extractMain` to `false` to keep surrounding page text. When recursive conversion exceeds its complexity budget, Pi returns a linear text extract with a notice. Raw HTML is returned as data. A missing or invalid charset falls back to UTF-8.

The downloaded body is capped at 5 MiB, including expanded HTTP content. For supported unencrypted PDFs, Pi extracts text from plain and Flate-compressed streams within separate decompression and text limits. Scanned pages, custom font mappings, and unsupported PDF filters may yield incomplete or empty text.

- `outline: true` lists headings and offsets for Markdown or text. The result reports when the outline exceeds its heading or byte limit.
- `section` matches a heading name and returns that section through its next peer or parent heading.
- `cursor` resumes at the absolute character offset in the converted output. Use the returned `nextCursor` with the same conversion and section options.

Long results return a bounded page and can link a session artifact. Complete navigation results stay inline. The session frames web text as untrusted on direct calls and through Code Mode. Artifact retrieval applies the same trust classification to saved web content.

## Caching

The shared web cache keeps up to 64 entries and a 16 MiB payload budget. Responses can be reused for up to five minutes, subject to a shorter cache lifetime or storage restrictions set by the server. Identical in-flight requests can share a download. Conditional revalidation uses an ETag or Last-Modified validator when available, and HTTP 304 reuses the retained body.

Owned-service watches sample fresh responses outside the web cache. Session artifacts follow normal context retention.
