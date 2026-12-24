// room-plugin-cognitive-amplifier frontend: unified Settings model picker + mutually-exclusive Next Step / Prompt Enhancer banner.
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type MutableRefObject } from "react";
import {
  definePluginApp,
  experimental_copyToClipboard as copyToClipboard,
  experimental_ProviderModelPicker as ProviderModelPicker,
  UrlLink,
  useComposer,
  useRealtime,
  useRealtimeConnectionState,
  useRoomContext,
  useRpc,
  useSettings,
  type ExperimentalProviderModelPickerValue,
  type PluginComposerApi,
} from "@cloudroom/plugin-sdk/app";
import { toast } from "sonner";
import packageMeta from "./package.json";
import type {
  AmplifierModelSelection,
  EnhanceDraftResult,
  EnhancerVariant,
  DeepThinkStatus,
  NextStepStatsSummary,
  NextStepStatusResponse,
  NextStepSuggestion,
  ThreadNextStepSettings,
  ThreadEnhancerModel,
  rpcContract,
} from "./server";
import { cleanInferredGoal, cleanRationale } from "./deep-think";
import { enhanceModelHeader, enhanceModelLine } from "./lib/enhance-header";
import { isRandomModel, RANDOM_MODEL_LABEL, RANDOM_MODEL_SELECTION } from "./lib/random-model";
import { classifyPostEditSubmission, computePromptSimilarityPct } from "./lib/prompt-similarity";
import { formatPValue } from "./lib/model-comparison";
import { DEFAULT_STEERING_PLACEHOLDER, resolveCustomSteering } from "./lib/steering-scan";
import { isSameBriefText } from "./lib/thread-brief";
import { Button } from "@/components/ui/button";
import { NextStepMenu, type NextStepMenuAction } from "@/components/next-step-menu";
import { NextStepDisplay } from "@/components/next-step-display";
import { DailyBoostChart } from "@/components/daily-boost-chart";
import { OperatorOverviewSection } from "@/components/operator-overview-section";
import { AdvancedPromptsSettingsSection } from "@/components/advanced-prompts-section";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { HintTooltip, TooltipProvider } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

const PLUGIN_VERSION = packageMeta.version;
const MAX_ENHANCE_DRAFT_CHARS = 16_000;

type TriggerKind = "enhance" | "enhance-and-send" | "next-step" | "undo";
const manualTriggers = new Map<string, (kind: TriggerKind) => void>();

// Mirror latest feature toggles so composer + menu disabled predicates reflect Settings live
const featureFlags = {
  enhancerEnabled: true,
  nextStepEnabled: true,
};

interface ComposerEnhanceRecord {
  enhancing: boolean;
  enhancingAndSending: boolean;
  manual: boolean;
  result: EnhanceDraftResult | null;
  sourceDraft: string;
  sourceRawDraft: string;
  activeRequestId: string | null;
  gen: number;
  andSendGen: number;
}

const DEFAULT_ENHANCE_RECORD: ComposerEnhanceRecord = {
  enhancing: false,
  enhancingAndSending: false,
  manual: false,
  result: null,
  sourceDraft: "",
  sourceRawDraft: "",
  activeRequestId: null,
  gen: 0,
  andSendGen: 0,
};

const composerEnhanceStore = new Map<string, ComposerEnhanceRecord>();
const enhanceScopeListeners = new Set<() => void>();
const suppressedEnhanceByScope = new Map<string, Set<string>>();
const activeBannerScopes = new Set<string>();
let observedEnhancerInstructions: string | null = null;

function invalidateComposerEnhancements() {
  for (const [key, record] of composerEnhanceStore) {
    if (!record.result && !record.enhancing && !record.enhancingAndSending) continue;
    updateComposerEnhanceRecord(key, (prev) => ({
      ...prev, result: null, enhancing: false, enhancingAndSending: false, manual: false,
      activeRequestId: null, sourceDraft: "", sourceRawDraft: "",
      gen: prev.gen + 1, andSendGen: prev.andSendGen + 1,
    }));
  }
}

function getComposerEnhanceRecord(composerKey: string): ComposerEnhanceRecord {
  return composerEnhanceStore.get(composerKey) ?? DEFAULT_ENHANCE_RECORD;
}

function updateComposerEnhanceRecord(
  composerKey: string,
  updater: (prev: ComposerEnhanceRecord) => ComposerEnhanceRecord,
): ComposerEnhanceRecord {
  const prev = getComposerEnhanceRecord(composerKey);
  const next = updater(prev);
  if (
    next === prev ||
    (next.enhancing === prev.enhancing &&
      next.enhancingAndSending === prev.enhancingAndSending &&
      next.manual === prev.manual &&
      next.result === prev.result &&
      next.sourceDraft === prev.sourceDraft &&
      next.sourceRawDraft === prev.sourceRawDraft &&
      next.activeRequestId === prev.activeRequestId &&
      next.gen === prev.gen &&
      next.andSendGen === prev.andSendGen)
  ) {
    return prev;
  }
  composerEnhanceStore.set(composerKey, next);
  for (const listener of enhanceScopeListeners) listener();
  return next;
}

function subscribeEnhanceScopes(listener: () => void) {
  enhanceScopeListeners.add(listener);
  return () => {
    enhanceScopeListeners.delete(listener);
  };
}

function useComposerEnhanceRecord(composerKey: string): ComposerEnhanceRecord {
  return useSyncExternalStore(
    subscribeEnhanceScopes,
    () => getComposerEnhanceRecord(composerKey),
    () => DEFAULT_ENHANCE_RECORD,
  );
}

function isComposerEnhancing(composerKey: string): boolean {
  const rec = getComposerEnhanceRecord(composerKey);
  return rec.enhancing || rec.enhancingAndSending;
}

function useIsComposerEnhancing(composerKey: string): boolean {
  const rec = useComposerEnhanceRecord(composerKey);
  return rec.enhancing || rec.enhancingAndSending;
}

function getSuppressedEnhanceSet(composerKey: string): Set<string> {
  let set = suppressedEnhanceByScope.get(composerKey);
  if (!set) {
    set = new Set<string>();
    suppressedEnhanceByScope.set(composerKey, set);
  }
  return set;
}

function addSuppressedEnhance(composerKey: string, text: string) {
  const t = text.trim();
  if (!t) return;
  const set = getSuppressedEnhanceSet(composerKey);
  set.add(t);
  if (set.size > 40) {
    const first = set.values().next().value;
    if (first) set.delete(first);
  }
}

function deleteSuppressedEnhance(composerKey: string, text: string) {
  const t = text.trim();
  if (!t) return;
  suppressedEnhanceByScope.get(composerKey)?.delete(t);
}

function isSuppressedEnhance(composerKey: string, text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  return Boolean(suppressedEnhanceByScope.get(composerKey)?.has(t));
}

interface DraftUndoEntry {
  originalRaw: string;
  appliedText: string;
  usageEventId?: number;
}

const composerUndoScopes = new Map<string, DraftUndoEntry>();
const composerUndoListeners = new Set<() => void>();

function setComposerUndoEntry(composerKey: string, entry: DraftUndoEntry | null) {
  const prev = composerUndoScopes.get(composerKey) ?? null;
  if (
    prev === entry ||
    (prev && entry && prev.originalRaw === entry.originalRaw &&
      prev.appliedText === entry.appliedText && prev.usageEventId === entry.usageEventId)
  ) {
    return;
  }
  if (entry) composerUndoScopes.set(composerKey, entry);
  else composerUndoScopes.delete(composerKey);
  for (const listener of composerUndoListeners) listener();
}

function subscribeComposerUndo(listener: () => void) {
  composerUndoListeners.add(listener);
  return () => {
    composerUndoListeners.delete(listener);
  };
}

function useComposerUndoEntry(composerKey: string): DraftUndoEntry | null {
  return useSyncExternalStore(
    subscribeComposerUndo,
    () => composerUndoScopes.get(composerKey) ?? null,
    () => null,
  );
}

async function copyPromptText(text: string) {
  const trimmed = text.trim();
  if (!trimmed) return;
  const ok = await copyToClipboard({ text: trimmed });
  if (ok) {
    toast.success("Copied to clipboard");
  } else {
    toast.error("Could not copy to clipboard");
  }
}

type ComposerRuntimeLike = PluginComposerApi & {
  setText?: (next: string) => void;
  updateText?: (update: (current: string) => string) => void;
  experimental_submit?: (opts?: Record<string, unknown>) => Promise<void> | void;
};

type PickerReasoningLevel = ExperimentalProviderModelPickerValue["reasoningLevel"];
type PickerServiceTier = NonNullable<ExperimentalProviderModelPickerValue["serviceTier"]>;

const VALID_REASONING_LEVELS = new Set<PickerReasoningLevel>([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "ultracode",
]);

const VALID_SERVICE_TIERS = new Set<PickerServiceTier>(["default", "fast", "ultrafast"]);

function toPickerValue(selection: AmplifierModelSelection): ExperimentalProviderModelPickerValue {
  const rawReasoning = (selection.reasoningLevel ?? "").toLowerCase() as PickerReasoningLevel;
  const reasoningLevel: PickerReasoningLevel = VALID_REASONING_LEVELS.has(rawReasoning)
    ? rawReasoning
    : "high";
  const rawTier = (selection.serviceTier ?? "").toLowerCase() as PickerServiceTier;
  return {
    providerId: selection.providerId,
    model: selection.model,
    reasoningLevel,
    ...(VALID_SERVICE_TIERS.has(rawTier) ? { serviceTier: rawTier } : {}),
  };
}

function composerDraft(composer: PluginComposerApi | null | undefined): string {
  return (composer?.draft?.text ?? composer?.text ?? "").trim();
}

function composerScopeKey(composer: PluginComposerApi | null | undefined): string {
  if (composer?.key) return composer.key;
  const scope = composer?.scope;
  if (scope?.kind === "thread" && scope.threadId) return `thread:${scope.threadId}`;
  if (scope?.kind === "side-chat") {
    return `side-chat:${scope.projectId ?? ""}:${scope.parentThreadId ?? ""}:${scope.tabId ?? ""}:${scope.childThreadId ?? ""}`;
  }
  if (scope?.kind === "queued-message") {
    return `queued-message:${scope.threadId ?? ""}:${scope.queuedMessageId ?? ""}`;
  }
  if (scope?.kind === "new-thread") {
    return `new-thread:${scope.projectId ?? "null"}`;
  }
  return "default";
}

function composerBusy(composer: PluginComposerApi | null | undefined): boolean {
  return Boolean(composer?.isSubmitting || composer?.isRunning);
}

function canSubmitComposer(composer: PluginComposerApi | null | undefined): boolean {
  const kind = composer?.scope?.kind;
  return kind === "thread" || kind === "new-thread";
}

function writeComposerText(composer: PluginComposerApi, text: string) {
  const runtime = composer as ComposerRuntimeLike;
  if (typeof runtime.setText === "function") {
    runtime.setText(text);
    return;
  }
  if (typeof runtime.replace === "function") {
    runtime.replace({ text, mentions: [] });
    return;
  }
  if (typeof runtime.updateText === "function") {
    runtime.updateText(() => text);
    return;
  }
  throw new Error("Composer cannot replace text");
}

async function sendComposer(composer: PluginComposerApi) {
  const runtime = composer as ComposerRuntimeLike;
  if (typeof runtime.submit === "function") {
    await runtime.submit({ experimental_data: { source: "cognitive-amplifier" } });
    return;
  }
  if (typeof runtime.experimental_submit === "function") {
    await runtime.experimental_submit({ experimental_data: { source: "cognitive-amplifier" } });
    return;
  }
  throw new Error("Composer cannot send");
}

function fireManualTrigger(composerKey: string, kind: TriggerKind) {
  const fn = manualTriggers.get(composerKey);
  if (fn) {
    fn(kind);
    return;
  }
  if ((kind === "enhance" || kind === "enhance-and-send") && !featureFlags.enhancerEnabled) {
    toast.message("Prompt Enhancer is disabled in Settings");
    return;
  }
  if (kind === "next-step" && !featureFlags.nextStepEnabled) {
    toast.message("Next Step is disabled in Settings");
  }
}

let pendingModelSave: Promise<unknown> = Promise.resolve();
const pendingEnhancePreferenceSaves = new Map<string, Promise<unknown>>();

function waitForPendingModelSave(): Promise<unknown> {
  return pendingModelSave.catch(() => {});
}

async function waitForEnhanceModelSave(threadId: string | null) {
  await Promise.all([
    waitForPendingModelSave(),
    threadId ? pendingEnhancePreferenceSaves.get(threadId) : undefined,
  ]);
}

type ModelFeature = "nextStep" | "enhancer";

function useAmplifierModel(feature: ModelFeature, threadId?: string | null) {
  const rpc = useRpc<typeof rpcContract>();
  const [selection, setSelection] = useState<AmplifierModelSelection | null>(null);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoadError(null);
    const request = threadId
      ? feature === "nextStep"
        ? rpc.call("get_thread_next_step_settings", { threadId }).then(prefs => prefs.model)
        : rpc.call("get_thread_enhancer_model", { threadId }).then(prefs => prefs.model)
      : rpc.call(feature === "nextStep" ? "get_next_step_model" : "get_enhancer_model", null);
    request.then((res) => {
        setSelection(res);
        setLoadError(null);
      })
      .catch((err) => {
        setLoadError(err instanceof Error ? err.message : "Could not load models");
      });
  }, [feature, rpc, threadId]);

  useEffect(() => {
    load();
  }, [load]);

  useRealtime("amplifier-model-updated", (event: unknown) => {
    const update = event as { feature?: ModelFeature } | null;
    if (!update?.feature || update.feature === feature) load();
  });

  useRealtime("thread-next-step-settings-updated", (event: unknown) => {
    if ((event as { threadId?: string })?.threadId === threadId) load();
  });

  useRealtime("thread-enhancer-model-updated", (event: unknown) => {
    if (feature === "enhancer" && (event as { threadId?: string })?.threadId === threadId) load();
  });

  const updateModel = useCallback(
    async (
      next: {
        providerId: string;
        model: string;
        reasoningLevel?: string | null;
        serviceTier?: string | null;
      },
      opts?: { showSuccessToast?: boolean },
    ) => {
      const normalized: AmplifierModelSelection = {
        providerId: next.providerId,
        model: next.model,
        reasoningLevel: next.reasoningLevel ?? null,
        ...(next.serviceTier !== undefined ? { serviceTier: next.serviceTier } : {}),
      };
      setSelection(normalized);
      setSaving(true);
      const savePromise = threadId
        ? feature === "nextStep"
          ? rpc.call("set_thread_next_step_settings", { threadId, model: normalized }).then(prefs => prefs.model)
          : rpc.call("set_thread_enhancer_model", { threadId, model: normalized }).then(prefs => prefs.model)
        : rpc.call(feature === "nextStep" ? "set_next_step_model" : "set_enhancer_model", normalized);
      pendingModelSave = savePromise;
      try {
        const saved = await savePromise;
        setSelection(saved);
        if (opts?.showSuccessToast) {
          toast.success(`${feature === "nextStep" ? "Next Step" : "Prompt Enhancer"} model set to ${saved.model}`);
        }
        return saved;
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to save model");
        load();
        return null;
      } finally {
        setSaving(false);
      }
    },
    [feature, rpc, load, threadId],
  );

  return { selection, saving, loadError, reload: load, updateModel };
}

function pickerSelectionKey(sel: AmplifierModelSelection): string {
  return [
    sel.providerId.trim(),
    sel.model.trim(),
    (sel.reasoningLevel ?? "").trim().toLowerCase(),
    (sel.serviceTier ?? "").trim().toLowerCase(),
  ].join("|");
}

function normalizePickerInput(next: {
  providerId: string;
  model: string;
  reasoningLevel?: string | null;
  serviceTier?: string | null;
}): AmplifierModelSelection {
  return {
    providerId: next.providerId.trim(),
    model: next.model.trim(),
    reasoningLevel: next.reasoningLevel ?? null,
    ...(next.serviceTier !== undefined ? { serviceTier: next.serviceTier } : {}),
  };
}

/** Host picker emits low effort for a newly chosen model. Keep an explicit effort change. */
function preferHighEffortOnModelPick(
  previous: AmplifierModelSelection,
  next: AmplifierModelSelection,
): AmplifierModelSelection {
  const sameModel = previous.providerId.trim() === next.providerId && previous.model.trim() === next.model;
  if (sameModel) return next;
  const level = (next.reasoningLevel ?? "").trim().toLowerCase();
  if (!level || level === "low") return { ...next, reasoningLevel: "high" };
  return next;
}

function useAmplifierFallbacks(feature: ModelFeature) {
  const rpc = useRpc<typeof rpcContract>();
  const [fallbacks, setFallbacks] = useState<AmplifierModelSelection[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoadError(null);
    rpc
      .call(feature === "nextStep" ? "get_next_step_fallbacks" : "get_enhancer_fallbacks", null)
      .then((res) => {
        setFallbacks(res);
        setLoadError(null);
      })
      .catch((err) => {
        setLoadError(err instanceof Error ? err.message : "Could not load fallback models");
      })
      .finally(() => {
        setLoading(false);
      });
  }, [feature, rpc]);

  useEffect(() => {
    load();
  }, [load]);

  useRealtime("amplifier-fallbacks-updated", (event: unknown) => {
    const update = event as { feature?: ModelFeature; fallbacks?: AmplifierModelSelection[] } | null;
    if (update?.feature && update.feature !== feature) return;
    if (Array.isArray(update?.fallbacks)) {
      setFallbacks(update.fallbacks);
      setLoadError(null);
    } else {
      load();
    }
  });

  const saveFallbacks = useCallback(
    async (nextList: AmplifierModelSelection[], successMessage?: string) => {
      setFallbacks(nextList);
      setSaving(true);
      try {
        const saved = await rpc.call(
          feature === "nextStep" ? "set_next_step_fallbacks" : "set_enhancer_fallbacks",
          nextList,
        );
        setFallbacks(saved);
        if (successMessage) toast.success(successMessage);
        return saved;
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to save fallback models");
        load();
        return null;
      } finally {
        setSaving(false);
      }
    },
    [feature, rpc, load],
  );

  return { fallbacks, loading, saving, loadError, reload: load, saveFallbacks };
}

