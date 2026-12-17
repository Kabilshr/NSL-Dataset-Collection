import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import { AppProvider, useApp, type View } from "./state/AppProvider";
import { Banner } from "./components/Banner";
import { CollectScreen } from "./screens/CollectScreen";
import { VolunteerApp } from "./volunteer/VolunteerApp";
import { Button } from "./components/ui/button";
import { Clock3, Database, Languages, Menu, PanelLeftClose, PanelLeftOpen, Plus, Settings2, Upload, X } from "lucide-react";
import { AlertDialog, AlertDialogActions, AlertDialogCancel, AlertDialogConfirm, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from "./components/ui/alert-dialog";
import { hashForRoute, parseHashRoute, sameHashRoute, type HashRoute } from "./vocabulary/routes";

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

const NAV = [
  { id: "collect" as const, label: "Collect", Icon: Plus },
  { id: "recordings" as const, label: "Recordings", Icon: Clock3 },
  { id: "vocabulary" as const, label: "Vocabulary", Icon: Languages },
  { id: "explorer" as const, label: "Dataset", Icon: Database },
  { id: "exports" as const, label: "Exports", Icon: Upload },
];

export function showsHeaderContext(view: View): boolean {
  return view !== "vocabulary";
}

function openVolunteer(sessionId: string): void {
  window.location.hash = `#/volunteer/${encodeURIComponent(sessionId)}`;
}

type PendingNavigation = { kind: "view"; view: View } | { kind: "hash"; hash: string };

export function Shell() {
  const { setView } = useApp();
  const initialHash = typeof window !== "undefined" ? window.location.hash : "#/collect";
  const [route, setRoute] = useState<HashRoute>(() => parseHashRoute(initialHash));
  const routeRef = useRef(route);
  const lastHashRef = useRef(initialHash || "#/collect");
  const dirtyRef = useRef(false);
  const [pendingNavigation, setPendingNavigation] = useState<PendingNavigation | null>(null);

  const handleVocabularyDirty = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty;
  }, []);

  const requestView = useCallback((view: View) => {
    if (dirtyRef.current) {
      setPendingNavigation({ kind: "view", view });
      return;
    }
    setView(view);
    if (typeof window !== "undefined") window.location.hash = `#/${view}`;
  }, [setView]);

  const requestHash = useCallback((hash: string) => {
    if (dirtyRef.current) {
      setPendingNavigation({ kind: "hash", hash });
      return;
    }
    if (typeof window !== "undefined") window.location.hash = hash;
  }, []);

  const confirmPendingNavigation = useCallback(() => {
    const pending = pendingNavigation;
    setPendingNavigation(null);
    if (!pending) return;
    dirtyRef.current = false;
    if (pending.kind === "view") {
      setView(pending.view);
      window.location.hash = `#/${pending.view}`;
    } else {
      window.location.hash = pending.hash;
    }
  }, [pendingNavigation, setView]);

  useEffect(() => {
    const onHashChange = () => {
      const next = parseHashRoute(window.location.hash);
      if (dirtyRef.current && !sameHashRoute(next, routeRef.current)) {
        // Keep the URL on the editor while the discard confirmation is open.
        window.history.replaceState(
          null,
          "",
          `${window.location.pathname}${window.location.search}${lastHashRef.current}`,
        );
        setPendingNavigation({ kind: "hash", hash: hashForRoute(next) });
        return;
      }
      routeRef.current = next;
      lastHashRef.current = window.location.hash || "#/collect";
      setRoute(next);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  if (route.reviewSessionId) {
    return (
      <Suspense fallback={<RouteFallback />}>
        <ReviewEditor key={route.reviewSessionId} sessionId={route.reviewSessionId} onBack={() => { window.location.hash = "#/recordings"; setRoute(parseHashRoute("#/recordings")); }} />
      </Suspense>
    );
  }

  if (route.volunteerSessionId) {
    return (
      <VolunteerApp
        sessionId={route.volunteerSessionId}
        onExit={() => {
          window.location.hash = "#/collect";
          setRoute(parseHashRoute("#/collect"));
        }}
      />
    );
  }
  return (
    <>
      <AdminShell
        view={route.view}
        vocabularySetId={route.vocabularySetId}
        onOpenVolunteer={openVolunteer}
        onRequestView={requestView}
        onNavigateHash={requestHash}
        onVocabularyDirty={handleVocabularyDirty}
      />
      <AlertDialog
        open={pendingNavigation !== null}
        onOpenChange={(open) => {
          if (!open) setPendingNavigation(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogTitle>Discard unsaved changes?</AlertDialogTitle>
          <AlertDialogDescription>
            This vocabulary set has unsaved edits. Leaving will discard them; saved versions are
            unchanged.
          </AlertDialogDescription>
          <AlertDialogActions>
            <AlertDialogCancel>Stay</AlertDialogCancel>
            <AlertDialogConfirm onClick={confirmPendingNavigation}>
              Discard changes
            </AlertDialogConfirm>
          </AlertDialogActions>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function AdminShell({
  view,
  vocabularySetId,
  onOpenVolunteer,
  onRequestView,
  onNavigateHash,
  onVocabularyDirty,
}: {
  view: View;
  vocabularySetId: string | null;
  onOpenVolunteer: (sessionId: string) => void;
  onRequestView: (view: View) => void;
  onNavigateHash: (hash: string) => void;
  onVocabularyDirty: (dirty: boolean) => void;
}) {
  const { health, healthError, loading, loadError, toasts, dismissToast, refreshHealth } = useApp();

  const storageProblem =
    health && health.ok === false
      ? "Service unhealthy"
      : health?.storage && (!health.storage.writable || health.storage.lowSpace)
        ? !health.storage.writable
          ? "Storage read-only"
          : "Storage low"
        : null;

  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem("nsl-sidebar-collapsed") === "true"; }
    catch { return false; }
  });
  const [drawerOpen, setDrawerOpen] = useState(false);
  const changeView = (id: View) => {
    setDrawerOpen(false);
    onRequestView(id);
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
            try { localStorage.setItem("nsl-sidebar-collapsed", String(next)); } catch { /* preference remains in memory */ }
          }}>{collapsed ? <PanelLeftOpen size={16} aria-hidden="true" /> : <PanelLeftClose size={16} aria-hidden="true" />}</button>
        </div>
        <nav className="app-nav" aria-label="Primary">
          {NAV.map((item) => (
            <button key={item.id} type="button" aria-label={item.label} title={collapsed ? item.label : undefined}
              className={`nav-button${view === item.id ? " active" : ""}`}
              aria-current={view === item.id ? "page" : undefined} onClick={() => changeView(item.id)}>
              <span className="nav-glyph" aria-hidden="true"><item.Icon size={16} /></span><span className="nav-label">{item.label}</span>
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <button type="button" aria-label="Settings" title={collapsed ? "Settings" : undefined} className={`nav-button${view === "settings" ? " active" : ""}`}
            aria-current={view === "settings" ? "page" : undefined} onClick={() => changeView("settings")}>
            <span className="nav-glyph" aria-hidden="true"><Settings2 size={16} /></span><span className="nav-label">Settings</span>
          </button>
        </div>
      </aside>
      {drawerOpen && <button className="drawer-scrim" type="button" aria-label="Close navigation" onClick={() => setDrawerOpen(false)} />}

      <div className="app-workspace">
        <header className="app-header">
          <button type="button" className="mobile-nav-toggle" aria-label={drawerOpen ? "Close navigation" : "Open navigation"} aria-expanded={drawerOpen} onClick={() => setDrawerOpen((open) => !open)}>{drawerOpen ? <X size={18} /> : <Menu size={18} />}</button>
          {showsHeaderContext(view) ? (
            <span className="header-context">{NAV.find((item) => item.id === view)?.label ?? "Settings"}</span>
          ) : null}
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
          {view === "vocabulary" ? (
            <VocabularyScreen
              setId={vocabularySetId}
              onNavigate={onNavigateHash}
              onDirtyChange={onVocabularyDirty}
            />
          ) : null}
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
