import { Banner } from "../components/Banner";
import { StatusBadge } from "../components/StatusBadge";
import { formatBytes, percent } from "../lib/format";
import { SAMPLE_STATE_LABELS, SAMPLE_STATE_ORDER, SESSION_STATE_LABELS, stateTone } from "../lib/labels";
import { useApp } from "../state/AppProvider";

function sum(values: Record<string, number> | undefined): number {
  if (!values) return 0;
  return Object.values(values).reduce((total, value) => total + (Number.isFinite(value) ? value : 0), 0);
}

export function DashboardScreen() {
  const { stats, health, healthError, loading, refreshStats, refreshHealth, setView } = useApp();

  const totalSessions = sum(stats?.sessions);
  const totalSamples = sum(stats?.samples);
  const reviewed = stats?.samples?.["reviewed"] ?? 0;
  const excluded = (stats?.samples?.["invalid"] ?? 0) + (stats?.samples?.["skipped"] ?? 0);
  const labelTotal = stats?.labels?.total ?? 0;
  const labelCoverage = stats?.labels?.withReviewedRepetitions ?? 0;
  const storageUsed = stats?.storage?.usedBytes ?? 0;
  const storageFree = stats?.storage?.freeBytes ?? health?.storage?.freeBytes ?? 0;
  const storageTotal = storageUsed + storageFree;

  return (
    <div className="stack">
      <header className="page-header">
        <div>
          <h1>Dashboard</h1>
          <p className="hint">Collection progress, label coverage and local resource health.</p>
        </div>
        <div className="row gap">
          <button
            type="button"
            className="button"
            onClick={() => {
              void refreshStats();
              void refreshHealth();
            }}
            disabled={loading}
          >
            Refresh
          </button>
          <button type="button" className="button primary" onClick={() => setView("setup")}>
            New session setup
          </button>
        </div>
      </header>

      {healthError ? (
        <Banner
          tone="error"
          title="Collector service unavailable"
          action={
            <button type="button" className="button small" onClick={() => void refreshHealth()}>
              Retry
            </button>
          }
        >
          {healthError}
        </Banner>
      ) : null}

      {!stats ? (
        <Banner tone="info" title="No statistics yet">
          Start the local service and record a session to populate the dashboard.
        </Banner>
      ) : null}

      <div className="stat-grid">
        <StatCard label="Participants" value={stats?.participants ?? 0} hint="Pseudonymous signer IDs" />
        <StatCard label="Sessions" value={totalSessions} hint="All states" />
        <StatCard label="Samples" value={totalSamples} hint={`${reviewed} reviewed · ${excluded} skipped/invalid`} />
        <StatCard
          label="Label coverage"
          value={`${labelCoverage}/${labelTotal}`}
          hint={`${percent(labelCoverage, labelTotal)} of labels have reviewed repetitions`}
        />
      </div>

      <div className="grid two">
        <section className="card">
          <header className="card-header">
            <h2>Sessions by state</h2>
          </header>
          <ul className="distribution">
            {Object.keys(SESSION_STATE_LABELS).map((state) => {
              const count = stats?.sessions?.[state] ?? 0;
              return (
                <li key={state}>
                  <StatusBadge label={SESSION_STATE_LABELS[state as keyof typeof SESSION_STATE_LABELS]} tone={stateTone(state)} />
                  <span className="distribution-value">{count}</span>
                  <div className="progress slim" aria-hidden="true">
                    <span style={{ width: `${totalSessions ? (count / totalSessions) * 100 : 0}%` }} />
                  </div>
                </li>
              );
            })}
          </ul>
        </section>

        <section className="card">
          <header className="card-header">
            <h2>Samples by state</h2>
          </header>
          <ul className="distribution">
            {SAMPLE_STATE_ORDER.map((state) => {
              const count = stats?.samples?.[state] ?? 0;
              return (
                <li key={state}>
                  <StatusBadge label={SAMPLE_STATE_LABELS[state]} tone={stateTone(state)} />
                  <span className="distribution-value">{count}</span>
                  <div className="progress slim" aria-hidden="true">
                    <span style={{ width: `${totalSamples ? (count / totalSamples) * 100 : 0}%` }} />
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      </div>

      <div className="grid two">
        <section className="card">
          <header className="card-header">
            <h2>Storage</h2>
            <p className="hint">Recording is blocked below the free-space threshold.</p>
          </header>
          <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={storageTotal || 1} aria-valuenow={storageUsed}>
            <span style={{ width: `${storageTotal ? (storageUsed / storageTotal) * 100 : 0}%` }} />
          </div>
          <dl className="facts">
            <div>
              <dt>Used</dt>
              <dd>{formatBytes(storageUsed)}</dd>
            </div>
            <div>
              <dt>Free</dt>
              <dd>{formatBytes(storageFree)}</dd>
            </div>
            <div>
              <dt>Writable</dt>
              <dd>{health?.storage ? (health.storage.writable ? "Yes" : "No") : "Unknown"}</dd>
            </div>
            <div>
              <dt>Low space</dt>
              <dd>{health?.storage ? (health.storage.lowSpace ? "Yes" : "No") : "Unknown"}</dd>
            </div>
            <div>
              <dt>Data directory</dt>
              <dd className="mono ellipsis">{health?.dataDir ?? "—"}</dd>
            </div>
          </dl>
        </section>

        <section className="card">
          <header className="card-header">
            <h2>Processing readiness</h2>
            <p className="hint">Heavy processing is deferred; the UI remains usable without it.</p>
          </header>
          <ul className="check-list">
            <li>
              <span>Collector service</span>
              <StatusBadge label={health?.ok ? "Online" : health ? "Unhealthy" : "Unknown"} tone={health?.ok ? "good" : "bad"} />
            </li>
            <li>
              <span>FFmpeg</span>
              <StatusBadge
                label={health?.ffmpeg ? (health.ffmpeg.available ? health.ffmpeg.version ?? "Available" : "Unavailable") : "Unknown"}
                tone={health?.ffmpeg?.available ? "good" : health ? "warn" : "neutral"}
              />
            </li>
            <li>
              <span>MediaPipe worker</span>
              <StatusBadge
                label={health?.worker ? (health.worker.available ? health.worker.pythonVersion ?? "Available" : "Unavailable") : "Unknown"}
                tone={health?.worker?.available ? "good" : health ? "warn" : "neutral"}
              />
            </li>
            <li>
              <span>Worker note</span>
              <span className="hint">{health?.worker?.note ?? "—"}</span>
            </li>
          </ul>
          {health?.worker && !health.worker.available ? (
            <Banner tone="warn" title="Worker unavailable">
              Boundary proposals and feature extraction are deferred until the on-demand worker is available.
              Review can still correct timestamps manually.
            </Banner>
          ) : null}
        </section>
      </div>
    </div>
  );
}

function StatCard({ label, value, hint }: { label: string; value: string | number; hint: string }) {
  return (
    <div className="stat-card">
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}</span>
      <span className="hint">{hint}</span>
    </div>
  );
}
