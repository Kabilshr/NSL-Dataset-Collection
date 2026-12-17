import { Suspense, lazy, useEffect, useState } from "react";
import { AppProvider, useApp, type View } from "./state/AppProvider";
import { Banner } from "./components/Banner";
import { Toaster } from "./components/ui/toaster";
import { CollectScreen } from "./screens/CollectScreen";
import { VolunteerApp } from "./volunteer/VolunteerApp";
import { Button } from "./components/ui/button";

// Non-recording routes load on demand. The volunteer recording path stays eager
// so a session never waits on a chunk fetch.
const ExportsScreen = lazy(() => import("./screens/ExportsScreen").then((m) => ({ default: m.ExportsScreen })));
const ExplorerScreen = lazy(() => import("./screens/ExplorerScreen").then((m) => ({ default: m.ExplorerScreen })));
const RecordingsScreen = lazy(() => import("./screens/RecordingsScreen").then((m) => ({ default: m.RecordingsScreen })));
const ReviewEditor = lazy(() => import("./screens/ReviewEditor").then((m) => ({ default: m.ReviewEditor })));
const ReviewQueue = lazy(() => import("./screens/ReviewQueue").then((m) => ({ default: m.ReviewQueue })));
const SettingsScreen = lazy(() => import("./screens/SettingsScreen").then((m) => ({ default: m.SettingsScreen })));
const VocabularyScreen = lazy(() => import("./screens/VocabularyScreen").then((m) => ({ default: m.VocabularyScreen })));

function RouteFallback() {
  return <p className="hint" role="status">Loading…</p>;
}

const NAV: Array<{ id: View; label: string; glyph: string }> = [
  { id: "collect", label: "Collect", glyph: "＋" },
  { id: "recordings", label: "Recordings", glyph: "◷" },
  { id: "vocabulary", label: "Vocabulary", glyph: "文" },
  { id: "explorer", label: "Dataset", glyph: "▤" },
  { id: "exports", label: "Exports", glyph: "⇧" },
];

interface HashRoute {
  volunteerSessionId: string | null;
  view: View;
  reviewSessionId: string | null;
}

