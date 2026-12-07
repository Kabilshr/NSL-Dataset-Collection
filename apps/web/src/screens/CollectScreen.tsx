import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Participant } from "@nsl/contracts";
import { errorMessage } from "../api/client";
import { useApp } from "../state/AppProvider";
import { estimateDurationMs, SECONDS_PER_REPETITION } from "../lib/session-math";
import { formatDuration } from "../lib/format";

type Configured = { configured: boolean; importName: string; ordinals: number[]; totalReps: number };

function configSummary(
  configured: boolean,
  config: { importId: string; ordinals?: number[]; perLabelReps?: Record<string, number> } | null,
  imports: { id: string; sourceName: string; rowCount: number }[],
  targetRepetitions: number,
): Configured {
  if (!configured || !config) {
    return { configured: false, importName: "", ordinals: [], totalReps: 0 };
  }
  const active = imports.find((entry) => entry.id === config.importId);
  const ordinals = config.ordinals ?? [];
  const perLabel = config.perLabelReps ?? {};
  const effective = ordinals.length > 0 ? ordinals : Array.from({ length: active?.rowCount ?? 0 }, (_, i) => i + 1);
  const totalReps = effective.reduce((sum, ordinal) => {
    const override = perLabel[String(ordinal)];
    return sum + (override && override > 0 ? override : targetRepetitions);
  }, 0);
  return {
    configured: true,
    importName: active?.sourceName ?? config.importId,
    ordinals: effective,
    totalReps,
  };
}

