import type { ReactNode } from "react";

export type BannerTone = "info" | "success" | "warn" | "error";

export interface BannerProps {
  tone?: BannerTone;
  title?: string;
  children: ReactNode;
  action?: ReactNode;
}

export function Banner({ tone = "info", title, children, action }: BannerProps) {
  return (
    <div
      className={`banner banner-${tone}`}
      role={tone === "error" ? "alert" : "status"}
      aria-live={tone === "error" ? "assertive" : "polite"}
    >
      <div className="banner-text">
        {title ? <strong className="banner-title">{title}</strong> : null}
        <div className="banner-body">{children}</div>
      </div>
      {action ? <div className="banner-action">{action}</div> : null}
    </div>
  );
}
