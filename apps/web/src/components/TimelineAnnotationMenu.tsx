import { useLayoutEffect, useRef } from "react";
import { Button } from "./ui/button";

export interface AnnotationMenuAction {
  label: string;
  shortcut?: string;
  unavailable?: string;
  run(): void;
}

export function TimelineAnnotationMenu({ x, y, label, actions, onDismiss }: {
  x: number;
  y: number;
  label: string;
  actions: AnnotationMenuAction[];
  onDismiss(): void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    const position = () => {
      const { width, height } = dialog.getBoundingClientRect();
      dialog.style.left = `${Math.max(8, Math.min(x, window.innerWidth - width - 8))}px`;
      dialog.style.top = `${Math.max(8, Math.min(y, window.innerHeight - height - 8))}px`;
    };
    position();
    window.addEventListener("resize", position);
    return () => {
      window.removeEventListener("resize", position);
      dialog.close();
    };
  }, [x, y]);

  return (
    <dialog ref={ref} className="timeline-annotation-menu" aria-label={`Annotation actions: ${label}`}
      onCancel={(event) => { event.preventDefault(); onDismiss(); }}
      onClick={(event) => { if (event.target === event.currentTarget) onDismiss(); }}
      onKeyDown={(event) => {
        // A menu key must not also invoke the workspace keyboard shortcut.
        event.stopPropagation();
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=menuitem]"));
        const current = items.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === "Home" || current === -1 ? 0
          : event.key === "End" ? items.length - 1
          : (current + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
        items[next]?.focus();
      }}>
      <div role="menu" className="timeline-annotation-menu-items" aria-label="Annotation actions">
        {actions.map((action) => (
          <Button key={action.label} role="menuitem" variant="ghost" size="sm"
            aria-disabled={!!action.unavailable} title={action.unavailable}
            onClick={() => {
              if (action.unavailable) return;
              onDismiss();
              action.run();
            }}>
            <span>{action.label}</span>
            {action.shortcut ? <kbd>{action.shortcut}</kbd> : null}
          </Button>
        ))}
        <Button role="menuitem" variant="ghost" size="sm" onClick={onDismiss}>Close</Button>
      </div>
    </dialog>
  );
}
