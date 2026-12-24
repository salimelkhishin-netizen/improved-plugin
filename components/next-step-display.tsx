import type { ReactNode } from "react";

export function NextStepDisplay({ header, menu, actions, notices, prompt, rationale, showGoal, showRationale }: {
  header: ReactNode;
  menu: ReactNode;
  actions: ReactNode;
  notices: ReactNode;
  prompt: string;
  rationale: string;
  showGoal: boolean;
  showRationale: boolean;
}) {
  const hasHeader = Boolean((showGoal || !prompt) && header);
  return <>
    {hasHeader ? header : null}
    {notices}
    {prompt ? (
      <div className={hasHeader ? "mt-1" : undefined}>
        <p className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-sm leading-snug text-foreground">{prompt}</p>
      </div>
    ) : null}
    {showRationale && rationale ? (
      <p className="mt-1.5 break-words text-xs text-muted-foreground">
        {prompt ? <><span className="font-medium">Rationale:</span> {rationale}</> : rationale}
      </p>
    ) : null}
    <div className="mt-1 flex flex-wrap items-center gap-1.5">
      {actions}
      <div className="ml-auto shrink-0">{menu}</div>
    </div>
  </>;
}
