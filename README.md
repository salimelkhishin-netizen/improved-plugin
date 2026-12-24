# Cognitive Amplifier (`room-plugin-cognitive-amplifier`)

> **Local build (`0.1.55`):** Restores the missing `deep-think.ts` (extracted from `0.1.54`'s `dist/server.js.map`), adds it and `scripts/` to `package.json` `"files"`, adds `scripts/check-files.mjs` (`npm run check:files` / `prepublishOnly`), falls back from the hardcoded `airlock/` route to Cloudroom's standard `<providerId>/<model>` SDK route when Airlock isn't available, fixes `DEEP_THINK_OUTPUT_SCHEMA.properties.options.items` for Codex strict JSON schema (`additionalProperties: false` + explicit `properties`/`required`), and hardens Deep Think's JSON parsing, quote-grounding retry, empty-context/ambiguous fast-fail, `promptAddsAction` drift check, and wording-review retries.

A unified Cloudroom plugin that amplifies decision quality on **both sides** of every turn:

1. **Prompt Enhancer (before you send):** Uses editable **Full** (reviewable **Enhance** & auto-amplify) and **Quick** (**Enhance & Send** without review) prompts. Auto-amplifies after a configurable pause delay (default `4s`), and immediately cancels the backend worker if you start typing again. Works in **New thread**, **existing threads**, and **side chats**.
2. **Next Step Advisor (after every reply):** When you actively view an idle thread, proposes the highest-leverage next prompt with 1-tap **Approve & Send**, **Edit**, **Regenerate**, and **Dismiss**.

**Switching threads** shows a TL;DR above the composer, including while a thread is running or has a draft. **Goal** starts from the thread title and is refined when Next Step runs. **Now** shows the current status. An open task or blocker may appear below. Toggle **Show thread TL;DR** in the plugin settings.

## Highlights

- **Single unified Settings page** (**Settings → Plugins → Cognitive Amplifier**) with Cloudroom's native live **Provider / Model / Reasoning dropdown**.
- **Background Next Step:** Generates after replies even while you view another thread. Suggestions stay valid while the conversation and configuration are unchanged, regardless of age. Model changes rebuild affected idle threads. Duplicate idle events reuse completed suggestions.
- **Thread TLDR:** The top-right X hides TLDR for this thread. Restore it with **Show TLDR** in the Next Step **⋯** menu or the **TLDR for this thread** switch in its settings dialog. Global defaults stay unchanged.
- **Thread controls:** Open the top-right **⋯** menu, including while generating, for the model, TLDR, Deep Think, Copy, Regenerate, Cancel, Dismiss, and the per-thread off switch. Send and Edit remain visible; progress and failures stay on the card. Each setting inherits the global default until overridden. Use the reset buttons to restore inheritance. Switching models cancels the old generation and starts again. Switching off cancels and hides the suggestion.
- **Mutual exclusion:** Typing switches exclusively to Prompt Enhancer; an empty composer on an idle thread shows Next Step. Loading a Next Step prompt via **Edit** won't trigger a redundant enhance loop.
- **Auditability & zero leaks:** Every run logs `requested`, `actual`, `fallback`, and latency to `room-cli plugin logs cognitive-amplifier`, and immediately stops & deletes its temporary hidden worker.

## Install

### From a shared `.tgz` release package

```sh
tar -xzf room-plugin-cognitive-amplifier-0.1.24.tgz
cd package
npm install
room-cli plugin install .
```

### From GitHub (once pushed)

```sh
room-cli plugin install git:https://github.com/<owner>/room-plugin-cognitive-amplifier.git@^0.1.24
```

### From a local checkout

```sh
npm install --include=dev
room-cli plugin types .
room-cli plugin build .
room-cli plugin install .
```

## CLI

```sh
room-cli cognitive-amplifier suggest <threadId> [--refresh] [--json]
room-cli cognitive-amplifier enhance "<raw draft>" [--quick] [--thread <threadId> | --project <projectId>] [--json]
room-cli cognitive-amplifier model [next-step|enhancer [<providerId> <model> [reasoningLevel]]] [--json]
room-cli plugin logs cognitive-amplifier
```

## Settings

Configure in **Settings → Plugins → Cognitive Amplifier**:

- **Next Step model / Prompt Enhancer model:** Separate live provider, model, and reasoning-effort pickers, plus an optional ordered fallback chain tried automatically on token/quota limits or provider verification failures without overwriting your primary default.
- **Next Step:** Global on/off default, background auto-run after replies and editable advisor prompt (pre-filled with its defaults; blank restores defaults). Settings can independently hide the inferred goal above the suggestion and rationale below it. Model and on/off thread overrides persist across reloads.
- **Prompt Enhancer:** Enable toggle, auto-amplify on pause, minimum characters, pause delay (seconds), editable **Full** enhance prompt, and editable **Quick** (**Enhance & Send**) prompt.
- **On-device Enhance:** Right-click or long-press **Enhance**, check **Keep Enhance on this Mac**, and press **Done**. On that thread, full and quick enhancements can use Apple FM (On-Device) from the selected model or fallback list. If Apple FM is unavailable, Enhance reports an error.
- **Personal steering & style rules:** Shared multiline instructions applied to both Next Step and Prompt Enhancer.

## Development

```sh
npm install --include=dev
room-cli plugin types --check .
npx tsc --noEmit
room-cli plugin build .
room-cli plugin reload cognitive-amplifier
```

Provider account-verification messages appear as errors with the model picker, never as enhanced prompts. Complete verification with the provider or select another provider. Configured fallback models are tried without changing your primary selection.

Workers use the current thread's project, or the selected project for a new draft. Workers request Cloudroom's `accept-edits` permission mode and never fall back to `full`; providers that only support `full` are skipped in favor of the configured fallback. This mode can still permit edits, and provider enforcement varies: it is not a guaranteed read-only sandbox. The worker is instructed not to use tools, but that instruction is not a security boundary.

To run the regression checks, build with `room-cli plugin build .` and run `node tests/regression.mjs` using Node 24 or newer. The checks use a mock host; they do not replace a live UI check.
