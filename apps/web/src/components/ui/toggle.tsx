import * as TogglePrimitive from "@radix-ui/react-toggle";
import { forwardRef } from "react";
import { cn } from "./cn";

export interface ToggleProps extends React.ComponentPropsWithoutRef<typeof TogglePrimitive.Root> {
  /** Compact height matches `Button` size sm. */
  compact?: boolean;
}

export const Toggle = forwardRef<HTMLButtonElement, ToggleProps>(function Toggle(
  { className, compact = true, ...props },
  ref,
) {
  return <TogglePrimitive.Root ref={ref} className={cn("ui-toggle", compact && "ui-toggle-sm", className)} {...props} />;
});
