## [Unreleased]

## [0.105.59] - 2027-01-02

### Added

- OAuth providers can implement `discoverModelCatalog` to refresh account-specific models. The xAI provider uses it to discover compatible Grok Responses models for the signed-in subscription.

### Changed

- Refreshed pricing in the bundled model catalog, including cached input prices for Kimi K3.2 Flash Flex on Fireworks.

## [0.105.58] - 2027-01-02

### Fixed

- Cache reservations now hand off on cancellation, expire even without waiting requests and preserve worker markers through trusted request copies. Anthropic skips shared reservations when the effective account cannot be established.
- File repair guidance now distinguishes reusing a retained operation at a corrected path from preparing an edit for an existing file.

## [0.105.57] - 2027-01-01

### Changed

- Updated the packaged Antigravity CLI profile to 1.6.7 and Command Code requests to 1.100.4.
- Refreshed model availability and pricing, including Kimi K3.2 Flash on Amazon Bedrock. Retired direct Moonshot routes for Kimi K2.6, K2.7 Code and K2.7 Code High Speed.

### Fixed

- Command Code sponsored events can no longer appear in assistant replies, trigger tool calls or change how a turn finishes.

## [0.105.56] - 2026-12-29

### Fixed

- Command Code manual sign-in now applies a 30-second deadline to API-key validation, including response body reads, while preserving cancellation.

## [0.105.55] - 2026-12-28

## [0.105.54] - 2026-12-26

### Changed

- Refreshed the model catalogs and pricing. Added Claude Fable 5.2 (EU) on Amazon Bedrock, GLM-5.4 and Hy4.1 flash on Fireworks, Hy4.1 flash on Hugging Face, Hy4.1 flash (TEE) on OpenRouter, Kimi K3.2 Flash on OpenRouter and Vercel AI Gateway, and SubQ Savant 1.4 and 1.5 on OpenCode.

### Removed

- Models no longer listed by their provider: Nemotron 3 Nano 30B A3B on Hugging Face, Inkling Small on Hugging Face and OpenRouter, and Kimi K2.7 Code and Kimi K2.7 Code High Speed on Vercel AI Gateway.

## [0.105.53] - 2026-12-24

### Changed

- Pi recognizes the reviewed Claude Code 2.1.358 Linux x64 and Windows x64 builds. Command Code generation and account requests now use protocol version 1.100.3.
- Refreshed the model catalogs and pricing. The catalogs now include Claude Sonnet 5.6 for Amazon Bedrock in India, Qwen4 35B-A3B, and the OpenRouter image models Nano Banana 3 (batch) and Riverflow V2.7 Pro.

## [0.105.52] - 2026-12-23

### Fixed

- Tool-argument validation constraint errors now append the schema field's `description` as `; Note: ...` when present.

## [0.105.51] - 2026-12-22

## [0.105.50] - 2026-12-21

### Added

- Added Claude Opus 5.6 (`claude-opus-5-6`) and Claude Sonnet 5.6 (`claude-sonnet-5-6`) catalog entries (`1M` context, `128k` max output, `defaultThinkingLevel: "medium"`, `xhigh`/`max` effort, `off: null`, `supportsTemperature: false`, and mandatory adaptive thinking detection by ID or display name).
- Added Amazon Bedrock inference profile entries for Claude Opus 5.6 (`global`, base, `us`, `eu`, `au`, `jp`) and Claude Sonnet 5.6 (`global`, base, `us`, `eu`, `au`, `jp`, `ca`) with global base pricing and 1.1x regional pricing until `models.dev` publishes them.

### Changed

- Marked `claude-sonnet-5-5` as `supportsTemperature: false` to match upstream catalog compatibility.
- Admitted reviewed Claude Code `2.1.354` digest (`90de4f327e39b750d9592f5c5254b398f43b5dbc6faa91dc688b7006966ed7e5`) and updated the packaged subscription identity to `claude-cli/2.1.354 (external, cli)`. OAuth endpoints, scopes, billing salt, and user-agent shape are unchanged.

### Fixed

- Amazon Bedrock Converse requests now omit `inferenceConfig.temperature` for Claude Opus 4.7+, Sonnet 5.5/5.6, and Haiku 5.5 via the shared `isAnthropicTemperatureUnsupportedModel` helper.

## [0.105.49] - 2026-12-21

## [0.105.48] - 2026-12-21

## [0.105.47] - 2026-12-21

### Fixed

- Claude Code's billing-attribution system block is now limited to stored subscription credentials and requests to Anthropic's direct API. A raw OAuth token sent through a custom endpoint or another provider keeps its prior routing and system blocks, as the 0.105.46 notes state.

## [0.105.46] - 2026-12-21

### Changed

- Command Code generate requests now carry the client's `x-cli-surface: cli` and `traceparent` headers (a caller-supplied value is kept, and one request's retries share one trace), and a session without an id starts with a UUIDv4 like the client. The project slug, workspace facts and taste learning stay unsent.
- xAI / Grok requests now match the captured Grok CLI 1.0.116 request identity: account-only `x-userid` (no `x-grok-user-id` or email on inference), a deterministic per-session `x-grok-conv-group-id`, a 1-based `x-grok-turn-idx`, a persisted `x-grok-agent-id` under the xAI data directory, a per-request W3C `traceparent` on inference POSTs, the `grok-shell/1.0.116 (<platform>; <arch>)` user agent on authenticated requests, and no `x-grok-deployment-id` or generic session-affinity headers on inference.

### Fixed

- The Claude Code version suffix no longer imports `node:crypto` statically, which broke the browser bundle check in CI.
- The Claude Code billing-attribution block now carries the version suffix that Claude Code derives from the first user text (characters 4, 7 and 20, a fixed salt, SHA-256 prefix), matching requests captured from Claude Code 2.1.353. `cch` stays `00000`; 2.1.353 sends a per-process value whose rule is not known.
- Direct Anthropic OAuth Messages requests now select the beta route and open with Claude Code's billing-attribution system block (reviewed client version, `cli` entry point, fixed `cch=00000`). Only Pi-owned OAuth requests gain the block, whatever their endpoint; API-key requests and caller-supplied SDK clients keep their system blocks, and custom endpoints keep their route.

## [0.105.45] - 2026-12-20

### Changed

- Added 74 text catalog entries and one image model. Removed 32 text catalog entries. Cloudflare AI Gateway no longer lists `claude-sonnet-4-5` or `o4-mini`, and OpenRouter no longer lists `z-ai/glm-4.5v`. Updated the SDK examples to select current models explicitly.
- Command Code catalog projection can include hidden entries on request. Entries with unknown prices carry `costDefaulted`. Anonymous conditional catalog requests expose HTTP 429 and 503 retry timing to the refresh owner.

## [0.105.44] - 2026-12-20

### Fixed

- Command Code now honors cancellation while reading a response body when a request timeout is configured.
- Importing providers no longer requires Web Crypto before the first xAI request.

## [0.105.43] - 2026-12-20

### Changed

- Recognize installed Claude Code 2.1.353 and AGY 1.6.1. Packaged subscription identity is now `claude-cli/2.1.353 (external, cli)` for Messages and usage, and `antigravity/cli/1.6.1`. OAuth grants and the user-agent shapes are unchanged. Command Code remains 1.99.1; its installed bundle matches the reviewed release.

## [0.105.42] - 2026-12-20

### Changed

- Updated xAI / Grok client identity to `1.0.116`, sent full session and request correlation headers with caller-override precedence (including `x-grok-user-id` and stripping stale user headers across account switches), enabled zstd request compression for large bodies on direct xAI endpoints with proxy/CA opt-out and plain-JSON fallback, recorded xAI response metadata headers as diagnostics, and parsed extended xAI billing metadata (`subscription_tier`, `isUnifiedBillingUser`, `billingPeriodStart`, `billingPeriodEnd`, and `history`).

## [0.105.41] - 2026-12-20

### Fixed

- Recognized "quota exhausted" provider error wording alongside "quota exceeded" so rate-limit waits and failovers classify accurately.
- Command Code requests now honor configured timeouts, recover cleanly from expired authentication including paused turns, and retry zero-output mid-stream drops without duplicating start events.
- xAI / Grok responses align the conversation header and prompt cache key while respecting caller overrides.
- OpenAI Codex WebSocket connections retry connection-limit closes and fall back cleanly when no output has been produced yet.

## [0.105.40] - 2026-12-18

### Changed

- Updated the Command Code adapter and bundled model catalog to 1.99.1. Native generation keeps one owner session across worker threads. Command Code’s compatible Chat, Responses and Messages endpoints now receive a conversation ID even when caching is off.

## [0.105.39] - 2026-12-17

## [0.105.38] - 2026-12-16

### Changed

- Command Code catalog generation and runtime discovery share model validation, aliases, plan hints and prices. Discovery rejects redirects and skips models that require an unsupported behavior profile.

## [0.105.37] - 2026-12-16

## [0.105.36] - 2026-12-16

### Changed

- Removed retired Daybreak model IDs from the OpenAI catalogs. Codex uses access programs on current models and reports account-specific availability.

## [0.105.35] - 2026-12-15

### Changed

- Refreshed the provider and image catalogs. Command Code publishes one row per visible priced model with provider-scoped aliases and plan hints. Full and targeted refreshes check removals by provider and model ID using public data.

### Fixed

- Kept unavailable OpenRouter prices distinct from known free rates. Image responses preserve provider-reported totals including zero, with separate cache read and write counts.

## [0.105.34] - 2026-12-14

### Changed

- Includes the bundled provider catalog refresh from the unpublished v0.105.33 tag.

## [0.105.33] - 2026-12-14

### Changed

- Refreshed model availability and pricing in the bundled provider catalog.

## [0.105.32] - 2026-12-13

### Changed

- Codex requests capture their tools once for streaming, continuation and diagnostics. Repeated tool searches reuse the current schema index and refresh it when definitions change.
- Refreshed the model catalog. OpenRouter and Command Code now share a marker for sign-ins with no expiry so clients can skip date conversion.
- Storage and message readers can import the shared value checks without loading the provider catalog.

### Fixed

- Replaying a retired tool name in Responses history no longer changes the names accepted for new calls.
- Tool search and cost estimates now pick up nested schema edits. Payload hooks can edit their own copy of a tool declaration without changing later requests.

## [0.105.31] - 2026-12-13

## [0.105.30] - 2026-12-13

### Changed

- Pi and provider selection now share the same list of thinking levels and effort order.

## [0.105.29] - 2026-12-12

### Added

- Refreshed the model catalog and updated the Codex client to 0.177.4. GPT-6.3-Astra on OpenAI Codex now advertises the optional `persistent` level.

## [0.105.28] - 2026-12-11

## [0.105.27] - 2026-12-11

## [0.105.26] - 2026-12-11

### Fixed

- Local OpenAI-compatible servers that answer with `exceed_context_size_error` are detected as context overflow, so the turn compacts instead of failing.

## [0.105.25] - 2026-12-11

### Changed

- Antigravity requests identify as AGY `1.5.28`, with its exact installation hash reviewed: the OAuth start, config, completion and scope-selection owners are unchanged from `1.5.26`, and the newly serialized token save has Pi's existing single-flight refresh as its analogue.
- Refreshed the generated text and image model catalogs from current provider sources: added Claude Mythos 5 through 5.2, GPT-5.6 Cyber and GPT-5.2 Chat on OpenRouter, Qwen3.8 Omni Flash on OpenCode, Muse Ember 1.1, SubQ Savant 1.4 and MiMo V2.6 on Command Code, GLM 5.3 Flex Spot and Kimi K3 Spot on Fireworks, batch variants of current Anthropic and OpenAI models, and the Nano Banana 3 image model; removed Stealth Tinsel Alpha, Flint 40B and Particle 1, which the sources no longer list.

## [0.105.24] - 2026-12-08

### Changed

- Refreshed the generated text and image model catalogs from current provider sources.
- Updated Antigravity, Command Code, and Grok request identities to client releases `1.5.26`, `1.96.0`, and `1.0.106`; recorded the exact reviewed Antigravity and Grok installation hashes.

### Fixed

- Consolidated scalar literal union (`const`/`enum`) validation errors so invalid fields list all allowed values together instead of reporting only the first branch.

## [0.105.23] - 2026-12-08

## [0.105.22] - 2026-12-07

## [0.105.21] - 2026-12-07

### Fixed

- Stabilized OpenAI Codex WebSocket transport and Responses fallback with clean connection lifecycle handling and bounded retry/recovery behavior.

## [0.105.20] - 2026-12-06

### Added

- Refreshed `models.generated.ts` and `image-models.generated.ts` model catalogs.
- Added the `discloseToolSchemas` helper so OpenAI Codex WebSocket, OpenAI Responses, and planner schema disclosure share one normalization boundary.

### Improved

- Synced OpenAI Codex transport, turn metadata, and websocket incremental handling with `rust-v0.176.0-alpha.25`.
- Aligned Command Code provider compatibility with CLI `1.95.0` `/v1/*` routing and request expectations.

### Fixed

- Fixed OpenAI Codex `input_image` payload validation and formatting to prevent `image_url must be valid base64` HTTP 400 errors.

## [0.105.19] - 2026-12-06

## [0.105.18] - 2026-12-05

## [0.105.17] - 2026-12-05

## [0.105.16] - 2026-12-03

## [0.105.15] - 2026-12-03

## [0.105.14] - 2026-12-03

### Fixed

- Requests with a shared cache prefix briefly wait for one writer. Failed writes make room for the next request, and slow writers stop holding followers after five seconds.
- Tool search loads deferred tools on demand. Supported Codex models can use native search.
- Anthropic can cache tool definitions separately when there is room alongside existing conversation cache markers.

## [0.105.13] - 2026-12-02

### Fixed

- Grok device authorization uses the HTTP 404 status immediately when switching to browser sign-in, even if the error body stalls.

### Changed

- Admitted the reviewed Claude Code `2.1.334` image and packaged its external CLI identity. The OAuth client, endpoints, redirect, and scopes are unchanged.

### Fixed

- Anthropic usage requests now send the Claude CLI user agent. Token refresh adopts a received account ID only when the stored credential has no established refresh token; existing rotations keep their stored account identity.
- Grok device sign-in falls back to browser sign-in only when the device authorization endpoint returns HTTP 404. Token polling errors surface in the current sign-in flow.
- Grok validates the issuer before OAuth discovery or token exchange, requiring HTTPS for remote issuers.
- Anthropic OAuth retains the server-reported refresh-token expiry. Rotation can shorten an existing deadline.

## [0.105.12] - 2026-12-02

## [0.105.11] - 2026-12-02

## [0.105.10] - 2026-12-02

## [0.105.9] - 2026-12-01

## [0.105.8] - 2026-11-30

## [0.105.7] - 2026-11-30

## [0.105.6] - 2026-11-30

## [0.105.5] - 2026-11-29

## [0.105.4] - 2026-11-29

## [0.105.3] - 2026-11-29

### Changed

- Refreshed the generated provider model catalog from live sources. New entries include Claude Haiku 5.5 and Sonnet 5.5 Canada profiles and Kimi K3/K3.1 India profiles on Amazon Bedrock, Gemini 4 Neon Fast on Vercel AI Gateway, OpenAI healthcare variants, and new Fireworks, Hugging Face, Together and OpenRouter models. Models the sources no longer offer were removed, including OpenAI `gpt-4`, `o1`, `o1-pro`, `o3-mini` and `o4-mini`, and several Cloudflare Workers AI models.
- OpenAI Codex models now follow the Codex 0.174.0-alpha.8 catalogue, and requests report that client version. GPT-6.1-Sol advertises a 500K context window. The 0.174 catalogue no longer lists Ultrafast for GPT-6.2 Sol and Astra, so Pi offers it only when the account's model listing does.
- Antigravity requests now identify as AGY 1.5.18. Its sign-in, callback, scopes and token persistence are unchanged for Pi; the native saved-token source only adds a nil-token guard and returns a copy of the token.
- Command Code requests now identify as client 1.93.4. Its sign-in, request headers, routes and model catalogue are unchanged from 1.93.2.

## [0.105.2] - 2026-11-27

## [0.105.1] - 2026-11-25

### Fixed

- Azure OpenAI Responses no longer sends a prompt cache affinity key when `cacheRetention` is `none`. The provider can still apply its own automatic caching.

## [0.105.0] - 2026-11-25

## [0.104.79] - 2026-11-25

### Changed

- Reuse unchanged provider request prefixes where the adapter can verify their identity. Extend incremental tool-argument parsing and schema feedback across the shared request path.
- Match the current Antigravity, Claude Code, Grok CLI, and Command Code sign-in behavior.

## [0.104.78] - 2026-11-23

### Changed

- Refreshed the generated provider model catalog, including entries for OpenCode, OpenRouter, and Z.AI.

## [0.104.77] - 2026-11-23

## [0.104.76] - 2026-11-22

## [0.104.75] - 2026-11-22

### Changed

- Updated the Command Code adapter to the 1.93.2 wire version. Its catalog now includes `thinkingmachines/inkling-2-mini` and can be refreshed from a local CLI catalog with `npm run sync:command-code-models -- --from-file <catalog.json>`.

### Fixed

- Claude Opus 5.5 uses adaptive thinking on the Anthropic API and defaults to medium effort where the provider catalog defers to the model. Pi no longer sends disabled or budget-based thinking to this model.

## [0.104.74] - 2026-11-22

## [0.104.73] - 2026-11-21

## [0.104.72] - 2026-11-20

## [0.104.71] - 2026-11-19

### Changed

- Compatible follow-up requests reuse accepted conversation and tool prefixes, including when an interrupted worker sends its closing report.

### Fixed

- Antigravity subscription discovery now accepts model lists up to 1 MiB and refreshes older cached catalogs. Gemini 4 Neon presets appear when the account advertises them.

## [0.104.70] - 2026-11-18

### Fixed

- Codex WebSocket continuations send the actual tool-search result on the next request. A synthesized placeholder previously caused a prefix mismatch and a full request after a tool search.

## [0.104.69] - 2026-11-17

### Added

- Added GPT-6.2 Sol and GPT-6.2 Astra to the OpenAI and Codex model catalogs.

### Changed

- Updated the Codex client identity to `0.171.0-alpha.12`.

## [0.104.68] - 2026-11-17

### Changed

- The generated model catalog follows the providers' current listings. Added since 0.104.67: LiquidAI d1.2, LiquidAI d1.2-ultra, Meta Muse Spark 1.2 Contributor, Meta Muse Spark 1.3 Contributor, OpenAI GPT-5.2 Chat, Sakana Namazu, and batch variants of current Anthropic and OpenAI models. MiniMax M3.1 Flash Free is no longer listed.
- Interactive Anthropic login requests `user:privacy_consents:write`, matching reviewed Claude Code 2.1.326, and OAuth message requests send `X-Claude-Code-Session-Id` when a safe session id is present. Refresh still asks for the six inference scopes. A legacy refresh that rewrites stored scopes keeps `user:privacy_consents:write` when it is already stored, and still keeps Design scopes.

### Fixed

- Google and Antigravity responses no longer fail with "Invalid Google cached token count" when the reported cached tokens exceed the prompt tokens. Usage follows the AGY `1.5.9` usage mapping: uncached input floors at zero and the cached count is kept as reported. The opening Antigravity leg also keeps prompt counts reported before the first candidate.
- Google usage reads a negative token count as zero instead of failing the response, as the AGY `1.5.9` usage mapping does. Non-integer counts still fail.
- Antigravity input no longer adds the tool-use prompt count, which AGY `1.5.9` never reads into input and Pi's Antigravity total already omits. Gemini API and Vertex still bill it as input.

## [0.104.67] - 2026-11-17

### Changed

- Admitted the reviewed Claude Code `2.1.326` image and packaged its CLI identity. The OAuth client, endpoints, and six active inference scopes are unchanged. The image's own production config registers `user:privacy_consents:write`; Pi does not add that scope.
- Admitted the reviewed AGY `1.5.9` image and packaged its CLI identity. Consumer OAuth, the redirect, the token host, and the Carbon and Hydrogen catalog aliases are unchanged.
- Packaged Grok CLI identity is `1.0.77`, the installed stable-channel image. The reviewed `1.0.85` image stays admitted. The ordinary-consumer client, its ten scopes, and the separate Team scope set are unchanged.
- The Codex client pin is `0.171.0-alpha.9` at checkout `b08fd8a6f175b932b9abd0df68b1fc5ba7674ea9`. The Codex catalogue slugs are unchanged, and the generated model catalog was refreshed from the current provider listings.

## [0.104.66] - 2026-11-16

## [0.104.65] - 2026-11-15

### Changed

- The generated text and image model catalogs follow the providers' current listings: models they added since the last release (among them Kimi K3.1 Pro, Gemini 4 Hydrogen, Recraft v4.1 Flash, HeyGen Decision 1 and Motif 3) are listed with their prices and limits, and models they no longer list are removed.

## [0.104.64] - 2026-11-13

### Changed

- Command Code's client version is 1.89.0 and the gateway, browser handoff, and plan table are unchanged.
- Admitted the reviewed Claude Code `2.1.323` image and packaged its CLI identity. The OAuth client, endpoints, and active inference scopes are unchanged. Production leaves `user:privacy_consents:write` inactive.
- Admitted the reviewed Grok CLI `1.0.85` image and packaged its CLI identity. The consumer client ID, ten consumer scopes, endpoints, and Team split are unchanged.

## [0.104.63] - 2026-11-13

### Fixed

- Antigravity OAuth keeps Gemini 4 Hydrogen XHigh. Discovery retains catalog thinking level 100 for `gemini-4-hydrogen-xhigh` and sends that level. Levels 1, 2, and 3 are unchanged. Catalog format 5 refreshes a stored catalog that omitted level 100. Pricing for an `-xhigh` alias uses the unsuffixed catalog model.

### Changed

- Admitted the reviewed AGY `1.5.8` image and packaged its CLI identity. Consumer OAuth and the fixed-level Carbon catalog path are unchanged.

## [0.104.62] - 2026-11-13

## [0.104.61] - 2026-11-13

### Added

- `materializeProviderRequest` accepts a tool-activation history, so harness tool-schema disclosure keeps tools activated by messages a request-only view no longer carries.

## [0.104.60] - 2026-11-13

## [0.104.59] - 2026-11-13

### Fixed

- Mistral responses are bounded before SDK buffering and validation, with per-frame SSE limits, bounded non-streaming bodies, backpressure, and cancellation. HTTP status and retry headers survive limit failures. Mistral resolves the patched Zod v4 dependency independently from consumers requiring Zod v3.
- Built-in provider refreshes preserve named and anonymous custom routing. API and OAuth defaults use an explicit base registration, while retiring a custom owner restores the current underlying registration.

## [0.104.58] - 2026-11-12

## [0.104.57] - 2026-11-12

## [0.104.56] - 2026-11-12

## [0.104.55] - 2026-11-12

## [0.104.54] - 2026-11-11

## [0.104.53] - 2026-11-11

### Changed

- Refreshed the generated model catalog from upstream provider listings.

### Fixed

- Command Code adapter: a session keeps one `config.date` across UTC midnight. The service substitutes `config.date` into its system prompt, so recomputing the UTC date on every request changed the prompt prefix at midnight and invalidated the session's prompt cache. A request that carries `sessionId` now pins the `YYYY-MM-DD` date seen on its first turn for the rest of the session (retaining up to 256 active sessions in memory with Web standard APIs only), and `CommandCodeOptions` and `CommandCodeRequestSettings` accept an optional `sessionDate` when a host wants to set or advance that date at a cold boundary.

## [0.104.52] - 2026-11-11

### Added

- Command Code account usage reader (`fetchCommandCodeAccountUsage`). Reads `GET /alpha/whoami?limits=1` alongside `/alpha/billing/credits`, `/alpha/billing/subscriptions`, and `/alpha/usage/summary` (each bounded by a 30-second timeout), mapping the service's plan tiers (`go`, `provider`, `pro`, `teams_pro`, `goat`, `max`, `ultra`, and their `individual-*` and versioned aliases), 5-hour, weekly, and organization windows, monthly included allowance, and purchased or free credit balances. Uses Web standard APIs only, with no Node-only imports, so browser bundles load it unchanged.

### Changed

- Synced reviewed OAuth and CLI compatibility profiles to Claude Code `2.1.322`, Google Antigravity `1.5.5`, and xAI Grok CLI `1.0.77`, and bounded Anthropic and xAI account-usage fetches with 30-second timeouts composed with any caller `AbortSignal`.

### Fixed

