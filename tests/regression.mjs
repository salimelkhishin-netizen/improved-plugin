import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync as Database } from "node:sqlite";

module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@cloudroom/plugin-sdk") {
      return { url: "virtual:cloudroom-plugin-sdk", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "virtual:cloudroom-plugin-sdk") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export const defineRpcContract = (c) => c;
          export const defineCli = (c) => c;
          export const cliCommand = (c) => c;
          export class PluginCliError extends Error {
            constructor(msg, opts) { super(msg); this.code = opts?.code; }
          }
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverMod = await import(path.join(PLUGIN_DIR, "dist/server.js"));
const pluginFactory = serverMod.default;
const require = module.createRequire(import.meta.url);
const {
  isTokenOrQuotaLimitError,
  isModelUnavailableError,
  buildCandidateModelChain,
  clipHeadTail,
  formatNextStepTranscript,
} = serverMod;

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

await test("Next Step goal and rationale display toggles work independently", async () => {
  const ts = require("typescript");
  const React = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const filename = path.join(PLUGIN_DIR, "components/next-step-display.tsx");
  const source = fs.readFileSync(filename, "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS } }).outputText;
  const testModule = new module.Module(filename, module);
  testModule.filename = filename;
  testModule.paths = module._nodeModulePaths(path.dirname(filename));
  testModule._compile(compiled, filename);
  const { NextStepDisplay } = testModule.exports;
  for (const showGoal of [false, true]) for (const showRationale of [false, true]) {
    const html = renderToStaticMarkup(React.createElement(NextStepDisplay, {
      header: "Goal text", menu: "Menu", actions: "Send Edit", notices: null, prompt: "Suggested prompt", rationale: "Reason text", showGoal, showRationale,
    }));
    assert.equal(html.includes("Goal text"), showGoal);
    assert.equal(html.includes("Reason text"), showRationale);
    assert.ok(html.includes("Suggested prompt"));
    assert.ok(html.includes("Menu"));
    assert.ok(html.indexOf("Suggested prompt") < html.indexOf("Menu"));
    assert.ok(html.indexOf("Send Edit") < html.indexOf("Menu"));
    assert.ok(!html.includes("border-border"));
    assert.ok(!html.includes("py-2"));
    if (!showGoal) assert.ok(html.startsWith("<div><p"));
    if (showGoal) assert.ok(html.indexOf("Goal text") < html.indexOf("Suggested prompt"));
    if (showRationale) assert.ok(html.indexOf("Suggested prompt") < html.indexOf("Reason text"));
  }
  const complete = renderToStaticMarkup(React.createElement(NextStepDisplay, {
    header: "Looks complete", menu: "Menu", notices: null, prompt: "", rationale: "", showGoal: false, showRationale: false,
  }));
  assert.ok(complete.includes("Looks complete"));
  assert.ok(complete.indexOf("Looks complete") < complete.indexOf("Menu"));
  const emptyGoal = renderToStaticMarkup(React.createElement(NextStepDisplay, {
    header: null, menu: "Menu", actions: "Send Edit", notices: null, prompt: "Suggested prompt", rationale: "", showGoal: true, showRationale: true,
  }));
  assert.ok(emptyGoal.startsWith("<div><p"));
  const host = createMockHost();
  await pluginFactory(host.room);
  try {
    assert.equal(host.room.settingDescriptors.nextStepShowGoal.default, true);
    assert.equal(host.room.settingDescriptors.nextStepShowRationale.default, true);
    const app = fs.readFileSync(path.join(PLUGIN_DIR, "app.tsx"), "utf8");
    assert.match(app, /settingsValues\?\.nextStepShowGoal !== false/);
    assert.match(app, /settingsValues\?\.nextStepShowRationale !== false/);
  } finally { await host.dispose(); }
});

function createMockHost(initialSettings = {}) {
  const db = new Database(":memory:");
  let appliedMigrations = 0;
  const kv = new Map();
  let settingValues = {
    threadBriefEnabled: true,
    nextStepEnabled: true,
    nextStepAuto: true,
    enhancerEnabled: true,
    enhancerAuto: true,
    enhancerMinChars: 18,
    enhancerDelaySeconds: 4,
    enhancerFullPrompt: "",
    enhancerQuickPrompt: "",
    customSteering: "",
    ...initialSettings,
  };
  const settingListeners = [];
  const rpcHandlers = {};
  const cliRegistry = {};
  const dispatchHooks = new Map();
  const realtimeEvents = [];
  const disposeHooks = [];
  const eventHandlers = new Map();
  const sdkCalls = { send: [], spawn: [], stop: [], delete: [], complete: [] };
  let workerCounter = 0;
  let workerPlan = async () => ({
    delayMs: 5,
    output: JSON.stringify({ changed: true, enhanced: "Polished prompt", summary: "Polished." }),
    error: null,
    waitError: null,
  });
  const workerResponses = new Map();
  let completionPlan = async (args) => {
    const rest = String(args.model).slice("airlock/".length);
    const decoded = rest.startsWith("pi:")
      ? { providerId: "pi", model: rest.slice(3).replace(":", "/") }
      : rest.includes(":")
        ? { providerId: rest.slice(0, rest.indexOf(":")), model: rest.slice(rest.indexOf(":") + 1) }
        : { providerId: "codex", model: rest };
    const options = { ...decoded, prompt: args.prompt };
    const plan = await workerPlan(options);
    if (plan.delayMs) await new Promise((resolve) => setTimeout(resolve, plan.delayMs));
    if (plan.waitError || plan.error) throw new Error(plan.waitError || plan.error);
    try {
      return JSON.parse(plan.output);
    } catch {
      throw new Error(plan.output || "Airlock response was empty.");
    }
  };

  let threadStates = new Map([
    ["thr_A", { id: "thr_A", projectId: "proj_A", title: "Thread A", status: "idle", visibility: "visible", archivedAt: null }],
    ["thr_B", { id: "thr_B", projectId: "proj_B", title: "Thread B", status: "idle", visibility: "visible", archivedAt: null }],
  ]);
  let timelines = new Map([
    [
      "thr_A",
      [
        { id: "a1", kind: "conversation", role: "user", text: "Help with A", sourceSeqEnd: 1 },
        { id: "a2", kind: "conversation", role: "assistant", text: "Reply A", sourceSeqEnd: 2 },
      ],
    ],
    [
      "thr_B",
      [
        { id: "b1", kind: "conversation", role: "user", text: "Help with B", sourceSeqEnd: 1 },
        { id: "b2", kind: "conversation", role: "assistant", text: "Reply B", sourceSeqEnd: 2 },
      ],
    ],
  ]);

  const room = {
    pluginId: "cognitive-amplifier",
    log: { info: () => {}, warn: () => {}, error: () => {} },
    settings: {
      define: (descriptors) => { room.settingDescriptors = descriptors; return ({
        get: async () => ({ ...settingValues }),
        onChange: (fn) => settingListeners.push(fn),
        experimental_set: async (patch) => {
          const prev = { ...settingValues };
          settingValues = { ...settingValues, ...patch };
          for (const fn of settingListeners) fn({ ...settingValues }, prev);
        },
      }); },
    },
    storage: {
      kv: {
        get: async (k) => kv.get(k),
        set: async (k, v) => {
          kv.set(k, v);
        },
      },
      database: () => db,
      migrate: (database, stmts) => {
        for (; appliedMigrations < stmts.length; appliedMigrations += 1) {
          database.exec(stmts[appliedMigrations]);
        }
      },
    },
    realtime: {
      publish: (topic, payload) => {
        realtimeEvents.push({ topic, payload });
      },
    },
    rpc: {
      register: (_contract, impl) => {
        Object.assign(rpcHandlers, impl);
      },
    },
    cli: {
      register: (spec) => {
        Object.assign(cliRegistry, spec?.commands ?? {});
      },
    },
    experimental_aiServices: {
      complete: async (args) => {
        assert.match(args.model, /^(?:airlock\/|[a-z0-9-]+\/.+)/i);
        sdkCalls.complete.push(args);
        return completionPlan(args);
      },
    },
    experimental_hooks: {
      on: (name, handler) => {
        dispatchHooks.set(name, handler);
      },
      recheck: async () => {},
    },
    events: { on: (name, callback) => {
      const callbacks = eventHandlers.get(name) ?? [];
      callbacks.push(callback);
      eventHandlers.set(name, callbacks);
    } },
    onDispose: (fn) => disposeHooks.push(fn),
    sdk: {
      providers: { list: async () => ["acp-antigravity", "codex", "grok"].map((id) => ({ id, capabilities: { permissionModes: ["accept-edits", "full"] } })).concat([{ id: "pi", capabilities: { permissionModes: ["full"] } }]) },
      threads: {
        events: { list: async () => [] },
        list: async () => [],
        get: async ({ threadId }) => {
          if (threadId.startsWith("worker_")) {
            const resp = workerResponses.get(threadId);
            return {
              thread: {
                id: threadId,
                status: resp?.waitError ? "error" : "idle",
                providerId: resp?.providerId ?? "acp-antigravity",
                error: resp?.waitError ?? null,
              },
              execution: { model: resp?.model ?? "gemini-4-neon", reasoningLevel: "low" },
            };
          }
          const t = threadStates.get(threadId);
          return t ? { thread: t } : null;
        },
        timeline: async ({ threadId }) => {
          if (threadId.startsWith("worker_")) {
            const resp = workerResponses.get(threadId);
            return { rows: [], modelFallback: resp?.modelFallback ?? null };
          }
          const rows = timelines.get(threadId) ?? [];
          return { rows, maxSeq: rows.length };
        },
        spawn: async (opts) => {
          const id = `worker_${++workerCounter}`;
          sdkCalls.spawn.push({ id, opts });
          const plan = await workerPlan(opts, id);
          workerResponses.set(id, { ...plan, providerId: opts.providerId, model: plan.model ?? opts.model });
          return { id };
        },
        wait: async ({ threadId }) => {
          const resp = workerResponses.get(threadId);
          if (resp?.delayMs > 0) await new Promise((r) => setTimeout(r, resp.delayMs));
          if (resp?.waitError) throw new Error(resp.waitError);
          return {};
        },
        output: async ({ threadId }) => {
          const resp = workerResponses.get(threadId);
          return { output: resp?.output ?? "", error: resp?.error ?? null };
        },
        stop: async ({ threadId }) => {
          sdkCalls.stop.push(threadId);
          return {};
        },
        delete: async ({ threadId }) => {
          sdkCalls.delete.push(threadId);
          return {};
        },
        archive: async () => ({}),
        send: async (args) => {
          sdkCalls.send.push(args);
          const hook = dispatchHooks.get("message.dispatch");
          if (hook) {
            const text = (args.input ?? []).map((b) => b.text ?? "").join("\n");
            const decision = await hook({
              thread: threadStates.get(args.threadId) ?? { id: args.threadId, visibility: "visible" },
              input: { blocks: args.input ?? [], text },
              attempt: "start-turn",
              initiator: "user",
              fromComposer: Boolean(args.fromComposer),
              queuedMessages: [],
              queuedMessage: null,
              experimental_submission: null,
            });
            assert.equal(decision?.action, "proceed");
          }
          const status = threadStates.get(args.threadId)?.status;
          return { ok: true, delivery: status === "active" && args.mode === "queue-if-active" ? "queued" : "sent" };
        },
      },
    },
  };

  return {
    room,
    db,
    kv,
    rpcHandlers,
    cliCommands: cliRegistry,
    realtimeEvents,
    sdkCalls,
    timelines,
    threadStates,
    dispatchMessage: async ({
      threadId,
      text,
      fromComposer = true,
      initiator = "user",
      queuedMessages = [],
      attempt = "start-turn",
    }) => {
      const hook = dispatchHooks.get("message.dispatch");
      if (!hook) return { action: "proceed" };
      return hook({
        thread: threadStates.get(threadId) ?? { id: threadId, visibility: "visible" },
        input: { blocks: [{ type: "text", text }], text },
        attempt,
        initiator,
        fromComposer,
        queuedMessages,
        queuedMessage: queuedMessages[0] ?? null,
        experimental_submission: null,
      });
    },
    emit: (name, payload) => {
      for (const callback of eventHandlers.get(name) ?? []) callback(payload);
    },
    setWorkerPlan: (fn) => {
      workerPlan = fn;
    },
    setCompletionPlan: (fn) => {
      completionPlan = fn;
    },
    setSettings: (patch) => {
      const prev = { ...settingValues };
      settingValues = { ...settingValues, ...patch };
      for (const fn of settingListeners) fn({ ...settingValues }, prev);
    },
    dispose: async () => {
      for (const fn of disposeHooks) await fn();
      db.close();
    },
    reload: async () => {
      for (const fn of disposeHooks.splice(0)) await fn();
    },
  };
}

await test("isTokenOrQuotaLimitError and buildCandidateModelChain work accurately", () => {
  assert.equal(isTokenOrQuotaLimitError("⚠ Individual quota reached. Resets in 118h40m7s."), true);
  assert.equal(isTokenOrQuotaLimitError("HTTP 429 rate limit exceeded"), true);
  assert.equal(isTokenOrQuotaLimitError("Out of tokens for this billing period"), true);
  assert.equal(isTokenOrQuotaLimitError("Advisor returned unparseable output"), false);

  const chain = buildCandidateModelChain(
    { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "low" },
    [
      { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "low" }, // dup of primary
      { providerId: "codex", model: "gpt-6.1-terra", reasoningLevel: "high" },
      { providerId: "codex", model: "gpt-6.1-terra", reasoningLevel: "high" }, // dup fallback
      { providerId: "grok", model: "grok-4", reasoningLevel: null },
    ],
  );
  assert.equal(chain.length, 3);
  assert.equal(chain[0].model, "gemini-4-neon");
  assert.equal(chain[1].model, "gpt-6.1-terra");
  assert.equal(chain[2].model, "grok-4");
});

await test("Fallback chain persists, deduplicates, advances on quota exhaustion, and preserves primary default", async () => {
  const host = createMockHost();
  await pluginFactory(host.room);

  const primary = { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "high" };
  await host.rpcHandlers.set_enhancer_model(primary);

  const savedFallbacks = await host.rpcHandlers.set_enhancer_fallbacks([
    { providerId: "codex", model: "gpt-6.1-terra", reasoningLevel: "medium" },
    { providerId: "grok", model: "grok-4", reasoningLevel: "low" },
  ]);
  assert.equal(savedFallbacks.length, 2);
  assert.ok(
    host.realtimeEvents.some((e) => e.topic === "amplifier-fallbacks-updated" && e.payload.feature === "enhancer"),
  );

  // Simulate primary hitting quota reached, fallback #1 hitting 429 rate limit, fallback #2 succeeding
  const attemptedModels = [];
  host.setWorkerPlan(async (opts) => {
    attemptedModels.push(`${opts.providerId}/${opts.model}`);
    if (opts.model === "gemini-4-neon") {
      return { delayMs: 5, waitError: "Individual quota reached. Resets in 118h40m7s.", output: "" };
    }
    if (opts.model === "gpt-6.1-terra") {
      return { delayMs: 5, waitError: "Too many requests (429 rate limit)", output: "" };
    }
    return {
      delayMs: 5,
      output: JSON.stringify({
        changed: true,
        enhanced: "Cleanly enhanced via fallback #2.",
        summary: "Clarified and added test step.",
      }),
    };
  });

  const enhanceOut = await host.rpcHandlers.enhance_draft({
    draft: "fix auth bug in login flow",
    threadId: "thr_A",
    force: false,
    variant: "full",
  });
  assert.deepEqual(attemptedModels, [
    "acp-antigravity/gemini-4-neon",
    "codex/gpt-6.1-terra",
    "grok/grok-4",
  ]);
  assert.equal(enhanceOut.status, "ready");
  assert.equal(enhanceOut.enhanced, "Cleanly enhanced via fallback #2.");
  assert.equal(enhanceOut.modelLabel, "grok-4");
  assert.equal(enhanceOut.usedFallback, true);

  // Primary default in settings MUST remain untouched!
  const persistedPrimary = await host.rpcHandlers.get_enhancer_model();
  assert.deepEqual(persistedPrimary, primary);

  // When ALL models in chain fail, surface the error clearly without overwriting primary
  host.setWorkerPlan(async (opts) => ({
    delayMs: 5,
    waitError: `Out of tokens on ${opts.model}`,
    output: "",
  }));
  const allFailOut = await host.rpcHandlers.enhance_draft({
    draft: "another messy draft that hits all limits",
    threadId: "thr_A",
    force: true,
    variant: "full",
  });
  assert.equal(allFailOut.status, "error");
  assert.ok(allFailOut.error.includes("Model chain failed (1 tried"));
  assert.ok(allFailOut.error.includes("grok-4"));
  assert.deepEqual(await host.rpcHandlers.get_enhancer_model(), primary);

  await host.dispose();
});

await test("Next Step tries Gemini before fallback and preserves the configured primary", async () => {
  const host = createMockHost();
  await pluginFactory(host.room);

  const primary = { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "low" };
  await host.rpcHandlers.set_next_step_model(primary);
  await host.rpcHandlers.set_next_step_fallbacks([
    { providerId: "codex", model: "gpt-6.1-terra", reasoningLevel: "high" },
  ]);

  const attempted = [];
  host.setWorkerPlan(async (opts) => {
    attempted.push(opts.model);
    if (opts.model === "gemini-4-neon") {
      return { delayMs: 5, waitError: "Quota exceeded for gemini-4-neon", output: "" };
    }
    return {
      delayMs: 5,
      output: JSON.stringify({
        done: false,
        prompt: "Run the unit tests and inspect logs.",
        rationale: "Verify fallback Next Step.",
      }),
    };
  });

  const first = await host.rpcHandlers.get_suggestion({ threadId: "thr_A", generate: true, force: false });
  assert.equal(first.status, "generating");
  await new Promise((r) => setTimeout(r, 40));

  assert.deepEqual(attempted, ["gemini-4-neon", "gpt-6.1-terra"]);
  assert.equal(host.sdkCalls.spawn.length, 0);
  assert.equal(host.sdkCalls.complete[1].reasoningEffort, "high");
  const ready = await host.rpcHandlers.get_suggestion({ threadId: "thr_A", generate: false, force: false });
  assert.equal(ready.status, "ready");
  assert.equal(ready.suggestion.modelLabel, "gpt-6.1-terra");
  assert.deepEqual(await host.rpcHandlers.get_next_step_model(), primary);

  await host.dispose();
});

await test("Next Step advances when the primary model is unsupported on this account", async () => {
  assert.equal(
    isModelUnavailableError(
      "The 'gpt-5.1-terra' model is not supported when using Codex with a ChatGPT account.",
    ),
    true,
  );
  assert.equal(isModelUnavailableError("Individual quota reached"), false);

  const host = createMockHost();
  await pluginFactory(host.room);

  const primary = { providerId: "codex", model: "gpt-5.1-terra", reasoningLevel: "low" };
  const fallback = { providerId: "codex", model: "gpt-5.4", reasoningLevel: "low" };
  await host.rpcHandlers.set_next_step_model(primary);
  await host.rpcHandlers.set_next_step_fallbacks([fallback]);

  const attempted = [];
  host.setWorkerPlan(async (opts) => {
    attempted.push(opts.model);
    if (opts.model === primary.model) {
      return {
        delayMs: 5,
        waitError:
          "Provider error: The 'gpt-5.1-terra' model is not supported when using Codex with a ChatGPT account. Pick another one in the model picker.",
        output: "",
      };
    }
    return {
      delayMs: 5,
      output: JSON.stringify({
        done: false,
        prompt: "Switch the worker off terra and finish the check.",
        rationale: "Terra is blocked on this login.",
      }),
    };
  });

  const first = await host.rpcHandlers.get_suggestion({ threadId: "thr_A", generate: true, force: false });
  assert.equal(first.status, "generating");
  await new Promise((r) => setTimeout(r, 40));

  assert.deepEqual(attempted, [primary.model, fallback.model]);
  const ready = await host.rpcHandlers.get_suggestion({ threadId: "thr_A", generate: false, force: false });
  assert.equal(ready.status, "ready");
  assert.equal(ready.suggestion.modelLabel, fallback.model);
  assert.deepEqual(await host.rpcHandlers.get_next_step_model(), primary);

  await host.dispose();
});

await test("stale Next Step dismissal cannot change a newer card", async () => {
  const host = createMockHost({ nextStepAuto: false });
  await pluginFactory(host.room);
  try {
    host.setWorkerPlan(async () => ({ output: JSON.stringify({done:false, prompt:"Initial suggestion"}) }));
    await host.rpcHandlers.get_suggestion({threadId:"thr_A", force:true});
    await new Promise(r => setTimeout(r, 30));
    const old = (await host.rpcHandlers.get_suggestion({threadId:"thr_A"})).suggestion;
    assert.ok(old);
    host.db.prepare("UPDATE suggestions SET updated_at = ?, prompt = ? WHERE thread_id = ?").run(old.updatedAt + 1, "New suggestion", "thr_A");
    assert.equal((await host.rpcHandlers.dismiss_suggestion({threadId:"thr_A",turnKey:old.turnKey,updatedAt:old.updatedAt,source:"next-step"})).ok, false);
    const row = host.db.prepare("SELECT turn_key, prompt, dismissed FROM suggestions WHERE thread_id = ?").get("thr_A");
    assert.equal(row.prompt, "New suggestion"); assert.equal(row.dismissed, 0);
    assert.equal((await host.rpcHandlers.dismiss_suggestion({threadId:"thr_A",turnKey:"old-turn",updatedAt:old.updatedAt,source:"next-step"})).ok, false);
    assert.equal(host.db.prepare("SELECT turn_key FROM suggestions WHERE thread_id = ?").get("thr_A").turn_key, old.turnKey);
  } finally { await host.dispose(); }
});

await test("dismissed Next Step restores from cache after reload without a model call", async () => {
  const host = createMockHost({ nextStepAuto: false });
  await pluginFactory(host.room);
  try {
    const threadId = "thr_A";
    host.setWorkerPlan(async () => ({
      output: JSON.stringify({ done: false, prompt: "Keep this suggestion", rationale: "Already generated." }),
    }));
    await host.rpcHandlers.get_suggestion({ threadId, force: true });
    await new Promise((resolve) => setTimeout(resolve, 35));
    const original = (await host.rpcHandlers.get_suggestion({ threadId })).suggestion;
    assert.ok(original);
    const revision = { turnKey: original.turnKey, updatedAt: original.updatedAt };
    await host.rpcHandlers.mark_suggestion_shown({ threadId, turnKey: original.turnKey });
    assert.equal((await host.rpcHandlers.dismiss_suggestion({ threadId, ...revision, source: "next-step" })).ok, true);
    const calls = host.sdkCalls.complete.length;

    await host.reload();
    await pluginFactory(host.room);
    const hidden = (await host.rpcHandlers.get_suggestion({ threadId, generate: false })).suggestion;
    assert.equal(hidden.dismissed, true);
    assert.equal(hidden.canRestore, true);

    const stale = await host.rpcHandlers.get_suggestion({ threadId, force: true, restore: { ...revision, updatedAt: revision.updatedAt - 1 } });
    assert.equal(stale.suggestion, null);
    const shown = await host.rpcHandlers.get_suggestion({ threadId, generate: false, restore: revision });
    assert.deepEqual(shown.suggestion, original);
    assert.equal((await host.rpcHandlers.get_thread_next_step_settings({ threadId })).enabledOverride, null);
    assert.equal((await host.rpcHandlers.get_suggestion({ threadId })).suggestion.dismissed, false);
    assert.equal(host.db.prepare("SELECT outcome FROM next_step_outcomes WHERE thread_id = ?").get(threadId).outcome, "pending");
    assert.equal(host.sdkCalls.complete.length, calls);

    assert.equal((await host.rpcHandlers.send_suggestion({ threadId, turnKey: original.turnKey, prompt: original.prompt })).ok, true);
    assert.equal((await host.rpcHandlers.get_suggestion({ threadId })).suggestion.canRestore, undefined);
    assert.equal((await host.rpcHandlers.get_suggestion({ threadId, restore: revision })).suggestion, null);
    assert.equal(host.sdkCalls.complete.length, calls);
  } finally { await host.dispose(); }
});

await test("Next Step retries configured fallbacks after provider service errors", async () => {
  const host = createMockHost({ nextStepAuto: false });
  await pluginFactory(host.room);
  try {
    await host.rpcHandlers.set_next_step_model({ providerId: "pi", model: "apple-fm/system" });
    await host.rpcHandlers.set_next_step_fallbacks([
      { providerId: "pi", model: "apple-fm/system" },
      { providerId: "codex", model: "gpt-6.2-sol" },
    ]);
    host.setCompletionPlan(async ({ model }) => {
      if (model === "airlock/pi:apple-fm:system") {
        throw Object.assign(
          new Error("Airlock inference failed with HTTP 500: The transcript exceeded the model's context size."),
          { code: "service_unavailable" },
        );
      }
      assert.equal(model, "airlock/gpt-6.2-sol");
      return { done: false, prompt: "Continue the work with a bounded transcript.", rationale: "", inferredGoal: "Continue the work", tldrOrigin: "", tldrNow: "Fallback succeeded" };
    });
    await host.rpcHandlers.get_suggestion({ threadId: "thr_A", force: true });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const { suggestion, status, error } = await host.rpcHandlers.get_suggestion({ threadId: "thr_A" });
    assert.equal(status, "ready", error ?? "");
    assert.equal(suggestion.modelLabel, "gpt-6.2-sol");
    assert.deepEqual(host.sdkCalls.complete.map(({ model }) => model), [
      "airlock/pi:apple-fm:system",
      "airlock/gpt-6.2-sol",
    ]);
    const usage = host.db.prepare("SELECT provider_id, model_id, used_fallback FROM model_usage_events WHERE feature='next-step'").get();
    assert.deepEqual({ ...usage }, { provider_id: "codex", model_id: "gpt-6.2-sol", used_fallback: 1 });
    assert.equal(host.sdkCalls.spawn.length, 0);
  } finally { await host.dispose(); }
});

await test("Next Step Random moves to the next provider after a model-specific HTTP 500", async () => {
  const host = createMockHost({ nextStepAuto: false });
  await pluginFactory(host.room);
  const originalRandom = Math.random;
  try {
    await host.rpcHandlers.set_next_step_model({ providerId: "random", model: "Random" });
    await host.rpcHandlers.set_next_step_fallbacks([
      { providerId: "pi", model: "apple-fm/system" },
      { providerId: "codex", model: "gpt-6.2-sol" },
    ]);
    Math.random = () => 0.99;
    host.setCompletionPlan(async ({ model }) => {
      if (model === "airlock/pi:apple-fm:system") {
        throw Object.assign(new Error("The session's transcript exceeded the model's context size."), { code: "service_unavailable" });
      }
      assert.equal(model, "airlock/gpt-6.2-sol");
      return { done: false, prompt: "Use the model that can handle this conversation.", rationale: "", inferredGoal: "Continue", tldrOrigin: "", tldrNow: "Working" };
    });
    try {
      await host.rpcHandlers.get_suggestion({ threadId: "thr_A", force: true });
      await new Promise((resolve) => setTimeout(resolve, 30));
      const ready = await host.rpcHandlers.get_suggestion({ threadId: "thr_A" });
      assert.equal(ready.status, "ready", ready.error ?? "");
      assert.equal(ready.suggestion.modelLabel, "gpt-6.2-sol");
      assert.equal(ready.suggestion.randomModel, true);
      assert.deepEqual(host.sdkCalls.complete.map(({ model }) => model), [
        "airlock/pi:apple-fm:system",
        "airlock/gpt-6.2-sol",
      ]);
    } finally { Math.random = originalRandom; }
  } finally {
    Math.random = originalRandom;
    await host.dispose();
  }
});

await test("Next Step skips an unauthenticated provider and can use a different provider fallback", async () => {
  const host = createMockHost({ nextStepAuto: false });
  await pluginFactory(host.room);
  try {
    await host.rpcHandlers.set_next_step_model({ providerId: "codex", model: "first-codex" });
    await host.rpcHandlers.set_next_step_fallbacks([
      { providerId: "codex", model: "second-codex" },
      { providerId: "pi", model: "apple-fm/system" },
    ]);
    host.setCompletionPlan(async ({ model }) => {
      if (model === "airlock/first-codex") {
        throw Object.assign(new Error("Sign in to Codex"), { code: "auth_required" });
      }
      assert.equal(model, "airlock/pi:apple-fm:system");
      return { done: false, prompt: "Use the available local model.", rationale: "", inferredGoal: "Continue", tldrOrigin: "", tldrNow: "Working" };
    });
    await host.rpcHandlers.get_suggestion({ threadId: "thr_A", force: true });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const ready = await host.rpcHandlers.get_suggestion({ threadId: "thr_A" });
    assert.equal(ready.status, "ready", ready.error ?? "");
    assert.equal(ready.suggestion.modelLabel, "apple-fm/system");
    assert.deepEqual(host.sdkCalls.complete.map(({ model }) => model), [
      "airlock/first-codex",
      "airlock/pi:apple-fm:system",
    ]);
  } finally { await host.dispose(); }
});

await test("Next Step includes modest chats in full and protects the latest user request under the cap", () => {
  const short = Array.from({ length: 18 }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant", text: `Short message ${i} with a useful fact.`,
  }));
  const full = formatNextStepTranscript(short);
  assert.equal(full.transcript.split("\n\n---\n\n").length, 18);
  for (const { text } of short) assert.ok(full.transcript.includes(text));
  assert.equal(full.includedUserTexts.size, 9);

  const request = { role: "user", text: "Keep the original deadline and verify the shipping step." };
  const crowded = formatNextStepTranscript([
    { role: "user", text: "Earlier request outside the message window." },
    request,
    ...Array.from({ length: 35 }, (_, i) => ({
      role: "assistant", text: `Begin update ${i} ${"detail ".repeat(1500)} End update ${i}`,
    })),
  ]);
  assert.ok(crowded.transcript.length <= 20_000);
  assert.ok(crowded.transcript.startsWith(`USER:\n${request.text}`));
  assert.ok(crowded.includedUserTexts.has(request.text));
  assert.doesNotMatch(crowded.transcript, /Earlier request outside/);
  assert.match(crowded.transcript, /Begin update 34/);
  assert.ok(crowded.transcript.endsWith("End update 34"));
  const manyShort = formatNextStepTranscript([...short, ...short, ...short]);
  assert.equal(manyShort.transcript.split("\n\n---\n\n").length, 24);
});

