Turn every prompt and every turn handoff into a sharper decision point. Cognitive Amplifier wraps both sides of the composer loop with a model you choose from your live Cloudroom providers, catching blind spots before you send and proposing the highest-leverage next move after each reply.

## What you get

- **Next Step advisor:** When you open or view an idle thread, drafts the single sharpest follow-up prompt with a brief rationale, **Approve & Send**, **Edit**, **Regenerate**, and **Dismiss**.
- **Strategic Prompt Enhancer:** As you type or voice-dictate a messy draft (or click the composer lightning button / `+` menu), rewrites typos and fragments while injecting missing constraints, edge cases, and concrete verification steps—with **Send** and **Edit** (plus an **Undo** toolbar button after **Edit** to restore your exact previous draft).
- **Separate live model pickers & fallback chain:** Pick any installed provider, model, and reasoning effort independently for Next Step and Prompt Enhancer under **Settings → Plugins → Cognitive Amplifier** (Codex, Antigravity/Gemini, Grok, and more), with an ordered fallback chain tried automatically on token/quota errors.
- **Visibility gate & freshness TTL:** Never pre-runs on hidden background tabs or closed threads; cached next-step suggestions expire automatically after your configured TTL.
- **CLI & audit logs:** Run `room-cli cognitive-amplifier suggest`, `room-cli cognitive-amplifier enhance`, and `room-cli cognitive-amplifier model`, and inspect exact resolved models via `room-cli plugin logs cognitive-amplifier`.

## How it works

Each suggestion or enhancement runs in a short-lived hidden local Cloudroom worker using your selected provider subscription, reads back the actual executed model and fallback state, logs the run, and immediately stops and deletes the temporary worker.

## Requirements

- At least one signed-in local Cloudroom agent provider (such as Codex, Antigravity, or Grok). Uses your existing provider subscription or API credentials; no separate API key is required.
