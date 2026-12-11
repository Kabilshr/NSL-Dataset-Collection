import { forwardRef } from "react";
import { cn } from "./cn";

/**
 * Native select wrapped in the shared styling. A native control keeps the
 * platform keyboard model, works offline and avoids a portal layer inside the
 * compact admin screens. It is the single Select primitive in this project.
 */
export const Select = forwardRef<HTMLSelectElement, React.SelectHTMLAttributes<HTMLSelectElement>>(
  function Select({ className, children, ...props }, ref) {
    return (
      <select ref={ref} className={cn("ui-select", className)} {...props}>
        {children}
      </select>
    );
  },
);
