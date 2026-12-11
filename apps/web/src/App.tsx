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

const NAV: Array<{ id: View; label: string }> = [
  { id: "collect", label: "Collect" },
  { id: "vocabulary", label: "Vocabulary" },
  { id: "recordings", label: "Recordings" },
  { id: "review", label: "Review" },
  { id: "explorer", label: "Explorer" },
  { id: "exports", label: "Exports" },
  { id: "settings", label: "Settings" },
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
    view: known?.id ?? "collect",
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

  return (
    <div className="app">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="app-header">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            NSL
          </span>
          <strong>Dataset Collector</strong>
        </div>
        {storageProblem ? (
          <span className="hint" role="status">
            {storageProblem}
          </span>
        ) : null}
      </header>

      <nav className="app-nav" aria-label="Primary">
        {NAV.map((item) => (
          <Button
            key={item.id}
            type="button"
            size="sm"
            variant="ghost"
            className={`nav-button${view === item.id ? " active" : ""}`}
            aria-current={view === item.id ? "page" : undefined}
            onClick={() => {
              setView(item.id);
              window.location.hash = `#/${item.id}`;
            }}
          >
            {item.label}
          </Button>
        ))}
      </nav>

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
