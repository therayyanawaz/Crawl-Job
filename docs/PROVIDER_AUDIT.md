# Provider audit — official page + Hermes Agent

No live keys exist on the operator machine, so live verification is impossible.
Each provider is checked against two sources that already run in production:

1. the official vendor page, and
2. Hermes Agent (NousResearch/hermes-agent, open source). Copilot code lives in
   NousResearch/hermes-labs-plugins.

Hermes reads most model lists live from the provider `/models` endpoint. Where
Hermes has no provider, the table says `NOT_IN_HERMES` and the vendor page is
the only source. Test date: 2026-12-10. `MATCH` means base URL, path, auth and
model form agree in both sources.

| Provider | Official page checked | Hermes code checked | Verdict | Action in this repo |
| --- | --- | --- | --- | --- |
| Anthropic | Yes | `plugins/model-providers/anthropic/__init__.py`, `hermes_cli/models.py` | MATCH (Hermes catalog fetch pins `anthropic-version: 2023-06-01`; messages use the SDK default. Official example is `2026-10-21`.) | Keep `2026-10-21` |
| OpenAI API key | Partial (rate-limited) | `hermes_cli/providers.py`, `agent/transports/codex.py` | MATCH on base/path/auth; exact model IDs unverified in Hermes curated lists | Keep |
| OpenAI Codex subscription | No public page exists | `plugins/model-providers/openai-codex/__init__.py`, `hermes_cli/providers.py` | MATCH (identical base string in Hermes) | Keep |
| Google Gemini | Partial (rate-limited) | `plugins/model-providers/google/api_key.py` | MATCH on base, `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-3.1-pro-preview`. `gemini-3.5-flash-lite` is not in Hermes native list (Hermes uses `gemini-3.1-flash-lite-preview` there; `gemini-3.5-flash-lite` appears under vertex/other providers). Header name unread in Hermes `native_adapter.py` | Keep IDs; flag `gemini-3.5-flash-lite` vendor-only |
| Z.AI | Yes | `plugins/model-providers/zai/__init__.py` | MATCH on base/path/auth. `glm-5.4` is on vendor docs but absent from Hermes curated list (top `glm-5.3`) and from the live `/models` list in Hermes issue #47162. `glm-4.6`, `glm-4.5-air` are live-served but not curated in Hermes | Keep; flag `glm-5.4` vendor-only |
| Moonshot | Yes | `plugins/model-providers/kimi-coding/__init__.py` | MATCH on base/path/auth. `kimi-k3` is curated in Hermes; `kimi-k3.1-pro`, `kimi-k3.1-pro-highspeed` are vendor-current and served live, absent from Hermes curated lists (open PRs #143865, #160047) | Keep; flag the two K3.1 IDs vendor-only |
| xAI | Yes | `plugins/model-providers/xai/__init__.py` | MATCH on base and models. Hermes defaults xAI to Responses transport; we use chat completions, which xAI also documents | Keep |
| Mistral | Yes | None (`NOT_IN_HERMES`) | Vendor-only. Official docs: native format at `/v1`, OpenAI-compatible surface at `/openai/v1` | Fixed: base `https://api.mistral.ai/openai/v1` |
| DeepSeek direct | Yes | `plugins/model-providers/deepseek/__init__.py` | MATCH. Hermes base is `https://api.deepseek.com/v1`; vendor docs show bare host + `/chat/completions`. Hermes remaps retired `deepseek-chat`/`deepseek-reasoner` | Fixed: base `https://api.deepseek.com/v1` |
| DeepSeek via OpenRouter | Yes (live `/models`) | `plugins/model-providers/openrouter/__init__.py` | `deepseek/deepseek-chat` MATCH. `deepseek/deepseek-r1-0528` exists live on OpenRouter but is not in Hermes curated catalog (Hermes lists v4 family instead) | Keep `r1-0528` (live endpoints proven); flag not curated in Hermes |
| MiniMax direct | Yes | `plugins/model-providers/minimax/__init__.py` | PARTIAL. Hermes default route is Anthropic-format `https://api.minimax.io/anthropic`; `/v1` OpenAI route is opt-in. `MiniMax-M4` exists officially | Keep `/v1`; flag Hermes default differs |
| Groq | Yes | None in core (`NOT_IN_HERMES`); documented custom endpoint in Hermes cookbook | MATCH on base and all 3 model IDs (vendor). Hermes cookbook uses base `https://api.groq.com/openai/v1` | Keep |
| Cerebras | Yes | None (`NOT_IN_HERMES`, PR #23593 closed) | MATCH on base and both IDs (vendor). Hermes doc table lists the same base | Keep |
| Volcano Engine | Yes | None (`NOT_IN_HERMES`); vendor publishes Hermes setup doc | MATCH on base and all 3 IDs (vendor model list) | Keep |
| BytePlus | Yes | None (`NOT_IN_HERMES`, issue #40195 open) | MATCH on base and all 3 IDs (vendor catalog; `dola-` prefix is BytePlus branding) | Keep |
| OpenRouter | Yes (live `/models`) | `hermes_cli/providers.py` overlay | MATCH on base/path/auth and all 5 IDs live | Keep |
| Kilo Gateway | Yes | `hermes_cli/providers.py` overlay `kilo` | MATCH on path/auth/models. Base form differs: Hermes default `https://api.kilo.ai/api/gateway` (from models.dev); ours `https://ai-gateway.kilo.ai/api/v1`. Both hosts serve the same catalog | Keep ours; note Hermes default form |
| Synthetic | Yes | None (`NOT_IN_HERMES`, PR #4951 closed) | MATCH with vendor docs: base `https://api.synthetic.new/openai/v1`, `syn:large:text` alias live | Keep |
| Hugging Face | Yes | `hermes_cli/providers.py` overlay `huggingface` | MATCH on base/path/auth. `deepseek-ai/DeepSeek-R1-0528` live on router | Keep |
| GitHub Copilot | Product/models page only; no official API doc | `hermes-labs-plugins/github-copilot/copilot/{credentials,wire,catalog}.py` | MATCH on base and exchange URL. Hermes rule: GPT models → `/responses`, Claude/Gemini → `/chat/completions`. Headers differ in detail (Hermes: `Editor-Version vscode/1.104.1`, `User-Agent HermesAgent/1.0`, `Openai-Intent conversation-edits`, `x-initiator`) | Fixed: GPT models use `responses` transport; headers aligned to Hermes plugin |
| Ollama local | Yes | Alias of `custom` in Hermes (`NOT_IN_HERMES` as own provider) | MATCH on host. Hermes uses OpenAI-compat `/v1/chat/completions`; we use native `/api/chat` + `format` schema, which Ollama documents. Model tags confirmed on ollama.com/library earlier | Keep native path (needed for JSON schema mode) |
| LM Studio local | Yes | `hermes_cli/providers.py` overlay `lmstudio` | MATCH on base/path/auth. Hermes discovers models live; no hardcoded list. Our 3 keys follow the documented `publisher/model` form | Keep |

## Rules applied

- Where Hermes and the official page agree against this repo, this repo changes.
- Where Hermes has no provider, the vendor page decides and the row is marked
  `NOT_IN_HERMES`.
- An ID that is vendor-live but absent from Hermes curated lists stays, and is
  flagged vendor-only. Hermes curated lists lag live catalogs (see the open
  Moonshot PRs above).
- No live API call was made for this audit. No key exists on this machine.
