import { useId, useState } from "react";
import { OPERATOR_VALUE_PARAGRAPHS, OPERATOR_VALUE_POST } from "../lib/operator-overview";
import { Button } from "./ui/button";
import { Icon } from "./ui/icon";

export interface OperatorOverviewSectionProps {
  onCopy?: (text: string) => void | Promise<void>;
  defaultExpanded?: boolean;
}

export function OperatorOverviewSection({
  onCopy,
  defaultExpanded = false,
}: OperatorOverviewSectionProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const triggerId = useId();
  const panelId = useId();

  return (
    <div className="rounded-md border border-border/70 bg-muted/20">
      <button
        type="button"
        id={triggerId}
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-3 py-2 text-left text-xs transition-colors hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <Icon
          name={expanded ? "ChevronDown" : "ChevronRight"}
          className="size-3.5 shrink-0 text-muted-foreground"
        />
        <span className="font-medium text-foreground">Why Cognitive Amplifier</span>
      </button>

      {expanded ? (
        <div
          id={panelId}
          role="region"
          aria-labelledby={triggerId}
          className="space-y-2.5 border-t border-border/60 px-3 py-2.5 text-xs leading-relaxed text-foreground/90"
        >
          {OPERATOR_VALUE_PARAGRAPHS.map((paragraph, index) => (
            <p
              key={paragraph}
              className={
                index === OPERATOR_VALUE_PARAGRAPHS.length - 1
                  ? "font-medium text-foreground"
                  : undefined
              }
            >
              {paragraph}
            </p>
          ))}
          {onCopy ? (
            <div className="pt-0.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1.5 px-2.5 text-xs"
                onClick={() => void onCopy(OPERATOR_VALUE_POST)}
              >
                <Icon name="Copy" className="size-3.5" />
                Copy
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
