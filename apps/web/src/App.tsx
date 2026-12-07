import { useEffect, useState } from "react";
import { AppProvider, useApp, type View } from "./state/AppProvider";
import { Banner } from "./components/Banner";
import { DashboardScreen } from "./screens/DashboardScreen";
import { ExportsScreen } from "./screens/ExportsScreen";
import { ReviewScreen } from "./screens/ReviewScreen";
import { SessionsScreen } from "./screens/SessionsScreen";
import { SettingsScreen } from "./screens/SettingsScreen";
import { VocabularyScreen } from "./screens/VocabularyScreen";
import { VolunteerApp } from "./volunteer/VolunteerApp";

const NAV: Array<{ id: View; label: string }> = [
  { id: "dashboard", label: "Dashboard" },
  { id: "vocabulary", label: "Vocabulary" },
  { id: "sessions", label: "Sessions" },
  { id: "review", label: "Review" },
  { id: "exports", label: "Exports" },
  { id: "settings", label: "Settings" },
];

function currentHash(): { volunteerSessionId: string | null; view: View } {
  const hash = window.location.hash.replace(/^#\/?/, "");
  const [part, id] = hash.split("/");
  if (part === "volunteer" && id) return { volunteerSessionId: id, view: "dashboard" };
  const known = NAV.find((item) => item.id === part);
  return { volunteerSessionId: null, view: known?.id ?? "dashboard" };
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

  if (route.volunteerSessionId) {
    return (
      <VolunteerApp
        sessionId={route.volunteerSessionId}
        onExit={() => {
          window.location.hash = "#/sessions";
          setRoute(currentHash());
        }}
      />
    );
  }
  return <AdminShell view={route.view} onOpenVolunteer={openVolunteer} />;
}

function AdminShell({ view, onOpenVolunteer }: { view: View; onOpenVolunteer: (sessionId: string) => void }) {
  const { setView, health, healthError, loading, loadError, toasts, dismissToast, refreshHealth, refreshAdmin } = useApp();

  const healthTone = healthError
    ? "bad"
    : !health
      ? "neutral"
      : health.ok && health.storage?.writable && !health.storage.lowSpace
        ? "good"
        : "warn";
  const healthLabel = healthError
    ? "Service offline"
    : !health
      ? "Connecting…"
      : health.storage?.lowSpace
        ? "Low storage"
        : health.ok
          ? "Ready"
          : "Unhealthy";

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
          <span className="brand-copy">
            <strong>Dataset Collector</strong>
            <span className="hint">Administrator · local only</span>
          </span>
        </div>
        <div className="row">
          <button type="button" className="button small" onClick={() => void refreshAdmin()}>
            Refresh
          </button>
          <span className={`health-pill health-${healthTone}`} title={healthError ?? undefined}>
            <span className="health-dot" aria-hidden="true" />
            {healthLabel}
          </span>
        </div>
      </header>

      <nav className="app-nav" aria-label="Primary">
        {NAV.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`nav-button${view === item.id ? " active" : ""}`}
            aria-current={view === item.id ? "page" : undefined}
            onClick={() => {
              setView(item.id);
              window.location.hash = `#/${item.id}`;
            }}
          >
            {item.label}
          </button>
        ))}
      </nav>

      <main id="main" className="app-main">
        {healthError ? (
          <Banner
            tone="error"
            title="Service unreachable"
            action={
              <button type="button" className="button small" onClick={() => void refreshHealth()}>
                Retry
              </button>
            }
          >
            {healthError}
          </Banner>
        ) : null}
        {loadError && !healthError && !loading ? <Banner tone="warn" title="Some data failed to load">{loadError}</Banner> : null}
        {loading && !health ? <p className="hint">Loading…</p> : null}

        {view === "dashboard" ? <DashboardScreen onOpenVolunteer={onOpenVolunteer} /> : null}
        {view === "vocabulary" ? <VocabularyScreen /> : null}
        {view === "sessions" ? <SessionsScreen onOpenVolunteer={onOpenVolunteer} /> : null}
        {view === "review" ? <ReviewScreen /> : null}
        {view === "exports" ? <ExportsScreen /> : null}
        {view === "settings" ? <SettingsScreen /> : null}
      </main>

      <div className="toasts" aria-live="polite">
        {toasts.map((toast) => (
          <div key={toast.id} className={`toast toast-${toast.tone}`} role={toast.tone === "error" ? "alert" : "status"}>
            <span>{toast.message}</span>
            <button type="button" className="toast-close" onClick={() => dismissToast(toast.id)} aria-label="Dismiss">
              ×
            </button>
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
