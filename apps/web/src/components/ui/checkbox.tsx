import { forwardRef } from "react";
import { cn } from "./cn";

export const Checkbox = forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  function Checkbox({ className, type = "checkbox", ...props }, ref) {
    return <input ref={ref} type={type} className={cn("ui-checkbox", className)} {...props} />;
  },
);
