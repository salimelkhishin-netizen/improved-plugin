import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { usePortalScopeProps } from "../lib/portal-scope";
import { HintTooltip, TooltipProvider } from "./ui/tooltip";

export interface NextStepMenuAction {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  hint?: string;
}

export function NextStepMenu({ actions }: { actions: NextStepMenuAction[] }) {
  const scopeProps = usePortalScopeProps();
  return (
    <TooltipProvider>
      <DropdownMenu.Root>
        <HintTooltip label="Next Step options — model, TLDR, Deep Think, and thread controls">
          <span className="inline-flex">
            <DropdownMenu.Trigger asChild>
              <button
                type="button"
                aria-label="Next Step options"
                className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-lg leading-none text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span aria-hidden="true">⋯</span>
              </button>
            </DropdownMenu.Trigger>
          </span>
        </HintTooltip>
        <DropdownMenu.Portal>
          <DropdownMenu.Content {...scopeProps} align="end" sideOffset={5} collisionPadding={8}
            className="z-50 max-h-[var(--radix-dropdown-menu-content-available-height)] w-64 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md">
            {actions.map(action => (
              <DropdownMenu.Item key={action.label} disabled={action.disabled} title={action.hint} onSelect={action.onSelect}
                className="cursor-pointer rounded-md px-2.5 py-2 text-xs outline-none data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-40">
                {action.label}
              </DropdownMenu.Item>
            ))}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </TooltipProvider>
  );
}
