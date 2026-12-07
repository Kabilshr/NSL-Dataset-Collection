import { useEffect, useState } from "react";
import type { Consent, ConsentInput, Participant, Session, SessionState } from "@nsl/contracts";
import { errorMessage } from "../api/client";
import { formatDateTime, formatDuration } from "../lib/format";
import { useApp } from "../state/AppProvider";

export function SessionsScreen({ onOpenVolunteer }: { onOpenVolunteer: (sessionId: string) => void }) {
  const { api, participants, sessions, notify, refreshAdmin, refreshSessions } = useApp();

  useEffect(() => {
    void refreshSessions();
  }, [refreshSessions]);
  const [newCode, setNewCode] = useState("");
  const [consentFor, setConsentFor] = useState<Participant | null>(null);
  const [scopes, setScopes] = useState({ training: true, retention: true, sharing: false });
  const [consentVersion, setConsentVersion] = useState("v1");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function createParticipant() {
    setBusy(true);
    setError(null);
    try {
      await api.createParticipant(newCode.trim() ? { code: newCode.trim() } : {});
      setNewCode("");
      await refreshAdmin();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function recordConsent(participant: Participant) {
    const input: ConsentInput = {
      version: consentVersion.trim() || "v1",
      scopeTraining: scopes.training,
      scopeRetention: scopes.retention,
      scopeSharing: scopes.sharing,
    };
    setBusy(true);
    setError(null);
    try {
      await api.createConsent(participant.id, input);
      setConsentFor(null);
      await refreshAdmin();
      notify("Consent recorded", "success");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(consent: Consent, participantId: string) {
    const reason = window.prompt("Reason for revoking consent") ?? "";
    if (!reason) return;
    setBusy(true);
    try {
      await api.revokeConsent(consent.id, reason);
      await refreshAdmin();
      notify("Consent revoked", "success");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
    void participantId;
  }

  return (
    <div className="stack">
      {error ? (
        <div className="banner banner-error" role="alert">
          <span>{error}</span>
        </div>
      ) : null}

      <div className="card">
        <h2>Participants &amp; consent</h2>
        <p className="hint">Pseudonymous codes only. Training consent is required before any recording.</p>
        {participants.length === 0 ? (
          <p className="empty">No participants yet</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Code</th>
                <th>Consent</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {participants.map((participant) => {
                const consent = participant.activeConsent;
                const active = consent && !consent.revokedAtMs && consent.scopeTraining;
                return (
                  <tr key={participant.id}>
                    <td>{participant.code}</td>
                    <td>
                      {active ? (
                        <span className="badge badge-good">
                          {consent!.version.startsWith("v") ? consent!.version : `v${consent!.version}`} · training{consent!.scopeRetention ? " + retention" : ""}
                          {consent!.scopeSharing ? " + sharing" : ""}
                        </span>
                      ) : consent ? (
                        <span className="badge badge-bad">revoked / insufficient</span>
                      ) : (
                        <span className="badge badge-warn">none</span>
                      )}
                    </td>
                    <td className="row space-between">
                      {active && consent ? (
                        <button type="button" className="button small" onClick={() => void revoke(consent, participant.id)}>
                          Revoke
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="button small primary"
                        onClick={() => {
                          setConsentFor(participant);
                          setConsentVersion(consent ? `v${(consent.version.match(/\d+/)?.[0] ?? "0")}` === consent.version ? consent.version : "v2" : "v1");
                        }}
                      >
                        {active ? "New version" : "Record consent"}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        <div className="row" style={{ marginTop: 12 }}>
          <input
            type="text"
            placeholder="Participant code (optional)"
            value={newCode}
            onChange={(event) => setNewCode(event.target.value)}
            aria-label="New participant code"
          />
          <button type="button" className="button" disabled={busy} onClick={() => void createParticipant()}>
            Add participant
          </button>
        </div>
      </div>

      {consentFor ? (
        <div className="card" role="dialog" aria-label="Record consent">
          <h2>Consent for {consentFor.code}</h2>
          <div className="row wrap" style={{ margin: "12px 0" }}>
            {(
              [
                ["training", "Training use"],
                ["retention", "Retention"],
                ["sharing", "Sharing"],
              ] as const
            ).map(([key, label]) => (
              <label key={key} className="row" style={{ gap: 6 }}>
                <input
                  type="checkbox"
                  checked={scopes[key]}
                  onChange={(event) => setScopes((current) => ({ ...current, [key]: event.target.checked }))}
                />
                {label}
              </label>
            ))}
            <input
              type="text"
              value={consentVersion}
              onChange={(event) => setConsentVersion(event.target.value)}
              aria-label="Consent version"
              style={{ width: 90 }}
            />
          </div>
          <div className="row">
            <button type="button" className="button primary" disabled={busy || !scopes.training} onClick={() => void recordConsent(consentFor)}>
              Save consent
            </button>
            <button type="button" className="button" onClick={() => setConsentFor(null)}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      <div className="card">
        <h2 style={{ marginBottom: 12 }}>Sessions</h2>
        {sessions.length === 0 ? (
          <p className="empty">No sessions yet — start one from the Dashboard</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Participant</th>
                <th>State</th>
                <th>Reps</th>
                <th>Started</th>
                <th>Duration</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {sessions.map((session) => (
                <SessionRow key={session.id} session={session} onOpenVolunteer={onOpenVolunteer} />
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

function SessionRow({ session, onOpenVolunteer }: { session: Session; onOpenVolunteer: (sessionId: string) => void }) {
  const { api, notify, setReviewSessionId, setView, refreshAdmin } = useApp();
  const resumable = session.state === "draft" || session.state === "recording" || session.state === "paused" || session.state === "interrupted";
  return (
    <tr>
      <td>{session.participantCode ?? session.participantId.slice(0, 8)}</td>
      <td>{session.state}</td>
      <td>{session.targetRepetitions}</td>
      <td>{session.startedAtMs ? formatDateTime(session.startedAtMs) : "—"}</td>
      <td>{session.startedAtMs && session.endedAtMs ? formatDuration(session.endedAtMs - session.startedAtMs) : "—"}</td>
      <td className="row space-between">
        {resumable ? (
          <button type="button" className="button small primary" onClick={() => onOpenVolunteer(session.id)}>
            {session.state === "draft" ? "Open" : "Resume"}
          </button>
        ) : null}
        {["recording", "paused", "interrupted", "finalizing"].includes(session.state) ? (
          <button
            type="button"
            className="button small"
            onClick={() =>
              void api
                .finishSession(session.id)
                .then(() => refreshAdmin())
                .catch((error) => notify(errorMessage(error), "error"))
            }
          >
            Finalize
          </button>
        ) : null}
        {["completed", "failed", "finalizing"].includes(session.state) ? (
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
  );
}
