import { useCallback, useEffect, useId, useState } from "react";
import { useRealtime, useRpc } from "@cloudroom/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../server";
import { Button } from "./ui/button";
import { Icon } from "./ui/icon";

type PromptValues = {
  nextStepPrompt: string;
  enhancerFullPrompt: string;
  enhancerQuickPrompt: string;
};

const EMPTY_PROMPTS: PromptValues = {
  nextStepPrompt: "",
  enhancerFullPrompt: "",
  enhancerQuickPrompt: "",
};

export function AdvancedPromptsSettingsSection() {
  const rpc = useRpc<typeof rpcContract>();
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<PromptValues>(EMPTY_PROMPTS);
  const [defaults, setDefaults] = useState<PromptValues>(EMPTY_PROMPTS);
  const [draft, setDraft] = useState<PromptValues>(EMPTY_PROMPTS);
  const [dirty, setDirty] = useState(false);
  const triggerId = useId();
  const panelId = useId();

  const applyLoaded = useCallback(
    (res: {
      nextStepPrompt: string;
      enhancerFullPrompt: string;
      enhancerQuickPrompt: string;
      defaults: PromptValues;
    }, forceSync = false) => {
      const nextSaved: PromptValues = {
        nextStepPrompt: res.nextStepPrompt,
        enhancerFullPrompt: res.enhancerFullPrompt,
        enhancerQuickPrompt: res.enhancerQuickPrompt,
      };
      setSaved(nextSaved);
      setDefaults(res.defaults);
      if (forceSync || !dirty) {
        setDraft({
          nextStepPrompt: nextSaved.nextStepPrompt || res.defaults.nextStepPrompt,
          enhancerFullPrompt: nextSaved.enhancerFullPrompt || res.defaults.enhancerFullPrompt,
          enhancerQuickPrompt: nextSaved.enhancerQuickPrompt || res.defaults.enhancerQuickPrompt,
        });
      }
    },
    [dirty],
  );

  const load = useCallback(
    async (forceSync = false) => {
      setLoading(true);
      setError(null);
      try {
        const res = await rpc.call("get_advanced_prompts", null);
        applyLoaded(res, forceSync);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to load prompts");
      } finally {
        setLoading(false);
      }
    },
    [rpc, applyLoaded],
  );

  useEffect(() => {
    void load(true);
  }, [load]);

  useRealtime("advanced-prompts-updated", () => {
    void load(false);
  });

  const anyCustomized = Boolean(
    saved.nextStepPrompt || saved.enhancerFullPrompt || saved.enhancerQuickPrompt,
  );
  const currentEffective: PromptValues = {
    nextStepPrompt: saved.nextStepPrompt || defaults.nextStepPrompt,
    enhancerFullPrompt: saved.enhancerFullPrompt || defaults.enhancerFullPrompt,
    enhancerQuickPrompt: saved.enhancerQuickPrompt || defaults.enhancerQuickPrompt,
  };
  const hasChanges =
    draft.nextStepPrompt.trim() !== currentEffective.nextStepPrompt.trim() ||
    draft.enhancerFullPrompt.trim() !== currentEffective.enhancerFullPrompt.trim() ||
    draft.enhancerQuickPrompt.trim() !== currentEffective.enhancerQuickPrompt.trim();
  const draftMatchesDefaults =
    draft.nextStepPrompt.trim() === defaults.nextStepPrompt.trim() &&
    draft.enhancerFullPrompt.trim() === defaults.enhancerFullPrompt.trim() &&
    draft.enhancerQuickPrompt.trim() === defaults.enhancerQuickPrompt.trim();

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      const next = await rpc.call("set_advanced_prompts", {
        nextStepPrompt: draft.nextStepPrompt,
        enhancerFullPrompt: draft.enhancerFullPrompt,
        enhancerQuickPrompt: draft.enhancerQuickPrompt,
      });
      setSaved(next);
      setDirty(false);
      setDraft({
        nextStepPrompt: next.nextStepPrompt || defaults.nextStepPrompt,
        enhancerFullPrompt: next.enhancerFullPrompt || defaults.enhancerFullPrompt,
        enhancerQuickPrompt: next.enhancerQuickPrompt || defaults.enhancerQuickPrompt,
      });
      toast.success("Saved prompt overrides");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save prompts");
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    setSaving(true);
    setError(null);
    try {
      const next = await rpc.call("set_advanced_prompts", EMPTY_PROMPTS);
      setSaved(next);
      setDirty(false);
      setDraft({ ...defaults });
      toast.success("Restored default prompts");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to reset prompts");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="rounded-md border border-border/70 bg-muted/20">
      <button
        type="button"
        id={triggerId}
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-3 py-2 text-left text-xs transition-colors hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <Icon
            name={expanded ? "ChevronDown" : "ChevronRight"}
            className="size-3.5 shrink-0 text-muted-foreground"
          />
          <span className="font-medium text-foreground">Advanced prompts</span>
        </span>
        {anyCustomized ? (
          <span className="shrink-0 text-[11px] text-primary-text">Customized</span>
        ) : null}
      </button>

      {expanded ? (
        <div
          id={panelId}
          role="region"
          aria-labelledby={triggerId}
          className="space-y-3 border-t border-border/60 px-3 py-2.5 text-xs"
        >
          <p className="text-[11px] text-muted-foreground">
            Optional system instructions for Next Step and Prompt Enhancer. Clear or reset to use built-in defaults.
          </p>

          {loading ? (
            <p className="text-xs text-muted-foreground">Loading prompts…</p>
          ) : (
            <>
              {(
                [
                  {
                    key: "nextStepPrompt",
                    label: "Next Step advisor prompt",
                    rows: 6,
                    isCustom: Boolean(saved.nextStepPrompt),
                  },
                  {
                    key: "enhancerFullPrompt",
                    label: "Full enhance prompt (Enhance & auto-enhance)",
                    rows: 5,
                    isCustom: Boolean(saved.enhancerFullPrompt),
                  },
                  {
                    key: "enhancerQuickPrompt",
                    label: "Quick enhance prompt (Enhance & Send)",
                    rows: 5,
                    isCustom: Boolean(saved.enhancerQuickPrompt),
                  },
                ] as const
              ).map((field) => (
                <div key={field.key} className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <label className="font-medium text-foreground">{field.label}</label>
                    <span className="text-[11px] text-muted-foreground">
                      {field.isCustom ? "Custom" : "Default"}
                    </span>
                  </div>
                  <textarea
                    value={draft[field.key]}
                    rows={field.rows}
                    onChange={(event) => {
                      const val = event.target.value;
                      setDirty(true);
                      setDraft((prev) => ({ ...prev, [field.key]: val }));
                    }}
                    className="w-full rounded-md border border-border bg-background px-2 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground/70"
                  />
                </div>
              ))}

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  className="h-7 px-2.5 text-xs"
                  disabled={saving || !hasChanges}
                  onClick={() => void handleSave()}
                >
                  {saving ? "Saving…" : "Save"}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 px-2.5 text-xs"
                  disabled={saving || (!anyCustomized && draftMatchesDefaults)}
                  onClick={() => void handleReset()}
                >
                  Reset to defaults
                </Button>
              </div>
            </>
          )}

          {error ? <p className="text-xs text-destructive">{error}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
