export interface ToastItem {
  id: number;
  tone: "info" | "success" | "warn" | "error";
  message: string;
}

/** The single notification surface for the application. */
export function Toaster({ toasts, onDismiss }: { toasts: ToastItem[]; onDismiss(id: number): void }) {
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast toast-${toast.tone}`} role={toast.tone === "error" ? "alert" : "status"}>
          <span>{toast.message}</span>
          <button type="button" className="toast-close" onClick={() => onDismiss(toast.id)} aria-label="Dismiss">
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
