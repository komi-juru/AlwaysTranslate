# AlwaysTranslate

Translates Discord messages with AI as they arrive, and can translate what you send.

<img width="583" height="698" alt="image" src="https://github.com/user-attachments/assets/d3ef429d-0af7-4388-985f-9e95c6c6dd6f" />
<img width="682" height="462" alt="Honeycam 2026-07-01 15-46-22" src="https://github.com/user-attachments/assets/3d468a52-e4b9-40a4-b089-181bad716574" />
<img width="682" height="341" alt="Honeycam 2026-07-01 18-22-25" src="https://github.com/user-attachments/assets/46629439-bfe3-4544-b7d2-cdabbcfa39aa" />

## Install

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

Outgoing translation is off by default. When on, your message is translated before it is sent, either into a language you set or into the language of the last person who wrote.

Supported engines:

- Gemini: https://aistudio.google.com/api-keys
- DeepSeek: https://platform.deepseek.com/
- OpenAI: https://platform.openai.com/api-keys (the base URL can point to any OpenAI-compatible API, like OpenRouter or Groq)

## Update

From your Vencord folder, run these commands and restart Discord:

```sh
git -C src/userplugins/alwaysTranslate pull --ff-only
pnpm build
```

## Privacy

Messages you translate are sent to the AI provider you chose. Translations are cached on your computer (up to 8 MB) and can be cleared in the plugin settings.

This plugin is not affiliated with or supported by Vencord.