- Command Code adapter (`streamCommandCode`, `streamSimpleCommandCode`): `max_tokens` is always capped at `model.maxTokens` (`Math.min(settings.maxTokens ?? model.maxTokens, model.maxTokens)`), keeping caller and budget ceilings in force when reasoning is active while `streamSimpleCommandCode` defaults to `model.maxTokens` under reasoning when `maxTokens` is omitted; `body.threadId` and `x-session-id` carry the same RFC UUID across initial posts and `pause_turn` continuations (passing valid UUIDs through, deriving a deterministic RFC UUID via Web Crypto SHA-256 when a caller's `sessionId` is not already a UUID, or minting one UUID per turn when omitted); and streamed `tool-input-start`, `tool-input-delta`, and `tool-input-end` chunks are buffered per call so normal turns no longer emit `command_code_unread_events` for them and a turn cut off at `length` materializes any incomplete client tool call with `TRUNCATED_TOOL_INPUT_MESSAGE` instead of dropping it in silence.

## [0.104.51] - 2026-11-10

### Added

- Command Code adapter: a turn names the event kinds it did not read. The service can send kinds the adapter has no use for yet (a tool call's input streamed in parts, provider metadata) and may add kinds at any time; they used to be dropped in silence. A turn that saw one now carries one diagnostic on its message (`command_code_unread_events`): the kinds and how often each was seen, across all posts of the turn, at most 20 kinds named, no event content. A turn that read everything carries none.

### Fixed

- Command Code adapter: a used-up usage window of the plan ends the turn at once and says when it opens again. The service refuses with status 429 and names the window (`error.rateLimit.window`, or the words "usage limit for your plan") and its reset (`rateLimit.reset`, or an ISO time after "resets at"). The adapter used to pass this on as an ordinary rate limit, so a host retried a request that could not succeed for hours. The failure now carries the retry directive `do not retry` and the seconds until the reset. The shared quota wording also recognises a limit written with the verb first (`You've reached your 5-hour usage limit`), so hosts classify it as an exhausted quota (no retry, the model marked exhausted until the stated time, failover where one is configured) and not as a rate limit. An ordinary 429 is retried as before.

## [0.104.50] - 2026-11-10

### Fixed

- Command Code adapter: an OpenAI-family model can leave an optional tool parameter unset. The service applies strict function schemas to its OpenAI upstream, where every declared property is required, so such a model filled every parameter of every call with an invented value (a `read` with an outline mode, a column and a tail it did not mean). For a model whose catalogue family is OpenAI (`Model.upstream`, now read from the service's catalogue for its OpenAI, Anthropic and Google models) each tool's optional parameters are sent as nullable with one sentence telling the model to send `null` for what it does not set, and those nulls are removed before the tool call reaches the caller (`withNullableOptionals`, `dropNullOptionals`). Requests for every other model are unchanged.
- Command Code adapter: its transport failures are retried. A request that could not reach the service, a response with no stream, a stream that broke mid-answer, and a stream that ended (or was aborted by the service) before its finish event now carry an explicit retry directive, so a host that retries transient provider failures retries the turn instead of ending the run. A cancelled request is never marked for retry.
- Command Code adapter: a reasoning effort has room under the output cap. Reasoning counts inside `max_tokens` on this route, so a request that carries an effort other than `off` asks for the model's own output cap (as the service's client does) instead of the caller's per-response cap; a turn at a high effort could otherwise spend the whole cap reasoning and stop with `length` before any answer. Without an effort the caller's cap applies, bounded by the model's.
- Command Code adapter: a tool call's input is read in every shape the service sends it (an object, a list holding one object, JSON text of either, or nothing). An input that cannot be read as arguments (a list of several items, a number, text cut short) no longer becomes an empty argument object: the tool call carries an error message naming the shape, which the agent loop returns to the model instead of running the tool.

## [0.104.49] - 2026-11-10

### Added

- Command Code as a provider (`command-code`, API `command-code-generate`). Sign-in opens the Command Code page in the browser and takes the account's key on a loopback callback tied to that login by a state token (`commandCodeOAuthProvider`, `loginCommandCode`); `COMMAND_CODE_API_KEY` works as a plain key. The adapter (`streamCommandCode`, `streamSimpleCommandCode`, subpath `./command-code`) posts one streamed request per turn and reads the service's event lines into text, thinking and tool calls, with usage split into input, cache read and cache write. A stream that ends without its finish event is an error, a paused turn continues, and a call the service ran itself is not handed to the caller. No project path, file listing or git state is sent.
- The model catalog lists Command Code's models from the service's own public catalogue: context window, output cap, image input, list price with its context tiers, and the reasoning efforts each model takes. The generator reads it with the other live sources, so the daily catalog refresh follows it; `npm run sync:command-code-models` refreshes that one provider by hand.

### Changed

- `PI_MODEL_CATALOG_PROVIDER` can add a provider the committed catalog does not list yet: its section takes its place in the generator's provider order, and every other byte is preserved.

## [0.104.48] - 2026-11-10

## [0.104.47] - 2026-11-09

### Added

- `Tool.neverDefer`: a tool that sets it stays resident when schemas are deferred; it is never sent to a provider.
- Harness tool schema disclosure for providers without native tool search: when a request carries `tool_search` and enough tools, the search tool lists each deferred tool by name and one line, a search result returns the full schemas of what it loaded, and a loaded, called or forced tool is appended after the resident tools from the next request on. It runs in `materializeProviderRequest`, so `stream()`, `streamSimple()` and callers that materialize requests themselves get it, and it derives everything from the history, so every request of one history renders the same bytes.

### Changed

- Resident tools are chosen by an estimated schema-token budget (`DEFAULT_RESIDENT_TOOL_SCHEMA_TOKENS`) after the tools that declare `neverDefer`, instead of a fixed count and a fixed name list; `tool_search` does not count against it. `ToolSchemaDisclosurePlan` gains `mode` (`native`, `harness`, `disclosed`, `eager`), and the Anthropic and Codex adapters send their native search forms only in `native` mode.

## [0.104.46] - 2026-11-08

## [0.104.45] - 2026-11-08

## [0.104.44] - 2026-11-08

## [0.104.43] - 2026-11-08

## [0.104.42] - 2026-11-08

## [0.104.41] - 2026-11-07

## [0.104.40] - 2026-11-07

## [0.104.39] - 2026-11-07

## [0.104.38] - 2026-11-07

## [0.104.37] - 2026-11-07

## [0.104.36] - 2026-11-07

## [0.104.35] - 2026-11-06

## [0.104.34] - 2026-11-04

## [0.104.33] - 2026-11-04

## [0.104.32] - 2026-11-04

## [0.104.31] - 2026-11-04

## [0.104.30] - 2026-11-04

## [0.104.29] - 2026-11-04

## [0.104.28] - 2026-11-03

## [0.104.27] - 2026-11-03

### Added

- Added Antigravity stream continuation with bounded checkpoint recovery and cumulative token usage across resumed requests.

### Fixed

- Antigravity recovery honors caller retry limits, preserves initial authentication recovery, and refuses to replay output beyond the latest checkpoint.
- Anthropic account usage omits quota windows with explicitly unknown utilization while retaining valid numeric windows.

## [0.104.26] - 2026-11-01

### Changed

- Updated reviewed Claude and Antigravity subscription client identities and compatibility profiles to Claude Code `2.1.316` and AGY `1.4.12`.

## [0.104.25] - 2026-10-30

### Changed

- Updated reviewed provider client identities and OAuth compatibility profiles to Claude Code `2.1.314` and AGY `1.4.11`.

## [0.104.24] - 2026-10-30

## [0.104.23] - 2026-10-30

### Fixed

- Antigravity account models use matching upstream catalog prices and long-context tiers for API-equivalent usage estimates instead of defaulting every discovered model to zero cost. Unknown models remain unpriced.

## [0.104.22] - 2026-10-30

## [0.104.21] - 2026-10-30

## [0.104.20] - 2026-10-29

## [0.104.19] - 2026-10-29

## [0.104.18] - 2026-10-28

### Changed

- Updated reviewed provider client identities and OAuth compatibility profiles to Claude Code `2.1.312` and AGY `1.4.9`.

## [0.104.17] - 2026-10-28

### Added

- Added GPT-6.1 Terra for OpenAI, ChatGPT Codex, GitHub Copilot, OpenRouter, and Vercel AI Gateway, including upstream reasoning defaults, Responses Lite, and pricing.

### Changed

- Refreshed the generated model catalog from live upstream data and updated the Codex catalogue and account client version to `0.165.0` (`rust-v0.165.0`).
- Scoped and parallelized upstream catalog fetching, indexed generator metadata, buffered generated output, and removed the redundant runtime model-registry copy built at import.

### Fixed

- Parallel model-catalog checks now wait for every generator and temporary-directory cleanup before reporting a failure.
- Preserved valid provider-supplied Responses reasoning-token subtotals in usage details without adding them again to billed output or costs.

## [0.104.16] - 2026-10-27

### Changed

- Updated reviewed provider client identities to Claude Code 2.1.311, Grok CLI 1.0.70, and AGY 1.4.8; Claude's packaged OAuth fallback now follows the same reviewed release, and AGY and Grok identity sync now verify both executable version and reviewed SHA-256 digests before updating generated configs.

### Fixed

- Codex requests omit `service_tier` for standard processing instead of sending the unsupported `default` value.
- `getOAuthApiKey` now keeps unexpired credentials that only requested a `needsRefresh` upgrade in use when a non-rotating refresh attempt fails, and `refreshAnthropicToken` avoids duplicate `invalid_scope` retries when the fallback scope set matches the initial request while preserving existing scopes if a refresh response omits `scope`.

## [0.104.15] - 2026-10-27

## [0.104.14] - 2026-10-27

## [0.104.13] - 2026-10-26

## [0.104.12] - 2026-10-26

## [0.104.11] - 2026-10-26

### Changed

- Refreshed the generated model and image catalogs from live upstream data.

### Fixed

- The model-catalog drift check matches whole model ids (`claude-sonnet-4` no longer counts as a reference to `claude-sonnet-4-5`) and ignores released changelog sections and the catalog generators, so only real consumers of a removed id fail the weekly check.

## [0.104.10] - 2026-10-26

## [0.104.9] - 2026-10-26

## [0.104.8] - 2026-10-25

## [0.104.7] - 2026-10-25

### Changed

- Updated reviewed provider client identities to Claude Code 2.1.310, Grok CLI 1.0.62, and AGY 1.4.5; Claude's packaged OAuth fallback now follows the same reviewed release.

## [0.104.6] - 2026-10-23

### Fixed

- Codex tool search under Responses Lite (GPT-6 models) works again. The server delivers the search there as a plain function call, which was never captured, so every result went back as an empty `tool_search_output`: the model never received the tools it searched for and kept searching, and the empty output made the next websocket delta fail with "No tool output found for function call". Lite searches are now captured like native ones, and a delta that would carry an empty search output is sent as a full request instead.

## [0.104.5] - 2026-10-23

### Fixed

- Codex WebSocket sessions record the subscription rate-limit windows and credits. The server sends them as `codex.rate_limits` events (SSE carries them as response headers); they were dropped, so the host's provider limit state saw no `openai_codex_subscription_rate_limits` diagnostic on the default transport. The events are consumed and recorded as that same diagnostic.
- A Codex `cyber_policy` rejection with no server message now reads "This request has been flagged for possible cybersecurity risk.", as the Codex CLI does for the other policy codes.
- Codex client tool searches retain their native item IDs and captured schemas across SSE, WebSocket, and session replay. Rejected or cancelled searches return `tool_search_output` with an empty tools list. Server searches do not run locally. Historical results without captured schemas use an empty tools list; search again to load tools instead of reconstructing past results from the current registry.

## [0.104.4] - 2026-10-23

### Added

- `supportsToolSchemaDisclosure` accepts the `openai-codex-responses` API for GPT-6 models (`compat.supportsToolSearch` still overrides). The Codex adapter then sends the resident tools plus a client-executed `tool_search` spec, converts a `tool_search` call and its result to `tool_search_call` and `tool_search_output` items that carry the loaded definitions, and records the same `tool_schema_disclosure` diagnostic as the Anthropic adapter. Responses Lite groups the resident functions in its `functions` namespace next to the search spec.

## [0.104.3] - 2026-10-23

## [0.104.2] - 2026-10-23

## [0.104.1] - 2026-10-23

### Added

- `StreamOptions.requestGuard`: a synchronous host policy consumed at the last harness-owned provider handoff, after admission and credential loading. Throwing withholds the request and surfaces as a terminal stream error; asynchronous guards are rejected. The guard never reaches a provider, and `dispatchGuardedProviderRequest` is exported for providers that dispatch outside `stream`.

## [0.104.0] - 2026-10-21

### Added

- Added the account-gated Daybreak Blue model for ChatGPT Codex subscriptions, including its explicit Responses access-program selection.

### Changed

- Updated the Codex model protocol to 0.163.0, the reviewed Claude OAuth identity to 2.1.305, and the Antigravity client identity to AGY 1.4.1.

## [0.103.10] - 2026-10-15

## [0.103.9] - 2026-10-15

### Added

- Added the Jev 1.14 image-judgment catalog entry and image input metadata for direct TypeSafe models.
- Explicit `promptCacheMarkers` reservation (`systemPromptBlockIndices`, `toolsLast`, `messageIndices`) on `StreamOptions` and Anthropic request serialization, keeping total `cache_control` breakpoints within the four-marker provider ceiling.
- Exported `resolveCacheRetention` so hosts can read the active prompt-cache retention.

### Changed

- Updated Grok OAuth, inference, and account request identity to CLI 1.0.52 after native protocol review.

### Fixed

- Updated direct TypeSafe catalog pricing to the documented $0.042 per million input tokens with free output, including image usage.
- Preserved Anthropic OAuth account identity across token rotation and stopped retrying refresh tokens rejected as expired, revoked, or otherwise terminal.
- Preserved OpenAI Codex Responses WebSocket `previous_response_id` continuation across post-stream assistant `summary_text` redaction and omitted foreign-model `thinking` blocks when serializing OpenAI Responses input items.

## [0.103.8] - 2026-10-12

### Changed

- Updated Claude OAuth client identity to 2.1.296 for reviewed installations and packaged fallback compatibility.

## [0.103.7] - 2026-10-09

## [0.103.6] - 2026-10-07

## [0.103.5] - 2026-10-07

### Added

- Added cached local Claude discovery for OAuth identity, with reviewed installation checks covering login and refresh code and an explicit packaged fallback for unfamiliar installations.
- Added Claude Haiku 5.5 with adaptive thinking, all five effort levels, a 1M context window and 128K output.

### Changed

- Refreshed Anthropic OAuth request compatibility metadata and the model catalog from live upstream feeds, including OpenRouter.
- Centralized shared catalog feed projection and model-family fallback metadata.

### Fixed

- Pinned one compatibility snapshot through each OAuth operation and shared executable discovery with identity synchronization tools.
- Preserved ordered OpenRouter context pricing overrides in catalog cost tiers, including inherited rates for omitted prices.
- Preserved Vercel AI Gateway input, output and cache context pricing tiers.
- Reported model catalog totals after deduplication.
- Omitted unsupported temperature parameters for Claude Haiku 5.5.
- Applied adaptive thinking, native effort levels and prompt caching to Claude Haiku 5.5 on Bedrock.

## [0.103.4] - 2026-10-06

### Changed

- Refreshed Anthropic OAuth request compatibility metadata for inference and account usage.

## [0.103.3] - 2026-10-05

### Added

- Added Antigravity account plan, shared quota windows, reset times and AI credit balances.
- Preserved supplied Google usage breakdowns, billable units, tool-call statistics and Antigravity inference credits in per-response usage details.
- Retained supplied Anthropic reasoning, cache-TTL, server-tool, service-tier and inference-region usage details without double-counting token subtotals.

### Changed

- Updated the Antigravity client identity to AGY 1.2.17 and refreshed stored catalogs when their format or client version changes.
- Applied advertised adaptive thinking levels and fixed the GPT-OSS Medium preset identity.

### Fixed

- Counted Google tool-result prompt tokens without double-counting modality subtotals, and retained counts across partial usage events.
- Isolated cancellation between concurrent Antigravity project lookups and bounded discovery and inference error-body reads.
- Released bounded response readers on success, overflow and read failure.
- Bounded Anthropic OAuth responses, preserved body-timeout classification and settled callback-server failures during authorization.
- Preserved Anthropic seeded content and signed thinking through stream projection and replay; replaced signature deltas as the native client does.
- Reset Anthropic keepalive frames, enforced complete stream boundaries and cleaned up failed stream and response-hook bodies.
- Retained provider-reported costs, including zero and partial updates, across Anthropic and OpenAI-compatible usage paths; labeled unpriced Anthropic tiers as base-rate estimates.
- Bounded Grok OAuth response bodies and preserved response-body timeout causes; confirmed the current stable Grok 1.0.46 protocol identity against the local binary.

## [0.103.2] - 2026-10-05

### Changed

- Refreshed the text and image model catalogs against live upstream data, including current prices and limits, nine new image models, and the removal of one retired free text model.

## [0.103.1] - 2026-10-05

## [0.103.0] - 2026-10-04

### Breaking Changes

- Built-in API providers are no longer registered as a side effect of importing `stream.ts`/`register-builtins.ts`. Call `registerBuiltInApiProviders()` at the program root (the coding-agent CLI and `createAgentSession` do). A stream for an unregistered api still throws.
- `getModel(provider, id)` returns `Model<Api> | undefined` and `getModels(provider)` returns `Model<Api>[]`; the generated catalog is typed as data, so catalog regenerations no longer change the API's types and literal model ids are no longer checked at compile time.

### Fixed

- An xAI build-tier request whose build model is missing from the catalog now fails through the stream error path instead of throwing out of the stream function.
- Grok CLI identity synchronization accepts the installed CLI's release-channel suffix.

### Changed

- Refreshed Antigravity and Anthropic OAuth request identities from the inspected AGY 1.2.16 and Claude Code 2.1.289 binaries.

## [0.102.3] - 2026-10-04

### Added

- Added Grok subscription account usage with bounded responses and validated usage percentages, billing periods, and credit amounts.

### Changed

- Updated the packaged Antigravity CLI identity to version 1.2.14.

## [0.102.2] - 2026-10-02

### Added

- Added `sync:grok-identity` to refresh the Grok OAuth request version from the installed CLI.

### Fixed

- Prevented OpenRouter router pricing sentinels from becoming negative cost estimates and classified decision models by advertised output modality.
- Matched Grok CLI 1.0.46 OAuth request identity and routed subscription Grok 4.7 Fast preferences through the model override header, including authentication retries and response identity.
- Applied the Grok 4.7 Fast premium once, using the published 1.5x long-context rates.

### Changed

- Refreshed Anthropic OAuth request identity to the inspected Claude Code 2.1.287 installation.
- Refreshed the OpenRouter model catalog, including current prices, token limits, and reasoning metadata.

## [0.102.1] - 2026-10-01

## [0.102.0] - 2026-09-30

### Added

- Added host-only environment credential discovery for redaction, including Bedrock IAM, session and bearer credentials, without treating authentication status or profile names as secrets.

## [0.101.3] - 2026-09-30

### Fixed

- Replayed orphaned tool outputs from older compacted sessions as labeled historical evidence, preserving their content, error status and supported images without sending unmatched function outputs.

## [0.101.2] - 2026-09-30

## [0.101.1] - 2026-09-30

### Added

- Added GPT-6.1 Sol for OpenAI and ChatGPT Codex, including upstream reasoning defaults, Responses Lite, and pricing.
- Added advertised Codex service-tier metadata and Ultrafast requests with matching SSE/WebSocket routing hints, tier-aware socket reuse, and explicit base-rate cost estimates when tier pricing is unavailable.

### Changed

- Refreshed provider model catalogs and the Codex reference to upstream commit `b1e72963c3b71a9265a551e54beff078384efed9`, using released Codex CLI 0.159.0 for account model discovery.

## [0.101.0] - 2026-09-29

## [0.100.8] - 2026-09-29

### Changed

- Google Antigravity request identity is refreshed from the inspected native CLI binary.

## [0.100.7] - 2026-09-29

### Added

- Added Claude Sonnet 5.5 and refreshed the live provider catalogs, including OpenRouter.

## [0.100.6] - 2026-09-29

## [0.100.5] - 2026-09-28

## [0.100.4] - 2026-09-28

## [0.100.3] - 2026-09-28

## [0.100.2] - 2026-09-27

## [0.100.1] - 2026-09-27

## [0.100.0] - 2026-09-27

### Added

- Stream options carry an optional non-secret, host-only provider account scope for request admission and lifecycle correlation.
- Supported Claude requests can defer non-core tool schemas behind a bounded client-side search; unsupported models, small surfaces, custom SDK clients, and unverified endpoints keep every real schema eager and omit the synthetic search tool.

### Changed

- Google Antigravity requests identify as the locally installed AGY 1.2.11 client.

### Fixed

- Google Antigravity OAuth credentials refresh five minutes before expiry, matching AGY's browser OAuth clock-skew window for long-running sessions.
- OpenAI Codex WebSocket responses rejected with HTTP 401 use the same one-shot OAuth recovery path and request-wide recovery budget as SSE, including replacement credential headers and socket identity.
- OpenAI Codex WebSocket pooling binds reusable connections to their exact endpoint and handshake headers, preserves a busy predecessor through identity replacement, and fences stale idle-expiry callbacks.
- OpenAI Codex WebSocket streaming decodes binary frames in wire order and lets already-delivered terminal frames settle before a following close or error.
- OpenAI Codex treats malformed WebSocket frames as transport corruption, evicts their connection state, and falls back to SSE only before any response output is published.
- OpenAI Codex bounds WebSocket event frames and pending decode backlogs, rejecting oversized or stalled-frame amplification before decoder-owned memory can grow without limit.
- OpenAI Codex rejects malformed UTF-8 and bounds unterminated SSE lines, SSE frame line counts, and aggregate queued WebSocket payload bytes.

## [0.99.52] - 2026-09-26

## [0.99.51] - 2026-09-25

## [0.99.50] - 2026-09-25

## [0.99.49] - 2026-09-25

## [0.99.48] - 2026-09-25

## [0.99.47] - 2026-09-24

### Added

- Read-only account clients for OpenAI Codex usage (`getOpenAICodexUsage`: windows, additional limits, reached reason, inline reset count, spend-control monthly limit, credits), Anthropic OAuth usage (`getAnthropicOAuthUsage`) and OpenRouter credits and key limits (`getOpenRouterAccountUsage`). All three share one bounded transport that refuses redirects, caps responses at 256 KiB, reports failures by HTTP status only, and carries a bounded `Retry-After`.

### Changed

- OpenAI Codex login requests the Codex CLI's full scope set, adding `api.connectors.read` and `api.connectors.invoke`. Existing tokens keep refreshing unchanged.
- OpenAI Codex browser login state is 32 random bytes in unpadded base64url, as the Codex CLI generates it.
- OpenAI Codex credentials record the ID token's FedRAMP claim as `chatgptAccountIsFedramp`, and model, account and image requests for such an account send `X-OpenAI-Fedramp: true`. A refresh without an ID token keeps the flag for the same account; a refresh with one replaces it. Credentials stored before the claim was read send no header and need no new login. OAuth providers return credential-derived headers through `getRequestHeaders`; callers pass them as `credentialHeaders` (stream, image and account options) and `credentialHeadersFor` (stream options, for the key a rejected request is replayed with). The Codex header builder takes `X-OpenAI-Fedramp` only from `credentialHeaders`: request and model headers can no longer set or clear it, and a replay after auth recovery uses the recovered credential's headers instead of the rejected one's.
- An OpenAI Codex refresh refused for good (HTTP 401, `invalid_grant`, or an expired, reused or invalidated refresh token) throws `OAuthRefreshRejectedError` with the reason.
- Google Antigravity request identity is generated from the locally installed AGY version with `sync:agy-identity`.
- Google Antigravity login uses a 16-byte URL-safe random state in its authorization request.

### Fixed

- OpenAI Codex account and device-login errors no longer include response bodies, device codes or authorization codes.
- An OpenAI Codex request rejected with HTTP 401 is replayed once with the recovered key even when `maxRetries` is 0, instead of ending as "Failed after retries"; the replay no longer uses up a transient retry.
- A final OpenAI Codex HTTP error (such as a 400, or a 401 after the one auth replay) ends the request instead of being retried as a network failure; transient HTTP and network failures keep their retries.
- OpenAI Codex token exchange and refresh errors report the HTTP status and error code only, never the response body; token and device responses are read up to 64 KiB, and a network failure no longer repeats the underlying error text. A token response with a malformed ID token is refused, and so is a login exchange without one, as in the Codex CLI; a refresh may still omit it.
- OpenAI Codex browser login accepts ChatGPT's life-sciences onboarding state suffix, and a provider error on the callback ends the login instead of waiting for a manual code.

- Anthropic OAuth Messages and usage requests load their identities from a generated config updated with `sync:claude-identity`.
- A provider's long `Retry-After` remains available to shared admission after the immediate retry wait is refused.
- Bedrock requests with a named AWS profile use that profile even when an unrelated ambient bearer token is present.

## [0.99.46] - 2026-09-24

### Added

- Text tool-call parsing accepts the `<tool_call>name <arg_key>..</arg_key><arg_value>..</arg_value>` dialect.
- The faux provider reports per-request prefix reuse and the first divergence from the previous request.

### Fixed

- Codex in-stream usage-limit errors and OpenRouter key spending caps are classified as quota exhaustion.

## [0.99.45] - 2026-09-23

### Added

- `CLAUDE_CODE_OAUTH_TOKEN` is natively recognized for Anthropic OAuth, matching the standard Claude Code utility export.

### Fixed

- Anthropic inference requests correctly use the `claude-code/` prefix for the User-Agent to prevent intermittent 500 errors.
- A Claude model on Antigravity stays on the generate-content request the service translates. The stream's opening empty part is not an answer; the thought and the following text are.

### Changed

- Claude subscription requests identify as Claude Code 2.1.280. The login URL, client id, and scopes already match that client.
- Claude OAuth token refresh preserves the Design MCP connector scopes (`user:design:read` and `user:design:write`) introduced in Claude Code 2.1.280.

## [0.99.44] - 2026-09-23

### Changed

- The ChatGPT Codex provider lists exactly the models the Codex catalogue offers (GPT-5.5, GPT-5.6 Sol/Terra/Luna, GPT-6 Astra/Sol/Luna); GPT-5.2, GPT-5.3 Codex, GPT-5.3 Codex Spark, GPT-5.4 and GPT-5.4 mini are gone. Off clamps to each model's lowest catalogue level, since no Codex model offers `none`.
- A Codex token refresh is sent as a JSON grant, as the Codex CLI sends it; the access token's own `exp` claim is its expiry (`expires_in` only when the token has none), and a refresh that returns no refresh token keeps the current one.
- `OPENAI_CODEX_CLIENT_VERSION` is 0.156.1, the release the Codex catalogue is pinned from, so the account is asked for the models that release serves (GPT-6 Sol and Luna need 0.155.0).
- Tests that call live providers run only with `PI_LIVE_TESTS=1`; a key in the shell or in `~/.pi/agent/auth.json` no longer turns them on, including in the pre-commit hook.

### Added

- A Codex misalignment block carries its explanation and steer: the error message includes the explanation, and an `openai_codex_misalignment` diagnostic holds `{ errorType, detailedExplanation, steer }` for a host to offer continuation.
- ChatGPT Codex models come from the Codex CLI's own catalogue, pinned at release rust-v0.156.1 (`scripts/sync-codex-models.ts` writes `scripts/data/codex-models.json`): which models exist, their context window, image input, Responses Lite and reasoning levels, with Ultra sent as each model's own effort. Prices and the output cap come from models.dev's OpenAI listing, then OpenRouter's; a model neither lists is left out with a warning. This adds GPT-6 Sol and GPT-6 Luna.
- Codex responses report the account's credits (`x-codex-credits-*`) beside the usage windows in the `openai_codex_subscription_rate_limits` diagnostic.
- `listOpenAICodexAccountModels()`: the models a ChatGPT account may use with Codex, asked of the Codex models endpoint with the client version pi's Codex transport speaks (`OPENAI_CODEX_CLIENT_VERSION`).
- `Model.kind`: `"judge"` marks a System One engine (TypeSafe's Jev, directly or through OpenRouter) that answers typed questions and is never allocated to a conversation; the catalog generator sets it.
- `OAuthProviderInterface.needsRefresh(credentials)`: an optional provider hook that declares unexpired stored credentials stale (stored by an older provider version); `getOAuthApiKey` refreshes them like expired ones.

### Fixed

- An Antigravity rejection carries the service's status and message (bounded) instead of only the HTTP code, so the operator and the failure classifier can tell a bad request from a model the account cannot use.
- A Codex `slow_down` rejection is retried as a rate limit, as the Codex CLI does since 0.156.
- An incomplete Responses answer is a length stop only when the output cap ended it; a content filter is reported as an error with its reason.
- A Codex token exchange or refresh error never contains a token: echoed submitted values and token fields are redacted, and a response missing fields names the fields instead of printing the body.
- Google Antigravity models run at their own catalog thinking budget. Pi mapped its thinking level onto them, and the service rejects the `MINIMAL` level every Gemini model received with thinking off (HTTP 400) and any level on GPT-OSS. Each model now declares the one thinking level its budget stands for, and the answer's output cap runs on top of the budget, as Anthropic requires.
- Antigravity tools reach Claude and GPT models: their upstreams read only the OpenAPI `parameters` field, so Claude received no input schema (HTTP 400) and GPT called tools with no arguments. `Model.upstream`, from the catalog's backend, selects the field.
- An Antigravity stream that opens with a role-only event no longer fails as invalid content.
- The Antigravity project is resolved once per access token, as the native client does at startup, instead of before every request.
- Antigravity stores a catalog version with its discovered model catalog and treats an older one as stale, so a catalog written before thinking budgets and backends were persisted is re-discovered on first use.
- Claude and GPT via Antigravity accept goal-mode tools. The OpenAPI-subset `parameters` field rejected `const`, `exclusiveMinimum` and `$ref` (HTTP 400 on every request), and every `anyOf` came back from the upstream as an invalid input_schema; the schema is now translated into the subset (`const` as a one-value enum, exclusive bounds as inclusive ones, local `$ref` inlined, a `null` type member as `nullable`, a union as one schema).

## [0.99.43] - 2026-09-22

## [0.99.42] - 2026-09-22

## [0.99.41] - 2026-09-22

### Fixed

- The built-in xAI catalog test lists Grok 4.7 and Grok 4.7 Fast with Grok 4.5 and Grok 4.6.

### Added

- Native xAI catalog includes Grok 4.7 and Grok 4.7 Fast on the Responses path. Grok 4.7 uses the published 500k window, default effort high, and xhigh. Fast is the CLI catalog's twice-the-price variant. The OpenRouter catalog is refreshed from the live model list, including `x-ai/grok-4.7`.

## [0.99.40] - 2026-09-22

## [0.99.39] - 2026-09-22

### Changed

- xAI subscription OAuth and proxy requests use the inspected Grok CLI 1.0.40 identity: client version `1.0.40`, device referrer `grok-build`, and proxy mode `interactive`. Proxy requests send `x-userid` and `x-email` only when the token response includes those values.

## [0.99.38] - 2026-09-21

## [0.99.37] - 2026-09-21

## [0.99.36] - 2026-09-21

## [0.99.35] - 2026-09-21

## [0.99.34] - 2026-09-21

## [0.99.33] - 2026-09-20

## [0.99.32] - 2026-09-20

## [0.99.31] - 2026-09-20

## [0.99.30] - 2026-09-19

## [0.99.29] - 2026-09-18

### Added

- Pass HTTP status codes from Antigravity inference failures and propagate `onAuthRejection` recovery across xAI, Claude, and Antigravity streams.
- Union branch selection scores non-discriminator property signatures to target discriminator-less schemas during tool-call repair.

### Fixed

- Recover from 401 authorization rejection during stream creation across xAI, Claude, and Antigravity by requesting a replacement token and retrying once.
- Return undefined in union branch selection when discriminators exist on root schema but do not match uniquely, preserving discriminator isolation.
- Tool-repair schema traversal resolves into `anyOf`/`oneOf`/`allOf` union branches, enabling stringified JSON repair for union parameter schemas.
- xAI OAuth token requests and refreshes include the full 10-scope set matching Grok CLI 1.0.34 and pass device flow headers.

## [0.99.28] - 2026-09-18

### Added

- `TYPESAFE_API_KEY` lookup for the separate Jev review service without adding a selectable chat model.
- `PI_MODEL_CATALOG_PROVIDER` for refreshing one provider through the model generator while preserving the other committed provider sections.

### Changed

- Refreshed the OpenRouter model catalog, including new models, aliases, pricing, and limits. Entries use advertised reasoning efforts and defaults.

### Fixed

- OpenRouter moving aliases inherit target-model compatibility while retaining their own wire IDs and pricing. Mandatory reasoning and Mercury tool-use restrictions remain enforced.
- GitHub Copilot GPT-6 models use Responses and the supported GPT reasoning controls instead of falling through to the older Chat Completions route.
- Model catalog refreshes stop before publication when a source request fails, returns an unsuccessful HTTP status, or produces no usable models, preserving the existing catalog.
- Claude OAuth callback denials with matching state terminate login and release the listener, including when manual input remains pending; stale or missing state cannot cancel another login.
- Subscription token refresh margins preserve a usable interval for short-lived tokens instead of triggering a new refresh on every request.
- Concurrent OAuth refreshes share work only for the same provider adapter and refresh token, including rejected-key recovery. Storage retains its captured adapter through lock acquisition, preventing credentials or failures from crossing accounts or replacement adapters.
- Antigravity refresh owns its submitted credential snapshot and exposes completed credentials through a typed error when later account discovery fails, retaining the discovery cause without putting tokens in error serialization.
- Antigravity model discovery skips malformed individual entries while retaining valid advertised models, preventing unrelated catalog metadata from aborting subscription login or refresh.
- Claude subscription OAuth retains granted scopes, migrates plugin and project access, preserves custom-client identity, and retries a rejected scope migration once with the original grants. Hosted callback fallback, cancellation, token validation, and safe token diagnostics cover both login and refresh.
- Anthropic subscription login honors cancellation through manual input, callback waiting, and token exchange, and closes its callback listener before accepting another login.
- Anthropic, Antigravity, and xAI token acceptance shares validated credential construction; malformed tokens and invalid lifetimes cannot enter storage, and short lifetimes do not backdate expiry. Anthropic token errors omit raw response bodies.
- Subscription request metadata follows the inspected Claude Code 2.1.273, Grok CLI 1.0.34, and AGY 1.2.4 client versions.
- xAI device authorization and token exchange reject redirects and honor cancellation before requests and after responses.

## [0.99.27] - 2026-09-16

## [0.99.26] - 2026-09-16

## [0.99.25] - 2026-09-16

### Fixed

- Skill load of an excluded or ineligible name is a discarded policy refusal.

## [0.99.24] - 2026-09-15

### Fixed

- OAuth authorization input accepts quoted callback URLs and trailing newlines.

## [0.99.23] - 2026-09-15

## [0.99.22] - 2026-09-15

### Added

- Independent Antigravity subscription provider with OAuth refresh, model discovery, streaming, and native tool-call handling.

### Fixed

- Subscription OAuth authorization, callback-state isolation, refresh-token retention, and request compatibility.
- Bedrock credential resolution and SSO recovery consistently use the selected AWS profile.
- Antigravity registration and lean entry points no longer load unused provider SDKs or the full model catalog at startup.

## [0.99.21] - 2026-09-13

- Lockstep release with pi-adaptative 0.99.21; no package-specific API changes.

## [0.99.20] - 2026-09-13

## [0.99.19] - 2026-09-12

### Changed

- A provider error's formatted text carries the provider's stated reset as "retry after N seconds" when a `retry-after-ms` or `retry-after` response header, or a structured `availability.retry_after` body field, gave one (`NormalizedProviderError.retryAfterMs`), so a classifier that only sees the message learns the true delay instead of guessing.
- The Codex Responses adapter sends reasoning effort `off` explicitly when no level was requested; left unset, the backend applied its own default effort (hand-ported from upstream).

## [0.99.18] - 2026-09-11

### Added

- `getOAuthApiKey`'s refresh failure carries the provider's own error as its `cause`, so hosts can name the real reason (HTTP status, `invalid_grant`, network) instead of the generic wrapper text.
- Tool repair catalogue entries `nulInReplacement` (`PI_NUL_IN_REPLACEMENT` → `nul_in_replacement`) and `nulInContent` (`PI_NUL_IN_CONTENT` → `nul_in_content`): the edit/write NUL guards keep their diagnostic, discard the attempt, and tell the model to re-send the identical replacement or content without the NUL rather than reach for a shell.
- Tool repair catalogue entry `readEncodingRequired` (`PI_READ_ENCODING_REQUIRED` → `read_encoding_required`): a read-specific diagnostic that keeps its text and tells the model to re-read with the named encoding or declare the charset, distinct from the edit contract's `encoding_corruption`.

## [0.99.17] - 2026-09-11

## [0.99.16] - 2026-09-10

## [0.99.15] - 2026-09-10

## [0.99.14] - 2026-09-10

## [0.99.13] - 2026-09-08

## [0.99.12] - 2026-09-08

## [0.99.11] - 2026-09-08

## [0.99.10] - 2026-09-08

## [0.99.9] - 2026-09-08

## [0.99.8] - 2026-09-08

## [0.99.7] - 2026-09-08

## [0.99.6] - 2026-09-07

## [0.99.5] - 2026-09-07

## [0.99.4] - 2026-09-07

## [0.99.3] - 2026-09-07

## [0.99.2] - 2026-09-06

### Fixed

- Preserved split CRLF delimiters across empty stream chunks and added bounded character-window records without losing oversized source-line counts.

## [0.99.1] - 2026-09-06

## [0.99.0] - 2026-09-06

## [0.98.5] - 2026-09-06

## [0.98.4] - 2026-09-06

### Changed

- Provider failures that never produced an HTTP response now keep the transport reason from the SDK's `cause` chain (for example `Connection error. [fetch failed → ECONNRESET socket hang up]`), so a dropped proxy connection, a DNS failure and a timeout are distinguishable in the session record.

## [0.98.3] - 2026-09-05

### Changed

- Updated Grok CLI OAuth requests to match the installed v1.0.13 subscription client identity.

## [0.98.2] - 2026-09-05

## [0.98.1] - 2026-09-05

### Changed

- Updated pinned provider SDKs, HTTP proxy agents, TypeBox, and Vitest dependencies. The minimum Node.js version is now 24.20.0.

### Fixed

- Kept OpenAI Responses and Codex request service tiers on the shared supported-tier contract when upgrading the OpenAI SDK, preserving existing pricing behavior.
- Preserved UUIDv7 compatibility with current browser crypto types and Anthropic OAuth test isolation with Vitest 5.
- Deduplicated TypeBox's false-schema diagnostics for forbidden additional properties while retaining independent validation failures.

## [0.98.0] - 2026-09-05

### Added

- Registered the native OpenAI Codex Images adapter for ChatGPT OAuth generation and editing, with fixed endpoint routing, bounded content validation, cancellation, and no API-key fallback or automatic request replay.

### Fixed

- Codex GPT-6 Astra `ultra` now sends `xhigh`, matching Codex's `multi_agent_reasoning_effort` override. Ultra is a local orchestration mode, not a literal wire effort; this corrects the 0.97.27 entry. Explicit `max` remains `max`, and GPT-5.6 Sol/Terra Ultra remains mapped to `max`. SSE and WebSocket regressions cover the distinction; selecting Ultra does not itself reproduce Codex's automatic delegation policy.
- Codex authentication validates header-bound credentials before constructing headers, preventing malformed credential values from appearing in construction errors.

## [0.97.27] - 2026-09-03

### Added

- GPT-6 Astra on the OpenAI and Codex providers (`gpt-6-astra`). From the OpenAI model page of 2026-09-03: $10 input, $1 cached input, $12.5 cache write and $50 output per million tokens, 2x input and cache and 1.5x output above 272k input tokens (carried as a `cost.tiers` entry, the advertised window stopping at the threshold as for GPT-5.6), 128,000 max output, prompt caching, text and image input, reasoning `low` through `max` on the API with `medium` as the default. The Codex entry, from Codex's bundled catalogue of the same day, adds the Responses Lite contract, `low` as the default and `ultra` as Astra's own wire effort ("maximum reasoning with automatic task delegation") on top of `max`; it mirrors the list prices since ChatGPT plans are not billed per token. The GPT-5.6 cache contract (explicit cache mode, caching off when retention is none) applies to GPT-6. The table entry is a fallback: models.dev takes over the moment it lists the model. Codex still hides Astra from its own picker while it rolls out, and the `openai-codex` default stays GPT-5.6 Sol.

## [0.97.26] - 2026-09-03

### Fixed

- GPT-5.6 catalog prices follow models.dev again. The generator's launch-day table for the family overrode the catalogue, so the 2026-07-30 Terra and Luna price cut never landed (per million input/output: Sol 5/30 → 4/20, Terra 2.5/15 → 2/12, Luna 1/6 → 0.2/1.2; cache read and write follow). The table now only backs the family while the catalogue lags a launch, and the Codex GPT-5.6 entries mirror the listed OpenAI prices instead of carrying their own copy.
- The catalogue carries models.dev context tiers as `cost.tiers`. Every GPT-5.4, 5.5 and 5.6 entry prices a request whose total input exceeds 272k tokens at the long-context rate for the whole request (input, cache read and cache write ×2, output ×1.5); the legacy `longContextPricing` field is no longer emitted. Tiers published for other providers (Anthropic on Bedrock, GitHub Copilot and OpenCode, Google, xAI, Azure) are carried the same way.
- Direct OpenAI GPT-5.6 entries advertise the 272k short-context window, like GPT-5.4 and 5.5 and Codex's own catalogue; a `models.json` override can raise it and the retained tier prices what runs above the threshold.
- GPT-5.6 requests with cache retention `none` send `prompt_cache_options: { mode: "explicit" }` with no breakpoints, which neither reads nor writes the cache, so one-shot requests such as compaction and branch summaries stop paying the 1.25× cache-write charge. Requests with retention keep the implicit 30-minute mode.

### Changed

- Model catalog refreshed from live sources (2026-09-03).
- The `skill_not_eligible` repair guidance fits the 180-character teaching budget again.

## [0.97.25] - 2026-09-02

## [0.97.24] - 2026-09-02

## [0.97.23] - 2026-09-01

## [0.97.22] - 2026-09-01

## [0.97.21] - 2026-08-31

## [0.97.20] - 2026-08-29

## [0.97.19] - 2026-08-29

## [0.97.18] - 2026-08-29

## [0.97.17] - 2026-08-28

## [0.97.16] - 2026-08-28

## [0.97.15] - 2026-08-28

## [0.97.14] - 2026-08-28

## [0.97.13] - 2026-08-28

## [0.97.12] - 2026-08-28

## [0.97.11] - 2026-08-28

## [0.97.10] - 2026-08-28

### Fixed

- OpenAI Responses replay now keeps foreign tool-call ids so resumed turns can match requestId-dissociated tool starts.

## [0.97.9] - 2026-08-26

## [0.97.8] - 2026-08-26

## [0.97.7] - 2026-08-26

## [0.97.6] - 2026-08-26

### Fixed

- Preserved every replayed Anthropic signed-thinking block byte-for-byte across long Amazon Bedrock conversations, preventing late-history signature rejection after newer assistant turns.

## [0.97.5] - 2026-08-25

## [0.97.4] - 2026-08-25

### Fixed

- Preserved latest-assistant Anthropic signed thinking text byte-for-byte during Amazon Bedrock replay while retaining exact redacted-thinking bytes and existing normalization elsewhere.

## [0.97.3] - 2026-08-25

## [0.97.2] - 2026-08-25

## [0.97.1] - 2026-08-25

### Added

- Added countable provider retry attempt telemetry and classified first-class `ProviderRateLimitError` failures upon retry exhaustion while preserving redacted retry directives.

### Breaking Changes

- Retired npm publication; this package is now a private workspace component shipped only inside Pi Adaptative standalone releases.

## [0.97.0] - 2026-08-24

### Fixed

- Improved tool-call validation guidance for union roots and literal values, generated bounded validator-safe examples, and preserved bounded malformed-JSON location context through text-protocol recovery.

## [0.96.5] - 2026-08-24

## [0.96.4] - 2026-08-23

### Fixed

- Defaulted OpenRouter `stealth/ox-alpha` to the text tool-call protocol because native tools return empty `network_error` completions.
- Marked Ox Alpha thinking `off` unsupported so Pi does not send `reasoning.effort: none`, which OpenRouter 400s as mandatory reasoning.

## [0.96.3] - 2026-08-23

### Fixed

- Treated OpenRouter native network failures as errors instead of persisting empty successful assistant responses.

## [0.96.2] - 2026-08-23

### Fixed

- Preserved provider `Retry-After`, `x-should-retry`, and structured OpenRouter `availability.retryable` / `availability.retry_after` guidance across final assistant errors, and enforced `retry.provider.maxRetryDelayMs` before handing failures to agent-level recovery.
- Exposed `max` reasoning for OpenRouter's `stealth/ox-alpha` catalog entry instead of silently clamping `--thinking max` to `high`.

## [0.96.1] - 2026-08-22

### Added

- Added OpenRouter's `stealth/ox-alpha` model to the generated catalog.

### Changed

- Refreshed generated provider catalogs from their live upstream sources.

### Fixed

- Normalized Cloudflare AI Gateway Anthropic passthrough entries to native hyphenated model IDs when upstream catalogs expose dotted aliases.

## [0.96.0] - 2026-08-22

## [0.95.0] - 2026-08-22

## [0.94.1] - 2026-08-21

### Fixed

- Projected object-union tool schemas into Bedrock-compatible object roots for Anthropic models while retaining the authoritative local validation schema.

## [0.94.0] - 2026-08-21

## [0.93.19] - 2026-08-21

### Fixed

- Fixed Amazon Bedrock tool requests by normalizing object-shaped root schemas to Bedrock's required `type: "object"` form and rejecting unsupported non-object tool inputs before transport.

## [0.93.18] - 2026-08-21

## [0.93.17] - 2026-08-21

## [0.93.16] - 2026-08-20

## [0.93.15] - 2026-08-20

### Fixed

- Fixed SuperGrok subscription requests missing the installed CLI authentication-response header, which caused valid retained sessions to fail during token generation.

## [0.93.14] - 2026-08-20

## [0.93.13] - 2026-08-20

## [0.93.12] - 2026-08-20

## [0.93.11] - 2026-08-20

### Changed

- Updated Grok CLI OAuth requests to match the installed v1.0.5 subscription client identity.

## [0.93.10] - 2026-08-19

## [0.93.9] - 2026-08-19

### Added

- Added `ToolErrorKind` and an optional `errorKind` on `ToolResultMessage`, so a persisted transcript distinguishes a tool that could not run from one that ran and reported a negative operation status. Absent is read as `tool_failure`.

## [0.93.8] - 2026-08-19

## [0.93.7] - 2026-08-18

## [0.93.6] - 2026-08-18

### Fixed

- Classified broad-search policy rejections before the generic operation-rejected entry so recovery guidance retains the exact broadSearch="route-to-file" escape route for every emitted reason variant.

## [0.93.5] - 2026-08-17

### Fixed

- Marked catalogued file-not-found failures to retain their path-bearing diagnostic for agent recovery.

## [0.93.4] - 2026-08-17

## [0.93.3] - 2026-08-17

## [0.93.2] - 2026-08-17

### Fixed

- Centralized model image-capability projection so provider transport, token admission, and request-body budgeting cannot diverge.

## [0.93.1] - 2026-08-17

### Fixed

- Sent the required Grok CLI proxy identity, authentication-mode, and model-routing headers for xAI OAuth subscription requests.

## [0.93.0] - 2026-08-16

### Added

- Added provider-neutral service-tier forwarding through the simple streaming path, including xAI Priority Processing with `serviceTier: "priority"`.

### Changed

- Updated the official Anthropic, AWS Bedrock, Google GenAI, Mistral, and OpenAI SDKs to their current releases.

### Fixed

- Classified Google GenAI's `TOO_MANY_TOOL_CALLS` terminal reason as a provider error.
- Routed xAI OAuth subscriptions through the Grok CLI proxy and matched its Responses request and replay schema while keeping API-key models on the public xAI API.
- Matched GPT-5.6 ChatGPT-subscription Responses Lite payloads to the current Codex client, including explicit message items, namespaced non-strict tools, and omission of empty developer instructions.
- Preserved `strict: null` on legacy Codex Responses tools while omitting the field only for the Grok CLI transport.
- Removed empty object-property names recursively from outbound Amazon Bedrock tool-call replays without mutating stored assistant arguments or valid empty objects.

## [0.92.0] - 2026-08-15

## [0.91.4] - 2026-08-15

## [0.91.3] - 2026-08-15

### Fixed

- Reused the Responses message and function-call blocks created on `output_item.added` when later items arrive before `output_item.done`, so xAI/Grok no longer persist the same status sentence or tool call twice.

## [0.91.2] - 2026-08-15

## [0.91.1] - 2026-08-15

## [0.91.0] - 2026-08-14

### Fixed

- Settled `EventStream.result()` when `end()` races a fast stream that never pushed `done`/`error`, so `complete()` cannot hang. A text-protocol wrapper that sees the inner iterator end without a terminal event now emits that same error.
- Delivered a fully parsed assistant stream even when the caller abort signal races the terminal push or the iterator throws after a successful terminal event, so a completed-only or otherwise already-finished response is not rewritten as `aborted`.
- Materialized assistant text, reasoning, and tool calls from Responses `response.output` and from `output_item.done` when incremental `added`/`delta` events were skipped, so fast or coalesced streams no longer land as empty turns.
- Classified goal owner-authorization failures so recovery treats them as policy, not unknown tool errors.
- Classified mutually exclusive tool arguments (`Provide exactly one of …`) as invalid arguments and ineligible skill loads as `skill_not_eligible`.

## [0.90.12] - 2026-08-14

## [0.90.11] - 2026-08-14

## [0.90.10] - 2026-08-14

## [0.90.9] - 2026-08-14

## [0.90.8] - 2026-08-14

### Fixed

- Matched the operation-rejected repair classification against the tool-owned marker at line start instead of any substring of tool output, so embedded mentions in stdout no longer discard real failures.
- Preferred the xAI device-code response's `verification_uri_complete` (https-validated) so `/login xai` opens with the user code prefilled, mirroring the existing Kimi Code device flow.
- Honored a device-code poller's server-provided `slow_down` interval instead of only applying the RFC 8628 +5s bump, and added an opt-in wait before the first poll so a device flow doesn't poll before the user has had a chance to open the verification link; xAI's OAuth login now uses both.
- Set `reasoning.encrypted_content` on every xAI Responses request once reasoning is active, not only when a reasoning effort was explicitly requested, so grok-4.5 and grok-4.6 requests made with no explicit effort no longer silently drop encrypted reasoning across turns.

### Added

- Marked Anthropic, OpenAI Codex, GitHub Copilot, xAI, and Kimi Code OAuth providers as subscription-backed (`isSubscription`) and gave xAI and Kimi Code a login-selector label (e.g. "Sign in with SuperGrok or X Premium"), so subscription-only UI and billing logic can distinguish them from OpenRouter's OAuth flow, which exchanges for a permanent API key rather than a subscription.

### Changed

- Made model catalog generation hermetic by default: live pricing fetch requires PI_FETCH_MODELS=1, and a check:model-catalog script (run on a weekly schedule) fails on drift or removal of repo-referenced model ids.
- Removed the hardcoded grok-3 / grok-3-fast / grok-code-fast-1 re-seed from the model catalog generator now that the live feed carries current xAI models.
- Routed grok-4.6 through the xAI Responses API (same as grok-4.5), including encrypted reasoning, default `high` effort, and the `xhigh` effort level.
- Dropped retired and redundant native xAI catalog entries so the built-in list is grok-4.5 and grok-4.6.

## [0.90.7] - 2026-08-13

## [0.90.6] - 2026-08-12

## [0.90.5] - 2026-08-12

## [0.90.4] - 2026-08-12

## [0.90.3] - 2026-08-12

### Fixed

- Classified tool-owned pre-execution policy rejections as one-turn `operation_rejected` feedback so corrected or independent work can continue without retaining a false runtime failure.
- Reported the exact forbidden nested-property path and `forbidden` expected type for closed-schema tool arguments instead of mislabeling the valid parent object as the wrong type.

## [0.90.2] - 2026-08-11

## [0.90.1] - 2026-08-11

## [0.90.0] - 2026-08-11

## [0.89.0] - 2026-08-11

## [0.88.0] - 2026-08-11

### Fixed

- Preserved the text-tool protocol option through pre-materialized provider requests so history serialization remains correct without duplicating the primer.

## [0.87.0] - 2026-08-11

### Added

- Added reusable provider-request materialization and exact admitted-context streaming, including text-only tool primers and protocol guards.

### Changed

- Reduced text-only tool-protocol input with one compact activation steer and compact tool-result guidance while preserving user messages byte-for-byte.

## [0.86.17] - 2026-08-10

## [0.86.16] - 2026-08-10

## [0.86.15] - 2026-08-10

### Added

- Added `unchangedRetryLimit` policy and `getToolExecutionUnchangedRetryLimit` helper to tool execution error catalogue for machine-readable bounded unchanged-retry rules.

### Changed

- Changed missing-file and edit-text-mismatch catalogue entries to expose stable semantic failure codes for tool-owned recovery contracts.

### Fixed

- Retained Gemini 2.0 Flash in the generated Google model catalogue when upstream metadata omits it.

## [0.86.14] - 2026-08-09

## [0.86.13] - 2026-08-09

## [0.86.12] - 2026-08-09

## [0.86.11] - 2026-08-09

## [0.86.10] - 2026-08-09

## [0.86.9] - 2026-08-09

### Added

- Added specific error repair guidance to the tool execution catalogue for missing bash command output, unsupported Windows bash shell scripts, missing pipeline command words, nested shell invocations, and empty redirect targets.

## [0.86.8] - 2026-08-09

## [0.86.7] - 2026-08-09

## [0.86.5] - 2026-08-08

### Fixed

- Fixed generated OpenAI Responses provider models declaring unsupported reasoning capabilities by enforcing that compatibility field in request construction.

## [0.86.4] - 2026-08-08

### Fixed

- Made deterministic model-catalog builds fail closed when a committed generated catalog is missing instead of silently fetching live provider metadata.

## [0.86.3] - 2026-08-06

## [0.86.2] - 2026-08-06

## [0.86.1] - 2026-08-05

## [0.86.0] - 2026-08-05

## [0.85.9] - 2026-08-05

## [0.85.8] - 2026-08-05

### Changed

- Added repository-only source conditions to supported provider and utility exports so native TypeScript tests resolve their authoritative modules without a Vite transform graph.

## [0.85.7] - 2026-08-04

## [0.85.6] - 2026-08-04

### Changed

- Refreshed Groq and OpenRouter model metadata, replacing retired Groq Qwen3 32B and Llama 4 Scout entries with Qwen3.6 27B and mapping Pi reasoning levels to Groq's supported reasoning toggle.

## [0.85.5] - 2026-08-04

### Changed

- Refreshed OpenRouter pricing for MiniMax M2.7 and Mistral Small 3.2 24B from the generated provider catalogue.

## [0.85.4] - 2026-08-04

### Added

- Added bounded Amazon Bedrock identity, inference-profile discovery, and one-token model-access probes for durable region-scoped provider configuration.

### Changed

- Refreshed the generated text and image model catalogues with current provider availability, limits, and pricing, including DeepSeek V4 Flash 0731 and Qwen3.8 Max.

### Fixed

- Classified harness-retained file-mutation retargets as bounded one-turn repairs that preserve the opaque payload reference while discarding the original failed attempt.

## [0.85.3] - 2026-08-03

## [0.85.2] - 2026-08-03

## [0.85.1] - 2026-08-03

### Changed

- Expanded tool-execution repair classification across validation, policy, preflight, execution, timeout, cancellation, and provisioning failures, with deterministic recovery guidance for the next model turn.

## [0.85.0] - 2026-08-02

### Changed

- Added centralized execution-error disposition metadata so change-approach failures can discard attempted operation memory while returning bounded guidance.

## [0.84.1] - 2026-08-02

### Fixed

- Fixed Node.js 24 release-gate type compatibility for Responses provider request-header coverage.

## [0.84.0] - 2026-08-02

### Breaking Changes

- Require Node.js 24.18.0 or newer.

## [0.81.43] - 2026-08-02

### Added

- Added lean package entry points for shared stream, usage, validation, retry, protocol, and type owners so consumers can avoid loading the provider-heavy root barrel.

### Changed

- Centralized provider-neutral request lifecycle, Google streaming, OpenAI client construction, OAuth authorization input, model capability, and usage initialization ownership without changing provider-specific I/O.
- Refreshed the generated provider catalog with current model availability, capabilities, and pricing, including direct zAI GLM 5.2 models.

### Fixed

- Fixed streamed text-tool envelopes leaking raw protocol fragments by filtering deltas incrementally with bounded pending state instead of repeatedly rescanning the accumulated text.
- Fixed OpenAI flex and priority service-tier cost accounting so Responses and Codex transports apply the same model-aware multipliers to every cost category.
- Fixed malformed JSON repair repeatedly copying its accumulated prefix by retaining unchanged spans and joining replacements once.

## [0.81.42] - 2026-07-27

### Changed

- Refreshed generated provider model metadata, including current Kimi K3 availability, output limits, and pricing.

### Fixed

- Replaced ambiguous synthetic results for interrupted tool calls with a compact unknown-outcome record that requires side-effect inspection before retrying after resume.

## [0.81.41] - 2026-07-27

### Added

- Added a bounded OpenAI Codex subscription account client for listing and redeeming earned usage-limit resets.
- Added host-managed Amazon Bedrock SSO recovery with exact-profile handoff and one pre-response request replay.
- Added subscription OAuth flows for OpenRouter, Kimi Coding, and xAI, plus built-in Qwen Token Plan models for both supported regions.

### Changed

- Refreshed the generated model catalogue from current models.dev, OpenRouter, and Vercel AI Gateway metadata.

### Fixed

- Preserved structured status and error codes from OpenAI Codex stream failures so shared retry policy does not depend on unstable prose.
- Consolidated ChatGPT account-ID decoding and request-header construction across OAuth, model requests, and subscription account requests.
- Corrected Claude Opus 5 on Amazon Bedrock to expose inference-profile IDs only, use adaptive thinking with xhigh/max effort and prompt caching, and preserve AWS validation messages without serializing response-stream internals.
- Made OpenAI-, Anthropic-, Azure-, and OpenRouter-image retries abortable and provider-consistent, with bounded server-directed delays.
- Corrected Codex cache-boundary recovery, OpenRouter cache markers and session-affinity headers, cross-API tool-call IDs, Anthropic empty-thinking signatures, usage-less deltas, encrypted reasoning backfill, and unknown Bedrock stop reasons.

## [0.81.40] - 2026-07-24

### Added

- Added text-tool-protocol metadata to faux model definitions so provider-neutral harness tests exercise native and text-routed tool contracts through the same model surface.

### Changed

- Regenerated the text and image model catalogues from current provider metadata.

### Fixed

- Mapped required OpenAI-compatible tool-result names through the same reversible provider alias as declarations and assistant calls, preserving invalid or colliding local tool identities across the full round trip.
- Remapped reserved OpenAI Responses function names and invalid/custom function names reversibly across OpenAI, Azure, Codex, Google, Anthropic, Mistral, and Bedrock declarations, history, forced choices, and returned calls.
- Corrected GPT-5.6 Codex subscription context metadata to the current 272k-token upstream limit.
- Centralized model thinking-level resolution so every provider uses the same explicit/default/fallback precedence and capability clamping contract.

## [0.81.39] - 2026-07-20

### Fixed

- Fixed multi-turn tool use for local/managed models served over the text tool-call protocol ("phone"): a prior tool call and its result are now rendered as legible text in conversation history (echoed in the exact dialect the primer taught, with the result immediately after in call order) instead of native `tool_calls`/`role:"tool"` blocks a phone model never reads.
- The text tool-call protocol primer is now injected exactly once, embedded in the system prompt (cache-stable across turns); the synthetic per-turn reminder message no longer duplicates the full primer text.
- Live streaming no longer leaks raw text tool-call envelope markup (`<pi:call>`, `<tool_call>`, fenced `tool`/`json` blocks, `<function>`) before a call is confirmed complete; prose is forwarded as soon as it is provably outside an envelope, and the terminal `done` event remains authoritative for final content.
- A text tool-call batch with overlapping envelopes now salvages the maximum non-overlapping set of successfully parsed calls instead of discarding the whole batch.
- Tightened the text tool-call protocol primer header (collapsed redundant repeated negatives) while teaching two additional rules — parallel tool calls in one reply, and reasoning allowed before an envelope (replacing an absolute "no prose" rule) — net shorter despite teaching more; removed the dead `"mixed-prose"` parse-failure reason, which the parser never produced.
- Bounded the tool-argument repair loop to a fixed pass count (`MAX_REPAIR_PASSES = 3`; was effectively unbounded at 8, while the deepest tested repair cascade converges in 2 passes), unified the two separate validator compile-caches into one shared cache, and precompiled the per-schema property-salvage regex matchers instead of rebuilding them on every attempt.

### Performance

- Added a microbench gate for tool-argument repair: the clean (already-valid) path stays within noise of a bare schema check, and the repaired path stays under a fixed budget.

## [0.81.38] - 2026-07-16

## [0.81.37] - 2026-07-16

## [0.81.36] - 2026-07-16

### Changed

- Regenerated the model catalogue.

### Fixed

- Applied shared shell command argument repairs to legacy `powershell` tool calls as well as `bash`.
- Pinned secure `protobufjs` and `ws` transitive versions in the published package graph.

## [0.81.35] - 2026-07-15

## [0.81.34] - 2026-07-15

## [0.81.33] - 2026-07-15

## [0.81.32] - 2026-07-13

## [0.81.31] - 2026-07-13

## [0.81.30] - 2026-07-13

### Fixed

- Made event-stream iteration drain queued events by index instead of repeated array shifts, avoiding quadratic work on very large streams.
- Made fragmented SSE/JSONL line assembly linear, bounded complete Anthropic and Codex SSE frames, reused immutable single-block tool-result strings across provider conversion, and made stable cached Codex WebSocket turns convert only newly appended messages without copying retained input arrays.
- Recreated expired OpenAI Codex subscription WebSockets and replayed the rejected request once when the server enforces its connection lifetime limit.
- Corrected Sakana Fugu usage accounting so orchestration tokens remain categorized without being double-counted in provider-reported totals.

## [0.81.29] - 2026-07-10

## [0.81.28] - 2026-07-10

### Fixed

- Removed the Codex SSE response-header timeout so caller-owned stream watchdogs can govern long GPT-5.6 admissions, reset transient WebSocket fallback state after successful SSE, and hardened SSE frame parsing across chunk boundaries and EOF.

## [0.81.27] - 2026-07-10

### Added

- Added GPT-5.6 Sol, Terra, Luna, and alias metadata with `max` reasoning, Sol/Terra `ultra` orchestration mapping, 1.05M direct-API context, ChatGPT Responses Lite framing, cache-write accounting, and long-context pricing.

### Changed

- Updated the OpenAI SDK to 6.46.0 and exposed GPT-5.6 reasoning mode/context and prompt-cache options.

### Fixed

- Composed structural, nested property-case, and scalar tool-argument repairs across validation passes, normalized string booleans safely, prevented canonical text-tool envelopes from terminating on close-tag literals inside JSON strings or swallowing a later call after a missing closer, and kept text-protocol history transformations prompt-cache stable.
- Preserved default reasoning while omitting summaries when OpenAI or Azure Responses receives explicit `reasoningSummary: null` without an effort override.

## [0.81.26] - 2026-07-09

### Fixed
- Fixed OpenAI Responses reasoning summaries to strip empty HTML comment tails embedded in otherwise valid summary text.
- Added OpenAI Codex subscription rate-limit reset diagnostics from `x-codex-*` response headers without treating subscription usage as paid API spend.
- Regenerated the model catalogue.

## [0.81.25] - 2026-07-09

## [0.81.24] - 2026-07-09

## [0.81.23] - 2026-07-09

### Fixed
- Fixed OpenAI Responses reasoning summaries to filter delimiter-only summary parts before they become thinking content.

## [0.81.22] - 2026-07-09

### Fixed
- Fixed tool-argument validation to return valid arguments without allocating clean-path telemetry.

## [0.81.21] - 2026-07-08

## [0.81.20] - 2026-07-08

## [0.81.19] - 2026-07-08

## [0.81.18] - 2026-07-08

## [0.81.17] - 2026-07-08

### Fixed
- Improved Ollama context-size remediation text to point pi-managed installs at re-derived `num_ctx` sizing.

## [0.81.16] - 2026-07-08

### Added
- Added the function XML text tool protocol variant for models that emit `<function name="X"><param name="k">value</param></function>` text without provider-native tool-call translation.

### Fixed
- Improved Ollama OpenAI-compatible context-size errors to name the model and point to `OLLAMA_CONTEXT_LENGTH` or per-model `num_ctx` instead of surfacing a bare 400.

## [0.81.15] - 2026-07-07

## [0.81.14] - 2026-07-07

### Fixed
- Fixed text tool protocol completion to withhold native provider tool definitions while the text protocol is active, parse replies against the original tool set, and preserve native-tool controls when the flag is absent.
- Fixed shared tool-argument repair to normalize schema property casing and recover declared properties from malformed text-protocol JSON object strings.

## [0.81.13] - 2026-07-07

### Fixed
- Fixed text tool protocol options to carry calibrated variants through stream completion.
- Fixed text tool protocol parsing to use the canonical `<pi:call>` grammar while preserving supported inbound variants and routing stringified arguments through shared repair.

## [0.81.12] - 2026-07-07

0.81.10/0.81.11 retracted before distribution; changes are folded into this section for 0.81.12.

### Fixed
- Fixed Amazon Bedrock redacted reasoning round-trips and unsupported image-format downgrades.
- Fixed transcript transforms to drop tool results for skipped errored assistant tool calls.
- Fixed API provider unregister to restore shadowed providers in override order.
- Fixed environment API key lookup to stay browser-safe when `process` is absent.
- Fixed Gemini <3 tool-result image routing so consecutive function responses stay grouped before the separate image turn.
- Fixed Google Vertex Gemma 4 thinking configuration parity with Google Generative AI.
- Fixed OpenAI Responses streams to emit text/refusal deltas when providers omit `content_part.added` events.
- Fixed Sakana Fugu Responses usage totals to include orchestration tokens.
- Added deterministic validation repair for common malformed tool-call argument shapes.
- Fixed OpenAI-compatible streamed tool calls to synthesize missing ids and disambiguate duplicates.
- Fixed OpenAI-compatible truncated streams to mark incomplete tool arguments as provider tool errors instead of allowing execution with partial JSON.
- Fixed tool validation bounce messages to include compact expected schema fragments, examples, and per-path received values.
- Added shape-only telemetry hooks for tool argument validation outcomes and repairs.
- Fixed tool name sanitization and reverse mapping for OpenAI-compatible and Google provider tool calls.
- Added a diagnostic `rawArguments` field for repaired tool calls.
- Added an opt-in text tool-call protocol that injects a generated primer and converts explicit text envelopes into tool calls for non-native serving stacks.
- Added structured tool argument validation errors for repeated-failure handling.
- Added repair-note metadata for successful tool argument repairs.
- Added central standing-rule text for tool argument repair modes.
- Added teach-state and execution-outcome fields to tool argument validation telemetry.
- Added a central catalogue for teachable tool execution error guidance.
- Added text tool-call protocol variants for per-model calibration.
- Added an offline tool-repair corpus replay helper for sanitized validation bounce fixtures.
- Added a validation option to disable deterministic tool-argument repair while retaining bounces.

## [0.81.9] - 2026-07-07

## [0.81.8] - 2026-07-07

### Fixed
- Fixed Anthropic-compatible streamed tool calls to preserve arguments seeded in `content_block_start` when no JSON deltas arrive.
- Fixed OAuth token refresh to single-flight concurrent expired-token requests per provider.
- Fixed OpenAI Codex SSE and WebSocket streams to emit error events for failed or cancelled terminal responses.

## [0.81.7] - 2026-07-06

### Fixed
- Fixed Anthropic streaming to tolerate unknown future stop reasons by mapping them to `stop` with a warning instead of throwing.

## [0.81.6] - 2026-07-06

### Fixed
- Fixed OpenAI Codex OAuth token expiry to apply the standard 5-minute early-refresh buffer.

## [0.81.5] - 2026-07-06

## [0.81.4] - 2026-07-06

### Fixed
- Fixed streamed Anthropic usage cost totals so output-token cost recomputes after `message_delta` instead of staying at the input-only `message_start` total.
- Fixed JSON repair for invalid `\\u` escapes so malformed streamed tool-call arguments can still parse instead of falling back to empty objects.

## [0.81.3] - 2026-07-05

## [0.81.2] - 2026-07-05

## [0.81.1] - 2026-07-05

## [0.81.0] - 2026-07-04

## [0.80.103] - 2026-07-03

## [0.80.102] - 2026-07-03

## [0.80.101] - 2026-07-03

## [0.80.100] - 2026-07-02

## [0.80.99] - 2026-07-02

## [0.80.98] - 2026-07-02

## [0.80.97] - 2026-07-02

## [0.80.96] - 2026-07-02

## [0.80.95] - 2026-07-02

## [0.80.94] - 2026-07-02

## [0.80.93] - 2026-07-02

## [0.80.92] - 2026-07-02

## [0.80.91] - 2026-07-02

## [0.80.90] - 2026-07-02

## [0.80.89] - 2026-07-02

## [0.80.88] - 2026-07-02

## [0.80.87] - 2026-07-02

## [0.80.86] - 2026-06-29

## [0.80.85] - 2026-06-29

## [0.80.84] - 2026-06-29

## [0.80.83] - 2026-06-28

## [0.80.82] - 2026-06-28

## [0.80.81] - 2026-06-28

## [0.80.80] - 2026-06-28

## [0.80.79] - 2026-06-28

## [0.80.78] - 2026-06-28

## [0.80.77] - 2026-06-28

## [0.80.76] - 2026-06-28

## [0.80.75] - 2026-06-28

## [0.80.74] - 2026-06-28

## [0.80.73] - 2026-06-28

## [0.80.72] - 2026-06-28

## [0.80.71] - 2026-06-28

## [0.80.70] - 2026-06-28

## [0.80.69] - 2026-06-28

## [0.80.68] - 2026-06-27

## [0.80.67] - 2026-06-27

## [0.80.66] - 2026-06-27

## [0.80.65] - 2026-06-27

## [0.80.64] - 2026-06-27

## [0.80.63] - 2026-06-27

## [0.80.62] - 2026-06-27

## [0.80.61] - 2026-06-27

## [0.80.60] - 2026-06-27

## [0.80.59] - 2026-06-27

## [0.80.58] - 2026-06-27

## [0.80.57] - 2026-06-27

## [0.80.56] - 2026-06-27

## [0.80.55] - 2026-06-27

## [0.80.54] - 2026-06-27

## [0.80.53] - 2026-06-27

## [0.80.52] - 2026-06-26

## [0.80.51] - 2026-06-26

## [0.80.50] - 2026-06-26

## [0.80.49] - 2026-06-26

## [0.80.48] - 2026-06-26

## [0.80.47] - 2026-06-26

## [0.80.46] - 2026-06-26

## [0.80.45] - 2026-06-26

## [0.80.44] - 2026-06-26

## [0.80.43] - 2026-06-26

## [0.80.42] - 2026-06-24

## [0.80.41] - 2026-06-24

### Added

- Added optional `Model.autoCompactionTriggerTokens` and set it to 272000 for Sakana Fugu and Fugu Ultra, so auto-compaction can trigger at a provider cost/quality boundary before the 1,000,000 hard context window.

## [0.80.40] - 2026-06-24

## [0.80.39] - 2026-06-24

## [0.80.38] - 2026-06-24

### Added

- Added Sakana Fugu as a first-class provider with `fugu` and `fugu-ultra` models through the OpenAI Responses-compatible Sakana API.

## [0.80.34] - 2026-06-21

### Fixed

- Generated image model metadata now uses the formatted object shape expected by CI artifact verification.

## [0.80.33] - 2026-06-21

## [0.80.32] - 2026-06-21

## [0.80.31] - 2026-06-19

## [0.80.30] - 2026-06-19

## [0.80.29] - 2026-06-18

### Added

- Added OpenRouter Fusion as a selectable OpenRouter model alias.

### Fixed

- Fixed OpenAI/Azure/Codex Responses providers to send system context through top-level `instructions` and require terminal response events before accepting streamed output.
- Fixed provider HTTP error reporting to include structured response bodies where available.

## [0.80.28] - 2026-06-18

## [0.80.25] - 2026-06-14

## [0.80.24] - 2026-06-14

## [0.80.23] - 2026-06-12

## [0.80.20] - 2026-06-10

## [0.80.17] - 2026-06-07

## [0.80.16] - 2026-06-07

## [0.80.15] - 2026-06-08

## [0.80.14] - 2026-06-08

## [0.80.13] - 2026-06-08

## [0.80.12] - 2026-06-07

## [0.80.8] - 2026-06-04

## [0.80.6] - 2026-06-03

## [0.80.5] - 2026-06-03

## [0.80.4] - 2026-06-02

## [0.80.3] - 2026-06-02

## [0.80.2] - 2026-06-02

### Fixed

- Fixed OpenRouter reasoning-model requests to use `system` instructions instead of unsupported `developer` messages.
- Fixed Amazon Bedrock message conversion to replace blank required user/tool-result content with a placeholder while still filtering empty assistant content.

## [0.80.1] - 2026-06-01

## [0.80.0] - 2026-06-01

## [0.79.0] - 2026-06-01

## [0.78.4] - 2026-06-01

### Changed

- Refreshed generated model metadata from upstream model registries.

## [0.78.3] - 2026-06-01

### Added

- Added a built-in `llama-cpp/local` OpenAI-compatible profile for local llama.cpp servers.

### Fixed

- Fixed OpenAI-compatible streaming to preserve encrypted `reasoning_details` that arrive before their matching tool calls.
- Fixed OpenAI-compatible role selection so non-OpenAI providers use `system` messages unless developer-role support is explicitly enabled.
- Fixed Anthropic Opus 4.7+ requests to omit unsupported `temperature` and replay signed latest thinking blocks without text normalization.
- Fixed Amazon Bedrock message conversion to filter empty user text blocks and skip user messages left empty after filtering.
- Fixed OpenAI GPT-5.5 generated metadata to omit unsupported minimal thinking ([#5243](https://github.com/earendil-works/pi/issues/5243)).

## [0.78.1] - 2026-05-31

### Changed

- Changed OpenAI Codex Responses SSE response-header timeout default from 10s to 20s.

## [0.78.0] - 2026-05-29

### Breaking Changes

- Changed direct provider stream functions to require explicit `options.apiKey`; top-level `stream*`/`complete*` helpers still resolve built-in environment auth.

### Added

- Added custom Amazon Bedrock request header support via `StreamOptions.headers`, excluding reserved AWS signing headers ([#5178](https://github.com/earendil-works/pi-mono/pull/5178) by [@stephanmck](https://github.com/stephanmck)).

### Fixed

- Fixed OpenRouter Moonshot Kimi K2.6 requests to use `system` instead of unsupported `developer` messages ([#5159](https://github.com/earendil-works/pi-mono/issues/5159)).
- Fixed OpenCode Go Kimi K2.6 thinking requests to send `thinking` objects instead of invalid string values, and fixed OpenCode Zen Grok Build thinking requests to omit unsupported `reasoning_effort` ([#5169](https://github.com/earendil-works/pi-mono/issues/5169)).
- Fixed OpenAI Codex Responses SSE streams to abort response body reads after terminal events.
- Fixed OpenCode Kimi K2.6 generated metadata to use Anthropic-style thinking metadata instead of invalid reasoning-effort parameters.

## [0.77.0] - 2026-05-28

### Added

- Added OpenAI Codex subscription device-code login as a selectable headless alternative while keeping browser login as the default ([#4911](https://github.com/earendil-works/pi/pull/4911) by [@vegarsti](https://github.com/vegarsti)).
- Added Claude Opus 4.8 model metadata for Anthropic and updated Opus adaptive-thinking coverage to use it.

### Fixed

- Fixed OpenRouter DeepSeek V4 `xhigh` reasoning metadata to preserve OpenRouter's native effort instead of sending DeepSeek's `max` effort ([#4801](https://github.com/earendil-works/pi/issues/4801)).
- Fixed OpenAI Codex Responses replay after switching from Anthropic extended-thinking sessions by generating unique fallback message item IDs for converted thinking/text blocks ([#5148](https://github.com/earendil-works/pi/issues/5148)).
- Fixed Anthropic-compatible replay for providers that return empty thinking signatures by adding an opt-in `allowEmptySignature` compatibility flag ([#4464](https://github.com/earendil-works/pi/issues/4464)).
- Fixed OpenAI and OpenRouter GPT-5.5 Pro thinking level metadata to expose only supported medium, high, and xhigh efforts.
- Fixed OpenCode Go Kimi K2.6 thinking-off requests to send `thinking: "none"` ([#5078](https://github.com/earendil-works/pi/issues/5078)).
- Fixed Xiaomi Token Plan model metadata to omit unsupported `mimo-v2-flash` variants ([#5075](https://github.com/earendil-works/pi/issues/5075)).

## [0.76.0] - 2026-05-27

### Fixed

- Fixed OpenAI Codex Responses cache-affinity headers to send `session-id` instead of proxy-incompatible `session_id` ([#4967](https://github.com/earendil-works/pi/issues/4967)).
- Fixed `openai-codex/gpt-5.3-codex-spark` generated metadata to use its 128k context window ([#4969](https://github.com/earendil-works/pi/issues/4969)).
- Fixed OpenRouter/Poolside context overflow detection for `maximum allowed input length` errors ([#4943](https://github.com/earendil-works/pi/issues/4943)).
- Fixed OpenAI Codex Responses WebSocket streams and SSE response-header waits to apply bounded timeouts instead of waiting indefinitely when no events arrive ([#4945](https://github.com/earendil-works/pi/issues/4945)).
- Fixed provider retry controls so OpenAI Codex Responses honors `maxRetries`, SDK retries default to `0`, and quota/billing 429s are not retried behind Pi's retry handling ([#4991](https://github.com/earendil-works/pi-mono/pull/4991) by [@mitsuhiko](https://github.com/mitsuhiko)).

## [0.75.5] - 2026-05-23

### Breaking Changes

- Changed `OAuthLoginCallbacks` to require `onDeviceCode` and `onSelect`, so OAuth providers can rely on pi supplying device-code and selection UI callbacks ([#4788](https://github.com/earendil-works/pi-mono/pull/4788) by [@vegarsti](https://github.com/vegarsti)).

### Fixed

- Fixed custom Anthropic-compatible model aliases for adaptive-thinking Claude models by adding `compat.forceAdaptiveThinking` model metadata and moving built-in adaptive-thinking selection out of provider id substring checks ([#4797](https://github.com/earendil-works/pi-mono/pull/4797) by [@mbazso](https://github.com/mbazso)).
- Fixed GitHub Copilot OAuth login to rely on the required device-code callback without a runtime callback availability guard ([#4788](https://github.com/earendil-works/pi-mono/pull/4788) by [@vegarsti](https://github.com/vegarsti)).
- Fixed Amazon Bedrock provider loading under strict package managers by declaring its direct `@smithy/node-http-handler` dependency ([#4842](https://github.com/earendil-works/pi/issues/4842)).
- Fixed Amazon Bedrock Claude requests to send the model output token cap by default, matching Anthropic requests and avoiding Bedrock's 4096-token default truncation ([#4848](https://github.com/earendil-works/pi/issues/4848)).

## [0.75.4] - 2026-05-20

### Changed

- Changed source syntax to avoid TypeScript constructs that require JavaScript emit, keeping the package compatible with Node.js strip-only TypeScript checks.
- Removed the package-level development watch scripts now that the root TypeScript check validates strip-only-compatible sources.

### Added

- Added first-class OAuth device-code callback metadata, shared polling support, and GitHub Copilot OAuth integration.

### Fixed

- Fixed OpenAI-compatible `streamSimple()` requests to stop sending model-derived default output token caps, avoiding context-window reservation failures on servers such as vLLM while preserving explicit `maxTokens` and required Anthropic `max_tokens` handling ([#4675](https://github.com/earendil-works/pi/issues/4675)).
- Fixed OpenAI prompt cache keys to clamp session-derived values to the 64-character API limit across OpenAI Responses, Chat Completions, Codex Responses, and Azure OpenAI Responses ([#4720](https://github.com/earendil-works/pi/issues/4720)).

## [0.75.3] - 2026-05-18

## [0.75.2] - 2026-05-18

### Fixed

- Fixed Xiaomi MiMo generated model metadata to replay assistant tool-call messages with `reasoning_content` for thinking-mode multi-turn requests ([#4678](https://github.com/earendil-works/pi/issues/4678)).

## [0.75.1] - 2026-05-18

### Fixed

- Fixed Anthropic-compatible API-key requests to ignore unrelated `ANTHROPIC_AUTH_TOKEN` environment values, avoiding invalid bearer credentials for providers such as Xiaomi MiMo ([#4342](https://github.com/earendil-works/pi/issues/4342)).
- Fixed Amazon Bedrock message conversion to skip unknown content blocks instead of failing the stream ([#4223](https://github.com/earendil-works/pi/issues/4223)).
- Fixed Azure OpenAI Responses and OpenAI Responses error formatting to prefix HTTP status codes onto `errorMessage`, so transient 5xx and 429 errors are correctly matched by the agent-level auto-retry classifier ([#4232](https://github.com/earendil-works/pi/issues/4232)).
- Fixed Xiaomi MiMo model metadata to use the OpenAI-compatible endpoints and `openai-completions` API, restoring multi-turn thinking/tool-call sessions ([#4505](https://github.com/earendil-works/pi/issues/4505)).
- Fixed OpenCode Go Kimi reasoning replay by normalizing streamed `reasoning` fields back to `reasoning_content` for OpenCode Go only ([#4251](https://github.com/earendil-works/pi/issues/4251)).

### Removed

- Removed non-working OpenAI Codex fast model variants.

## [0.75.0] - 2026-05-17

### Breaking Changes

- Raised the minimum supported Node.js version to 22.19.0.

### Fixed

- Fixed OpenAI Codex generated model metadata to use the current upstream model list ([#4603](https://github.com/earendil-works/pi-mono/pull/4603) by [@mattiacerutti](https://github.com/mattiacerutti)).
- Fixed GitHub Copilot GPT model thinking metadata to map unsupported minimal thinking to low ([#4622](https://github.com/earendil-works/pi-mono/pull/4622) by [@mattiacerutti](https://github.com/mattiacerutti)).
- Fixed `streamSimple()` defaults for models whose advertised output limit is effectively their full context window to avoid impossible default requests ([#4614](https://github.com/earendil-works/pi/issues/4614)).

## [0.74.1] - 2026-05-16

### Added

- Added image generation APIs, image model metadata, and built-in OpenRouter image generation support ([#3887](https://github.com/earendil-works/pi-mono/pull/3887) by [@cristinaponcela](https://github.com/cristinaponcela)).
- Added Together AI as a built-in OpenAI-compatible provider with generated model metadata and `TOGETHER_API_KEY` authentication ([#3624](https://github.com/earendil-works/pi-mono/pull/3624) by [@Nutlope](https://github.com/Nutlope)).

### Fixed

- Fixed GitHub Copilot model availability to ignore generic `GH_TOKEN` and `GITHUB_TOKEN` environment variables, requiring OAuth login or `COPILOT_GITHUB_TOKEN` instead ([#4485](https://github.com/earendil-works/pi/issues/4485)).
- Fixed `openai-completions` streams to surface an error when the stream ends before any terminal `finish_reason`, so truncated responses can retry instead of being accepted as success ([#4345](https://github.com/earendil-works/pi/issues/4345)).
- Fixed Fireworks provider caching compatibility by adding session affinity headers and model metadata compat settings ([#4358](https://github.com/earendil-works/pi-mono/pull/4358) by [@yanirz](https://github.com/yanirz)).
- Fixed OpenAI Codex WebSocket transport to respect proxy environment variables under Bun ([#4354](https://github.com/earendil-works/pi-mono/pull/4354) by [@haoqixu](https://github.com/haoqixu)).
- Fixed OpenRouter cache usage normalization to preserve cached-token semantics without treating cached tokens as cache writes.
- Fixed Bedrock proxy handling to preserve `NO_PROXY` exclusions while using HTTP(S)-only proxy agents.
- Fixed compiled Bun binaries failing to start outside the repo when Bedrock proxy support tried to resolve `proxy-from-env` from external `node_modules` ([#4513](https://github.com/earendil-works/pi/issues/4513)).
- Fixed GitHub Copilot Claude test coverage to use the current Claude Sonnet 4.6 model ID.
- Fixed OpenAI Responses requests for models that support disabling reasoning to send `reasoning.effort: "none"` when thinking is off.
- Fixed Inception Mercury 2 tool calling on OpenRouter by marking `off` as unsupported in `thinkingLevelMap`, so the openai-completions provider omits the reasoning param instead of defaulting to `{reasoning:{effort:"none"}}` (which puts Mercury 2 in instant mode, disabling tool calls).
- Fixed OpenAI Codex SSE retries to honor `retry-after-ms` and `retry-after` headers before falling back to exponential backoff.
- Fixed context overflow detection for LiteLLM-wrapped OpenAI-compatible errors using `exceeds the model's maximum context length of ... tokens` wording ([#4563](https://github.com/earendil-works/pi/issues/4563)).
- Fixed `streamSimple()` defaults to respect model output limits above 32000 tokens instead of clamping provider requests to 32000 ([#4539](https://github.com/earendil-works/pi/issues/4539)).

## [0.74.0] - 2026-05-07

## [0.73.1] - 2026-05-07

### Added

- Added OAuth login flow metadata so clients can present interactive provider choices during login ([#4190](https://github.com/earendil-works/pi-mono/pull/4190) by [@mitsuhiko](https://github.com/mitsuhiko)).

### Fixed

- Fixed OpenAI Responses reasoning text streaming for LM Studio and other compatible providers that emit `response.reasoning_text.delta` events ([#4191](https://github.com/badlogic/pi-mono/pull/4191) by [@yaanfpv](https://github.com/yaanfpv)).
- Fixed OpenAI Codex OAuth refresh failures writing directly to stderr while the TUI is active ([#4141](https://github.com/badlogic/pi-mono/issues/4141)).
- Fixed OpenAI-compatible chat completion streams that interleave content and tool-call deltas in the same choice.
- Fixed the Kimi K2 P6 model alias to normalize to `kimi-for-coding` ([#4218](https://github.com/earendil-works/pi-mono/issues/4218)).
- Fixed OpenAI Codex Responses requests to send a non-empty system prompt ([#4184](https://github.com/earendil-works/pi-mono/issues/4184)).

## [0.73.0] - 2026-05-04

### Breaking Changes

- Switched the built-in `xiaomi` provider endpoint from Token Plan AMS (`https://token-plan-ams.xiaomimimo.com/anthropic`) to API billing (`https://api.xiaomimimo.com/anthropic`). `XIAOMI_API_KEY` now refers to the API billing key from [platform.xiaomimimo.com](https://platform.xiaomimimo.com). Users still on Token Plan must move to the appropriate `xiaomi-token-plan-*` provider and set the corresponding env var ([#4112](https://github.com/badlogic/pi-mono/pull/4112) by [@Phoen1xCode](https://github.com/Phoen1xCode)).

### Added

- Added Xiaomi MiMo Token Plan regional providers with per-region env vars: `xiaomi-token-plan-cn` (`XIAOMI_TOKEN_PLAN_CN_API_KEY`), `xiaomi-token-plan-ams` (`XIAOMI_TOKEN_PLAN_AMS_API_KEY`), and `xiaomi-token-plan-sgp` (`XIAOMI_TOKEN_PLAN_SGP_API_KEY`) ([#4112](https://github.com/badlogic/pi-mono/pull/4112) by [@Phoen1xCode](https://github.com/Phoen1xCode)).
- Added `registerSessionResourceCleanup()` and `cleanupSessionResources()` so providers can register cleanup hooks for session-scoped resources.

### Fixed

- Fixed generated OpenAI-compatible model metadata for Qwen 3.5/3.6 and MiniMax M2.7 to match models.dev and OpenCode Go ([#4110](https://github.com/badlogic/pi-mono/pull/4110) by [@jsynowiec](https://github.com/jsynowiec)).
- Fixed Bedrock Converse thinking effort mapping to preserve native `xhigh` for Claude Opus 4.7.
- Fixed OpenAI Codex Responses WebSocket transport to fall back to SSE when setup fails before streaming starts, and attach transport diagnostics to the assistant message ([#4133](https://github.com/badlogic/pi-mono/issues/4133)).

## [0.72.1] - 2026-05-02

## [0.72.0] - 2026-05-01

### Breaking Changes

- Replaced `OpenAICompletionsCompat.reasoningEffortMap` with top-level `Model.thinkingLevelMap` for model-specific thinking controls ([#3208](https://github.com/badlogic/pi-mono/issues/3208)). Migration: move mappings from `model.compat.reasoningEffortMap` to `model.thinkingLevelMap`. See `packages/ai/README.md#custom-models` and `packages/coding-agent/docs/models.md#thinking-level-map`. Map values keep the same provider-specific string semantics, and `null` marks a pi thinking level unsupported. Example:
  ```ts
  // Before
  compat: { reasoningEffortMap: { high: "high", xhigh: "max" } }

  // After
  thinkingLevelMap: { minimal: null, low: null, medium: null, high: "high", xhigh: "max" }
  ```
- Removed `supportsXhigh()`. Migration: use `getSupportedThinkingLevels(model).includes("xhigh")` or `clampThinkingLevel(model, requestedLevel)` instead ([#3208](https://github.com/badlogic/pi-mono/issues/3208)).

### Added

- Added Xiaomi MiMo Token Plan provider (Anthropic-compatible) with `XIAOMI_API_KEY` authentication ([#4005](https://github.com/badlogic/pi-mono/pull/4005) by [@Phoen1xCode](https://github.com/Phoen1xCode)).
- Added `Model.thinkingLevelMap`, `getSupportedThinkingLevels()`, and `clampThinkingLevel()` so model metadata can describe supported thinking levels and provider-specific level values ([#3208](https://github.com/badlogic/pi-mono/issues/3208)).

### Fixed

- Fixed OpenAI Codex Responses `streamSimple()` to honor the configured transport instead of always using SSE, and made `auto` the default transport with cached WebSocket context when available ([#4083](https://github.com/badlogic/pi-mono/issues/4083)).
- Fixed Xiaomi MiMo model catalog to use the Token Plan Anthropic endpoint instead of the direct API ([#3912](https://github.com/badlogic/pi-mono/issues/3912)).

## [0.71.1] - 2026-05-01

### Added

- Added `websocket-cached` transport support for OpenAI Codex Responses used with ChatGPT subscription auth. This keeps the same WebSocket open for a session and, after the first request, sends only new conversation items instead of resending the full chat history when possible.

## [0.71.0] - 2026-04-30

### Breaking Changes

- Removed built-in Google Gemini CLI and Google Antigravity support, including provider registration, model metadata, OAuth, and package exports. Existing callers must switch to another supported provider.

### Added

- Added Cloudflare AI Gateway as a built-in provider with OpenAI, Anthropic, and Workers AI gateway routing plus `CLOUDFLARE_API_KEY`/`CLOUDFLARE_ACCOUNT_ID`/`CLOUDFLARE_GATEWAY_ID` authentication ([#3856](https://github.com/badlogic/pi-mono/pull/3856) by [@mchenco](https://github.com/mchenco)).
- Added Moonshot AI as a built-in OpenAI-compatible provider with model catalog generation and `MOONSHOT_API_KEY` authentication.
- Added Mistral Medium 3.5 model metadata and reasoning-mode handling ([#4009](https://github.com/badlogic/pi-mono/pull/4009) by [@technocidal](https://github.com/technocidal)).
- Added `AssistantMessage.responseModel` on the openai-completions path: surfaces the concrete `chunk.model` when it differs from the requested id (e.g. OpenRouter `auto` -> `anthropic/...`) ([#3968](https://github.com/badlogic/pi-mono/pull/3968) by [@purrgrammer](https://github.com/purrgrammer)).

### Fixed

- Fixed Google Vertex Gemini 3 tool call replay by no longer sending the non-Vertex `skip_thought_signature_validator` sentinel for unsigned tool calls ([#4032](https://github.com/badlogic/pi-mono/issues/4032)).
- Updated `@anthropic-ai/sdk` to `^0.91.1` to clear GHSA-p7fg-763f-g4gf audit findings ([#3992](https://github.com/badlogic/pi-mono/issues/3992)).
- Fixed DeepSeek V4 Flash `xhigh` thinking support so requests preserve `xhigh` and map it to DeepSeek's `max` reasoning effort ([#3944](https://github.com/badlogic/pi-mono/issues/3944)).
- Fixed Anthropic streams that end before `message_stop` to be treated as errors instead of successful partial responses ([#3936](https://github.com/badlogic/pi-mono/issues/3936)).
- Fixed generated OpenAI-compatible DeepSeek V4 models to carry the provider-specific reasoning effort mapping outside the direct DeepSeek provider ([#3940](https://github.com/badlogic/pi-mono/issues/3940)).
- Fixed DeepSeek V4 Flash and V4 Pro pricing metadata to match current official rates ([#3910](https://github.com/badlogic/pi-mono/issues/3910)).
- Fixed DeepSeek prompt cache hits to be tracked from `prompt_cache_hit_tokens` in OpenAI-compatible usage responses ([#3880](https://github.com/badlogic/pi-mono/issues/3880)).

### Removed

- Removed built-in Google Gemini CLI and Google Antigravity provider, model, OAuth, and export support.

## [0.70.6] - 2026-04-28

### Added

- Added Cloudflare Workers AI as a built-in provider with model catalog generation, `CLOUDFLARE_API_KEY`/`CLOUDFLARE_ACCOUNT_ID` authentication, and OpenAI-compatible streaming support ([#3851](https://github.com/badlogic/pi-mono/pull/3851) by [@mchenco](https://github.com/mchenco)).

### Fixed

- Removed generated Cloudflare Workers AI `User-Agent` model headers so attribution can be controlled by callers.
- Fixed Bedrock inference profile capability checks by normalizing profile ARNs to the underlying model name.

## [0.70.5] - 2026-04-27

## [0.70.4] - 2026-04-27

## [0.70.3] - 2026-04-27

### Added

- Added Azure Cognitive Services endpoint support for Azure OpenAI Responses base URLs ([#3799](https://github.com/badlogic/pi-mono/pull/3799) by [@marcbloech](https://github.com/marcbloech)).

### Changed

- Changed OpenAI Codex Responses default text verbosity to `low` when no verbosity is specified.

### Fixed

- Fixed API-key environment discovery to fall back to `/proc/self/environ` when Bun's sandbox leaves `process.env` empty ([#3801](https://github.com/badlogic/pi-mono/pull/3801) by [@mdsjip](https://github.com/mdsjip)).
- Fixed Bedrock prompt-caching and adaptive-thinking capability checks to use the model name when the model id is an inference profile ARN ([#3527](https://github.com/badlogic/pi-mono/pull/3527) by [@anirudhmarc](https://github.com/anirudhmarc)).
- Fixed Anthropic SSE parsing to ignore unknown proxy events such as OpenAI-style `done` terminators ([#3708](https://github.com/badlogic/pi-mono/issues/3708)).
- Fixed OpenAI-compatible prompt cache tests to cover proxies that explicitly disable long cache retention.
- Stopped sending `tools: []` on OpenAI-compatible, Anthropic, OpenAI Responses, OpenAI Codex Responses, and Azure OpenAI Responses requests when no tools are active (e.g. `pi --no-tools`). DashScope/Aliyun Qwen (OpenAI-compatible) rejects empty tools arrays with `"[] is too short - 'tools'"` (HTTP 400); the field is now omitted unless the conversation has tool history (the existing LiteLLM/Anthropic-proxy workaround) ([#3650](https://github.com/badlogic/pi-mono/pull/3650) by [@HQidea](https://github.com/HQidea)).
- Fixed `supportsXhigh()` to recognize DeepSeek V4 Pro, preserving `xhigh` reasoning requests so they map to DeepSeek's `max` effort ([#3662](https://github.com/badlogic/pi-mono/issues/3662))
- Fixed OpenAI-compatible DeepSeek V4 model replay to include empty `reasoning_content` on assistant messages when needed, preventing OpenRouter DeepSeek V4 sessions from failing after responses without reasoning deltas ([#3668](https://github.com/badlogic/pi-mono/issues/3668))

## [0.70.2] - 2026-04-24

### Fixed

- Fixed OpenAI/Azure/Anthropic provider request option forwarding to omit undefined `timeout`/`maxRetries`, avoiding SDK validation errors such as `timeout must be an integer` when provider controls are not set ([#3627](https://github.com/badlogic/pi-mono/issues/3627))

## [0.70.1] - 2026-04-24

### Added

- Added DeepSeek as a built-in OpenAI-compatible provider with V4 Flash and V4 Pro models and `DEEPSEEK_API_KEY` authentication.

### Fixed

- Fixed DeepSeek V4 session replay 400 errors by adding `thinkingFormat: "deepseek"` (sends `thinking: { type }` + `reasoning_effort`), a `reasoningEffortMap`, and `requiresReasoningContentOnAssistantMessages` compat that injects empty `reasoning_content` on all replayed assistant messages when reasoning is enabled ([#3636](https://github.com/badlogic/pi-mono/issues/3636))
- Fixed GPT-5.5 generated context window metadata to use the observed 272k limit.
- Fixed provider request controls to expose `timeoutMs` and `maxRetries` in stream options and forward them through OpenAI/Azure/Anthropic request options, preventing unconfigurable SDK timeout/retry defaults on long-running local inference requests ([#3627](https://github.com/badlogic/pi-mono/issues/3627))

## [0.70.0] - 2026-04-23

### Added

- Added GPT-5.5 to OpenAI Codex model generation.
- Added `findEnvKeys()` so callers can identify configured provider API-key environment variables without exposing credential values while preserving `getEnvApiKey()` as the credential-value API.

### Fixed

- Fixed `google-vertex` to forward custom `model.baseUrl` values to `@google/genai`, enabling Vertex proxy and gateway endpoints ([#3619](https://github.com/badlogic/pi-mono/issues/3619))
- Fixed OpenAI-compatible completion usage parsing to stop double-counting reasoning tokens already included in `completion_tokens` ([#3581](https://github.com/badlogic/pi-mono/issues/3581))
- Fixed long cache retention compatibility by adding `compat.supportsLongCacheRetention`, allowing Anthropic Messages and OpenAI-compatible proxies to explicitly disable long-retention fields while enabling long retention by default when requested ([#3543](https://github.com/badlogic/pi-mono/issues/3543))
- Fixed `openai-responses` compatibility by adding `compat.sendSessionIdHeader: false`, allowing strict OpenAI-compatible proxies to omit the underscore-containing `session_id` header while still sending other session-affinity headers ([#3579](https://github.com/badlogic/pi-mono/issues/3579))
- Fixed `anthropic-messages` tool streaming compatibility by adding `compat.supportsEagerToolInputStreaming`, allowing Anthropic-compatible providers to omit per-tool `eager_input_streaming` and use the legacy fine-grained tool streaming beta header instead ([#3575](https://github.com/badlogic/pi-mono/issues/3575))
- Fixed `supportsXhigh()` to recognize `openai-codex` `gpt-5.5`, preserving `xhigh` reasoning requests instead of clamping them to `high`.
- Fixed `openai-completions` streamed tool-call assembly to coalesce deltas by stable tool index when OpenAI-compatible gateways mutate tool call IDs mid-stream, preventing malformed Kimi K2.6/OpenCode tool streams from splitting one call into multiple bogus tool calls ([#3576](https://github.com/badlogic/pi-mono/issues/3576))
- Fixed `packages/ai` E2E coverage to use currently supported OpenAI Responses and OpenAI Codex models, and updated the Bedrock adaptive-thinking payload expectation to match the current `display: "summarized"` shape.
- Fixed built-in `kimi-coding` model generation to attach `User-Agent: KimiCLI/1.5` to all generated Kimi models, overriding the Anthropic SDK default UA so direct Kimi Coding requests use the provider's expected client identity ([#3586](https://github.com/badlogic/pi-mono/issues/3586))
- Fixed GPT-5.5 Codex capability handling to clamp unsupported minimal reasoning to `low` and apply the model's 2.5x priority service-tier pricing multiplier ([#3618](https://github.com/badlogic/pi-mono/pull/3618) by [@markusylisiurunen](https://github.com/markusylisiurunen))

## [0.69.0] - 2026-04-22

### Breaking Changes

- Migrated TypeBox support from `@sinclair/typebox` 0.34.x plus AJV to `typebox` 1.x plus TypeBox's built-in validator and value-conversion APIs. Tool argument validation now runs in eval-restricted JavaScript runtimes such as Cloudflare Workers and other environments that disallow `eval` / `new Function`, instead of being silently skipped. Migration: install and import from `typebox` instead of `@sinclair/typebox`, and retest any coercion-sensitive tool paths that serialize schemas to plain JSON because those now go through the new TypeBox-based validation and coercion path rather than AJV ([#3112](https://github.com/badlogic/pi-mono/issues/3112))

### Fixed

- Fixed `google-gemini-cli` built-in model discovery to include `gemini-3.1-flash-lite-preview`, so Cloud Code Assist model lists expose it without requiring manual `--model` fallback selection ([#3545](https://github.com/badlogic/pi-mono/issues/3545))
- Fixed `transformMessages()` to synthesize missing trailing tool results for transcripts that end with unresolved assistant tool calls during direct low-level history replay ([#3555](https://github.com/badlogic/pi-mono/issues/3555))

## [0.68.1] - 2026-04-22

### Added

- Added Fireworks provider support via Fireworks' Anthropic-compatible Messages API, including built-in models sourced from models.dev and `FIREWORKS_API_KEY` auth ([#3519](https://github.com/badlogic/pi-mono/issues/3519))

### Fixed

- Hardened Anthropic streaming against malformed tool-call JSON by owning SSE parsing with defensive JSON repair, replacing the deprecated `fine-grained-tool-streaming` beta header with per-tool `eager_input_streaming`, and updating stale test model references ([#3175](https://github.com/badlogic/pi-mono/issues/3175))
- Fixed Bedrock runtime endpoint resolution to stop pinning built-in regional endpoints over `AWS_REGION` / `AWS_PROFILE`, restoring `us.*` and `eu.*` inference profile support after v0.68.0 while preserving custom VPC/proxy endpoint overrides ([#3481](https://github.com/badlogic/pi-mono/issues/3481), [#3485](https://github.com/badlogic/pi-mono/issues/3485), [#3486](https://github.com/badlogic/pi-mono/issues/3486), [#3487](https://github.com/badlogic/pi-mono/issues/3487), [#3488](https://github.com/badlogic/pi-mono/issues/3488))

## [0.68.0] - 2026-04-20

### Added

- Added `PI_OAUTH_CALLBACK_HOST` support for built-in Anthropic, Gemini CLI, Google Antigravity, and OpenAI Codex OAuth flows, allowing local callback servers to bind to a custom interface instead of hardcoded `127.0.0.1` ([#3409](https://github.com/badlogic/pi-mono/pull/3409) by [@Michaelliv](https://github.com/Michaelliv))

### Changed

- Changed Bedrock Converse requests to omit `inferenceConfig.maxTokens` when model token limits are unknown and to omit `temperature` when unset, letting Bedrock use model defaults and avoid unnecessary TPM quota reservation ([#3400](https://github.com/badlogic/pi-mono/pull/3400) by [@wirjo](https://github.com/wirjo))

### Fixed

- Fixed `openai-completions` `compat.requiresThinkingAsText` assistant replay to preserve text-part serialization and avoid same-model crashes when prior assistant messages contain both thinking and text ([#3387](https://github.com/badlogic/pi-mono/issues/3387))
- Fixed Cloud Code Assist tool schemas to strip JSON Schema meta-declaration keys such as `$schema`, `$defs`, and `definitions` before sending OpenAPI `parameters`, avoiding provider validation failures for tool-enabled requests ([#3412](https://github.com/badlogic/pi-mono/pull/3412) by [@vladlearns](https://github.com/vladlearns))
- Fixed non-vision model requests to replace user and tool-result image blocks with explicit text placeholders instead of silently dropping them during provider payload conversion ([#3429](https://github.com/badlogic/pi-mono/issues/3429))
- Fixed direct OpenAI Chat Completions requests to map `sessionId` and `cacheRetention` to OpenAI prompt caching fields, sending `prompt_cache_key` when caching is enabled and `prompt_cache_retention: "24h"` for direct `api.openai.com` requests with long retention ([#3426](https://github.com/badlogic/pi-mono/issues/3426))
- Fixed OpenAI-compatible Chat Completions requests to optionally send aligned `session_id`, `x-client-request-id`, and `x-session-affinity` session-affinity headers from `sessionId` via `compat.sendSessionAffinityHeaders`, enabling cache-affinity routing for backends such as Fireworks ([#3430](https://github.com/badlogic/pi-mono/issues/3430))
- Fixed direct Bedrock runtime client construction to pass `model.baseUrl` through as the SDK `endpoint`, restoring support for custom Bedrock endpoints such as VPC or proxy routes ([#3402](https://github.com/badlogic/pi-mono/pull/3402) by [@wirjo](https://github.com/wirjo))
- Fixed OpenAI-compatible Chat Completions Anthropic-style prompt caching to apply `cache_control` markers to the system prompt, last tool definition, and last user/assistant text content via `compat.cacheControlFormat`, and enabled that compat for OpenCode/OpenCode Go Qwen 3.5/3.6 Plus models so prompt caching works there too ([#3392](https://github.com/badlogic/pi-mono/issues/3392))

## [0.67.68] - 2026-04-17

### Fixed

- Fixed Bedrock bearer-token authentication to use the SDK's native token auth path and omit Claude `thinking.display` for GovCloud targets, avoiding duplicate `Authorization` headers and GovCloud Converse validation errors ([#3359](https://github.com/badlogic/pi-mono/issues/3359))
- Fixed direct Mistral tool definitions to strip TypeBox symbol metadata before passing schemas to the SDK, restoring tool calls after the SDK's stricter outbound validation ([#3361](https://github.com/badlogic/pi-mono/issues/3361))

## [0.67.67] - 2026-04-17

### Added

- Added Bedrock Converse bearer-token authentication via `AWS_BEARER_TOKEN_BEDROCK`, enabling API-key style access without SigV4 credentials ([#3125](https://github.com/badlogic/pi-mono/pull/3125) by [@wirjo](https://github.com/wirjo))

### Fixed

- Fixed Anthropic and Bedrock adaptive-thinking payload tests to expect the default `display: "summarized"` field when reasoning is enabled.
- Fixed Mistral Small 4 reasoning requests to use `reasoning_effort` instead of `prompt_mode`, restoring default thinking support for `mistral-small-2603` and `mistral-small-latest` ([#3338](https://github.com/badlogic/pi-mono/issues/3338))
- Fixed `qwen-chat-template` OpenAI-compatible requests to set `chat_template_kwargs.preserve_thinking: true`, preserving prior Qwen thinking across turns so multi-turn tool calls keep their arguments instead of degrading to empty `{}` payloads ([#3325](https://github.com/badlogic/pi-mono/issues/3325))
- Fixed OpenAI Codex service-tier accounting to trust the explicitly requested tier when the API echoes the default tier in responses, keeping downstream usage costs aligned with the caller-selected tier ([#3307](https://github.com/badlogic/pi-mono/pull/3307) by [@markusylisiurunen](https://github.com/markusylisiurunen))

## [0.67.6] - 2026-04-16

### Added

- Added `onResponse` to `StreamOptions` so callers can inspect provider HTTP status and headers after each response arrives and before the response stream is consumed ([#3128](https://github.com/badlogic/pi-mono/issues/3128))
- Added `thinkingDisplay` (`"summarized" | "omitted"`) to `AnthropicOptions` and `BedrockOptions`, wiring it through to the Anthropic/Bedrock `thinking` config. Defaults to `"summarized"` so Claude Opus 4.7 and Mythos Preview keep returning thinking text; set it to `"omitted"` to skip thinking streaming for faster time-to-first-text-token.

### Fixed

- Fixed OpenAI Responses prompt caching for non-`api.openai.com` base URLs (OpenAI-compatible proxies such as litellm, theclawbay) by sending the `session_id` and `x-client-request-id` cache-affinity headers unconditionally when a `sessionId` is provided, matching the official Codex CLI behavior ([#3264](https://github.com/badlogic/pi-mono/pull/3264) by [@vegarsti](https://github.com/vegarsti))

## [0.67.5] - 2026-04-16

### Fixed

- Fixed Opus 4.7 adaptive thinking configuration across Anthropic and Bedrock providers by recognizing Opus 4.7 adaptive-thinking support and mapping `xhigh` reasoning to provider-supported effort values ([#3286](https://github.com/badlogic/pi-mono/pull/3286) by [@markusylisiurunen](https://github.com/markusylisiurunen))

## [0.67.4] - 2026-04-16

### Changed

- Added `claude-opus-4-7` model for Anthropic, OpenRouter.
- Changed Anthropic prompt caching to add a `cache_control` breakpoint on the last tool definition, so tool schemas can be cached independently from transcript updates while preserving existing cache retention behavior ([#3260](https://github.com/badlogic/pi-mono/issues/3260))
- Changed Kimi Coding model generation to normalize deprecated `k2p5` to `kimi-for-coding` from models.dev data and removed the old static fallback model list ([#3242](https://github.com/badlogic/pi-mono/issues/3242))

## [0.67.3] - 2026-04-15

### Fixed

- Fixed `google-vertex` API key resolution to treat `gcp-vertex-credentials` as an Application Default Credentials marker instead of a literal API key, so marker-based setups correctly fall back to ADC ([#3221](https://github.com/badlogic/pi-mono/pull/3221) by [@deepkilo](https://github.com/deepkilo))

## [0.67.2] - 2026-04-14

### Fixed

- Fixed direct OpenAI Responses requests to send aligned `prompt_cache_key`, `session_id`, and `x-client-request-id` values when `sessionId` is provided, improving prompt cache affinity for append-only sessions ([#3018](https://github.com/badlogic/pi-mono/pull/3018) by [@steipete](https://github.com/steipete))
- Fixed streaming-only `partialJson` scratch buffers leaking into persisted OpenAI Responses tool calls, which could corrupt follow-up payloads on resumed conversations.

## [0.67.1] - 2026-04-13

## [0.67.0] - 2026-04-13

### Added

- Added full `OpenRouterRouting` field support, including fallbacks, parameter requirements, data collection, ZDR, ignore lists, quantizations, provider sorting, max price, and preferred throughput and latency constraints ([#2904](https://github.com/badlogic/pi-mono/pull/2904) by [@zmberber](https://github.com/zmberber))

### Fixed

- Bumped default Antigravity User-Agent version to `1.21.9` ([#2901](https://github.com/badlogic/pi-mono/pull/2901) by [@aadishv](https://github.com/aadishv))
- Fixed thinking levels for Gemma 4 models to use `thinkingLevel` and map Pi reasoning levels to the model's supported thinking levels ([#2903](https://github.com/badlogic/pi-mono/pull/2903) by [@aadishv](https://github.com/aadishv))
- Fixed Gemini 2.5 Flash Lite minimal thinking budget to use the model's supported 512-token minimum instead of the regular Flash 128-token minimum, avoiding invalid thinking budget errors ([#2861](https://github.com/badlogic/pi-mono/pull/2861) by [@JasonOA888](https://github.com/JasonOA888))
- Fixed OpenAI Codex Responses requests to forward configured `serviceTier` values, restoring service-tier selection for Codex sessions ([#2996](https://github.com/badlogic/pi-mono/pull/2996) by [@markusylisiurunen](https://github.com/markusylisiurunen))

## [0.66.1] - 2026-04-08

## [0.66.0] - 2026-04-08

### Fixed

- Fixed bare `readline` import to use `node:readline` prefix for Deno compatibility ([#2885](https://github.com/badlogic/pi-mono/issues/2885) by [@milosv-vtool](https://github.com/milosv-vtool))

## [0.65.2] - 2026-04-06

## [0.65.1] - 2026-04-05

### Fixed

- Fixed OpenAI-compatible completions streaming usage to preserve `prompt_tokens_details.cache_write_tokens` and normalize OpenRouter `cached_tokens` to previous-request cache hits only, preventing cache read/write double counting in `usage` and cost calculation ([#2802](https://github.com/badlogic/pi-mono/issues/2802))

## [0.65.0] - 2026-04-03

### Added

- Added tool streaming support for newer Z.ai models ([#2732](https://github.com/badlogic/pi-mono/pull/2732) by [@kaofelix](https://github.com/kaofelix))

### Fixed

- Fixed Anthropic context overflow detection to recognize HTTP 413 `request_too_large` errors, so callers can trigger compaction and retry instead of getting stuck on repeated oversized-image requests ([#2734](https://github.com/badlogic/pi-mono/issues/2734))
- Fixed OpenAI Responses tool-call streaming to emit a `toolcall_delta` when function call arguments arrive only in `response.function_call_arguments.done`, and to emit only the missing suffix when `.done` extends earlier streamed arguments ([#2745](https://github.com/badlogic/pi-mono/issues/2745))
- Fixed Bedrock throttling errors being misidentified as context overflow, causing unnecessary compaction instead of retry ([#2699](https://github.com/badlogic/pi-mono/pull/2699) by [@xu0o0](https://github.com/xu0o0))

## [0.64.0] - 2026-03-29

### Added

- Added opt-in faux provider helpers for deterministic tests and scripted demos: `registerFauxProvider()`, `fauxAssistantMessage()`, `fauxText()`, `fauxThinking()`, and `fauxToolCall()`.

## [0.63.2] - 2026-03-29

## [0.63.1] - 2026-03-27

### Added

- Added `gemini-3.1-pro-preview-customtools` model support for the `google-vertex` provider ([#2610](https://github.com/badlogic/pi-mono/pull/2610) by [@gordonhwc](https://github.com/gordonhwc))

### Fixed

- Fixed context overflow detection to recognize Ollama error responses like `prompt too long; exceeded max context length ...`, so callers can trigger compaction and retry instead of surfacing the raw overflow error ([#2626](https://github.com/badlogic/pi-mono/issues/2626))

## [0.63.0] - 2026-03-27

### Breaking Changes

- Removed deprecated direct `minimax` and `minimax-cn` model IDs, keeping only `MiniMax-M2.7` and `MiniMax-M2.7-highspeed`. Update pinned model IDs to one of those supported direct MiniMax models, or use another provider route that still exposes the older IDs ([#2596](https://github.com/badlogic/pi-mono/pull/2596) by [@liyuan97](https://github.com/liyuan97))

### Fixed

- Fixed GitHub Copilot OpenAI Responses requests to omit the `reasoning` field entirely when no reasoning effort is requested, avoiding `400` errors from Copilot `gpt-5-mini` rejecting `reasoning: { effort: "none" }` during internal summary calls ([#2567](https://github.com/badlogic/pi-mono/issues/2567))
- Fixed Google and Vertex cost calculation to subtract cached prompt tokens from billable input tokens instead of double-counting them when providers report `cachedContentTokenCount` ([#2588](https://github.com/badlogic/pi-mono/pull/2588) by [@sparkleMing](https://github.com/sparkleMing))

## [0.62.0] - 2026-03-23

### Added

- Added `requestMetadata` option to `BedrockOptions` for AWS cost allocation tagging; key-value pairs are forwarded to the Bedrock Converse API `requestMetadata` field and appear in AWS Cost Explorer split cost allocation data ([#2511](https://github.com/badlogic/pi-mono/pull/2511) by [@wjonaskr](https://github.com/wjonaskr))
- Exported `BedrockOptions` type from the package root entry point, consistent with other provider option types.

### Fixed

- Fixed OpenAI Responses replay for foreign tool-call item IDs by hashing foreign `function_call.id` values into bounded `fc_<hash>` IDs instead of preserving backend-specific normalized shapes that OpenAI Codex rejects.
- Fixed Anthropic thinking disable handling to send `thinking: { type: "disabled" }` for reasoning-capable models when thinking is explicitly off, and added payload and env-gated end-to-end coverage for the Anthropic provider ([#2022](https://github.com/badlogic/pi-mono/issues/2022))
- Fixed explicit thinking disable handling across Google, Google Vertex, Gemini CLI, OpenAI Responses, Azure OpenAI Responses, and OpenRouter-backed OpenAI-compatible completions. Gemini 3 models now fall back to the lowest supported thinking level when full disable is not supported, and OpenAI/OpenRouter reasoning models now send explicit `none` effort instead of relying on provider defaults ([#2490](https://github.com/badlogic/pi-mono/issues/2490))
- Fixed OpenAI-compatible completions streams to ignore null chunks instead of crashing ([#2466](https://github.com/badlogic/pi-mono/pull/2466) by [@Cheng-Zi-Qing](https://github.com/Cheng-Zi-Qing))

## [0.61.1] - 2026-03-20

### Changed

- Changed MiniMax model metadata to add missing `MiniMax-M2.1-highspeed` entries for the `minimax` and `minimax-cn` providers and normalize MiniMax Anthropic-compatible context limits to the provider's supported model set ([#2445](https://github.com/badlogic/pi-mono/pull/2445) by [@1500256797](https://github.com/1500256797))

## [0.61.0] - 2026-03-20

### Added

- Added `gpt-5.4-mini` model support for the `openai-codex` provider with Codex pricing metadata and unit coverage ([#2334](https://github.com/badlogic/pi-mono/pull/2334) by [@justram](https://github.com/justram))

### Fixed

- Fixed `validateToolArguments()` to fall back gracefully when AJV schema compilation is blocked in restricted runtimes such as Cloudflare Workers, allowing tool execution to proceed without schema validation ([#2395](https://github.com/badlogic/pi-mono/issues/2395))
- Fixed `google-vertex` API key resolution to ignore placeholder auth markers like `<authenticated>` and fall back to ADC instead of sending them as literal API keys ([#2335](https://github.com/badlogic/pi-mono/issues/2335))
- Fixed OpenRouter reasoning requests to use the provider's nested `reasoning.effort` payload instead of OpenAI's `reasoning_effort`, restoring thinking level support for OpenRouter models ([#2298](https://github.com/badlogic/pi-mono/pull/2298) by [@PriNova](https://github.com/PriNova))
- Fixed Bedrock prompt caching for application inference profiles by allowing cache points to be forced with `AWS_BEDROCK_FORCE_CACHE=1` when the profile ARN does not expose the underlying Claude model name ([#2346](https://github.com/badlogic/pi-mono/pull/2346) by [@haoqixu](https://github.com/haoqixu))

## [0.60.0] - 2026-03-18

### Fixed

- Fixed Gemini 3 and Antigravity image tool results to stay inline as multimodal tool responses instead of being rerouted through separate follow-up messages ([#2052](https://github.com/badlogic/pi-mono/issues/2052))
- Fixed Bedrock Claude 4.6 model metadata to use the correct 200K context window instead of 1M ([#2305](https://github.com/badlogic/pi-mono/issues/2305))
- Fixed lazy built-in provider registration so compiled Bun binaries can still load providers on first use without eagerly bundling provider SDKs ([#2314](https://github.com/badlogic/pi-mono/issues/2314))
- Fixed built-in OAuth callback flows to share aligned callback handling across Anthropic, Gemini CLI, Antigravity, and OpenAI Codex, and fixed OpenAI Codex login to resolve immediately after callback completion ([#2316](https://github.com/badlogic/pi-mono/issues/2316))
- Fixed OpenAI-compatible z.ai `network_error` responses to surface as errors so callers can retry them instead of treating them as successful assistant messages ([#2313](https://github.com/badlogic/pi-mono/issues/2313))
- Fixed OpenAI Responses replay to normalize oversized resumed tool call IDs before sending them back to Codex and other Responses-compatible targets ([#2328](https://github.com/badlogic/pi-mono/issues/2328))

## [0.59.0] - 2026-03-17

### Added

- Added `client` injection support to `AnthropicOptions`, allowing callers to provide a pre-built Anthropic-compatible client instead of constructing one internally.

### Changed

- Lazy-load built-in provider modules and root provider wrappers so importing `@mariozechner/pi-ai` no longer eagerly loads provider SDKs, significantly reducing base startup cost without changing dependency installation footprint ([#2297](https://github.com/badlogic/pi-mono/issues/2297))

### Fixed

- Added provider-specific `responseId` support on `AssistantMessage` for providers that expose upstream response or message identifiers, including Anthropic, OpenAI, Google, Gemini CLI, and Mistral, and added end-to-end coverage for supported OAuth and API key providers ([#2245](https://github.com/badlogic/pi-mono/issues/2245))
- Fixed Claude 4.6 context window overrides in generated model metadata so build-time catalogs reflect the intended values ([#2286](https://github.com/badlogic/pi-mono/issues/2286))

## [0.58.4] - 2026-03-16

## [0.58.3] - 2026-03-15

## [0.58.2] - 2026-03-15

### Fixed

- Fixed Anthropic OAuth manual login and token refresh by using the localhost callback URI for pasted redirect/code flows and omitting `scope` from refresh-token requests ([#2169](https://github.com/badlogic/pi-mono/issues/2169))

## [0.58.1] - 2026-03-14

### Fixed

- Fixed OpenAI Codex websocket protocol to include required headers and properly terminate SSE streams on connection close ([#1961](https://github.com/badlogic/pi-mono/issues/1961))
- Fixed Bedrock prompt caching being enabled for non-Claude models, causing API errors ([#2053](https://github.com/badlogic/pi-mono/issues/2053))
- Fixed Qwen models via OpenAI-compatible providers by adding `qwen-chat-template` compat mode that uses Qwen's native chat template format ([#2020](https://github.com/badlogic/pi-mono/issues/2020))
- Fixed Bedrock unsigned thinking replay to handle edge cases with empty or malformed thinking blocks ([#2063](https://github.com/badlogic/pi-mono/issues/2063))
- Fixed xhigh reasoning effort detection for Claude Opus 4.6 to match by model ID instead of requiring explicit capability flag ([#2040](https://github.com/badlogic/pi-mono/issues/2040))
- Handle `finish_reason: "end"` from Ollama/LM Studio by mapping it to `"stop"` instead of throwing ([#2142](https://github.com/badlogic/pi-mono/issues/2142))

## [0.58.0] - 2026-03-14

### Added

- Added `GOOGLE_CLOUD_API_KEY` environment variable support for the `google-vertex` provider as an alternative to Application Default Credentials ([#1976](https://github.com/badlogic/pi-mono/pull/1976) by [@gordonhwc](https://github.com/gordonhwc))

### Changed

- Raised Claude Opus 4.6, Sonnet 4.6, and related Bedrock model context windows from 200K to 1M tokens ([#2135](https://github.com/badlogic/pi-mono/pull/2135) by [@mitsuhiko](https://github.com/mitsuhiko))

### Fixed

- Fixed GitHub Copilot device-code login polling to respect OAuth slow-down intervals, wait before the first token poll, and include a clearer clock-drift hint in WSL/VM environments when repeated slow-downs lead to timeout.
- Fixed usage statistics not being captured for OpenAI-compatible providers that return usage in `choice.usage` instead of the standard `chunk.usage` (e.g., Moonshot/Kimi) ([#2017](https://github.com/badlogic/pi-mono/issues/2017))
- Fixed tool result images not being sent in `function_call_output` items for OpenAI Responses API providers, causing image data to be silently dropped in tool results ([#2104](https://github.com/badlogic/pi-mono/issues/2104))
- Fixed assistant content being sent as structured content blocks instead of plain strings in the `openai-completions` provider, causing errors with some OpenAI-compatible backends ([#2008](https://github.com/badlogic/pi-mono/pull/2008) by [@geraldoaax](https://github.com/geraldoaax))
- Fixed error details in OpenAI Responses `response.failed` handler to include status code, error code, and message instead of a generic failure ([#1956](https://github.com/badlogic/pi-mono/pull/1956) by [@drewburr](https://github.com/drewburr))

## [0.57.1] - 2026-03-07

### Fixed

- Fixed context overflow detection to recognize z.ai `model_context_window_exceeded` errors surfaced through OpenAI-compatible stop reason handling ([#1937](https://github.com/badlogic/pi-mono/issues/1937))

## [0.57.0] - 2026-03-07

### Added

- Added per-request payload inspection and replacement hook support via `beforeProviderRequest`, allowing callers to inspect or replace provider payloads before sending.

## [0.56.3] - 2026-03-06

### Added

- Added `claude-sonnet-4-6` model for the `google-antigravity` provider ([#1859](https://github.com/badlogic/pi-mono/issues/1859)).
- Bumped default Antigravity User-Agent version to `1.18.4` ([#1859](https://github.com/badlogic/pi-mono/issues/1859)).

### Fixed

- Fixed Antigravity Claude thinking beta header detection to use provider and model capability instead of `-thinking` suffix, so models like `claude-sonnet-4-6` receive the header correctly ([#1859](https://github.com/badlogic/pi-mono/issues/1859)).
- Fixed OpenAI Responses reasoning replay regression that dropped reasoning blocks on follow-up turns ([#1878](https://github.com/badlogic/pi-mono/issues/1878))

## [0.56.2] - 2026-03-05

### Added

- Added `gpt-5.4` model support for `openai`, `openai-codex`, `azure-openai-responses`, and `opencode` providers, with GPT-5.4 treated as xhigh-capable and capped to a 272000 context window in built-in metadata.
- Added `gpt-5.3-codex` fallback model availability for `github-copilot` until upstream model catalogs include it ([#1853](https://github.com/badlogic/pi-mono/issues/1853)).

### Fixed

- Preserved OpenAI Responses assistant `phase` metadata (`commentary`, `final_answer`) across turns by encoding `id` and `phase` in `textSignature` for session persistence and replay, with backward compatibility for legacy plain signatures ([#1819](https://github.com/badlogic/pi-mono/issues/1819)).
- Fixed OpenAI Responses replay to omit empty thinking blocks, avoiding invalid no-op reasoning items in follow-up turns.
- Switched the Mistral provider from the OpenAI-compatible completions path to Mistral's native SDK and conversations API, preserving native thinking blocks and Mistral-specific message semantics across turns ([#1716](https://github.com/badlogic/pi-mono/issues/1716)).
- Fixed Antigravity endpoint fallback: 403/404 responses now cascade to the next endpoint instead of throwing immediately, added `autopush-cloudcode-pa.sandbox` endpoint to the fallback list, and removed extra fingerprint headers (`X-Goog-Api-Client`, `Client-Metadata`) from Antigravity requests ([#1830](https://github.com/badlogic/pi-mono/issues/1830)).
- Fixed `@mariozechner/pi-ai/oauth` package exports to point directly at built `dist` files, avoiding broken TypeScript resolution through unpublished wrapper targets ([#1856](https://github.com/badlogic/pi-mono/issues/1856)).
- Fixed Gemini 3 unsigned tool call replay: use `skip_thought_signature_validator` sentinel instead of converting function calls to text, preserving structured tool call context across multi-turn conversations ([#1829](https://github.com/badlogic/pi-mono/issues/1829)).

## [0.56.1] - 2026-03-05

## [0.56.0] - 2026-03-04

### Breaking Changes

- Moved Node OAuth runtime exports off the top-level package entry. Import OAuth login/refresh functions from `@mariozechner/pi-ai/oauth` instead of `@mariozechner/pi-ai` ([#1814](https://github.com/badlogic/pi-mono/issues/1814))

### Added

- Added `gemini-3.1-flash-lite-preview` fallback model entry for the `google` provider so it remains selectable until upstream model catalogs include it ([#1785](https://github.com/badlogic/pi-mono/issues/1785), thanks [@n-WN](https://github.com/n-WN)).
- Added OpenCode Go provider support with `opencode-go` model catalog entries and `OPENCODE_API_KEY` environment variable support ([#1757](https://github.com/badlogic/pi-mono/issues/1757)).

### Changed

- Updated Antigravity Gemini 3.1 model metadata and request headers to match current upstream behavior.

### Fixed

- Fixed Gemini 3.1 thinking-level detection in `google` and `google-vertex` providers so `gemini-3.1-*` models use Gemini 3 level-based thinking config instead of budget fallback ([#1785](https://github.com/badlogic/pi-mono/issues/1785), thanks [@n-WN](https://github.com/n-WN)).
- Fixed browser bundling failures by lazy-loading the Bedrock provider and removing Node-only side effects from the default browser import graph ([#1814](https://github.com/badlogic/pi-mono/issues/1814)).
- Fixed `ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING` failures by replacing `Function`-based dynamic imports with module dynamic imports in browser-safe provider loading paths ([#1814](https://github.com/badlogic/pi-mono/issues/1814)).
- Fixed Bedrock region resolution for `AWS_PROFILE` by honoring `region` from the selected profile when present ([#1800](https://github.com/badlogic/pi-mono/issues/1800)).
- Fixed Groq Qwen3 reasoning effort mapping by translating unsupported effort values to provider-supported values ([#1745](https://github.com/badlogic/pi-mono/issues/1745)).

## [0.55.4] - 2026-03-02

## [0.55.3] - 2026-02-27

## [0.55.2] - 2026-02-27

### Fixed

- Restored built-in OAuth providers when unregistering dynamically registered provider IDs and added `resetOAuthProviders()` for registry reset flows.
- Fixed Z.ai thinking control using wrong parameter name (`thinking` instead of `enable_thinking`), causing thinking to always be enabled and wasting tokens/latency ([#1674](https://github.com/badlogic/pi-mono/pull/1674) by [@okuyam2y](https://github.com/okuyam2y))
- Fixed `redacted_thinking` blocks being silently dropped during Anthropic streaming. They are now captured as `ThinkingContent` with `redacted: true`, passed back to the API in multi-turn conversations, and handled in cross-model message transformation ([#1665](https://github.com/badlogic/pi-mono/pull/1665) by [@tctev](https://github.com/tctev))
- Fixed `interleaved-thinking-2025-05-14` beta header being sent for adaptive thinking models (Opus 4.6, Sonnet 4.6) where the header is deprecated or redundant ([#1665](https://github.com/badlogic/pi-mono/pull/1665) by [@tctev](https://github.com/tctev))
- Fixed temperature being sent alongside extended thinking, which is incompatible with both adaptive and budget-based thinking modes ([#1665](https://github.com/badlogic/pi-mono/pull/1665) by [@tctev](https://github.com/tctev))
- Fixed `(external, cli)` user-agent flag causing 401 errors on Anthropic setup-token endpoint ([#1677](https://github.com/badlogic/pi-mono/pull/1677) by [@LazerLance777](https://github.com/LazerLance777))
- Fixed crash when OpenAI-compatible provider returns a chunk with no `choices` array by adding optional chaining ([#1671](https://github.com/badlogic/pi-mono/issues/1671))

## [0.55.1] - 2026-02-26

### Added

- Added `gemini-3.1-pro-preview` model support to the `google-gemini-cli` provider ([#1599](https://github.com/badlogic/pi-mono/pull/1599) by [@audichuang](https://github.com/audichuang))

### Fixed

- Fixed adaptive thinking for Claude Sonnet 4.6 in Anthropic and Bedrock providers, and clamped unsupported `xhigh` effort values to supported levels ([#1548](https://github.com/badlogic/pi-mono/pull/1548) by [@tctev](https://github.com/tctev))
- Fixed Vertex ADC credential detection race by avoiding caching a false negative during async import initialization ([#1550](https://github.com/badlogic/pi-mono/pull/1550) by [@jeremiahgaylord-web](https://github.com/jeremiahgaylord-web))

## [0.55.0] - 2026-02-24

## [0.54.2] - 2026-02-23

## [0.54.1] - 2026-02-22

## [0.54.0] - 2026-02-19

## [0.53.1] - 2026-02-19

## [0.53.0] - 2026-02-17

### Added

- Added Anthropic `claude-sonnet-4-6` fallback model entry to generated model definitions.

## [0.52.12] - 2026-02-13

### Added

- Added `transport` to `StreamOptions` with values `"sse"`, `"websocket"`, and `"auto"` (currently supported by `openai-codex-responses`).
- Added WebSocket transport support for OpenAI Codex Responses (`openai-codex-responses`).

### Changed

- OpenAI Codex Responses now defaults to SSE transport unless `transport` is explicitly set.
- OpenAI Codex Responses WebSocket connections are cached per `sessionId` and expire after 5 minutes of inactivity.

## [0.52.11] - 2026-02-13

### Added

- Added MiniMax M2.5 model entries for `minimax`, `minimax-cn`, `openrouter`, and `vercel-ai-gateway` providers, plus `minimax-m2.5-free` for `opencode`.

## [0.52.10] - 2026-02-12

### Added

- Added optional `metadata` field to `StreamOptions` for passing provider-specific metadata (e.g. Anthropic `user_id` for abuse tracking/rate limiting) ([#1384](https://github.com/badlogic/pi-mono/pull/1384) by [@7Sageer](https://github.com/7Sageer))
- Added `gpt-5.3-codex-spark` model definition for OpenAI and OpenAI Codex providers (128k context, text-only, research preview). Not yet functional, may become available in the next few hours or days.

### Changed

- Routed GitHub Copilot Claude 4.x models through Anthropic Messages API, centralized Copilot dynamic header handling, and added Copilot Claude Anthropic stream coverage ([#1353](https://github.com/badlogic/pi-mono/pull/1353) by [@NateSmyth](https://github.com/NateSmyth))

### Fixed

- Fixed OpenAI completions and responses streams to tolerate malformed trailing tool-call JSON without failing parsing ([#1424](https://github.com/badlogic/pi-mono/issues/1424))

## [0.52.9] - 2026-02-08

### Changed

- Updated the Antigravity system instruction to a more compact version for Google Gemini CLI compatibility

### Fixed

- Use `parametersJsonSchema` for Google provider tool declarations to support full JSON Schema (anyOf, oneOf, const, etc.) ([#1398](https://github.com/badlogic/pi-mono/issues/1398) by [@jarib](https://github.com/jarib))
- Reverted incorrect Antigravity model change: `claude-opus-4-6-thinking` back to `claude-opus-4-5-thinking` (model doesn't exist on Antigravity endpoint)
- Corrected opencode context windows for Claude Sonnet 4 and 4.5 ([#1383](https://github.com/badlogic/pi-mono/issues/1383))

## [0.52.8] - 2026-02-07

### Added

- Added OpenRouter `auto` model alias for automatic model routing ([#1361](https://github.com/badlogic/pi-mono/pull/1361) by [@yogasanas](https://github.com/yogasanas))

### Changed

- Replaced Claude Opus 4.5 with Opus 4.6 in model definitions ([#1345](https://github.com/badlogic/pi-mono/pull/1345) by [@calvin-hpnet](https://github.com/calvin-hpnet))

## [0.52.7] - 2026-02-06

### Added

- Added `AWS_BEDROCK_SKIP_AUTH` and `AWS_BEDROCK_FORCE_HTTP1` environment variables for connecting to unauthenticated Bedrock proxies ([#1320](https://github.com/badlogic/pi-mono/pull/1320) by [@virtuald](https://github.com/virtuald))

### Fixed

- Set OpenAI Responses API requests to `store: false` by default to avoid server-side history logging ([#1308](https://github.com/badlogic/pi-mono/issues/1308))
- Re-exported TypeBox `Type`, `Static`, and `TSchema` from `@mariozechner/pi-ai` to match documentation and avoid duplicate TypeBox type identity issues in pnpm setups ([#1338](https://github.com/badlogic/pi-mono/issues/1338))
- Fixed Bedrock adaptive thinking handling for Claude Opus 4.6 with interleaved thinking beta responses ([#1323](https://github.com/badlogic/pi-mono/pull/1323) by [@markusylisiurunen](https://github.com/markusylisiurunen))
- Fixed `AWS_BEDROCK_SKIP_AUTH` environment detection to avoid `process` access in non-Node.js environments

## [0.52.6] - 2026-02-05

## [0.52.5] - 2026-02-05

### Fixed

- Fixed `supportsXhigh()` to treat Anthropic Messages Opus 4.6 models as xhigh-capable so `streamSimple` can map `xhigh` to adaptive effort `max`

## [0.52.4] - 2026-02-05

## [0.52.3] - 2026-02-05

### Fixed

- Fixed Bedrock Opus 4.6 model IDs (removed `:0` suffix) and cache pricing for `us.*` and `eu.*` variants
- Added missing `eu.anthropic.claude-opus-4-6-v1` inference profile to model catalog
- Fixed Claude Opus 4.6 context window metadata to 200000 for Anthropic and OpenCode providers

## [0.52.2] - 2026-02-05

## [0.52.1] - 2026-02-05

### Added

- Added adaptive thinking support for Claude Opus 4.6 with effort levels (`low`, `medium`, `high`, `max`)
- Added `effort` option to `AnthropicOptions` for controlling adaptive thinking depth
- `thinkingEnabled` now automatically uses adaptive thinking for Opus 4.6+ models and budget-based thinking for older models
- `streamSimple`/`completeSimple` automatically map `ThinkingLevel` to effort levels for Opus 4.6

### Changed

- Updated `@anthropic-ai/sdk` to 0.73.0
- Updated `@aws-sdk/client-bedrock-runtime` to 3.983.0
- Updated `@google/genai` to 1.40.0
- Removed `fast-xml-parser` override (no longer needed)

## [0.52.0] - 2026-02-05

### Added

- Added Claude Opus 4.6 model to the generated model catalog
- Added GPT-5.3 Codex model to the generated model catalog (OpenAI Codex provider only)

## [0.51.6] - 2026-02-04

### Fixed

- Fixed OpenAI Codex Responses provider to respect configured baseUrl ([#1244](https://github.com/badlogic/pi-mono/issues/1244))

## [0.51.5] - 2026-02-04

### Changed

- Changed Bedrock model generation to drop legacy workarounds now handled upstream ([#1239](https://github.com/badlogic/pi-mono/pull/1239) by [@unexge](https://github.com/unexge))

## [0.51.4] - 2026-02-03

## [0.51.3] - 2026-02-03

### Fixed

- Fixed xhigh thinking level support check to accept gpt-5.2 model IDs ([#1209](https://github.com/badlogic/pi-mono/issues/1209))

## [0.51.2] - 2026-02-03

## [0.51.1] - 2026-02-02

### Fixed

- Fixed `cache_control` not being applied to string-format user messages in Anthropic provider

## [0.51.0] - 2026-02-01

### Fixed

- Fixed `cacheRetention` option not being passed through in `buildBaseOptions` ([#1154](https://github.com/badlogic/pi-mono/issues/1154))
- Fixed OAuth login/refresh not using HTTP proxy settings (`HTTP_PROXY`, `HTTPS_PROXY` env vars) ([#1132](https://github.com/badlogic/pi-mono/issues/1132))
- Fixed OpenAI-compatible completions to omit unsupported `strict` tool fields for providers that reject them ([#1172](https://github.com/badlogic/pi-mono/issues/1172))

## [0.50.9] - 2026-02-01

### Added

- Added `PI_AI_ANTIGRAVITY_VERSION` environment variable to override the Antigravity User-Agent version when Google updates their version requirements ([#1129](https://github.com/badlogic/pi-mono/issues/1129))
- Added `cacheRetention` stream option with provider-specific mappings for prompt cache controls, defaulting to short retention ([#1134](https://github.com/badlogic/pi-mono/issues/1134))

## [0.50.8] - 2026-02-01

### Added

- Added `maxRetryDelayMs` option to `StreamOptions` to cap server-requested retry delays. When a provider (e.g., Google Gemini CLI) requests a delay longer than this value, the request fails immediately with an informative error instead of waiting silently. Default: 60000ms (60 seconds). Set to 0 to disable the cap. ([#1123](https://github.com/badlogic/pi-mono/issues/1123))
- Added Qwen thinking format support for OpenAI-compatible completions via `enable_thinking`. ([#940](https://github.com/badlogic/pi-mono/pull/940) by [@4h9fbZ](https://github.com/4h9fbZ))

## [0.50.7] - 2026-01-31

## [0.50.6] - 2026-01-30

## [0.50.5] - 2026-01-30

## [0.50.4] - 2026-01-30

### Added

- Added Vercel AI Gateway routing support via `vercelGatewayRouting` option in model config ([#1051](https://github.com/badlogic/pi-mono/pull/1051) by [@ben-vargas](https://github.com/ben-vargas))

### Fixed

- Updated Antigravity User-Agent from 1.11.5 to 1.15.8 to fix rejected requests ([#1079](https://github.com/badlogic/pi-mono/issues/1079))
- Fixed tool call argument defaults for Anthropic and Google history conversion when providers omit inputs ([#1065](https://github.com/badlogic/pi-mono/issues/1065))

## [0.50.3] - 2026-01-29

### Added

- Added Kimi For Coding provider support (Moonshot AI's Anthropic-compatible coding API)

## [0.50.2] - 2026-01-29

### Added

- Added Hugging Face provider support via OpenAI-compatible Inference Router ([#994](https://github.com/badlogic/pi-mono/issues/994))
- Added `PI_CACHE_RETENTION` environment variable to control cache TTL for Anthropic (5m vs 1h) and OpenAI (in-memory vs 24h). Set to `long` for extended retention. Only applies to direct API calls (api.anthropic.com, api.openai.com). ([#967](https://github.com/badlogic/pi-mono/issues/967))

### Fixed

- Fixed OpenAI completions `toolChoice` handling to correctly set `type: "function"` wrapper ([#998](https://github.com/badlogic/pi-mono/pull/998) by [@williamtwomey](https://github.com/williamtwomey))
- Fixed cross-provider handoff failing when switching from OpenAI Responses API providers (github-copilot, openai-codex) to other providers due to pipe-separated tool call IDs not being normalized, and trailing underscores in truncated IDs being rejected by OpenAI Codex ([#1022](https://github.com/badlogic/pi-mono/issues/1022))
- Fixed 429 rate limit errors incorrectly triggering auto-compaction instead of retry with backoff ([#1038](https://github.com/badlogic/pi-mono/issues/1038))
- Fixed Anthropic provider to handle `sensitive` stop_reason returned by API ([#978](https://github.com/badlogic/pi-mono/issues/978))
- Fixed DeepSeek API compatibility by detecting `deepseek.com` URLs and disabling unsupported `developer` role ([#1048](https://github.com/badlogic/pi-mono/issues/1048))
- Fixed Anthropic provider to preserve input token counts when proxies omit them in `message_delta` events ([#1045](https://github.com/badlogic/pi-mono/issues/1045))

## [0.50.1] - 2026-01-26

### Fixed

- Fixed OpenCode Zen model generation to exclude deprecated models ([#970](https://github.com/badlogic/pi-mono/pull/970) by [@DanielTatarkin](https://github.com/DanielTatarkin))

## [0.50.0] - 2026-01-26

### Added

- Added OpenRouter provider routing support for custom models via `openRouterRouting` compat field ([#859](https://github.com/badlogic/pi-mono/pull/859) by [@v01dpr1mr0s3](https://github.com/v01dpr1mr0s3))
- Added `azure-openai-responses` provider support for Azure OpenAI Responses API. ([#890](https://github.com/badlogic/pi-mono/pull/890) by [@markusylisiurunen](https://github.com/markusylisiurunen))
- Added HTTP proxy environment variable support for API requests ([#942](https://github.com/badlogic/pi-mono/pull/942) by [@haoqixu](https://github.com/haoqixu))
- Added `createAssistantMessageEventStream()` factory function for use in extensions.
- Added `resetApiProviders()` to clear and re-register built-in API providers.

### Changed

- Refactored API streaming dispatch to use an API registry with provider-owned `streamSimple` mapping.
- Moved environment API key resolution to `env-api-keys.ts` and re-exported it from the package entrypoint.
- Azure OpenAI Responses provider now uses base URL configuration with deployment-aware model mapping and no longer includes service tier handling.

### Fixed

- Fixed Bun runtime detection for dynamic imports in browser-compatible modules (stream.ts, openai-codex-responses.ts, openai-codex.ts) ([#922](https://github.com/badlogic/pi-mono/pull/922) by [@dannote](https://github.com/dannote))
- Fixed streaming functions to use `model.api` instead of hardcoded API types
- Fixed Google providers to default tool call arguments to an empty object when omitted
- Fixed OpenAI Responses streaming to handle `arguments.done` events on OpenAI-compatible endpoints ([#917](https://github.com/badlogic/pi-mono/pull/917) by [@williballenthin](https://github.com/williballenthin))
- Fixed OpenAI Codex Responses tool strictness handling after the shared responses refactor
- Fixed Azure OpenAI Responses streaming to guard deltas before content parts and correct metadata and handoff gating
- Fixed OpenAI completions tool-result image batching after consecutive tool results ([#902](https://github.com/badlogic/pi-mono/pull/902) by [@terrorobe](https://github.com/terrorobe))

## [0.49.3] - 2026-01-22

### Added

- Added `headers` option to `StreamOptions` for custom HTTP headers in API requests. Supported by all providers except Amazon Bedrock (which uses AWS SDK auth). Headers are merged with provider defaults and `model.headers`, with `options.headers` taking precedence.
- Added `originator` option to `loginOpenAICodex()` for custom OAuth client identification
- Browser compatibility for pi-ai: replaced top-level Node.js imports with dynamic imports for browser environments ([#873](https://github.com/badlogic/pi-mono/issues/873))

### Fixed

- Fixed OpenAI Responses API 400 error "function_call without required reasoning item" when switching between models (same provider, different model). The fix omits the `id` field for function_calls from different models to avoid triggering OpenAI's reasoning/function_call pairing validation ([#886](https://github.com/badlogic/pi-mono/issues/886))

## [0.49.2] - 2026-01-19

### Added

- Added AWS credential detection for ECS/Kubernetes environments: `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`, `AWS_CONTAINER_CREDENTIALS_FULL_URI`, `AWS_WEB_IDENTITY_TOKEN_FILE` ([#848](https://github.com/badlogic/pi-mono/issues/848))

### Fixed

- Fixed OpenAI Responses 400 error "reasoning without following item" by skipping errored/aborted assistant messages entirely in transform-messages.ts ([#838](https://github.com/badlogic/pi-mono/pull/838))

### Removed

- Removed `strictResponsesPairing` compat option (no longer needed after the transform-messages fix)

## [0.49.1] - 2026-01-18

### Added

- Added `OpenAIResponsesCompat` interface with `strictResponsesPairing` option for Azure OpenAI Responses API, which requires strict reasoning/message pairing in history replay ([#768](https://github.com/badlogic/pi-mono/pull/768) by [@prateekmedia](https://github.com/prateekmedia))

### Changed

- Split `OpenAICompat` into `OpenAICompletionsCompat` and `OpenAIResponsesCompat` for type-safe API-specific compat settings

### Fixed

- Fixed tool call ID normalization for cross-provider handoffs (e.g., Codex to Antigravity Claude) ([#821](https://github.com/badlogic/pi-mono/issues/821))

## [0.49.0] - 2026-01-17

### Changed

- OpenAI Codex responses now use the context system prompt directly in the instructions field.

### Fixed

- Fixed orphaned tool results after errored assistant messages causing Codex API errors. When an assistant message has `stopReason: "error"`, its tool calls are now excluded from pending tool tracking, preventing synthetic tool results from being generated for calls that will be dropped by provider-specific converters. ([#812](https://github.com/badlogic/pi-mono/issues/812))
- Fixed Bedrock Claude max_tokens handling to always exceed thinking budget tokens, preventing compaction failures. ([#797](https://github.com/badlogic/pi-mono/pull/797) by [@pjtf93](https://github.com/pjtf93))
- Fixed Claude Code tool name normalization to match the Claude Code tool list case-insensitively and remove invalid mappings.

## [0.48.0] - 2026-01-16

### Fixed

- Fixed OpenAI-compatible provider feature detection to use `model.provider` in addition to URL, allowing custom base URLs (e.g., proxies) to work correctly with provider-specific settings ([#774](https://github.com/badlogic/pi-mono/issues/774))
- Fixed Gemini 3 context loss when switching from providers without thought signatures: unsigned tool calls are now converted to text with anti-mimicry notes instead of being skipped
- Fixed string numbers in tool arguments not being coerced to numbers during validation ([#786](https://github.com/badlogic/pi-mono/pull/786) by [@dannote](https://github.com/dannote))
- Fixed Bedrock tool call IDs to use only alphanumeric characters, avoiding API errors from invalid characters ([#781](https://github.com/badlogic/pi-mono/pull/781) by [@pjtf93](https://github.com/pjtf93))
- Fixed empty error assistant messages (from 429/500 errors) breaking the tool_use to tool_result chain by filtering them in `transformMessages`

## [0.47.0] - 2026-01-16

### Fixed

- Fixed OpenCode provider's `/v1` endpoint to use `system` role instead of `developer` role, fixing `400 Incorrect role information` error for models using `openai-completions` API ([#755](https://github.com/badlogic/pi-mono/pull/755) by [@melihmucuk](https://github.com/melihmucuk))
- Added retry logic to OpenAI Codex provider for transient errors (429, 5xx, connection failures). Uses exponential backoff with up to 3 retries. ([#733](https://github.com/badlogic/pi-mono/issues/733))

## [0.46.0] - 2026-01-15

### Added

- Added MiniMax China (`minimax-cn`) provider support ([#725](https://github.com/badlogic/pi-mono/pull/725) by [@tallshort](https://github.com/tallshort))
- Added `gpt-5.2-codex` models for GitHub Copilot and OpenCode Zen providers ([#734](https://github.com/badlogic/pi-mono/pull/734) by [@aadishv](https://github.com/aadishv))

### Fixed

- Avoid unsigned Gemini 3 tool calls ([#741](https://github.com/badlogic/pi-mono/pull/741) by [@roshanasingh4](https://github.com/roshanasingh4))
- Fixed signature support for non-Anthropic models in Amazon Bedrock provider ([#727](https://github.com/badlogic/pi-mono/pull/727) by [@unexge](https://github.com/unexge))

## [0.45.7] - 2026-01-13

### Fixed

- Fixed OpenAI Responses timeout option handling ([#706](https://github.com/badlogic/pi-mono/pull/706) by [@markusylisiurunen](https://github.com/markusylisiurunen))
- Fixed Bedrock tool call conversion to apply message transforms ([#707](https://github.com/badlogic/pi-mono/pull/707) by [@pjtf93](https://github.com/pjtf93))

## [0.45.6] - 2026-01-13

### Fixed

- Export `parseStreamingJson` from main package for tsx dev mode compatibility

## [0.45.5] - 2026-01-13

## [0.45.4] - 2026-01-13

### Added

- Added Vercel AI Gateway provider with model discovery and `AI_GATEWAY_API_KEY` env support ([#689](https://github.com/badlogic/pi-mono/pull/689) by [@timolins](https://github.com/timolins))

### Fixed

- Fixed z.ai thinking/reasoning: z.ai uses `thinking: { type: "enabled" }` instead of OpenAI's `reasoning_effort`. Added `thinkingFormat` compat flag to handle this. ([#688](https://github.com/badlogic/pi-mono/issues/688))

## [0.45.3] - 2026-01-13

## [0.45.2] - 2026-01-13

## [0.45.1] - 2026-01-13

## [0.45.0] - 2026-01-13

### Added

- MiniMax provider support with M2 and M2.1 models via Anthropic-compatible API ([#656](https://github.com/badlogic/pi-mono/pull/656) by [@dannote](https://github.com/dannote))
- Add Amazon Bedrock provider with prompt caching for Claude models (experimental, tested with Anthropic Claude models only) ([#494](https://github.com/badlogic/pi-mono/pull/494) by [@unexge](https://github.com/unexge))
- Added `serviceTier` option for OpenAI Responses requests ([#672](https://github.com/badlogic/pi-mono/pull/672) by [@markusylisiurunen](https://github.com/markusylisiurunen))
- **Anthropic caching on OpenRouter**: Interactions with Anthropic models via OpenRouter now set a 5-minute cache point using Anthropic-style `cache_control` breakpoints on the last assistant or user message. ([#584](https://github.com/badlogic/pi-mono/pull/584) by [@nathyong](https://github.com/nathyong))
- **Google Gemini CLI provider improvements**: Added Antigravity endpoint fallback (tries daily sandbox then prod when `baseUrl` is unset), header-based retry delay parsing (`Retry-After`, `x-ratelimit-reset`, `x-ratelimit-reset-after`), stable `sessionId` derivation from first user message for cache affinity, empty SSE stream retry with backoff, and `anthropic-beta` header for Claude thinking models ([#670](https://github.com/badlogic/pi-mono/pull/670) by [@kim0](https://github.com/kim0))

## [0.44.0] - 2026-01-12

## [0.43.0] - 2026-01-11

### Fixed

- Fixed Google provider thinking detection: `isThinkingPart()` now only checks `thought === true`, not `thoughtSignature`. Per Google docs, `thoughtSignature` is for context replay and can appear on any part type. Also removed `id` field from `functionCall`/`functionResponse` (rejected by Vertex AI and Cloud Code Assist), and added `textSignature` round-trip for multi-turn reasoning context. ([#631](https://github.com/badlogic/pi-mono/pull/631) by [@theBucky](https://github.com/theBucky))

## [0.42.5] - 2026-01-11

## [0.42.4] - 2026-01-10

## [0.42.3] - 2026-01-10

### Changed

- OpenAI Codex: switched to bundled system prompt matching opencode, changed originator to "pi", simplified prompt handling

## [0.42.2] - 2026-01-10

### Added

- Added `GOOGLE_APPLICATION_CREDENTIALS` env var support for Vertex AI credential detection (standard for CI/production).
- Added `supportsUsageInStreaming` compatibility flag for OpenAI-compatible providers that reject `stream_options: { include_usage: true }`. Defaults to `true`. Set to `false` in model config for providers like gatewayz.ai. ([#596](https://github.com/badlogic/pi-mono/pull/596) by [@XesGaDeus](https://github.com/XesGaDeus))
- Improved Google model pricing info ([#588](https://github.com/badlogic/pi-mono/pull/588) by [@aadishv](https://github.com/aadishv))

### Fixed

- Fixed `os.homedir()` calls at module load time; now resolved lazily when needed.
- Fixed OpenAI Responses tool strict flag to use a boolean for LM Studio compatibility ([#598](https://github.com/badlogic/pi-mono/pull/598) by [@gnattu](https://github.com/gnattu))
- Fixed Google Cloud Code Assist OAuth for paid subscriptions: properly handles long-running operations for project provisioning, supports `GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_PROJECT_ID` env vars for paid tiers, and handles VPC-SC affected users ([#582](https://github.com/badlogic/pi-mono/pull/582) by [@cmf](https://github.com/cmf))

## [0.42.1] - 2026-01-09

## [0.42.0] - 2026-01-09

### Added

- Added OpenCode Zen provider support with 26 models (Claude, GPT, Gemini, Grok, Kimi, GLM, Qwen, etc.). Set `OPENCODE_API_KEY` env var to use.

## [0.41.0] - 2026-01-09

## [0.40.1] - 2026-01-09

## [0.40.0] - 2026-01-08

## [0.39.1] - 2026-01-08

## [0.39.0] - 2026-01-08

### Fixed

- Fixed Gemini CLI abort handling: detect native `AbortError` in retry catch block, cancel SSE reader when abort signal fires ([#568](https://github.com/badlogic/pi-mono/pull/568) by [@tmustier](https://github.com/tmustier))
- Fixed Antigravity provider 429 errors by aligning request payload with CLIProxyAPI v6.6.89: inject Antigravity system instruction with `role: "user"`, set `requestType: "agent"`, and use `antigravity` userAgent. Added bridge prompt to override Antigravity behavior (identity, paths, web dev guidelines) with Pi defaults. ([#571](https://github.com/badlogic/pi-mono/pull/571) by [@ben-vargas](https://github.com/ben-vargas))
- Fixed thinking block handling for cross-model conversations: thinking blocks are now converted to plain text (no `<thinking>` tags) when switching models. Previously, `<thinking>` tags caused models to mimic the pattern and output literal tags. Also fixed empty thinking blocks causing API errors. ([#561](https://github.com/badlogic/pi-mono/issues/561))

## [0.38.0] - 2026-01-08

### Added

- `thinkingBudgets` option in `SimpleStreamOptions` for customizing token budgets per thinking level on token-based providers ([#529](https://github.com/badlogic/pi-mono/pull/529) by [@melihmucuk](https://github.com/melihmucuk))

### Breaking Changes

- Removed OpenAI Codex model aliases (`gpt-5`, `gpt-5-mini`, `gpt-5-nano`, `codex-mini-latest`, `gpt-5-codex`, `gpt-5.1-codex`, `gpt-5.1-chat-latest`). Use canonical model IDs: `gpt-5.1`, `gpt-5.1-codex-max`, `gpt-5.1-codex-mini`, `gpt-5.2`, `gpt-5.2-codex`. ([#536](https://github.com/badlogic/pi-mono/pull/536) by [@ghoulr](https://github.com/ghoulr))

### Fixed

- Fixed OpenAI Codex context window from 400,000 to 272,000 tokens to match Codex CLI defaults and prevent 400 errors. ([#536](https://github.com/badlogic/pi-mono/pull/536) by [@ghoulr](https://github.com/ghoulr))
- Fixed Codex SSE error events to surface message, code, and status. ([#551](https://github.com/badlogic/pi-mono/pull/551) by [@tmustier](https://github.com/tmustier))
- Fixed context overflow detection for `context_length_exceeded` error codes.

## [0.37.8] - 2026-01-07

## [0.37.7] - 2026-01-07

## [0.37.6] - 2026-01-06

### Added

- Exported OpenAI Codex utilities: `CacheMetadata`, `getCodexInstructions`, `getModelFamily`, `ModelFamily`, `buildCodexPiBridge`, `buildCodexSystemPrompt`, `CodexSystemPrompt` ([#510](https://github.com/badlogic/pi-mono/pull/510) by [@mitsuhiko](https://github.com/mitsuhiko))

## [0.37.5] - 2026-01-06

## [0.37.4] - 2026-01-06

## [0.37.3] - 2026-01-06

### Added

- `sessionId` option in `StreamOptions` for providers that support session-based caching. OpenAI Codex provider uses this to set `prompt_cache_key` and routing headers.

## [0.37.2] - 2026-01-05

### Fixed

- Codex provider now always includes `reasoning.encrypted_content` even when custom `include` options are passed ([#484](https://github.com/badlogic/pi-mono/pull/484) by [@kim0](https://github.com/kim0))

## [0.37.1] - 2026-01-05

## [0.37.0] - 2026-01-05

### Breaking Changes

- OpenAI Codex models no longer have per-thinking-level variants (e.g., `gpt-5.2-codex-high`). Use the base model ID and set thinking level separately. The Codex provider clamps reasoning effort to what each model supports internally. (initial implementation by [@ben-vargas](https://github.com/ben-vargas) in [#472](https://github.com/badlogic/pi-mono/pull/472))

### Added

- Headless OAuth support for all callback-server providers (Google Gemini CLI, Antigravity, OpenAI Codex): paste redirect URL when browser callback is unreachable ([#428](https://github.com/badlogic/pi-mono/pull/428) by [@ben-vargas](https://github.com/ben-vargas), [#468](https://github.com/badlogic/pi-mono/pull/468) by [@crcatala](https://github.com/crcatala))
- Cancellable GitHub Copilot device code polling via AbortSignal

### Fixed

- Codex requests now omit the `reasoning` field entirely when thinking is off, letting the backend use its default instead of forcing a value. ([#472](https://github.com/badlogic/pi-mono/pull/472))

## [0.36.0] - 2026-01-05

### Added

- OpenAI Codex OAuth provider with Responses API streaming support: `openai-codex-responses` streaming provider with SSE parsing, tool-call handling, usage/cost tracking, and PKCE OAuth flow ([#451](https://github.com/badlogic/pi-mono/pull/451) by [@kim0](https://github.com/kim0))

### Fixed

- Vertex AI dummy value for `getEnvApiKey()`: Returns `"<authenticated>"` when Application Default Credentials are configured (`~/.config/gcloud/application_default_credentials.json` exists) and both `GOOGLE_CLOUD_PROJECT` (or `GCLOUD_PROJECT`) and `GOOGLE_CLOUD_LOCATION` are set. This allows `streamSimple()` to work with Vertex AI without explicit `apiKey` option. The ADC credentials file existence check is cached per-process to avoid repeated filesystem access.

## [0.35.0] - 2026-01-05

## [0.34.2] - 2026-01-04

## [0.34.1] - 2026-01-04

## [0.34.0] - 2026-01-04

## [0.33.0] - 2026-01-04

## [0.32.3] - 2026-01-03

### Fixed

- Google Vertex AI models no longer appear in available models list without explicit authentication. Previously, `getEnvApiKey()` returned a dummy value for `google-vertex`, causing models to show up even when Google Cloud ADC was not configured.

## [0.32.2] - 2026-01-03

## [0.32.1] - 2026-01-03

## [0.32.0] - 2026-01-03

### Added

- Vertex AI provider with ADC (Application Default Credentials) support. Authenticate with `gcloud auth application-default login`, set `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION`, and access Gemini models via Vertex AI. ([#300](https://github.com/badlogic/pi-mono/pull/300) by [@default-anton](https://github.com/default-anton))

### Fixed

- **Gemini CLI rate limit handling**: Added automatic retry with server-provided delay for 429 errors. Parses delay from error messages like "Your quota will reset after 39s" and waits accordingly. Falls back to exponential backoff for other transient errors. ([#370](https://github.com/badlogic/pi-mono/issues/370))

## [0.31.1] - 2026-01-02

## [0.31.0] - 2026-01-02

### Breaking Changes

- **Agent API moved**: All agent functionality (`agentLoop`, `agentLoopContinue`, `AgentContext`, `AgentEvent`, `AgentTool`, `AgentToolResult`, etc.) has moved to `@mariozechner/pi-agent-core`. Import from that package instead of `@mariozechner/pi-ai`.

### Added

- **`GoogleThinkingLevel` type**: Exported type that mirrors Google's `ThinkingLevel` enum values (`"THINKING_LEVEL_UNSPECIFIED" | "MINIMAL" | "LOW" | "MEDIUM" | "HIGH"`). Allows configuring Gemini thinking levels without importing from `@google/genai`.
- **`ANTHROPIC_OAUTH_TOKEN` env var**: Now checked before `ANTHROPIC_API_KEY` in `getEnvApiKey()`, allowing OAuth tokens to take precedence.
- **`event-stream.js` export**: `AssistantMessageEventStream` utility now exported from package index.

### Changed

- **OAuth uses Web Crypto API**: PKCE generation and OAuth flows now use Web Crypto API (`crypto.subtle`) instead of Node.js `crypto` module. This improves browser compatibility while still working in Node.js 20+.
- **Deterministic model generation**: `generate-models.ts` now sorts providers and models alphabetically for consistent output across runs. ([#332](https://github.com/badlogic/pi-mono/pull/332) by [@mrexodia](https://github.com/mrexodia))

### Fixed

- **OpenAI completions empty content blocks**: Empty text or thinking blocks in assistant messages are now filtered out before sending to the OpenAI completions API, preventing validation errors. ([#344](https://github.com/badlogic/pi-mono/pull/344) by [@default-anton](https://github.com/default-anton))
- **Thinking token duplication**: Fixed thinking content duplication with chutes.ai provider. The provider was returning thinking content in both `reasoning_content` and `reasoning` fields, causing each chunk to be processed twice. Now only the first non-empty reasoning field is used.
- **zAi provider API mapping**: Fixed zAi models to use `openai-completions` API with correct base URL (`https://api.z.ai/api/coding/paas/v4`) instead of incorrect Anthropic API mapping. ([#344](https://github.com/badlogic/pi-mono/pull/344), [#358](https://github.com/badlogic/pi-mono/pull/358) by [@default-anton](https://github.com/default-anton))

## [0.28.0] - 2025-12-25

### Breaking Changes

- **OAuth storage removed** ([#296](https://github.com/badlogic/pi-mono/issues/296)): All storage functions (`loadOAuthCredentials`, `saveOAuthCredentials`, `setOAuthStorage`, etc.) removed. Callers are responsible for storing credentials.
- **OAuth login functions**: `loginAnthropic`, `loginGitHubCopilot`, `loginGeminiCli`, `loginAntigravity` now return `OAuthCredentials` instead of saving to disk.
- **refreshOAuthToken**: Now takes `(provider, credentials)` and returns new `OAuthCredentials` instead of saving.
- **getOAuthApiKey**: Now takes `(provider, credentials)` and returns `{ newCredentials, apiKey }` or null.
- **OAuthCredentials type**: No longer includes `type: "oauth"` discriminator. Callers add discriminator when storing.
- **setApiKey, resolveApiKey**: Removed. Callers must manage their own API key storage/resolution.
- **getApiKey**: Renamed to `getEnvApiKey`. Only checks environment variables for known providers.

## [0.27.7] - 2025-12-24

### Fixed

- **Thinking tag leakage**: Fixed Claude mimicking literal `</thinking>` tags in responses. Unsigned thinking blocks (from aborted streams) are now converted to plain text without `<thinking>` tags. The TUI still displays them as thinking blocks. ([#302](https://github.com/badlogic/pi-mono/pull/302) by [@nicobailon](https://github.com/nicobailon))

## [0.25.1] - 2025-12-21

### Added

- **xhigh thinking level support**: Added `supportsXhigh()` function to check if a model supports xhigh reasoning level. Also clamps xhigh to high for OpenAI models that don't support it. ([#236](https://github.com/badlogic/pi-mono/pull/236) by [@theBucky](https://github.com/theBucky))

### Fixed

- **Gemini multimodal tool results**: Fixed images in tool results causing flaky/broken responses with Gemini models. For Gemini 3, images are now nested inside `functionResponse.parts` per the [docs](https://ai.google.dev/gemini-api/docs/function-calling#multimodal). For older models (which don't support multimodal function responses), images are sent in a separate user message.

- **Queued message steering**: When `getQueuedMessages` is provided, the agent loop now checks for queued user messages after each tool call and skips remaining tool calls in the current assistant message when a queued message arrives (emitting error tool results).

- **Double API version path in Google provider URL**: Fixed Gemini API calls returning 404 after baseUrl support was added. The SDK was appending its default apiVersion to baseUrl which already included the version path. ([#251](https://github.com/badlogic/pi-mono/pull/251) by [@shellfyred](https://github.com/shellfyred))

- **Anthropic SDK retries disabled**: Re-enabled SDK-level retries (default 2) for transient HTTP failures. ([#252](https://github.com/badlogic/pi-mono/issues/252))

## [0.23.5] - 2025-12-19

### Added

- **Gemini 3 Flash thinking support**: Extended thinking level support for Gemini 3 Flash models (MINIMAL, LOW, MEDIUM, HIGH) to match Pro models' capabilities. ([#212](https://github.com/badlogic/pi-mono/pull/212) by [@markusylisiurunen](https://github.com/markusylisiurunen))

- **GitHub Copilot thinking models**: Added thinking support for additional Copilot models (o3-mini, o1-mini, o1-preview). ([#234](https://github.com/badlogic/pi-mono/pull/234) by [@aadishv](https://github.com/aadishv))

### Fixed

- **Gemini tool result format**: Fixed tool result format for Gemini 3 Flash Preview which strictly requires `{ output: value }` for success and `{ error: value }` for errors. Previous format using `{ result, isError }` was rejected by newer Gemini models. Also improved type safety by removing `as any` casts. ([#213](https://github.com/badlogic/pi-mono/issues/213), [#220](https://github.com/badlogic/pi-mono/pull/220))

- **Google baseUrl configuration**: Google provider now respects `baseUrl` configuration for custom endpoints or API proxies. ([#216](https://github.com/badlogic/pi-mono/issues/216), [#221](https://github.com/badlogic/pi-mono/pull/221) by [@theBucky](https://github.com/theBucky))

- **GitHub Copilot vision requests**: Added `Copilot-Vision-Request` header when sending images to GitHub Copilot models. ([#222](https://github.com/badlogic/pi-mono/issues/222))

- **GitHub Copilot X-Initiator header**: Fixed X-Initiator logic to check last message role instead of any message in history. This ensures proper billing when users send follow-up messages. ([#209](https://github.com/badlogic/pi-mono/issues/209))

## [0.22.3] - 2025-12-16

### Added

- **Image limits test suite**: Added comprehensive tests for provider-specific image limitations (max images, max size, max dimensions). Discovered actual limits: Anthropic (100 images, 5MB, 8000px), OpenAI (500 images, ≥25MB), Gemini (~2500 images, ≥40MB), Mistral (8 images, ~15MB), OpenRouter (~40 images context-limited, ~15MB). ([#120](https://github.com/badlogic/pi-mono/pull/120))

- **Tool result streaming**: Added `tool_execution_update` event and optional `onUpdate` callback to `AgentTool.execute()` for streaming tool output during execution. Tools can now emit partial results (e.g., bash stdout) that are forwarded to subscribers. ([#44](https://github.com/badlogic/pi-mono/issues/44))

- **X-Initiator header for GitHub Copilot**: Added X-Initiator header handling for GitHub Copilot provider to ensure correct call accounting (agent calls are not deducted from quota). Sets initiator based on last message role. ([#200](https://github.com/badlogic/pi-mono/pull/200) by [@kim0](https://github.com/kim0))

### Changed

- **Normalized tool_execution_end result**: `tool_execution_end` event now always contains `AgentToolResult` (no longer `AgentToolResult | string`). Errors are wrapped in the standard result format.

### Fixed

- **Reasoning disabled by default**: When `reasoning` option is not specified, thinking is now explicitly disabled for all providers. Previously, some providers like Gemini with "dynamic thinking" would use their default (thinking ON), causing unexpected token usage. This was the original intended behavior. ([#180](https://github.com/badlogic/pi-mono/pull/180) by [@markusylisiurunen](https://github.com/markusylisiurunen))

## [0.22.2] - 2025-12-15

### Added

- **Interleaved thinking for Anthropic**: Added `interleavedThinking` option to `AnthropicOptions`. When enabled, Claude 4 models can think between tool calls and reason after receiving tool results. Enabled by default (no extra token cost, just unlocks the capability). Set `interleavedThinking: false` to disable.

## [0.22.1] - 2025-12-15

_Dedicated to Peter's shoulder ([@steipete](https://twitter.com/steipete))_

### Added

- **Interleaved thinking for Anthropic**: Enabled interleaved thinking in the Anthropic provider, allowing Claude models to output thinking blocks interspersed with text responses.

## [0.22.0] - 2025-12-15

### Added

- **GitHub Copilot provider**: Added `github-copilot` as a known provider with models sourced from models.dev. Includes Claude, GPT, Gemini, Grok, and other models available through GitHub Copilot. ([#191](https://github.com/badlogic/pi-mono/pull/191) by [@cau1k](https://github.com/cau1k))

### Fixed

- **GitHub Copilot gpt-5 models**: Fixed API selection for gpt-5 models to use `openai-responses` instead of `openai-completions` (gpt-5 models are not accessible via completions endpoint)

- **GitHub Copilot cross-model context handoff**: Fixed context handoff failing when switching between GitHub Copilot models using different APIs (e.g., gpt-5 to claude-sonnet-4). Tool call IDs from OpenAI Responses API were incompatible with other models. ([#198](https://github.com/badlogic/pi-mono/issues/198))

- **Gemini 3 Pro thinking levels**: Thinking level configuration now works correctly for Gemini 3 Pro models. Previously all levels mapped to -1 (minimal thinking). Now LOW/MEDIUM/HIGH properly control test-time computation. ([#176](https://github.com/badlogic/pi-mono/pull/176) by [@markusylisiurunen](https://github.com/markusylisiurunen))

## [0.18.2] - 2025-12-11

### Changed

- **Anthropic SDK retries disabled**: Set `maxRetries: 0` on Anthropic client to allow application-level retry handling. The SDK's built-in retries were interfering with coding-agent's retry logic. ([#157](https://github.com/badlogic/pi-mono/issues/157))

## [0.18.1] - 2025-12-10

### Added

- **Mistral provider**: Added support for Mistral AI models via the OpenAI-compatible API. Includes automatic handling of Mistral-specific requirements (tool call ID format). Set `MISTRAL_API_KEY` environment variable to use.

### Fixed

- Fixed Mistral 400 errors after aborted assistant messages by skipping empty assistant messages (no content, no tool calls) ([#165](https://github.com/badlogic/pi-mono/issues/165))

- Removed synthetic assistant bridge message after tool results for Mistral (no longer required as of Dec 2025) ([#165](https://github.com/badlogic/pi-mono/issues/165))

- Fixed bug where `ANTHROPIC_API_KEY` environment variable was deleted globally after first OAuth token usage, causing subsequent prompts to fail ([#164](https://github.com/badlogic/pi-mono/pull/164))

## [0.17.0] - 2025-12-09

### Added

- **`agentLoopContinue` function**: Continue an agent loop from existing context without adding a new user message. Validates that the last message is `user` or `toolResult`. Useful for retry after context overflow or resuming from manually-added tool results.

### Breaking Changes

- Removed provider-level tool argument validation. Validation now happens in `agentLoop` via `executeToolCalls`, allowing models to retry on validation errors. For manual tool execution, use `validateToolCall(tools, toolCall)` or `validateToolArguments(tool, toolCall)`.

### Added

- Added `validateToolCall(tools, toolCall)` helper that finds the tool by name and validates arguments.

- **OpenAI compatibility overrides**: Added `compat` field to `Model` for `openai-completions` API, allowing explicit configuration of provider quirks (`supportsStore`, `supportsDeveloperRole`, `supportsReasoningEffort`, `maxTokensField`). Falls back to URL-based detection if not set. Useful for LiteLLM, custom proxies, and other non-standard endpoints. ([#133](https://github.com/badlogic/pi-mono/issues/133), thanks @fink-andreas for the initial idea and PR)

- **xhigh reasoning level**: Added `xhigh` to `ReasoningEffort` type for OpenAI codex-max models. For non-OpenAI providers (Anthropic, Google), `xhigh` is automatically mapped to `high`. ([#143](https://github.com/badlogic/pi-mono/issues/143))

### Changed

- **Updated SDK versions**: OpenAI SDK 5.21.0 → 6.10.0, Anthropic SDK 0.61.0 → 0.71.2, Google GenAI SDK 1.30.0 → 1.31.0

## [0.13.0] - 2025-12-06

### Breaking Changes

- **Added `totalTokens` field to `Usage` type**: All code that constructs `Usage` objects must now include the `totalTokens` field. This field represents the total tokens processed by the LLM (input + output + cache). For OpenAI and Google, this uses native API values (`total_tokens`, `totalTokenCount`). For Anthropic, it's computed as `input + output + cacheRead + cacheWrite`.

## [0.12.10] - 2025-12-04

### Added

- Added `gpt-5.1-codex-max` model support

### Fixed

- **OpenAI Token Counting**: Fixed `usage.input` to exclude cached tokens for OpenAI providers. Previously, `input` included cached tokens, causing double-counting when calculating total context size via `input + cacheRead`. Now `input` represents non-cached input tokens across all providers, making `input + output + cacheRead + cacheWrite` the correct formula for total context size.

- **Fixed Claude Opus 4.5 cache pricing** (was 3x too expensive)
  - Corrected cache_read: $1.50 → $0.50 per MTok
  - Corrected cache_write: $18.75 → $6.25 per MTok
  - Added manual override in `scripts/generate-models.ts` until upstream fix is merged
  - Submitted PR to models.dev: https://github.com/sst/models.dev/pull/439

## [0.9.4] - 2025-11-26

Initial release with multi-provider LLM support.
