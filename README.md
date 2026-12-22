# AlwaysTranslate

Translates Discord messages with AI as they arrive, and can translate what you send.

<img width="583" height="698" alt="image" src="https://github.com/user-attachments/assets/d3ef429d-0af7-4388-985f-9e95c6c6dd6f" />
<img width="682" height="462" alt="Honeycam 2026-07-01 15-46-22" src="https://github.com/user-attachments/assets/3d468a52-e4b9-40a4-b089-181bad716574" />
<img width="682" height="341" alt="Honeycam 2026-07-01 18-22-25" src="https://github.com/user-attachments/assets/46629439-bfe3-4544-b7d2-cdabbcfa39aa" />

## Requirements and install

**AlwaysTranslate is for the Discord desktop app with Vencord's native bridge.** It is not available in Vencord's browser build; on web the plugin imports safely, shows a desktop-only notice, and hides its translate button. API keys and provider requests go through Vencord's main process.

Install [Git](https://git-scm.com/) and [Node.js](https://nodejs.org/), then run:

```sh
npm install -g pnpm
git clone https://github.com/Vendicated/Vencord.git
cd Vencord
git clone https://github.com/komi-juru/AlwaysTranslate.git src/userplugins/alwaysTranslate
pnpm install
pnpm build
pnpm inject
```

Select your Discord installation, restart Discord, then enable **AlwaysTranslate** in **Settings → Vencord → Plugins**.

## Use

Add an API key in the plugin settings. Every channel is translated by default; you can limit it to channels you pick. The translate button in the channel header changes the engine and language for the current channel.

- **Conversation context, tone & glossary**: optionally include up to 6 anonymized recent messages and reply targets (`U1`, `U2`) as read-only context, pick a tone preset (`Match original`, `Casual`, `Polite`, `Literal`), and define glossary rules (`source = target`) for consistent names and terminology.
- **Embeds & forwarded messages**: translates forwarded message snapshots and rich text embeds when a message has no prose body.
- **Automatic single retry**: transient server/network glitches, empty responses, malformed JSON, or damaged placeholders automatically retry once before surfacing an error.

Outgoing translation is off by default. When on, your message is translated before it is sent, either into a language you set or into the language of the last person who wrote.

- **Preview before sending** is on by default. The translated text is put in the chat box without sending; send it again to send it as is. If inserting the preview fails after the draft was cleared, the plugin tries to restore the original draft and tells you what happened.
- **Skip translation prefix** (default `!`) skips translation for a message starting with that text and **does not remove the prefix**: `!안녕하세요` is sent exactly as `!안녕하세요`.
- An unchanged model response is accepted only when the target has a distinctive script and the text plausibly is already written in it (for example Russian text for a Russian channel). For Latin-script targets such as English, Spanish or French, script alone cannot tell languages apart, so an echo is kept in the draft and reported rather than sent as a “translation”. A mixed message such as `API 사용법` echoed into English is likewise rejected.
- If you want outgoing translation to leave a message alone, start it with the skip prefix.

Supported engines:

- Gemini: https://aistudio.google.com/api-keys
- DeepSeek: https://platform.deepseek.com/
- OpenAI: https://platform.openai.com/api-keys

DeepSeek and OpenAI can point at any HTTPS OpenAI-compatible Chat Completions endpoint, or a local loopback LLM server (`http://localhost:...`, `http://127.0.0.1:...`, `http://[::1]:...` such as Ollama or LM Studio, with optional API key). Remote custom endpoints must be plain `https://` URLs without embedded credentials.

## Reliability

- Each provider has its own small queue. A slow Gemini request does not block a DeepSeek request or a newly arriving batch in the same channel. The per-provider concurrency limit still applies.
- The 60-second request deadline starts when the request is sent, not while it waits for a queue slot. Waiting in a queue is bounded separately (five minutes).
- A request that times out — including automatic outgoing language detection — is recorded as a provider failure, so later batches pause and probe once instead of immediately retrying the hanging provider.
- Provider `Retry-After` values (seconds or HTTP dates) are capped to a five-minute pause. Daily Gemini quota locks still last until the next Pacific midnight.
- Errors and timeouts keep the message in the draft. Concurrent sends, empty translations, unchanged echoes and failed previews produce feedback rather than disappearing silently.
- Existing outgoing messages keep showing what you originally wrote. The original is claimed in send order by one message whose Discord timestamp is close to the send time, never by text alone. Because this identity is inferred from message timestamps, a significantly skewed local clock can prevent originals from being shown; an unused record from a send that Discord or another plugin cancelled simply expires with the in-memory cache.

## Privacy and stored data

Messages you translate are sent to the AI provider whose API key you configured. Nothing is sent to the author of this plugin.

Translation caches are stored locally in Vencord's DataStore (IndexedDB):

- The persistent translation cache holds translated text and hashed cache keys. Settings, prompts and the original source text are not written into cache keys; the source is represented by a non-cryptographic 128-bit fingerprint. This hides plain source text from casual inspection but is **not encryption**. Version 5 and older caches are discarded on first load because they stored source text in keys, and the cleaned snapshot is written during initialization (retried in the background if storage fails).
- The persistent cache is bounded (about 8 MB, up to 50,000 entries) and evicts least recently used entries. It has no time-based expiry; old translations remain until evicted or cleared.
- Your original outgoing text is kept only in memory while the app runs, so your own messages can show what you wrote. It is not persisted and is gone after a restart.
- **Clear All Caches** clears translation memory, outgoing originals, on-screen mappings and provider pause state. It reports success only after storage confirms the empty cache; if saving fails, it reports the failure and can be retried. The settings page also increases the cache revision so visible messages translate again.
- API keys remain in Vencord plugin settings on this computer. They are sent directly to the configured provider through Vencord's main process; Gemini uses a fixed host and an API-key header.

There is currently no cross-window cache synchronisation. If two Discord windows translate at the same time and one clears the cache, the other window's later write can restore its own older entries; use Clear All again after closing the other window.

## Update

From your Vencord folder, run these commands and restart Discord:

```sh
git -C src/userplugins/alwaysTranslate pull --ff-only
pnpm build
```

## Tests

From the Vencord root:

```sh
pnpm test:alwaysTranslate
pnpm exec tsc --noEmit
pnpm exec oxlint src/userplugins/alwaysTranslate
```

`pnpm test:alwaysTranslate` is also part of the root `pnpm test` chain. The tests use a small mocked Vencord harness (fake settings, DataStore, React hooks and native bridge). They cover the request/backoff logic, worker scheduling, outgoing and preview state, cache identity and persistence, protected tokens and UI helpers. They do not replace a live Discord smoke test or real provider calls.

This plugin is not affiliated with or supported by Vencord.
