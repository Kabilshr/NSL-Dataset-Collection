import { AppProvider, useApp, type View } from "./state/AppProvider";
import { Banner } from "./components/Banner";
import { SetupScreen } from "./screens/SetupScreen";
import { SessionScreen } from "./screens/SessionScreen";
import { ReviewScreen } from "./screens/ReviewScreen";
import { ExportsScreen } from "./screens/ExportsScreen";
import { DashboardScreen } from "./screens/DashboardScreen";

const NAV: Array<{ id: View; label: string }> = [
  { id: "setup", label: "Setup" },
  { id: "session", label: "Session" },
  { id: "review", label: "Review" },
  { id: "exports", label: "Exports" },
  { id: "dashboard", label: "Dashboard" },
];

function Shell() {
  const {
    view,
    setView,
    health,
    healthError,
    loading,
    loadError,
    toasts,
    dismissToast,
    recordingActive,
    notify,
    refreshHealth,
  } = useApp();

  const healthTone = healthError
    ? "bad"
    : !health
      ? "neutral"
      : Boolean(health.storage && health.storage.writable && !health.storage.lowSpace && health.ok)
        ? "good"
        : "warn";
  const healthLabel = healthError
    ? "Service offline"
    : !health
      ? "Connecting…"
      : health.storage?.lowSpace
        ? "Low storage"
        : health.ok
          ? "Service online"
          : "Unhealthy";

  function navigate(next: View) {
    if (recordingActive && next !== "session") {
      notify("Finish the current recording before leaving the session screen.", "error");
      return;
    }
    setView(next);
  }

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
            <strong>Dataset Collection</strong>
            <span className="hint">Local capture · no audio · consent required</span>
          </span>
        </div>
        <div className="header-right">
          <span className={`health-pill health-${healthTone}`} title={healthError ?? undefined}>
            <span className="health-dot" aria-hidden="true" />
            {healthLabel}
          </span>
          <span className="hint">{loading && !health ? "Connecting to 127.0.0.1:8787…" : "Loopback only"}</span>
        </div>
      </header>

      <nav className="app-nav" aria-label="Primary">
        {NAV.map((item) => {
          const blocked = recordingActive && item.id !== "session";
          return (
            <button
              key={item.id}
              type="button"
              className={`nav-button${view === item.id ? " active" : ""}`}
              aria-current={view === item.id ? "page" : undefined}
              aria-disabled={blocked || undefined}
              onClick={() => navigate(item.id)}
            >
              {item.label}
            </button>
          );
        })}
        {recordingActive ? <span className="recording-flag">Recording in progress</span> : null}
      </nav>

      <main id="main" className="app-main">
        {healthError ? (
          <Banner
            tone="error"
            title="Collector service unreachable"
            action={
              <button type="button" className="button small" onClick={() => void refreshHealth()}>
                Retry
              </button>
            }
          >
            {healthError}. The UI cannot start or save sessions until http://127.0.0.1:8787 responds.
          </Banner>
        ) : null}
        {loadError && !healthError ? (
          <Banner tone="warn" title="Some data failed to load">
            {loadError}
          </Banner>
        ) : null}

        {view === "setup" ? <SetupScreen /> : null}
        {view === "session" ? <SessionScreen /> : null}
        {view === "review" ? <ReviewScreen /> : null}
        {view === "exports" ? <ExportsScreen /> : null}
        {view === "dashboard" ? <DashboardScreen /> : null}
      </main>

      <div className="toasts" aria-live="polite" aria-atomic="false">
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