await test("Airlock Next Step sends only the bounded prompt and preserves cards through failures and model changes", async () => {
  const host = createMockHost({ nextStepAuto: false, customSteering: "Prefer one local verification step." });
  await pluginFactory(host.room);
  try {
    const threadId = "thr_A";
    const run = async () => {
      await host.rpcHandlers.get_suggestion({ threadId, force: true });
      await new Promise((resolve) => setTimeout(resolve, 25));
      return host.rpcHandlers.get_suggestion({ threadId });
    };
    host.timelines.set(threadId, [
      { kind: "conversation", role: "user", text: "Omitted earlier message", id: "old", sourceSeqEnd: 1 },
      ...Array.from({ length: 6 }, (_, i) => ({
        kind: "conversation", role: i % 2 ? "assistant" : "user",
        text: `Recent ${i} ${"x".repeat(i === 5 ? 10_000 : 6_000)} tail ${i}`, id: `r${i}`, sourceSeqEnd: i + 2,
      })),
      { kind: "tool", role: "assistant", text: "Omitted raw tool output", id: "tool", sourceSeqEnd: 8 },
    ]);
    host.room.sdk.threads.events.list = async () => Array.from({ length: 4 }, (_, i) => ({
      type: "client/turn/requested", data: { initiator: "user", input: [
        { type: "text", text: `Opening excerpt ${i} ${"y".repeat(1000)}` },
        { type: "localFile", path: "/fixture/omitted-attachment.txt" },
      ] },
    }));
    const timelineRead = host.room.sdk.threads.timeline;
    const timelineLimits = [];
    host.room.sdk.threads.timeline = async (args) => {
      timelineLimits.push(args.segmentLimit);
      return timelineRead(args);
    };
    const reply = { done: false, prompt: "Verify the generated suggestion.", rationale: "", inferredGoal: "", tldrOrigin: "", tldrNow: "" };
    host.setCompletionPlan(async () => reply);
    await host.rpcHandlers.set_next_step_model({ providerId: "codex", model: "sol", reasoningLevel: "medium" });
    const first = await run();
    assert.equal(first.suggestion.prompt, reply.prompt);
    assert.equal(first.suggestion.modelLabel, "sol");
    const [request] = host.sdkCalls.complete;
    assert.deepEqual(Object.keys(request).sort(), ["model", "outputSchema", "prompt", "reasoningEffort", "timeoutMs"]);
    assert.equal(request.model, "airlock/sol");
    assert.equal(request.reasoningEffort, "medium");
    assert.deepEqual(request.outputSchema.required, Object.keys(reply));
    assert.match(request.prompt, /Prefer one local verification step/);
    assert.doesNotMatch(request.prompt, /Omitted earlier message|Omitted raw tool output|omitted-attachment|Opening excerpt 3/);
    const recent = request.prompt.split("Recent conversation:\n")[1].split("\nIdentify the user")[0];
    assert.ok(recent.length <= 20_000);
    assert.match(recent, /USER:\nRecent 4/);
    assert.match(recent, /omitted \d+ chars/);
    const excerpts = recent.split("\n\n---\n\n").map((block) => block.slice(block.indexOf("\n") + 1));
    assert.ok(excerpts.slice(0, -1).every((block) => block.length <= 5_000));
    assert.ok(excerpts.at(-1).length > 4_200 && excerpts.at(-1).length <= 7_500);
    assert.deepEqual(timelineLimits, ["10", "40", "10"]);
    assert.equal((request.prompt.match(/\[Opening user request \d+\]/g) ?? []).length, 3);

    await host.rpcHandlers.set_thread_next_step_settings({ threadId, model: { providerId: "codex", model: "terra" } });
    await host.rpcHandlers.set_next_step_fallbacks([{ providerId: "grok", model: "ignored" }, { providerId: "codex", model: "luna" }]);
    assert.deepEqual((await host.rpcHandlers.get_suggestion({ threadId })).suggestion, first.suggestion);
    assert.equal(host.sdkCalls.complete.length, 1);

    host.setCompletionPlan(async () => { throw Object.assign(new Error("Sign in to Codex."), { code: "auth_required" }); });
    assert.deepEqual((await run()).suggestion, first.suggestion);
    assert.deepEqual(host.sdkCalls.complete.map((call) => call.model), ["airlock/sol", "airlock/terra"]);
    assert.ok(host.realtimeEvents.some(({ payload }) => payload?.status === "error" && /Airlock.*Sign in/.test(payload.error)));

    host.setCompletionPlan(async ({ model }) => model === "airlock/terra"
      ? { ...reply, prompt: "" }
      : { ...reply, done: true, prompt: "", rationale: "The work is complete." });
    const refreshed = await run();
    assert.equal(refreshed.suggestion.modelLabel, "luna");
    assert.equal(refreshed.suggestion.done, true);
    assert.deepEqual(host.sdkCalls.complete.map((call) => call.model), ["airlock/sol", "airlock/terra", "airlock/terra", "airlock/luna"]);
    assert.equal((await host.rpcHandlers.get_thread_next_step_settings({ threadId })).model.model, "terra");
    assert.equal(host.sdkCalls.spawn.length, 0);
  } finally {
    await host.dispose();
  }
});

await test("Random samples configured fallbacks, keeps real attribution, and stores the actual Next Step request", async () => {
  const random = { providerId: "random", model: "Random" };
  const terra = { providerId: "codex", model: "terra", reasoningLevel: "medium" };
  const sol = { providerId: "codex", model: "sol", reasoningLevel: "high" };
  const grok = { providerId: "acp-grok", model: "grok-4.7", reasoningLevel: "low" };
  const candidates = [terra, grok, sol, random];
  assert.deepEqual(buildCandidateModelChain(random, candidates, () => 0).map((m) => m.model), ["grok-4.7", "sol", "terra"]);
  assert.deepEqual(buildCandidateModelChain(random, candidates, () => 0.99).map((m) => m.model), ["terra", "grok-4.7", "sol"]);

  const host = createMockHost({ nextStepAuto: false });
  const originalRandom = Math.random;
  await pluginFactory(host.room);
  try {
    await host.rpcHandlers.set_next_step_fallbacks(candidates);
    await host.rpcHandlers.set_next_step_model(random);
    host.timelines.set("thr_A", Array.from({ length: 16 }, (_, i) => ({
      id: `msg-${i}`, kind: "conversation", role: i % 2 ? "assistant" : "user", text: `Conversation detail ${i} verified`, sourceSeqEnd: i + 1,
    })));
    host.setCompletionPlan(async () => ({ done: false, prompt: "Review the result.", rationale: "", inferredGoal: "", tldrOrigin: "", tldrNow: "" }));
    const generate = async () => {
      const starting = await host.rpcHandlers.get_suggestion({ threadId: "thr_A", force: true });
      assert.equal(starting.modelLabel, "Random");
      await new Promise((resolve) => setTimeout(resolve, 25));
      return (await host.rpcHandlers.get_suggestion({ threadId: "thr_A" })).suggestion;
    };
    Math.random = () => 0;
    const first = await generate();
    assert.equal(first.modelLabel, "grok-4.7");
    assert.equal(first.randomModel, true);
    assert.equal(host.sdkCalls.complete[0].model, "airlock/acp-grok:grok-4.7");
    assert.equal(host.sdkCalls.spawn.length, 0);
    const request = { threadId: first.threadId, turnKey: first.turnKey, updatedAt: first.updatedAt };
    const captured = (await host.rpcHandlers.get_suggestion_prompt(request)).prompt;
    assert.equal(captured, host.sdkCalls.complete[0].prompt);
    assert.match(captured, /Conversation detail 0 verified/);
    assert.match(captured, /Conversation detail 15 verified/);
    assert.doesNotMatch(JSON.stringify(first), /Conversation detail/);
    await host.reload();
    await pluginFactory(host.room);
    assert.equal((await host.rpcHandlers.get_suggestion_prompt(request)).prompt, captured);
    assert.deepEqual((await host.rpcHandlers.get_suggestion({ threadId: "thr_A", generate: true })).suggestion, first);
    assert.equal(host.sdkCalls.complete.length, 1);

    Math.random = () => 0.99;
    const second = await generate();
    assert.equal(second.modelLabel, "terra");
    assert.equal((await host.rpcHandlers.get_suggestion_prompt(request)).prompt, null);
    const latestRequest = { ...request, updatedAt: second.updatedAt };
    assert.equal((await host.rpcHandlers.get_suggestion_prompt(latestRequest)).prompt, host.sdkCalls.complete[1].prompt);
    await host.rpcHandlers.send_suggestion({ threadId: second.threadId, turnKey: second.turnKey, prompt: second.prompt });

    // Cards generated before prompt capture have no exact text to offer.
    host.db.prepare("UPDATE suggestions SET request_prompt = NULL WHERE thread_id = ?").run("thr_A");
    assert.equal((await host.rpcHandlers.get_suggestion_prompt(latestRequest)).prompt, null);

    await host.rpcHandlers.set_enhancer_fallbacks(candidates);
    await host.rpcHandlers.set_enhancer_model(random);
    host.setCompletionPlan(async () => ({ changed: true, enhanced: "Verify the input and report the result.", summary: "Checked." }));
    const input = { threadId: "thr_B", draft: "verify input and then report" };
    const enhanced = await host.rpcHandlers.enhance_draft(input);
    assert.equal(enhanced.modelLabel, "terra");
    assert.equal(enhanced.randomModel, true);
    assert.deepEqual(await host.rpcHandlers.enhance_draft(input), enhanced);
    assert.equal(host.sdkCalls.spawn.length, 0);
    await host.rpcHandlers.record_enhance_outcome({ usageEventId: enhanced.usageEventId, submittedText: enhanced.enhanced, accepted: true });

    const earlier = Date.now() - 25 * 60 * 60 * 1000;
    host.db.prepare("UPDATE model_usage_events SET created_at = ? WHERE model_label = 'grok-4.7'").run(earlier);
    const week = await host.rpcHandlers.get_next_step_stats({ days: 7 });
    const day = await host.rpcHandlers.get_next_step_stats({ days: 1 });
    assert.equal(week.modelUsage.nextStep.totalRuns, 2);
    assert.equal(day.windowDays, 1);
    assert.deepEqual(day.modelUsage.nextStep.models.map((m) => m.modelLabel), ["terra"]);
    assert.equal(day.byModel[0].modelLabel, "terra");
    assert.equal(day.byModel[0].acceptanceRatePct, 100);
    assert.equal(day.enhanceByModel[0].modelLabel, "terra");
    assert.equal(day.enhanceByModel[0].acceptanceRatePct, 100);
  } finally {
    Math.random = originalRandom;
    await host.dispose();
  }
});

await test("Next Step Random attempts the entire configured list over Airlock and attributes the successful model", async () => {
  const host = createMockHost({ nextStepAuto: false });
  const originalRandom = Math.random;
  await pluginFactory(host.room);
  try {
    await host.rpcHandlers.set_next_step_model({ providerId: "random", model: "Random" });
    await host.rpcHandlers.set_next_step_fallbacks([
      { providerId: "codex", model: "first" },
      { providerId: "pi", model: "unsupported/example" },
      { providerId: "acp-grok", model: "grok-4.7" },
      { providerId: "acp-antigravity", model: "gemini-4-neon" },
      { providerId: "acp-antigravity", model: "gemini-4-hydrogen" },
    ]);
    Math.random = () => 0.99;
    host.setCompletionPlan(async ({ model }) => {
      if (model === "airlock/first") throw Object.assign(new Error("Sign in to Codex"), { code: "auth_required" });
      if (model === "airlock/acp-grok:grok-4.7") throw Object.assign(new Error("Rate limited"), { code: "rate_limited" });
      if (model === "airlock/acp-antigravity:gemini-4-neon") throw Object.assign(new Error("Model is not available on this Antigravity account: gemini-4-neon."), { code: "request_failed" });
      assert.equal(model, "airlock/acp-antigravity:gemini-4-hydrogen");
      return { done: false, prompt: "Verify the generated suggestion.", rationale: "", inferredGoal: "", tldrOrigin: "", tldrNow: "" };
    });
    await host.rpcHandlers.get_suggestion({ threadId: "thr_A", force: true });
    await new Promise((resolve) => setTimeout(resolve, 25));
    const { suggestion } = await host.rpcHandlers.get_suggestion({ threadId: "thr_A" });
    assert.equal(suggestion.modelLabel, "gemini-4-hydrogen");
    assert.equal(suggestion.randomModel, true);
    assert.deepEqual(host.sdkCalls.complete.map(({ model }) => model), [
      "airlock/first", "airlock/acp-grok:grok-4.7", "airlock/acp-antigravity:gemini-4-neon", "airlock/acp-antigravity:gemini-4-hydrogen",
    ]);
    assert.equal(host.sdkCalls.spawn.length, 0);
    const usage = host.db.prepare("SELECT provider_id, model_id, used_fallback FROM model_usage_events").get();
    assert.deepEqual({ ...usage }, { provider_id: "acp-antigravity", model_id: "gemini-4-hydrogen", used_fallback: 1 });
  } finally {
    Math.random = originalRandom;
    await host.dispose();
  }
});

await test("Next Step Random reports the attempted model error ahead of skipped cooldowns", async () => {
  const host = createMockHost({ nextStepAuto: false });
  await pluginFactory(host.room);
  try {
    const codex = { providerId: "codex", model: "gpt-6.2-sol" };
    const gemini = { providerId: "acp-antigravity", model: "gemini-4-neon" };
    await host.rpcHandlers.set_next_step_model(gemini);
    await host.rpcHandlers.set_next_step_fallbacks([]);
    host.setCompletionPlan(async () => {
      throw Object.assign(new Error("Quota reached. Resets in 48h."), { code: "rate_limited" });
    });
    await host.rpcHandlers.get_suggestion({ threadId: "thr_A", force: true });
    await new Promise((resolve) => setTimeout(resolve, 25));

    await host.rpcHandlers.set_next_step_model({ providerId: "random", model: "Random" });
    await host.rpcHandlers.set_next_step_fallbacks([codex, gemini]);
    host.setCompletionPlan(async () => {
      throw Object.assign(new Error("The model returned no result."), { code: "service_unavailable" });
    });
    await host.rpcHandlers.get_suggestion({ threadId: "thr_B", force: true });
    await new Promise((resolve) => setTimeout(resolve, 25));
    const result = await host.rpcHandlers.get_suggestion({ threadId: "thr_B", generate: false });
    assert.equal(result.status, "error");
    assert.match(result.error, /Last error \(gpt-6\.2-sol\): .*The model returned no result/);
    assert.deepEqual(
      host.sdkCalls.complete.map((c) => c.model),
      ["airlock/acp-antigravity:gemini-4-neon", "airlock/gpt-6.2-sol", "codex/gpt-6.2-sol"],
    );
  } finally {
    await host.dispose();
  }
});

await test("Selected Gemini uses Airlock and is credited in both feature stats", async () => {
  const host = createMockHost({ nextStepAuto: false });
  await pluginFactory(host.room);
  try {
    const gemini = { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "xhigh" };
    const seenEfforts = [];
    host.setCompletionPlan(async ({ model, reasoningEffort, outputSchema }) => {
      assert.equal(model, "airlock/acp-antigravity:gemini-4-neon");
      seenEfforts.push(reasoningEffort);
      return outputSchema.properties.enhanced
        ? { changed: true, enhanced: "Review the result carefully.", summary: "Clarified." }
        : { done: false, prompt: "Review the result.", rationale: "", inferredGoal: "Review", tldrOrigin: "", tldrNow: "" };
    });
    await host.rpcHandlers.set_next_step_model(gemini);
    await host.rpcHandlers.get_suggestion({ threadId: "thr_A", force: true });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal((await host.rpcHandlers.get_suggestion({ threadId: "thr_A" })).suggestion.modelLabel, gemini.model);
    await host.rpcHandlers.set_enhancer_model(gemini);
    const result = await host.rpcHandlers.enhance_draft({ threadId: "thr_B", draft: "Review result please" });
    assert.equal(result.modelLabel, gemini.model);
    assert.deepEqual(seenEfforts, ["xhigh", "xhigh"]);
    const stats = await host.rpcHandlers.get_next_step_stats({ days: null });
    assert.equal(stats.modelUsage.nextStep.models[0].modelLabel, gemini.model);
    assert.equal(stats.modelUsage.enhancer.models[0].modelLabel, gemini.model);
  } finally {
    await host.dispose();
  }
});

await test("Apple Pi runs both features through Airlock with separate schemas", async () => {
  const host = createMockHost({ nextStepAuto: false });
  await pluginFactory(host.room);
  try {
    host.setCompletionPlan(async ({ model, outputSchema }) => {
      assert.equal(model, "airlock/pi:apple-fm:system");
      return outputSchema.properties.enhanced
        ? { changed: true, enhanced: "Review the result carefully.", summary: "Clarified." }
        : { done: false, prompt: "Review the result.", rationale: "", inferredGoal: "Review", tldrOrigin: "", tldrNow: "" };
    });
    const apple = { providerId: "pi", model: "apple-fm/system" };
    await host.rpcHandlers.set_next_step_model(apple);
    await host.rpcHandlers.get_suggestion({ threadId: "thr_A", force: true });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal((await host.rpcHandlers.get_suggestion({ threadId: "thr_A" })).suggestion.modelLabel, apple.model);
    await host.rpcHandlers.set_enhancer_model(apple);
    const result = await host.rpcHandlers.enhance_draft({ threadId: "thr_B", draft: "Review result please" });
    assert.equal(result.modelLabel, apple.model);
    assert.equal(result.enhanced, "Review the result carefully.");
    assert.equal(host.sdkCalls.spawn.length, 0);
    assert.equal(host.sdkCalls.complete.length, 2);
  } finally {
    await host.dispose();
  }
});

await test("Next Step Random selects Pi CodeBurst through Airlock and records the actual model", async () => {
  const host = createMockHost({ nextStepAuto: false });
  await pluginFactory(host.room);
  try {
    await host.rpcHandlers.set_next_step_model({ providerId: "random", model: "Random" });
    await host.rpcHandlers.set_next_step_fallbacks([{ providerId: "pi", model: "codeburst/free" }]);
    host.setCompletionPlan(async ({ model }) => {
      assert.equal(model, "airlock/pi:codeburst:free");
      return { done: false, prompt: "Test basic arithmetic and edge cases.", rationale: "Verify the calculator.", inferredGoal: "Test the calculator", tldrOrigin: "Built", tldrNow: "Untested" };
    });
    await host.rpcHandlers.get_suggestion({ threadId: "thr_A", force: true });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal((await host.rpcHandlers.get_suggestion({ threadId: "thr_A" })).suggestion.modelLabel, "codeburst/free");
    assert.equal(host.sdkCalls.spawn.length, 0);
    const usage = host.db.prepare("SELECT provider_id, model_id FROM model_usage_events WHERE feature='next-step'").get();
    assert.deepEqual({ ...usage }, { provider_id: "pi", model_id: "codeburst/free" });
  } finally {
    await host.dispose();
  }
});

await test("Enhance Random selects Pi CodeBurst through Airlock and records the actual model", async () => {
  const host = createMockHost({ nextStepAuto: false });
  await pluginFactory(host.room);
  try {
    await host.rpcHandlers.set_enhancer_model({ providerId: "random", model: "Random" });
    await host.rpcHandlers.set_enhancer_fallbacks([{ providerId: "pi", model: "codeburst/free" }]);
    host.setCompletionPlan(async ({ model, outputSchema }) => {
      assert.equal(model, "airlock/pi:codeburst:free");
      assert.equal(outputSchema.properties.changed.type, "boolean");
      return { changed: true, enhanced: "Please test my calculator.", summary: "Clarified." };
    });
    const result = await host.rpcHandlers.enhance_draft({ threadId: "thr_A", draft: "test my calculator", force: true });
    assert.equal(result.status, "ready");
    assert.equal(result.modelLabel, "codeburst/free");
    assert.equal(host.sdkCalls.spawn.length, 0);
    const usage = host.db.prepare("SELECT provider_id, model_id FROM model_usage_events WHERE feature='enhancer'").get();
    assert.deepEqual({ ...usage }, { provider_id: "pi", model_id: "codeburst/free" });
  } finally {
    await host.dispose();
  }
});

await test("Venice reasoning levels reach Airlock for Next Step and Enhance", async () => {
  const host = createMockHost({ nextStepAuto: false });
  await pluginFactory(host.room);
  try {
    const next = { providerId: "pi", model: "venice-direct/example", reasoningLevel: "none" };
    const enhance = { ...next, reasoningLevel: "max" };
    await host.rpcHandlers.set_next_step_model(next);
    await host.rpcHandlers.set_enhancer_model(enhance);
    host.setCompletionPlan(async ({ reasoningEffort, outputSchema }) => {
      if (outputSchema.properties.enhanced) {
        assert.equal(reasoningEffort, "xhigh");
        return { changed: true, enhanced: "Review the result carefully.", summary: "Clarified." };
      }
      assert.equal(reasoningEffort, "none");
      return { done: false, prompt: "Review the result.", rationale: "", inferredGoal: "Review", tldrOrigin: "", tldrNow: "" };
    });
    await host.rpcHandlers.get_suggestion({ threadId: "thr_A", force: true });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal((await host.rpcHandlers.get_suggestion({ threadId: "thr_A" })).suggestion.modelLabel, next.model);
    assert.equal((await host.rpcHandlers.enhance_draft({ threadId: "thr_B", draft: "Review result please" })).status, "ready");
    assert.equal(host.sdkCalls.complete.length, 2);
  } finally { await host.dispose(); }
});

await test("Venice High reaches completion as high", async () => {
  const host = createMockHost({ nextStepAuto: false }); await pluginFactory(host.room);
  try {
    await host.rpcHandlers.set_enhancer_model({providerId:"pi", model:"venice-direct/example", reasoningLevel:"high"});
    host.setCompletionPlan(async ({reasoningEffort}) => {
      assert.equal(reasoningEffort, "high");
      return {changed:true, enhanced:"Clearer wording", summary:"Clarified"};
    });
    assert.equal((await host.rpcHandlers.enhance_draft({threadId:"thr_A",draft:"Make this clear"})).status,"ready");
  } finally { await host.dispose(); }
});

await test("get_enhance_state tracks in-flight & completed enhances per thread without leaking across threads", async () => {
  const host = createMockHost();
  await pluginFactory(host.room);

  host.setWorkerPlan(async (opts) => {
    const isA = opts.prompt.includes("draft for thread A");
    return {
      delayMs: isA ? 60 : 10,
      output: JSON.stringify({
        changed: true,
        enhanced: isA ? "Enhanced A result" : "Enhanced B result",
        summary: isA ? "Summary A" : "Summary B",
      }),
    };
  });

  const draftA = "draft for thread A with bugs";
  const draftB = "draft for thread B with typos";

  const pA = host.rpcHandlers.enhance_draft({
    draft: draftA,
    threadId: "thr_A",
    force: false,
    variant: "full",
    requestId: "thr_A:r1",
  });
  await new Promise((r) => setTimeout(r, 15));

  // While A is still running, A reports generating and B reports idle (no leakage!)
  const stateAInFlight = await host.rpcHandlers.get_enhance_state({ threadId: "thr_A", draft: draftA });
  assert.equal(stateAInFlight.status, "generating");
  const stateBIdle = await host.rpcHandlers.get_enhance_state({ threadId: "thr_B", draft: draftB });
  assert.equal(stateBIdle.status, "idle");

  // Run enhance on thread B while A is still running
  const resB = await host.rpcHandlers.enhance_draft({
    draft: draftB,
    threadId: "thr_B",
    force: false,
    variant: "full",
    requestId: "thr_B:r1",
  });
  assert.equal(resB.enhanced, "Enhanced B result");

  // Wait for A to finish
  const resA = await pA;
  assert.equal(resA.enhanced, "Enhanced A result");

  // Returning to A retrieves A's completed result; B still has B's; different draft on A returns idle
  const stateADone = await host.rpcHandlers.get_enhance_state({ threadId: "thr_A", draft: draftA });
  assert.equal(stateADone.status, "ready");
  assert.equal(stateADone.result.enhanced, "Enhanced A result");

  const stateBDone = await host.rpcHandlers.get_enhance_state({ threadId: "thr_B", draft: draftB });
  assert.equal(stateBDone.status, "ready");
  assert.equal(stateBDone.result.enhanced, "Enhanced B result");

  const stateAWrongDraft = await host.rpcHandlers.get_enhance_state({ threadId: "thr_A", draft: "other draft" });
  assert.equal(stateAWrongDraft.status, "idle");

  await host.rpcHandlers.dismiss_enhance_state({ threadId: "thr_A", draft: draftA });
  const stateAAfterDismiss = await host.rpcHandlers.get_enhance_state({ threadId: "thr_A", draft: draftA });
  assert.equal(stateAAfterDismiss.status, "idle");

  await host.dispose();
});

await test("Built dist/app.js and sources satisfy Send, inline Edit+Undo, no Synthesize, and thread-scoped enhance", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "package.json"), "utf8"));
  assert.ok(pkg.version);

  const appSrc = fs.readFileSync(path.join(PLUGIN_DIR, "app.tsx"), "utf8");
  const serverSrc = fs.readFileSync(path.join(PLUGIN_DIR, "server.ts"), "utf8");
  const appBundle = fs.readFileSync(path.join(PLUGIN_DIR, "dist/app.js"), "utf8");

  assert.ok(!appSrc.includes("Synthesize"), "Synthesize remained in app.tsx");
  assert.ok(!appSrc.includes("Replace & Send"), "Replace & Send remained in app.tsx");
  assert.ok(!serverSrc.includes("synthesize_draft"), "synthesize_draft remained in server.ts");

  assert.ok(!appBundle.includes("Synthesize"), "Synthesize remained in dist/app.js");
  assert.ok(!appBundle.includes("Replace & Send"), "Replace & Send remained in dist/app.js");
  assert.ok(appBundle.includes("Undo"), "Undo button missing from dist/app.js");
  assert.ok(appBundle.includes("Fallback chain (optional)"), "Fallback chain settings missing from dist/app.js");
  assert.ok(appBundle.includes("get_enhance_state"), "get_enhance_state missing from dist/app.js");
  assert.ok(appBundle.includes("set_enhancer_fallbacks"), "set_enhancer_fallbacks missing from dist/app.js");
  assert.ok(appBundle.includes("set_next_step_fallbacks"), "set_next_step_fallbacks missing from dist/app.js");
});

console.log(`\nALL ${passed} TESTS PASSED`);