function PrimaryModelPicker({ selection, onChange, align, disabled, className, onPendingFixedChange }: {
  selection: AmplifierModelSelection;
  onChange: (next: AmplifierModelSelection) => void;
  align?: "start" | "center" | "end";
  disabled?: boolean;
  className?: string;
  onPendingFixedChange?: (pending: AmplifierModelSelection | null) => void;
}) {
  const [pickingFixed, setPickingFixed] = useState(false);
  const [fixedChoice, setFixedChoice] = useState<AmplifierModelSelection>({
    providerId: "codex", model: "gpt-5.6-luna", reasoningLevel: "high",
  });
  const isRandom = isRandomModel(selection);
  useEffect(() => {
    if (!isRandom && pickingFixed) setPickingFixed(false);
  }, [isRandom, pickingFixed]);
  useEffect(() => {
    onPendingFixedChange?.(isRandom && pickingFixed ? fixedChoice : null);
  }, [isRandom, pickingFixed, fixedChoice, onPendingFixedChange]);
  if (isRandom) {
    return (
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span
          className={cn(
            "inline-flex h-7 items-center rounded-md border border-primary/35 bg-primary/10 px-2.5 text-xs font-medium text-primary-text",
            className,
          )}
        >
          {RANDOM_MODEL_LABEL}
        </span>
        {pickingFixed ? (
          <>
            <ProviderModelPicker
              value={toPickerValue(fixedChoice)}
              onChange={(next) => {
                const chosen = preferHighEffortOnModelPick(fixedChoice, normalizePickerInput(next));
                setFixedChoice(chosen);
              }}
              align={align}
              disabled={disabled}
            />
            <Button type="button" size="sm" className="h-7 px-2 text-xs" disabled={disabled}
              onClick={() => { onChange(fixedChoice); setPickingFixed(false); }}>
              Use model
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              disabled={disabled}
              onClick={() => setPickingFixed(false)}
            >
              Cancel
            </Button>
          </>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2.5 text-xs"
            disabled={disabled}
            onClick={() => setPickingFixed(true)}
          >
            Switch to fixed model
          </Button>
        )}
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      <ProviderModelPicker
        value={toPickerValue(selection)}
        onChange={(next) => onChange(preferHighEffortOnModelPick(selection, normalizePickerInput(next)))}
        align={align}
        disabled={disabled}
        className={className}
      />
      <Button type="button" variant="outline" size="sm" className="h-7"
        disabled={disabled} onClick={() => onChange(RANDOM_MODEL_SELECTION)}>
        {RANDOM_MODEL_LABEL}
      </Button>
    </div>
  );
}

function RandomModelLabel({ model }: { model: string }) {
  return (
    <HintTooltip label={model}>
      <span tabIndex={0} className="font-mono text-[10px] text-foreground">{RANDOM_MODEL_LABEL}</span>
    </HintTooltip>
  );
}

function ModelSettingsSection({ feature }: { feature: ModelFeature }) {
  const { selection, saving, loadError, reload, updateModel } = useAmplifierModel(feature);
  const {
    fallbacks,
    loading: loadingFallbacks,
    saving: savingFallbacks,
    loadError: fallbackLoadError,
    reload: reloadFallbacks,
    saveFallbacks,
  } = useAmplifierFallbacks(feature);
  const [draftFallback, setDraftFallback] = useState<AmplifierModelSelection | null>(null);
  const [fallbacksExpanded, setFallbacksExpanded] = useState(false);

  if (!selection) {
    if (loadError) {
      return (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>Couldn&apos;t load models: {loadError}</span>
          <Button type="button" variant="outline" size="sm" className="h-6 px-2 text-xs" onClick={reload}>
            Retry
          </Button>
        </div>
      );
    }
    return <p className="text-xs text-muted-foreground">Loading available models…</p>;
  }

  const primaryKey = pickerSelectionKey(selection);
  const existingKeys = new Set([primaryKey, ...fallbacks.map(pickerSelectionKey)]);

  const handleMoveFallback = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= fallbacks.length) return;
    const next = [...fallbacks];
    const [moved] = next.splice(idx, 1);
    next.splice(target, 0, moved);
    void saveFallbacks(next);
  };

  const handleUpdateFallbackAt = (
    idx: number,
    nextRaw: {
      providerId: string;
      model: string;
      reasoningLevel?: string | null;
      serviceTier?: string | null;
    },
  ) => {
    const normalized = normalizePickerInput(nextRaw);
    const key = pickerSelectionKey(normalized);
    if (key === primaryKey) {
      toast.message("That matches the primary model; pick a different fallback or remove it");
      return;
    }
    const duplicateIdx = fallbacks.findIndex((item, i) => i !== idx && pickerSelectionKey(item) === key);
    if (duplicateIdx !== -1) {
      toast.message("That model is already in the fallback chain");
      return;
    }
    const next = fallbacks.map((item, i) => (i === idx ? normalized : item));
    void saveFallbacks(next);
  };

  const handleRemoveFallback = (idx: number) => {
    const next = fallbacks.filter((_, i) => i !== idx);
    void saveFallbacks(next);
  };

  const handleConfirmAddFallback = () => {
    if (!draftFallback) return;
    const key = pickerSelectionKey(draftFallback);
    if (existingKeys.has(key)) {
      toast.message("Select a provider/model different from the primary and existing fallbacks");
      return;
    }
    const next = [...fallbacks, draftFallback];
    setDraftFallback(null);
    void saveFallbacks(next, `Added ${draftFallback.model} to fallback chain`);
  };

  return (
    <TooltipProvider>
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <PrimaryModelPicker
          selection={selection}
          onChange={(next) => void updateModel(next, { showSuccessToast: true })}
          disabled={saving}
        />
        {saving ? <span className="text-xs text-muted-foreground">Saving…</span> : null}
      </div>

      <div className="rounded-md border border-border/70 bg-muted/20 p-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-xs font-medium text-foreground">
              {fallbacks.length > 0 ? `Fallback chain · ${fallbacks.length} model${fallbacks.length === 1 ? "" : "s"}` : "Fallback chain (optional)"}
            </div>
            <p className="text-[11px] text-muted-foreground">
              {isRandomModel(selection)
                ? feature === "nextStep"
                  ? "Random samples from these models through Airlock."
                  : "Random samples from these models."
                : feature === "nextStep"
                  ? "Tried in order through Airlock if the primary hits quota or rate limits."
                  : "Tried in order if the primary hits quota or rate limits. Never overwrites your primary default."}
            </p>
          </div>
          <div className="flex items-center gap-2">
            {savingFallbacks ? <span className="text-[11px] text-muted-foreground">Saving…</span> : null}
            {!loadingFallbacks && fallbacks.length > 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                aria-expanded={fallbacksExpanded || Boolean(draftFallback)}
                onClick={() => setFallbacksExpanded((prev) => !prev)}
              >
                <Icon
                  name={fallbacksExpanded || draftFallback ? "ChevronDown" : "ChevronRight"}
                  className="size-3.5"
                />
                {fallbacksExpanded || draftFallback ? "Hide" : "Edit"}
              </Button>
            ) : null}
          </div>
        </div>

        {fallbackLoadError ? (
          <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
            <span>Couldn&apos;t load fallbacks: {fallbackLoadError}</span>
            <Button type="button" variant="outline" size="sm" className="h-6 px-2 text-xs" onClick={reloadFallbacks}>
              Retry
            </Button>
          </div>
        ) : null}

        {fallbacksExpanded || draftFallback || fallbacks.length === 0 ? (
          <>
            {!loadingFallbacks && fallbacks.length > 0 ? (
              <div className="mt-2 flex flex-col gap-1.5">
                {fallbacks.map((item, idx) => (
                  <div
                    key={`${pickerSelectionKey(item)}-${idx}`}
                    className="flex flex-wrap items-center gap-1.5"
                  >
                    <span className="w-5 shrink-0 text-right font-mono text-[11px] text-muted-foreground">
                      {idx + 1}.
                    </span>
                    <div className="min-w-0 flex-1">
                      <ProviderModelPicker
                        value={toPickerValue(item)}
                        onChange={(next) => handleUpdateFallbackAt(idx, preferHighEffortOnModelPick(item, normalizePickerInput(next)))}
                        disabled={savingFallbacks}
                      />
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <HintTooltip label={`Move fallback ${idx + 1} up`}>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="size-6 text-muted-foreground hover:text-foreground"
                          aria-label={`Move fallback ${idx + 1} up`}
                          disabled={idx === 0 || savingFallbacks}
                          onClick={() => handleMoveFallback(idx, -1)}
                        >
                          <Icon name="ArrowUp" fallback="ChevronLeft" className="size-3.5" />
                        </Button>
                      </HintTooltip>
                      <HintTooltip label={`Move fallback ${idx + 1} down`}>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="size-6 text-muted-foreground hover:text-foreground"
                          aria-label={`Move fallback ${idx + 1} down`}
                          disabled={idx === fallbacks.length - 1 || savingFallbacks}
                          onClick={() => handleMoveFallback(idx, 1)}
                        >
                          <Icon name="ArrowDown" fallback="ChevronDown" className="size-3.5" />
                        </Button>
                      </HintTooltip>
                      <HintTooltip label={`Remove fallback ${idx + 1}`}>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="size-6 text-muted-foreground hover:text-destructive"
                          aria-label={`Remove fallback ${idx + 1}`}
                          disabled={savingFallbacks}
                          onClick={() => handleRemoveFallback(idx)}
                        >
                          <Icon name="X" className="size-3.5" />
                        </Button>
                      </HintTooltip>
                    </div>
                  </div>
                ))}
              </div>
            ) : !loadingFallbacks && !draftFallback && !fallbackLoadError ? (
              <p className="mt-2 text-[11px] text-muted-foreground">No fallback models configured.</p>
            ) : null}

            {draftFallback ? (
              <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2">
                <ProviderModelPicker
                  value={toPickerValue(draftFallback)}
                  onChange={(next) => {
                    const normalized = normalizePickerInput(next);
                    const previous = draftFallback ?? selection;
                    setDraftFallback(preferHighEffortOnModelPick(previous, normalized));
                  }}
                  disabled={savingFallbacks}
                />
                <Button
                  type="button"
                  size="sm"
                  className="h-7 px-2.5 text-xs"
                  disabled={savingFallbacks}
                  onClick={handleConfirmAddFallback}
                >
                  Add
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  disabled={savingFallbacks}
                  onClick={() => setDraftFallback(null)}
                >
                  Cancel
                </Button>
              </div>
            ) : (
              <div className="mt-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1 px-2.5 text-xs"
                  disabled={savingFallbacks}
                  onClick={() => {
                    setFallbacksExpanded(true);
                    setDraftFallback(selection);
                  }}
                >
                  <Icon name="Plus" fallback="FolderPlus" className="size-3.5" />
                  Add fallback model
                </Button>
              </div>
            )}
          </>
        ) : null}
      </div>
    </div>
    </TooltipProvider>
  );
}

function formatSendBoth(enhanced: string, raw: string): string {
  const cleanEnhanced = enhanced.trim();
  const cleanRaw = raw.trim();
  if (!cleanRaw || cleanRaw === cleanEnhanced) return cleanEnhanced;
  return `${cleanEnhanced}\n\nOriginal words (tone and intent, not a second task):\n${cleanRaw}`;
}

function SteeringSettingsSection() {
  const rpc = useRpc<typeof rpcContract>();
  const [saved, setSaved] = useState("");
  const [loading, setLoading] = useState(true);
  const savedEffective = resolveCustomSteering(saved);
  const [draft, setDraft] = useState("");
  const [dirty, setDirty] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [saving, setSaving] = useState(false);
  const [needsConfirm, setNeedsConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadSteering = useCallback(
    async (forceSync = false) => {
      try {
        const res = await rpc.call("get_custom_steering", null);
        const next = resolveCustomSteering(res.text);
        setSaved(next);
        if (forceSync || !dirty) setDraft(next);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not load steering note");
      } finally {
        setLoading(false);
      }
    },
    [rpc, dirty],
  );

  useEffect(() => {
    void loadSteering(true);
  }, [loadSteering]);

  useRealtime("steering-updated", () => {
    void loadSteering(false);
  });

  const handleScan = async () => {
    setScanning(true);
    setError(null);
    setNeedsConfirm(false);
    try {
      const res = await rpc.call("suggest_steering", null);
      setDraft(res.suggestion);
      setDirty(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not draft a steering note");
    } finally {
      setScanning(false);
    }
  };

  const handleSave = async (overwrite: boolean) => {
    const cleaned = resolveCustomSteering(draft);
    if (!cleaned) return;
    setSaving(true);
    setError(null);
    try {
      const res = await rpc.call("set_custom_steering", { text: cleaned, overwrite });
      if (res.status === "needs-confirm") {
        setNeedsConfirm(true);
        return;
      }
      setNeedsConfirm(false);
      setDirty(false);
      setSaved(res.current ?? cleaned);
      setDraft(res.current ?? cleaned);
      toast.success("Saved personal steering");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save steering");
    } finally {
      setSaving(false);
    }
  };

  const handleClear = async () => {
    setSaving(true);
    setError(null);
    setNeedsConfirm(false);
    try {
      await rpc.call("set_custom_steering", { text: "", overwrite: true });
      setDirty(false);
      setSaved("");
      setDraft("");
      toast.success("Cleared personal steering");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not clear steering");
    } finally {
      setSaving(false);
    }
  };

  const draftEffective = resolveCustomSteering(draft);
  const isLoading = loading;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 px-2.5 text-xs"
          disabled={scanning || isLoading}
          onClick={() => void handleScan()}
        >
          {scanning ? "Scanning…" : "Suggest from my work"}
        </Button>
        {savedEffective ? (
          <span className="text-[11px] text-muted-foreground">A steering note is saved.</span>
        ) : (
          <span className="text-[11px] text-muted-foreground">No steering note saved yet.</span>
        )}
      </div>
      <textarea
        value={draft}
        placeholder={DEFAULT_STEERING_PLACEHOLDER}
        onChange={(event) => {
          setDraft(event.target.value);
          setDirty(true);
          setNeedsConfirm(false);
        }}
        rows={6}
        className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground placeholder:text-muted-foreground/70"
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          className="h-7 px-2.5 text-xs"
          disabled={saving || !draftEffective || draftEffective === savedEffective}
          onClick={() => void handleSave(false)}
        >
          {saving ? "Saving…" : "Save"}
        </Button>
        {savedEffective ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2.5 text-xs"
            disabled={saving}
            onClick={() => void handleClear()}
          >
            Clear
          </Button>
        ) : null}
        {needsConfirm ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2.5 text-xs"
            disabled={saving}
            onClick={() => void handleSave(true)}
          >
            Replace saved note
          </Button>
        ) : null}
      </div>
      {needsConfirm ? (
        <p className="text-[11px] text-muted-foreground">
          This replaces the saved steering note. Next Step and Enhance will use the new text.
        </p>
      ) : null}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}