export function CollectScreen({ onOpenVolunteer }: { onOpenVolunteer: (sessionId: string) => void }) {
  const { api, config, imports, participants, sessions, settings, health, notify, refreshCollect } = useApp();
  const summary = configSummary(config.configured, config.config, imports, settings.targetRepetitions);

  const [name, setName] = useState("");
  const [existing, setExisting] = useState<Participant | null>(null);
  const [search, setSearch] = useState("");
  const [participantId, setParticipantId] = useState<string | null>(null);
  const [participantCode, setParticipantCode] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmConsent, setConfirmConsent] = useState(false);
  const [publication, setPublication] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A stable request id spans the whole form interaction: reserve, name, start.
  const requestIdRef = useRef<string>("");
  if (requestIdRef.current === "") {
    requestIdRef.current =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `collect-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
  const reservedRef = useRef(false);

  const resumable = sessions.filter((session) =>
    ["recording", "paused", "interrupted", "finalizing"].includes(session.state),
  );

  const matches = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return [] as Participant[];
    return participants
      .filter(
        (candidate) =>
          candidate.name?.toLowerCase().includes(query) || candidate.code.toLowerCase().includes(query),
      )
      .slice(0, 5);
  }, [participants, search]);

  const reserve = useCallback(
    async (clientRequestId: string) => {
      try {
        const participant = await api.reserveParticipant(clientRequestId);
        setParticipantId(participant.id);
        setParticipantCode(participant.code);
      } catch (err) {
        setError(errorMessage(err));
      }
    },
    [api],
  );

  // The ID is generated and durably reserved as soon as a name is entered, so
  // the administrator can write it on the physical consent form before starting.
  useEffect(() => {
    if (existing || reservedRef.current || name.trim().length === 0) return;
    if (typeof window === "undefined") return;
    reservedRef.current = true;
    void reserve(requestIdRef.current);
  }, [name, existing, reserve]);

  async function start() {
    if (starting) return;
    setError(null);
    if (!summary.configured) {
      setError("No active vocabulary. Configure it in Vocabulary first.");
      return;
    }
    if (!existing && name.trim() === "") {
      setError("Enter the volunteer's name first.");
      return;
    }
    if (!confirmConsent) {
      setError("Confirm that the external consent form is signed before starting.");
      return;
    }
    if (typeof MediaRecorder === "undefined") {
      setError("This browser cannot record video. Use Chrome, Edge or Firefox on this computer.");
      return;
    }
    if (health && health.storage && (!health.storage.writable || health.storage.lowSpace)) {
      setError("Storage is not ready. Check Settings → Storage volumes.");
      return;
    }
    setStarting(true);
    try {
      const result = await api.startCollection({
        clientRequestId: requestIdRef.current,
        participantId: existing?.id,
        participantName: existing ? undefined : name.trim(),
        permissions: {
          version: "external-v1",
          scopeTraining: true,
          scopeRetention: true,
          scopeSharing: publication,
        },
      });
      onOpenVolunteer(result.session.id);
    } catch (err) {
      setError(errorMessage(err));
      // A failed start may have consumed the reservation; get a fresh one.
      reservedRef.current = false;
      requestIdRef.current =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `collect-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      if (!existing && name.trim() !== "") void reserve(requestIdRef.current);
    } finally {
      setStarting(false);
    }
  }

  function reset() {
    // Keep the same reservation request id: re-entering a name replays the
    // backend reservation and shows the same participant ID instead of
    // allocating a fresh one for every abandoned attempt.
    setName("");
    setExisting(null);
    setSearch("");
    setParticipantId(null);
    setParticipantCode(null);
    setCopied(false);
    setConfirmConsent(false);
    setPublication(false);
    setError(null);
    reservedRef.current = false;
  }

  useEffect(() => {
    void refreshCollect();
  }, [refreshCollect]);

  const estMinutes = Math.max(1, Math.round((summary.totalReps * SECONDS_PER_REPETITION) / 60));

  return (
    <div className="stack narrow">
      <h1>Collect</h1>

      {!summary.configured ? (
        <div className="banner banner-warn" role="alert">
          <span>No active vocabulary.</span>
          <a className="button small" href="#/vocabulary">
            Configure vocabulary
          </a>
        </div>
      ) : (
        <p className="hint">
          {summary.importName} · {summary.ordinals.length || "all"} signs ·{" "}
          {summary.totalReps} repetitions · ~{estMinutes} min
        </p>
      )}

      {resumable.length > 0 ? (
        <div className="banner banner-warn">
          <div className="stack">
            {resumable.map((session) => (
              <div className="row space-between" key={session.id}>
                <span>
                  Interrupted session · {session.participantCode ?? session.participantId.slice(0, 8)} · {session.state}
                </span>
                <button type="button" className="button small" onClick={() => onOpenVolunteer(session.id)}>
                  Resume
                </button>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      <div className="card">
        <h2 style={{ marginBottom: 12 }}>New volunteer</h2>
        <div className="stack" style={{ gap: 12 }}>
          <label className="field" style={{ marginBottom: 0 }}>
            <span className="field-label">Volunteer name</span>
            <input
              type="text"
              value={name}
              disabled={Boolean(existing)}
              onChange={(event) => setName(event.target.value)}
              onBlur={() => {
                if (!existing && name.trim() && !reservedRef.current) {
                  reservedRef.current = true;
                  void reserve(requestIdRef.current);
                }
              }}
              placeholder="Full name (local only)"
              autoFocus
            />
          </label>

          <div className="row space-between wrap">
            <div>
              <span className="field-label">Participant ID</span>
              <div className="row" style={{ gap: 8 }}>
                <span className="participant-id mono" aria-live="polite">
                  {participantCode ?? "—"}
                </span>
                <button
                  type="button"
                  className="button small"
                  disabled={!participantCode}
                  onClick={() => {
                    if (!participantCode) return;
                    navigator.clipboard
                      ?.writeText(participantCode)
                      .then(() => {
                        setCopied(true);
                        window.setTimeout(() => setCopied(false), 2000);
                      })
                      .catch(() => {
                        // Clipboard permission denied: the ID stays visible.
                        setCopied(false);
                      });
                  }}
                >
                  {copied ? "Copied" : "Copy"}
                </button>
              </div>
              <p className="hint">Generated after the name is entered. Write this ID on the consent form.</p>
            </div>
          </div>

          <label className="field" style={{ marginBottom: 0 }}>
            <span className="field-label">Returning volunteer (optional)</span>
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search by name or ID"
              aria-label="Search existing participants"
            />
          </label>
          {matches.length > 0 ? (
            <ul className="participant-matches" role="listbox" aria-label="Existing participants">
              {matches.map((candidate) => (
                <li key={candidate.id}>
                  <button
                    type="button"
                    onClick={() => {
                      setExisting(candidate);
                      setSearch(`${candidate.name ?? ""} (${candidate.code})`.trim());
                      setParticipantCode(candidate.code);
                      setParticipantId(candidate.id);
                      setName(candidate.name ?? "");
                    }}
                  >
                    <span className="mono">{candidate.code}</span> {candidate.name || "(no name)"}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          {existing ? (
            <p className="hint">
              Using existing participant {existing.code}.{" "}
              <button type="button" className="button small" onClick={reset}>
                New person instead
              </button>
            </p>
          ) : null}

          <label className="row" style={{ gap: 8 }}>
            <input type="checkbox" checked={confirmConsent} onChange={(event) => setConfirmConsent(event.target.checked)} />
            External consent form signed for this participant ID
          </label>
          <label className="row" style={{ gap: 8 }}>
            <input type="checkbox" checked={publication} onChange={(event) => setPublication(event.target.checked)} />
            Publication in the research dataset is permitted
          </label>

          {error ? (
            <p role="alert" style={{ color: "var(--bad)" }}>
              {error}
            </p>
          ) : null}

          <div className="row">
            <button
              type="button"
              className="button primary large"
              onClick={() => void start()}
              disabled={starting || !summary.configured}
            >
              {starting ? "Preparing session…" : "Start session"}
            </button>
            <button type="button" className="button" onClick={reset} disabled={starting}>
              Clear
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