await test("verification status never becomes a prompt, while legitimate JSON mentions survive", () => {
  for (const status of ["⚠ Verification Required", "**Verification Required**", "Verification required\nVerify your account.", "⚠️ Account verification required"]) {
    assert.equal(serverMod.isVerificationRequired(status), true);
    assert.equal(serverMod.parseAdvisorJson(status), null);
    assert.equal(serverMod.parseEnhancerJson(status), null);
    assert.equal(serverMod.parseEnhancerJson(status, {allowPlainFallback: false}), null);
  }
  const real = "Fix the Verification Required error in the login UI.";
  assert.equal(serverMod.isVerificationRequired(real), false);
  assert.equal(serverMod.parseEnhancerJson(JSON.stringify({changed: true, enhanced: real})).enhanced, real);
});

await test("provider verification becomes an error in full/quick enhancement and Next Step; workers are cleaned", async () => {
  const host = createMockHost();
  await pluginFactory(host.room);
  host.setWorkerPlan(async () => ({output: "⚠ Verification Required"}));
  for (const variant of ["full", "quick"]) {
    const out = await host.rpcHandlers.enhance_draft({draft: "fix the grey save button", projectId: "proj_A", variant, force: true});
    assert.equal(out.status, "error");
    assert.equal(out.enhanced, "");
    assert.match(out.error, /verification required.*choose another provider/i);
  }
  await host.rpcHandlers.get_suggestion({threadId: "thr_A", generate: true});
  await new Promise(r => setTimeout(r, 30));
  const out = await host.rpcHandlers.get_suggestion({threadId: "thr_A"});
  assert.equal(out.status, "error");
  assert.equal(out.suggestion, null);
  assert.match(out.error, /verification required/i);
  assert.equal(host.sdkCalls.send.length, 0);
  assert.equal(host.sdkCalls.complete.length, 3);
  assert.equal(host.sdkCalls.spawn.length, 0);
  await host.dispose();
});

await test("verification advances configured fallbacks without changing either primary", async () => {
  const host = createMockHost();
  await pluginFactory(host.room);
  const primary = {providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "low"};
  const fallback = {providerId: "codex", model: "gpt-6.1-terra"};
  await host.rpcHandlers.set_enhancer_model(primary);
  await host.rpcHandlers.set_next_step_model(primary);
  await host.rpcHandlers.set_enhancer_fallbacks([fallback]);
  await host.rpcHandlers.set_next_step_fallbacks([fallback]);
  host.setWorkerPlan(async opts => ({output: opts.providerId === primary.providerId ? "⚠ Verification Required" : JSON.stringify({changed: true, enhanced: "Fix and test the save button.", done: false, prompt: "Run the save button tests.", rationale: "Verify the requested button fix."})}));
  const out = await host.rpcHandlers.enhance_draft({draft: "fix grey button", projectId: "proj_A", force: true});
  assert.equal(out.status, "ready");
  assert.equal(out.usedFallback, true);
  assert.equal(out.modelLabel, fallback.model);
  await host.rpcHandlers.get_suggestion({threadId: "thr_A", generate: true});
  await new Promise(r => setTimeout(r, 30));
  const step = await host.rpcHandlers.get_suggestion({threadId: "thr_A"});
  assert.equal(step.status, "ready");
  assert.equal(step.modelLabel, fallback.model);
  assert.deepEqual(await host.rpcHandlers.get_enhancer_model(), primary);
  assert.deepEqual(await host.rpcHandlers.get_next_step_model(), primary);
  assert.equal(host.sdkCalls.spawn.length, host.sdkCalls.delete.length);
  await host.dispose();
});

await test("Next Step setting exposes defaults, routes custom instructions, rejects stale sends, resets blank", async () => {
  const host = createMockHost();
  await pluginFactory(host.room);
  assert.equal(host.room.settingDescriptors.nextStepPrompt, undefined);
  assert.equal(host.room.settingDescriptors.enhancerFullPrompt, undefined);
  assert.equal(host.room.settingDescriptors.enhancerQuickPrompt, undefined);
  assert.equal(host.room.settingDescriptors.customSteering, undefined);
  assert.equal(
    serverMod.rpcContract.set_advanced_prompts.input.safeParse({ nextStepPrompt: "x".repeat(8001) }).success,
    false,
  );
  const loadedPrompts = await host.rpcHandlers.get_advanced_prompts();
  assert.equal(loadedPrompts.nextStepPrompt, "");
  assert.equal(loadedPrompts.defaults.nextStepPrompt, serverMod.DEFAULT_NEXT_STEP_PROMPT);

  host.setWorkerPlan(async () => ({output: JSON.stringify({done: false, prompt: "Run tests.", rationale: "Verify the change before proceeding."})}));
  async function suggest() {
    await host.rpcHandlers.get_suggestion({threadId: "thr_A", generate: true});
    await new Promise(r => setTimeout(r, 30));
    const out = await host.rpcHandlers.get_suggestion({threadId: "thr_A"});
    assert.equal(out.status, "ready");
    return out.suggestion;
  }
  const initial = await suggest();
  assert.ok(host.sdkCalls.complete.at(-1).prompt.includes(loadedPrompts.defaults.nextStepPrompt));
  await host.rpcHandlers.set_advanced_prompts({nextStepPrompt: "CUSTOM: focus on the next local verification step."});
  const staleSend = await host.rpcHandlers.send_suggestion({threadId: "thr_A", turnKey: initial.turnKey, prompt: initial.prompt});
  assert.equal(staleSend.status, "stale");
  assert.equal(host.sdkCalls.send.length, 0);
  await suggest();
  const prompt = host.sdkCalls.complete.at(-1).prompt;
  assert.ok(prompt.startsWith("CUSTOM:"));
  assert.ok(!prompt.includes(loadedPrompts.defaults.nextStepPrompt));
  assert.ok(prompt.includes("Do NOT call any tools"));
  assert.ok(prompt.includes("Reply with ONLY a valid JSON object"));
  await host.rpcHandlers.set_advanced_prompts({nextStepPrompt: "   "});
  await suggest();
  assert.ok(host.sdkCalls.complete.at(-1).prompt.includes(loadedPrompts.defaults.nextStepPrompt));
  await host.dispose();
});
console.log(`ALL ${passed} TESTS PASSED (v0.1.24)`);

await test("quota status triggers fallback in both features while valid JSON may discuss quota", async () => {
  const status = "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 3h52m47s.";
  assert.equal(serverMod.parseEnhancerJson(status), null);
  assert.equal(serverMod.parseAdvisorJson(status), null);
  assert.equal(serverMod.parseEnhancerJson(JSON.stringify({changed:true, enhanced:"Investigate quota reached errors", summary:"Clarify"})).enhanced, "Investigate quota reached errors");
  const host = createMockHost(); await pluginFactory(host.room);
  const primary = {providerId:"acp-antigravity", model:"primary", reasoningLevel:null};
  const fallback = {providerId:"codex", model:"fallback"};
  for (const feature of ["enhancer", "next_step"]) {
    await host.rpcHandlers[`set_${feature}_model`](primary);
    await host.rpcHandlers[`set_${feature}_fallbacks`]([fallback]);
  }
  host.setWorkerPlan(async opts => ({ output: opts.providerId === primary.providerId ? status : JSON.stringify({changed:true, enhanced:"Improved draft", summary:"Improved", done:false, prompt:"Verify the result", rationale:"Check"}) }));
  const result = await host.rpcHandlers.enhance_draft({draft:"raw draft", threadId:"thr_A"});
  assert.equal(result.enhanced, "Improved draft"); assert.equal(result.usedFallback, true);
  await host.rpcHandlers.get_suggestion({threadId:"thr_A", generate:true});
  await new Promise(r => setTimeout(r, 40));
  const next = await host.rpcHandlers.get_suggestion({threadId:"thr_A"});
  assert.equal(next.suggestion.prompt, "Verify the result");
  assert.deepEqual(await host.rpcHandlers.get_enhancer_model(), primary);
  await host.dispose();
});

await test("host model swap marks the result as fallback without showing the settings model", async () => {
  const { enhanceModelHeader, enhanceModelLine } = await import("../lib/enhance-header.ts");
  const host = createMockHost();
  await pluginFactory(host.room);
  await host.rpcHandlers.set_enhancer_model({ providerId: "codex", model: "gpt-6.1-terra" });
  host.setWorkerPlan(async () => ({
    output: JSON.stringify({ changed: true, enhanced: "Use the model that actually ran.", summary: "Swapped" }),
    model: "grok-4.7",
    modelFallback: { model: "grok-4.7" },
  }));
  const out = await host.rpcHandlers.enhance_draft({ draft: "raw draft", threadId: "thr_A" });
  assert.equal(out.usedFallback, false);
  assert.equal(out.modelLabel, "gpt-6.1-terra");
  assert.equal(host.sdkCalls.spawn.length, 0);
  const header = enhanceModelHeader(true);
  assert.equal(header.showSettingsPicker, false);
  assert.equal(header.showGeneratedModel, true);
  assert.equal(enhanceModelLine("grok-4.7 (fallback)", true), "grok-4.7 (fallback)");
  await host.dispose();
});

await test("a model usage limit does not block a same-provider fallback", async () => {
  const host = createMockHost();
  await pluginFactory(host.room);
  await host.rpcHandlers.set_enhancer_model({ providerId: "codex", model: "gpt-6.1-terra" });
  await host.rpcHandlers.set_enhancer_fallbacks([{ providerId: "codex", model: "gpt-6-luna" }]);
  host.setWorkerPlan(async (opts) => {
    if (opts.model === "gpt-6.1-terra") return { waitError: "You've hit your usage limit for gpt-6.1-terra." };
    return { output: JSON.stringify({ changed: true, enhanced: "Luna wrote this.", summary: "Fallback" }) };
  });
  const out = await host.rpcHandlers.enhance_draft({ draft: "raw draft", threadId: "thr_A" });
  assert.equal(out.status, "ready");
  assert.equal(out.enhanced, "Luna wrote this.");
  assert.equal(out.usedFallback, true);
  assert.equal(host.sdkCalls.spawn.length, 0);
  assert.deepEqual(host.sdkCalls.complete.map((call) => call.model), ["airlock/gpt-6.1-terra", "airlock/gpt-6-luna"]);
  await host.dispose();
});

await test("reselecting a model clears quota cooldowns and explicit refresh uses the new model", async () => {
  const host = createMockHost();
  await pluginFactory(host.room);
  try {
    const primary = { providerId: "codex", model: "gpt-6.1-terra", reasoningLevel: "medium" };
    await host.rpcHandlers.set_next_step_model(primary);
    await host.rpcHandlers.set_next_step_fallbacks([{ providerId: "codex", model: "gpt-6-luna" }]);
    host.setWorkerPlan(async opts => opts.model === primary.model
      ? { delayMs: 1, waitError: "Usage limit. Try again at 8:00 PM", output: "" }
      : { delayMs: 1, output: JSON.stringify({ done: false, prompt: "Old fallback draft" }) });
    await host.rpcHandlers.get_suggestion({ threadId: "thr_A", generate: true });
    await new Promise(r => setTimeout(r, 50));
    assert.equal((await host.rpcHandlers.get_suggestion({ threadId: "thr_A" })).suggestion.modelLabel, "gpt-6-luna");
    assert.ok(host.db.prepare("SELECT * FROM quota_cooldowns").all().length);

    const limitedPlan = async opts => opts.model === primary.model
      ? { delayMs: 1, waitError: "Usage limit. Try again at 8:00 PM", output: "" }
      : { delayMs: 1, output: JSON.stringify({ done: false, prompt: "Old fallback draft" }) };
    host.setWorkerPlan(limitedPlan);
    const beforeRetry = host.sdkCalls.complete.length;
    await host.rpcHandlers.get_suggestion({ threadId: "thr_A", generate: true, force: true });
    await new Promise(r => setTimeout(r, 50));
    assert.equal(host.sdkCalls.complete[beforeRetry].model, `airlock/${primary.model}`);

    host.setWorkerPlan(async () => ({ delayMs: 1, output: JSON.stringify({ done: false, prompt: "Selected model draft" }) }));
    await host.rpcHandlers.set_next_step_model(primary);
    assert.equal(host.db.prepare("SELECT * FROM quota_cooldowns").all().length, 0);
    assert.equal((await host.rpcHandlers.get_suggestion({ threadId: "thr_A", generate: true })).suggestion.prompt, "Old fallback draft");
    await host.rpcHandlers.get_suggestion({ threadId: "thr_A", force: true });
    await new Promise(r => setTimeout(r, 30));
    const ready = await host.rpcHandlers.get_suggestion({ threadId: "thr_A" });
    assert.equal(ready.suggestion.modelLabel, primary.model);
    assert.equal(ready.suggestion.prompt, "Selected model draft");

    host.setWorkerPlan(async () => ({ delayMs: 60, output: JSON.stringify({ done: false, prompt: "In-flight draft" }) }));
    await host.rpcHandlers.get_suggestion({ threadId: "thr_A", force: true });
    await new Promise(r => setTimeout(r, 15));
    const beforeChange = host.sdkCalls.complete.length;
    await host.rpcHandlers.set_next_step_model({ ...primary, reasoningLevel: "high" });
    await new Promise(r => setTimeout(r, 80));
    assert.equal(host.sdkCalls.complete.length, beforeChange);
    assert.equal((await host.rpcHandlers.get_suggestion({ threadId: "thr_A", generate: true })).suggestion.prompt, "In-flight draft");
    host.setWorkerPlan(async () => ({ delayMs: 1, output: JSON.stringify({ done: false, prompt: "New model draft" }) }));
    await host.rpcHandlers.get_suggestion({ threadId: "thr_A", force: true });
    await new Promise(r => setTimeout(r, 30));
    assert.equal((await host.rpcHandlers.get_suggestion({ threadId: "thr_A" })).suggestion.prompt, "New model draft");
    assert.equal(host.sdkCalls.complete.at(-1).reasoningEffort, "high");
  } finally {
    await host.dispose();
  }
});

await test("background Next Step survives delayed timeline projection without opening a thread", async () => {
  const host = createMockHost();
  const timeline = host.room.sdk.threads.timeline;
  let reads = 0;
  host.room.sdk.threads.timeline = async input => {
    const result = await timeline(input);
    if (input.threadId === "thr_A" && reads++ === 0) return { rows: result.rows.slice(0, 1) };
    return result;
  };
  await pluginFactory(host.room);
  host.setWorkerPlan(async () => ({ delayMs: 1, output: JSON.stringify({ done: false, prompt: "Ready in background" }) }));
  try {
    host.emit("thread.idle", { thread: { id: "thr_A", visibility: "visible" } });
    await new Promise(r => setTimeout(r, 400));
    assert.equal(host.sdkCalls.complete.length, 1);
    const ready = await host.rpcHandlers.get_suggestion({ threadId: "thr_A", generate: false });
    assert.equal(ready.suggestion.prompt, "Ready in background");
    host.emit("thread.idle", { thread: { id: "thr_A", visibility: "visible" } });
    await new Promise(r => setTimeout(r, 40));
    assert.equal(host.sdkCalls.complete.length, 1);
  } finally { await host.dispose(); }
});

await test("unchanged Next Step survives days idle, reload, reopen, CLI and send without regeneration", async () => {
  const host = createMockHost();
  let cli;
  host.room.cli.register = definition => { cli = definition; };
  await pluginFactory(host.room);
  host.setWorkerPlan(async () => ({ delayMs: 1, output: JSON.stringify({ done: false, prompt: "Keep the same draft" }) }));
  try {
    assert.equal(host.room.settingDescriptors.nextStepTtlMinutes, undefined);
    host.emit("thread.idle", { thread: { id: "thr_A", visibility: "visible" } });
    await new Promise(r => setTimeout(r, 40));
    const oldTimestamp = Date.now() - 7 * 24 * 60 * 60_000;
    host.db.prepare("UPDATE suggestions SET updated_at = ? WHERE thread_id = ?")
      .run(oldTimestamp, "thr_A");
    await host.reload();
    await pluginFactory(host.room);
    await new Promise(r => setTimeout(r, 40));
    const ready = await host.rpcHandlers.get_suggestion({ threadId: "thr_A", generate: true });
    assert.equal(ready.status, "ready");
    assert.equal(ready.suggestion.updatedAt, oldTimestamp);
    assert.equal(host.sdkCalls.complete.length, 1, "reopening does not restart an unchanged suggestion");
    const result = await cli.commands.suggest.run({ positionals: { threadId: "thr_A" }, options: { json: true } });
    assert.equal(JSON.parse(result.stdout).updatedAt, oldTimestamp);
    assert.equal(host.sdkCalls.complete.length, 1, "CLI reuses the same old result");
    const sent = await host.rpcHandlers.send_suggestion({ threadId: "thr_A", turnKey: ready.suggestion.turnKey, prompt: ready.suggestion.prompt });
    assert.equal(sent.ok, true, "age alone must never reject a send");
    assert.equal(host.sdkCalls.send.length, 1);
  } finally { await host.dispose(); }
});

await test("new conversation context rejects the old draft and regenerates in background", async () => {
  const host = createMockHost();
  const originalTimeline = host.room.sdk.threads.timeline;
  let newerReply = false;
  host.room.sdk.threads.timeline = async input => {
    const timeline = await originalTimeline(input);
    if (newerReply && input.threadId === "thr_A") return {
      rows: [...timeline.rows,
        { id: "a3", kind: "conversation", role: "user", text: "Changed request", sourceSeqEnd: 3 },
        { id: "a4", kind: "conversation", role: "assistant", text: "New reply", sourceSeqEnd: 4 }], maxSeq: 4,
    };
    return timeline;
  };
  await pluginFactory(host.room);
  host.setWorkerPlan(async () => ({ delayMs: 1, output: JSON.stringify({ done: false, prompt: newerReply ? "Updated draft" : "Original draft" }) }));
  try {
    host.emit("thread.idle", { thread: { id: "thr_A", visibility: "visible" } });
    await new Promise(r => setTimeout(r, 40));
    const old = (await host.rpcHandlers.get_suggestion({ threadId: "thr_A" })).suggestion;
    newerReply = true;
    const rejected = await host.rpcHandlers.send_suggestion({ threadId: "thr_A", turnKey: old.turnKey, prompt: old.prompt });
    assert.equal(rejected.status, "stale");
    assert.equal(host.sdkCalls.send.length, 0);
    host.emit("thread.idle", { thread: { id: "thr_A", visibility: "visible" } });
    await new Promise(r => setTimeout(r, 40));
    const ready = await host.rpcHandlers.get_suggestion({ threadId: "thr_A", generate: false });
    assert.equal(ready.status, "ready");
    assert.equal(ready.suggestion.prompt, "Updated draft");
    assert.notEqual(ready.suggestion.turnKey, old.turnKey);
    assert.equal(host.sdkCalls.complete.length, 2);
  } finally { await host.dispose(); }
});

await test("thread Enhance models inherit, isolate, reset, and cancel stale work", async () => {
  const host = createMockHost({ nextStepAuto: false });
  host.setWorkerPlan(async ({ model }) => ({
    delayMs: model === "slow-model" ? 150 : 2,
    output: JSON.stringify({ changed: true, enhanced: `Improved by ${model}`, summary: "Clarified." }),
  }));
  await pluginFactory(host.room);
  try {
    const global = { providerId: "codex", model: "global-model", reasoningLevel: null };
    const local = { providerId: "codex", model: "thread-model", reasoningLevel: null };
    await host.rpcHandlers.set_enhancer_model(global);
    assert.equal((await host.rpcHandlers.get_thread_enhancer_model({ threadId: "thr_A" })).model.model, "global-model");
    await host.rpcHandlers.set_thread_enhancer_model({ threadId: "thr_A", model: local });
    assert.equal((await host.rpcHandlers.get_thread_enhancer_model({ threadId: "thr_A" })).model.model, "thread-model");
    assert.equal((await host.rpcHandlers.get_thread_enhancer_model({ threadId: "thr_B" })).model.model, "global-model");
    const a = await host.rpcHandlers.enhance_draft({ threadId: "thr_A", draft: "Improve this first draft", force: true });
    const b = await host.rpcHandlers.enhance_draft({ threadId: "thr_B", draft: "Improve this second draft", force: true });
    assert.equal(a.modelLabel, "thread-model");
    assert.equal(b.modelLabel, "global-model");
    assert.equal((await host.rpcHandlers.get_enhance_state({ threadId: "thr_A", draft: "Improve this first draft" })).result.modelLabel, "thread-model");
    await host.rpcHandlers.set_enhancer_model({ ...global, model: "new-global" });
    assert.equal((await host.rpcHandlers.get_thread_enhancer_model({ threadId: "thr_A" })).model.model, "thread-model");
    assert.equal((await host.rpcHandlers.get_thread_enhancer_model({ threadId: "thr_B" })).model.model, "new-global");
    await host.rpcHandlers.set_thread_enhancer_model({ threadId: "thr_A", model: { ...local, model: "slow-model" } });
    const pending = host.rpcHandlers.enhance_draft({ threadId: "thr_A", draft: "A slow draft to improve", force: true, requestId: "slow-a" });
    await new Promise((resolve) => setTimeout(resolve, 25));
    await host.rpcHandlers.set_thread_enhancer_model({ threadId: "thr_A", model: null });
    assert.equal((await pending).status, "cancelled");
    assert.equal((await host.rpcHandlers.get_thread_enhancer_model({ threadId: "thr_A" })).model.model, "new-global");
    assert.equal((await host.rpcHandlers.get_enhance_state({ threadId: "thr_A", draft: "A slow draft to improve" })).status, "idle");
    assert.equal((await host.rpcHandlers.enhance_draft({ threadId: "thr_A", draft: "A slow draft to improve", force: true })).modelLabel, "new-global");
  } finally { await host.dispose(); }
});

await test("local-only Enhance preserves legacy overrides and blocks cloud fallback for full and quick requests", async () => {
  const host = createMockHost({ nextStepAuto: false });
  const threadId = "thr_A";
  const apple = { providerId: "pi", model: "apple-fm/system" };
  const cloud = { providerId: "codex", model: "cloud-test" };
  const appleRoute = "airlock/pi:apple-fm:system";
  host.kv.set(`enhancer-thread-model:${threadId}`, apple);
  await pluginFactory(host.room);
  try {
    await host.rpcHandlers.set_enhancer_model(cloud);
    await host.rpcHandlers.set_enhancer_fallbacks([
      cloud,
      { providerId: "pi", model: "venice-direct/deepseek-flash" },
      { providerId: "pi", model: "codeburst/free" },
    ]);
    const draft = "Improve this fixture.";
    host.setCompletionPlan(async ({ model }) => {
      if (model === appleRoute) {
        throw Object.assign(new Error("Apple FM is unavailable."), { code: "unsupported_provider" });
      }
      return { changed: true, enhanced: "Cached cloud rewrite.", summary: "Clarified." };
    });

    // Existing overrides continue to work and local-only has to opt in.
    const legacy = await host.rpcHandlers.get_thread_enhancer_model({ threadId });
    assert.equal(legacy.localOnly, false);
    assert.deepEqual(legacy.modelOverride, apple);
    assert.equal((await host.rpcHandlers.enhance_draft({ threadId, draft })).modelLabel, cloud.model);
    const prefs = await host.rpcHandlers.set_thread_enhancer_model({ threadId, localOnly: true });
    assert.equal(prefs.localOnly, true);
    assert.deepEqual(prefs.modelOverride, apple);
    assert.equal((await host.rpcHandlers.get_enhance_state({ threadId, draft })).status, "idle");

    for (const variant of ["full", "quick"]) {
      host.sdkCalls.complete.length = 0;
      const result = await host.rpcHandlers.enhance_draft({ threadId, draft, variant });
      assert.equal(result.status, "error");
      assert.match(result.error, /Local-only Enhance failed.*Apple FM is unavailable/);
      assert.deepEqual(host.sdkCalls.complete.map(({ model }) => model), [appleRoute]);
    }
    assert.equal(host.sdkCalls.spawn.length, 0);
    assert.equal(host.sdkCalls.send.length, 0);

    const reset = await host.rpcHandlers.set_thread_enhancer_model({ threadId, model: null });
    assert.equal(reset.localOnly, true);
    assert.equal(reset.modelOverride, null);
    assert.equal(reset.model.model, cloud.model);
    await host.reload();
    await pluginFactory(host.room);
    assert.equal((await host.rpcHandlers.get_thread_enhancer_model({ threadId })).localOnly, true);
    host.sdkCalls.complete.length = 0;
    const noLocal = await host.rpcHandlers.enhance_draft({ threadId, draft });
    assert.equal(noLocal.status, "error");
    assert.match(noLocal.error, /Local-only Enhance needs Apple FM/);
    assert.equal(host.sdkCalls.complete.length, 0);
    assert.equal((await host.rpcHandlers.enhance_draft({ threadId: "thr_B", draft })).modelLabel, cloud.model);
    await host.rpcHandlers.set_thread_enhancer_model({ threadId, localOnly: false });
    assert.equal((await host.rpcHandlers.enhance_draft({ threadId, draft })).modelLabel, cloud.model);
  } finally { await host.dispose(); }
});

await test("side chat inherits local-only across child creation and respects explicit child choice", async () => {
  const host = createMockHost({ nextStepAuto: false });
  await pluginFactory(host.room);
  try {
    const parentThreadId = "thr_A", threadId = "thr_B";
    const apple = { providerId: "pi", model: "apple-fm/system" };
    const cloud = { providerId: "codex", model: "cloud-test" };
    await host.rpcHandlers.set_enhancer_model(cloud);
    await host.rpcHandlers.set_enhancer_fallbacks([apple, cloud]);
    await host.rpcHandlers.set_thread_enhancer_model({ threadId: parentThreadId, localOnly: true });
    assert.equal((await host.rpcHandlers.get_thread_enhancer_model({ threadId, parentThreadId })).localOnly, true);
    await host.rpcHandlers.set_thread_enhancer_model({ threadId, parentThreadId, model: cloud });
    assert.equal((await host.rpcHandlers.get_thread_enhancer_model({ threadId, parentThreadId })).localOnly, true);
    host.setCompletionPlan(async ({model}) => { if (model.includes("apple-fm")) throw new Error("Apple unavailable"); throw new Error("Cloud must not run"); });
    const result = await host.rpcHandlers.enhance_draft({ threadId, parentThreadId, draft: "Improve this draft" });
    assert.equal(result.status, "error");
    assert.deepEqual(host.sdkCalls.complete.map(x => x.model), ["airlock/pi:apple-fm:system"]);
    assert.equal(host.sdkCalls.spawn.length, 0);
    await host.rpcHandlers.set_thread_enhancer_model({ threadId, parentThreadId, localOnly: false });
    assert.equal((await host.rpcHandlers.get_thread_enhancer_model({ threadId, parentThreadId })).localOnly, false);
    await host.reload(); await pluginFactory(host.room);
    assert.equal((await host.rpcHandlers.get_thread_enhancer_model({ threadId, parentThreadId })).localOnly, false);
  } finally { await host.dispose(); }
});

await test("local-only Random samples only Apple FM and fails closed without it", async () => {
  const host = createMockHost({ nextStepAuto: false });
  const threadId = "thr_A";
  const apple = { providerId: "pi", model: "apple-fm/system" };
  const cloud = { providerId: "pi", model: "venice-direct/deepseek-flash" };
  await pluginFactory(host.room);
  try {
    await host.rpcHandlers.set_thread_enhancer_model({
      threadId, model: { providerId: "random", model: "Random" }, localOnly: true,
    });
    await host.rpcHandlers.set_enhancer_fallbacks([cloud, apple]);
    const draft = "Make this clearer.";
    const result = await host.rpcHandlers.enhance_draft({ threadId, draft });
    assert.equal(result.status, "ready");
    assert.equal(result.randomModel, true);
    assert.equal(result.modelLabel, apple.model);
    assert.deepEqual(host.sdkCalls.complete.map(({ model }) => model), ["airlock/pi:apple-fm:system"]);
    await host.rpcHandlers.set_enhancer_fallbacks([cloud, { providerId: "pi", model: "ollama/smollm:135m" }]);
    const unavailable = await host.rpcHandlers.enhance_draft({ threadId, draft });
    assert.equal(unavailable.status, "error");
    assert.match(unavailable.error, /Local-only Enhance needs Apple FM/);
    assert.equal(host.sdkCalls.complete.length, 1);
    assert.equal(host.sdkCalls.spawn.length, 0);
  } finally { await host.dispose(); }
});

