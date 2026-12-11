import type { ReactNode } from "react";

export function Breadcrumb({ children, label = "Breadcrumb" }: { children: ReactNode; label?: string }) {
  return (
    <nav className="ui-breadcrumb" aria-label={label}>
      {children}
    </nav>
  );
}

export function BreadcrumbSeparator() {
  return <span className="ui-breadcrumb-sep" aria-hidden="true">/</span>;
}
