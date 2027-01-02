# Providers

Pi supports subscription-based providers via OAuth and API key providers via environment variables or auth file. Built-in model catalogs are updated with every Pi release; account-discovered providers refresh their available models during login and token refresh.

## Table of Contents

- [Subscriptions](#subscriptions)
- [API Keys](#api-keys)
- [Auth File](#auth-file)
- [Cloud Providers](#cloud-providers)
- [Custom Providers](#custom-providers)
- [Resolution Order](#resolution-order)

## Subscriptions

If Pi cannot save a new credential, it remains available in the current session. The provider
selector marks it as session-only. Fix the storage permissions and sign in again to keep it across
restarts. If Pi cannot reload the credential file, it stops using cached OAuth logins until the
file is readable again. Temporary keys and session-only sign-ins still work. If removing a saved
credential fails, the current session stops using it and keeps the provider in `/logout` so you
can retry. A fresh process reads the last successfully saved credentials.

Use `/login` in interactive mode, then select a provider, or pass one directly (for example `/login chatgpt` or `/login claude`):

- ChatGPT Plus/Pro (Codex)
- Claude Pro/Max — `/login claude`. Use the browser on the machine running Pi, or open the manual sign-in link on another machine and paste the complete `code#state` shown on the last page.
- GitHub Copilot
- Google Antigravity — `/login google-antigravity`. Discovers the agent models available to your Google account.
- xAI (Grok/X subscription) — Use `/login xai` with SuperGrok or X Premium, then open `/model` or run `pi --list-models xai` to refresh available models. Select the exact ID shown with `pi --model xai/<id>`. New models appear when xAI lists a compatible Responses route. Offline mode and temporary catalog failures retain saved choices. Browser sign-in is the default, with device login also available. For metered access see [API Keys](#api-keys).
- Kimi Code (subscription) — `/login kimi-coding`.
- Command Code — `/login command-code`. Sign in through your browser or paste a Command Code API key into the sign-in dialog. The browser returns the key through a local callback. The key has no expiry. Sign in again if the service rejects it. Requests carry your conversation and Pi's tools only: no project path, file listing or git state is sent beside them. For models the service forwards to OpenAI, whose function schemas make every parameter required, Pi sends each optional tool parameter as nullable and tells the model to send `null` for one it does not set. Pi removes those `null` values before the tool call runs.
- OpenRouter — `/login openrouter`. This OAuth flow exchanges a browser sign-in for a permanent OpenRouter API key rather than a metered/subscription credential, so it does not get the subscription-hop failover behavior described below.

Use `/logout` to clear credentials. Pi stores credentials per provider in `~/.pi/agent/auth.json` and can refresh expiring OAuth tokens when needed.

Run `pi auth check --no-refresh --json` for a local report without renewing tokens or fetching account metadata. Use `--provider command-code` to narrow it down. Without `--no-refresh`, Pi can refresh an expired grant or stale account data. This command does not send a model request.

- `permanent` means the adapter stored a key without an expiry date, as with Command Code and OpenRouter. Such rows omit `expiresAt` and `expiresInMs`. A service can still revoke a key.
- `refreshable` means Pi can attempt renewal. An expired renewable login can appear in the model picker. An expired login still returns a failing auth check until renewed.
- `refreshRefused` means you should sign in again. The current access token can remain valid until it expires. `metadataStale` signals that the provider's account data needs an update.
- A runtime API key takes priority for this process. `/logout` shows the saved login that removal would affect. If Pi could only save a login for this session, the selector says so.

With an active Command Code OAuth login, live sessions revalidate the anonymous client catalog automatically. Session startup and selecting Command Code request a check when the last check is at least five minutes old. Opening the picker or scope editor and looking up an exact Command Code model use a one-minute age limit. Run `pi --list-models command-code` to force revalidation, or select a model with `pi --model command-code/deepseek/deepseek-v4.1-flash`. Concurrent refreshes share one request. Conditional requests use the cached catalog version as an ETag.

The service supplies the polling interval, bounded between one minute and 24 hours, with a 15-minute default. Polls add jitter and back off after failures, including retry timing returned with HTTP 429 or 503. CLI listing waits up to three seconds and exact lookup up to two seconds. A live session can finish a shared refresh in the background after a picker stops waiting. Refreshes update the catalog and open model picker without switching the active model. Scope edits preserve exact selections and revalidate them before use.

Catalog requests send no login or project data and make no inference calls. An API key override uses the bundled catalog and explicit local definitions. Failed or invalid refreshes retain the last valid catalog for this Pi version, or the bundled models when no valid cache exists. `--offline` uses local data only. Set `CMD_DISABLE_REMOTE_MODEL_CATALOG=1` to use the bundled catalog without the remote cache.

When you specify Command Code with `--api-key`, Pi selects from the bundled catalog and your configured overrides even if a saved login has a different cached list. Listing previews the models without binding the key. If you change your selection while discovery is running, the latest choice wins. Cycling skips models removed by a refresh.

Use a published ID, a published alias or a model you defined explicitly in `models.json`. Pi does not infer a dated revision from a “latest” label. The CLI and model picker show plan hints when available. An explicit `command-code/<alias>` selects the service's canonical model with its own price and limits. The CLI names the resolved model. Aliases share one listing with the canonical ID.

The [native client catalog](https://api.commandcode.ai/provider/v1/models?view=client) also includes models marked hidden. To see them with your saved Command Code login, merge this entry into the existing `providers` object in `~/.pi/agent/models.json`.

```json
{
  "providers": {
    "command-code": { "includeHiddenModels": true }
  }
}
```

Run `pi --list-models command-code` or open `/model`. Select a hidden row directly or use its full `command-code/<id>` reference. Provider defaults, wildcard scopes and bulk additions skip hidden rows. The service decides access. An unpriced label means the catalog supplies no price and the request may still incur charges.

Remove the option or set it to `false` to hide these entries again. If a saved Command Code model disappears and the service lists no alias for it, Pi asks you to choose a model with `--model`. This also applies when you disable a hidden model you previously saved.

Pi manages Command Code session IDs automatically. Native `/v1/generate` requests keep the parent’s `x-session-id`. Each worker has its own `threadId`, which stays stable across retries and follow-ups. This requires no settings change and leaves credit and billing preferences alone.

If you use Pi’s SDK, reuse one `sessionId` per conversation. Pi sends `CommandCode-Session-Id` even with prompt caching off. For `https://api.commandcode.ai`, use `/provider/v1` or `/inference/v1` as the OpenAI Chat or Responses base. For Anthropic Messages, use `/provider` or `/inference` because the SDK adds `/v1/messages`. Calls without a conversation ID are one-shot.

If a subscription provider reports a terminal usage limit, Pi stops retrying that exhausted model, announces the condition, and switches the session to that provider's default model when it is authenticated and not already exhausted. API-key/metered quota failures do not auto-hop; Pi halts the turn and asks you to switch models, wait for the limit window, or resend explicitly. When nothing takes the work over and the refusal states when the subscription's usage resets (the provider's "try again in", or the reset the provider admission gate recorded), the session waits for it on its own once the stopped run has settled: it says when it will continue, and at the reset it continues what was stopped (a goal the limit stopped is resumed, otherwise the stopped turn goes on from its transcript), with no question asked. A subscription's rate limit longer than the turn's own retry waits out (`retry.provider.maxRetryDelayMs`) is handled the same way. Nothing is continued when anything ran in the meantime (your own message, a wake, a move to another model); a reset of a minute or less, a refusal with no stated reset and a metered model's refusal stop as before. The wait lives in the running process and is armed again after a restart or a switch to the session: a goal the limit stopped waits for the reset its stop recorded, and a turn whose transcript still ends on the refusal waits for the reset that refusal stated (a reset that passed meanwhile continues at once), decided on the model that refused, and the session says when it continues; switching to such a session asks nothing about its goal. A worker process's session does not wait on its own: its attempt ladder does. Redeeming a Codex usage reset (`/usage`) ends the wait at once.

## Provider Failure Evidence Corpus

Pi records local provider failures to `~/.pi/agent/state/failure-corpus.jsonl` so unclassified provider messages become reviewable evidence. Records contain `{ts, provider, modelId, reason, retryable, message}`; messages are truncated to 500 characters and redacted for `sk-...` keys, `Bearer ...` tokens, and long base64-like secrets. The file stays local, is never uploaded by pi, and is rotated to 512 KB / newest 1,000 records. You may delete it at any time.

Evidence grades for adding future provider signatures:

- Grade A: executable SDK fixture that constructs the vendor SDK error and classifies its actual `.message`.
- Grade B: redacted corpus capture from real traffic.
- Grade C: literal adapter throw-site in pi source.

Promotion procedure: evidence → provider signature row with source/grade → paired fixture tests with and without provider context → red-team ledger closure. Documentation memory alone is not admissible evidence.

## Running Multiple Providers at Once

Pi does not keep a single global active provider for running agents. Each Pi process/session has its own selected model, and `auth.json` can hold credentials for many providers at the same time. After logging in to both subscription providers, start separate terminals with explicit provider or model selection:

```bash
# ChatGPT Plus/Pro subscription via Codex
pi --provider openai-codex --name chatgpt-worker
# equivalent friendly alias:
pi --provider chatgpt --name chatgpt-worker

# Claude Pro/Max subscription
pi --provider anthropic --name claude-worker
# equivalent friendly alias:
pi --provider claude --name claude-worker
```

Or pin exact models:

```bash
pi --model openai-codex/gpt-5.5 --name chatgpt-worker
pi --model anthropic/claude-opus-4-8 --name claude-worker
```

Those instances can run concurrently. Switching `/model` in one instance only changes that session's in-memory model and its session history; it does not retarget already-running Pi processes.

### OpenAI Codex

- Requires ChatGPT Plus or Pro subscription
- Officially endorsed by OpenAI: [Codex for OSS](https://developers.openai.com/community/codex-for-oss)

### Claude Pro/Max

Pi can sign in with a Claude Pro/Max account. Requests from Pi may incur per-token extra usage charges. Check your [Claude usage settings](https://claude.ai/settings/usage) for account-specific usage and limits. Set `warnings.anthropicExtraUsage` to true to show the interactive billing reminder.

Pi sends OAuth Messages and account-usage requests directly. Direct OAuth Messages use `/v1/messages?beta=true`; API-key requests and custom endpoints retain their existing routes. Each subscription request opens its system blocks with Claude Code's billing-attribution line naming the reviewed client version with the suffix Claude Code derives from the first user text, the `cli` entry point and the fixed `cch=00000` marker. Pi does not reproduce the per-process `cch` value that Claude Code 2.1.353 sends or its per-request session fields. Its compatibility profile records selected behavior observed in Claude Code. A matching CLI version cannot establish account entitlement or how an individual request will be billed. Signed thinking and redacted-thinking payloads replay unchanged. If signed readable thinking contains credentials that must be redacted, Pi withholds the request instead of altering the signed block.

Per-response `usage.details` retains supplied reasoning-token subtotals, cache-write TTL breakdowns, server-tool request counts, service tier and inference region. These details do not add tokens a second time. Provider-reported costs, including zero, remain authoritative across partial updates. When a nonstandard Anthropic tier has no reported cost or bundled tier price, Pi labels the dollar figure as a base-rate estimate.

### GitHub Copilot

- Press Enter for github.com, or enter your GitHub Enterprise Server domain
- If you get "model not supported", enable it in VS Code: Copilot Chat → model selector → select model → "Enable"

### Google Antigravity

Run `/login google-antigravity`, open the authorization URL, and paste the code or callback URL shown after Google sign-in. Pi stores its own OAuth credentials and refreshes them five minutes before expiry. Complete Antigravity account setup first if Google does not return an accessible project.

Use `/model` to select an advertised Gemini, Claude, or GPT-OSS model under `google-antigravity`. Models, context limits, image support, upstream tool schemas, and thinking presets come from the account's service catalog. Gemini effort selection switches between the advertised budget presets. Adaptive models send their catalog thinking level instead of a budget. Pi preserves service IDs such as `gemini-pro-agent` even when the native CLI displays a different ID for the same model.

```bash
pi --provider google-antigravity --model gemini-3.8-flash-low
```

Pi sends inference, discovery and quota requests directly to Antigravity. It can do this without the `agy` executable. A change to Pi’s catalog format or bundled client version marks a saved catalog stale. A subsequent credential lookup can request account and model discovery. If that update fails while the saved token is valid, Pi can still return the cached credential. A matching binary digest or a listed model does not establish permission to use the subscription through Pi.

Use `/usage` to see the plan, shared model-group quotas, reset times, and available AI credits. Pi reads `loadCodeAssist` and `retrieveUserQuotaSummary` with its own OAuth credential. Fraction quotas become used percentages. Amount quotas remain amounts. Disabled or exhausted buckets appear as limits. Reading usage does not activate paid credits. Session token totals already include thinking output and cached input; account quota windows are separate from those token totals.

Google session input includes separately reported tool-result prompt tokens. Per-response `usage.details` in session records and RPC events retains supplied prompt, answer, reasoning and tool-prompt counts; modality breakdowns; traffic type; billable units; tool-call statistics; and Antigravity consumed and remaining credits. These details are not added to token totals a second time or converted into dollar costs. Optional fields absent from the service remain absent; partial usage events preserve previously supplied fields. `/usage` shows aggregate session tokens and the separate account quota summary, not every per-response detail.

## API Keys

### Environment Variables or Auth File

Use `/login` in interactive mode and select a provider to store an API key in `auth.json`, or set credentials via environment variable:

```bash
export ANTHROPIC_API_KEY=sk-ant-...
pi
```

| Provider | Environment Variable | `auth.json` key |
|----------|----------------------|------------------|
| Anthropic | `ANTHROPIC_API_KEY` | `anthropic` |
| Azure OpenAI Responses | `AZURE_OPENAI_API_KEY` | `azure-openai-responses` |
| OpenAI | `OPENAI_API_KEY` | `openai` |
| Fugu | `SAKANA_API_KEY` or `FUGU_API_KEY` (`FUGU_BASE_URL` optional) | `fugu` |
| DeepSeek | `DEEPSEEK_API_KEY` | `deepseek` |
| Google Gemini | `GEMINI_API_KEY` | `google` |
| Mistral | `MISTRAL_API_KEY` | `mistral` |
| Groq | `GROQ_API_KEY` | `groq` |
| Cerebras | `CEREBRAS_API_KEY` | `cerebras` |
| Cloudflare AI Gateway | `CLOUDFLARE_API_KEY` (+ `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_GATEWAY_ID`) | `cloudflare-ai-gateway` |
| Cloudflare Workers AI | `CLOUDFLARE_API_KEY` (+ `CLOUDFLARE_ACCOUNT_ID`) | `cloudflare-workers-ai` |
| xAI | `XAI_API_KEY` | `xai` |
| OpenRouter | `OPENROUTER_API_KEY` | `openrouter` |
| Vercel AI Gateway | `AI_GATEWAY_API_KEY` | `vercel-ai-gateway` |
| ZAI | `ZAI_API_KEY` | `zai` |
| OpenCode Zen | `OPENCODE_API_KEY` | `opencode` |
| OpenCode Go | `OPENCODE_API_KEY` | `opencode-go` |
| Hugging Face | `HF_TOKEN` | `huggingface` |
| Fireworks | `FIREWORKS_API_KEY` | `fireworks` |
| Together AI | `TOGETHER_API_KEY` | `together` |
| Kimi For Coding | `KIMI_API_KEY` | `kimi-coding` |
| Command Code | `COMMAND_CODE_API_KEY` | `command-code` |
| MiniMax | `MINIMAX_API_KEY` | `minimax` |
| MiniMax (China) | `MINIMAX_CN_API_KEY` | `minimax-cn` |
| Xiaomi MiMo | `XIAOMI_API_KEY` | `xiaomi` |
| Xiaomi MiMo Token Plan (China) | `XIAOMI_TOKEN_PLAN_CN_API_KEY` | `xiaomi-token-plan-cn` |
| Xiaomi MiMo Token Plan (Amsterdam) | `XIAOMI_TOKEN_PLAN_AMS_API_KEY` | `xiaomi-token-plan-ams` |
| Xiaomi MiMo Token Plan (Singapore) | `XIAOMI_TOKEN_PLAN_SGP_API_KEY` | `xiaomi-token-plan-sgp` |

Reference for environment variables and `auth.json` keys: [`const envMap`](https://github.com/earendil-works/pi-mono/blob/main/packages/ai/src/env-api-keys.ts) in [`packages/ai/src/env-api-keys.ts`](https://github.com/earendil-works/pi-mono/blob/main/packages/ai/src/env-api-keys.ts).

#### Auth File

Store credentials in `~/.pi/agent/auth.json`:

```json
{
  "anthropic": { "type": "api_key", "key": "sk-ant-..." },
  "openai": { "type": "api_key", "key": "sk-..." },
  "fugu": { "type": "api_key", "key": "$SAKANA_API_KEY" },
  "deepseek": { "type": "api_key", "key": "sk-..." },
  "google": { "type": "api_key", "key": "..." },
  "opencode": { "type": "api_key", "key": "..." },
  "opencode-go": { "type": "api_key", "key": "..." },
  "together": { "type": "api_key", "key": "..." },
  "xiaomi": { "type": "api_key", "key": "..." },
  "xiaomi-token-plan-cn":  { "type": "api_key", "key": "..." },
  "xiaomi-token-plan-ams": { "type": "api_key", "key": "..." },
  "xiaomi-token-plan-sgp": { "type": "api_key", "key": "..." }
}
```

The file is created with `0600` permissions (user read/write only). Auth file credentials take priority over environment variables.

#### Fugu

Sakana Fugu uses the OpenAI Responses-compatible Sakana API at `https://api.sakana.ai/v1`.

```bash
export SAKANA_API_KEY=...           # preferred; matches Sakana's Codex/Fugu setup
# or export FUGU_API_KEY=...
# optional: export FUGU_BASE_URL=https://api.sakana.ai
pi --provider fugu --model fugu
pi --provider fugu --model fugu-ultra --thinking xhigh
```

Both `fugu` and `fugu-ultra` support image input and only the `high` and `xhigh` reasoning levels. `FUGU_BASE_URL` is normalized to include `/v1`. Complex `fugu-ultra` tasks may need higher request timeouts.

### Key Resolution

The `key` field supports command execution, environment interpolation, and literals:

- **Shell command:** `"!command"` at the start executes the whole value as a command and uses stdout (cached for process lifetime)
  ```json
  { "type": "api_key", "key": "!security find-generic-password -ws 'anthropic'" }
  { "type": "api_key", "key": "!op read 'op://vault/item/credential'" }
  ```
- **Environment interpolation:** `"$ENV_VAR"` or `"${ENV_VAR}"` uses the value of the named variable. Interpolation works inside larger literals.
  ```json
  { "type": "api_key", "key": "$MY_ANTHROPIC_KEY" }
  { "type": "api_key", "key": "${KEY_PREFIX}_${KEY_SUFFIX}" }
  ```
  `$FOO_BAR` is the variable `FOO_BAR`; use `${FOO}_BAR` when `BAR` is literal text. Missing environment variables make the value unresolved.
- **Escapes:** `"$$"` emits a literal `"$"`; `"$!"` emits a literal `"!"` without triggering command execution.
  ```json
  { "type": "api_key", "key": "$$literal-dollar-prefix" }
  { "type": "api_key", "key": "$!literal-bang-prefix" }
  ```
- **Literal value:** Used directly
  ```json
  { "type": "api_key", "key": "sk-ant-..." }
  { "type": "api_key", "key": "public" }
  ```

Legacy uppercase env-var-like values such as `MY_API_KEY` are migrated to `$MY_API_KEY` on startup. OAuth credentials are also stored here after `/login` and managed automatically.

## Cloud Providers

### Azure OpenAI

```bash
export AZURE_OPENAI_API_KEY=...
export AZURE_OPENAI_BASE_URL=https://your-resource.openai.azure.com
# also supported: https://your-resource.cognitiveservices.azure.com
# root endpoints are auto-normalized to /openai/v1
# or use resource name instead of base URL
export AZURE_OPENAI_RESOURCE_NAME=your-resource

# Optional
export AZURE_OPENAI_API_VERSION=2024-02-01
export AZURE_OPENAI_DEPLOYMENT_NAME_MAP=gpt-5.5=my-gpt55,gpt-4o=my-gpt4o
```

### Amazon Bedrock

Amazon Bedrock requires an explicit verified region scope. A region from `~/.aws/config` is not
enough: Pi persists and sends `AWS_REGION` explicitly so discovery and runtime requests cannot drift.

```bash
# Option 1: AWS Profile (recommended for IAM Identity Center / SSO)
export AWS_PROFILE=your-profile

# Option 2: IAM Keys
export AWS_ACCESS_KEY_ID=AKIA...
export AWS_SECRET_ACCESS_KEY=...

# Option 3: Bearer Token
export AWS_BEARER_TOKEN_BEDROCK=...

# Required AWS scope. US inference profiles in Ohio use us-east-2.
export AWS_REGION=us-east-2
```

For an SSO profile, AWS CLI v2 is required and the modern `sso-session` profile format is recommended.
Run `/login amazon-bedrock`, select SSO, and enter the exact profile and region. For IAM keys, bearer
tokens, ECS roles, or IRSA, select the ambient-credentials option and enter the exact region. Pi then:

1. verifies the selected profile and region with STS;
2. paginates region-scoped system inference profiles;
3. selects the current US/EU/APAC/global Claude candidate for each available tier;
4. runs a bounded one-token runtime probe for every candidate; and
5. persists the exact profile, region, verified model IDs, verification mode, and timestamp in the
   user settings file.

Bearer tokens skip STS and control-plane discovery because that auth mode cannot reliably use them;
Pi instead probes the bounded region-derived candidates directly. A credential alone exposes no
Bedrock models. If `AWS_PROFILE` or `AWS_REGION` later differs from the saved scope, the saved model
evidence is rejected until `/login amazon-bedrock` verifies the new scope. Direct Anthropic models are
unaffected.

Pi runs `aws sso login --profile <profile>` without a shell. The AWS SDK refreshes ordinary role
credentials; if the underlying SSO session later expires, Pi performs one foreground login and
replays the Bedrock request once, only before a response has started. Background and worker requests
never open a browser and instead return an authentication-required error to the owning session.
Concurrent foreground logins for the same profile share one CLI process; cancelling one waiter leaves
it running for the others. A named profile also takes precedence over an ambient Bedrock bearer token.

Also supports ECS task roles (`AWS_CONTAINER_CREDENTIALS_*`) and IRSA (`AWS_WEB_IDENTITY_TOKEN_FILE`).

```bash
pi --provider amazon-bedrock --model us.anthropic.claude-sonnet-5
```

Prompt caching is enabled automatically for Claude models whose ID contains a recognizable model name (base models and system-defined inference profiles). For application inference profiles (whose ARNs don't contain the model name), set `AWS_BEDROCK_FORCE_CACHE=1` to enable cache points:

```bash
export AWS_BEDROCK_FORCE_CACHE=1
pi --provider amazon-bedrock --model arn:aws:bedrock:us-east-2:123456789012:application-inference-profile/abc123
```

An explicitly configured application-inference-profile ARN remains selectable only when its ARN
region matches the verified scope. It does not expand the discovered system-model allowlist.

If you are connecting to a Bedrock API proxy, the following environment variables can be used:

```bash
# Set the URL for the Bedrock proxy (standard AWS SDK env var)
export AWS_ENDPOINT_URL_BEDROCK_RUNTIME=https://my.corp.proxy/bedrock

# Set if your proxy does not require authentication
export AWS_BEDROCK_SKIP_AUTH=1

# Set if your proxy only supports HTTP/1.1
export AWS_BEDROCK_FORCE_HTTP1=1
```

An explicit unauthenticated proxy (`AWS_BEDROCK_SKIP_AUTH=1` plus
`AWS_ENDPOINT_URL_BEDROCK_RUNTIME`) is outside AWS account/region verification and retains its custom
model surface.

### Cloudflare AI Gateway

`CLOUDFLARE_API_KEY` can be set via `/login`. The account ID and gateway slug must be set as environment variables.

```bash
export CLOUDFLARE_API_KEY=...           # or use /login
export CLOUDFLARE_ACCOUNT_ID=...
export CLOUDFLARE_GATEWAY_ID=...        # create at dash.cloudflare.com → AI → AI Gateway
pi --provider cloudflare-ai-gateway --model "claude-sonnet-4-6"
```

Routes to OpenAI, Anthropic, and Workers AI through Cloudflare AI Gateway. Workers AI uses the Unified API (`/compat`) and prefixed model IDs (`workers-ai/@cf/...`). OpenAI uses the OpenAI passthrough route (`/openai`) with native OpenAI model IDs such as `gpt-5.1`. Anthropic uses the Anthropic passthrough route (`/anthropic`) with native Anthropic model IDs such as `claude-sonnet-4-6`.

AI Gateway authentication uses `CLOUDFLARE_API_KEY` as `cf-aig-authorization`. Upstream authentication can be one of:

| Mode | Request auth | Upstream auth |
|------|--------------|---------------|
| Workers AI | Cloudflare token only | Cloudflare-native |
| Unified billing | Cloudflare token only | Cloudflare handles upstream auth and deducts credits |
| Stored BYOK | Cloudflare token only | Cloudflare injects provider keys stored in the AI Gateway dashboard |
| Inline BYOK | Cloudflare token plus upstream `Authorization` header | The request supplies the upstream provider key |

For normal pi usage, prefer unified billing or stored BYOK. Inline BYOK requires configuring an additional upstream `Authorization` header for the Cloudflare AI Gateway provider, for example via a `models.json` provider/model override.

### Cloudflare Workers AI

`CLOUDFLARE_API_KEY` can be set via `/login`. `CLOUDFLARE_ACCOUNT_ID` must be set as an environment variable.

```bash
export CLOUDFLARE_API_KEY=...           # or use /login
export CLOUDFLARE_ACCOUNT_ID=...
pi --provider cloudflare-workers-ai --model "@cf/zai-org/glm-5.3"
```

Pi automatically sets `x-session-affinity` for [prefix caching](https://developers.cloudflare.com/workers-ai/features/prompt-caching/) discounts.

### Google Vertex AI

Uses Application Default Credentials:

```bash
gcloud auth application-default login
export GOOGLE_CLOUD_PROJECT=your-project
export GOOGLE_CLOUD_LOCATION=us-central1
```

Or set `GOOGLE_APPLICATION_CREDENTIALS` to a service account key file.

## Custom Providers

**Via models.json:** Add Ollama, LM Studio, vLLM, or any provider that speaks a supported API (OpenAI Completions, OpenAI Responses, Anthropic Messages, Google Generative AI). See [models.md](models.md).

**Via extensions:** For providers that need custom API implementations or OAuth flows, create an extension. See [custom-provider.md](custom-provider.md) and [examples/extensions/custom-provider-gitlab-duo](../examples/extensions/custom-provider-gitlab-duo/).

## Resolution Order

When resolving credentials for a provider:

1. CLI `--api-key` flag
2. `auth.json` entry (API key or OAuth token)
3. Environment variable
4. Custom provider keys from `models.json`