await test("enabling local-only cancels Enhance before a pending context read can dispatch cloud completion", async () => {
  const host = createMockHost({ nextStepAuto: false });
  const threadId = "thr_A";
  const originalGet = host.room.sdk.threads.get;
  const secondReadStarted = Promise.withResolvers();
  const releaseRead = Promise.withResolvers();
  let reads = 0;
  host.room.sdk.threads.get = async (args) => {
    if (args.threadId === threadId && ++reads === 2) {
      secondReadStarted.resolve();
      await releaseRead.promise;
    }
    return originalGet(args);
  };
  await pluginFactory(host.room);
  try {
    await host.rpcHandlers.set_enhancer_model({ providerId: "codex", model: "cloud-test" });
    const pending = host.rpcHandlers.enhance_draft({ threadId, draft: "Improve this draft." });
    await secondReadStarted.promise;
    await host.rpcHandlers.set_thread_enhancer_model({ threadId, localOnly: true });
    releaseRead.resolve();
    assert.equal((await pending).status, "cancelled");
    assert.equal(host.sdkCalls.complete.length, 0);
    assert.equal(host.sdkCalls.spawn.length, 0);
  } finally { await host.dispose(); }
});

await test("Enhance model picker is available from the existing button", () => {
  const source = fs.readFileSync(path.join(PLUGIN_DIR, "app.tsx"), "utf8");
  const action = source.slice(source.indexOf("function EnhanceActionButton()"), source.indexOf("type ThreadBrief ="));
  assert.match(action, /onContextMenu=/);
  assert.match(action, /event\.key === "F10"/);
  assert.match(action, /event\.pointerType !== "touch"/);
  assert.match(action, /suppressClickUntil/);
  assert.match(action, /if \(!trimmed\) return/);
  assert.match(action, /Use global default/);
  assert.match(action, /<PrimaryModelPicker/);
  assert.match(action, /Keep Enhance on this Mac/);
  assert.match(action, /localOnly: draftLocalOnly/);
  assert.doesNotMatch(action, /onSaved=\{\(\) => setPickerOpen\(false\)\}/);
  assert.match(action, /isNestedModelPickerTarget/);
  assert.match(action, />Done</);
  const appSource = fs.readFileSync(path.join(PLUGIN_DIR, "app.tsx"), "utf8");
  assert.match(appSource, /function preferHighEffortOnModelPick/);
  assert.match(appSource, /if \(!level \|\| level === "low"\) return \{ \.\.\.next, reasoningLevel: "high" \}/);
});

await test("disabled Next Step can be re-enabled, runs, and persists across reload", async () => {
  const host = createMockHost({nextStepAuto:false}); await pluginFactory(host.room);
  try {
    const threadId = "thr_A";
    await host.rpcHandlers.set_thread_next_step_settings({threadId, enabled:false});
    assert.equal((await host.rpcHandlers.get_thread_next_step_settings({threadId})).enabled, false);
    assert.equal((await host.rpcHandlers.get_suggestion({threadId, force:true})).status, "disabled");

    // Both the popup checkbox and its explicit enable action use this same persisted RPC.
    const enabled = await host.rpcHandlers.set_thread_next_step_settings({threadId, enabled:true});
    assert.equal(enabled.enabled, true);
    assert.equal(enabled.enabledOverride, true);
    host.setCompletionPlan(async () => ({done:false,prompt:"Continue after re-enabling",rationale:"Ready",inferredGoal:"Continue",tldrOrigin:"",tldrNow:""}));
    await host.rpcHandlers.get_suggestion({threadId, force:true});
    await new Promise(r => setTimeout(r, 35));
    const ready = await host.rpcHandlers.get_suggestion({threadId});
    assert.equal(ready.status,"ready");
    assert.equal(ready.suggestion.prompt,"Continue after re-enabling");
    assert.equal((await host.rpcHandlers.get_thread_next_step_settings({threadId})).enabled,true);

    await host.reload(); await pluginFactory(host.room);
    const restored = await host.rpcHandlers.get_thread_next_step_settings({threadId});
    assert.equal(restored.enabled,true);
    assert.equal(restored.enabledOverride,true);
  } finally { await host.dispose(); }
});

await test("thread model and on/off overrides isolate, inherit, cancel, and reset", async () => {
  const host = createMockHost();
  await pluginFactory(host.room);
  host.setWorkerPlan(async opts => ({ delayMs: 1, output: JSON.stringify({ done: false, prompt: `Use ${opts.model}` }) }));
  try {
    const original = await host.rpcHandlers.get_next_step_model();
    const override = { providerId: "codex", model: "gpt-6.1-terra", reasoningLevel: "high" };
    const before = host.sdkCalls.complete.length;
    await host.rpcHandlers.set_thread_next_step_settings({ threadId: "thr_A", model: override });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(host.sdkCalls.complete.length, before);
    await host.rpcHandlers.get_suggestion({ threadId: "thr_A", force: true });
    await new Promise(r => setTimeout(r, 40));
    assert.deepEqual((await host.rpcHandlers.get_thread_next_step_settings({ threadId: "thr_A" })).model, override);
    assert.deepEqual((await host.rpcHandlers.get_thread_next_step_settings({ threadId: "thr_B" })).model, original);
    assert.equal((await host.rpcHandlers.get_suggestion({ threadId: "thr_A" })).suggestion.modelLabel, override.model);

    await host.rpcHandlers.set_next_step_model({ providerId: "codex", model: "gpt-6-luna" });
    assert.deepEqual((await host.rpcHandlers.get_thread_next_step_settings({ threadId: "thr_A" })).model, override);
    assert.equal((await host.rpcHandlers.get_thread_next_step_settings({ threadId: "thr_B" })).model.model, "gpt-6-luna");

    host.setWorkerPlan(async () => ({ delayMs: 100, output: JSON.stringify({ done: false, prompt: "Obsolete" }) }));
    await host.rpcHandlers.get_suggestion({ threadId: "thr_A", force: true });
    await new Promise(r => setTimeout(r, 15));
    await host.rpcHandlers.set_thread_next_step_settings({ threadId: "thr_A", enabled: false });
    await new Promise(r => setTimeout(r, 120));
    assert.equal((await host.rpcHandlers.get_suggestion({ threadId: "thr_A", force: true })).status, "disabled");
    assert.equal(host.db.prepare("SELECT * FROM suggestions WHERE thread_id = 'thr_A'").get(), undefined);
    assert.equal(host.sdkCalls.spawn.length, 0);
    assert.equal((await host.rpcHandlers.get_thread_next_step_settings({ threadId: "thr_B" })).enabled, true);

    host.setSettings({ nextStepEnabled: false });
    await host.rpcHandlers.set_thread_next_step_settings({ threadId: "thr_A", enabled: true });
    assert.equal((await host.rpcHandlers.get_thread_next_step_settings({ threadId: "thr_A" })).enabled, true);
    assert.equal((await host.rpcHandlers.get_thread_next_step_settings({ threadId: "thr_B" })).enabled, false);
    const reset = await host.rpcHandlers.set_thread_next_step_settings({ threadId: "thr_A", model: null, enabled: null });
    assert.equal(reset.enabled, false);
    assert.equal(reset.model.model, "gpt-6-luna");
    assert.equal(reset.modelOverride, null);
    assert.equal(reset.enabledOverride, null);

    // Per-thread TLDR override isolates per thread, preserves Next Step suggestions, and resets to global
    host.setWorkerPlan(async () => ({ delayMs: 1, output: JSON.stringify({ done: false, prompt: "Ready" }) }));
    await host.rpcHandlers.set_thread_next_step_settings({ threadId: "thr_A", enabled: true });
    await new Promise(r => setTimeout(r, 40));
    assert.equal((await host.rpcHandlers.get_suggestion({ threadId: "thr_A", generate: false })).status, "ready");
    const spawnBeforeBrief = host.sdkCalls.complete.length;
    const briefOff = await host.rpcHandlers.set_thread_next_step_settings({ threadId: "thr_A", briefEnabled: false });
    assert.equal(briefOff.briefEnabled, false);
    assert.equal(briefOff.briefEnabledOverride, false);
    assert.equal(host.sdkCalls.complete.length, spawnBeforeBrief, "toggling TLDR off must not restart Next Step");
    assert.equal((await host.rpcHandlers.get_suggestion({ threadId: "thr_A", generate: false })).status, "ready");
    assert.equal((await host.rpcHandlers.get_thread_next_step_settings({ threadId: "thr_B" })).briefEnabled, true);
    assert.equal((await host.rpcHandlers.get_thread_next_step_settings({ threadId: "thr_B" })).briefEnabledOverride, null);

    // Re-enable per thread, then reset to global default and follow global setting
    const briefOn = await host.rpcHandlers.set_thread_next_step_settings({ threadId: "thr_A", briefEnabled: true });
    assert.equal(briefOn.briefEnabled, true);
    assert.equal(briefOn.briefEnabledOverride, true);
    host.setSettings({ threadBriefEnabled: false });
    assert.equal((await host.rpcHandlers.get_thread_next_step_settings({ threadId: "thr_A" })).briefEnabled, true);
    assert.equal((await host.rpcHandlers.get_thread_next_step_settings({ threadId: "thr_B" })).briefEnabled, false);
    const briefReset = await host.rpcHandlers.set_thread_next_step_settings({ threadId: "thr_A", briefEnabled: null });
    assert.equal(briefReset.briefEnabled, false);
    assert.equal(briefReset.briefEnabledOverride, null);
  } finally { await host.dispose(); }
});

await test("global model and fallback saves preserve known idle caches and only manual refresh uses the new model", async () => {
  const host = createMockHost();
  await pluginFactory(host.room);
  host.setWorkerPlan(async opts => ({ delayMs: 1, output: JSON.stringify({ done: false, prompt: `Use ${opts.model}` }) }));
  try {
    for (const id of ["thr_A", "thr_B"]) host.emit("thread.idle", { thread: { id, visibility: "visible" } });
    await new Promise(r => setTimeout(r, 40));
    assert.equal(host.sdkCalls.complete.length, 2);
    const beforeA = (await host.rpcHandlers.get_suggestion({ threadId: "thr_A" })).suggestion;
    const beforeB = (await host.rpcHandlers.get_suggestion({ threadId: "thr_B" })).suggestion;
    host.db.prepare("UPDATE suggestions SET config_hash = 'aaff001122334455' WHERE thread_id = 'thr_B'").run();
    await host.rpcHandlers.set_next_step_model({ providerId: "codex", model: "gpt-6-luna" });
    await host.rpcHandlers.set_next_step_fallbacks([{ providerId: "acp-antigravity", model: "gemini-4-hydrogen" }]);
    await new Promise(r => setTimeout(r, 40));
    assert.equal(host.sdkCalls.complete.length, 2);
    assert.deepEqual((await host.rpcHandlers.get_suggestion({ threadId: "thr_A", generate: true })).suggestion, beforeA);
    assert.deepEqual((await host.rpcHandlers.get_suggestion({ threadId: "thr_B", generate: true })).suggestion, beforeB);

    const cli = await host.cliCommands.suggest.run({ positionals: { threadId: "thr_A" }, options: { json: true } });
    assert.deepEqual(JSON.parse(cli.stdout), beforeA);
    await host.reload();
    await pluginFactory(host.room);
    await new Promise(r => setTimeout(r, 40));
    assert.equal(host.sdkCalls.complete.length, 2);
    const sent = await host.rpcHandlers.send_suggestion({ threadId: "thr_B", turnKey: beforeB.turnKey, prompt: beforeB.prompt });
    assert.equal(sent.ok, true, "a cached card is sendable after changing model preferences");
    await host.rpcHandlers.get_suggestion({ threadId: "thr_A", force: true });
    await new Promise(r => setTimeout(r, 40));
    assert.equal(host.sdkCalls.complete.length, 3);
    assert.equal((await host.rpcHandlers.get_suggestion({ threadId: "thr_A" })).suggestion.modelLabel, "gpt-6-luna");

    // Instruction changes still invalidate prompts. Disable the other thread to isolate this check.
    await host.rpcHandlers.set_thread_next_step_settings({ threadId: "thr_B", enabled: false });
    host.setSettings({ customSteering: "Keep answers short." });
    await new Promise(r => setTimeout(r, 40));
    assert.equal(host.sdkCalls.complete.length, 4);
    assert.equal((await host.rpcHandlers.get_suggestion({ threadId: "thr_A", generate: false })).status, "ready");

    // If there is no cached card, reload can still resume a known eligible thread.
    host.db.prepare("DELETE FROM suggestions WHERE thread_id = 'thr_A'").run();
    await host.reload();
    await pluginFactory(host.room);
    await new Promise(r => setTimeout(r, 40));
    assert.equal(host.sdkCalls.complete.length, 5);
    assert.equal((await host.rpcHandlers.get_suggestion({ threadId: "thr_A", generate: false })).status, "ready");
  } finally { await host.dispose(); }
});

