import { useEffect, useState } from "react";
import type { Session, SessionState } from "@nsl/contracts";
import { useApp } from "../state/AppProvider";
import { formatDateTime, formatDuration } from "../lib/format";
import { errorMessage } from "../api/client";

const STATE_TONE: Record<string, string> = {
  draft: "badge",
  recording: "badge badge-warn",
  paused: "badge badge-warn",
  finalizing: "badge",
  completed: "badge badge-good",
  interrupted: "badge badge-bad",
  failed: "badge badge-bad",
};

export function DashboardScreen({ onOpenVolunteer }: { onOpenVolunteer: (sessionId: string) => void }) {
  const { stats, participants, sessions, api, notify, setReviewSessionId, setView, refreshStats, refreshSessions } = useApp();

  useEffect(() => {
    void refreshSessions();
  }, [refreshSessions]);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);

  async function startSession() {
    if (starting) return;
    setStarting(true);
    setStartError(null);
    try {
      const [health, settings, imports] = await Promise.all([api.getHealth(), api.getSettings(), api.listVocabularyImports()]);
      const participant = participants.find(
        (candidate) => candidate.activeConsent && !candidate.activeConsent.revokedAtMs && candidate.activeConsent.scopeTraining,
      );
      if (!participant) throw new Error("No participant with active training consent. Open Sessions to add one.");
      const latestImport = [...imports.imports].sort((a, b) => b.createdAtMs - a.createdAtMs)[0];
      if (!latestImport) throw new Error("No vocabulary import yet. Open Vocabulary to import a CSV/XLSX.");
      if (!health.storage?.writable || health.storage.lowSpace) {
        throw new Error("Storage is not ready. Check Settings → volumes.");
      }
      const session = await api.createSession({
        participantId: participant.id,
        vocabularyImportId: latestImport.id,
        targetRepetitions: settings.targetRepetitions,
        volumeId: settings.defaultVolumeId,
      });
      await refreshStats();
      onOpenVolunteer(session.id);
    } catch (error) {
      setStartError(errorMessage(error));
      notify(errorMessage(error), "error");
    } finally {
      setStarting(false);
    }
  }

  const samples = stats?.samples ?? {};
  const awaiting = (samples.pending ?? 0) + (samples.provisional ?? 0) + (samples.proposed ?? 0);
  const approved = samples.reviewed ?? 0;
  const totalLabels = stats?.labels?.total ?? 0;
  const withReviewed = stats?.labels?.withReviewedRepetitions ?? 0;
  const labelProgress = totalLabels > 0 ? Math.min(100, Math.round((withReviewed / totalLabels) * 100)) : 0;
  const recent: Session[] = sessions.slice(0, 6);

  return (
    <div className="stack">
      <div className="row space-between">
        <h1>Collection</h1>
        <button type="button" className="button primary" onClick={() => void startSession()} disabled={starting}>
          {starting ? "Creating session…" : "Start collection session"}
        </button>
      </div>
      {startError ? (
        <div className="banner banner-error" role="alert">
          <span>{startError}</span>
        </div>
      ) : null}
      <>
          <div className="stats">
            <div className="stat">
              <div className="stat-value">{totalLabels}</div>
              <div className="stat-label">Vocabulary labels</div>
            </div>
            <div className="stat">
              <div className="stat-value">{sessions.filter((s) => s.state === "completed").length}</div>
              <div className="stat-label">Completed recordings</div>
            </div>
            <div className="stat">
              <div className="stat-value">{awaiting}</div>
              <div className="stat-label">Awaiting review</div>
            </div>
            <div className="stat">
              <div className="stat-value">{approved}</div>
              <div className="stat-label">Approved samples</div>
            </div>
          </div>

          <div className="card">
            <div className="row space-between">
              <h2>Label coverage</h2>
              <span className="hint">{withReviewed}/{totalLabels} labels approved</span>
            </div>
            <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={labelProgress} aria-label="Label coverage">
              <span style={{ width: `${labelProgress}%` }} />
            </div>
          </div>

          <div className="card">
            <h2 style={{ marginBottom: 12 }}>Recent sessions</h2>
            {recent.length === 0 ? (
              <p className="empty">No sessions yet</p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Participant</th>
                    <th>State</th>
                    <th>Started</th>
                    <th>Duration</th>
                    <th aria-label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {recent.map((session) => (
                    <tr key={session.id}>
                      <td>{session.participantCode ?? session.participantId.slice(0, 8)}</td>
                      <td>
                        <span className={STATE_TONE[session.state] ?? "badge"}>{session.state}</span>
                      </td>
                      <td>{session.startedAtMs ? formatDateTime(session.startedAtMs) : "—"}</td>
                      <td>{session.startedAtMs && session.endedAtMs ? formatDuration(session.endedAtMs - session.startedAtMs) : "—"}</td>
                      <td className="row space-between">
                        {session.state === "recording" || session.state === "paused" || session.state === "interrupted" ? (
                          <button type="button" className="button small" onClick={() => onOpenVolunteer(session.id)}>
                            Resume
                          </button>
                        ) : null}
                        {session.state === "draft" ? (
                          <button type="button" className="button small primary" onClick={() => onOpenVolunteer(session.id)}>
                            Open
                          </button>
                        ) : null}
                        {session.state === "completed" || session.state === "finalizing" || session.state === "failed" ? (
                          <button
                            type="button"
                            className="button small"
                            onClick={() => {
                              setReviewSessionId(session.id);
                              setView("review");
                            }}
                          >
                            Review
                          </button>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
      </>
    </div>
  );
}
