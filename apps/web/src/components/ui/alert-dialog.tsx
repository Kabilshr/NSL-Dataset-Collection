import * as AlertDialogPrimitive from "@radix-ui/react-alert-dialog";
import { forwardRef } from "react";
import { cn } from "./cn";
import { Button } from "./button";

export const AlertDialog = AlertDialogPrimitive.Root;
export const AlertDialogTrigger = AlertDialogPrimitive.Trigger;

export const AlertDialogContent = forwardRef<
  HTMLDivElement,
  React.ComponentPropsWithoutRef<typeof AlertDialogPrimitive.Content>
>(function AlertDialogContent({ className, children, ...props }, ref) {
  return (
    <AlertDialogPrimitive.Portal>
      <AlertDialogPrimitive.Overlay className="ui-dialog-overlay" />
      <AlertDialogPrimitive.Content ref={ref} className={cn("ui-dialog", className)} {...props}>
        {children}
      </AlertDialogPrimitive.Content>
    </AlertDialogPrimitive.Portal>
  );
});

export function AlertDialogTitle({ children }: { children: React.ReactNode }) {
  return <AlertDialogPrimitive.Title className="ui-dialog-title">{children}</AlertDialogPrimitive.Title>;
}

export function AlertDialogDescription({ children }: { children: React.ReactNode }) {
  return <AlertDialogPrimitive.Description className="ui-dialog-text">{children}</AlertDialogPrimitive.Description>;
}

export function AlertDialogActions({ children }: { children: React.ReactNode }) {
  return <div className="ui-dialog-actions">{children}</div>;
}

export const AlertDialogCancel = forwardRef<
  HTMLButtonElement,
  React.ComponentPropsWithoutRef<typeof AlertDialogPrimitive.Cancel>
>(function AlertDialogCancel({ children, ...props }, ref) {
  return (
    <AlertDialogPrimitive.Cancel asChild {...props}>
      <Button ref={ref} size="sm">{children}</Button>
    </AlertDialogPrimitive.Cancel>
  );
});

export const AlertDialogConfirm = forwardRef<
  HTMLButtonElement,
  React.ComponentPropsWithoutRef<typeof AlertDialogPrimitive.Action>
>(function AlertDialogConfirm({ children, ...props }, ref) {
  return (
    <AlertDialogPrimitive.Action asChild {...props}>
      <Button ref={ref} variant="primary" size="sm">{children}</Button>
    </AlertDialogPrimitive.Action>
  );
});
