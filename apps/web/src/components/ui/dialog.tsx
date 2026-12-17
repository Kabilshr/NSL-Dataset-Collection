import * as DialogPrimitive from "@radix-ui/react-dialog";
import { forwardRef, useRef } from "react";
import { cn } from "./cn";

/**
 * Shared modal dialog primitive. Built on Radix Dialog so modal focus
 * trapping, Escape dismissal and focus restoration to the trigger remain
 * native behavior; callers only supply accessible title/description content.
 */
export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;

export type DialogSize = "sm" | "md" | "lg" | "xl";

const SIZE_CLASS: Record<DialogSize, string> = {
  sm: "ui-modal-size-sm",
  md: "ui-modal-size-md",
  lg: "ui-modal-size-lg",
  xl: "ui-modal-size-xl",
};

export interface DialogContentProps
  extends React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> {
  size?: DialogSize;
}

export const DialogContent = forwardRef<HTMLDivElement, DialogContentProps>(
  function DialogContent(
    {
      className,
      children,
      size = "md",
      onOpenAutoFocus,
      onCloseAutoFocus,
      ...props
    },
    ref,
  ) {
    const restoreFocusRef = useRef<HTMLElement | null>(null);
    return (
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="ui-modal-overlay" />
        <DialogPrimitive.Content
          ref={ref}
          className={cn("ui-modal", SIZE_CLASS[size], className)}
          {...props}
          onOpenAutoFocus={(event) => {
            if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
              restoreFocusRef.current = document.activeElement;
            }
            onOpenAutoFocus?.(event);
          }}
          onCloseAutoFocus={(event) => {
            onCloseAutoFocus?.(event);
            if (event.defaultPrevented) return;
            const target = restoreFocusRef.current;
            restoreFocusRef.current = null;
            if (target?.isConnected) {
              // Radix's modal dialog prevents default restoration and focuses
              // DialogTrigger only; library-hosted dialogs have no trigger, so
              // restore the element that opened the dialog ourselves.
              event.preventDefault();
              target.focus({ preventScroll: true });
            }
          }}
        >
          {children}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    );
  },
);

export const DialogTitle = forwardRef<
  HTMLHeadingElement,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(function DialogTitle({ className, ...props }, ref) {
  return (
    <DialogPrimitive.Title
      ref={ref}
      className={cn("ui-dialog-title", className)}
      {...props}
    />
  );
});

export const DialogDescription = forwardRef<
  HTMLParagraphElement,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(function DialogDescription({ className, ...props }, ref) {
  return (
    <DialogPrimitive.Description
      ref={ref}
      className={cn("ui-dialog-text", className)}
      {...props}
    />
  );
});