function currentHash(): HashRoute {
  const raw = window.location.hash.replace(/^#\/?/, "");
  const [hash = ""] = raw.split("?");
  const [part, id] = hash.split("/");
  if (part === "volunteer" && id) {
    return { volunteerSessionId: id, view: "collect", reviewSessionId: null };
  }
  const known = NAV.find((item) => item.id === part);
  return {
    volunteerSessionId: null,
    // Keep the historical queue URL useful without exposing Review as a
    // separate destination; review is entered from a recording.
    view: known?.id ?? (part === "review" ? "recordings" : part === "settings" ? "settings" : "collect"),
    reviewSessionId: part === "review" && id ? id : null,
  };
}

function openVolunteer(sessionId: string): void {
  window.location.hash = `#/volunteer/${sessionId}`;
}

export function Shell() {
  const [route, setRoute] = useState(currentHash);

  useEffect(() => {
    const onHashChange = () => setRoute(currentHash());
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const reviewMatch = route.reviewSessionId;
  if (reviewMatch) {
    return (
      <Suspense fallback={<RouteFallback />}>
        <ReviewEditor key={reviewMatch} sessionId={reviewMatch} onBack={() => { window.location.hash = "#/recordings"; setRoute(currentHash()); }} />
      </Suspense>
    );
  }

  if (route.volunteerSessionId) {
    return (
      <VolunteerApp
        sessionId={route.volunteerSessionId}
        onExit={() => {
          window.location.hash = "#/collect";
          setRoute(currentHash());
        }}
      />
    );
  }
  return <AdminShell view={route.view} onOpenVolunteer={openVolunteer} />;
}

function AdminShell({ view, onOpenVolunteer }: { view: View; onOpenVolunteer: (sessionId: string) => void }) {
  const { setView, health, healthError, loading, loadError, toasts, dismissToast, refreshHealth, refreshCollect } = useApp();

  const storageProblem =
    health && health.ok === false
      ? "Service unhealthy"
      : health?.storage && (!health.storage.writable || health.storage.lowSpace)
        ? !health.storage.writable
          ? "Storage read-only"
          : "Storage low"
        : null;

  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("nsl-sidebar-collapsed") === "true");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const changeView = (id: View) => {
    setView(id);
    window.location.hash = `#/${id}`;
    setDrawerOpen(false);
  };
  useEffect(() => {
    if (!drawerOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawerOpen]);

  return (
    <div className={`app${collapsed ? " sidebar-collapsed" : ""}${drawerOpen ? " drawer-open" : ""}`}>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <aside className="app-sidebar" aria-label="Application navigation">
        <div className="sidebar-brand">
          <span className="brand-mark" aria-hidden="true">NSL</span>
          <span className="brand-copy"><strong>NSL</strong><small>Dataset Collector</small></span>
          <button className="sidebar-collapse" type="button" aria-label={collapsed ? "Expand navigation" : "Collapse navigation"} aria-expanded={!collapsed} onClick={() => {
            const next = !collapsed;
            setCollapsed(next);
            localStorage.setItem("nsl-sidebar-collapsed", String(next));
          }}>{collapsed ? "›" : "‹"}</button>
        </div>
        <nav className="app-nav" aria-label="Primary">
          {NAV.filter((item) => item.id !== "settings").map((item) => (
            <button key={item.id} type="button" aria-label={item.label} title={collapsed ? item.label : undefined}
              className={`nav-button${view === item.id ? " active" : ""}`}
              aria-current={view === item.id ? "page" : undefined} onClick={() => changeView(item.id)}>
              <span className="nav-glyph" aria-hidden="true">{item.glyph}</span><span className="nav-label">{item.label}</span>
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <button type="button" aria-label="Settings" title={collapsed ? "Settings" : undefined} className={`nav-button${view === "settings" ? " active" : ""}`}
            aria-current={view === "settings" ? "page" : undefined} onClick={() => changeView("settings")}>
            <span className="nav-glyph" aria-hidden="true">⚙</span><span className="nav-label">Settings</span>
          </button>
        </div>
      </aside>
      {drawerOpen && <button className="drawer-scrim" type="button" aria-label="Close navigation" onClick={() => setDrawerOpen(false)} />}

      <div className="app-workspace">
        <header className="app-header">
          <button type="button" className="mobile-nav-toggle" aria-label={drawerOpen ? "Close navigation" : "Open navigation"} aria-expanded={drawerOpen} onClick={() => setDrawerOpen((open) => !open)}>☰</button>
          <span className="header-context">{NAV.find((item) => item.id === view)?.label ?? "Settings"}</span>
          {storageProblem && <span className="storage-indicator" role="status">{storageProblem}</span>}
        </header>
      <main id="main" className="app-main">
        {healthError ? (
          <Banner
            tone="error"
            title="Service unreachable"
            action={
              <Button type="button" size="sm" onClick={() => void refreshHealth()}>
                Retry
              </Button>
            }
          >
            {healthError}
          </Banner>
        ) : null}
        {loadError && !healthError && !loading ? <Banner tone="warn" title="Some data failed to load">{loadError}</Banner> : null}
        {loading && !health ? <p className="hint">Loading…</p> : null}

        <Suspense fallback={<RouteFallback />}>
          {view === "collect" ? <CollectScreen onOpenVolunteer={onOpenVolunteer} /> : null}
          {view === "vocabulary" ? <VocabularyScreen /> : null}
          {view === "recordings" ? <RecordingsScreen onOpenVolunteer={onOpenVolunteer} /> : null}
          {view === "review" ? <ReviewQueue /> : null}
          {view === "explorer" ? <ExplorerScreen /> : null}
          {view === "exports" ? <ExportsScreen /> : null}
          {view === "settings" ? <SettingsScreen /> : null}
        </Suspense>
      </main>
      </div>

      <div className="toasts" aria-live="polite">
        {toasts.map((toast) => (
          <div key={toast.id} className={`toast toast-${toast.tone}`} role={toast.tone === "error" ? "alert" : "status"}>
            <span>{toast.message}</span>
            <Button type="button" className="toast-close" onClick={() => dismissToast(toast.id)} aria-label="Dismiss">
              ×
            </Button>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function App() {
  return (
    <AppProvider>
      <Shell />
    </AppProvider>
  );
}
