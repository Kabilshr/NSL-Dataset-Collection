import { useCallback, useEffect, useState } from "react";
import type { Session } from "@nsl/contracts";
import { errorMessage } from "../api/client";
import { useApp } from "../state/AppProvider";
import { formatDateTime, formatDuration } from "../lib/format";

const ACTIVE_STATES = ["recording", "paused", "interrupted", "finalizing"];

export function RecordingsScreen({ onOpenVolunteer }: { onOpenVolunteer: (sessionId: string) => void }) {
  const { api, sessions, notify, setReviewSessionId, setView, refreshSessions, refreshStats } = useApp();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void refreshSessions();
  }, [refreshSessions]);

  const finalize = useCallback(
    async (session: Session) => {
      if (!window.confirm(`Finalize session for ${session.participantCode ?? session.participantId.slice(0, 8)}?`)) return;
      setBusy(true);
      try {
        await api.finishSession(session.id);
        await Promise.all([refreshSessions(), refreshStats()]);
      } catch (error) {
        notify(errorMessage(error), "error");
      } finally {
        setBusy(false);
      }
    },
    [api, notify, refreshSessions, refreshStats],
  );

  const active = sessions.filter((session) => ACTIVE_STATES.includes(session.state));
  const history = sessions.filter((session) => !ACTIVE_STATES.includes(session.state));

  return (
    <div className="stack">
      <h1>Recordings</h1>

      {active.length > 0 ? (
        <section>
          <h2 style={{ margin: "0 0 8px" }}>In progress</h2>
          <table>
            <thead>
              <tr>
                <th>Participant</th>
                <th>State</th>
                <th>Started</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {active.map((session) => (
                <tr key={session.id}>
                  <td>
                    <span className="mono">{session.participantCode ?? session.participantId.slice(0, 8)}</span>
                  </td>
                  <td>{session.state === "completed" ? "Completed" : session.state === "failed" ? "Capture failed" : session.state}</td>
                  <td>{session.startedAtMs ? formatDateTime(session.startedAtMs) : "—"}</td>
                  <td className="row space-between">
                    <button type="button" className="button small primary" onClick={() => onOpenVolunteer(session.id)}>
                      Resume
                    </button>
                    <button type="button" className="button small" onClick={() => void finalize(session)} disabled={busy}>
                      Finalize
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : (
        <p className="hint">No recordings in progress.</p>
      )}

      <section>
        <h2 style={{ margin: "0 0 8px" }}>History</h2>
        {history.length === 0 ? (
          <p className="empty">No finished recordings yet</p>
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
              {history.map((session) => (
                <tr key={session.id}>
                  <td>
                    <span className="mono">{session.participantCode ?? session.participantId.slice(0, 8)}</span>
                  </td>
                  <td>{session.state === "completed" ? "Completed" : session.state === "failed" ? "Capture failed" : session.state}</td>
                  <td>{session.startedAtMs ? formatDateTime(session.startedAtMs) : "—"}</td>
                  <td>{session.durationMs ? formatDuration(session.durationMs) : "—"}</td>
                  <td className="row space-between">
                    {session.state === "failed" ? (
                      <span className="hint" title={session.failureReason ?? ""}>
                        {session.failureReason ? `${session.failureReason.split(":")[0]}` : "capture failed"}
                      </span>
                    ) : null}
                    {session.state === "failed" ? (
                      <button
                        type="button"
                        className="button small"
                        onClick={() => void api.reprocessSession(session.id).then(() => refreshSessions()).catch((error) => notify(errorMessage(error), "error"))}
                      >
                        Retry processing
                      </button>
                    ) : null}
                    {["completed", "failed", "finalizing"].includes(session.state) ? (
                      <button
                        type="button"
                        className="button small"
                        onClick={() => {
                          setReviewSessionId(session.id);
                          window.location.hash = `#/review/${session.id}`;
                          setView("review");
                        }}
                      >
                        Review
                      </button>
                    ) : null}
                    {session.state === "draft" ? (
                      <button type="button" className="button small primary" onClick={() => onOpenVolunteer(session.id)}>
                        Open
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