function NextStepStatsSettingsSection() {
  const rpc = useRpc<typeof rpcContract>();
  const [windowDays, setWindowDays] = useState<number | null>(30);
  const [stats, setStats] = useState<NextStepStatsSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [clearingCooldownKey, setClearingCooldownKey] = useState<string | null>(null);
  const [showRankingMethod, setShowRankingMethod] = useState(false);
  const statsRequest = useRef(0);

  const loadStats = useCallback(
    async (days: number | null) => {
      const request = ++statsRequest.current;
      setLoading(true);
      setError(null);
      try {
        const res = await rpc.call("get_next_step_stats", { days });
        if (request === statsRequest.current) setStats(res);
      } catch (err) {
        if (request === statsRequest.current) setError(err instanceof Error ? err.message : "Failed to load stats");
      } finally {
        if (request === statsRequest.current) setLoading(false);
      }
    },
    [rpc],
  );

  useEffect(() => {
    void loadStats(windowDays);
  }, [loadStats, windowDays]);

  useRealtime("next-step-stats-updated", () => {
    void loadStats(windowDays);
  });

  const handleReset = async () => {
    if (!confirmReset) {
      setConfirmReset(true);
      return;
    }
    setResetting(true);
    setError(null);
    try {
      await rpc.call("reset_next_step_stats", null);
      setConfirmReset(false);
      await loadStats(windowDays);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to reset stats");
    } finally {
      setResetting(false);
    }
  };

  const handleClearCooldown = async (modelKey?: string) => {
    const token = modelKey ?? "__all__";
    setClearingCooldownKey(token);
    setError(null);
    try {
      await rpc.call("clear_model_cooldown", modelKey ? { modelKey } : {});
      await loadStats(windowDays);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to clear cooldown");
    } finally {
      setClearingCooldownKey(null);
    }
  };

  const fmtPct = (value: number | null) => (value === null ? "—" : `${value}%`);
  const fmtCooldownRemaining = (until: number) => {
    const mins = Math.max(1, Math.ceil((until - Date.now()) / 60_000));
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  };
  const modelHealth = stats?.modelHealth ?? [];
  const activeCooldowns = modelHealth.filter((entry) => Boolean(entry.blockedUntil && entry.blockedUntil > Date.now()));
  const healthToShow = modelHealth.filter((entry) => entry.failureCount > 0 || (entry.blockedUntil && entry.blockedUntil > Date.now()));
  const hasAnyStats = Boolean(stats && (stats.totalShown > 0 || stats.modelUsage.combined.totalRuns > 0 || healthToShow.length > 0));
  const windowBadge =
    windowDays === 1 ? "Last 24h" : windowDays ? `Last ${windowDays}d` : "All time";
  const boost = stats?.intelligenceBoost ?? null;
  const rankings = [
    {
      label: "Next Step",
      comparison: stats?.modelComparison?.nextStep ?? null,
    },
    {
      label: "Enhance",
      comparison: stats?.modelComparison?.enhance ?? null,
    },
  ];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1 rounded-md border border-border bg-muted/30 p-0.5">
          {(
            [
              { label: "1d", days: 1 },
              { label: "7d", days: 7 },
              { label: "30d", days: 30 },
              { label: "All", days: null },
            ] as const
          ).map((opt) => {
            const active = windowDays === opt.days;
            return (
              <Button
                key={opt.label}
                type="button"
                variant={active ? "secondary" : "ghost"}
                size="sm"
                className="h-6 px-2.5 text-xs"
                onClick={() => {
                  setConfirmReset(false);
                  setWindowDays(opt.days);
                }}
              >
                {opt.label}
              </Button>
            );
          })}
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2.5 text-xs"
            disabled={loading}
            onClick={() => void loadStats(windowDays)}
          >
            Refresh
          </Button>
          <Button
            type="button"
            variant={confirmReset ? "destructive" : "outline"}
            size="sm"
            className="h-7 px-2.5 text-xs"
            disabled={resetting || !hasAnyStats}
            onClick={() => void handleReset()}
          >
            {resetting ? "Resetting…" : confirmReset ? "Confirm reset" : "Reset"}
          </Button>
          {confirmReset ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() => setConfirmReset(false)}
            >
              Cancel
            </Button>
          ) : null}
        </div>
      </div>

      {error ? <p className="text-xs text-destructive">{error}</p> : null}

      {loading && !stats ? (
        <p className="text-xs text-muted-foreground">Loading stats…</p>
      ) : !stats || !hasAnyStats ? (
        <p className="text-xs text-muted-foreground">
          No Next Step or Enhance runs recorded in this window yet.
        </p>
      ) : (
        <div className="space-y-2.5 text-xs">
          {boost ? (
            <div className="rounded-lg border border-primary/35 bg-primary/5 px-3.5 py-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-primary-text">
                  Intelligence Boost
                </span>
                <span className="text-[11px] text-muted-foreground">{windowBadge}</span>
              </div>
              <div className="mt-1 flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                <span
                  className="text-3xl font-bold tracking-tight tabular-nums text-primary-text"
                  title={
                    boost.decidedTurns > 0 && boost.boostPoints !== boost.boostedTurns
                      ? `${boost.boostPoints}/${boost.decidedTurns} weighted by wording kept`
                      : undefined
                  }
                >
                  {fmtPct(boost.scorePct)}
                </span>
                <span className="text-xs font-medium text-foreground">
                  {boost.decidedTurns > 0
                    ? `${boost.boostedTurns}/${boost.decidedTurns} turns boosted`
                    : "No decided turns yet"}
                </span>
              </div>
              <p className="mt-1 text-[11px] text-muted-foreground">
                Turns where you chose Amplifier’s suggestion or rewrite over your own.
              </p>
              <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                <span>
                  Next Step:{" "}
                  <span className="font-medium text-primary-text">{fmtPct(boost.nextStep.scorePct)}</span>
                  {boost.nextStep.decided > 0 ? ` (${boost.nextStep.boosted}/${boost.nextStep.decided})` : ""}
                </span>
                <span>
                  Enhance:{" "}
                  <span className="font-medium text-primary-text">{fmtPct(boost.enhance.scorePct)}</span>
                  {boost.enhance.decided > 0 ? ` (${boost.enhance.boosted}/${boost.enhance.decided})` : ""}
                </span>
                {boost.overlapTurns > 0 ? (
                  <span>{boost.overlapTurns} combined turn{boost.overlapTurns === 1 ? "" : "s"} counted once</span>
                ) : null}
              </div>
              <DailyBoostChart daily={boost.daily} trendDeltaPct={boost.trendDeltaPct} />
            </div>
          ) : null}
          <div className="space-y-1.5">
            <div className="font-medium text-foreground">Model acceptance rankings</div>
            <p className="text-[11px] text-muted-foreground">Only runs with a recorded decision appear in rankings. All recorded runs appear under model usage below.</p>
            <div className="grid gap-2 sm:grid-cols-2">
              {rankings.map(({ label, comparison }) => {
                const models = comparison?.models ?? [];
                return (
                  <div key={label} className="space-y-2 rounded-md border border-border/60 px-2.5 py-2">
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="font-medium text-foreground">{label}</div>
                      {comparison && comparison.totalDecided > 0 ? (
                        <span className="text-[11px] text-muted-foreground">
                          {comparison.totalDecided} decided
                        </span>
                      ) : null}
                    </div>
                    {comparison?.status === "insufficient_models" ? (
                      <div
                        className="rounded border border-border bg-muted/40 px-2 py-1.5 text-[11px] leading-snug text-muted-foreground"
                        title={comparison.warning ?? undefined}
                      >
                        Need at least 2 tested models to compare.
                      </div>
                    ) : comparison?.status === "insufficient_evidence" ? (
                      <div
                        className="rounded border border-border bg-muted/40 px-2 py-1.5 text-[11px] leading-snug text-muted-foreground"
                        title={comparison.warning ?? undefined}
                      >
                        <span className="font-medium text-foreground">Too close to call yet: </span>
                        {comparison.bestVsWorstTargetLabel &&
                        comparison.bestVsWorstPAdj !== null &&
                        comparison.bestVsWorstPAdj < comparison.alpha
                          ? `top model beats ${comparison.bestVsWorstTargetLabel}, but the lead over runner-up isn’t proven.`
                          : "need more turns to be sure."}
                      </div>
                    ) : comparison?.status === "significant_leader" && comparison.leaderLabel ? (
                      <div
                        className="rounded border border-primary/35 bg-primary/5 px-2 py-1 text-[11px] leading-snug text-primary-text"
                        title={`adj. Fisher p=${formatPValue(comparison.leaderVsClosestPAdj)}, α=${comparison.alpha}`}
                      >
                        Clear leader: <span className="font-mono font-medium">{comparison.leaderLabel}</span>
                      </div>
                    ) : null}
                    {models.length === 0 ? (
                      <p className="text-muted-foreground">No decisions recorded yet.</p>
                    ) : (
                      <ol className="space-y-1.5">
                        {models.map((model) => (
                          <li
                            key={model.modelLabel}
                            className="space-y-0.5"
                            title={`${model.shareOfDecidedPct}% of decided turns · 95% confidence interval ${model.ciLowPct}–${model.ciHighPct}%${model.doneOverrides > 0 ? ` · ${model.doneOverrides} “Looks complete” skips excluded` : ""}`}
                          >
                            <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                              <span className="break-all font-mono text-foreground">{model.modelLabel}</span>
                              <span className="text-muted-foreground">
                                <span className="font-medium text-foreground">{model.acceptanceRatePct}%</span>
                                {` (${model.accepted}/${model.decided})`}
                              </span>
                            </div>
                            <div className="text-[10px] text-muted-foreground">
                              {model.ciLowPct}-{model.ciHighPct}% boost
                            </div>
                          </li>
                        ))}
                      </ol>
                    )}
                  </div>
                );
              })}
            </div>
            <div>
              <button
                type="button"
                aria-expanded={showRankingMethod}
                onClick={() => setShowRankingMethod((prev) => !prev)}
                className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
              >
                <Icon
                  name={showRankingMethod ? "ChevronDown" : "ChevronRight"}
                  className="size-3"
                />
                How rankings are calculated
              </button>
              {showRankingMethod ? (
                <p className="mt-1 text-[11px] leading-snug text-muted-foreground">
                  Each model uses its own actionable decided turns as denominator (excluding “Looks complete” overrides).
                  Ranked by 95% Wilson lower bound and tested with Holm-adjusted two-sided Fisher’s exact test (α=0.05).
                  Reliability depends on sample size and effect size—not a fixed turn count—and assumes comparable prompts (use Random mode).
                </p>
              ) : null}
            </div>
          </div>
          {stats.totalShown > 0 ? (
            <>
              <div className="grid grid-cols-3 gap-2">
                <div className="rounded-md border border-border bg-muted/20 px-2.5 py-2">
                  <div className="text-muted-foreground">Sent as-is</div>
                  <div className="mt-0.5 text-sm font-medium text-foreground">
                    {stats.sentDirect} <span className="text-xs font-normal text-muted-foreground">({fmtPct(stats.directRatePct)})</span>
                  </div>
                </div>
                <div className="rounded-md border border-border bg-muted/20 px-2.5 py-2">
                  <div className="text-muted-foreground">Edited</div>
                  <div className="mt-0.5 text-sm font-medium text-foreground">
                    {stats.sentEdited} <span className="text-xs font-normal text-muted-foreground">({fmtPct(stats.editRatePct)})</span>
                  </div>
                  {stats.avgEditWordsChangedPct !== null ? (
                    <div className="text-[11px] text-muted-foreground">
                      Avg {stats.avgEditWordsChangedPct}% changed
                    </div>
                  ) : null}
                </div>
                <div className="rounded-md border border-border bg-muted/20 px-2.5 py-2">
                  <div className="text-muted-foreground">Ignored</div>
                  <div className="mt-0.5 text-sm font-medium text-foreground">
                    {stats.ignoredOwnPrompt} <span className="text-xs font-normal text-muted-foreground">({fmtPct(stats.ignoreRatePct)})</span>
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                <span>Shown: {stats.totalShown}</span>
                <span>Pending: {stats.pending}</span>
                {stats.dismissedOnly > 0 ? <span>Dismissed: {stats.dismissedOnly}</span> : null}
                {stats.bySuggestedDone.done.ignoredOwnPrompt > 0 ? (
                  <span>“Looks complete” skipped: {stats.bySuggestedDone.done.ignoredOwnPrompt}</span>
                ) : null}
              </div>
            </>
          ) : null}

          {stats.modelUsage.nextStep.totalRuns > 0 || stats.modelUsage.enhancer.totalRuns > 0 ? (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {(
                [
                  { label: "Next Step models", usage: stats.modelUsage.nextStep },
                  { label: "Enhance models", usage: stats.modelUsage.enhancer },
                ] as const
              ).map(({ label, usage }) =>
                usage.totalRuns > 0 ? (
                  <div key={label} className="space-y-1.5 rounded-md border border-border/60 bg-muted/15 px-2.5 py-2">
                    <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
                      <span>{label}</span>
                      <span>{usage.totalRuns} runs</span>
                    </div>
                    {usage.models.map((m) => (
                      <div
                        key={m.modelLabel}
                        className="space-y-0.5"
                        title={m.fallbackRuns > 0 ? `${m.fallbackRuns} of ${m.runs} via fallback` : undefined}
                      >
                        <div className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="truncate font-mono text-foreground">{m.modelLabel}</span>
                          <span className="shrink-0 text-muted-foreground">
                            {m.usageSharePct}% ({m.runs})
                          </span>
                        </div>
                        <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
                          <div
                            className="h-full rounded-full bg-foreground/60"
                            style={{ width: `${Math.max(4, m.usageSharePct)}%` }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null,
              )}
            </div>
          ) : null}

          {stats.bySource.length > 1 ? (
            <div className="space-y-1">
              <div className="text-[11px] font-medium text-muted-foreground">By mode</div>
              {stats.bySource.map((src) => (
                <div
                  key={src.source}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 px-2.5 py-1.5"
                >
                  <span className="font-medium text-foreground">
                    {src.source === "deep-think" ? "Deep Think" : "Next Step"}
                  </span>
                  <span className="text-muted-foreground">
                    {src.sentDirect} as-is · {src.sentEdited} edited · {src.ignoredOwnPrompt} ignored
                  </span>
                </div>
              ))}
            </div>
          ) : null}

          {healthToShow.length > 0 ? (
            <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/15 px-2.5 py-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-muted-foreground">
                  Model health &amp; cooldowns
                </span>
                {activeCooldowns.length > 0 ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-6 px-2 text-[11px]"
                    disabled={clearingCooldownKey !== null}
                    onClick={() => void handleClearCooldown()}
                  >
                    {clearingCooldownKey === "__all__" ? "Clearing…" : `Clear all cooldowns (${activeCooldowns.length})`}
                  </Button>
                ) : null}
              </div>
              <div className="space-y-1.5">
                {healthToShow.map((entry) => {
                  const isBlocked = Boolean(entry.blockedUntil && entry.blockedUntil > Date.now());
                  return (
                    <div key={entry.modelKey} className="space-y-0.5 rounded border border-border/50 bg-background/60 px-2 py-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                        <span className="truncate font-mono text-foreground">{entry.modelLabel}</span>
                        <div className="flex items-center gap-1.5">
                          <span className="text-muted-foreground">
                            {entry.successCount} ok · {entry.failureCount} fail
                          </span>
                          {isBlocked && entry.blockedUntil ? (
                            <>
                              <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                                {entry.cooldownKind === "transient" ? "Backoff" : "Quota"} · {fmtCooldownRemaining(entry.blockedUntil)}
                              </span>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-5 px-1.5 text-[10px]"
                                disabled={clearingCooldownKey !== null}
                                onClick={() => void handleClearCooldown(entry.modelKey)}
                              >
                                {clearingCooldownKey === entry.modelKey ? "Clearing…" : "Clear"}
                              </Button>
                            </>
                          ) : null}
                        </div>
                      </div>
                      {entry.lastError ? (
                        <p className="truncate text-[10px] text-muted-foreground" title={entry.lastError}>
                          {entry.lastError}
                        </p>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}


        </div>
      )}
    </div>
  );
}

function WhyAmplifierSettingsSection() {
  return <OperatorOverviewSection onCopy={copyPromptText} />;
}

function CreditsSettingsSection() {
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
      <span>Created by Tim</span>
      <span aria-hidden="true" className="text-muted-foreground">·</span>
      <UrlLink
        href="https://ailedbusiness.com"
        target="_blank"
        rel="noreferrer"
        className="text-primary underline underline-offset-4"
      >
        ailedbusiness.com
      </UrlLink>
      <span aria-hidden="true" className="text-muted-foreground">·</span>
      <span className="font-mono text-xs text-muted-foreground">v{PLUGIN_VERSION}</span>
    </div>
  );
}

interface InlinePickerController {
  commitPending: () => Promise<AmplifierModelSelection | null>;
  discardPending: () => void;
}

function InlineAmplifierModelPicker({
  threadId,
  feature = "enhancer",
  align = "end",
  disabled = false,
  className,
  onSaved,
  controllerRef,
  onPendingStateChange,
}: {
  threadId?: string | null;
  feature?: ModelFeature;
  align?: "start" | "center" | "end";
  disabled?: boolean;
  className?: string;
  onSaved?: (saved: AmplifierModelSelection) => void;
  controllerRef?: MutableRefObject<InlinePickerController | null>;
  onPendingStateChange?: (hasPending: boolean) => void;
}) {
  const { selection, saving, loadError, reload, updateModel } = useAmplifierModel(feature, threadId);
  const deferProviderSwitch = Boolean(onSaved);
  const [draftSelection, setDraftSelection] = useState<AmplifierModelSelection | null>(null);
  const [pendingFixedChoice, setPendingFixedChoice] = useState<AmplifierModelSelection | null>(null);
  const [pickerResetKey, setPickerResetKey] = useState(0);
  const draftRef = useRef<AmplifierModelSelection | null>(null);
  const pendingFixedRef = useRef<AmplifierModelSelection | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const confirmedModelClickRef = useRef(false);
  const wasOpenRef = useRef(false);

  draftRef.current = draftSelection;
  pendingFixedRef.current = pendingFixedChoice;

  useEffect(() => {
    onPendingStateChange?.(Boolean(draftSelection || pendingFixedChoice));
  }, [draftSelection, pendingFixedChoice, onPendingStateChange]);

  const commitSelection = useCallback(
    async (next: AmplifierModelSelection) => {
      draftRef.current = null;
      pendingFixedRef.current = null;
      setDraftSelection(null);
      setPendingFixedChoice(null);
      confirmedModelClickRef.current = false;
      const saved = await updateModel(next);
      if (saved) onSaved?.(saved);
      return saved;
    },
    [updateModel, onSaved],
  );

  useEffect(() => {
    if (!controllerRef) return;
    controllerRef.current = {
      commitPending: async () => {
        const pending = draftRef.current ?? pendingFixedRef.current;
        if (!pending) return null;
        return await commitSelection(pending);
      },
      discardPending: () => {
        draftRef.current = null;
        pendingFixedRef.current = null;
        confirmedModelClickRef.current = false;
        setDraftSelection(null);
        setPendingFixedChoice(null);
        setPickerResetKey((k) => k + 1);
      },
    };
    return () => {
      controllerRef.current = null;
    };
  }, [controllerRef, commitSelection]);

  // When a provider switch is staged (Click 1), watch for Click 2 on the new provider's default model
  // (where the host picker closes without firing onChange because value already matches) or dismissal.
  useEffect(() => {
    if (!deferProviderSwitch || !draftSelection) return;

    let closeTimer: number | null = null;
    let drawerFallbackTimer: number | null = null;

    const handleDocClickCapture = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      if (!target) return;
      const popover = target.closest('[data-radix-popper-content-wrapper], [role="dialog"]');
      if (!popover) {
        confirmedModelClickRef.current = false;
        return;
      }
      const btn = target.closest("button");
      if (!btn) return;
      // Exclude provider tabs (aria-pressed), More models / Effort triggers (aria-expanded), and disabled rows
      if (
        btn.hasAttribute("aria-pressed") ||
        btn.hasAttribute("aria-expanded") ||
        btn.disabled ||
        btn.getAttribute("aria-disabled") === "true"
      ) {
        return;
      }
      if (btn.closest('[role="listbox"], .overflow-y-auto')) {
        confirmedModelClickRef.current = true;
        // Fallback timer for drawer presentations without trigger aria-expanded transitions
        if (drawerFallbackTimer !== null) window.clearTimeout(drawerFallbackTimer);
        drawerFallbackTimer = window.setTimeout(() => {
          drawerFallbackTimer = null;
          if (draftRef.current && confirmedModelClickRef.current && !wasOpenRef.current) {
            commitSelection(draftRef.current);
          }
        }, 60);
      }
    };

    const handleDocKeyCapture = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        confirmedModelClickRef.current = false;
        return;
      }
      if (ev.key !== "Enter") return;
      const target = ev.target as HTMLElement | null;
      if (!target) return;
      const popover = target.closest('[data-radix-popper-content-wrapper], [role="dialog"]');
      if (!popover) return;
      const activeId = target.getAttribute("aria-activedescendant");
      if (activeId) {
        const activeEl = document.getElementById(activeId);
        if (
          activeEl &&
          !activeEl.hasAttribute("aria-pressed") &&
          !activeEl.hasAttribute("aria-expanded") &&
          activeEl.getAttribute("aria-disabled") !== "true" &&
          Boolean(activeEl.closest('[role="listbox"], .overflow-y-auto'))
        ) {
          confirmedModelClickRef.current = true;
        }
      }
    };

    document.addEventListener("click", handleDocClickCapture, true);
    document.addEventListener("keydown", handleDocKeyCapture, true);

    const triggerEl = wrapRef.current?.querySelector("button[aria-expanded], button[data-state]");
    const readOpen = () =>
      Boolean(
        triggerEl &&
          (triggerEl.getAttribute("aria-expanded") === "true" ||
            triggerEl.getAttribute("data-state") === "open"),
      );
    wasOpenRef.current = readOpen();

    let observer: MutationObserver | null = null;
    if (triggerEl) {
      observer = new MutationObserver(() => {
        const isOpen = readOpen();
        const wasOpen = wasOpenRef.current;
        wasOpenRef.current = isOpen;
        if (wasOpen && !isOpen) {
          if (closeTimer !== null) window.clearTimeout(closeTimer);
          closeTimer = window.setTimeout(() => {
            closeTimer = null;
            const pending = draftRef.current;
            // A provider switch closes the host menu. Keep that choice staged
            // so the next open can still pick a model and effort.
            if (!pending || !confirmedModelClickRef.current) return;
            commitSelection(pending);
          }, 0);
        }
      });
      observer.observe(triggerEl, {
        attributes: true,
        attributeFilter: ["aria-expanded", "data-state"],
      });
    }

    return () => {
      if (closeTimer !== null) window.clearTimeout(closeTimer);
      if (drawerFallbackTimer !== null) window.clearTimeout(drawerFallbackTimer);
      document.removeEventListener("click", handleDocClickCapture, true);
      document.removeEventListener("keydown", handleDocKeyCapture, true);
      observer?.disconnect();
    };
  }, [deferProviderSwitch, draftSelection, commitSelection]);

  if (!selection) {
    if (loadError) {
      return (
        <div className="flex h-8 items-center gap-2 text-xs text-muted-foreground">
          <span className="truncate">Couldn&apos;t load models</span>
          <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={reload}>
            Retry
          </Button>
        </div>
      );
    }
    return (
      <div className="flex h-8 items-center text-xs text-muted-foreground">
        Loading models…
      </div>
    );
  }

  const displayedSelection = draftSelection ?? selection;

  return (
    <div ref={wrapRef} className="inline-flex min-w-0 max-w-full items-center">
      <PrimaryModelPicker
        key={pickerResetKey}
        selection={displayedSelection}
        onPendingFixedChange={setPendingFixedChoice}
        onChange={(next) => {
          const normalized = normalizePickerInput(next);
          if (deferProviderSwitch && !isRandomModel(normalized) && !isRandomModel(displayedSelection) &&
            normalized.providerId !== displayedSelection.providerId) {
            confirmedModelClickRef.current = false;
            draftRef.current = normalized;
            setDraftSelection(normalized);
            return;
          }
          void commitSelection(normalized);
        }}
        align={align}
        disabled={disabled || saving}
        className={className}
      />
    </div>
  );
}

function isNestedModelPickerTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(
    "[data-radix-popper-content-wrapper], [data-model-picker], [role='listbox'], [role='menu']",
  ));
}

function EnhanceActionButton() {
  const composer = useComposer();
  const rpc = useRpc<typeof rpcContract>();
  const { values: settingsValues } = useSettings();
  const enhancerEnabled = settingsValues?.enhancerEnabled !== false;
  featureFlags.enhancerEnabled = enhancerEnabled;
  const rawDraft = composer.draft?.text ?? composer.text ?? "";
  const trimmed = rawDraft.trim();
  const composerKey = composerScopeKey(composer);
  const isEnhancing = useIsComposerEnhancing(composerKey);
  const undoEntry = useComposerUndoEntry(composerKey);
  const canUndo = Boolean(undoEntry && rawDraft !== undoEntry.originalRaw);
  const threadId = composer.scope?.kind === "thread"
    ? composer.scope.threadId
    : composer.scope?.kind === "side-chat"
      ? composer.scope.childThreadId ?? composer.scope.parentThreadId ?? null
      : null;
  const parentThreadId = composer.scope?.kind === "side-chat" && composer.scope.childThreadId ? composer.scope.parentThreadId ?? undefined : undefined;
  const [pickerOpen, setPickerOpen] = useState(false);
  const [threadModel, setThreadModel] = useState<ThreadEnhancerModel | null>(null);
  const [draftModel, setDraftModel] = useState<AmplifierModelSelection | null>();
  const [draftLocalOnly, setDraftLocalOnly] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);
  const localOnlyId = useId();
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressClickUntil = useRef(0);
  const clearHold = () => {
    if (holdTimer.current !== null) clearTimeout(holdTimer.current);
    holdTimer.current = null;
  };
  useEffect(() => () => clearHold(), []);
  useEffect(() => {
    if (!pickerOpen || !threadId) return;
    let active = true;
    setThreadModel(null);
    setDraftModel(undefined);
    setDraftLocalOnly(undefined);
    setModelError(null);
    void rpc.call("get_thread_enhancer_model", { threadId, parentThreadId }).then((prefs) => {
      if (active) setThreadModel(prefs);
    }).catch(() => { if (active) setModelError("Couldn’t load the model."); });
    return () => { active = false; };
  }, [pickerOpen, threadId, parentThreadId, rpc]);
  useRealtime("thread-enhancer-model-updated", (event: unknown) => {
    const prefs = event as ThreadEnhancerModel | null;
    if (prefs?.threadId === threadId) setThreadModel(prefs);
  });

  async function savePreferences() {
    if (!threadId || pendingEnhancePreferenceSaves.has(threadId)) return;
    if (draftModel === undefined && draftLocalOnly === undefined) {
      setPickerOpen(false);
      return;
    }
    setSaving(true);
    setModelError(null);
    const save = rpc.call("set_thread_enhancer_model", {
      threadId,
      parentThreadId,
      ...(draftModel !== undefined ? { model: draftModel } : {}),
      ...(draftLocalOnly !== undefined ? { localOnly: draftLocalOnly } : {}),
    });
    pendingEnhancePreferenceSaves.set(threadId, save);
    try {
      await save;
      setPickerOpen(false);
    } catch {
      setModelError("Couldn’t save Enhance settings. Try again.");
    } finally {
      pendingEnhancePreferenceSaves.delete(threadId);
      setSaving(false);
    }
  }

  if (!enhancerEnabled && !canUndo) return null;

  return (
    <TooltipProvider>
    <div className="flex items-center gap-1">
      {canUndo ? (
        <HintTooltip label="Undo enhance — restore previous draft">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 gap-1 px-2 text-xs"
            disabled={isEnhancing}
            aria-label="Undo edit and restore previous draft"
            onClick={() => {
              if (manualTriggers.has(composerKey)) {
                fireManualTrigger(composerKey, "undo");
                return;
              }
              if (!undoEntry) return;
              try {
                writeComposerText(composer, undoEntry.originalRaw);
                composer.focus?.();
                setComposerUndoEntry(composerKey, null);
              } catch (err) {
                toast.error(err instanceof Error ? err.message : "Failed to restore previous draft");
              }
            }}
          >
            <Icon name="RotateCcw" fallback="FolderSync" className="size-3.5" />
            Undo
          </Button>
        </HintTooltip>
      ) : null}
      {enhancerEnabled ? (
        <HintTooltip label="Enhance prompt · Right-click or long-press to choose a model">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={cn("h-7 gap-1 px-2 text-xs", !trimmed && "opacity-50")}
            disabled={isEnhancing}
            aria-disabled={!trimmed || isEnhancing}
            aria-label={isEnhancing ? "Enhancing prompt" : "Enhance prompt"}
            aria-haspopup="dialog"
            aria-keyshortcuts="Shift+F10"
            onContextMenu={(event) => {
              event.preventDefault();
              clearHold();
              setPickerOpen(true);
            }}
            onKeyDown={(event) => {
              if ((event.shiftKey && event.key === "F10") || event.key === "ContextMenu") {
                event.preventDefault();
                setPickerOpen(true);
              }
            }}
            onPointerDown={(event) => {
              if (event.pointerType !== "touch" && event.pointerType !== "pen") return;
              clearHold();
              suppressClickUntil.current = 0;
              holdTimer.current = setTimeout(() => {
                holdTimer.current = null;
                suppressClickUntil.current = Date.now() + 1000;
                setPickerOpen(true);
              }, 550);
            }}
            onPointerUp={clearHold}
            onPointerCancel={clearHold}
            onPointerLeave={clearHold}
            onClick={() => {
              if (Date.now() < suppressClickUntil.current) { suppressClickUntil.current = 0; return; }
              if (!trimmed) return;
              fireManualTrigger(composerKey, "enhance");
            }}
          >
            <Icon
              name={isEnhancing ? "Loading" : "Zap"}
              className={cn("size-3.5", isEnhancing && "animate-spin")}
            />
            {isEnhancing ? "Enhancing…" : "Enhance"}
          </Button>
        </HintTooltip>
      ) : null}
      <Dialog open={pickerOpen} onOpenChange={(open) => { if (!saving) setPickerOpen(open); }}>
        <DialogContent
          onPointerDownOutside={(event) => {
            if (isNestedModelPickerTarget(event.target)) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (isNestedModelPickerTarget(event.target)) event.preventDefault();
          }}
          onFocusOutside={(event) => {
            if (isNestedModelPickerTarget(event.target)) event.preventDefault();
          }}
        >
          <DialogHeader>
            <DialogTitle>Enhance model</DialogTitle>
            <DialogDescription>
              {threadId ? "Choose a model for this thread." : "New threads use the global Prompt Enhancer model from Settings."}
            </DialogDescription>
          </DialogHeader>
          {threadId && threadModel?.threadId === threadId ? (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span>{(draftModel === undefined ? threadModel.modelOverride : draftModel) ? "This thread" : "Global default"}</span>
                {(draftModel === undefined ? threadModel.modelOverride : draftModel) ? (
                  <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => setDraftModel(null)}>
                    Use global default
                  </Button>
                ) : null}
              </div>
              <PrimaryModelPicker
                selection={draftModel === undefined ? threadModel.model : draftModel ?? threadModel.defaultModel}
                onChange={setDraftModel}
                align="start"
                disabled={saving}
              />
              <div className="flex items-center gap-2 text-sm">
                <Checkbox
                  id={localOnlyId}
                  checked={draftLocalOnly ?? threadModel.localOnly}
                  onCheckedChange={(checked) => setDraftLocalOnly(checked === true)}
                  disabled={saving}
                />
                <label htmlFor={localOnlyId}>Keep Enhance on this Mac</label>
              </div>
              {modelError ? <p role="alert" className="text-xs text-destructive">{modelError}</p> : null}
              <div className="flex justify-end">
                <Button type="button" size="sm" disabled={saving} onClick={() => void savePreferences()}>Done</Button>
              </div>
            </div>
          ) : threadId ? <p className="text-xs text-muted-foreground">{modelError ?? "Loading model…"}</p> : null}
        </DialogContent>
      </Dialog>
    </div>
    </TooltipProvider>
  );
}

type ThreadBrief = { threadId: string; goal: string; label: string; cue: string; origin: string };

function briefCueIconName(label: string): string {
  switch (label) {
    case "Todo":
      return "ListTodo";
    case "Blocked":
      return "AlertTriangle";
    default:
      return "Info";
  }
}

function ThreadBriefRowIcon({
  name,
  label,
  tooltip,
  className,
}: {
  name: string;
  label: string;
  tooltip: string;
  className?: string;
}) {
  return (
    <HintTooltip label={tooltip} side="right">
      <span
        role="img"
        aria-label={label}
        className={cn(
          "inline-flex h-[1.375em] w-4 shrink-0 cursor-default items-center justify-center",
          className,
        )}
      >
        <Icon name={name} className="size-3.5" aria-hidden="true" />
      </span>
    </HintTooltip>
  );
}

const threadSettingsCache = new Map<string, ThreadNextStepSettings>();

function saveThreadSettingsCache(prefs: ThreadNextStepSettings) {
  threadSettingsCache.set(prefs.threadId, prefs);
}

function ThreadBriefCard({ threadId, busy, onDisable }: { threadId: string; busy: boolean; onDisable: () => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const [brief, setBrief] = useState<ThreadBrief | null>(null);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  useRealtime("suggestion-updated", (payload: unknown) => {
    const update = payload as { threadId?: string; status?: string } | null;
    if (update?.threadId === threadId && (update.status === "thread-idle" || update.status === "ready")) {
      setRevision(value => value + 1);
    }
  });
  useEffect(() => {
    if (connection === "reconnecting") return;
    let current = true;
    setFailed(false);
    setBrief(prev => (prev?.threadId === threadId ? prev : null));
    void rpc.call("get_thread_brief", { threadId }).then(result => {
      if (current && result.threadId === threadId) setBrief(result);
    }).catch(() => {
      if (current) setFailed(true);
    });
    return () => { current = false; };
  }, [rpc, threadId, busy, revision, connection]);

  const activeBrief = brief?.threadId === threadId ? brief : null;
  const showNow = Boolean(
    activeBrief?.origin &&
    activeBrief.goal &&
    !isSameBriefText(activeBrief.origin, activeBrief.goal),
  );

  const cueTooltip = activeBrief?.label === "Todo"
    ? "Todo — open task"
    : activeBrief?.label === "Blocked"
      ? "Blocked — remaining issue or blocker"
      : "Note — thread highlight";

  return (
    <section aria-label="Thread summary" className="relative rounded-lg border border-border bg-card px-2.5 py-1.5 pr-8 text-xs leading-snug">
      <HintTooltip label="Turn off TLDR for this thread">
        <button
          type="button"
          className="absolute right-1.5 top-1 inline-flex size-5 cursor-pointer items-center justify-center rounded text-muted-foreground/70 hover:bg-muted hover:text-foreground"
          aria-label="Turn off TLDR for this thread"
          onClick={(event) => {
            event.stopPropagation();
            onDisable();
          }}
        >
          <Icon name="X" className="size-3" />
        </button>
      </HintTooltip>
      <div className="flex items-start gap-2">
        <ThreadBriefRowIcon
          name="Target"
          label="Goal"
          tooltip="Goal — main thread objective"
          className="text-foreground/70"
        />
        <span className="min-w-0 flex-1 break-words text-foreground">
          {failed && !activeBrief
            ? <>Summary unavailable. <button type="button" className="underline" onClick={() => setRevision(value => value + 1)}>Retry</button></>
            : activeBrief ? activeBrief.origin || activeBrief.goal || "No conversation yet." : "Loading…"}
        </span>
      </div>
      {showNow && activeBrief && (
        <div className="mt-0.5 flex items-start gap-2 text-muted-foreground">
          <ThreadBriefRowIcon
            name="Clock"
            label="Now"
            tooltip="Now — latest thread status"
          />
          <span className="min-w-0 flex-1 break-words">{activeBrief.goal}</span>
        </div>
      )}
      {activeBrief?.cue && (
        <div className="mt-0.5 flex items-start gap-2 text-muted-foreground">
          <ThreadBriefRowIcon
            name={briefCueIconName(activeBrief.label)}
            label={activeBrief.label || "Note"}
            tooltip={cueTooltip}
          />
          <span className="min-w-0 flex-1 break-words">{activeBrief.cue}</span>
        </div>
      )}
    </section>
  );
}

function ThreadReviewBanner() {
  const composer = useComposer();
  const { threadId } = useRoomContext();
  const rpc = useRpc<typeof rpcContract>();
  const realtimeConnState = useRealtimeConnectionState();
  const { values } = useSettings();
  const active = composer.scope.kind === "thread" && composer.scope.threadId === threadId;
  const currentThreadId = composer.scope?.kind === "thread" ? composer.scope.threadId : null;
  const [threadNextStep, setThreadNextStep] = useState<ThreadNextStepSettings | null>(() =>
    currentThreadId ? (threadSettingsCache.get(currentThreadId) ?? null) : null,
  );

  const applyThreadPrefs = useCallback((prefs: ThreadNextStepSettings) => {
    saveThreadSettingsCache(prefs);
    setThreadNextStep(prefs);
  }, []);

  useEffect(() => {
    if (!currentThreadId) return;
    setThreadNextStep(threadSettingsCache.get(currentThreadId) ?? null);
    let current = true;
    void rpc.call("get_thread_next_step_settings", { threadId: currentThreadId }).then((prefs) => {
      saveThreadSettingsCache(prefs);
      if (current) setThreadNextStep(prefs);
    }).catch(() => {});
    return () => { current = false; };
  }, [currentThreadId, rpc, values?.nextStepEnabled, values?.threadBriefEnabled, realtimeConnState]);

  const threadPrefs = threadNextStep?.threadId === currentThreadId ? threadNextStep : null;
  const briefEnabled = threadPrefs?.briefEnabled ?? values?.threadBriefEnabled !== false;

  const handleDisableBrief = useCallback(() => {
    if (!threadId) return;
    setThreadNextStep((prev) => {
      if (!prev || prev.threadId !== threadId) return prev;
      const optimistic = { ...prev, briefEnabled: false, briefEnabledOverride: false };
      saveThreadSettingsCache(optimistic);
      return optimistic;
    });
    void rpc.call("set_thread_next_step_settings", { threadId, briefEnabled: false })
      .then(applyThreadPrefs)
      .catch((err) => {
        toast.error(String(err));
        void rpc.call("get_thread_next_step_settings", { threadId }).then(applyThreadPrefs).catch(() => {});
      });
  }, [applyThreadPrefs, rpc, threadId]);

  return (
    <TooltipProvider>
      <div className="-mb-1 flex flex-col gap-1">
        {active && threadId && briefEnabled &&
          <ThreadBriefCard key={`brief:${threadId}`} threadId={threadId} busy={composerBusy(composer)} onDisable={handleDisableBrief} />}
        <CognitiveAmplifierBanner
          key={`advisor:${composerScopeKey(composer)}`}
          sharedThreadPrefs={threadPrefs}
          onThreadPrefsChange={applyThreadPrefs}
        />
      </div>
    </TooltipProvider>
  );
}

function CognitiveAmplifierBanner({
  sharedThreadPrefs = null,
  onThreadPrefsChange,
}: {
  sharedThreadPrefs?: ThreadNextStepSettings | null;
  onThreadPrefsChange?: (prefs: ThreadNextStepSettings) => void;
}) {
  const roomCtx = useRoomContext();
  const composer = useComposer();
  const rpc = useRpc<typeof rpcContract>();
  const realtimeConnState = useRealtimeConnectionState();
  const { values: settingsValues } = useSettings();

  const anchorRef = useRef<HTMLDivElement | null>(null);

  // Shared settings
  const currentThreadId = composer?.scope?.kind === "thread" ? composer.scope.threadId : null;
  const [localThreadNextStep, setLocalThreadNextStep] = useState<ThreadNextStepSettings | null>(() =>
    currentThreadId ? (threadSettingsCache.get(currentThreadId) ?? null) : null,
  );
  const [threadEnabledDraft, setThreadEnabledDraft] = useState<{ threadId: string; enabled: boolean } | null>(null);
  const threadNextStep = sharedThreadPrefs ?? localThreadNextStep;
  const setThreadNextStep = useCallback((prefs: ThreadNextStepSettings) => {
    saveThreadSettingsCache(prefs);
    setLocalThreadNextStep(prefs);
    onThreadPrefsChange?.(prefs);
  }, [onThreadPrefsChange]);
  const threadNextStepRef = useRef<ThreadNextStepSettings | null>(null);
  threadNextStepRef.current = threadNextStep;
  const threadPrefs = threadNextStep?.threadId === currentThreadId ? threadNextStep : null;
  const nextStepEnabled = (threadEnabledDraft?.threadId === currentThreadId ? threadEnabledDraft.enabled : null)
    ?? threadPrefs?.enabled ?? settingsValues?.nextStepEnabled !== false;
  const threadBriefEnabled = threadPrefs?.briefEnabled ?? settingsValues?.threadBriefEnabled !== false;
  const showNextStepGoal = settingsValues?.nextStepShowGoal !== false;
  const showNextStepRationale = settingsValues?.nextStepShowRationale !== false;
  useEffect(() => {
    if (sharedThreadPrefs !== null || !currentThreadId) return;
    let current = true;
    void rpc.call("get_thread_next_step_settings", { threadId: currentThreadId }).then(prefs => {
      saveThreadSettingsCache(prefs);
      if (current) setLocalThreadNextStep(prefs);
    }).catch(() => {});
    return () => { current = false; };
  }, [sharedThreadPrefs, currentThreadId, rpc, settingsValues?.nextStepEnabled, settingsValues?.threadBriefEnabled, realtimeConnState]);
  const enhancerEnabled = settingsValues?.enhancerEnabled !== false;
  featureFlags.nextStepEnabled = nextStepEnabled;
  featureFlags.enhancerEnabled = enhancerEnabled;
  const enhancerAuto = settingsValues?.enhancerAuto !== false;
  const [instructionsLoaded, setInstructionsLoaded] = useState(false);
  const [kvSteering, setKvSteering] = useState("");
  const [kvPrompts, setKvPrompts] = useState({
    nextStepPrompt: "",
    enhancerFullPrompt: "",
    enhancerQuickPrompt: "",
  });

  const refreshBannerInstructions = useCallback(() => {
    void Promise.all([
      rpc.call("get_custom_steering", null).then((res) => setKvSteering(res.text)),
      rpc.call("get_advanced_prompts", null).then((res) =>
        setKvPrompts({
          nextStepPrompt: res.nextStepPrompt,
          enhancerFullPrompt: res.enhancerFullPrompt,
          enhancerQuickPrompt: res.enhancerQuickPrompt,
        }),
      ),
    ])
      .catch(() => {})
      .finally(() => setInstructionsLoaded(true));
  }, [rpc]);

  useEffect(() => {
    refreshBannerInstructions();
  }, [refreshBannerInstructions]);

  useRealtime("steering-updated", refreshBannerInstructions);
  useRealtime("advanced-prompts-updated", refreshBannerInstructions);

  const customSteering =
    kvSteering || (typeof settingsValues?.customSteering === "string" ? settingsValues.customSteering : "");
  const nextStepPrompt =
    kvPrompts.nextStepPrompt || (typeof settingsValues?.nextStepPrompt === "string" ? settingsValues.nextStepPrompt : "");
  const enhancerFullPrompt =
    kvPrompts.enhancerFullPrompt || (typeof settingsValues?.enhancerFullPrompt === "string" ? settingsValues.enhancerFullPrompt : "");
  const enhancerQuickPrompt =
    kvPrompts.enhancerQuickPrompt || (typeof settingsValues?.enhancerQuickPrompt === "string" ? settingsValues.enhancerQuickPrompt : "");
  const enhancerMinChars =
    typeof settingsValues?.enhancerMinChars === "number" ? settingsValues.enhancerMinChars : 18;
  const enhancerDelaySeconds =
    typeof settingsValues?.enhancerDelaySeconds === "number" &&
    Number.isFinite(settingsValues.enhancerDelaySeconds) &&
    settingsValues.enhancerDelaySeconds >= 0.5
      ? settingsValues.enhancerDelaySeconds
      : 4;
  const enhancerDelayMs = Math.round(enhancerDelaySeconds * 1000);
  const enhancerInstructionsKey = JSON.stringify([
    customSteering, enhancerFullPrompt, enhancerQuickPrompt,
  ]);
  useEffect(() => {
    if (!settingsValues || !instructionsLoaded) return;
    if (observedEnhancerInstructions !== null && observedEnhancerInstructions !== enhancerInstructionsKey) {
      invalidateComposerEnhancements();
    }
    observedEnhancerInstructions = enhancerInstructionsKey;
  }, [enhancerInstructionsKey, settingsValues, instructionsLoaded]);

  // Composer scope & live state
  const composerKey = composerScopeKey(composer);
  const scopeKind = composer.scope?.kind ?? "new-thread";
  const projectId = composer.scope?.kind === "new-thread" || composer.scope?.kind === "side-chat"
    ? composer.scope.projectId
    : roomCtx?.projectId ?? null;
  const threadId =
    composer.scope?.kind === "thread"
      ? composer.scope.threadId
      : composer.scope?.kind === "side-chat"
        ? composer.scope.childThreadId ?? composer.scope.parentThreadId
        : null;
  const parentThreadId = composer.scope?.kind === "side-chat" && composer.scope.childThreadId ? composer.scope.parentThreadId ?? undefined : undefined;
  const isThreadScope = scopeKind === "thread" && Boolean(threadId);
  const isRouteActive = Boolean(threadId && roomCtx?.threadId === threadId);
  const isRunning = composerBusy(composer);
  const isSubmitting = Boolean(composer.isSubmitting);
  const isSubmittingBlocked = Boolean(composer.isSubmittingBlocked);
  const submittingBlockedReason = composer.submittingBlockedReason ?? null;
  const canSubmit = canSubmitComposer(composer);
  const sendDisabled = !canSubmit || isRunning || isSubmittingBlocked;
  const rawDraft = composer.draft?.text ?? composer.text ?? "";
  const trimmedDraft = rawDraft.trim();

  // Next Step state
  const [nextStepState, setNextStepState] = useState<NextStepStatusResponse | null>(null);
  const [deepThink, setDeepThink] = useState<DeepThinkStatus | null>(null);
  const [sendingNextStep, setSendingNextStep] = useState(false);
  const [nextStepPickerOpen, setNextStepPickerOpen] = useState(false);
  const [hasPendingNextStepModel, setHasPendingNextStepModel] = useState(false);
  const nextStepPickerControllerRef = useRef<InlinePickerController | null>(null);
  const [viewedPrompt, setViewedPrompt] = useState<{
    key: string;
    prompt?: string | null;
    error?: string;
  } | null>(null);
  const viewedPromptRequest = useRef(0);
  const nextStepGenRef = useRef(0);
  const nextStepStateRef = useRef<NextStepStatusResponse | null>(null);
  const nextStepThreadIdRef = useRef<string | null>(null);
  const refreshNextStepAfterRunRef = useRef(false);
  const manualNextStepRefreshRef = useRef(false);
  nextStepStateRef.current = nextStepState;

  // Prompt Enhancer state (scoped per composerKey in module store so switching threads never cancels or drops runs)
  const [sendingEnhanced, setSendingEnhanced] = useState(false);
  const enhanceRecord = useComposerEnhanceRecord(composerKey);
  const enhancing = enhanceRecord.enhancing;
  const enhancingAndSending = enhanceRecord.enhancingAndSending;
  const enhanceResult = enhanceRecord.result;
  const enhanceSourceDraft = enhanceRecord.sourceDraft;
  const enhanceUndo = useComposerUndoEntry(composerKey);
  const manualEnhanceSubmission = useRef<{
    key: string;
    id: number;
    draft: string;
    original: string;
    rewrite: string;
    applied: boolean;
  } | null>(null);
  const directEnhanceSubmission = useRef<{ key: string; id?: number; recorded: boolean; submittedText: string } | null>(null);
  const pendingShownEnhanceRef = useRef<Map<string, { id: number; original: string; rewrite: string }>>(new Map());
  const markedEnhanceShownRef = useRef<Set<number>>(new Set());

  const shownEnhanceForKey = pendingShownEnhanceRef.current.get(composerKey);
  if (manualEnhanceSubmission.current?.key !== composerKey) manualEnhanceSubmission.current = null;
  if (trimmedDraft && !isSubmitting && !directEnhanceSubmission.current) {
    if (enhanceUndo?.usageEventId !== undefined) {
      manualEnhanceSubmission.current = {
        key: composerKey,
        id: enhanceUndo.usageEventId,
        draft: trimmedDraft,
        original: enhanceUndo.originalRaw.trim(),
        rewrite: enhanceUndo.appliedText,
        applied: true,
      };
    } else if (enhancerEnabled && enhanceResult?.status === "ready" && enhanceResult.usageEventId !== undefined && trimmedDraft === enhanceSourceDraft) {
      manualEnhanceSubmission.current = {
        key: composerKey,
        id: enhanceResult.usageEventId,
        draft: trimmedDraft,
        original: enhanceSourceDraft,
        rewrite: enhanceResult.enhanced,
        applied: false,
      };
    } else if (enhancerEnabled && shownEnhanceForKey) {
      manualEnhanceSubmission.current = {
        key: composerKey,
        id: shownEnhanceForKey.id,
        draft: trimmedDraft,
        original: shownEnhanceForKey.original,
        rewrite: shownEnhanceForKey.rewrite,
        applied: false,
      };
    } else {
      manualEnhanceSubmission.current = null;
    }
  }

  const activeShownTurnKeyRef = useRef<{ threadId: string; turnKey: string } | null>(null);

  const recordEnhanceOutcome = useCallback(
    (usageEventId: number | undefined, accepted: boolean, submittedText?: string) => {
      if (usageEventId === undefined) return;
      for (const [key, entry] of pendingShownEnhanceRef.current.entries()) {
        if (entry.id === usageEventId) pendingShownEnhanceRef.current.delete(key);
      }
      const linkedTurnKey =
        threadId && activeShownTurnKeyRef.current?.threadId === threadId
          ? activeShownTurnKeyRef.current.turnKey
          : undefined;
      void rpc
        .call("record_enhance_outcome", {
          usageEventId,
          accepted,
          submittedText,
          turnKey: linkedTurnKey,
        })
        .catch(() => {});
    },
    [rpc, threadId],
  );

  const submitEnhancement = useCallback(async (id?: number, submittedText = "") => {
    const targetKey = composerKey;
    const submission = { key: targetKey, id, recorded: false, submittedText };
    directEnhanceSubmission.current = submission;
    try {
      await sendComposer(composer);
      if (!submission.recorded) {
        submission.recorded = true;
        recordEnhanceOutcome(id, true, submittedText);
      }
      if (pendingShownEnhanceRef.current.get(targetKey)?.id === id) {
        pendingShownEnhanceRef.current.delete(targetKey);
      }
    } finally {
      if (directEnhanceSubmission.current === submission) directEnhanceSubmission.current = null;
    }
  }, [composer, composerKey, recordEnhanceOutcome]);

  const applyingEnhancedRef = useRef(false);
  const latestComposerKeyRef = useRef(composerKey);
  const latestRawDraftRef = useRef("");
  const latestDraftRef = useRef("");
  const prevRawDraftForKeyRef = useRef<{ key: string; raw: string }>({
    key: composerKey,
    raw: rawDraft,
  });

  latestComposerKeyRef.current = composerKey;
  latestRawDraftRef.current = rawDraft;
  latestDraftRef.current = trimmedDraft;

  useEffect(() => {
    activeBannerScopes.add(composerKey);
    return () => {
      activeBannerScopes.delete(composerKey);
    };
  }, [composerKey]);

  const cancelServerEnhanceForKey = useCallback(
    (targetKey: string, targetThreadId?: string | null, draftText?: string) => {
      const rec = getComposerEnhanceRecord(targetKey);
      const activeId = rec.activeRequestId;
      if (activeId) {
        updateComposerEnhanceRecord(targetKey, (prev) =>
          prev.activeRequestId === activeId ? { ...prev, activeRequestId: null } : prev,
        );
        void rpc.call("cancel_enhance", { requestId: activeId }).catch(() => {});
      }
      if (targetThreadId && draftText) {
        void rpc.call("dismiss_enhance_state", { threadId: targetThreadId, draft: draftText }).catch(() => {});
      }
    },
    [rpc],
  );

  const cancelActiveEnhanceForKey = useCallback(
    (targetKey: string, targetThreadId?: string | null, draftText?: string) => {
      cancelServerEnhanceForKey(targetKey, targetThreadId, draftText);
      updateComposerEnhanceRecord(targetKey, (prev) => ({
        ...prev,
        gen: prev.gen + 1,
        andSendGen: prev.andSendGen + 1,
        activeRequestId: null,
        enhancing: false,
        enhancingAndSending: false,
        manual: false,
        result: null,
        sourceDraft: "",
        sourceRawDraft: "",
      }));
    },
    [cancelServerEnhanceForKey],
  );

  const suppressEnhance = useCallback(
    (text: string) => {
      addSuppressedEnhance(composerKey, text);
    },
    [composerKey],
  );

  // Strict on-screen visibility gate so hidden <Activity> tabs never pre-run Next Step
  const isVisibleOnScreen = useCallback(() => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return false;
    const el = anchorRef.current;
    if (el) return el.offsetParent !== null;
    return isRouteActive;
  }, [isRouteActive]);

  const fetchNextStep = useCallback(
    async (opts?: {
      generate?: boolean;
      force?: boolean;
      allowHidden?: boolean;
      allowDisabled?: boolean;
      restore?: Pick<NextStepSuggestion, "turnKey" | "updatedAt">;
    }) => {
      if (!isThreadScope || !threadId || (!nextStepEnabled && !opts?.allowDisabled)) return;
      if (trimmedDraft && !opts?.allowHidden) return;
      if (!opts?.force && !opts?.allowHidden && !isVisibleOnScreen()) return;
      const reqId = ++nextStepGenRef.current;
      if (opts?.force) manualNextStepRefreshRef.current = true;
      try {
        const res = await rpc.call("get_suggestion", {
          threadId,
          generate: opts?.generate ?? true,
          force: opts?.force ?? false,
          restore: opts?.restore,
        });
        if (nextStepGenRef.current === reqId) {
          setNextStepState(res);
          if (opts?.force && res.status !== "generating") manualNextStepRefreshRef.current = false;
        }
        return res;
      } catch (err) {
        if (opts?.force && nextStepGenRef.current === reqId) {
          manualNextStepRefreshRef.current = false;
          toast.error(err instanceof Error ? err.message : "Next Step couldn’t regenerate.");
        } else if (opts?.restore && nextStepGenRef.current === reqId) {
          toast.error("Couldn’t show Next Step. Try again.");
        }
      }
    },
    [isThreadScope, threadId, nextStepEnabled, trimmedDraft, rpc, isVisibleOnScreen],
  );

  const runEnhance = useCallback(
    async (opts?: { force?: boolean; draftOverride?: string; variant?: EnhancerVariant }) => {
      const targetKey = composerKey;
      const targetThreadId = threadId;
      const draft = (opts?.draftOverride ?? latestDraftRef.current).trim();
      const rawSnapshot =
        opts?.draftOverride !== undefined && opts.draftOverride.trim() === latestDraftRef.current
          ? latestRawDraftRef.current
          : draft;
      const variant: EnhancerVariant = opts?.variant ?? "full";
      if (!enhancerEnabled || !draft) return;
      if (draft.length > MAX_ENHANCE_DRAFT_CHARS) {
        addSuppressedEnhance(targetKey, draft);
        if (opts?.force) {
          toast.error(`Draft is too long to enhance (max ${MAX_ENHANCE_DRAFT_CHARS.toLocaleString()} characters)`);
        }
        return;
      }
      if (!opts?.force && !isVisibleOnScreen()) return;
      cancelServerEnhanceForKey(targetKey, targetThreadId, draft);
      let reqId = 0;
      const nextState = updateComposerEnhanceRecord(targetKey, (prev) => {
        reqId = prev.gen + 1;
        return {
          ...prev,
          gen: reqId,
          enhancing: true,
          enhancingAndSending: false,
          manual: Boolean(opts?.force),
          result: null,
          sourceDraft: draft,
          sourceRawDraft: rawSnapshot,
          activeRequestId: `${targetKey}:r${reqId}:${Date.now()}`,
        };
      });
      const requestId = nextState.activeRequestId!;
      try {
        await waitForEnhanceModelSave(targetThreadId);
        if (getComposerEnhanceRecord(targetKey).gen !== reqId) return;
        const res = await rpc.call("enhance_draft", {
          draft,
          threadId: targetThreadId,
          parentThreadId,
          projectId,
          force: opts?.force ?? false,
          variant,
          requestId,
        });
        updateComposerEnhanceRecord(targetKey, (prev) =>
          prev.activeRequestId === requestId ? { ...prev, activeRequestId: null } : prev,
        );
        if (getComposerEnhanceRecord(targetKey).gen !== reqId) return;
        // If user is currently on this same composer and edited the draft while running, discard.
        if (latestComposerKeyRef.current === targetKey && latestDraftRef.current !== draft) return;
        if (res.status === "cancelled" || res.status === "disabled") {
          updateComposerEnhanceRecord(targetKey, (prev) =>
            prev.gen === reqId
              ? { ...prev, enhancing: false, manual: false, result: null }
              : prev,
          );
          return;
        }
        if (res.status === "unchanged") {
          addSuppressedEnhance(targetKey, draft);
          updateComposerEnhanceRecord(targetKey, (prev) =>
            prev.gen === reqId
              ? {
                  ...prev,
                  enhancing: false,
                  manual: false,
                  result: opts?.force ? res : null,
                  sourceDraft: opts?.force ? draft : "",
                  sourceRawDraft: opts?.force ? rawSnapshot : "",
                }
              : prev,
          );
          return;
        }
        updateComposerEnhanceRecord(targetKey, (prev) =>
          prev.gen === reqId
            ? {
                ...prev,
                enhancing: false,
                manual: false,
                result: res,
                sourceDraft: draft,
                sourceRawDraft: rawSnapshot,
              }
            : prev,
        );
      } catch (err) {
        updateComposerEnhanceRecord(targetKey, (prev) =>
          prev.activeRequestId === requestId ? { ...prev, activeRequestId: null } : prev,
        );
        if (getComposerEnhanceRecord(targetKey).gen !== reqId) return;
        const message = err instanceof Error ? err.message : "Failed to enhance prompt";
        updateComposerEnhanceRecord(targetKey, (prev) =>
          prev.gen === reqId
            ? {
                ...prev,
                enhancing: false,
                result: {
                  status: "error",
                  enhanced: "",
                  summary: "",
                  modelLabel: "enhancer",
                  error: message,
                },
              }
            : prev,
        );
      }
    },
    [enhancerEnabled, rpc, threadId, parentThreadId, projectId, isVisibleOnScreen, cancelServerEnhanceForKey, composerKey],
  );

  const handleEnhanceAndSend = useCallback(
    async (draftOverride?: string) => {
      const targetKey = composerKey;
      const targetThreadId = threadId;
      const sourceDraft = (draftOverride ?? latestDraftRef.current).trim();
      const rawSnapshot = latestRawDraftRef.current;
      if (!enhancerEnabled || !sourceDraft || getComposerEnhanceRecord(targetKey).enhancingAndSending || !canSubmit) {
        return;
      }
      if (isRunning || isSubmittingBlocked) {
        toast.message(
          submittingBlockedReason ??
            (isRunning
              ? "Thread is busy — click Enhance then Edit to queue"
              : "Composer cannot send right now"),
        );
        return;
      }
      if (sourceDraft.length > MAX_ENHANCE_DRAFT_CHARS) {
        toast.error(`Draft is too long to enhance (max ${MAX_ENHANCE_DRAFT_CHARS.toLocaleString()} characters)`);
        return;
      }
      // Cancel any in-flight review enhance (including its backend worker) before starting quick send
      cancelServerEnhanceForKey(targetKey, targetThreadId, sourceDraft);
      let reqId = 0;
      let reviewGen = 0;
      const started = updateComposerEnhanceRecord(targetKey, (prev) => {
        reqId = prev.andSendGen + 1;
        reviewGen = prev.gen + 1;
        return {
          ...prev,
          gen: reviewGen,
          andSendGen: reqId,
          enhancing: false,
          enhancingAndSending: true,
          result: null,
          sourceDraft,
          sourceRawDraft: rawSnapshot,
          activeRequestId: `${targetKey}:q${reqId}:${Date.now()}`,
        };
      });
      const requestId = started.activeRequestId!;
      let result: EnhanceDraftResult;
      try {
        await waitForEnhanceModelSave(targetThreadId);
        if (getComposerEnhanceRecord(targetKey).andSendGen !== reqId) return;
        result = await rpc.call("enhance_draft", {
          draft: sourceDraft,
          threadId: targetThreadId,
          parentThreadId,
          projectId,
          force: true,
          variant: "quick",
          requestId,
        });
      } catch (err) {
        updateComposerEnhanceRecord(targetKey, (prev) =>
          prev.activeRequestId === requestId ? { ...prev, activeRequestId: null } : prev,
        );
        if (getComposerEnhanceRecord(targetKey).andSendGen === reqId) {
          const message = err instanceof Error ? err.message : "Failed to enhance prompt";
          updateComposerEnhanceRecord(targetKey, (prev) => ({
            ...prev,
            enhancingAndSending: false,
            result: {
              status: "error",
              enhanced: "",
              summary: "",
              modelLabel: "enhancer",
              error: message,
            },
          }));
        }
        return;
      }

      updateComposerEnhanceRecord(targetKey, (prev) =>
        prev.activeRequestId === requestId ? { ...prev, activeRequestId: null } : prev,
      );
      if (getComposerEnhanceRecord(targetKey).andSendGen !== reqId || result.status === "cancelled") {
        if (getComposerEnhanceRecord(targetKey).andSendGen === reqId) {
          updateComposerEnhanceRecord(targetKey, (prev) => ({
            ...prev,
            enhancingAndSending: false,
          }));
        }
        return;
      }
      if (result.status === "error") {
        updateComposerEnhanceRecord(targetKey, (prev) => ({
          ...prev,
          enhancingAndSending: false,
          result,
        }));
        return;
      }
      if (result.status === "disabled") {
        updateComposerEnhanceRecord(targetKey, (prev) => ({
          ...prev,
          enhancingAndSending: false,
        }));
        toast.message("Prompt Enhancer is disabled");
        return;
      }

      // If the user switched away from this composer while quick-enhance ran, keep the result ready in the card instead of submitting blindly.
      if (!activeBannerScopes.has(targetKey) || latestComposerKeyRef.current !== targetKey) {
        updateComposerEnhanceRecord(targetKey, (prev) => ({
          ...prev,
          enhancingAndSending: false,
          result:
            result.status === "ready"
              ? result
              : {
                  status: "ready",
                  enhanced: sourceDraft,
                  summary: result.summary || "Ready to send.",
                  modelLabel: result.modelLabel,
                  randomModel: result.randomModel,
                  usedFallback: result.usedFallback,
                  error: null,
                },
          sourceDraft,
          sourceRawDraft: rawSnapshot,
        }));
        return;
      }

      if (latestDraftRef.current !== sourceDraft) {
        updateComposerEnhanceRecord(targetKey, (prev) => ({
          ...prev,
          enhancingAndSending: false,
        }));
        toast.message("Draft changed while enhancing; not sent");
        return;
      }

      const originalRaw = latestRawDraftRef.current;
      const finalText =
        result.status === "ready" && result.enhanced.trim() ? result.enhanced : sourceDraft;
      addSuppressedEnhance(targetKey, sourceDraft);
      addSuppressedEnhance(targetKey, finalText);
      updateComposerEnhanceRecord(targetKey, (prev) => ({
        ...prev,
        gen: prev.gen + 1,
      }));
      applyingEnhancedRef.current = true;
      let replacedDraft = false;
      try {
        if (finalText !== sourceDraft) {
          writeComposerText(composer, finalText);
          replacedDraft = true;
        }
        await submitEnhancement(result.usageEventId, finalText);
        setComposerUndoEntry(targetKey, null);
        updateComposerEnhanceRecord(targetKey, (prev) => ({
          ...prev,
          enhancing: false,
          enhancingAndSending: false,
          result: null,
          sourceDraft: "",
          sourceRawDraft: "",
        }));
      } catch (err) {
        if (replacedDraft) {
          try {
            writeComposerText(composer, originalRaw);
          } catch {
            // ignore restore failure
          }
        }
        updateComposerEnhanceRecord(targetKey, (prev) => ({
          ...prev,
          enhancingAndSending: false,
        }));
        toast.error(err instanceof Error ? err.message : "Failed to send enhanced prompt");
      } finally {
        applyingEnhancedRef.current = false;
      }
    },
    [
      enhancerEnabled,
      canSubmit,
      isRunning,
      isSubmittingBlocked,
      submittingBlockedReason,
      rpc,
      threadId,
      parentThreadId,
      projectId,
      composer,
      submitEnhancement,
      cancelServerEnhanceForKey,
      composerKey,
    ],
  );

  // Wire manual triggers for inline ⚡ button, Undo button, and + menu
  useEffect(() => {
    const handler = (kind: TriggerKind) => {
      if (kind === "enhance" || kind === "enhance-and-send") {
        if (!enhancerEnabled) {
          toast.message("Prompt Enhancer is disabled in Settings");
          return;
        }
        const current = latestDraftRef.current;
        if (!current) {
          toast.message("Type a draft first to enhance");
          return;
        }
        deleteSuppressedEnhance(composerKey, current);
        if (kind === "enhance-and-send") {
          void handleEnhanceAndSend(current);
        } else {
          void runEnhance({ force: true, draftOverride: current });
        }
      } else if (kind === "undo") {
        const entry = composerUndoScopes.get(composerKey);
        if (!entry) return;
        try {
          suppressEnhance(entry.originalRaw);
          cancelActiveEnhanceForKey(composerKey, threadId, entry.appliedText);
          applyingEnhancedRef.current = true;
          try {
            writeComposerText(composer, entry.originalRaw);
            composer.focus?.();
          } finally {
            applyingEnhancedRef.current = false;
          }
          setComposerUndoEntry(composerKey, null);
          pendingShownEnhanceRef.current.delete(composerKey);
          recordEnhanceOutcome(entry.usageEventId, false);
        } catch (err) {
          toast.error(err instanceof Error ? err.message : "Failed to restore previous draft");
        }
      } else if (kind === "next-step") {
        if (!nextStepEnabled) {
          toast.message("Next Step is disabled in Settings");
          return;
        }
        if (!isThreadScope || !threadId) return;
        void fetchNextStep({ generate: true, force: true });
      }
    };
    manualTriggers.set(composerKey, handler);
    return () => {
      if (manualTriggers.get(composerKey) === handler) {
        manualTriggers.delete(composerKey);
      }
    };
  }, [
    composerKey,
    composer,
    enhancerEnabled,
    nextStepEnabled,
    suppressEnhance,
    cancelActiveEnhanceForKey,
    runEnhance,
    handleEnhanceAndSend,
    recordEnhanceOutcome,
    fetchNextStep,
    isThreadScope,
    threadId,
  ]);

  // Cancel pending work on submit, then resolve the rewrite only after successful submission.
  const wasSubmittingRef = useRef(false);
  useEffect(() => {
    if (isSubmitting && !wasSubmittingRef.current && getComposerEnhanceRecord(composerKey).activeRequestId &&
      !applyingEnhancedRef.current && !sendingEnhanced) {
      cancelActiveEnhanceForKey(composerKey, threadId, latestDraftRef.current);
    }
    wasSubmittingRef.current = isSubmitting;
  }, [isSubmitting, sendingEnhanced, cancelActiveEnhanceForKey, composerKey, threadId]);

  useEffect(() => {
    if (typeof composer?.onSubmitted !== "function") return;
    return composer.onSubmitted(() => {
      const direct = directEnhanceSubmission.current;
      const manual = manualEnhanceSubmission.current;
      if (direct && (direct.key === composerKey || direct.id !== undefined)) {
        if (!direct.recorded) {
          direct.recorded = true;
          recordEnhanceOutcome(direct.id, true, direct.submittedText);
        }
        pendingShownEnhanceRef.current.delete(direct.key);
        pendingShownEnhanceRef.current.delete(composerKey);
      } else if (manual?.key === composerKey) {
        const simPct =
          manual.draft === manual.rewrite ? 100 : computePromptSimilarityPct(manual.rewrite, manual.draft);
        const accepted =
          manual.applied &&
          manual.draft !== manual.original &&
          classifyPostEditSubmission(simPct, manual.draft.length, manual.rewrite.length) === "sent_edited";
        recordEnhanceOutcome(manual.id, accepted, manual.draft);
        pendingShownEnhanceRef.current.delete(composerKey);
      }
      if (threadId && activeShownTurnKeyRef.current?.threadId === threadId) {
        activeShownTurnKeyRef.current = null;
      }
      if (manual?.key === composerKey) manualEnhanceSubmission.current = null;
      if (!applyingEnhancedRef.current && !sendingEnhanced) {
        setComposerUndoEntry(composerKey, null);
        cancelActiveEnhanceForKey(composerKey, threadId, latestDraftRef.current);
      }
    });
  }, [composer, sendingEnhanced, cancelActiveEnhanceForKey, composerKey, threadId, recordEnhanceOutcome]);

  // Trigger Next Step ONLY when this thread actually becomes visible on screen & idle
  useEffect(() => {
    if (!isThreadScope || !threadId || !nextStepEnabled) {
      nextStepGenRef.current += 1;
      nextStepThreadIdRef.current = null;
      refreshNextStepAfterRunRef.current = false;
      setNextStepState(null);
      return;
    }
    const threadChanged = nextStepThreadIdRef.current !== threadId;
    if (threadChanged) {
      nextStepGenRef.current += 1;
      nextStepThreadIdRef.current = threadId;
      setNextStepState(null);
    }
    if (isRunning) {
      nextStepGenRef.current += 1;
      refreshNextStepAfterRunRef.current = true;
      return;
    }
    if (trimmedDraft || !isVisibleOnScreen()) return;
    if (refreshNextStepAfterRunRef.current) {
      refreshNextStepAfterRunRef.current = false;
      setNextStepState(null);
      setDeepThink(null);
    } else if (!threadChanged && nextStepStateRef.current?.status === "ready" && nextStepStateRef.current.suggestion) {
      // Preserve the current suggestion when returning from an abandoned draft.
      return;
    }
    void fetchNextStep({ generate: true, force: false });
  }, [
    isThreadScope,
    threadId,
    isRouteActive,
    nextStepEnabled,
    isRunning,
    trimmedDraft,
    fetchNextStep,
    isVisibleOnScreen,
  ]);

  // Re-check Next Step when browser tab/app window regains visibility
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      if (!isThreadScope || !threadId || !nextStepEnabled || isRunning || trimmedDraft) return;
      if (!isVisibleOnScreen()) return;
      void fetchNextStep({ generate: true, force: false });
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [
    isThreadScope,
    threadId,
    nextStepEnabled,
    isRunning,
    trimmedDraft,
    fetchNextStep,
    isVisibleOnScreen,
  ]);

  useEffect(() => {
    if (!isThreadScope || !threadId || !nextStepEnabled) {
      setDeepThink(null);
      return;
    }
    let cancelled = false;
    void rpc.call("get_deep_think", { threadId }).then((res) => {
      if (!cancelled) setDeepThink(res);
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isThreadScope, threadId, nextStepEnabled, rpc]);

  useRealtime("deep-think-updated", (payload: unknown) => {
    const data = payload as DeepThinkStatus & { threadId?: string };
    if (!threadId || data?.threadId !== threadId) return;
    setDeepThink(data);
  });

  const startDeepThink = useCallback(async () => {
    if (!threadId) return;
    setDeepThink({
      status: "running",
      stage: "Identify goal",
      stageIndex: 1,
      stageCount: 5,
      suggestion: null,
      evidence: "",
      error: null,
    });
    try {
      const res = await rpc.call("start_deep_think", { threadId });
      setDeepThink(res);
    } catch (err) {
      setDeepThink({
        status: "error",
        stage: "",
        stageIndex: 0,
        stageCount: 5,
        suggestion: null,
        evidence: "",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }, [rpc, threadId]);

  const handleCancelDeepThink = useCallback(async () => {
    if (!threadId) return;
    setDeepThink(null);
    try {
      await rpc.call("cancel_deep_think", { threadId });
    } catch {
      // Ignore
    }
  }, [rpc, threadId]);

  useRealtime("suggestion-updated", (payload: unknown) => {
    const data = payload as { threadId?: string; status?: string; error?: string } | null;
    if (!isThreadScope || !threadId || !data || data.threadId !== threadId) return;
    if (manualNextStepRefreshRef.current && (data.status === "error" || data.status === "ready")) {
      manualNextStepRefreshRef.current = false;
      if (data.status === "error" && isVisibleOnScreen()) toast.error(data.error ?? "Next Step couldn’t regenerate.");
    }
    if (data.status === "sent" || data.status === "dismissed") {
      nextStepGenRef.current += 1;
      setNextStepState(null);
      setDeepThink(null);
      return;
    }
    if (data.status === "thread-idle") {
      if (isRunning) return;
      void fetchNextStep({ generate: true, force: false, allowHidden: true });
      return;
    }
    if (trimmedDraft) return;
    if (!isVisibleOnScreen()) return;
    if (isRunning) return;
    void fetchNextStep({ generate: false, force: false });
  });

  // Keep the current card when this thread’s model preference changes.
  useRealtime("thread-enhancer-model-updated", (payload: unknown) => {
    const prefs = payload as ThreadEnhancerModel | null;
    if (!threadId || prefs?.threadId !== threadId) return;
    cancelActiveEnhanceForKey(composerKey, threadId, enhanceRecord.sourceDraft);
  });

  useRealtime("thread-next-step-settings-updated", (payload: unknown) => {
    const prefs = payload as ThreadNextStepSettings | null;
    if (!prefs || prefs.threadId !== currentThreadId) return;
    const prev = threadNextStepRef.current;
    setThreadNextStep(prefs);
    if (!prefs.enabled) {
      nextStepGenRef.current += 1;
      setNextStepState(null);
      setDeepThink(null);
      return;
    }
    const enabledChanged = !prev || prev.threadId !== prefs.threadId || prev.enabled !== prefs.enabled;
    if (!enabledChanged) return;
    if (!isThreadScope || !threadId || trimmedDraft || isRunning) return;
    if (nextStepStateRef.current?.status !== "generating") {
      setNextStepState(null);
      setDeepThink(null);
      if (isVisibleOnScreen()) {
        void fetchNextStep({ generate: true, force: false });
      }
    }
  });

  // Refresh visible Next Step cards when their instructions change in Settings.
  const nextStepInstructionsKey = JSON.stringify([customSteering, nextStepPrompt]);
  const prevSteeringRef = useRef<string | null>(null);
  useEffect(() => {
    if (!instructionsLoaded) return;
    if (prevSteeringRef.current === null) {
      prevSteeringRef.current = nextStepInstructionsKey;
      return;
    }
    if (prevSteeringRef.current === nextStepInstructionsKey) return;
    prevSteeringRef.current = nextStepInstructionsKey;
    nextStepGenRef.current += 1;
    setNextStepState(null);
    setDeepThink(null);
    if (!isThreadScope || !threadId || !nextStepEnabled || trimmedDraft || isRunning) return;
    if (!isVisibleOnScreen()) return;
    void fetchNextStep({ generate: true, force: false });
  }, [instructionsLoaded, nextStepInstructionsKey, isThreadScope, threadId, nextStepEnabled, trimmedDraft, isRunning, isVisibleOnScreen, fetchNextStep]);

  // Reconcile server-side enhance state for this thread on mount / thread switch / reconnect
  const reconcileEnhanceState = useCallback(
    async (opts?: { forceCheck?: boolean }) => {
      if (!enhancerEnabled || !threadId || !trimmedDraft) return;
      if (trimmedDraft.length > MAX_ENHANCE_DRAFT_CHARS) return;
      const targetKey = composerKey;
      const targetDraft = trimmedDraft;
      const targetRaw = rawDraft;
      const localRec = getComposerEnhanceRecord(targetKey);
      if (
        !opts?.forceCheck &&
        (localRec.enhancing || localRec.enhancingAndSending || localRec.result) &&
        localRec.sourceDraft === targetDraft
      ) {
        return;
      }
      if (opts?.forceCheck && localRec.result && localRec.sourceDraft === targetDraft) {
        return;
      }
      try {
        const state = await rpc.call("get_enhance_state", {
          threadId,
          parentThreadId,
          draft: targetDraft,
        });
        if (latestComposerKeyRef.current !== targetKey || latestDraftRef.current !== targetDraft) return;
        if (state.status === "ready" || state.status === "error") {
          if (state.result) {
            updateComposerEnhanceRecord(targetKey, (prev) => ({
              ...prev,
              gen: prev.gen + 1,
              enhancing: false,
              enhancingAndSending: false,
              result: state.result,
              sourceDraft: targetDraft,
              sourceRawDraft: targetRaw,
            }));
          }
        } else if (state.status === "unchanged") {
          addSuppressedEnhance(targetKey, targetDraft);
          updateComposerEnhanceRecord(targetKey, (prev) =>
            prev.sourceDraft === targetDraft
              ? {
                  ...prev,
                  enhancing: false,
                  enhancingAndSending: false,
                  manual: false,
                  result: prev.manual ? state.result : null,
                }
              : prev,
          );
        } else if (state.status === "generating") {
          const current = getComposerEnhanceRecord(targetKey);
          if ((current.enhancing || current.enhancingAndSending) && !opts?.forceCheck) return;
          if (current.activeRequestId?.includes(":resume:")) return;
          // Re-attach to the exact job; do not recreate it with potentially changed context.
          const requestId = `${targetKey}:resume:${Date.now()}:${Math.random().toString(36).slice(2)}`;
          updateComposerEnhanceRecord(targetKey, (prev) => ({
            ...prev,
            enhancing: true,
            enhancingAndSending: false,
            gen: prev.gen + 1,
            andSendGen: prev.andSendGen + 1,
            sourceDraft: targetDraft,
            sourceRawDraft: targetRaw,
            activeRequestId: requestId,
          }));
          let res = await rpc.call("resume_enhance", {
            draft: targetDraft,
            threadId,
            requestId,
          });
          if (!res) {
            const latest = await rpc.call("get_enhance_state", { threadId, parentThreadId, draft: targetDraft });
            res = latest.result;
          }
          updateComposerEnhanceRecord(targetKey, (prev) => prev.activeRequestId === requestId ? { ...prev, activeRequestId: null } : prev);
          if (!res) {
            updateComposerEnhanceRecord(targetKey, (prev) => prev.sourceDraft === targetDraft ? { ...prev, enhancing: false } : prev);
            return;
          }
          if (res.status === "ready" || res.status === "error") {
            updateComposerEnhanceRecord(targetKey, (prev) =>
              prev.sourceDraft === targetDraft
                ? { ...prev, enhancing: false, manual: false, result: res }
                : prev,
            );
          } else {
            if (res.status === "unchanged") addSuppressedEnhance(targetKey, targetDraft);
            updateComposerEnhanceRecord(targetKey, (prev) =>
              prev.sourceDraft === targetDraft
                ? {
                    ...prev,
                    enhancing: false,
                    manual: false,
                    result: res.status === "unchanged" && prev.manual ? res : null,
                  }
                : prev,
            );
          }
        }
      } catch {
        updateComposerEnhanceRecord(targetKey, (prev) => prev.sourceDraft === targetDraft ? { ...prev, enhancing: false, activeRequestId: null } : prev);
        // Ignore transient RPC errors during navigation
      }
    },
    [enhancerEnabled, threadId, parentThreadId, trimmedDraft, rawDraft, composerKey, rpc],
  );

  useEffect(() => {
    void reconcileEnhanceState();
  }, [reconcileEnhanceState]);

  useRealtime("enhance-updated", (payload: unknown) => {
    const data = payload as { threadId?: string; status?: string } | null;
    if (data?.status === "invalidated") {
      invalidateComposerEnhancements();
      return;
    }
    if (!threadId || !data || data.threadId !== threadId) return;
    if (!trimmedDraft) return;
    if (data.status === "ready" || data.status === "error" || data.status === "unchanged") {
      void reconcileEnhanceState({ forceCheck: true });
    }
  });

  // Reconcile durable Next Step state after a WebSocket reconnect so generating banners never stall
  const hadConnectedRef = useRef(false);
  const prevConnStateRef = useRef(realtimeConnState);
  useEffect(() => {
    const prev = prevConnStateRef.current;
    prevConnStateRef.current = realtimeConnState;
    if (realtimeConnState !== "connected") return;
    if (!hadConnectedRef.current) {
      hadConnectedRef.current = true;
      return;
    }
    if (prev === "connected") return;
    if (trimmedDraft && threadId && enhancerEnabled) {
      void reconcileEnhanceState({ forceCheck: true });
    }
    if (!isThreadScope || !threadId || !nextStepEnabled || trimmedDraft || isRunning) return;
    if (!isVisibleOnScreen()) return;
    if (nextStepStateRef.current?.status === "generating" || !nextStepStateRef.current) {
      void fetchNextStep({ generate: false, force: false });
    }
  }, [
    realtimeConnState,
    isThreadScope,
    threadId,
    nextStepEnabled,
    enhancerEnabled,
    trimmedDraft,
    isRunning,
    isVisibleOnScreen,
    fetchNextStep,
    reconcileEnhanceState,
  ]);

  // Cancel in-flight amplification (including backend worker) ONLY when user edits/clears THIS composer's draft
  useEffect(() => {
    const prev = prevRawDraftForKeyRef.current;
    if (prev.key !== composerKey) {
      prevRawDraftForKeyRef.current = { key: composerKey, raw: rawDraft };
      // Switched to a different thread/composer: never cancel the previous thread!
      // Only clear THIS composer's stored result if its draft changed externally while away.
      const rec = getComposerEnhanceRecord(composerKey);
      if (rec.sourceDraft && rec.sourceDraft !== trimmedDraft && !applyingEnhancedRef.current) {
        const shown = pendingShownEnhanceRef.current.get(composerKey);
        if (shown && !composerUndoScopes.get(composerKey)) {
          pendingShownEnhanceRef.current.delete(composerKey);
          if (threadId) void rpc.call("abandon_enhance_shown", { threadId, usageEventId: shown.id }).catch(() => {});
        }
        updateComposerEnhanceRecord(composerKey, (p) => ({
          ...p,
          enhancing: false,
          enhancingAndSending: false,
          result: null,
          sourceDraft: "",
          sourceRawDraft: "",
        }));
      }
      return;
    }

    if (prev.raw === rawDraft) return;
    prevRawDraftForKeyRef.current = { key: composerKey, raw: rawDraft };

    if (!trimmedDraft) {
      setComposerUndoEntry(composerKey, null);
      cancelActiveEnhanceForKey(composerKey, threadId, enhanceRecord.sourceDraft);
      return;
    }
    if (applyingEnhancedRef.current || sendingEnhanced) return;
    if (enhanceResult?.enhanced && trimmedDraft === enhanceResult.enhanced.trim()) return;
    const shown = pendingShownEnhanceRef.current.get(composerKey);
    if (shown && rawDraft !== enhanceRecord.sourceRawDraft && !enhanceUndo && !isSubmitting) {
      pendingShownEnhanceRef.current.delete(composerKey);
      if (manualEnhanceSubmission.current?.id === shown.id) manualEnhanceSubmission.current = null;
      if (threadId) void rpc.call("abandon_enhance_shown", { threadId, usageEventId: shown.id }).catch(() => {});
    }
    if (
      (enhancing || enhancingAndSending || enhanceRecord.activeRequestId) &&
      enhanceRecord.sourceRawDraft &&
      rawDraft !== enhanceRecord.sourceRawDraft
    ) {
      cancelActiveEnhanceForKey(composerKey, threadId, enhanceRecord.sourceDraft);
      return;
    }
    if (enhanceSourceDraft && trimmedDraft !== enhanceSourceDraft) {
      updateComposerEnhanceRecord(composerKey, (p) => ({ ...p, result: null }));
    }
  }, [
    composerKey,
    threadId,
    rawDraft,
    trimmedDraft,
    enhancing,
    enhancingAndSending,
    enhanceRecord.activeRequestId,
    enhanceRecord.sourceRawDraft,
    enhanceRecord.sourceDraft,
    enhanceSourceDraft,
    sendingEnhanced,
    enhanceResult,
    enhanceUndo,
    isSubmitting,
    rpc,
    cancelActiveEnhanceForKey,
  ]);

  // Debounced auto-enhance when user pauses typing a messy draft
  useEffect(() => {
    if (!enhancerEnabled || !enhancerAuto) return;
    if (enhancing || enhancingAndSending || sendingEnhanced) return;
    if (trimmedDraft.length < enhancerMinChars || trimmedDraft.length > MAX_ENHANCE_DRAFT_CHARS) return;
    if (isSuppressedEnhance(composerKey, trimmedDraft)) return;
    if (enhanceResult && enhanceSourceDraft === trimmedDraft) return;
    if (!isVisibleOnScreen()) return;

    const timer = window.setTimeout(() => {
      if (latestComposerKeyRef.current !== composerKey) return;
      if (latestRawDraftRef.current !== rawDraft) return;
      if (latestDraftRef.current !== trimmedDraft) return;
      if (isSuppressedEnhance(composerKey, trimmedDraft)) return;
      if (!isVisibleOnScreen()) return;
      void runEnhance({ force: false, draftOverride: trimmedDraft, variant: "full" });
    }, enhancerDelayMs);

    return () => window.clearTimeout(timer);
  }, [
    composerKey,
    enhancerEnabled,
    enhancerAuto,
    enhancing,
    enhancingAndSending,
    sendingEnhanced,
    rawDraft,
    trimmedDraft,
    enhancerMinChars,
    enhancerDelayMs,
    enhanceResult,
    enhanceSourceDraft,
    runEnhance,
    isVisibleOnScreen,
  ]);

  const hiddenProbe = <>
    <div ref={anchorRef} className="absolute h-0 overflow-hidden" aria-hidden="true" />
    {isThreadScope && threadId && !trimmedDraft && !isRunning && (
      <button
        type="button"
        className="inline-flex w-fit items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted/60 hover:text-foreground"
        onClick={() => {
          setNextStepPickerOpen(true);
          void fetchNextStep({ generate: false });
        }}
        aria-label="Next Step thread settings"
      >
        {nextStepEnabled ? "Next Step ▾" : "Next Step off ▾"}
      </button>
    )}
  </>;

  const handleToggleThreadNextStep = (enabled: boolean) => {
    if (!threadId) return;
    setThreadEnabledDraft({ threadId, enabled });
    if (!enabled) {
      nextStepGenRef.current += 1;
      setNextStepState(null);
      setDeepThink(null);
    }
    void rpc.call("set_thread_next_step_settings", { threadId, enabled })
      .then((prefs) => {
        setThreadEnabledDraft((draft) => draft?.threadId === threadId ? null : draft);
        if (prefs.threadId === currentThreadId) {
          setThreadNextStep(prefs);
        }
        if (prefs.threadId === currentThreadId && prefs.enabled && isThreadScope && !trimmedDraft && !isRunning) {
          setNextStepState(null);
          setDeepThink(null);
          void fetchNextStep({ generate: true, force: true, allowDisabled: true });
        }
      })
      .catch((err) => {
        setThreadEnabledDraft((draft) => draft?.threadId === threadId ? null : draft);
        if (threadId === currentThreadId) {
          toast.error(String(err));
          void rpc.call("get_thread_next_step_settings", { threadId }).then((prefs) => {
            if (prefs.threadId === currentThreadId) setThreadNextStep(prefs);
          }).catch(() => {});
        }
      });
  };

  const handleToggleThreadBrief = (briefEnabled: boolean) => {
    if (!threadId) return;
    void rpc.call("set_thread_next_step_settings", { threadId, briefEnabled })
      .then(setThreadNextStep)
      .catch((err) => toast.error(String(err)));
  };

  const handleResetThreadNextStep = (reset: { model?: null; enabled?: null; briefEnabled?: null }) => {
    if (!threadId) return;
    void rpc.call("set_thread_next_step_settings", { threadId, ...reset })
      .then((prefs) => {
        setThreadNextStep(prefs);
        if (reset.model === null) setNextStepPickerOpen(false);
        if (reset.enabled === undefined) return;
        if (!prefs.enabled) {
          nextStepGenRef.current += 1;
          setNextStepState(null);
          setDeepThink(null);
        } else if (isThreadScope && !trimmedDraft && !isRunning) {
          setNextStepState(null);
          setDeepThink(null);
          void fetchNextStep({ generate: true, force: true });
        }
      })
      .catch((err) => toast.error(String(err)));
  };

  const hiddenNextStep = nextStepState?.suggestion;
  const restoreNextStep = async () => {
    if (!hiddenNextStep?.canRestore || hiddenNextStep.threadId !== threadId) return;
    const res = await fetchNextStep({
      generate: false,
      restore: { turnKey: hiddenNextStep.turnKey, updatedAt: hiddenNextStep.updatedAt },
    });
    if (!res || latestComposerKeyRef.current !== composerKey) return;
    if (res.suggestion && !res.suggestion.dismissed) {
      setNextStepPickerOpen(false);
    } else {
      toast.message("That Next Step is no longer available.");
    }
  };

  const nextStepModelDialog = (
    threadId && <Dialog open={nextStepPickerOpen} onOpenChange={(open) => {
      if (!open) {
        nextStepPickerControllerRef.current?.discardPending();
        setHasPendingNextStepModel(false);
      }
      setNextStepPickerOpen(open);
    }}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Next Step settings</DialogTitle>
          <DialogDescription>Model changes apply to the next suggestion. Use Regenerate to replace the current card.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3 py-1">
          {nextStepEnabled && hiddenNextStep?.threadId === threadId && hiddenNextStep.canRestore ? (
            <Button type="button" size="sm" onClick={() => void restoreNextStep()}>
              Show Next Step
            </Button>
          ) : null}
          <div className="flex flex-col gap-1.5 rounded-md border border-border/70 bg-muted/20 px-3 py-2">
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2">
                <label htmlFor={`next-step-enabled-${threadId}`} className="cursor-pointer text-sm font-medium text-foreground">
                  Next Step for this thread
                </label>
                <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {threadPrefs?.enabledOverride == null ? "Global default" : "This thread"}
                </span>
              </div>
              <Checkbox
                id={`next-step-enabled-${threadId}`}
                checked={nextStepEnabled}
                onCheckedChange={(checked) => handleToggleThreadNextStep(checked === true)}
              />
            </div>
            {!nextStepEnabled ? (
              <Button
                type="button"
                size="sm"
                className="w-full"
                onClick={() => handleToggleThreadNextStep(true)}
              >
                Turn on Next Step for this thread
              </Button>
            ) : null}
            {threadPrefs?.enabledOverride != null ? (
              <div className="flex justify-end">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                  onClick={() => handleResetThreadNextStep({ enabled: null })}
                >
                  Use global default
                </Button>
              </div>
            ) : null}
          </div>

          <div className="flex flex-col gap-1.5 rounded-md border border-border/70 bg-muted/20 px-3 py-2">
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2">
                <label htmlFor={`thread-brief-enabled-${threadId}`} className="cursor-pointer text-sm font-medium text-foreground">
                  TLDR for this thread
                </label>
                <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {threadPrefs?.briefEnabledOverride == null ? "Global default" : "This thread"}
                </span>
              </div>
              <Checkbox
                id={`thread-brief-enabled-${threadId}`}
                checked={threadBriefEnabled}
                onCheckedChange={(checked) => handleToggleThreadBrief(checked === true)}
              />
            </div>
            {threadPrefs?.briefEnabledOverride != null ? (
              <div className="flex justify-end">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                  onClick={() => handleResetThreadNextStep({ briefEnabled: null })}
                >
                  Use global default
                </Button>
              </div>
            ) : null}
          </div>

          <div className="flex flex-col gap-1.5 rounded-md border border-border/70 bg-muted/20 px-3 py-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium text-foreground">Model</span>
                <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {threadPrefs?.modelOverride ? "This thread" : "Global default"}
                </span>
              </div>
              {threadPrefs?.modelOverride ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                  onClick={() => handleResetThreadNextStep({ model: null })}
                >
                  Use global default
                </Button>
              ) : null}
            </div>
            <InlineAmplifierModelPicker
              feature="nextStep"
              threadId={threadId}
              align="start"
              controllerRef={nextStepPickerControllerRef}
              onPendingStateChange={setHasPendingNextStepModel}
              onSaved={() => {
                setHasPendingNextStepModel(false);
                setNextStepPickerOpen(false);
              }}
            />
          </div>
        </div>
        <DialogFooter className="gap-2 sm:space-x-0">
          {hasPendingNextStepModel ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  nextStepPickerControllerRef.current?.discardPending();
                  setHasPendingNextStepModel(false);
                  setNextStepPickerOpen(false);
                }}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  void nextStepPickerControllerRef.current?.commitPending().then(() => {
                    setHasPendingNextStepModel(false);
                    setNextStepPickerOpen(false);
                  });
                }}
              >
                Save
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={!isThreadScope || !threadId || isRunning || !nextStepEnabled}
                onClick={() => {
                  void nextStepPickerControllerRef.current?.commitPending().then((saved) => {
                    setHasPendingNextStepModel(false);
                    setNextStepPickerOpen(false);
                    if (!saved) return;
                    setDeepThink(null);
                    void waitForPendingModelSave().then(() => fetchNextStep({ generate: true, force: true }));
                  });
                }}
              >
                <Icon name="FolderSync" className="mr-1.5 size-3.5" />
                Save &amp; Regenerate
              </Button>
            </>
          ) : (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setNextStepPickerOpen(false)}
              >
                Close
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={!isThreadScope || !threadId || isRunning || !nextStepEnabled}
                onClick={() => {
                  setNextStepPickerOpen(false);
                  setDeepThink(null);
                  void waitForPendingModelSave().then(() => fetchNextStep({ generate: true, force: true }));
                }}
              >
                <Icon name="FolderSync" className="mr-1.5 size-3.5" />
                Regenerate
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );

  const applyDraftToComposer = useCallback(
    async (
      nextText: string,
      opts?: { nextStepTurnKey?: string; nextStepUpdatedAt?: number; nextStepSource?: "next-step" | "deep-think"; saveUndoFromRaw?: string | null; usageEventId?: number },
    ) => {
      const targetKey = composerKey;
      const current = latestDraftRef.current;
      addSuppressedEnhance(targetKey, current);
      addSuppressedEnhance(targetKey, nextText);
      applyingEnhancedRef.current = true;
      try {
        writeComposerText(composer, nextText);
        composer.focus?.();
      } finally {
        applyingEnhancedRef.current = false;
      }
      if (opts?.saveUndoFromRaw !== undefined) {
        if (opts.usageEventId !== undefined) {
          pendingShownEnhanceRef.current.delete(targetKey);
        }
        if (opts.saveUndoFromRaw !== null && opts.saveUndoFromRaw !== nextText) {
          setComposerUndoEntry(targetKey, {
            originalRaw: opts.saveUndoFromRaw,
            appliedText: nextText,
            usageEventId: opts.usageEventId,
          });
        } else {
          setComposerUndoEntry(targetKey, null);
        }
      }
      updateComposerEnhanceRecord(targetKey, (prev) => ({
        ...prev,
        gen: prev.gen + 1,
        enhancing: false,
        enhancingAndSending: false,
        result: null,
        sourceDraft: "",
        sourceRawDraft: "",
      }));
      if (threadId && current) {
        void rpc.call("dismiss_enhance_state", { threadId, draft: current }).catch(() => {});
      }
      if (opts?.nextStepTurnKey && threadId) {
        activeShownTurnKeyRef.current = { threadId, turnKey: opts.nextStepTurnKey };
        try {
          await rpc.call("dismiss_suggestion", {
            threadId,
            turnKey: opts.nextStepTurnKey,
            updatedAt: opts.nextStepUpdatedAt,
            source: opts.nextStepSource,
            reason: "edit",
          });
        } catch {
          // Ignore dismiss error after writing composer
        }
        setNextStepState(null);
        setDeepThink(null);
      }
    },
    [composer, composerKey, rpc, threadId],
  );

  const markedShownRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const enhancerActive =
      trimmedDraft.length > 0 && enhancerEnabled && (enhancingAndSending || enhancing || Boolean(enhanceResult));
    if (enhancerActive || !isThreadScope || !threadId || !nextStepEnabled || !nextStepState) {
      return;
    }
    if (nextStepState.status === "disabled" || nextStepState.status === "unsupported") return;
    if (!isVisibleOnScreen()) return;

    const deepCandidate =
      deepThink?.status === "ready" &&
      deepThink.suggestion &&
      !deepThink.suggestion.needsClarification &&
      (deepThink.suggestion.prompt.trim().length > 0 || deepThink.suggestion.done)
        ? deepThink.suggestion
        : null;
    const baseCandidate =
      nextStepState.suggestion &&
      !nextStepState.suggestion.dismissed &&
      (nextStepState.suggestion.prompt.trim().length > 0 || nextStepState.suggestion.done)
        ? nextStepState.suggestion
        : null;
    const activeSuggestion = deepCandidate ?? baseCandidate;
    if (!activeSuggestion || (isRunning && !activeSuggestion.prompt)) return;

    if (!activeSuggestion.done) {
      activeShownTurnKeyRef.current = { threadId, turnKey: activeSuggestion.turnKey };
    }
    const source = deepCandidate ? "deep-think" : "next-step";
    const key = `${threadId}:${activeSuggestion.turnKey}:${source}:${activeSuggestion.updatedAt}`;
    if (markedShownRef.current.has(key)) return;
    markedShownRef.current.add(key);

    void rpc
      .call("mark_suggestion_shown", {
        threadId,
        turnKey: activeSuggestion.turnKey,
        source,
      })
      .catch(() => {
        markedShownRef.current.delete(key);
      });
  }, [
    trimmedDraft,
    enhancerEnabled,
    enhancingAndSending,
    enhancing,
    enhanceResult,
    isThreadScope,
    threadId,
    nextStepEnabled,
    isRunning,
    nextStepState,
    deepThink,
    isVisibleOnScreen,
    rpc,
  ]);

  useEffect(() => {
    if (
      !trimmedDraft ||
      !enhancerEnabled ||
      enhancingAndSending ||
      enhanceResult?.status !== "ready" ||
      trimmedDraft !== enhanceSourceDraft ||
      enhanceResult.usageEventId === undefined
    ) {
      return;
    }
    const usageEventId = enhanceResult.usageEventId;
    pendingShownEnhanceRef.current.set(composerKey, {
      id: usageEventId,
      original: enhanceSourceDraft,
      rewrite: enhanceResult.enhanced,
    });
    if (!threadId || markedEnhanceShownRef.current.has(usageEventId)) return;
    markedEnhanceShownRef.current.add(usageEventId);
    void rpc
      .call("mark_enhance_shown", {
        threadId,
        usageEventId,
        enhanced: enhanceResult.enhanced,
      })
      .catch(() => {
        markedEnhanceShownRef.current.delete(usageEventId);
      });
  }, [
    composerKey,
    threadId,
    trimmedDraft,
    enhancerEnabled,
    enhancingAndSending,
    enhanceResult,
    enhanceSourceDraft,
    rpc,
  ]);

  // Enhancer only replaces Next Step while an enhancement is actually in progress or ready.
  if (trimmedDraft.length > 0 && enhancerEnabled && (enhancingAndSending || enhancing || enhanceResult)) {
    if (enhancingAndSending) {
      return (
        <>
          {nextStepModelDialog}
          <div
            ref={anchorRef}
            className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card/80 px-3 py-1.5 text-xs text-muted-foreground"
          >
            <div className="flex min-w-0 items-center gap-2">
              <Icon name="Loading" className="size-3.5 shrink-0 animate-spin text-foreground/70" />
              <span className="truncate">
                Amplifying your Effective Intelligence
              </span>
            </div>
            <HintTooltip label="Cancel enhance and send">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
                aria-label="Cancel enhance and send"
                onClick={() => {
                  cancelActiveEnhanceForKey(composerKey, threadId, enhanceRecord.sourceDraft);
                }}
              >
                <Icon name="X" className="size-3.5" />
              </Button>
            </HintTooltip>
          </div>
        </>
      );
    }

    const handleApplyEnhanced = () => {
      if (!enhanceResult?.enhanced) return;
      const preEditRaw = latestRawDraftRef.current;
      void applyDraftToComposer(enhanceResult.enhanced, {
        saveUndoFromRaw: preEditRaw,
        usageEventId: enhanceResult.usageEventId,
      }).catch((err) => {
        toast.error(err instanceof Error ? err.message : "Failed to update draft");
      });
    };

    const handleSendBoth = async () => {
      if (!enhanceResult?.enhanced || sendingEnhanced || !canSubmit) return;
      if (isRunning || isSubmittingBlocked) {
        toast.message(
          submittingBlockedReason ??
            (isRunning ? "Thread is busy — click Edit to load into composer and queue" : "Composer cannot send right now"),
        );
        return;
      }
      const originalRaw = latestRawDraftRef.current;
      const combined = formatSendBoth(enhanceResult.enhanced, enhanceRecord.sourceRawDraft || originalRaw);
      const targetKey = composerKey;
      setSendingEnhanced(true);
      addSuppressedEnhance(targetKey, trimmedDraft);
      addSuppressedEnhance(targetKey, enhanceResult.enhanced);
      addSuppressedEnhance(targetKey, combined);
      updateComposerEnhanceRecord(targetKey, (prev) => ({ ...prev, gen: prev.gen + 1 }));
      applyingEnhancedRef.current = true;
      let replacedDraft = false;
      try {
        writeComposerText(composer, combined);
        replacedDraft = true;
        await submitEnhancement(enhanceResult.usageEventId, combined);
        setComposerUndoEntry(targetKey, null);
        updateComposerEnhanceRecord(targetKey, (prev) => ({
          ...prev,
          enhancing: false,
          enhancingAndSending: false,
          result: null,
          sourceDraft: "",
          sourceRawDraft: "",
        }));
        if (threadId) {
          void rpc.call("dismiss_enhance_state", { threadId, draft: trimmedDraft }).catch(() => {});
        }
      } catch (err) {
        if (replacedDraft) {
          try {
            writeComposerText(composer, originalRaw);
          } catch {
            // ignore restore failure
          }
        }
        toast.error(err instanceof Error ? err.message : "Failed to send both");
      } finally {
        applyingEnhancedRef.current = false;
        setSendingEnhanced(false);
      }
    };

    const handleSendEnhanced = async () => {
      if (!enhanceResult?.enhanced || sendingEnhanced || !canSubmit) return;
      if (isRunning || isSubmittingBlocked) {
        toast.message(
          submittingBlockedReason ??
            (isRunning
              ? "Thread is busy — click Edit to load into composer and queue"
              : "Composer cannot send right now"),
        );
        return;
      }
      const targetKey = composerKey;
      const originalRaw = latestRawDraftRef.current;
      setSendingEnhanced(true);
      addSuppressedEnhance(targetKey, trimmedDraft);
      addSuppressedEnhance(targetKey, enhanceResult.enhanced);
      updateComposerEnhanceRecord(targetKey, (prev) => ({
        ...prev,
        gen: prev.gen + 1,
      }));
      applyingEnhancedRef.current = true;
      let replacedDraft = false;
      try {
        writeComposerText(composer, enhanceResult.enhanced);
        replacedDraft = true;
        await submitEnhancement(enhanceResult.usageEventId, enhanceResult.enhanced);
        setComposerUndoEntry(targetKey, null);
        updateComposerEnhanceRecord(targetKey, (prev) => ({
          ...prev,
          enhancing: false,
          enhancingAndSending: false,
          result: null,
          sourceDraft: "",
          sourceRawDraft: "",
        }));
        if (threadId) {
          void rpc.call("dismiss_enhance_state", { threadId, draft: trimmedDraft }).catch(() => {});
        }
      } catch (err) {
        if (replacedDraft) {
          try {
            writeComposerText(composer, originalRaw);
          } catch {
            // ignore restore failure
          }
        }
        toast.error(err instanceof Error ? err.message : "Failed to send enhanced prompt");
      } finally {
        applyingEnhancedRef.current = false;
        setSendingEnhanced(false);
      }
    };

    const handleDismissEnhance = () => {
      pendingShownEnhanceRef.current.delete(composerKey);
      recordEnhanceOutcome(enhanceResult?.usageEventId, false);
      addSuppressedEnhance(composerKey, trimmedDraft);
      cancelActiveEnhanceForKey(composerKey, threadId, trimmedDraft);
    };

    if (enhancing && !enhanceResult) {
      return (
        <>
          {nextStepModelDialog}
          <div
            ref={anchorRef}
            className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card/80 px-3 py-1.5 text-xs text-muted-foreground"
          >
            <div className="flex min-w-0 items-center gap-2">
              <Icon name="Loading" className="size-3.5 shrink-0 animate-spin text-foreground/70" />
              <span className="truncate">
                Amplifying your Effective Intelligence
              </span>
            </div>
            <HintTooltip label="Cancel enhancement">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
                aria-label="Cancel enhancement"
                onClick={handleDismissEnhance}
              >
                <Icon name="X" className="size-3.5" />
              </Button>
            </HintTooltip>
          </div>
        </>
      );
    }

    if (!enhanceResult) return <>{nextStepModelDialog}{hiddenProbe}</>;

    if (enhanceResult.status === "error") {
      return (
        <>
          {nextStepModelDialog}
          <div
            ref={anchorRef}
            className="flex flex-col gap-2 rounded-lg border border-border bg-card/80 px-3 py-1.5 text-xs text-muted-foreground"
          >
            <div className="flex min-w-0 items-start gap-2">
              <Icon name="AlertCircle" className="mt-0.5 size-3.5 shrink-0 text-destructive" />
              <span className="min-w-0 break-words leading-snug line-clamp-3">
                Prompt Enhancer ({enhanceResult.modelLabel}): {enhanceResult.error ?? "failed"}
              </span>
            </div>
            <div className="flex items-center gap-1">
              <div className="min-w-0 flex-1">
                <InlineAmplifierModelPicker
                  threadId={threadId}
                  align="start"
                  onSaved={() => {
                    const current = latestDraftRef.current;
                    if (current) void runEnhance({ force: true, draftOverride: current });
                  }}
                />
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-xs"
                onClick={() => void runEnhance({ force: true, draftOverride: trimmedDraft })}
              >
                Retry
              </Button>
              <HintTooltip label="Dismiss">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-6 text-muted-foreground hover:text-foreground"
                  aria-label="Dismiss"
                  onClick={handleDismissEnhance}
                >
                  <Icon name="X" className="size-3.5" />
                </Button>
              </HintTooltip>
            </div>
          </div>
        </>
      );
    }

    if (enhanceResult.status === "unchanged") {
      return (
        <>
          {nextStepModelDialog}
          <div
            ref={anchorRef}
            role="status"
            className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card/80 px-3 py-1.5 text-xs text-muted-foreground"
          >
            <div className="flex min-w-0 items-center gap-2">
              <HintTooltip label="Prompt Enhancer — no rewrite needed">
                <span className="inline-flex shrink-0 cursor-default items-center">
                  <Icon name="Check" className="size-3.5 text-foreground/70" aria-hidden="true" />
                </span>
              </HintTooltip>
              <span className="truncate">
                Prompt already looks sharp
                {!enhanceResult.randomModel && enhanceResult.modelLabel ? ` · ${enhanceResult.modelLabel}` : ""}
              </span>
              {enhanceResult.randomModel ? <RandomModelLabel model={enhanceResult.modelLabel} /> : null}
            </div>
            <HintTooltip label="Dismiss">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
                aria-label="Dismiss"
                onClick={handleDismissEnhance}
              >
                <Icon name="X" className="size-3.5" />
              </Button>
            </HintTooltip>
          </div>
        </>
      );
    }

    const modelHeader = enhanceModelHeader(Boolean(enhanceResult.usedFallback));

    return (
      <>
        {nextStepModelDialog}
        <div
          ref={anchorRef}
          className="rounded-lg border border-border bg-card px-3 py-2 text-sm shadow-xs"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
              <HintTooltip label="Prompt Enhancer — rewrites your draft using thread context">
                <span className="inline-flex shrink-0 cursor-default items-center">
                  <Icon name="Zap" className="size-3.5 text-foreground" aria-hidden="true" />
                </span>
              </HintTooltip>
              <span className="font-medium text-foreground">Prompt Enhancer</span>
              {enhanceResult.randomModel ? <RandomModelLabel model={enhanceResult.modelLabel} /> : null}
              {!enhanceResult.randomModel && modelHeader.showGeneratedModel ? (
                <span className="font-mono text-[10px] text-foreground">
                  {enhanceModelLine(enhanceResult.modelLabel, true)}
                </span>
              ) : null}
              {!enhanceResult.randomModel && modelHeader.showSettingsPicker ? (
                <InlineAmplifierModelPicker
                  threadId={threadId}
                  className="font-mono text-[10px]"
                  onSaved={() => {
                    const current = latestDraftRef.current;
                    if (current) void runEnhance({ force: true, draftOverride: current });
                  }}
                />
              ) : null}
              {enhanceResult.summary ? (
                <span className="min-w-0 break-words">· {enhanceResult.summary}</span>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              <HintTooltip label="Copy enhanced prompt">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-6 text-muted-foreground hover:text-foreground"
                  aria-label="Copy enhanced prompt"
                  onClick={() => void copyPromptText(enhanceResult.enhanced)}
                >
                  <Icon name="Copy" className="size-3.5" />
                </Button>
              </HintTooltip>
              <HintTooltip label="Regenerate enhanced prompt">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-6 text-muted-foreground hover:text-foreground"
                  aria-label="Regenerate enhanced prompt"
                  onClick={() => void runEnhance({ force: true, draftOverride: trimmedDraft })}
                >
                  <Icon name="FolderSync" className="size-3.5" />
                </Button>
              </HintTooltip>
              <HintTooltip label="Keep original draft">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-6 text-muted-foreground hover:text-foreground"
                  aria-label="Keep original draft"
                  onClick={handleDismissEnhance}
                >
                  <Icon name="X" className="size-3.5" />
                </Button>
              </HintTooltip>
            </div>
          </div>

          <p className="mt-1 max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-sm leading-snug text-foreground">
            {enhanceResult.enhanced}
          </p>

          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {canSubmit ? (
              <Button
                type="button"
                size="sm"
                className="h-7 gap-1.5 px-2.5 text-xs"
                disabled={sendingEnhanced || sendDisabled}
                onClick={() => void handleSendEnhanced()}
              >
                <Icon
                  name={sendingEnhanced ? "Loading" : "Send"}
                  className={cn("size-3.5", sendingEnhanced && "animate-spin")}
                />
                {sendingEnhanced ? "Sending…" : "Send"}
              </Button>
            ) : null}
            {canSubmit && formatSendBoth(enhanceResult.enhanced, enhanceRecord.sourceRawDraft || latestRawDraftRef.current) !== enhanceResult.enhanced.trim() ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2.5 text-xs"
                disabled={sendingEnhanced || sendDisabled}
                onClick={() => void handleSendBoth()}
              >
                Send both
              </Button>
            ) : null}
            <Button
              type="button"
              variant={canSubmit ? "outline" : "default"}
              size="sm"
              className="h-7 gap-1.5 px-2.5 text-xs"
              disabled={sendingEnhanced}
              onClick={handleApplyEnhanced}
            >
              <Icon name="Edit" className="size-3.5" />
              Edit
            </Button>
            {canSubmit && sendDisabled ? (
              <span className="text-xs text-muted-foreground">
                {submittingBlockedReason ?? (isRunning ? "Thread busy — use Edit to queue" : "")}
              </span>
            ) : null}
          </div>
        </div>
      </>
    );
  }

  // MODE 2: Next Step suggestions can stay available to queue during a turn.
  if (!isThreadScope || !threadId || !nextStepEnabled || !nextStepState) {
    return <>{nextStepModelDialog}{hiddenProbe}</>;
  }
  if (
    nextStepState.status === "disabled" ||
    nextStepState.status === "unsupported"
  ) {
    return <>{nextStepModelDialog}{hiddenProbe}</>;
  }

  const isDeepRunning = deepThink?.status === "running";
  const deepSuggestion = deepThink?.status === "ready" ? deepThink.suggestion : null;
  const isDeepResult = Boolean(
    deepSuggestion && !deepSuggestion.needsClarification && (deepSuggestion.prompt.trim().length > 0 || deepSuggestion.done),
  );
  const deepUnclearReason =
    deepThink?.status === "ready" && deepSuggestion?.needsClarification
      ? cleanRationale(deepSuggestion.rationale ?? "")
      : "";
  const hasActiveDeepThink =
    isDeepRunning ||
    isDeepResult ||
    Boolean(deepUnclearReason) ||
    (deepThink?.status === "error" && Boolean(deepThink.error));
  if (nextStepState.status === "idle" && !hasActiveDeepThink) {
    return <>{nextStepModelDialog}{hiddenProbe}</>;
  }

  const nextStepCandidate =
    nextStepState.suggestion &&
    !nextStepState.suggestion.dismissed &&
    (nextStepState.suggestion.prompt.trim().length > 0 || nextStepState.suggestion.done)
      ? nextStepState.suggestion
      : null;
  const suggestion = isDeepResult && deepSuggestion ? deepSuggestion : nextStepCandidate;
  if ((isRunning && !suggestion?.prompt) || (nextStepState.status === "ready" && !suggestion && !isDeepRunning)) {
    return <>{nextStepModelDialog}{hiddenProbe}</>;
  }

  const handleApproveNextStep = async () => {
    if (!suggestion || !suggestion.prompt || sendingNextStep || isSubmitting) return;
    if (isSubmittingBlocked && !composer.isEmpty) {
      toast.message(submittingBlockedReason ?? "Composer cannot send right now");
      return;
    }
    setSendingNextStep(true);
    try {
      const res = await rpc.call("send_suggestion", {
        threadId,
        turnKey: suggestion.turnKey,
        prompt: suggestion.prompt,
      });
      setNextStepState(null);
      setDeepThink(null);
      if (!res.ok) {
        toast.message(res.reason ?? "This Next Step is no longer current.");
        if (res.canRefresh && !isRunning) {
          void fetchNextStep({ generate: true, force: true });
        }
      } else if (res.status === "queued") {
        toast.success("Next Step queued");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to send next step");
    } finally {
      setSendingNextStep(false);
    }
  };

  const handleEditNextStep = async () => {
    if (!suggestion || !suggestion.prompt) return;
    const preEditRaw = latestRawDraftRef.current;
    // Prevent Prompt Enhancer from immediately re-enhancing a Next Step draft loaded for quick tweaking
    try {
      await applyDraftToComposer(suggestion.prompt, {
        nextStepTurnKey: suggestion.turnKey,
        nextStepUpdatedAt: suggestion.updatedAt,
        nextStepSource: isDeepResult ? "deep-think" : "next-step",
        saveUndoFromRaw: preEditRaw.trim().length > 0 ? preEditRaw : null,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load next step into composer");
    }
  };

  const handleDismissNextStep = async () => {
    if (suggestion) {
      try {
        await rpc.call("dismiss_suggestion", {
          threadId,
          turnKey: suggestion.turnKey,
          updatedAt: suggestion.updatedAt,
          source: isDeepResult ? "deep-think" : "next-step",
          reason: "dismiss",
        });
      } catch {
        // Ignore
      }
    } else if (isDeepRunning) {
      await handleCancelDeepThink();
    }
    setNextStepState(null);
    setDeepThink(null);
  };

  const handleCancelGeneratingNextStep = async () => {
    nextStepGenRef.current += 1;
    setNextStepState(null);
    setDeepThink(null);
    try {
      await rpc.call("cancel_next_step", { threadId });
    } catch {
      // Ignore
    }
  };

  const promptViewKey = suggestion && !isDeepResult ? `${threadId}:${suggestion.turnKey}:${suggestion.updatedAt}` : null;
  const openPromptViewer = () => {
    if (!suggestion || !promptViewKey) return;
    const request = ++viewedPromptRequest.current;
    setViewedPrompt({ key: promptViewKey });
    void rpc.call("get_suggestion_prompt", { threadId, turnKey: suggestion.turnKey, updatedAt: suggestion.updatedAt })
      .then(({ prompt }) => {
        if (request === viewedPromptRequest.current) setViewedPrompt({ key: promptViewKey, prompt });
      })
      .catch(() => {
        if (request === viewedPromptRequest.current) setViewedPrompt({ key: promptViewKey, error: "Could not load the original prompt." });
      });
  };
  const configuredModel = threadPrefs?.model ?? null;
  const randomCard = configuredModel
    ? isRandomModel(configuredModel)
    : Boolean(suggestion?.randomModel || nextStepState.modelLabel === RANDOM_MODEL_LABEL);
  const configuredModelLabel = configuredModel
    ? (configuredModel.model || configuredModel.providerId)
    : (suggestion?.modelLabel || nextStepState.modelLabel);

  const nextStepMenuActions: NextStepMenuAction[] = [
    {
      label: randomCard ? RANDOM_MODEL_LABEL : `Model: ${configuredModelLabel}`,
      hint: randomCard ? suggestion?.modelLabel : suggestion?.modelLabel && suggestion.modelLabel !== configuredModelLabel ? `Current card: ${suggestion.modelLabel}` : undefined,
      // Let the menu restore focus before the dialog takes it.
      onSelect: () => { window.setTimeout(() => setNextStepPickerOpen(true), 0); },
    },
    { label: threadBriefEnabled ? "Hide TLDR" : "Show TLDR", onSelect: () => handleToggleThreadBrief(!threadBriefEnabled) },
    { label: isDeepResult ? "Re-run Deep Think" : "Deep Think", onSelect: () => { void startDeepThink(); }, disabled: isRunning || isDeepRunning || sendingNextStep },
  ];
  if (suggestion?.prompt) {
    nextStepMenuActions.push({ label: "Copy", onSelect: () => { void copyPromptText(suggestion.prompt); } });
  }
  if (promptViewKey) nextStepMenuActions.push({
    label: "View Prompt",
    onSelect: () => window.setTimeout(openPromptViewer, 0),
  });
  nextStepMenuActions.push({
    label: "Regenerate",
    onSelect: () => { void (isDeepResult ? startDeepThink() : fetchNextStep({ generate: true, force: true })); },
    disabled: isRunning || isDeepRunning || sendingNextStep,
  });
  if (isDeepRunning || nextStepState.status === "generating") {
    nextStepMenuActions.push({
      label: isDeepRunning ? "Cancel Deep Think" : "Cancel generation",
      onSelect: () => { void (isDeepRunning ? handleCancelDeepThink() : handleCancelGeneratingNextStep()); },
    });
  }
  nextStepMenuActions.push(
    { label: "Turn off Next Step for this thread", onSelect: () => handleToggleThreadNextStep(false), disabled: sendingNextStep },
    {
      label: "Dismiss",
      onSelect: () => { void (suggestion || isDeepRunning ? handleDismissNextStep() : handleCancelGeneratingNextStep()); },
      disabled: sendingNextStep,
    },
  );
  const nextStepMenu = <NextStepMenu actions={nextStepMenuActions} />;

  if (nextStepState.status === "generating" && !isDeepRunning && !isDeepResult) {
    return (
      <>
        {nextStepModelDialog}
        <div ref={anchorRef}
          className="flex items-end justify-between gap-2 rounded-lg border border-border bg-card/80 px-3 py-1.5 text-xs text-muted-foreground">
          <div className="flex min-w-0 items-center gap-2" role="status">
            <Icon name="Loading" className="size-3.5 shrink-0 animate-spin text-foreground/70" />
            <span>Generating next step…</span>
          </div>
          {nextStepMenu}
        </div>
      </>
    );
  }

  if (nextStepState.status === "error" && !isDeepRunning && !isDeepResult) {
    return (
      <>
        {nextStepModelDialog}
        <div ref={anchorRef}
          className="flex flex-col gap-2 rounded-lg border border-border bg-card/80 px-3 py-1.5 text-xs text-muted-foreground">
          <div className="flex min-w-0 items-start justify-between gap-2">
            <p className="min-w-0 break-words leading-snug text-destructive" role="alert">
              Next Step failed: {nextStepState.error ?? "Unknown error"}
            </p>
          </div>
          {deepThink?.status === "error" && deepThink.error ? (
            <p className="break-words leading-snug text-destructive">Deep Think failed: {deepThink.error}</p>
          ) : null}
          {deepUnclearReason ? <p className="break-words leading-snug text-foreground">{deepUnclearReason}</p> : null}
          <div className="ml-auto">{nextStepMenu}</div>
        </div>
      </>
    );
  }

  if (!suggestion) {
    if (isDeepRunning && deepThink) {
      return (
        <>
          {nextStepModelDialog}
          <div ref={anchorRef}
            className="flex items-end justify-between gap-2 rounded-lg border border-border bg-card/80 px-3 py-1.5 text-xs text-muted-foreground">
            <div className="flex min-w-0 items-center gap-2" role="status">
              <Icon name="Loading" className="size-3.5 shrink-0 animate-spin text-foreground/70" />
              <span className="truncate">
                Deep Think {deepThink.stageIndex}/{deepThink.stageCount}
                {deepThink.stage ? ` · ${deepThink.stage}` : ""}
              </span>
            </div>
            {nextStepMenu}
          </div>
        </>
      );
    }
    if ((deepThink?.status === "error" && deepThink.error) || deepUnclearReason) {
      return (
        <>
          {nextStepModelDialog}
          <div ref={anchorRef} className="rounded-lg border border-border bg-card px-3 py-2 text-sm shadow-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">Deep Think</span>
            </div>
            {deepThink?.status === "error" && deepThink.error ? (
              <p className="mt-1.5 break-words text-xs text-destructive" role="alert">Deep Think failed: {deepThink.error}</p>
            ) : <p className="mt-1.5 break-words text-xs text-foreground">{deepUnclearReason}</p>}
            <div className="flex justify-end">{nextStepMenu}</div>
          </div>
        </>
      );
    }
    return <>{nextStepModelDialog}{hiddenProbe}</>;
  }

  const displayInferredGoal = cleanInferredGoal(suggestion.inferredGoal ?? "");
  const displayRationale = cleanRationale(suggestion.rationale ?? "");
  const headerIcon = suggestion.done
    ? "CircleCheck"
    : isDeepResult
      ? "AiBrain01"
      : "CornerDownRight";
  const headerLabel = suggestion.done
    ? isDeepResult
      ? "Deep Think · Complete"
      : "Looks complete"
    : isDeepResult
      ? "Deep Think"
      : "Next step";
  const headerText = suggestion.done
    ? (!suggestion.prompt && displayRationale ? displayRationale : headerLabel)
    : displayInferredGoal;
  const inlineRationale = suggestion.done && !suggestion.prompt ? "" : displayRationale;

  return (
    <>
      {nextStepModelDialog}
      <Dialog open={Boolean(viewedPrompt && viewedPrompt.key === promptViewKey)} onOpenChange={(open) => {
        if (!open) {
          viewedPromptRequest.current += 1;
          setViewedPrompt(null);
        }
      }}>
        <DialogContent className="sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>Next Step prompt</DialogTitle>
            <DialogDescription>Exact text sent by Cognitive Amplifier to Airlock, before masking.</DialogDescription>
          </DialogHeader>
          {viewedPrompt?.prompt ? (
            <pre className="max-h-[60vh] overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted/30 p-3 font-mono text-xs">{viewedPrompt.prompt}</pre>
          ) : (
            <p className="text-sm text-muted-foreground" role="status">
              {viewedPrompt?.error ?? (viewedPrompt?.prompt === null ? "The original prompt is unavailable for this card." : "Loading original prompt…")}
            </p>
          )}
        </DialogContent>
      </Dialog>
      <div
        ref={anchorRef}
        className="text-sm"
      >
        <NextStepDisplay
          showGoal={showNextStepGoal}
          showRationale={showNextStepRationale}
          prompt={suggestion.prompt}
          rationale={inlineRationale}
          menu={nextStepMenu}
          actions={suggestion.prompt ? <>
            <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5 px-2.5 text-xs"
              disabled={isSubmitting || sendingNextStep || (isSubmittingBlocked && !composer.isEmpty) || isDeepRunning}
              onClick={() => void handleApproveNextStep()}>
              <Icon name={sendingNextStep ? "Loading" : "Send"} className={cn("size-3.5", sendingNextStep && "animate-spin")} />
              {composer.isRunning ? sendingNextStep ? "Queuing…" : "Queue" : sendingNextStep ? "Sending…" : "Send"}
            </Button>
            <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5 px-2.5 text-xs"
              disabled={sendingNextStep || isDeepRunning} onClick={() => void handleEditNextStep()}>
              <Icon name="Edit" className="size-3.5" /> Edit
            </Button>
            {isSubmittingBlocked && !composer.isEmpty && submittingBlockedReason ? (
              <span className="text-xs text-muted-foreground">{submittingBlockedReason}</span>
            ) : null}
          </> : null}
          header={(headerText || !suggestion.prompt) ?
          <div className="flex min-w-0 flex-1 items-start gap-1.5 text-xs leading-snug text-muted-foreground">
            <HintTooltip label={headerLabel}>
              <span
                className={cn(
                  "mt-[1px] inline-flex shrink-0 cursor-default items-center",
                  suggestion.done ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground",
                )}
                aria-label={headerLabel}
              >
                <Icon name={headerIcon} className="size-3.5" aria-hidden="true" />
              </span>
            </HintTooltip>
            {headerText ? (
              <span
                className={cn("min-w-0 break-words", suggestion.done && "text-foreground")}
                title={isDeepResult && !suggestion.done && deepThink?.evidence ? `Based on: ${deepThink.evidence}` : undefined}
              >
                {headerText}
              </span>
            ) : null}
          </div>
          : null}
          notices={<>
        {isDeepRunning && deepThink ? (
          <div className="mt-1.5 flex items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/30 px-2 py-1 text-xs text-muted-foreground">
            <div className="flex min-w-0 items-center gap-1.5">
              <Icon name="Loading" className="size-3 shrink-0 animate-spin text-foreground/70" />
              <span className="truncate">
                Deep Think {deepThink.stageIndex}/{deepThink.stageCount}
                {deepThink.stage ? ` · ${deepThink.stage}` : ""}
              </span>
            </div>
          </div>
        ) : null}
        {deepThink?.status === "error" && deepThink.error ? (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 rounded-md border border-destructive/30 bg-destructive/5 px-2 py-1">
            <p className="min-w-0 flex-1 break-words text-xs text-destructive">
              Deep Think failed: {deepThink.error}. The Next Step below is unchanged.
            </p>
          </div>
        ) : null}
          </>}
        />

      </div>
    </>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "why-cognitive-amplifier",
    component: WhyAmplifierSettingsSection,
  });
  app.slots.settingsSection({
    id: "personal-steering",
    title: "Personal steering",
    description: "Shared by Next Step and Enhance. Scan drafts rules from recent messages; nothing saves until you press Save.",
    component: SteeringSettingsSection,
  });
  app.slots.settingsSection({
    id: "next-step-model",
    title: "Next Step model",
    description: "Choose the provider, model, and reasoning effort used for Next Step suggestions.",
    component: () => <ModelSettingsSection feature="nextStep" />,
  });
  app.slots.settingsSection({
    id: "enhancer-model",
    title: "Prompt Enhancer model",
    description: "Choose the provider, model, and reasoning effort used for prompt enhancement.",
    component: () => <ModelSettingsSection feature="enhancer" />,
  });
  app.slots.settingsSection({
    id: "next-step-stats",
    title: "Next Step & model stats",
    description: "Model acceptance rankings and usage for Next Step and Enhance.",
    component: NextStepStatsSettingsSection,
  });
  app.slots.settingsSection({
    id: "advanced-prompts",
    component: AdvancedPromptsSettingsSection,
  });
  app.slots.settingsSection({
    id: "about-credits",
    title: "About",
    description: "Plugin author and website.",
    component: CreditsSettingsSection,
  });

  app.composer.customize({
    id: "cognitive-amplifier",
    scopes: ["thread", "new-thread", "side-chat"],
    actions: [
      {
        id: "enhance-now",
        component: EnhanceActionButton,
      },
    ],
    plusMenu: [
      {
        id: "enhance-prompt",
        label: "Enhance prompt",
        icon: "Zap",
        description: "Rewrite this draft, keeping your details",
        disabled: (composer) =>
          !featureFlags.enhancerEnabled ||
          !composerDraft(composer) ||
          isComposerEnhancing(composerScopeKey(composer)),
        run: ({ composer }) => {
          fireManualTrigger(composerScopeKey(composer), "enhance");
        },
      },
      {
        id: "enhance-and-send",
        label: "Enhance & send",
        icon: "Send",
        description: "Improve this draft concisely and send without review",
        disabled: (composer) =>
          !featureFlags.enhancerEnabled ||
          !canSubmitComposer(composer) ||
          !composerDraft(composer) ||
          composerBusy(composer) ||
          Boolean(composer?.isSubmittingBlocked) ||
          isComposerEnhancing(composerScopeKey(composer)),
        run: ({ composer }) => {
          fireManualTrigger(composerScopeKey(composer), "enhance-and-send");
        },
      },
      {
        id: "suggest-next-step",
        label: "Suggest next step",
        icon: "Target",
        description: "Propose the highest-leverage next move for this thread",
        disabled: (composer) =>
          composer?.scope?.kind !== "thread" ||
          composerBusy(composer) ||
          Boolean(composerDraft(composer)),
        run: ({ composer }) => {
          fireManualTrigger(composerScopeKey(composer), "next-step");
        },
      },
    ],
    banners: [
      {
        id: "cognitive-amplifier-banner",
        chrome: "bare",
        component: ThreadReviewBanner,
      },
    ],
  });
});