await test("deleted threads are removed from Next Step scheduling and caches", async () => {
  const host = createMockHost({ nextStepAuto: false }); await pluginFactory(host.room);
  try {
    host.emit("thread.idle", {thread:{id:"thr_A",visibility:"visible"}});
    host.db.prepare("INSERT INTO thread_briefs (thread_id, source_seq, origin, now_text, updated_at) VALUES (?,0,'','',0)").run("thr_A");
    host.emit("thread.deleted", {thread:{id:"thr_A"}});
    for (const table of ["next_step_known_threads", "suggestions", "thread_briefs"]) {
      assert.equal(host.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE thread_id = ?`).get("thr_A").n, 0);
    }
    await new Promise(r => setTimeout(r, 50));
    assert.equal(host.db.prepare("SELECT count(*) AS n FROM next_step_known_threads WHERE thread_id = ?").get("thr_A").n, 0);
  } finally { await host.dispose(); }
});

await test("startup recent-idle sweep builds Next Step for idle threads missing from suggestions", async () => {
  const host = createMockHost();
  host.room.sdk.threads.list = async () => [
    { id: "thr_B", status: "idle", visibility: "visible", updatedAt: Date.now() - 10_000 },
  ];
  host.setWorkerPlan(async () => ({ delayMs: 1, output: JSON.stringify({ done: false, prompt: "Swept in background" }) }));
  await pluginFactory(host.room);
  try {
    assert.equal((await host.rpcHandlers.get_suggestion({ threadId: "thr_B", generate: false })).status, "idle");
    await new Promise(r => setTimeout(r, 1650));
    const ready = await host.rpcHandlers.get_suggestion({ threadId: "thr_B", generate: false });
    assert.equal(ready.status, "ready");
    assert.equal(ready.suggestion.prompt, "Swept in background");
  } finally { await host.dispose(); }
});

await test("Enhance and Deep Think stay on tool-free completion and never spawn workers", async () => {
  const host = createMockHost(); await pluginFactory(host.room);
  await host.rpcHandlers.set_enhancer_model({providerId:"pi", model:"full-only"});
  await host.rpcHandlers.set_enhancer_fallbacks([{providerId:"codex", model:"safe"}]);
  host.setWorkerPlan(async () => ({output:JSON.stringify({changed:true,enhanced:"Tool free",summary:"Done"})}));
  const a = await host.rpcHandlers.enhance_draft({draft:"project A draft", threadId:"thr_A"});
  assert.equal(a.status, "ready");
  assert.equal(a.enhanced, "Tool free");
  const b = await host.rpcHandlers.enhance_draft({draft:"new project draft", projectId:"proj_new", variant:"quick"});
  assert.equal(b.status, "ready");
  const missing = await host.rpcHandlers.enhance_draft({draft:"missing project draft"});
  assert.equal(missing.status, "ready");
  assert.equal(host.sdkCalls.spawn.length, 0);
  assert.ok(host.sdkCalls.complete.length >= 3);
  assert.ok(host.sdkCalls.complete.every((call) => String(call.model).startsWith("airlock/")));

  host.room.sdk.threads.conversationOutline = async () => ({
    items: [{ id: "a1", role: "user", preview: "Help with A" }],
    maxSeq: 2,
  });
  host.setWorkerPlan(async () => ({output:JSON.stringify({
    currentObjective:"Check it", status:"active", sourceId:"a1", quote:"Help with A", confidence:"high",
  })}));
  const ready = Promise.withResolvers();
  const publish = host.room.realtime.publish;
  host.room.realtime.publish = (topic, value) => {
    publish(topic, value);
    if (value?.status === "ready" || value?.status === "error") ready.resolve(value);
  };
  await host.rpcHandlers.start_deep_think({ threadId: "thr_A" });
  await ready.promise;
  assert.equal(host.sdkCalls.spawn.length, 0);
  assert.ok(host.sdkCalls.complete.some((call) => call.outputSchema.properties.currentObjective));
  await host.dispose();
});

await test("instruction changes invalidate ready and in-flight enhancements", async () => {
  const host = createMockHost(); await pluginFactory(host.room);
  const draft = "draft to enhance";
  const first = await host.rpcHandlers.enhance_draft({threadId:"thr_A",draft});
  assert.equal(first.status,"ready");
  host.setSettings({enhancerFullPrompt:"New full instructions"});
  assert.equal((await host.rpcHandlers.get_enhance_state({threadId:"thr_A",draft})).status,"idle");
  host.setWorkerPlan(async () => ({delayMs:80,output:JSON.stringify({changed:true,enhanced:"old response",summary:"old"})}));
  const pending = host.rpcHandlers.enhance_draft({threadId:"thr_A",draft,force:true});
  await new Promise(r=>setTimeout(r,15));
  host.setSettings({enhancerQuickPrompt:"New quick instructions"});
  assert.equal((await pending).status,"cancelled");
  assert.equal((await host.rpcHandlers.get_enhance_state({threadId:"thr_A",draft})).status,"idle");
  assert.ok(host.realtimeEvents.some(e=>e.payload.status==="invalidated"));
  await host.dispose();
});

await test("quick recovery attaches to the original job, does not spawn or send, and supports cancellation", async () => {
  const host = createMockHost(); await pluginFactory(host.room);
  host.setWorkerPlan(async () => ({delayMs:70,output:JSON.stringify({changed:true,enhanced:"quick result",summary:"done"})}));
  const draft="quick draft";
  const original=host.rpcHandlers.enhance_draft({threadId:"thr_A",draft,variant:"quick",requestId:"original"});
  await new Promise(r=>setTimeout(r,15));
  const state=await host.rpcHandlers.get_enhance_state({threadId:"thr_A",draft});
  assert.equal(state.status,"generating"); assert.equal(state.variant,"quick");
  const resumed=host.rpcHandlers.resume_enhance({threadId:"thr_A",draft,requestId:"resume"});
  const [first,second]=await Promise.all([original,resumed]);
  assert.equal(first.enhanced,"quick result"); assert.deepEqual(second,first);
  assert.equal(host.sdkCalls.spawn.length,0); assert.equal(host.sdkCalls.send.length,0);
  assert.equal((await host.rpcHandlers.get_enhance_state({threadId:"thr_A",draft})).result.enhanced,"quick result");
  const other = host.rpcHandlers.enhance_draft({threadId:"thr_A",draft:"cancel this job",variant:"quick",requestId:"original2"});
  await new Promise(r=>setTimeout(r,15));
  const reattached = host.rpcHandlers.resume_enhance({threadId:"thr_A",draft:"cancel this job",requestId:"resume2"});
  await new Promise(r=>setTimeout(r,5));
  assert.equal((await host.rpcHandlers.cancel_enhance({requestId:"resume2"})).cancelled,true);
  assert.equal((await reattached).status,"cancelled");
  assert.equal((await other).status,"cancelled");
  assert.equal((await host.rpcHandlers.get_enhance_state({threadId:"thr_A",draft:"cancel this job"})).status,"idle");
  await host.dispose();
});
await test("frontend reconnect uses resume rather than starting a full enhancement", () => {
  const source = fs.readFileSync(path.join(PLUGIN_DIR, "app.tsx"), "utf8");
  const section = source.slice(source.indexOf('} else if (state.status === "generating")'), source.indexOf('// Reconcile durable Next Step state'));
  assert.match(section, /rpc\.call\("resume_enhance"/);
  assert.doesNotMatch(section, /rpc\.call\("enhance_draft"/);
  assert.match(section, /andSendGen: prev\.andSendGen \+ 1/);
  assert.match(section, /!opts\?\.forceCheck/);
});
await test("Deep Think handles active, completed, and unclear goals without fake clarification prompts", async () => {
  const host = createMockHost();
  const current = "I want Deep Think to understand my current intent.";
  const old = "Make the author name visible.";
  const items = [
    { role: "user", id: "first", preview: old },
    ...Array.from({ length: 250 }, (_, i) => ({ role: "user", id: String(i), preview: "Older topic ".repeat(50) })),
    { role: "user", id: "correction", preview: "The card proposed changing the author name." },
    { role: "assistant", id: "reply", preview: "The author is already visible." },
    { role: "user", id: "dot", preview: "." },
    { role: "assistant", id: "final_reply", preview: "Checked the current state." },
  ];
  const rows = items.slice(-4).map((item, idx) => ({
    ...item,
    kind: "conversation",
    sourceSeqEnd: 297 + idx,
    text: item.id === "correction" ? item.preview + " " + current : item.preview,
  }));
  host.room.sdk.threads.conversationOutline = async () => ({ items, maxSeq: 300 });
  host.room.sdk.threads.timeline = async () => ({ rows, maxSeq: 300 });
  await pluginFactory(host.room);
  try {
    for (const scenario of ["accepted", "completed-stage1", "completed-stage4", "rejected", "invented quote"]) {
      const accepted = scenario === "accepted";
      const completedStage1 = scenario === "completed-stage1";
      const completedStage4 = scenario === "completed-stage4";
      const outputs = completedStage1
        ? [
            {
              currentObjective: current,
              status: "completed",
              completionNote: "Intent inference fix is already applied and tested.",
              sourceId: "correction",
              quote: current,
              confidence: "high",
            },
          ]
        : scenario === "invented quote"
          ? [
              {
                currentObjective: old,
                status: "active",
                sourceId: "first",
                quote: "Missing user quote",
                confidence: "high",
              },
              {
                currentObjective: old,
                status: "active",
                sourceId: "first",
                quote: "Still missing user quote",
                confidence: "high",
              },
            ]
          : [
              {
                currentObjective: accepted || completedStage4 ? current : old,
                status: "active",
                sourceId: accepted || completedStage4 ? "correction" : "first",
                quote: accepted || completedStage4 ? current : old,
                confidence: "high",
              },
              { options: [{ prompt: "Test goal inference." }] },
              {
                pick: 0,
                aligned: scenario !== "rejected",
                done: completedStage4,
                gap: completedStage4
                  ? "The requested intent fix is already complete."
                  : scenario === "rejected"
                    ? "Proposed goal revived an already-completed author task."
                    : "",
                clarify: false,
              },
              { done: false, prompt: "Test goal inference.", rationale: "Check the reported error." },
              { accept: true, quote: "", mismatch: "" },
            ];
      const calls = [];
      host.setWorkerPlan(async ({ prompt }) => {
        calls.push(prompt);
        return { output: JSON.stringify(outputs.shift()) };
      });
      const ready = Promise.withResolvers();
      host.room.realtime.publish = (_topic, value) => {
        if (value.status === "ready" || value.status === "error") ready.resolve(value);
      };
      await host.rpcHandlers.start_deep_think({ threadId: "thr_A" });
      const result = await ready.promise;
      assert.equal(result.status, "ready", result.error);
      assert.ok(!result.suggestion.modelLabel.includes("· deep"), "redundant · deep label should be removed");
      assert.doesNotMatch(result.suggestion.prompt, /Ask me which outcome/i);

      if (accepted) {
        assert.equal(calls.length, 5);
        assert.ok(calls[4].includes("FINAL prompt"));
        assert.equal(result.suggestion.inferredGoal, current);
        assert.equal(result.suggestion.done, false);
        assert.equal(result.suggestion.needsClarification, false);
        assert.equal(result.suggestion.prompt, "Test goal inference.");
        assert.equal(result.evidence, `“${current}”`);
        for (const prompt of [calls[0], calls[2]]) {
          assert.ok(prompt.includes(current));
          assert.ok(prompt.includes("The author is already visible."));
          assert.ok(prompt.indexOf("id=first") < prompt.indexOf("id=correction"));
          assert.ok(prompt.indexOf("id=correction") < prompt.indexOf("id=dot"));
        }
      } else if (completedStage1 || completedStage4) {
        assert.equal(calls.length, completedStage1 ? 1 : 3);
        assert.equal(result.suggestion.done, true);
        assert.equal(result.suggestion.needsClarification, false);
        assert.equal(result.suggestion.prompt, "");
        assert.equal(result.suggestion.inferredGoal, current);
        assert.ok(result.suggestion.rationale.length > 0);
      } else {
        assert.equal(calls.length, scenario === "invented quote" ? 2 : 3);
        assert.equal(result.suggestion.done, false);
        assert.equal(result.suggestion.needsClarification, true);
        assert.equal(result.suggestion.prompt, "");
        assert.equal(result.suggestion.inferredGoal, "");
        assert.equal(
          result.suggestion.rationale,
          scenario === "rejected" ? "Proposed goal revived an already-completed author task." : "",
        );
      }
    }
  } finally {
    await host.dispose();
  }
});

await test("Deep Think send, dismiss, rationale cleanup, grounding, and card layout invariants", async () => {
  assert.equal(serverMod.cleanRationale("This directly addresses the current objective."), "");
  assert.equal(serverMod.cleanRationale("The current goal needs confirmation."), "");
  assert.equal(serverMod.cleanRationale("Suggested next step."), "");
  assert.equal(serverMod.cleanRationale("Your latest request looks complete."), "");
  assert.equal(serverMod.cleanRationale("Could not verify the current goal from your recent messages."), "");
  assert.equal(serverMod.cleanRationale("Verifies the reloaded card live."), "Verifies the reloaded card live.");
  assert.equal(serverMod.cleanInferredGoal("Needs clarification"), "");
  assert.equal(serverMod.cleanInferredGoal("Needs input"), "");
  assert.equal(serverMod.cleanInferredGoal("Fix auth test"), "Fix auth test");

  assert.equal(
    serverMod.isQuoteGrounded([{ id: "u1", text: "Fix Deep Think's card layout" }], "u1", "Fix Deep Think’s card layout"),
    true,
  );
  assert.equal(
    serverMod.isQuoteGrounded([{ id: "u1", text: "Fix Deep Think's card layout" }], "u1", "Make the author name visible"),
    false,
  );

  const parsedDone = serverMod.parseAdvisorJson(
    JSON.stringify({ done: true, prompt: "", rationale: "Card updated and tests pass.", inferredGoal: "Move goal above prompt" }),
  );
  assert.equal(parsedDone.done, true);
  assert.equal(parsedDone.inferredGoal, "Move goal above prompt");
  const parsedEmptyDone = serverMod.parseAdvisorJson(
    JSON.stringify({ done: true, prompt: "", rationale: "", inferredGoal: "Needs clarification" }),
  );
  assert.equal(parsedEmptyDone.rationale, "");
  assert.equal(parsedEmptyDone.inferredGoal, "");

  const host = createMockHost();
  const rows = [
    { id: "u1", kind: "conversation", role: "user", text: "Fix the failing unit test in auth.ts", sourceSeqEnd: 1 },
    { id: "a1", kind: "conversation", role: "assistant", text: "Found the root cause in auth.ts.", sourceSeqEnd: 2 },
  ];
  host.room.sdk.threads.conversationOutline = async () => ({
    items: rows.map((r) => ({ id: r.id, role: r.role, preview: r.text })),
    maxSeq: 2,
  });
  host.room.sdk.threads.timeline = async () => ({ rows, maxSeq: 2 });
  await pluginFactory(host.room);
  try {
    const runDeep = async () => {
      const outputs = [
        {
          currentObjective: "Fix the failing auth.ts unit test",
          status: "active",
          sourceId: "u1",
          quote: "Fix the failing unit test in auth.ts",
          confidence: "high",
        },
        { options: [{ prompt: "Apply the auth.ts fix and rerun tests." }] },
        { pick: 0, aligned: true, done: false, gap: "", clarify: false },
        { done: false, prompt: "Apply the auth.ts fix and rerun tests.", rationale: "Root cause is confirmed; ready to patch." },
        { accept: true, quote: "", mismatch: "" },
      ];
      host.setWorkerPlan(async () => ({ output: JSON.stringify(outputs.shift()) }));
      const ready = Promise.withResolvers();
      host.room.realtime.publish = (_topic, value) => {
        if (value.status === "ready" || value.status === "error") ready.resolve(value);
      };
      await host.rpcHandlers.start_deep_think({ threadId: "thr_A" });
      return ready.promise;
    };

    const res1 = await runDeep();
    assert.equal(res1.status, "ready");
    assert.equal(res1.suggestion.turnKey, "a1:2");
    // Age must not reject Deep Think either when the conversation is unchanged.
    res1.suggestion.updatedAt = Date.now() - 7 * 24 * 60 * 60_000;
    const sent = await host.rpcHandlers.send_suggestion({
      threadId: "thr_A",
      turnKey: res1.suggestion.turnKey,
      prompt: res1.suggestion.prompt,
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.status, "sent");
    assert.equal(host.sdkCalls.send.length, 1);
    assert.equal((await host.rpcHandlers.get_deep_think({ threadId: "thr_A" })).status, "idle");

    const res2 = await runDeep();
    assert.equal(res2.status, "ready");
    await host.rpcHandlers.dismiss_suggestion({ threadId: "thr_A", turnKey: res2.suggestion.turnKey });
    assert.equal((await host.rpcHandlers.get_deep_think({ threadId: "thr_A" })).status, "idle");
  } finally {
    await host.dispose();
  }

  const appSrc = fs.readFileSync(path.join(PLUGIN_DIR, "app.tsx"), "utf8");
  const deepSrc = fs.readFileSync(path.join(PLUGIN_DIR, "deep-think.ts"), "utf8");
  const appBundle = fs.readFileSync(path.join(PLUGIN_DIR, "dist/app.js"), "utf8");
  const serverBundle = fs.readFileSync(path.join(PLUGIN_DIR, "dist/server.js"), "utf8");
  for (const forbidden of [
    "Needs clarification",
    "Needs input",
    "Ask me which outcome",
    "Your latest request looks complete.",
    "Could not verify the current goal from your recent messages.",
  ]) {
    assert.ok(!appSrc.includes(forbidden), `app.tsx should not include "${forbidden}"`);
    assert.ok(!appBundle.includes(forbidden), `dist/app.js should not include "${forbidden}"`);
    assert.ok(!serverBundle.includes(forbidden), `dist/server.js should not include "${forbidden}"`);
    assert.ok(!deepSrc.includes(forbidden), `deep-think.ts should not include "${forbidden}"`);
  }
  assert.ok(!appSrc.includes("Evidence: {deepThink.evidence}"), "visible Evidence line should be removed from card");
  const cardSection = appSrc.slice(appSrc.indexOf("const headerIcon ="), appSrc.indexOf("export default definePluginApp"));
  assert.ok(!cardSection.includes("Inferred goal:"), "Inferred goal prefix label should be removed");
  assert.ok(!cardSection.includes(">{cardTitle}<"), "Next step text header should be replaced by icon");
  assert.ok(cardSection.includes('"CornerDownRight"'), "Next step card should use CornerDownRight icon");
  assert.ok(cardSection.includes('"AiBrain01"'), "Deep Think card should use AiBrain01 icon");
  assert.ok(cardSection.includes('"CircleCheck"'), "Complete card should use CircleCheck icon");
  assert.match(cardSection, /<NextStepDisplay/);
});
await test("disabled Next Step popup offers enable through the shared thread toggle", () => {
  const appSrc = fs.readFileSync(path.join(PLUGIN_DIR, "app.tsx"), "utf8");
  const dialog = appSrc.slice(appSrc.indexOf('const nextStepModelDialog ='), appSrc.indexOf('const openPromptViewer ='));
  assert.match(dialog, /Turn on Next Step for this thread/);
  assert.match(dialog, /onClick=\{\(\) => handleToggleThreadNextStep\(true\)\}/);
  assert.match(dialog, /onCheckedChange=\{\(checked\) => handleToggleThreadNextStep\(checked === true\)\}/);
});

await test("wording review measures drift against false rejects", async () => {
  const base = {
    userPrompts: [{ id: "u1", text: "Apply the auth.ts fix and rerun tests." }],
    context: "USER: Apply the auth.ts fix and rerun tests.",
    steering: "",
    signal: new AbortController().signal,
    onStage() {},
  };
  const goal = {
    currentObjective: "Apply the auth.ts fix and rerun tests",
    status: "active",
    sourceId: "u1",
    quote: "Apply the auth.ts fix and rerun tests.",
    confidence: "high",
  };
  const chosen = "Apply the auth.ts fix and rerun tests.";
  const drifted = `${chosen} Also redo the logo.`;

  const drift = await serverMod.runDeepThinkChain({
    ...base,
    ask: async (prompt) => {
      if (prompt.startsWith("Infer the outcome")) return JSON.stringify(goal);
      if (prompt.startsWith("Propose 1 to 3")) return JSON.stringify({ options: [{ prompt: chosen }] });
      if (prompt.startsWith("Independently check")) {
        return JSON.stringify({ pick: 0, aligned: true, done: false, gap: "", clarify: false });
      }
      if (prompt.startsWith("You are checking the FINAL prompt")) {
        return JSON.stringify({ accept: false, quote: "Also redo the logo.", mismatch: "Adds a logo task the user did not ask for." });
      }
      if (prompt.includes("previous prompt was rejected")) {
        return JSON.stringify({ done: false, prompt: chosen, rationale: "Only the auth fix is still open." });
      }
      return JSON.stringify({ done: false, prompt: drifted, rationale: "Cover the auth fix." });
    },
  });

  const faithful = await serverMod.runDeepThinkChain({
    ...base,
    ask: async (prompt) => {
      if (prompt.startsWith("Infer the outcome")) return JSON.stringify(goal);
      if (prompt.startsWith("Propose 1 to 3")) return JSON.stringify({ options: [{ prompt: chosen }] });
      if (prompt.startsWith("Independently check")) {
        return JSON.stringify({ pick: 0, aligned: true, done: false, gap: "", clarify: false });
      }
      if (prompt.startsWith("You are checking the FINAL prompt")) {
        return JSON.stringify({ accept: false, quote: chosen, mismatch: "Rejected a prompt that matches the chosen option." });
      }
      return JSON.stringify({ done: false, prompt: chosen, rationale: "Auth fix is the open work." });
    },
  });

  assert.equal(drift.wordingReview.additions, true);
  assert.equal(drift.wordingReview.falseReject, false);
  assert.equal(drift.wordingReview.outcome, "repaired");
  assert.equal(drift.final.prompt, chosen);
  assert.equal(faithful.wordingReview.additions, false);
  assert.equal(faithful.wordingReview.falseReject, true);
  assert.equal(faithful.wordingReview.outcome, "withheld");
  assert.equal(faithful.final.prompt, "");
  const driftCaught = drift.wordingReview.additions && drift.wordingReview.rejected ? 1 : 0;
  const falseRejects = faithful.wordingReview.falseReject ? 1 : 0;
  console.log(`wording review measure: driftCaught=${driftCaught} falseRejects=${falseRejects}`);
});

await test("send both keeps the raw draft and steering save asks before overwrite", async () => {
  const app = fs.readFileSync(new URL("../app.tsx", import.meta.url), "utf8");
  const server = fs.readFileSync(new URL("../server.ts", import.meta.url), "utf8");
  assert.ok(app.includes("Send both"));
  const sendBoth = app.slice(app.indexOf("const handleSendBoth"), app.indexOf("const handleSendEnhanced"));
  assert.ok(sendBoth.indexOf("const originalRaw") < sendBoth.indexOf("writeComposerText"));
  assert.ok(sendBoth.includes("writeComposerText(composer, originalRaw)"));
  assert.equal(sendBoth.includes("latestRawDraftRef.current)"), false);
  assert.ok(app.includes("Original words (tone and intent, not a second task):"));
  assert.ok(app.includes("Suggest from my work"));
  assert.ok(app.includes("Replace saved note"));
  assert.ok(server.includes("needs-confirm"));
  assert.ok(server.includes("room.storage.kv.set(STEERING_KV_KEY, text)"));
});

await test("thread TL;DR stays ultra-short, strips boilerplate/handoff noise, and uses cached LLM summaries", async () => {
  const { buildThreadBrief, isSameBriefText } = await import("../lib/thread-brief.ts");

  // 1. Anchors on opening intent alongside current status and urgent blocker cue only
  const original = "Build a photo backup tool for my family. Keep original files.";
  const brief = buildThreadBrief(
    { purpose: { text: "Upload retry fixed. Restore verification remains.", sourceSeq: 500 } },
    [
      { kind: "conversation", role: "user", text: "Only test restores before publishing.", sourceSeqEnd: 490 },
      { kind: "conversation", role: "assistant", text: "Restore verification is still pending.", sourceSeqEnd: 500 },
    ],
    [],
    [original],
  );
  assert.equal(brief.origin, original);
  assert.match(brief.goal, /Restore verification/);
  assert.equal(brief.label, "Blocked");
  assert.match(brief.cue, /pending/);
  assert.equal(buildThreadBrief({}, [], [], []).origin, "");
  const long = buildThreadBrief({}, [], [], ["word ".repeat(4000)]);
  assert.ok(long.origin.length <= 83);

  // 2. Strips system boilerplate, URLs, handoff headers, machine IDs, and quoted TL;DR pastes
  const noisy = buildThreadBrief(
    { title: "Weekly Website Audit (Sundays 08:00 Bangkok)" },
    [
      {
        kind: "conversation",
        role: "user",
        text: "[message from thread:thr_vwhrm5jbku] [Handoff from thr_vwhrm5jbku] Captain's go-ahead: please finish this week's audit run from your existing scratch folder.",
        sourceSeqEnd: 20,
      },
      {
        kind: "conversation",
        role: "assistant",
        text: "Audit finished cleanly with zero new issues.",
        sourceSeqEnd: 21,
      },
    ],
    [],
    [
      "You are running the weekly read-only website scan of https://khmerpod101.com/ and https://indonesianlanguage101.com/ on this Mac, taking over from Web Scan (Grok Bot).",
    ],
  );
  assert.ok(!noisy.origin.includes("You are running"));
  assert.ok(!noisy.origin.includes("https://"));
  assert.ok(noisy.origin.length <= 83, `origin too long: ${noisy.origin}`);
  assert.ok(!noisy.goal.includes("[message from thread:"));
  assert.ok(!noisy.goal.includes("[Handoff from"));
  assert.ok(noisy.goal.length <= 93, `goal too long: ${noisy.goal}`);
  // No generic 3rd "Latest reply" filler line when there is no todo or blocker
  assert.equal(noisy.cue, "");
  assert.equal(noisy.label, "");

  // 3. Short nudges ("continue", ".") must NOT overwrite thread.purpose
  const afterContinue = buildThreadBrief(
    { title: "Cloudroom cognitive amplifier", purpose: { text: "Adding quick thread summaries. It will show purpose and context.", sourceSeq: 100 } },
    [
      { kind: "conversation", role: "user", text: "Fix the key bug.", sourceSeqEnd: 98 },
      { kind: "conversation", role: "assistant", text: "The switch test caught a real bug. Restore check is still pending.", sourceSeqEnd: 99 },
      { kind: "conversation", role: "user", text: "continue", sourceSeqEnd: 105 },
    ],
    [],
    ["Configure cloudroom global instructions for claritea.app"],
  );
  assert.match(afterContinue.goal, /Adding quick thread summaries/);
  assert.notEqual(afterContinue.goal.toLowerCase(), "continue");
  assert.equal(afterContinue.label, "Blocked");
  assert.match(afterContinue.cue, /pending/);
  assert.equal(afterContinue.origin, "Cloudroom cognitive amplifier");

  const unnamed = buildThreadBrief(
    { title: "New thread", purpose: { goal: "Develop the Cognitive Amplifier plugin" } },
    [],
    [],
    ["Configure shared SSH instructions for all agents"],
  );
  assert.equal(unnamed.origin, "Develop the Cognitive Amplifier plugin");

  // 4. Stub opening[0] falls forward to first substantive opening request
  const stubOpening = buildThreadBrief(
    { purpose: { text: "Recommended insurance offer improvements.", sourceSeq: 50 } },
    [{ kind: "conversation", role: "assistant", text: "Both offers need clearer acceptance criteria.", sourceSeqEnd: 50 }],
    [],
    ["extract txt", "Analyze these two insurance landing pages and recommend conversion improvements."],
  );
  assert.match(stubOpening.origin, /Analyze these two insurance landing pages/);

  // 5. Short-only opening still falls back to opening[0]
  const shortOnly = buildThreadBrief({}, [], [], ["unarchive"]);
  assert.equal(shortOnly.origin, "unarchive");

  // 6. Abbreviations like "p.m." do not prematurely cut sentences
  const abbrev = buildThreadBrief(
    { purpose: { text: "Converted Monday class time to Pacific. After 1 p.m. PST, or 2 p.m. PDT.", sourceSeq: 20 } },
    [{ kind: "conversation", role: "assistant", text: "After 6:00 p.m. BRT is 1:00 p.m. PST.", sourceSeqEnd: 20 }],
    [],
    ["Can we have a class monday night? After 18pm BRT UTC -3"],
  );
  assert.match(abbrev.goal, /After 1 p\.m\. PST, or 2 p\.m\. PDT/);

  // 7. Cached LLM brief overrides raw excerpts when fresh, and preserves origin across newer turns
  const llmFresh = buildThreadBrief(
    { purpose: { text: "Old host purpose.", sourceSeq: 10 } },
    [{ kind: "conversation", role: "assistant", text: "All done.", sourceSeqEnd: 25 }],
    [],
    ["Very long messy opening prompt with lots of raw detail"],
    { origin: "Weekly scan of khmerpod101 & indonesianlanguage101.", nowText: "Audit finished; 6 Story Quest audio lines unverified.", sourceSeq: 25 },
  );
  assert.equal(llmFresh.origin, "Weekly scan of khmerpod101 & indonesianlanguage101.");
  assert.equal(llmFresh.goal, "Audit finished; 6 Story Quest audio lines unverified.");

  const llmStaleNow = buildThreadBrief(
    { purpose: { text: "Updated status after follow-up.", sourceSeq: 30 } },
    [{ kind: "conversation", role: "assistant", text: "Updated status.", sourceSeqEnd: 30 }],
    [],
    ["Very long messy opening prompt with lots of raw detail"],
    { origin: "Weekly scan of khmerpod101 & indonesianlanguage101.", nowText: "Stale earlier status.", sourceSeq: 25 },
  );
  assert.equal(llmStaleNow.origin, "Weekly scan of khmerpod101 & indonesianlanguage101.");
  assert.equal(llmStaleNow.goal, "Updated status after follow-up.");
  assert.equal(isSameBriefText("Build a photo backup tool!", "build a photo backup tool"), true);
});

await test("get_thread_brief caches Next Step LLM summaries and survives event-list errors", async () => {
  const host = createMockHost();
  let throwEvents = false;
  let capturedPrompt = "";
  let title = "Family photo backup";
  const getThread = host.room.sdk.threads.get;
  host.room.sdk.threads.get = async (input) => {
    const result = await getThread(input);
    if (input.threadId === "thr_A") result.thread.title = title;
    return result;
  };
  host.room.sdk.threads.events.list = async ({ threadId }) => {
    if (throwEvents) throw new Error("events unavailable");
    if (threadId === "thr_A") {
      return [
        {
          type: "client/turn/requested",
          data: {
            initiator: "user",
            input: [{ type: "text", text: "Build a local-first photo backup CLI that never modifies original files." }],
          },
        },
      ];
    }
    return [];
  };
  host.setWorkerPlan(async (opts) => {
    capturedPrompt = opts.prompt;
    return {
      delayMs: 1,
      output: JSON.stringify({
        done: false,
        prompt: "Verify checksum matching on restored photos.",
        rationale: "Confirms original files stayed intact.",
        inferredGoal: "Verify local-first photo backup restores.",
        tldrOrigin: "Local-first family photo backup CLI.",
        tldrNow: "Upload retry fixed; restore checksum check still pending.",
      }),
    };
  });

  await pluginFactory(host.room);
  try {
    host.db.prepare("INSERT INTO thread_briefs (thread_id, source_seq, origin, now_text, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run("thr_A", 2, "Configure SSH access for all agents.", "Upload retry fixed.", 1);
    const brief = await host.rpcHandlers.get_thread_brief({ threadId: "thr_A" });
    assert.equal(brief.threadId, "thr_A");
    assert.equal(brief.origin, "Family photo backup");
    assert.equal(brief.goal, "Upload retry fixed.");
    assert.equal(host.sdkCalls.spawn.length, 0);

    // Next Step includes opening request BEFORE "Recent conversation:" and BEFORE JSON-only rule
    const sug = await host.rpcHandlers.get_suggestion({ threadId: "thr_A", generate: true, force: true });
    assert.equal(sug.status, "generating");
    await new Promise((r) => setTimeout(r, 40));
    const ready = await host.rpcHandlers.get_suggestion({ threadId: "thr_A", generate: false });
    assert.equal(ready.status, "ready");
    const openIdx = capturedPrompt.indexOf("Opening user requests");
    const recentIdx = capturedPrompt.indexOf("Recent conversation:");
    const jsonIdx = capturedPrompt.indexOf("Reply with ONLY a valid JSON object");
    assert.ok(openIdx > -1 && recentIdx > openIdx && jsonIdx > recentIdx, "Opening context must precede Recent conversation and JSON instruction");
    assert.match(capturedPrompt, /Keep an established goal across small follow-ups and status checks/);
    assert.doesNotMatch(capturedPrompt, /Previously established thread goal: Configure SSH/);

    // Subsequent get_thread_brief serves the cached LLM-distilled 2-line TL;DR
    const distilled = await host.rpcHandlers.get_thread_brief({ threadId: "thr_A" });
    assert.equal(distilled.origin, "Local-first family photo backup CLI.");
    assert.equal(distilled.goal, "Upload retry fixed; restore checksum check still pending.");

    // Surviving events.list failure gracefully
    throwEvents = true;
    const degraded = await host.rpcHandlers.get_thread_brief({ threadId: "thr_A" });
    assert.equal(degraded.threadId, "thr_A");
    assert.equal(degraded.origin, "Local-first family photo backup CLI.");
    assert.ok(degraded.goal.length > 0);

    title = "Photograph cataloging";
    const renamed = await host.rpcHandlers.get_thread_brief({ threadId: "thr_A" });
    assert.equal(renamed.origin, "Photograph cataloging");
    assert.equal(renamed.goal, distilled.goal);
  } finally {
    await host.dispose();
  }
});

await test("frontend brief switching, composer spacing, and Edit/Approve & Send invariants hold", async () => {
  const app = fs.readFileSync(new URL("../app.tsx", import.meta.url), "utf8");
  const distApp = fs.readFileSync(new URL("../dist/app.js", import.meta.url), "utf8");

  // Distinct React keys prevent stale summary across thread switches
  assert.ok(app.includes("key={`brief:${threadId}`}"));
  assert.ok(app.includes("key={`advisor:${composerScopeKey(composer)}`}"));
  // Stale/out-of-order response guards
  assert.ok(app.includes("if (current && result.threadId === threadId) setBrief(result);"));
  assert.ok(app.includes("const activeBrief = brief?.threadId === threadId ? brief : null;"));
  // Realtime refresh on both thread-idle and ready; skip refetch while reconnecting
  assert.ok(app.includes('update.status === "thread-idle" || update.status === "ready"'));
  assert.ok(app.includes('if (connection === "reconnecting") return;'));
  // Send stays enabled when composer is empty (idle thread), Edit clears Deep Think too
  assert.ok(app.includes("disabled={isSubmitting || sendingNextStep || (isSubmittingBlocked && !composer.isEmpty) || isDeepRunning}"));
  assert.ok(app.includes('sendingNextStep ? "Queuing…" : "Queue"'));
  assert.ok(app.includes("setNextStepState(null);\n        setDeepThink(null);"));
  // Tight uniform spacing above composer without legacy mb-1.5 stacking
  assert.ok(app.includes('className="-mb-1 flex flex-col gap-1"'));
  const { enhanceModelHeader, enhanceModelLine } = await import("../lib/enhance-header.ts");
  const preferred = enhanceModelHeader(false);
  assert.equal(preferred.showSettingsPicker, true);
  assert.equal(preferred.showGeneratedModel, false);
  assert.equal(enhanceModelLine("grok 4.7", false), "grok 4.7");
  const fallback = enhanceModelHeader(true);
  assert.equal(fallback.showSettingsPicker, false);
  assert.equal(fallback.showGeneratedModel, true);
  assert.equal(enhanceModelLine("grok 4.7", true), "grok 4.7 (fallback)");
  assert.equal(enhanceModelLine("grok 4.7 (fallback)", true), "grok 4.7 (fallback)");

  const enhanceSend = app.indexOf('sendingEnhanced ? "Sending…" : "Send"');
  assert.ok(enhanceSend > 0, "Enhance primary action must be labeled Send");
  const enhanceHeader = app.slice(app.lastIndexOf(">Prompt Enhancer<"), enhanceSend);
  assert.ok(enhanceHeader.includes("enhanceModelLine(enhanceResult.modelLabel, true)"));
  assert.ok(enhanceHeader.includes("modelHeader.showSettingsPicker"));
  assert.equal(enhanceHeader.includes("fallback:"), false);
  assert.equal(enhanceHeader.includes("Approve & Send"), false);

  const bannerStart = app.indexOf("function CognitiveAmplifierBanner(");
  assert.ok(bannerStart > 0);
  const bannerBody = app.slice(bannerStart);
  assert.equal(bannerBody.includes("mb-1.5"), false, "CognitiveAmplifierBanner cards must not add legacy mb-1.5 margin");
  // Built bundle includes Thread summary and key separation
  assert.ok(distApp.includes("Thread summary"));
  assert.ok(distApp.includes("get_thread_brief"));
  // Per-thread Next Step UI controls & generating/off states
  assert.ok(app.includes("Next Step for this thread"));
  assert.ok(app.includes("Global default"));
  assert.ok(app.includes("This thread"));
  assert.ok(app.includes("Use global default"));
  assert.ok(app.includes("Next Step off ▾"));
  assert.ok(app.includes("Generating next step…"));
  assert.ok(app.includes("const nextStepMenuActions: NextStepMenuAction[]"));
  assert.doesNotMatch(bannerBody, /useRealtime\("amplifier-(?:model|fallbacks)-updated"/);
  assert.ok(distApp.includes("Next Step off ▾") || distApp.includes("Next Step off \\u25BE"));
  assert.ok(distApp.includes("Use global default"));
  assert.equal(app.includes("isSuggestionExpired"), false);
  assert.equal(app.includes("nextStepTtl"), false);
  // Per-thread TLDR X button in top-right with content clearance and icon labels + tooltips in all states.
  const briefCardSrc = app.slice(app.indexOf("function briefCueIconName"), app.indexOf("function ThreadReviewBanner"));
  assert.ok(briefCardSrc.includes('aria-label="Turn off TLDR for this thread"'));
  assert.equal(briefCardSrc.includes('title="Turn off TLDR for this thread"'), false);
  assert.equal(briefCardSrc.includes("title={label}"), false);
  assert.ok(briefCardSrc.includes("event.stopPropagation()"));
  assert.ok(briefCardSrc.includes("absolute right-1.5 top-1"));
  assert.ok(briefCardSrc.includes("py-1.5 pr-8"));
  assert.equal(briefCardSrc.includes("pl-5"), false);
  assert.equal(briefCardSrc.includes("min-w-[3.25rem]"), false);
  assert.equal(briefCardSrc.includes(">Goal<"), false);
  assert.equal(briefCardSrc.includes(">Now<"), false);
  assert.ok(briefCardSrc.includes('name="Target"'));
  assert.ok(briefCardSrc.includes('tooltip="Goal — main thread objective"'));
  assert.ok(briefCardSrc.includes('name="Clock"'));
  assert.ok(briefCardSrc.includes('tooltip="Now — latest thread status"'));
  assert.ok(briefCardSrc.includes("Todo — open task"));
  assert.ok(briefCardSrc.includes("Blocked — remaining issue or blocker"));
  assert.ok(briefCardSrc.includes('case "Todo":\n      return "ListTodo";'));
  assert.ok(briefCardSrc.includes('case "Blocked":\n      return "AlertTriangle";'));
  assert.ok(briefCardSrc.includes('role="img"'));
  assert.ok(briefCardSrc.includes("aria-label={label}"));
  assert.ok(briefCardSrc.includes("<HintTooltip"));
  const tooltipSrc = fs.readFileSync(path.join(PLUGIN_DIR, "components/ui/tooltip.tsx"), "utf8");
  assert.ok(tooltipSrc.includes("DEFAULT_TOOLTIP_DELAY_MS = 1000"));
  assert.ok(tooltipSrc.includes("skipDelayDuration = 0"));
  assert.ok(tooltipSrc.includes("<Tooltip delayDuration={delayDuration}>"));
  assert.ok(app.includes("<TooltipProvider>"));
  assert.equal(app.includes("delayDuration={150}"), false);
  assert.equal(app.includes("skipDelayDuration={300}"), false);
  assert.equal(app.includes('toast.message("Prompt already looks sharp")'), false);
  assert.ok(app.includes('if (enhanceResult.status === "unchanged")'));
  assert.ok(app.includes("Prompt already looks sharp"));
  assert.ok(app.includes("result: opts?.force ? res : null"));
  assert.ok(distApp.includes("ListTodo"));
  assert.ok(distApp.includes("AlertTriangle"));
  assert.ok(distApp.includes("Goal — main thread objective") || distApp.includes("Goal \\u2014 main thread objective"));
  assert.ok(distApp.includes("Prompt already looks sharp"));
  assert.ok(app.includes('label: threadBriefEnabled ? "Hide TLDR" : "Show TLDR"'));
  assert.ok(app.includes("handleToggleThreadBrief(!threadBriefEnabled)"));
  const menu = fs.readFileSync(path.join(PLUGIN_DIR, "components/next-step-menu.tsx"), "utf8");
  assert.ok(menu.includes("<TooltipProvider>"));
  assert.equal(menu.includes("delayDuration={150}"), false);
  assert.equal(menu.includes("skipDelayDuration={300}"), false);
  assert.ok(menu.includes('aria-label="Next Step options"'));
  assert.ok(menu.includes('align="end"'));
  assert.ok(menu.includes("DropdownMenu.Portal"));
  assert.ok(menu.includes("usePortalScopeProps"));
  const readyHeader = app.slice(app.indexOf("const headerIcon ="), app.indexOf("{isDeepRunning && deepThink ?", app.indexOf("const headerIcon =")));
  assert.ok(readyHeader.includes("CornerDownRight"));
  assert.ok(readyHeader.includes("HintTooltip"));
  assert.ok(readyHeader.includes("{nextStepMenu}"));
  const headerMarkup = readyHeader.slice(readyHeader.indexOf("header={(headerText"));
  assert.equal(headerMarkup.includes("<Button"), false);
  assert.equal(headerMarkup.includes("<button"), false);
  for (const label of ["Copy", "Regenerate", "Dismiss", "Turn off Next Step for this thread", "Cancel generation"]) {
    assert.ok(app.includes(`"${label}"`));
  }
  assert.ok(app.includes("TLDR for this thread"));
  assert.ok(app.includes("briefEnabled: false"));
  assert.ok(app.includes("briefEnabled: null"));
  assert.ok(distApp.includes("Turn off TLDR for this thread"));
  assert.ok(distApp.includes("TLDR for this thread"));
});

await test("worker wait failures do not accept partial output", async () => {
  const host = createMockHost({ nextStepAuto: false });
  await pluginFactory(host.room);
  try {
    host.setWorkerPlan(async () => ({
      waitError: "Timed out waiting for idle",
      output: JSON.stringify({ changed: true, enhanced: "Partial result", summary: "Partial" }),
    }));
    for (const variant of ["full", "quick"]) {
      const result = await host.rpcHandlers.enhance_draft({
        draft: `A test draft for ${variant}`, threadId: "thr_A", force: true, variant,
      });
      assert.equal(result.status, "error");
      assert.equal(result.enhanced, "");
    }
    assert.equal(host.sdkCalls.send.length, 0);
    assert.equal(host.sdkCalls.spawn.length, 0);
    assert.equal(host.sdkCalls.delete.length, 0);
  } finally {
    await host.dispose();
  }
});

await test("a cancelled Deep Think cannot overwrite its replacement", async () => {
  const host = createMockHost({ nextStepAuto: false });
  const firstEntered = Promise.withResolvers();
  const firstOutline = Promise.withResolvers();
  const secondEntered = Promise.withResolvers();
  const secondOutline = Promise.withResolvers();
  let calls = 0;
  host.room.sdk.threads.conversationOutline = () => {
    calls++;
    if (calls === 1) { firstEntered.resolve(); return firstOutline.promise; }
    secondEntered.resolve();
    return secondOutline.promise;
  };
  await pluginFactory(host.room);
  try {
    await host.rpcHandlers.start_deep_think({ threadId: "thr_A" });
    await firstEntered.promise;
    await host.rpcHandlers.cancel_deep_think({ threadId: "thr_A" });
    await host.rpcHandlers.start_deep_think({ threadId: "thr_A" });
    await secondEntered.promise;
    firstOutline.reject(new Error("old request failed"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await host.rpcHandlers.get_deep_think({ threadId: "thr_A" })).status, "running");
    assert.equal((await host.rpcHandlers.cancel_deep_think({ threadId: "thr_A" })).cancelled, true);
    secondOutline.resolve({ items: [] });
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    await host.dispose();
  }
});

await test("Next Step and Deep Think prompts do not treat unapplied recommendations as done, and retired default upgrades automatically", async () => {
  const retiredDefault = [
    "Write the single next prompt this user would most want to send to achieve their current goal. Write in their voice, as a direct instruction to the agent.",
    "",
    "Use the conversation to identify the desired outcome, the user’s latest correction or constraint, and the most important thing still unresolved. Treat the agent’s last recommendation as one option. Give the user’s own words greater weight.",
    "",
    "Choose the move that makes the most useful progress now:",
    "- When the next action is clear and authorized, tell the agent to do it.",
    "- When progress depends on an uncertain fact, name the smallest check that would settle it.",
    "- When something failed, use the evidence to choose a specific diagnostic or recovery step.",
    "- When a decision belongs to the user, suggest a focused comparison or question that helps them decide. Preserve any request to discuss before acting.",
    "- When the requested outcome is delivered and no material gap remains, mark it done. A clear answer can complete a task.",
    "",
    "Return one sentence in the user’s concise style. Aim for 2–11 words. Go longer only to preserve a decisive detail, constraint, or success condition. Prefer concrete wording that only fits this thread. Skip filler and generic instructions like “continue” or “verify everything.” Suggest shipping, publishing, or sending only when it serves the stated goal and the user has authorized it.",
    "",
    "Return `prompt`, `rationale`, and `done`. Keep the rationale to 4–12 words naming why this move matters now. When done, leave the prompt empty.",
  ].join("\n");

  assert.equal(serverMod.resolveNextStepInstructions({ nextStepPrompt: retiredDefault }), serverMod.DEFAULT_NEXT_STEP_PROMPT);
  assert.equal(serverMod.resolveNextStepInstructions({ nextStepPrompt: "CUSTOM: keep it terse." }), "CUSTOM: keep it terse.");
  assert.match(serverMod.DEFAULT_NEXT_STEP_PROMPT, /Delivering recommendations.*NOT done/i);
  assert.doesNotMatch(serverMod.DEFAULT_NEXT_STEP_PROMPT, /A clear answer can complete a task/i);

  const deepThinkSrc = await import("node:fs").then((fs) => fs.readFileSync(new URL("../deep-think.ts", import.meta.url), "utf8"));
  assert.match(deepThinkSrc, /Delivering recommendations, a review, a comparison, or a plan is still "active"/);
  assert.match(deepThinkSrc, /Recommendations, reviews, comparisons, or plans that have not been applied yet are NOT done/);
});

await test("Next Step stats helpers compute word-level % changed, juice score credit, post-edit classification, and aggregation", () => {
  assert.equal(serverMod.computeWordsChangedPct("Run the unit tests now", "Run the unit tests now!"), 0);
  assert.equal(serverMod.computeWordsChangedPct("Add tests.", "Add tests and lint."), 50);
  assert.equal(serverMod.computePromptSimilarityPct("Run the unit tests now", "Run the unit tests now"), 100);
  assert.equal(serverMod.computeWordsChangedPct("Run the unit tests now", "Run the integration tests now"), 20);
  assert.equal(serverMod.computePromptSimilarityPct("Run the unit tests now", "Run the integration tests now"), 80);
  assert.equal(serverMod.computeEditedJuiceCredit(80), 0.8);
  assert.equal(serverMod.computeEditedJuiceCredit(20), 0.2);
  assert.equal(serverMod.computeEditedJuiceCredit(null), 0.5);

  const smallEdit = serverMod.computePromptSimilarityPct(
    "Implement the three page fixes now.",
    "Implement the top two page fixes now.",
  );
  assert.ok(smallEdit >= 60 && smallEdit < 100, `Expected high similarity for minor edit, got ${smallEdit}`);
  const rewrite = serverMod.computePromptSimilarityPct(
    "Implement the three page fixes now.",
    "Actually stop everything and inspect the database migration script.",
  );
  assert.ok(rewrite < 25, `Expected low similarity for unrelated rewrite, got ${rewrite}`);
  assert.equal(serverMod.classifyPostEditSubmission(smallEdit, 38, 35), "sent_edited");
  assert.equal(serverMod.classifyPostEditSubmission(10, 42, 35), "ignored_own_prompt");
  assert.equal(serverMod.classifyPostEditSubmission(null, 0, 35), "ignored_own_prompt");

  const largeA = "prefix " + "alpha beta gamma ".repeat(120) + "tail";
  const largeB = "prefix " + "delta epsilon zeta ".repeat(120) + "tail";
  const largeSim = serverMod.computePromptSimilarityPct(largeA, largeB);
  assert.ok(largeSim >= 0 && largeSim <= 30, `Expected low fallback similarity on large diff, got ${largeSim}`);

  const agg = serverMod.aggregateNextStepOutcomeRows(
    [
      { source: "next-step", model_label: "gemini-4-neon", suggested_done: 0, outcome: "sent_direct", shown_at: 100, similarity_pct: 100 },
      { source: "next-step", model_label: "gemini-4-neon", suggested_done: 0, outcome: "sent_edited", shown_at: 200, similarity_pct: 80 },
      { source: "deep-think", model_label: "gpt-6.1", suggested_done: 1, outcome: "ignored_own_prompt", shown_at: 300, similarity_pct: 5 },
      { source: "next-step", model_label: "gemini-4-neon", suggested_done: 0, outcome: "ignored_own_prompt", shown_at: null, similarity_pct: 0 },
    ],
    30,
  );
  assert.equal(agg.totalShown, 3);
  assert.equal(agg.totalDecided, 3);
  assert.equal(agg.sentDirect, 1);
  assert.equal(agg.sentEdited, 1);
  assert.equal(agg.ignoredOwnPrompt, 1);
  assert.equal(agg.acceptanceRatePct, 67);
  assert.equal(agg.juiceScorePoints, 1.8);
  assert.equal(agg.juiceScorePct, 60);
  assert.equal(agg.avgEditSimilarityPct, 80);
  assert.equal(agg.avgEditWordsChangedPct, 20);
  assert.equal(agg.bySuggestedDone.done.ignoredOwnPrompt, 1);
  assert.equal(agg.bySource.length, 2);

  assert.equal(serverMod.normalizeStatsModelLabel("luna (fallback)"), "luna");
  const correlated = serverMod.aggregateNextStepOutcomeRows(
    [
      { source: "next-step", model_label: "luna (fallback)", suggested_done: 0, outcome: "sent_direct", shown_at: 100, similarity_pct: 100 },
      { source: "next-step", model_label: "luna", suggested_done: 0, outcome: "sent_edited", shown_at: 200, similarity_pct: 80 },
      { source: "next-step", model_label: "gemini-4-neon", suggested_done: 0, outcome: "sent_edited", shown_at: 300, similarity_pct: 20 },
      { source: "next-step", model_label: "gemini-4-neon", suggested_done: 0, outcome: "ignored_own_prompt", shown_at: 400, similarity_pct: 0 },
    ],
    null,
    [
      { feature: "next-step", mode: "next-step", provider_id: "grok", model_id: "luna", model_label: "luna (fallback)", used_fallback: 1 },
      { feature: "next-step", mode: "next-step", provider_id: "grok", model_id: "luna", model_label: "luna", used_fallback: 0 },
      { feature: "next-step", mode: "next-step", provider_id: "acp-antigravity", model_id: "gemini-4-neon", model_label: "gemini-4-neon", used_fallback: 0 },
      { feature: "next-step", mode: "next-step", provider_id: "acp-antigravity", model_id: "gemini-4-neon", model_label: "gemini-4-neon", used_fallback: 0 },
      { feature: "enhancer", mode: "enhancer-full", provider_id: "grok", model_id: "luna", model_label: "luna", used_fallback: 0 },
      { feature: "enhancer", mode: "enhancer-quick", provider_id: "acp-antigravity", model_id: "gemini-4-neon", model_label: "gemini-4-neon", used_fallback: 0 },
    ],
  );
  assert.equal(correlated.modelUsage.nextStep.totalRuns, 4);
  assert.equal(correlated.modelUsage.enhancer.totalRuns, 2);
  assert.equal(correlated.modelUsage.nextStep.models[0].usageSharePct, 50);
  assert.equal(correlated.byModel[0].modelLabel, "luna");
  assert.equal(correlated.byModel[0].usageSharePct, 50);
  assert.equal(correlated.byModel[0].fallbackRuns, 1);
  assert.equal(correlated.byModel[0].juiceScorePoints, 1.8);
  assert.equal(correlated.byModel[0].juiceScorePct, 90);
  assert.equal(correlated.byModel[0].avgEditWordsChangedPct, 20);
  assert.equal(correlated.byModel[1].modelLabel, "gemini-4-neon");
  assert.equal(correlated.byModel[1].juiceScorePoints, 0.2);
  assert.equal(correlated.byModel[1].juiceScorePct, 10);
  assert.equal(correlated.byModel[1].avgEditWordsChangedPct, 80);

  const ranked = serverMod.aggregateNextStepOutcomeRows([
    { source: "next-step", model_label: "luna", suggested_done: 0, outcome: "sent_edited", shown_at: 100, similarity_pct: 20 },
    { source: "next-step", model_label: "terra", suggested_done: 0, outcome: "sent_direct", shown_at: 200, similarity_pct: 100 },
    { source: "next-step", model_label: "terra", suggested_done: 0, outcome: "ignored_own_prompt", shown_at: 300, similarity_pct: 0 },
  ], null);
  assert.deepEqual(ranked.byModel.map((m) => [m.modelLabel, m.acceptanceRatePct, m.juiceScorePct]), [
    ["luna", 100, 20],
    ["terra", 50, 50],
  ]);
});

await test("Next Step stats track direct send, edit->send, ignored own prompt, done overrides, privacy, windowing, and reset", async () => {
  const host = createMockHost({ nextStepAuto: false });
  let nextPromptText = "Run the regression suite and fix failures.";
  let nextDone = false;
  host.setWorkerPlan(async () => ({
    delayMs: 2,
    output: JSON.stringify({
      inferredGoal: "Verify plugin changes",
      prompt: nextDone ? "" : nextPromptText,
      rationale: nextDone ? "All checks passed." : "Tests verify the patch.",
      done: nextDone,
    }),
    error: null,
    waitError: null,
  }));

  await pluginFactory(host.room);
  try {
    // 1. Background-cached suggestion that is never marked shown must NOT appear in stats.
    await host.rpcHandlers.get_suggestion({ threadId: "thr_A", generate: true, force: true });
    await new Promise((r) => setTimeout(r, 30));
    const readyA = await host.rpcHandlers.get_suggestion({ threadId: "thr_A" });
    assert.equal(readyA.status, "ready");
    assert.equal((await host.rpcHandlers.get_next_step_stats()).totalShown, 0);

    // 2. Mark shown on thr_A and send directly via send_suggestion (must count once, not double-count in message.dispatch).
    assert.equal(
      (await host.rpcHandlers.mark_suggestion_shown({ threadId: "thr_A", turnKey: readyA.suggestion.turnKey })).ok,
      true,
    );
    const sendRes = await host.rpcHandlers.send_suggestion({
      threadId: "thr_A",
      turnKey: readyA.suggestion.turnKey,
      prompt: readyA.suggestion.prompt,
    });
    assert.equal(sendRes.ok, true);

    // Queued retry drain and non-composer sends must not alter or double-count.
    await host.dispatchMessage({
      threadId: "thr_A",
      text: "Retried message",
      queuedMessages: [{ id: "q1" }],
    });
    await host.dispatchMessage({
      threadId: "thr_B",
      text: "CLI send",
      fromComposer: false,
    });

    // 3. Edit -> minor tweak -> send on thr_B.
    nextPromptText = "Add regression coverage for the billing webhook endpoint.";
    await host.rpcHandlers.get_suggestion({ threadId: "thr_B", generate: true, force: true });
    await new Promise((r) => setTimeout(r, 30));
    const readyB = await host.rpcHandlers.get_suggestion({ threadId: "thr_B" });
    await host.rpcHandlers.mark_suggestion_shown({ threadId: "thr_B", turnKey: readyB.suggestion.turnKey });
    await host.rpcHandlers.dismiss_suggestion({
      threadId: "thr_B",
      turnKey: readyB.suggestion.turnKey,
      reason: "edit",
    });
    const hookDecisionB = await host.dispatchMessage({
      threadId: "thr_B",
      text: "Add regression coverage for the billing webhook endpoint and run tsc.",
    });
    assert.equal(hookDecisionB.action, "proceed");

    // 4. Advance thr_A to a new turn, show suggestion, ignore it and send user's own prompt.
    host.timelines.set("thr_A", [
      ...(host.timelines.get("thr_A") ?? []),
      { id: "a3", kind: "conversation", role: "user", text: readyA.suggestion.prompt, sourceSeqEnd: 3 },
      { id: "a4", kind: "conversation", role: "assistant", text: "Done.", sourceSeqEnd: 4 },
    ]);
    nextPromptText = "Deploy the staging build to test live.";
    await host.rpcHandlers.get_suggestion({ threadId: "thr_A", generate: true, force: true });
    await new Promise((r) => setTimeout(r, 30));
    const readyA2 = await host.rpcHandlers.get_suggestion({ threadId: "thr_A" });
    await host.rpcHandlers.mark_suggestion_shown({ threadId: "thr_A", turnKey: readyA2.suggestion.turnKey });
    await host.dispatchMessage({
      threadId: "thr_A",
      text: "Skip staging and inspect the nginx config first.",
    });

    // 5. Advance thr_B, show Edit -> user deletes everything and sends totally unrelated prompt -> reclassified as ignored_own_prompt.
    host.timelines.set("thr_B", [
      ...(host.timelines.get("thr_B") ?? []),
      { id: "b3", kind: "conversation", role: "user", text: "Add regression coverage", sourceSeqEnd: 3 },
      { id: "b4", kind: "conversation", role: "assistant", text: "All tests pass.", sourceSeqEnd: 4 },
    ]);
    nextPromptText = "Refactor the OAuth token refresh retry loop.";
    await host.rpcHandlers.get_suggestion({ threadId: "thr_B", generate: true, force: true });
    await new Promise((r) => setTimeout(r, 30));
    const readyB2 = await host.rpcHandlers.get_suggestion({ threadId: "thr_B" });
    await host.rpcHandlers.mark_suggestion_shown({ threadId: "thr_B", turnKey: readyB2.suggestion.turnKey });
    await host.rpcHandlers.dismiss_suggestion({
      threadId: "thr_B",
      turnKey: readyB2.suggestion.turnKey,
      reason: "edit",
    });
    await host.dispatchMessage({
      threadId: "thr_B",
      text: "Actually list the open git branches.",
    });

    // 6. Advance thr_A to a "Looks complete" (done=true) card, and user still sends own prompt -> counts as done override.
    host.timelines.set("thr_A", [
      ...(host.timelines.get("thr_A") ?? []),
      { id: "a5", kind: "conversation", role: "user", text: "Skip staging", sourceSeqEnd: 5 },
      { id: "a6", kind: "conversation", role: "assistant", text: "Everything looks complete.", sourceSeqEnd: 6 },
    ]);
    nextDone = true;
    await host.rpcHandlers.get_suggestion({ threadId: "thr_A", generate: true, force: true });
    await new Promise((r) => setTimeout(r, 30));
    const readyA3 = await host.rpcHandlers.get_suggestion({ threadId: "thr_A" });
    assert.equal(readyA3.suggestion.done, true);
    await host.rpcHandlers.mark_suggestion_shown({ threadId: "thr_A", turnKey: readyA3.suggestion.turnKey });
    await host.dispatchMessage({
      threadId: "thr_A",
      text: "Check mobile layout too.",
    });

    const stats = await host.rpcHandlers.get_next_step_stats();
    assert.equal(stats.totalShown, 5);
    assert.equal(stats.totalDecided, 5);
    assert.equal(stats.sentDirect, 1);
    assert.equal(stats.sentEdited, 1);
    assert.equal(stats.ignoredOwnPrompt, 3);
    assert.equal(stats.acceptanceRatePct, 40);
    assert.equal(stats.directRatePct, 20);
    assert.equal(stats.editRatePct, 20);
    assert.equal(stats.ignoreRatePct, 60);
    assert.ok(stats.avgEditSimilarityPct >= 70 && stats.avgEditSimilarityPct < 100);
    assert.equal(stats.bySuggestedDone.done.ignoredOwnPrompt, 1);

    // Privacy check: raw user/suggested prompt text must not be persisted in next_step_outcomes.
    const outcomeRows = host.db.prepare("SELECT * FROM next_step_outcomes").all();
    assert.equal(outcomeRows.length, 5);
    const serialized = JSON.stringify(outcomeRows);
    assert.equal(serialized.includes("billing webhook"), false);
    assert.equal(serialized.includes("nginx config"), false);
    assert.equal(serialized.includes("open git branches"), false);

    // Window filter check: backdate one row 40 days and confirm 7d window excludes it.
    const fortyDaysAgo = Date.now() - 40 * 24 * 60 * 60 * 1000;
    host.db
      .prepare("UPDATE next_step_outcomes SET decided_at = ?, updated_at = ? WHERE thread_id = 'thr_A' AND turn_key = ?")
      .run(fortyDaysAgo, fortyDaysAgo, readyA.suggestion.turnKey);
    const stats7d = await host.rpcHandlers.get_next_step_stats({ days: 7 });
    assert.equal(stats7d.totalDecided, 4);
    assert.equal(stats7d.sentDirect, 0);

    // CLI stats output check.
    const cliJson = await host.cliCommands.stats.run({ options: { days: "7", json: true }, positionals: {} });
    assert.equal(cliJson.exitCode, 0);
    assert.equal(JSON.parse(cliJson.stdout).totalDecided, 4);
    const cliText = await host.cliCommands.stats.run({ options: {}, positionals: {} });
    assert.match(cliText.stdout, /Cognitive Amplifier stats \(All time\)/);
    assert.match(cliText.stdout, /Juice score:/);
    assert.match(cliText.stdout, /Sent as-is: 1/);
    assert.match(cliText.stdout, /Next Step models \(5 runs\):/);
    assert.match(cliText.stdout, /Next Step acceptance by model:/);

    // Reset stats clears both outcomes and model usage events.
    const resetRes = await host.rpcHandlers.reset_next_step_stats();
    assert.equal(resetRes.ok, true);
    assert.equal(resetRes.deleted, 10);
    const afterReset = await host.rpcHandlers.get_next_step_stats();
    assert.equal(afterReset.totalShown, 0);
    assert.equal(afterReset.modelUsage.combined.totalRuns, 0);
  } finally {
    await host.dispose();
  }
});

await test("unchanged composer sends and direct Queue both count as sent as-is", async () => {
  const host = createMockHost({ nextStepAuto: false });
  const prompt = "Run the regression suite.\nKeep  the report short.";
  host.setWorkerPlan(async () => ({ output: JSON.stringify({ done: false, prompt }) }));
  await pluginFactory(host.room);
  try {
    const generate = async (threadId) => {
      await host.rpcHandlers.get_suggestion({ threadId, generate: true, force: true });
      await new Promise((resolve) => setTimeout(resolve, 30));
      const result = await host.rpcHandlers.get_suggestion({ threadId });
      assert.equal(result.status, "ready");
      return result.suggestion;
    };
    const first = await generate("thr_A");
    await host.rpcHandlers.dismiss_suggestion({ threadId: "thr_A", turnKey: first.turnKey, reason: "edit" });
    host.threadStates.set("thr_A", { ...host.threadStates.get("thr_A"), status: "active" });
    await host.dispatchMessage({ threadId: "thr_A", text: first.prompt });
    await host.dispatchMessage({ threadId: "thr_A", text: first.prompt, queuedMessages: [{ id: "queued-edit" }] });
    let stats = await host.rpcHandlers.get_next_step_stats();
    assert.equal(stats.sentDirect, 1);
    assert.equal(stats.sentEdited, 0);

    const second = await generate("thr_B");
    host.threadStates.set("thr_B", { ...host.threadStates.get("thr_B"), status: "active" });
    const send = { threadId: "thr_B", turnKey: second.turnKey, prompt: second.prompt };
    const stale = await host.rpcHandlers.send_suggestion({ ...send, prompt: "Stale or changed text" });
    assert.equal(stale.status, "stale");
    assert.equal(host.sdkCalls.send.length, 0);
    const queued = await host.rpcHandlers.send_suggestion(send);
    assert.deepEqual(queued, { ok: true, status: "queued" });
    assert.equal(host.sdkCalls.send[0].mode, "queue-if-active");
    assert.equal(host.sdkCalls.send[0].input[0].text, second.prompt);
    assert.equal((await host.rpcHandlers.send_suggestion(send)).ok, false);
    assert.equal(host.sdkCalls.send.length, 1);
    await host.dispatchMessage({ threadId: "thr_B", text: second.prompt, queuedMessages: [{ id: "queued-direct" }] });

    host.threadStates.set("thr_A", { ...host.threadStates.get("thr_A"), status: "idle" });
    host.timelines.set("thr_A", [
      ...host.timelines.get("thr_A"),
      { id: "a3", kind: "conversation", role: "assistant", text: "Reply after queueing", sourceSeqEnd: 3 },
    ]);
    const third = await generate("thr_A");
    await host.rpcHandlers.dismiss_suggestion({ threadId: "thr_A", turnKey: third.turnKey, reason: "edit" });
    // A formatting edit keeps the same words and must still count as edited.
    await host.dispatchMessage({ threadId: "thr_A", text: third.prompt.replace("  ", " ") });
    stats = await host.rpcHandlers.get_next_step_stats();
    assert.equal(stats.sentDirect, 2);
    assert.equal(stats.sentEdited, 1);
    assert.equal(stats.totalDecided, 3);
  } finally {
    await host.dispose();
  }
});

await test("model usage % tracks Next Step + Enhance separately, excludes enhance cache hits, counts Deep Think once, and correlates with usefulness", async () => {
  const host = createMockHost({ nextStepAuto: false });
  host.setWorkerPlan(async (opts) => {
    if (opts.model === "luna") {
      return {
        delayMs: 2,
        output: JSON.stringify({
          inferredGoal: "Ship feature",
          prompt: "Run the end-to-end tests now.",
          rationale: "Verify before shipping.",
          done: false,
          changed: true,
          enhanced: "Run the full end-to-end test suite now.",
          summary: "Clarified scope.",
        }),
        error: null,
        waitError: null,
      };
    }
    return {
      delayMs: 2,
      output: JSON.stringify({
        inferredGoal: "Ship feature",
        prompt: "Check the logs first.",
        rationale: "Inspect logs.",
        done: false,
        changed: true,
        enhanced: "Check server logs for errors first.",
        summary: "Clarified scope.",
      }),
      error: null,
      waitError: null,
    };
  });

  await pluginFactory(host.room);
  try {
    // 1. Next Step with primary Codex Terra (ignored -> 0% accepted)
    await host.rpcHandlers.set_next_step_model({ providerId: "codex", model: "gpt-6.1-terra" });
    await host.rpcHandlers.get_suggestion({ threadId: "thr_A", generate: true, force: true });
    await new Promise((r) => setTimeout(r, 30));
    const sugA = await host.rpcHandlers.get_suggestion({ threadId: "thr_A" });
    await host.rpcHandlers.mark_suggestion_shown({ threadId: "thr_A", turnKey: sugA.suggestion.turnKey });
    await host.dispatchMessage({ threadId: "thr_A", text: "Do something completely different instead." });

    // 2. Switch Next Step model to luna -> run on thr_B and accept directly (100% accepted)
    await host.rpcHandlers.set_next_step_model({ providerId: "codex", model: "luna", reasoningLevel: "low" });
    await host.rpcHandlers.get_suggestion({ threadId: "thr_B", generate: true, force: true });
    await new Promise((r) => setTimeout(r, 30));
    const sugB = await host.rpcHandlers.get_suggestion({ threadId: "thr_B" });
    await host.rpcHandlers.mark_suggestion_shown({ threadId: "thr_B", turnKey: sugB.suggestion.turnKey });
    await host.rpcHandlers.send_suggestion({
      threadId: "thr_B",
      turnKey: sugB.suggestion.turnKey,
      prompt: sugB.suggestion.prompt,
    });

    // Cache hits reuse a decision, and model requests without a decision have no acceptance rate.
    const options = { draft: "fix the broken tests asap please", threadId: "thr_A", projectId: "proj_A" };
    const gemini = await host.rpcHandlers.enhance_draft(options);
    const cached = await host.rpcHandlers.enhance_draft(options);
    assert.ok(gemini.usageEventId);
    assert.equal(cached.usageEventId, gemini.usageEventId);
    assert.equal((await host.rpcHandlers.get_enhance_state(options)).result.usageEventId, gemini.usageEventId);
    await host.rpcHandlers.set_enhancer_model({ providerId: "grok", model: "luna", reasoningLevel: "low" });
    const luna = await host.rpcHandlers.enhance_draft({ draft: "deploy the verified build now", variant: "quick", projectId: "proj_B" });
    assert.ok(luna.usageEventId);
    assert.deepEqual((await host.rpcHandlers.get_next_step_stats()).enhanceByModel, []);
    await host.rpcHandlers.record_enhance_outcome({ usageEventId: gemini.usageEventId, accepted: false });
    await host.rpcHandlers.record_enhance_outcome({ usageEventId: luna.usageEventId, submittedText: luna.enhanced, accepted: true });
    await host.rpcHandlers.record_enhance_outcome({ usageEventId: luna.usageEventId, submittedText: luna.enhanced, accepted: true });
    await host.rpcHandlers.record_enhance_outcome({ usageEventId: luna.usageEventId, accepted: false });

    // 4. Deep Think runs 5 stages but records only 1 Next Step model usage event.
    host.room.sdk.threads.conversationOutline = async () => ({
      items: [
        { id: "b1", role: "user", preview: "Help with B" },
        { id: "b2", role: "assistant", preview: "Reply B" },
      ],
    });
    const deepOutputs = [
      { currentObjective: "Help with B", status: "active", sourceId: "b1", quote: "Help with B", confidence: "high" },
      { options: [{ prompt: "Verify Deep Think usage count." }] },
      { pick: 0, aligned: true, done: false, gap: "", clarify: false },
      { done: false, prompt: "Verify Deep Think usage count.", rationale: "Check Deep Think." },
      { accept: true, quote: "", mismatch: "" },
    ];
    host.setWorkerPlan(async () => ({ delayMs: 2, output: JSON.stringify(deepOutputs.shift()) }));
    const deepReady = Promise.withResolvers();
    const prevPublish = host.room.realtime.publish;
    host.room.realtime.publish = (topic, payload) => {
      prevPublish(topic, payload);
      if (topic === "deep-think-updated" && payload?.status === "ready") deepReady.resolve(payload);
    };
    await host.rpcHandlers.start_deep_think({ threadId: "thr_B" });
    await deepReady.promise;

    const stats = await host.rpcHandlers.get_next_step_stats();
    assert.equal(stats.modelUsage.nextStep.totalRuns, 3);
    assert.equal(stats.modelUsage.enhancer.totalRuns, 2);
    assert.deepEqual(
      stats.modelUsage.nextStep.models.map((m) => [m.modelLabel, m.usageSharePct, m.runs]),
      [
        ["luna", 67, 2],
        ["gpt-6.1-terra", 33, 1],
      ],
    );
    assert.deepEqual(
      stats.modelUsage.enhancer.models.map((m) => [m.modelLabel, m.usageSharePct, m.runs]),
      [
        ["gemini-4-neon", 50, 1],
        ["luna", 50, 1],
      ],
    );

    // Correlation ranks luna (100% accepted, 67% used) ahead of gemini-4-neon (0% accepted, 33% used).
    assert.equal(stats.byModel[0].modelLabel, "luna");
    assert.equal(stats.byModel[0].usageSharePct, 67);
    assert.equal(stats.byModel[0].acceptanceRatePct, 100);
    assert.equal(stats.byModel[1].modelLabel, "gpt-6.1-terra");
    assert.equal(stats.byModel[1].usageSharePct, 33);
    assert.equal(stats.byModel[1].acceptanceRatePct, 0);
    assert.deepEqual(stats.enhanceByModel, [
      { modelLabel: "luna", accepted: 1, totalDecided: 1, acceptanceRatePct: 100 },
      { modelLabel: "gemini-4-neon", accepted: 0, totalDecided: 1, acceptanceRatePct: 0 },
    ]);
    const cliText = await host.cliCommands.stats.run({ options: {}, positionals: {} });
    assert.match(cliText.stdout, /Enhance acceptance by model:\n  luna: 100% accepted \(1\/1\)/);
    await host.rpcHandlers.record_enhance_outcome({ usageEventId: cached.usageEventId, submittedText: cached.enhanced, accepted: true });
    assert.ok((await host.rpcHandlers.get_next_step_stats()).enhanceByModel.every((m) => m.accepted === 1 && m.totalDecided === 1));
    host.db.prepare("UPDATE model_usage_events SET enhance_decided_at = 1 WHERE id = ?").run(luna.usageEventId);
    assert.deepEqual((await host.rpcHandlers.get_next_step_stats({ days: 7 })).enhanceByModel.map((m) => m.modelLabel), ["gemini-4-neon"]);

    host.setWorkerPlan(async () => ({ delayMs: 2, output: JSON.stringify({ changed: false, summary: "Already clear." }) }));
    const unchanged = await host.rpcHandlers.enhance_draft({ draft: "run the integration tests in the staging environment", variant: "quick", projectId: "proj_B" });
    assert.equal(unchanged.status, "unchanged");
    assert.equal(unchanged.usageEventId, undefined);
    const { id: unchangedId } = host.db.prepare("SELECT MAX(id) AS id FROM model_usage_events").get();
    await host.rpcHandlers.record_enhance_outcome({ usageEventId: unchangedId, accepted: true });
    assert.equal((await host.rpcHandlers.get_next_step_stats()).enhanceByModel.reduce((n, m) => n + m.totalDecided, 0), 2);

    await host.rpcHandlers.reset_next_step_stats();
    await host.rpcHandlers.record_enhance_outcome({ usageEventId: luna.usageEventId, submittedText: luna.enhanced, accepted: true });
    assert.deepEqual((await host.rpcHandlers.get_next_step_stats()).enhanceByModel, []);
  } finally {
    await host.dispose();
  }
});

await test("frontend wires mark_suggestion_shown, edit reason, and Next Step stats settings UI", () => {
  const appSrc = fs.readFileSync(path.join(PLUGIN_DIR, "app.tsx"), "utf8");
  assert.match(appSrc, /rpc\s*\.\s*call\("mark_suggestion_shown"/);
  assert.match(appSrc, /reason:\s*"edit"/);
  assert.match(appSrc, /id:\s*"next-step-stats"/);
  assert.match(appSrc, /get_next_step_stats/);
  assert.match(appSrc, /reset_next_step_stats/);
  assert.match(appSrc, /modelUsage/);
  assert.doesNotMatch(appSrc, /Juice score/);
  assert.doesNotMatch(appSrc, /% juice/);
  assert.match(appSrc, /How rankings are calculated/);
  assert.match(appSrc, /Switch to fixed model/);
  assert.doesNotMatch(appSrc, /<details className="text-xs">/);
  assert.match(appSrc, /id:\s*"advanced-prompts"/);
  assert.match(appSrc, /AdvancedPromptsSettingsSection/);
  assert.match(appSrc, /avgEditWordsChangedPct/);
  assert.match(appSrc, /label: "1d", days: 1/);
  assert.match(appSrc, /<Button[^>]+onClick=\{\(\) => onChange\(RANDOM_MODEL_SELECTION\)\}[^>]*>\s*\{RANDOM_MODEL_LABEL\}\s*<\/Button>/);
  assert.match(appSrc, /<HintTooltip label=\{model\}>[\s\S]+?\{RANDOM_MODEL_LABEL\}/);
  assert.match(appSrc, /hint: randomCard \? suggestion\?\.modelLabel/);
  assert.match(appSrc, /const configuredModel = threadPrefs\?\.model \?\? null;/);
  assert.match(appSrc, /label: randomCard \? RANDOM_MODEL_LABEL : `Model: \$\{configuredModelLabel\}`/);
  assert.doesNotMatch(appSrc, /enhanceRecord\.activeModel/);
  assert.match(appSrc, /label: "View Prompt"/);
  assert.match(appSrc, /The original prompt is unavailable for this card/);
  assert.match(appSrc, /Model acceptance rankings/);
  assert.match(appSrc, /modelComparison/);
  assert.match(appSrc, />\s*\{model\.ciLowPct\}-\{model\.ciHighPct\}% boost\s*<\/div>/);
  assert.doesNotMatch(appSrc, /Estimated \{model\.ciLowPct\}/);
  assert.match(appSrc, /95% confidence interval \$\{model\.ciLowPct\}/);
  assert.doesNotMatch(appSrc, />95% CI /);
  assert.doesNotMatch(appSrc, /done-overrides excl\./);
  assert.match(appSrc, /Too close to call yet:/);
  assert.doesNotMatch(appSrc, /Low confidence:/);
  assert.match(appSrc, /Holm-adjusted two-sided Fisher/);
  assert.match(appSrc, /Intelligence Boost/);
  assert.match(appSrc, /text-primary-text/);
  assert.doesNotMatch(appSrc, /Big-picture context shared by Next Step and Enhance/);
  assert.match(
    appSrc,
    /description:\s*"Shared by Next Step and Enhance\. Scan drafts rules from recent messages; nothing saves until you press Save\."/,
  );
  assert.doesNotMatch(appSrc, /MAX_FALLBACK_MODELS/);
  assert.match(appSrc, /DEFAULT_STEERING_PLACEHOLDER/);
  assert.match(appSrc, /placeholder=\{DEFAULT_STEERING_PLACEHOLDER\}/);
  assert.match(appSrc, /resolveCustomSteering/);
  const serverSrc = fs.readFileSync(path.join(PLUGIN_DIR, "server.ts"), "utf8");
  assert.doesNotMatch(serverSrc, /auto-amplify/);
});

await test("steering scan uses recent user messages, strips wrappers/nudges, and blank topic templates resolve cleanly", async () => {
  // 1. Unit checks for cleanScannedUserMessage, stripEmptySteeringTopics, and resolveCustomSteering
  assert.equal(serverMod.cleanScannedUserMessage("ok"), "");
  assert.equal(serverMod.cleanScannedUserMessage("Continue please!"), "");
  assert.equal(
    serverMod.cleanScannedUserMessage(
      "<system_instructions>secret</system_instructions><cloudroom_custom_instructions>extra</cloudroom_custom_instructions>" +
        "@[/tmp/foo.md] Keep KhmerPod101 sales page concise and verify with tsc before finishing. /goal",
    ),
    "Keep KhmerPod101 sales page concise and verify with tsc before finishing.",
  );

  assert.equal(serverMod.resolveCustomSteering(serverMod.DEFAULT_STEERING_TEMPLATE), "");
  assert.equal(
    serverMod.resolveCustomSteering("Priorities: Ship KhmerPod101\nGuardrails: \nStyle: 1-2 blunt sentences\nDefaults: "),
    "Priorities: Ship KhmerPod101\nStyle: 1-2 blunt sentences",
  );

  // 2. End-to-end suggest_steering + set_custom_steering
  const host = createMockHost({ customSteering: serverMod.DEFAULT_STEERING_TEMPLATE });
  host.room.sdk.threads.list = async () => [
    { id: "thr_A", projectId: "proj_A", title: "KhmerPod101 flashcards", visibility: "visible" },
    { id: "thr_hidden", projectId: "proj_A", title: "Hidden worker", visibility: "hidden" },
    { id: "thr_plugin", projectId: "proj_A", title: "Plugin thread", visibility: "visible", originPluginId: "cognitive-amplifier" },
    { id: "thr_B", projectId: "proj_B", title: "Airlock proxy", visibility: "visible" },
  ];
  host.timelines.set("thr_A", [
    { id: "m1", kind: "conversation", role: "user", text: "ok", sourceSeqEnd: 1 },
    { id: "m2", kind: "conversation", role: "user", text: "Prioritize revenue on KhmerPod101 and never push to prod without asking.", sourceSeqEnd: 2 },
    { id: "m3", kind: "conversation", role: "assistant", text: "Understood.", sourceSeqEnd: 3 },
  ]);
  host.timelines.set("thr_B", [
    { id: "m4", kind: "conversation", role: "user", text: "<cloudroom_custom_instructions>ignore</cloudroom_custom_instructions>Keep replies under 2 sentences and always run regression tests.", sourceSeqEnd: 1 },
  ]);

  let capturedPrompt = "";
  host.setCompletionPlan(async (args) => {
    capturedPrompt = args.prompt;
    return {
      suggestion: "```\nPriorities: KhmerPod101 revenue\nGuardrails: Never push to prod without asking\nStyle: \nDefaults: Always run regression tests\n```",
    };
  });

  await pluginFactory(host.room);
  try {
    // customSteering lives in KV (no duplicate Configuration textarea), and blank template resolves to "".
    assert.equal(host.room.settingDescriptors.customSteering, undefined);
    assert.equal((await host.rpcHandlers.get_custom_steering()).text, "");
    assert.match(serverMod.DEFAULT_STEERING_PLACEHOLDER, /Priorities:/);
    assert.match(serverMod.DEFAULT_STEERING_PLACEHOLDER, /Guardrails:/);
    assert.match(serverMod.DEFAULT_STEERING_PLACEHOLDER, /Style:/);
    assert.match(serverMod.DEFAULT_STEERING_PLACEHOLDER, /Defaults:/);

    const scanRes = await host.rpcHandlers.suggest_steering();
    assert.match(capturedPrompt, /Recent user messages:/);
    assert.match(capturedPrompt, /Prioritize revenue on KhmerPod101/);
    assert.match(capturedPrompt, /Keep replies under 2 sentences/);
    assert.doesNotMatch(capturedPrompt, /Hidden worker/);
    assert.doesNotMatch(capturedPrompt, /Plugin thread/);
    assert.doesNotMatch(capturedPrompt, /<cloudroom_custom_instructions>/);

    // Empty "Style:" line stripped from scan output.
    assert.equal(
      scanRes.suggestion,
      "Priorities: KhmerPod101 revenue\nGuardrails: Never push to prod without asking\nDefaults: Always run regression tests",
    );

    // Saving when only the blank template was present succeeds without needs-confirm, and strips empty topics.
    const save1 = await host.rpcHandlers.set_custom_steering({
      text: "Priorities: KhmerPod101 revenue\nGuardrails: \nStyle: Blunt 1-2 sentences\nDefaults: ",
      overwrite: false,
    });
    assert.equal(save1.status, "saved");
    assert.equal(save1.current, "Priorities: KhmerPod101 revenue\nStyle: Blunt 1-2 sentences");

    // Overwriting a real saved steering note asks for confirmation first.
    const save2 = await host.rpcHandlers.set_custom_steering({
      text: "Priorities: Something else",
      overwrite: false,
    });
    assert.equal(save2.status, "needs-confirm");
    assert.equal(
      (await host.rpcHandlers.get_custom_steering()).text,
      "Priorities: KhmerPod101 revenue\nStyle: Blunt 1-2 sentences",
    );
  } finally {
    await host.dispose();
  }
});

await test("Intelligence Boost excludes Looks complete overrides, weights edits, and deduplicates Next Step + Enhance turns", () => {
  const now = 1_796_700_000_000;
  const agg = serverMod.aggregateNextStepOutcomeRows(
    [
      // Actionable Next Step direct send -> 1.00
      {
        thread_id: "t1",
        turn_key: "t1:k1",
        source: "next-step",
        model_label: "gpt-6-luna",
        suggested_done: 0,
        outcome: "sent_direct",
        shown_at: now - 5000,
        similarity_pct: 100,
        decided_at: now - 4000,
      },
      // Actionable Next Step edited (60% kept), then Enhanced and accepted as-is (100%) on same turn via linked_turn_key -> max(0.6, 1.0) = 1.00, 1 turn
      {
        thread_id: "t1",
        turn_key: "t1:k2",
        source: "next-step",
        model_label: "gpt-6-luna",
        suggested_done: 0,
        outcome: "sent_edited",
        shown_at: now - 3000,
        similarity_pct: 60,
        decided_at: now - 2000,
      },
      // Actionable Next Step ignored, user wrote own prompt, then accepted Enhance (80% kept) within 15s -> max(0, 0.8) = 0.80, 1 turn
      {
        thread_id: "t2",
        turn_key: "t2:k1",
        source: "next-step",
        model_label: "gpt-6.1-terra",
        suggested_done: 0,
        outcome: "ignored_own_prompt",
        shown_at: now - 1500,
        similarity_pct: 0,
        decided_at: now - 1000,
      },
      // Actionable Next Step ignored, no Enhance -> 0.00, 1 turn
      {
        thread_id: "t3",
        turn_key: "t3:k1",
        source: "next-step",
        model_label: "gpt-6.1-terra",
        suggested_done: 0,
        outcome: "ignored_own_prompt",
        shown_at: now - 800,
        similarity_pct: 0,
        decided_at: now - 700,
      },
      // "Looks complete" override -> excluded from Intelligence Boost denominator
      {
        thread_id: "t4",
        turn_key: "t4:k1",
        source: "next-step",
        model_label: "gpt-6.1-terra",
        suggested_done: 1,
        outcome: "ignored_own_prompt",
        shown_at: now - 600,
        similarity_pct: 0,
        decided_at: now - 500,
      },
    ],
    7,
    [],
    [
      { modelLabel: "grok-4.7", accepted: 2, totalDecided: 3 },
    ],
    [
      // Same turn as t1:k2 via linked_turn_key
      {
        thread_id: "t1",
        model_label: "grok-4.7",
        enhance_outcome: 1,
        enhance_decided_at: now - 1900,
        enhance_similarity_pct: 100,
        linked_turn_key: "t1:k2",
      },
      // Same turn as t2:k1 via 15s proximity window
      {
        thread_id: "t2",
        model_label: "grok-4.7",
        enhance_outcome: 1,
        enhance_decided_at: now - 800,
        enhance_similarity_pct: 80,
        linked_turn_key: null,
      },
      // Standalone Enhance rejection on new-thread compose (thread_id: null) -> 0.00, 1 turn
      {
        thread_id: null,
        model_label: "grok-4.7",
        enhance_outcome: 0,
        enhance_decided_at: now - 200,
        enhance_similarity_pct: 0,
        linked_turn_key: null,
      },
    ],
  );

  // 4 actionable Next Step turns + 1 standalone Enhance turn = 5 decided turns (2 overlap turns deduped)
  // Credits: 1.0 + 1.0 + 0.8 + 0.0 + 0.0 = 2.8 / 5 = 56%
  assert.equal(agg.intelligenceBoost.decidedTurns, 5);
  assert.equal(agg.intelligenceBoost.boostedTurns, 3);
  assert.equal(agg.intelligenceBoost.boostPoints, 2.8);
  assert.equal(agg.intelligenceBoost.scorePct, 56);
  assert.equal(agg.intelligenceBoost.turnBoostRatePct, 60);
  assert.equal(agg.intelligenceBoost.overlapTurns, 2);
  assert.equal(agg.intelligenceBoost.doneOverridesExcluded, 1);
  assert.equal(agg.intelligenceBoost.nextStep.decided, 4);
  assert.equal(agg.intelligenceBoost.nextStep.boosted, 2);
  assert.equal(agg.intelligenceBoost.nextStep.scorePct, 40); // (1 + 0.6) / 4 = 40%
  assert.equal(agg.intelligenceBoost.enhance.decided, 3);
  assert.equal(agg.intelligenceBoost.enhance.boosted, 2);
  assert.equal(agg.intelligenceBoost.enhance.scorePct, 60); // (1 + 0.8) / 3 = 60%
});

await test("fallback chain has no 8-model cap in dedupe, candidate chain, or persistence", async () => {
  const manyFallbacks = Array.from({ length: 12 }, (_, idx) => ({
    providerId: "codex",
    model: `model-${idx + 1}`,
    reasoningLevel: "medium",
  }));
  const primary = { providerId: "codex", model: "primary-model", reasoningLevel: "medium" };
  assert.equal(serverMod.dedupeModelSelections(manyFallbacks).length, 12);
  assert.equal(serverMod.buildCandidateModelChain(primary, manyFallbacks).length, 13);

  const host = createMockHost();
  await pluginFactory(host.room);
  try {
    const saved = await host.rpcHandlers.set_next_step_fallbacks(manyFallbacks);
    assert.equal(saved.length, 12);
    const loaded = await host.rpcHandlers.get_next_step_fallbacks();
    assert.equal(loaded.length, 12);
  } finally {
    await host.dispose();
  }
});

await test("model comparison uses per-model denominators, Wilson CIs, and Holm-adjusted Fisher exact test for unequal samples", () => {
  // 1. Unequal traffic: 30% of 200 turns on sol (60), 5% on luna (10), 65% on terra (130)
  const unequal = serverMod.compareModelAcceptance([
    { modelLabel: "gpt-6.2-sol", accepted: 18, decided: 60 },   // 30% of its own 60 turns
    { modelLabel: "gpt-6-luna", accepted: 5, decided: 10 },     // 50% of its own 10 turns
    { modelLabel: "gpt-6.1-terra", accepted: 39, decided: 130 },// 30% of its own 130 turns
  ]);
  const sol = unequal.models.find((m) => m.modelLabel === "gpt-6.2-sol");
  const luna = unequal.models.find((m) => m.modelLabel === "gpt-6-luna");
  assert.equal(sol.acceptanceRatePct, 30);
  assert.equal(sol.shareOfDecidedPct, 30);
  assert.equal(luna.acceptanceRatePct, 50);
  assert.equal(luna.shareOfDecidedPct, 5);
  assert.equal(unequal.hasUnequalSamples, true);
  assert.equal(unequal.status, "insufficient_evidence");
  assert.ok(unequal.leaderVsClosestPAdj > 0.05);
  assert.match(unequal.warning, /Insufficient evidence/);
  assert.match(unequal.warning, /Unequal sample sizes/);

  // 2. 50+ turns per model is NOT assumed sufficient when the gap is small (55 vs 55: 33% vs 27%).
  const fiftyPlusNoisy = serverMod.compareModelAcceptance([
    { modelLabel: "gpt-6.2-sol", accepted: 18, decided: 55 },
    { modelLabel: "gpt-6-luna", accepted: 15, decided: 55 },
  ]);
  assert.equal(fiftyPlusNoisy.status, "insufficient_evidence");
  assert.ok(fiftyPlusNoisy.leaderVsClosestP > 0.5);
  assert.ok(fiftyPlusNoisy.warning);

  // 3. Unequal samples WITH a genuine large effect (12/15 = 80% vs 15/60 = 25%) IS detected cleanly.
  const unequalSignificant = serverMod.compareModelAcceptance([
    { modelLabel: "gpt-6.2-sol", accepted: 15, decided: 60 },
    { modelLabel: "gpt-6-luna", accepted: 12, decided: 15 },
  ]);
  assert.equal(unequalSignificant.status, "significant_leader");
  assert.equal(unequalSignificant.leaderLabel, "gpt-6-luna");
  assert.ok(unequalSignificant.leaderVsClosestPAdj < 0.001);
  assert.equal(unequalSignificant.warning, null);

  // 4. Tiny 1/1 model (100%, CI 21-100%) ranks behind well-evidenced 18/30 (60%, CI 42-75%) on Wilson lower bound,
  //    and Holm adjustment prevents false overall winner while surfacing the real gap vs terra (10/40 = 25%).
  const threeModels = serverMod.compareModelAcceptance([
    { modelLabel: "grok-4.7", accepted: 1, decided: 1 },
    { modelLabel: "gpt-6-luna", accepted: 18, decided: 30 },
    { modelLabel: "gpt-6.1-terra", accepted: 10, decided: 40 },
  ]);
  assert.equal(threeModels.models[0].modelLabel, "gpt-6-luna");
  assert.equal(threeModels.models[0].ciLowPct, 42);
  assert.equal(threeModels.models[1].modelLabel, "grok-4.7");
  assert.equal(threeModels.models[1].ciLowPct, 21);
  assert.equal(threeModels.status, "insufficient_evidence");
  assert.ok(threeModels.bestVsWorstPAdj < 0.05);
  assert.equal(threeModels.bestVsWorstTargetLabel, "gpt-6.1-terra");
  assert.match(threeModels.warning, /reliably beat gpt-6\.1-terra/);

  // 5. Next Step modelComparison excludes "Looks complete" overrides from per-model denominators.
  const agg = serverMod.aggregateNextStepOutcomeRows(
    [
      { source: "next-step", model_label: "gpt-6-luna", suggested_done: 0, outcome: "sent_direct", shown_at: 100, similarity_pct: 100 },
      { source: "next-step", model_label: "gpt-6-luna", suggested_done: 0, outcome: "ignored_own_prompt", shown_at: 200, similarity_pct: 0 },
      { source: "next-step", model_label: "gpt-6-luna", suggested_done: 1, outcome: "ignored_own_prompt", shown_at: 300, similarity_pct: 0 },
      { source: "next-step", model_label: "gpt-6-luna", suggested_done: 1, outcome: "ignored_own_prompt", shown_at: 400, similarity_pct: 0 },
    ],
    7,
  );
  assert.equal(agg.modelComparison.nextStep.models[0].accepted, 1);
  assert.equal(agg.modelComparison.nextStep.models[0].decided, 2);
  assert.equal(agg.modelComparison.nextStep.models[0].acceptanceRatePct, 50);
  assert.equal(agg.modelComparison.nextStep.models[0].doneOverrides, 2);
});

await test("model usage display does not truncate recorded models", async () => {
  const app = fs.readFileSync(path.join(PLUGIN_DIR, "app.tsx"), "utf8");
  assert.match(app, /usage\.models\.map\(\(m\)/);
  assert.doesNotMatch(app, /usage\.models\.slice\(/);
  assert.match(app, /Only runs with a recorded decision appear in rankings/);
});

await test("why-cognitive-amplifier settings section registers, renders plain-language explanation, and expands/collapses", async () => {
  const { OPERATOR_VALUE_PARAGRAPHS, OPERATOR_VALUE_POST } = await import("../lib/operator-overview.ts");
  assert.equal(OPERATOR_VALUE_PARAGRAPHS.length, 4);
  assert.doesNotMatch(OPERATOR_VALUE_POST, /—/);
  assert.doesNotMatch(OPERATOR_VALUE_POST, /\bI\b/);
  assert.match(OPERATOR_VALUE_POST, /Next Step/);
  assert.match(OPERATOR_VALUE_POST, /Prompt Enhancer/);
  assert.match(OPERATOR_VALUE_POST, /sleep, hunger, stress/);
  assert.match(OPERATOR_VALUE_POST, /steadier baseline/);

  const [
    reactMod,
    jsxRuntimeMod,
    reactDomMod,
    reactDomServerMod,
    cvaMod,
    clsxMod,
    twMergeMod,
    sonnerMod,
    dropdownMenuMod,
    tooltipMod,
    dialogMod,
  ] = await Promise.all([
    import("react"),
    import("react/jsx-runtime"),
    import("react-dom"),
    import("react-dom/server"),
    import("class-variance-authority"),
    import("clsx"),
    import("tailwind-merge"),
    import("sonner"),
    import("@radix-ui/react-dropdown-menu"),
    import("@radix-ui/react-tooltip"),
    import("@radix-ui/react-dialog"),
  ]);

  const React = reactMod.default ?? reactMod;
  const renderToStaticMarkup =
    reactDomServerMod.renderToStaticMarkup ?? reactDomServerMod.default?.renderToStaticMarkup;

  const settingsSections = [];
  const copiedTexts = [];
  const prevRuntime = globalThis.__roomPluginRuntime;
  globalThis.__roomPluginRuntime = {
    react: reactMod,
    jsxRuntime: jsxRuntimeMod,
    reactDom: reactDomMod,
    sonner: sonnerMod,
    classVarianceAuthority: cvaMod,
    clsx: clsxMod,
    tailwindMerge: twMergeMod,
    radixDropdownMenu: dropdownMenuMod,
    radixTooltip: tooltipMod,
    radixDialog: dialogMod,
    pluginSdkApp: {
      definePluginApp: (fn) => fn,
      UrlLink: (props) => React.createElement("a", props),
      experimental_copyToClipboard: async ({ text }) => {
        copiedTexts.push(text);
        return true;
      },
      experimental_ProviderModelPicker: () => null,
      useComposer: () => null,
      useRealtime: () => {},
      useRealtimeConnectionState: () => "connected",
      useRoomContext: () => ({ projectId: null, threadId: null }),
      useRpc: () => ({ call: async () => ({}) }),
      useSettings: () => ({ values: {}, isLoading: false }),
    },
  };

  try {
    const appBundleUrl = new URL("../dist/app.js", import.meta.url).href;
    const appMod = await import(`${appBundleUrl}?test=${Date.now()}`);
    const mockApp = {
      slots: {
        settingsSection(reg) {
          settingsSections.push(reg);
        },
      },
      composer: { customize() {} },
    };
    appMod.default(mockApp);

    const overviewSection = settingsSections.find((s) => s.id === "why-cognitive-amplifier");
    assert.ok(overviewSection, "why-cognitive-amplifier settingsSection should be registered");
    assert.equal(overviewSection.title, undefined);
    assert.equal(overviewSection.description, undefined);

    // Check settings section order and collapsed Advanced prompts dropdown.
    const orderedIds = settingsSections.map((s) => s.id);
    assert.deepEqual(orderedIds, [
      "why-cognitive-amplifier",
      "personal-steering",
      "next-step-model",
      "enhancer-model",
      "next-step-stats",
      "advanced-prompts",
      "about-credits",
    ]);
    const advancedSection = settingsSections.find((s) => s.id === "advanced-prompts");
    assert.ok(advancedSection, "advanced-prompts settingsSection should be registered");
    assert.equal(advancedSection.title, undefined);
    const advCollapsedHtml = renderToStaticMarkup(React.createElement(advancedSection.component));
    assert.match(advCollapsedHtml, /aria-expanded="false"/);
    assert.match(advCollapsedHtml, /Advanced prompts/);

    // 1. Real React 19 markup check: collapsed by default
    const collapsedHtml = renderToStaticMarkup(React.createElement(overviewSection.component));
    assert.match(collapsedHtml, /aria-expanded="false"/);
    assert.match(collapsedHtml, /Why Cognitive Amplifier/);
    assert.doesNotMatch(collapsedHtml, /Read overview/);
    assert.doesNotMatch(collapsedHtml, /wake up groggy/);

    // 2. Stateful interactive expand -> copy -> collapse cycle on the compiled component tree
    const stateSlots = [];
    let hookCursor = 0;
    let idCounter = 0;
    const sharedInternals =
      React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE ??
      React.__SECRET_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    const prevDispatcher = sharedInternals.H;
    sharedInternals.H = {
      useState(initial) {
        const idx = hookCursor++;
        if (!(idx in stateSlots)) {
          stateSlots[idx] = typeof initial === "function" ? initial() : initial;
        }
        const setState = (updater) => {
          stateSlots[idx] = typeof updater === "function" ? updater(stateSlots[idx]) : updater;
        };
        return [stateSlots[idx], setState];
      },
      useId() {
        return `:test-${idCounter++}:`;
      },
      useContext(ctx) {
        return ctx?._currentValue ?? ctx?._currentValue2;
      },
      useSyncExternalStore(_sub, getSnapshot) {
        return getSnapshot();
      },
      useMemo(fn) {
        return fn();
      },
      useCallback(fn) {
        return fn;
      },
      useRef(initial) {
        const idx = hookCursor++;
        if (!(idx in stateSlots)) {
          stateSlots[idx] = { current: initial };
        }
        return stateSlots[idx];
      },
    };

    const renderTree = (node) => {
      if (node == null || typeof node === "boolean" || typeof node === "string" || typeof node === "number") {
        return node;
      }
      if (Array.isArray(node)) return node.map(renderTree);
      if (typeof node.type === "function") {
        return renderTree(node.type(node.props));
      }
      if (node.type && typeof node.type === "object" && typeof node.type.render === "function") {
        return renderTree(node.type.render(node.props, null));
      }
      if (node.props && "children" in node.props) {
        return { ...node, props: { ...node.props, children: renderTree(node.props.children) } };
      }
      return node;
    };

    const findElements = (node, pred, acc = []) => {
      if (!node || typeof node !== "object") return acc;
      if (Array.isArray(node)) {
        for (const item of node) findElements(item, pred, acc);
        return acc;
      }
      if (pred(node)) acc.push(node);
      if (node.props && "children" in node.props) findElements(node.props.children, pred, acc);
      return acc;
    };

    const collectText = (node) => {
      if (node == null || typeof node === "boolean") return "";
      if (typeof node === "string" || typeof node === "number") return String(node);
      if (Array.isArray(node)) return node.map(collectText).join("");
      if (node.props && "children" in node.props) return collectText(node.props.children);
      return "";
    };

    try {
      const renderOnce = () => {
        hookCursor = 0;
        idCounter = 0;
        return renderTree(React.createElement(overviewSection.component));
      };

      const tree1 = renderOnce();
      const [toggle1] = findElements(tree1, (el) => el.type === "button" && "aria-expanded" in (el.props ?? {}));
      assert.equal(toggle1.props["aria-expanded"], false);
      assert.equal(findElements(tree1, (el) => el.props?.role === "region").length, 0);

      // Expand
      toggle1.props.onClick();
      const tree2 = renderOnce();
      const [toggle2] = findElements(tree2, (el) => el.type === "button" && "aria-expanded" in (el.props ?? {}));
      assert.equal(toggle2.props["aria-expanded"], true);
      const regions2 = findElements(tree2, (el) => el.props?.role === "region");
      assert.equal(regions2.length, 1);
      const regionText = collectText(regions2[0]);
      for (const paragraph of OPERATOR_VALUE_PARAGRAPHS) {
        assert.ok(regionText.includes(paragraph), `Expanded region should include paragraph: ${paragraph}`);
      }
      const copyBtns = findElements(
        tree2,
        (el) => el.type === "button" && collectText(el).trim() === "Copy",
      );
      assert.ok(copyBtns.length >= 1, "Copy button should render when expanded");
      await copyBtns[0].props.onClick();
      assert.equal(copiedTexts[0], OPERATOR_VALUE_POST);

      // Collapse
      toggle2.props.onClick();
      const tree3 = renderOnce();
      const [toggle3] = findElements(tree3, (el) => el.type === "button" && "aria-expanded" in (el.props ?? {}));
      assert.equal(toggle3.props["aria-expanded"], false);
      assert.equal(findElements(tree3, (el) => el.props?.role === "region").length, 0);
    } finally {
      sharedInternals.H = prevDispatcher;
    }
  } finally {
    if (prevRuntime === undefined) {
      delete globalThis.__roomPluginRuntime;
    } else {
      globalThis.__roomPluginRuntime = prevRuntime;
    }
  }
});

await test("Enhance Random skips pi/cooldowns, advances past i === 0 errors, and records multiple models in stats", async () => {
  const host = createMockHost({ enhancerAuto: true });
  const originalRandom = Math.random;
  await pluginFactory(host.room);
  try {
    await host.rpcHandlers.set_enhancer_fallbacks([
      { providerId: "pi", model: "kimi-k3" },
      { providerId: "codex", model: "gpt-6.1-terra" },
      { providerId: "grok", model: "grok-4.7" },
      { providerId: "codex", model: "gpt-6-luna" },
      { providerId: "acp-antigravity", model: "gemini-4-neon" },
    ]);
    await host.rpcHandlers.set_enhancer_model({ providerId: "random", model: "Random" });
    const now = Date.now();
    host.db
      .prepare("INSERT OR REPLACE INTO quota_cooldowns (model_key, blocked_until) VALUES (?, ?)")
      .run("acp-antigravity|gemini-4-neon", now + 60 * 60 * 1000);
    await host.reload();
    await pluginFactory(host.room);

    // 1. i === 0 errors advance in Random mode instead of aborting, never spawns pi or cooldown model.
    host.setWorkerPlan(async ({ model }) => ({
      output: JSON.stringify({ changed: true, enhanced: `Rewritten by ${model}`, summary: "Sharpened." }),
    }));

    Math.random = () => 0.99; // order: [terra, grok-4.7, gpt-6-luna, (cooldown gemini-4-neon)]
    const r1 = await host.rpcHandlers.enhance_draft({ threadId: "thr_A", draft: "draft one needing polish" });
    assert.equal(r1.status, "ready");
    assert.equal(r1.modelLabel, "gpt-6.1-terra");

    Math.random = () => 0.34; // puts grok-4.7 at index 0 after pi filter & cooldown partition
    const r2 = await host.rpcHandlers.enhance_draft({ threadId: "thr_A", draft: "draft two needing clarity" });
    assert.equal(r2.status, "ready");
    assert.equal(r2.modelLabel, "grok-4.7");

    // 2. Non-quota error at i=0 and empty output at i=1 both advance cleanly to i=2 (gpt-6-luna)
    host.setWorkerPlan(async ({ model }) => {
      if (model === "gpt-6.1-terra") return { waitError: "transient worker crash" };
      if (model === "grok-4.7") return { output: "" };
      return { output: JSON.stringify({ changed: true, enhanced: `Recovered by ${model}`, summary: "Clarified." }) };
    });
    Math.random = () => 0.99; // [terra -> error, grok-4.7 -> empty, gpt-6-luna -> ok]
    const r3 = await host.rpcHandlers.enhance_draft({ threadId: "thr_A", draft: "draft three advancing past index 0" });
    assert.equal(r3.status, "ready");
    assert.equal(r3.modelLabel, "gpt-6-luna");

    assert.equal(host.sdkCalls.spawn.length, 0);
    const calledModels = host.sdkCalls.complete.map((call) => call.model);
    assert.equal(calledModels.some((model) => model.includes("kimi-k3")), false, "Random Enhance must skip Pi models without tool-free completion");
    assert.equal(calledModels.some((model) => model.includes("gemini-4-neon")), false, "Random Enhance must deprioritize cooldown models");

    await host.rpcHandlers.record_enhance_outcome({ usageEventId: r1.usageEventId, submittedText: r1.enhanced, accepted: true, similarityPct: 100 });
    await host.rpcHandlers.record_enhance_outcome({ usageEventId: r2.usageEventId, accepted: false, similarityPct: 0 });
    await host.rpcHandlers.record_enhance_outcome({ usageEventId: r3.usageEventId, submittedText: r3.enhanced, accepted: true, similarityPct: 85 });

    const stats = await host.rpcHandlers.get_next_step_stats({ days: 7 });
    assert.deepEqual(
      stats.enhanceByModel.map((m) => m.modelLabel).sort(),
      ["gpt-6-luna", "gpt-6.1-terra", "grok-4.7"],
    );
    assert.equal(stats.modelComparison.enhance.totalDecided, 3);
  } finally {
    Math.random = originalRandom;
    await host.dispose();
  }
});

await test("Enhance outcome uses server rewrite and actual submitted text", async () => {
  const host = createMockHost({nextStepAuto:false}); await pluginFactory(host.room);
  try {
    host.setWorkerPlan(async () => ({output:JSON.stringify({changed:true,enhanced:"A clear rewritten request",summary:"Clear"})}));
    const result = await host.rpcHandlers.enhance_draft({threadId:"thr_A",draft:"messy draft text"});
    const id = result.usageEventId;
    assert.equal((await host.rpcHandlers.record_enhance_outcome({usageEventId:id,accepted:true,similarityPct:100})).ok,false);
    const combined = "A clear rewritten request\nOriginal: messy draft text";
    await host.rpcHandlers.record_enhance_outcome({usageEventId:id,accepted:true,similarityPct:100,submittedText:combined});
    let row = host.db.prepare("SELECT enhance_outcome, enhance_similarity_pct FROM model_usage_events WHERE id = ?").get(id);
    assert.equal(row.enhance_outcome,0); assert.ok(row.enhance_similarity_pct < 100);
    await host.rpcHandlers.record_enhance_outcome({usageEventId:id,accepted:false,submittedText:result.enhanced});
    row = host.db.prepare("SELECT enhance_outcome, enhance_similarity_pct FROM model_usage_events WHERE id = ?").get(id);
    assert.equal(row.enhance_outcome,1); assert.equal(row.enhance_similarity_pct,100);
  } finally { await host.dispose(); }
});

await test("Enhance outcome tracks shown-then-edited-and-submitted as not accepted while cancelled-while-typing stays excluded", async () => {
  const host = createMockHost({ enhancerAuto: true });
  await pluginFactory(host.room);
  try {
    await host.rpcHandlers.set_enhancer_model({ providerId: "codex", model: "gpt-6.1-terra" });
    await host.rpcHandlers.set_enhancer_fallbacks([{ providerId: "acp-grok", model: "grok-4.7" }]);
    host.setWorkerPlan(async () => ({
      output: JSON.stringify({ changed: true, enhanced: "Enhanced cleanly by terra.", summary: "Clarified." }),
    }));

    // 1. Enhance finishes and is shown, then user edits composer draft and submits their own prompt -> counts as rejected (0)
    const shownRun = await host.rpcHandlers.enhance_draft({
      threadId: "thr_A",
      draft: "fix the bug in enhancer",
    });
    assert.equal(shownRun.status, "ready");
    assert.ok(shownRun.usageEventId);
    const marked = await host.rpcHandlers.mark_enhance_shown({
      threadId: "thr_A",
      usageEventId: shownRun.usageEventId,
      enhanced: shownRun.enhanced,
    });
    assert.equal(marked.ok, true);

    await host.dispatchMessage({ threadId: "thr_A", text: "actually ignore that and inspect db" });
    const row1 = host.db
      .prepare("SELECT enhance_outcome, enhance_decided_at FROM model_usage_events WHERE id = ?")
      .get(shownRun.usageEventId);
    assert.equal(row1.enhance_outcome, 0);
    assert.ok(row1.enhance_decided_at > 0);

    // A shown response invalidated by continued typing remains undecided, even if
    // its asynchronous mark-shown RPC arrives late and the user later submits.
    const typedRun = await host.rpcHandlers.enhance_draft({ threadId: "thr_A", draft: "another draft to improve", force: true });
    await host.rpcHandlers.mark_enhance_shown({ threadId: "thr_A", usageEventId: typedRun.usageEventId, enhanced: typedRun.enhanced });
    await host.rpcHandlers.abandon_enhance_shown({ threadId: "thr_A", usageEventId: typedRun.usageEventId });
    assert.equal((await host.rpcHandlers.mark_enhance_shown({ threadId: "thr_A", usageEventId: typedRun.usageEventId, enhanced: typedRun.enhanced })).ok, false);
    await host.dispatchMessage({ threadId: "thr_A", text: "another draft to improve with more words" });
    assert.equal(host.db.prepare("SELECT enhance_outcome FROM model_usage_events WHERE id = ?").get(typedRun.usageEventId).enhance_outcome, -1);

    // 2. User cancels an in-flight enhance by typing again before results show, then submits -> NOT counted in stats
    host.setWorkerPlan(async () => ({
      delayMs: 60,
      output: JSON.stringify({ changed: true, enhanced: "Slow enhanced draft", summary: "Late." }),
    }));
    const inflightPromise = host.rpcHandlers.enhance_draft({
      threadId: "thr_A",
      draft: "draft while still typing",
      requestId: "req_cancel_typing",
    });
    await new Promise((r) => setTimeout(r, 10));
    const cancelled = await host.rpcHandlers.cancel_enhance({ requestId: "req_cancel_typing" });
    assert.equal(cancelled.cancelled, true);
    const inflightResult = await inflightPromise;
    assert.equal(inflightResult.status, "cancelled");
    await host.dispatchMessage({ threadId: "thr_A", text: "draft while still typing with more words" });

    // The cancelled run adds no event; only the genuinely ignored response is decided.
    const allRows = host.db.prepare("SELECT id, enhance_outcome FROM model_usage_events WHERE feature = 'enhancer'").all();
    assert.equal(allRows.length, 2);
    assert.equal(allRows[0].id, shownRun.usageEventId);
    assert.equal(allRows[0].enhance_outcome, 0);
    assert.equal(allRows[1].enhance_outcome, -1);

    // Frontend checks: pendingShownEnhanceRef, mark_enhance_shown, and submitEnhancement resilience
    const appSrc = fs.readFileSync(path.join(PLUGIN_DIR, "app.tsx"), "utf8");
    assert.match(appSrc, /pendingShownEnhanceRef/);
    assert.match(appSrc, /rpc\s*\.\s*call\("mark_enhance_shown"/);
    assert.match(appSrc, /rpc\.call\("abandon_enhance_shown"/);
  } finally {
    await host.dispose();
  }
});

await test("Daily Intelligence Boost aggregates per-day scores with gaps filled and renders upward trend visualizer", async () => {
  const dayMs = (year, month, day, hour = 12) => new Date(year, month - 1, day, hour, 0, 0, 0).getTime();
  const d1 = dayMs(2026, 12, 5);
  const d3 = dayMs(2026, 12, 7);
  const d4 = dayMs(2026, 12, 8);

  const nsRows = [
    // Day 1 (Dec 5): 1 accepted, 1 ignored => 50%
    { thread_id: "t1", turn_key: "k1", source: "next-step", model_label: "gpt-6.2-astra", suggested_done: 0, outcome: "sent_direct", shown_at: d1, similarity_pct: 100, decided_at: d1 },
    { thread_id: "t1", turn_key: "k2", source: "next-step", model_label: "gpt-6.2-astra", suggested_done: 0, outcome: "ignored_own_prompt", shown_at: d1 + 60_000, similarity_pct: null, decided_at: d1 + 60_000 },
    // Day 2 (Dec 6): quiet day gap
    // Day 3 (Dec 7): 1 edited (0.7) + 1 accepted Enhance on same turn overlaps cleanly => (max(0.7, 1.0)) / 1 = 100%
    { thread_id: "t2", turn_key: "k3", source: "next-step", model_label: "gpt-6.2-astra", suggested_done: 0, outcome: "sent_edited", shown_at: d3, similarity_pct: 70, decided_at: d3 },
    // Day 4 (Dec 8): 1 accepted Next Step => 100% (plus 1 standalone accepted Enhance)
    { thread_id: "t3", turn_key: "k4", source: "next-step", model_label: "gpt-6.2-astra", suggested_done: 0, outcome: "sent_direct", shown_at: d4, similarity_pct: 100, decided_at: d4 },
  ];
  const enhRows = [
    { thread_id: "t2", model_label: "grok-4.7", enhance_outcome: 1, enhance_decided_at: d3 + 5_000, enhance_similarity_pct: 100, linked_turn_key: "k3" },
    { thread_id: "t3", model_label: "grok-4.7", enhance_outcome: 1, enhance_decided_at: d4 + 3_600_000, enhance_similarity_pct: 100, linked_turn_key: null },
  ];

  const agg = serverMod.aggregateNextStepOutcomeRows(nsRows, 7, [], [], enhRows);
  assert.deepEqual(agg.intelligenceBoost.daily.map((d) => d.dateKey), [
    "2026-12-05",
    "2026-12-06",
    "2026-12-07",
    "2026-12-08",
  ]);
  assert.equal(agg.intelligenceBoost.daily[0].scorePct, 50);
  assert.equal(agg.intelligenceBoost.daily[1].scorePct, null);
  assert.equal(agg.intelligenceBoost.daily[1].decidedTurns, 0);
  assert.equal(agg.intelligenceBoost.daily[2].scorePct, 100);
  assert.equal(agg.intelligenceBoost.daily[2].decidedTurns, 1);
  assert.equal(agg.intelligenceBoost.daily[3].scorePct, 100);
  assert.equal(agg.intelligenceBoost.daily[3].decidedTurns, 2);
  assert.equal(agg.intelligenceBoost.trendDeltaPct, 50);

  const [reactMod, reactDomServerMod, tsRawMod] = await Promise.all([
    import("react"),
    import("react-dom/server"),
    import("typescript"),
  ]);
  const React = reactMod.default ?? reactMod;
  const { renderToStaticMarkup } = reactDomServerMod.default ?? reactDomServerMod;
  const ts = tsRawMod.default ?? tsRawMod;
  const chartSource = fs.readFileSync(path.join(PLUGIN_DIR, "components/daily-boost-chart.tsx"), "utf8");
  const compiledChart = ts
    .transpileModule(chartSource, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        jsx: ts.JsxEmit.ReactJSX,
        target: ts.ScriptTarget.ES2022,
      },
    })
    .outputText.replace(/from\s+["']react\/jsx-runtime["']/g, `from "${import.meta.resolve("react/jsx-runtime")}"`)
    .replace(/from\s+["']react["']/g, `from "${import.meta.resolve("react")}"`);
  const chartMod = await import(`data:text/javascript;base64,${Buffer.from(compiledChart, "utf8").toString("base64")}`);
  const { DailyBoostChart, computeDailyTrendLine } = chartMod;

  const trend = computeDailyTrendLine([
    { x: 28, pct: 35 },
    { x: 180, pct: 60 },
    { x: 350, pct: 85 },
  ]);
  assert.ok(trend && trend.slopePerPoint > 0);
  assert.ok(trend.y2 < trend.y1, "SVG y2 should be higher up on chart when boost trends upward");

  const multiHtml = renderToStaticMarkup(
    React.createElement(DailyBoostChart, {
      daily: agg.intelligenceBoost.daily,
      trendDeltaPct: agg.intelligenceBoost.trendDeltaPct,
    }),
  );
  assert.match(multiHtml, /<polyline/);
  assert.match(multiHtml, /\+50 pts vs Dec 5/);
  assert.match(multiHtml, /Dec 8:/);

  const singleHtml = renderToStaticMarkup(
    React.createElement(DailyBoostChart, {
      daily: [agg.intelligenceBoost.daily[0]],
      trendDeltaPct: null,
    }),
  );
  assert.match(singleHtml, /Trend starts once a second day is logged\./);
  assert.match(singleHtml, /Day 1 \(Dec 5\)/);
});

await test("Context limit errors do not trigger quota cooldowns and Apple FM skips oversized fallback prompts", async () => {
  assert.equal(serverMod.isContextLimitError("The session's transcript exceeded the model's context size."), true);
  assert.equal(serverMod.isTokenOrQuotaLimitError("The session's transcript exceeded the model's context size."), false);
  assert.equal(serverMod.isTokenOrQuotaLimitError("context_length exceeded"), false);
  assert.equal(serverMod.quotaCooldownMs("HTTP 429: usage limit reached"), 15 * 60 * 1000);
  assert.equal(serverMod.quotaCooldownMs("Server at capacity, try again"), 2 * 60 * 1000);

  const host = createMockHost({ nextStepAuto: false });
  await pluginFactory(host.room);
  try {
    await host.rpcHandlers.set_enhancer_model({ providerId: "random", model: "Random" });
    await host.rpcHandlers.set_enhancer_fallbacks([
      { providerId: "pi", model: "apple-fm/system" },
      { providerId: "codex", model: "gpt-6.2-sol" },
    ]);
    const calls = [];
    host.setCompletionPlan(async ({ model }) => {
      calls.push(model);
      return { changed: true, enhanced: "Trimmed prompt clearly.", summary: "Clarified." };
    });
    const largeDraft = "A".repeat(serverMod.APPLE_FM_MAX_PROMPT_CHARS + 500);
    const res = await host.rpcHandlers.enhance_draft({ draft: largeDraft, force: true });
    assert.equal(res.status, "ready");
    assert.equal(res.modelLabel, "gpt-6.2-sol");
    assert.deepEqual(calls, ["airlock/gpt-6.2-sol"]);
  } finally {
    await host.dispose();
  }
});

await test("Model health tracks transient vs quota cooldowns and clear_model_cooldown clears them", async () => {
  const host = createMockHost({ nextStepAuto: false });
  await pluginFactory(host.room);
  const originalRandom = Math.random;
  try {
    Math.random = () => 0.99; // keep fallback order deterministic: sol first, then terra
    await host.rpcHandlers.set_enhancer_model({ providerId: "random", model: "Random" });
    await host.rpcHandlers.set_enhancer_fallbacks([
      { providerId: "codex", model: "gpt-6.2-sol" },
      { providerId: "codex", model: "gpt-6.1-terra" },
    ]);
    let failMode = "transient";
    const attempted = [];
    host.setCompletionPlan(async ({ model }) => {
      attempted.push(model);
      if (model === "airlock/gpt-6.2-sol" && failMode === "transient") {
        throw Object.assign(new Error("Upstream timed out"), { code: "timeout" });
      }
      if (model === "airlock/gpt-6.1-terra" && failMode === "quota") {
        throw Object.assign(new Error("HTTP 429: usage limit reached"), { code: "rate_limited" });
      }
      return { changed: true, enhanced: `Enhanced via ${model}.`, summary: "Clarified." };
    });

    // 1. Primary hits transient timeout -> fallback succeeds, health records 1 fail + transient backoff (not persisted quota).
    const first = await host.rpcHandlers.enhance_draft({ draft: "Draft one for health test", force: true });
    assert.equal(first.status, "ready");
    assert.equal(first.modelLabel, "gpt-6.1-terra");
    assert.deepEqual(attempted, ["airlock/gpt-6.2-sol", "airlock/gpt-6.1-terra"]);

    let stats = await host.rpcHandlers.get_next_step_stats({ days: null });
    const solHealth = stats.modelHealth.find((m) => m.modelKey === "codex|gpt-6.2-sol");
    const terraHealth = stats.modelHealth.find((m) => m.modelKey === "codex|gpt-6.1-terra");
    assert.equal(solHealth?.failureCount, 1);
    assert.equal(solHealth?.lastErrorKind, "transient");
    assert.equal(solHealth?.cooldownKind, "transient");
    assert.ok(solHealth?.blockedUntil && solHealth.blockedUntil > Date.now());
    assert.equal(terraHealth?.successCount, 1);

    // Persisted quota_cooldowns must NOT contain transient failure.
    assert.equal(host.db.prepare("SELECT COUNT(*) AS n FROM quota_cooldowns WHERE model_key = 'codex|gpt-6.2-sol'").get().n, 0);

    // 2. While transient backoff is active, Random skips gpt-6.2-sol; after clear_model_cooldown, it runs immediately.
    attempted.length = 0;
    failMode = "none";
    const skipped = await host.rpcHandlers.enhance_draft({ draft: "Draft while cooled down", force: true });
    assert.equal(skipped.modelLabel, "gpt-6.1-terra");
    assert.deepEqual(attempted, ["airlock/gpt-6.1-terra"]);

    const clearedOne = await host.rpcHandlers.clear_model_cooldown({ modelKey: "codex|gpt-6.2-sol" });
    assert.equal(clearedOne.cleared, 1);
    attempted.length = 0;
    const second = await host.rpcHandlers.enhance_draft({ draft: "Draft two after clear", force: true });
    assert.equal(second.modelLabel, "gpt-6.2-sol");
    assert.deepEqual(attempted, ["airlock/gpt-6.2-sol"]);

    // 3. Quota failure persists in quota_cooldowns and clear_model_cooldown() with no key clears all.
    failMode = "quota";
    await host.rpcHandlers.set_enhancer_model({ providerId: "codex", model: "gpt-6.1-terra" });
    await host.rpcHandlers.set_enhancer_fallbacks([{ providerId: "codex", model: "gpt-6.2-sol" }]);
    const third = await host.rpcHandlers.enhance_draft({ draft: "Draft three quota test", force: true });
    assert.equal(third.modelLabel, "gpt-6.2-sol");
    stats = await host.rpcHandlers.get_next_step_stats({ days: null });
    const terraQuota = stats.modelHealth.find((m) => m.modelKey === "codex|gpt-6.1-terra");
    assert.equal(terraQuota?.cooldownKind, "quota");
    assert.equal(host.db.prepare("SELECT COUNT(*) AS n FROM quota_cooldowns WHERE model_key = 'codex|gpt-6.1-terra'").get().n, 1);
    const clearedAll = await host.rpcHandlers.clear_model_cooldown({});
    assert.equal(clearedAll.cleared, 1);
    assert.equal(host.db.prepare("SELECT COUNT(*) AS n FROM quota_cooldowns").get().n, 0);
  } finally {
    Math.random = originalRandom;
    await host.dispose();
  }
});

await test("frontend wires Save & Regenerate picker controls and Model health & cooldowns UI", () => {
  const appSrc = fs.readFileSync(path.join(PLUGIN_DIR, "app.tsx"), "utf8");
  assert.match(appSrc, /Save &amp; Regenerate/);
  assert.match(appSrc, /onPendingFixedChange/);
  assert.match(appSrc, /Model health &amp; cooldowns/);
  assert.match(appSrc, /clear_model_cooldown/);
  assert.match(appSrc, /Clear all cooldowns/);
});

await test("local improvements: packaging completeness, Deep Think fast-fail, grounding retry, JSON repair, and review retry", async () => {
  const deepMod = await import("../deep-think.ts");
  const { execFileSync } = await import("node:child_process");

  // 1. Every relative import resolves inside package.json "files" (prevents missing deep-think.ts regressions).
  execFileSync(process.execPath, [path.join(PLUGIN_DIR, "scripts/check-files.mjs")], { stdio: "pipe" });
  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "package.json"), "utf8"));
  assert.ok(pkg.files.includes("deep-think.ts"), "package.json files must include deep-think.ts");

  // 2. promptAddsAction allows faithful trims/reordering while still catching genuinely new actions.
  assert.equal(deepMod.promptAddsAction("Apply the auth.ts fix.", "Apply the auth.ts fix and rerun tests."), false);
  assert.equal(deepMod.promptAddsAction("Rerun tests and apply the auth.ts fix.", "Apply the auth.ts fix and rerun tests."), false);
  assert.equal(deepMod.promptAddsAction("Apply the auth.ts fix and redo the logo.", "Apply the auth.ts fix and rerun tests."), true);

  // 3. isQuoteGrounded tolerates inline markdown backticks/emphasis.
  assert.equal(deepMod.isQuoteGrounded([{ id: "u1", text: "Fix `auth.ts` tests." }], "u1", "Fix auth.ts tests"), true);

  // 4. parseGoalPass survives literal newlines inside strings and trailing commas; parseCritiquePass coerces numeric string pick.
  const repairedGoal = deepMod.parseGoalPass('prefix {"currentObjective": "Fix\nauth tests", "status": "active", "sourceId": "u1", "quote": "Fix auth", "confidence": "high",} suffix');
  assert.equal(repairedGoal.currentObjective, "Fix\nauth tests");
  const critique = deepMod.parseCritiquePass('{"pick":"1","aligned":true,"done":false,"gap":"","clarify":false}', 2);
  assert.equal(critique.pick, 1);

  // 5. Empty context fails fast without burning Stage 1 LLM call.
  let calls = 0;
  await assert.rejects(
    () => deepMod.runDeepThinkChain({
      userPrompts: [{ id: "u1", text: "Fix auth.ts" }],
      context: "   ",
      steering: "",
      signal: new AbortController().signal,
      onStage() {},
      ask: async () => { calls += 1; return "{}"; },
    }),
    /Thread context was empty/,
  );
  assert.equal(calls, 0);

  // 6. Ungrounded Stage 1 quote retries once and skips Stage 3/4 when still ungrounded.
  const promptsSeen = [];
  const ungroundedRes = await deepMod.runDeepThinkChain({
    userPrompts: [{ id: "u1", text: "Fix the failing unit test in auth.ts" }],
    context: "USER: Fix the failing unit test in auth.ts",
    steering: "",
    signal: new AbortController().signal,
    onStage() {},
    ask: async (prompt) => {
      promptsSeen.push(prompt);
      return JSON.stringify({
        currentObjective: "Fix auth",
        status: "active",
        sourceId: "u1",
        quote: "Completely fabricated quote",
        confidence: "high",
      });
    },
  });
  assert.equal(ungroundedRes.final.needsClarification, true);
  assert.equal(promptsSeen.length, 2, "should retry Stage 1 once and skip Stage 3/4");
  assert.match(promptsSeen[1], /not found verbatim/);

  // 7. Wording review retries once on malformed JSON instead of aborting the chain.
  let reviewCalls = 0;
  const retriedReview = await deepMod.runDeepThinkChain({
    userPrompts: [{ id: "u1", text: "Apply the auth.ts fix and rerun tests." }],
    context: "USER: Apply the auth.ts fix and rerun tests.",
    steering: "",
    signal: new AbortController().signal,
    onStage() {},
    ask: async (prompt) => {
      if (prompt.startsWith("Infer the outcome")) {
        return JSON.stringify({ currentObjective: "Apply auth fix", status: "active", sourceId: "u1", quote: "Apply the auth.ts fix and rerun tests.", confidence: "high" });
      }
      if (prompt.startsWith("Propose 1 to 3")) {
        return JSON.stringify({ options: [{ prompt: "Apply the auth.ts fix and rerun tests." }] });
      }
      if (prompt.startsWith("Independently check")) {
        return JSON.stringify({ pick: 0, aligned: true, done: false, gap: "", clarify: false });
      }
      if (prompt.startsWith("You are checking the FINAL prompt")) {
        reviewCalls += 1;
        return reviewCalls === 1 ? "not valid json" : JSON.stringify({ accept: true, quote: "", mismatch: "" });
      }
      return JSON.stringify({ done: false, prompt: "Apply the auth.ts fix and rerun tests.", rationale: "Confirmed root cause." });
    },
  });
  assert.equal(reviewCalls, 2);
  assert.equal(retriedReview.wordingReview.outcome, "accepted");
  assert.equal(retriedReview.final.prompt, "Apply the auth.ts fix and rerun tests.");
});

console.log(`ALL ${passed} REGRESSION TESTS PASSED`);
