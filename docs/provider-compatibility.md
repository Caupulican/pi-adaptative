# Subscription client compatibility

A native CLI update does not change Pi's login adapters or its packaged client versions.
The OAuth registry and the packaged version sources are separate:

| Client | Pi provider ID | Packaged version source |
| --- | --- | --- |
| Claude Code | `anthropic` | [Claude configuration](../packages/ai/src/providers/anthropic-client-config.generated.ts) |
| Antigravity CLI | `google-antigravity` | [Antigravity configuration](../packages/ai/src/providers/antigravity-client-config.generated.ts) |
| Grok CLI | `xai` | [xAI configuration](../packages/ai/src/providers/xai-client-config.generated.ts) |
| Command Code | `command-code` | [Command Code request adapter](../packages/ai/src/providers/command-code-request.ts) |

See the [login registry](../packages/ai/src/utils/oauth/index.ts) for the adapters and
[provider guide](../packages/coding-agent/docs/providers.md#subscriptions) for checking local sign-in state.

## Public client review, January 1, 2027

BinaryAnalysis reviewed the Linux x86-64 clients. Antigravity CLI 1.6.7 retains
the existing request identity format, sign-in scopes and refresh protocol. Pi
recognizes the reviewed build and packages its version. Claude Code 2.1.358
matches the previously reviewed image and generated configuration.

Command Code 1.100.4 sends sponsored replies on a separate stream channel.
Pi follows the noninteractive client by requesting `x-cli-reply-ads: none`
and excluding events with the exact ID `sponsored` from model output, tool
calls and completion accounting. The 119 visible models match Pi's catalog.

These checks cover static client behavior and local fixtures. They do not
establish account entitlement or live provider acceptance.

## Public client review, December 29, 2026

Static analysis through the pinned REA workspace reviewed Command Code 1.100.3,
Claude Code 2.1.358 and Grok Build 2.0.31 on Linux x86-64. The public Command Code
catalog contains 144 entries, including 119 visible models already represented in
Pi. Its five plan labels and six behavior profiles match the existing catalog reader.
Pi already supplies the session header required by the compatible Provider API.

Pi retains its existing `/login command-code`, `/login anthropic` and `/login xai`
interfaces and provider routing. Command Code manual-key validation now has the
shared OAuth request deadline, covering response headers and body consumption.
Grok unified 2.0.31 and 2.0.33 alpha describe remote model discovery. Pi retains its
reviewed OAuth identity and existing Fast routing. A signed-in check confirmed that
the subscription proxy returns a `data` array at `GET /v1/models`. Pi accepts xAI
Responses rows with a bounded context window and an unambiguous model ID. It ignores
server-supplied URLs, credentials and headers. New rows have unknown pricing and
default to text input unless the catalog explicitly advertises vision. A listing
does not prove inference access.

The original review covered public artifacts and anonymous catalogs. Live sign-in, account
entitlement and billing behavior remain unverified. See the provider's
[API access rules](https://commandcode.ai/docs/provider) and
[Claude authentication guidance](https://code.claude.com/docs/en/legal-and-compliance)
for account and application restrictions.

## Public catalog and sign-in review, December 15, 2026

Pi uses a shared local status projection for Anthropic, Google Antigravity, GitHub Copilot,
OpenAI Codex, xAI, Kimi Code, OpenRouter and Command Code. The provider adapter still owns
account discovery. In particular, Antigravity supplies a signed-in account's model list.

Static review of the Command Code 1.96.1 catalog reader confirmed that aliases identify
canonical rows and that the picker filters hidden rows. At review time the
[client catalog](https://api.commandcode.ai/provider/v1/models?view=client) had 136 entries.
Its 115 visible IDs matched the [public API list](https://api.commandcode.ai/provider/v1/models).
Six aliases identified four of those rows. The public client labels describe plans. Actual
eligibility depends on the [provider's API access rules](https://commandcode.ai/docs/provider)
and the account. Pi keeps one picker entry per visible priced model.

This review covers public model data and local state handling only. The packaged request
identities remain at their separately reviewed versions. No live sign-in or account access
is established by a catalog comparison.

## Catalog refresh, December 20, 2026

The [Command Code client catalog](https://api.commandcode.ai/provider/v1/models?view=client)
listed 115 visible IDs matching the [provider list](https://api.commandcode.ai/provider/v1/models).
It marked 24 additional entries hidden, six without prices. The public bundle includes the
visible entries. A local opt-in exposes supported hidden entries for explicit selection.
The list does not establish account access.

The refresh adds 74 text catalog entries and one image model. It removes 32 text catalog entries.
Command Code's anonymous catalog is revalidated by live OAuth sessions, with one shared
request per registry and cross-process cache locking. Session and model selection checks use
a five-minute age limit. Discovery and exact lookup use one minute. CLI listing forces a
bounded refresh. ETag revalidation and the service's one-minute to 24-hour interval limit
network work. Polling defaults to 15 minutes, adds jitter and backs off on failure, including
HTTP 429 and 503 retry timing. Offline mode and the disable flag suppress requests.

New catalogs update the registry and an open model picker while preserving the active
model. Scope edits retain exact choices and validate them before use. Hidden models require
the local opt-in documented in the [provider guide](../packages/coding-agent/docs/providers.md).
They stay out of automatic defaults, wildcard scopes and bulk additions. Missing prices stay
unknown. The public generated catalog continues to include visible supported priced rows.

Cloudflare AI Gateway lost the passthrough routes for
[Anthropic Sonnet 4.5](https://platform.claude.com/docs/en/about-claude/model-deprecations)
and [OpenAI o4-mini](https://developers.openai.com/api/docs/deprecations) after their upstream
retirements. OpenRouter listed [no GLM 4.5V endpoints](https://openrouter.ai/api/v1/models/z-ai/glm-4.5v/endpoints)
at refresh time. Pi requires an explicit new choice for a missing route.

## Command Code 1.99.1 static client review, December 18, 2026

In `dist/cli.mjs` 1.99.1, `createNodeHarnessSession` binds the owner to the transport.
`buildCommandAuthHeaders` supplies `x-session-id` and `createModelClient` sends a UUID
as `threadId` on `/v1/generate`. The main conversation uses the owner UUID. A subagent
receives its own thread under that owner. Pi keeps existing owner UUIDs on resume and
derives each durable worker thread independently of prompt-cache keys.

Pi handles Command Code’s compatible text APIs separately. On `https://api.commandcode.ai`,
OpenAI Chat Completions and Responses use `/provider/v1` or `/inference/v1`. The Anthropic
SDK appends `/v1/messages` to `/provider` or `/inference`. Pi adds `CommandCode-Session-Id`
on these routes even with caching disabled. SDK callers should reuse a unique `sessionId`
for each conversation. Calls without an owner are one-shot.

Pi's generator admits 114 of the 138 entries in the 1.99.1 bundle. It adds
`mistral/mistral-5-flash` and `mistral/mistral-5-nano`, and hides two Muse Spark contributor
IDs and `subquadratic/subq-savant-1.4:free`. This is static bundled-catalog evidence and makes no claim
about live availability. Session IDs require no Pi setting change and do not alter credit
or billing opt-in.

## Historical review snapshots (November 30 and December 6)

| Client | Version | SHA-256 |
| --- | --- | --- |
| Claude Code | 2.1.332 | `a2df1f41bb00250992926420d0063f89b127cb81abdd284dbefb80c50ff1d026` |
| Antigravity CLI | 1.5.20 | `f4fd2a6b777d25a19f08a48c6959908fd1fbb3bd63d918d4937ae8f925e59b48` |
| Grok CLI | 1.0.96 | `1b4b99dd057eed06065988c046f3045bb3da27f698cc9a2e5d1f934b08f5ea1f` |
| Command Code | 1.95.0 | `ea02a8a61c543d968ae2873fab53ee20f16d123b735d9cd312c7b43b6e9fa623` |

These reviews cover Linux x86-64 executables and Command Code’s shipped
`dist/cli.mjs` bundle. BinaryAnalysis holds each digest and its REA or source comparison
under the corresponding case.

For Claude and Antigravity, Pi sends Messages or inference requests itself. The
installed CLI digest identifies the executable used as a reference. The comparison
does not establish that the provider authorizes Pi to use a subscription or identify
the cause of an account restriction.

| BinaryAnalysis case | Result for Pi |
| --- | --- |
| `command-code/1.95.0` | Twelve of thirteen normalized owner functions preserve their `1.93.6` structure (`createAuthFlowController` adds an `abandon` lifecycle helper while keeping callback, state token, CORS, and manual API-key validation semantics unchanged). The wire route table moves API endpoints from `/alpha/*` to `/v1/*` (`/v1/generate`, `/v1/whoami`, `/v1/billing/credits`, `/v1/billing/subscriptions`, and `/v1/usage/summary`), while `buildCommandAuthHeaders` retains its shared client headers. The embedded schema-1 catalog holds 130 rows (+7 models, 0 removed), while `provider/v1/models?view=client` remains the live catalog endpoint. |
| `claude-code/2.1.332` | The production OAuth configuration object is byte-identical to 2.1.331. The bundle drops a local-development configuration builder. The selected exchange, refresh and SDK header functions retain their previous normalized structure. Pi constructs the Messages payload and controls request recovery separately. The comparison did not cover the complete Messages path or account billing. |
| `antigravity/1.5.20` | All five reviewed login, configuration, scope, completion and saved-token functions match 1.5.18 after relocation normalization, including direct callees and inspected public literals and scope tables. The comparison did not cover inference, account discovery, quota reads, continuation or backend enforcement. Changing the packaged version makes a previously current Pi catalog eligible for rediscovery. |
| `grok-cli/1.0.96` | The reviewed scope constructors and browser authorization window retain their instruction shapes. The device and refresh forms still construct the inspected public fields. The refresh classifier still distinguishes `invalid_grant` and `invalid_client`. Pi now requires a complete saved issuer/client pair for modern refresh and pins legacy device sessions to their original production issuer. The case records the limits of the native branch comparison. |
| `command-code/1.93.6` | Thirteen compared sign-in, generate, account and usage-window functions retain their normalized source. Pi generates 105 models from the embedded schema-1 catalog. It lists Step 5 and hides Step 5 Preview. Step 5 exposes `xhigh` and `max` efforts and has a cache-read price of 0.1 per million tokens. |
| `claude-code/2.1.331` | The refresh request, invalid-scope handling, refresh coordinator, subscription-token predicate, SDK headers and nested model OAuth check retain their normalized 2.1.329 structure. Authorization-code exchange adds one client-option spread without changing its request properties. The coordinator retains its conditional credential-store preflight and carries lock loss into the request. Once rotation completes, its token-keyed CAS still saves over metadata-only changes or adopts a sibling rotation even after lock compromise. Production endpoints, client ID and OAuth scopes are unchanged. |
| `claude-code/2.1.328` | The inspected production endpoints, scope strings, PKCE exchange and refresh request fields still match the previous review. |
| `antigravity/1.5.18` | Login, OAuth configuration, completion and scope selection keep the 1.5.15 normalized instruction shapes and callees; callback and scopes are unchanged. The saved token source returns early for a nil token without saving and returns a copy of the token instead of the stored pointer. Pi already rejects an empty token before storage and keeps credentials as values, so no Pi change follows. |
| `antigravity/1.5.15` | The interactive consumer callback, S256 challenge and scope selection retain their normalized instruction shapes. The saved token source has the same normalized shape as 1.5.12; only the package-qualified name of its `IsNetworkError` callee changed. Token acquisition/persistence remains separate from account/project/model discovery. |
| `grok-cli/1.0.92` | Pi follows the binary's default browser flow: discovery, an ephemeral `127.0.0.1` `/callback`, PKCE S256, state, nonce, a ten-minute timeout, code exchange and ID-token validation. `GROK_LOGIN_DEVICE_FLOW` selects device authorization and an HTTP 404 falls back to browser login. Scope ownership matches native configuration rather than transport: built-in/non-Team OAuth2 uses the ten-scope consumer profile, exact `Team` uses the nine-scope Team profile, and paired customer OIDC uses its five-scope profile. Paired issuer/client overrides, independent principal fields, their login-to-refresh persistence, local-auth truthiness, the recovered client ID, 30-day missing-expiry fallback, five-minute early refresh and permanent refresh rejection classes are mapped into the xAI provider and shared auth-storage owner. Runtime provider acceptance and remote login-policy branches remain unverified. |
| `command-code/1.93.4` | The npm package bundle, which the user-level install now carries with the same digest, keeps the 1.93.2 sign-in functions, callback server, auth headers, generate route, header names, account and usage routes, and embedded catalogue revision once short minified identifiers are masked. The generate body gains only an optional `subagent` link that the client sets for sub-agent turns; Pi sends none, so its request is unchanged. |
| `command-code/1.93.2` | Pi follows the production sign-in state machine: an ephemeral `127.0.0.1` callback, 32-byte base64url state, distinct browser-form and legacy-JSON contracts, the completion landing route and grace, bounded body handling, recovered CORS/preflight behavior, and concurrent manual API-key validation through `/alpha/whoami`. Browser startup, timeout and non-denial callback failures leave manual entry authoritative; exact `access_denied` is terminal. Browser and manual metadata include `authenticatedAt`, and AuthStorage persists the selected key before login completes. Pi deliberately makes a persistence failure terminal rather than returning to manual entry, because its provider-neutral storage owner refuses uncommitted login success. The native local/staging environment branches are not mapped into Pi's production-scoped inference adapter. Live browser delivery, key acceptance and entitlement remain unverified. |

Reviewed entries bind the version to the exact executable digest. Other platform
images and different binaries reporting the same version need their own review.
Static analysis establishes the inspected client contract; it does not establish
live authorization, refresh, entitlement, or inference acceptance.

The existing compatibility owners remain authoritative:

- Claude: `packages/ai/src/providers/anthropic-compatibility-profile.ts` owns
  reviewed images and the OAuth protocol. Login, refresh, Messages, and usage
  consume the compatibility resolver's snapshot.
- Antigravity: `packages/ai/src/utils/antigravity.ts` owns reviewed images and
  the shared request identity. Consumer and GCP OAuth clients remain distinct.
- Grok: `packages/ai/src/providers/xai-cli-identity.ts` owns reviewed images and
  shared subscription request headers. The OAuth owner keeps consumer, Team and customer-OIDC
  profiles distinct and persists the configuration that minted each session.
- Command Code: `packages/ai/src/providers/command-code-request.ts` owns the reviewed client version,
  the account client owns manual-key validation, and the OAuth coordinator selects exactly one browser
  or manual result before the shared AuthStorage owner commits it.

For a compatibility update, update the installed client, fingerprint its exact
artifact, and inspect the relevant native code with the BinaryAnalysis kit's
pinned REA. Follow the authorization and refresh callers into their constants,
scope construction, transport policy, and failure handling before admitting a
digest. After review, Claude sync reads the version from the approved fingerprint.
Antigravity and Grok sync also verify the selected client's bounded `--version` output.
Static generation can use `writeClientIdentity` with the reviewed version.
Runtime startup does not update the native clients.
