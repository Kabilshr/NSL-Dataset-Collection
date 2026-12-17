import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { MoreHorizontal } from "lucide-react";
import { Button } from "../components/ui/button";

export interface ActionMenuItem {
  id: string;
  label: string;
  hint?: string;
  disabled?: boolean;
  danger?: boolean;
  separated?: boolean;
  onSelect(): void;
}

export interface ActionMenuProps {
  /** Accessible name for the trigger and menu, e.g. "Set actions". */
  label: string;
  items: readonly ActionMenuItem[];
  className?: string;
}

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

/**
 * Zero-dependency accessible menu button. Supports click/Enter/Space opening,
 * Arrow keys/Home/End roving focus, Escape/outside dismissal and focus return
 * to the trigger. Rendered in a fixed portal so table scroll containers never
 * clip it.
 */
export function ActionMenu({ label, items, className }: ActionMenuProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const close = useCallback((restoreFocus = true) => {
    setOpen(false);
    if (restoreFocus && triggerRef.current?.isConnected) triggerRef.current.focus();
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    const trigger = triggerRef.current;
    if (!menu || !trigger || typeof window === "undefined") return;

    const position = () => {
      const triggerRect = trigger.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      const maxLeft = Math.max(8, window.innerWidth - menuRect.width - 8);
      const left = Math.max(8, Math.min(triggerRect.right - menuRect.width, maxLeft));
      const below = triggerRect.bottom + 4;
      const top =
        below + menuRect.height <= window.innerHeight - 8
          ? below
          : Math.max(8, triggerRect.top - menuRect.height - 4);
      menu.style.left = `${left}px`;
      menu.style.top = `${top}px`;
    };
    position();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);

    const firstItem = menu.querySelector<HTMLElement>("[role=menuitem]");
    firstItem?.focus();

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (menu.contains(target) || trigger.contains(target))) return;
      // Outside interaction owns focus; dismiss without pulling it back to the trigger.
      setOpen(false);
    };
    const onDocumentKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      close(true);
    };
    // No deferred focus timers exist here; Escape/selection restore focus
    // synchronously through close(), and outside pointer dismissal leaves
    // focus with the newly targeted control.
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onDocumentKeyDown);
    return () => {
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onDocumentKeyDown);
    };
  }, [open, close]);

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // Menu keys must not invoke surrounding workspace shortcuts or row handlers.
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      close(true);
      return;
    }
    if (event.key === "Tab") {
      close(false);
      return;
    }
    const menuItems = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>("[role=menuitem]"),
    );
    if (menuItems.length === 0) return;
    const currentIndex = menuItems.indexOf(document.activeElement as HTMLElement);
    let nextIndex: number | null = null;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % menuItems.length;
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      nextIndex =
        currentIndex < 0 ? menuItems.length - 1 : (currentIndex - 1 + menuItems.length) % menuItems.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = menuItems.length - 1;
    }
    if (nextIndex !== null) {
      event.preventDefault();
      menuItems[nextIndex]?.focus();
    }
  };

  return (
    <>
      <Button
        ref={triggerRef}
        type="button"
        variant="ghost"
        size="icon"
        className={className ? `vocab-menu-trigger ${className}` : "vocab-menu-trigger"}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(event) => {
          event.stopPropagation();
          setOpen((current) => !current);
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setOpen(true);
          } else if (event.key === "Escape" && open) {
            event.preventDefault();
            close(true);
          }
        }}
      >
        <MoreHorizontal size={16} aria-hidden="true" />
      </Button>
      {open && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={menuRef}
              className="vocab-menu"
              role="menu"
              aria-label={label}
              onKeyDown={handleMenuKeyDown}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => event.stopPropagation()}
            >
              <div className="vocab-menu-items">
                {items.map((item, index) => (
                  <Fragment key={item.id}>
                    {item.separated && index > 0 ? (
                      <div className="vocab-menu-separator" role="separator" />
                    ) : null}
                    <Button
                      type="button"
                      role="menuitem"
                      variant="ghost"
                      size="sm"
                      tabIndex={-1}
                      className={`vocab-menu-item${item.danger ? " vocab-menu-item-danger" : ""}`}
                      aria-disabled={item.disabled ? "true" : undefined}
                      data-unavailable={item.disabled ? "true" : undefined}
                      onClick={() => {
                        if (item.disabled) return;
                        close(true);
                        item.onSelect();
                      }}
                    >
                      <span className="vocab-menu-label">
                        <span>{item.label}</span>
                        {item.hint ? <span className="vocab-menu-hint">{item.hint}</span> : null}
                      </span>
                    </Button>
                  </Fragment>
                ))}
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
