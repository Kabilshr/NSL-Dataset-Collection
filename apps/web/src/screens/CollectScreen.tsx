import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  Participant,
  ParticipantCollectionHistory,
  Session,
} from "@nsl/contracts";
import { errorMessage } from "../api/client";
import { useApp } from "../state/AppProvider";
import { Button, buttonClass } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Select } from "../components/ui/select";
import { formatDateTime } from "../lib/format";
import {
  buildCollectionStartRequest,
  resolveSelectedSet,
  selectableSetOptions,
  setPlanLine,
  type SelectedSetResolution,
  type SetOption,
} from "../lib/vocabulary";

const ACTIVE_STATES = ["recording", "paused", "interrupted", "finalizing"];

export interface CollectViewProps {
  resolution: SelectedSetResolution;
  selectedSetId: string;
  setSearch: string;
  setOptions: readonly SetOption[];
  onSetSearch(value: string): void;
  onSelectSet(id: string): void;
  mode: "new" | "returning";
  onModeChange(mode: "new" | "returning"): void;
  name: string;
  onNameChange(value: string): void;
  onNameBlur(): void;
  existing: Participant | null;
  participantCode: string | null;
  copied: boolean;
  onCopy(): void;
  search: string;
  onSearchChange(value: string): void;
  matches: readonly Participant[];
  onSelectExisting(participant: Participant): void;
  onNewPerson(): void;
  history: ParticipantCollectionHistory | null;
  historyLoading: boolean;
  historyError: string | null;
  resumable: readonly Session[];
  starting: boolean;
  error: string | null;
  onStart(): void;
  onOpenVolunteer(sessionId: string): void;
  onManageSets(): void;
}

export function CollectView({
  resolution,
  selectedSetId,
  setSearch,
  setOptions,
  onSetSearch,
  onSelectSet,
  mode,
  onModeChange,
  name,
  onNameChange,
  onNameBlur,
  existing,
  participantCode,
  copied,
  onCopy,
  search,
  onSearchChange,
  matches,
  onSelectExisting,
  onNewPerson,
  history,
  historyLoading,
  historyError,
  resumable,
  starting,
  error,
  onStart,
  onOpenVolunteer,
  onManageSets,
}: CollectViewProps) {
  const selectedSet = resolution.set;
  const canStart =
    resolution.valid &&
    !starting &&
    (mode === "new" ? name.trim() !== "" : Boolean(existing));

  return (
    <div className="stack narrow collect-screen">
      <h1>Collect</h1>

      {resolution.status === "empty" ? (
        <div className="banner banner-warn" role="alert">
          <span>No active vocabulary.</span>
          <a className={buttonClass({ size: "sm" })} href="#/vocabulary" onClick={onManageSets}>
            Configure vocabulary
          </a>
        </div>
      ) : null}
      {resolution.status === "loading" ? (
        <p className="hint" role="status">
          Loading vocabulary…
        </p>
      ) : null}
      {resolution.reason ? (
        <div className="banner banner-warn" role="alert">
          <span>{resolution.reason}</span>
          <a className={buttonClass({ size: "sm" })} href="#/vocabulary" onClick={onManageSets}>
            Manage vocabulary
          </a>
        </div>
      ) : null}

      {resolution.status !== "empty" ? (
        <section className="collect-set stack" aria-label="Vocabulary set">
          <div className="row wrap" style={{ alignItems: "flex-end", gap: 10 }}>
            <label className="field" style={{ marginBottom: 0, minWidth: 170 }}>
              <span className="field-label">Search sets</span>
              <Input
                type="search"
                value={setSearch}
                onChange={(event) => onSetSearch(event.target.value)}
                placeholder="Set name or source"
                aria-label="Search vocabulary sets"
              />
            </label>
            <label className="field" style={{ marginBottom: 0, flex: "1 1 220px" }}>
              <span className="field-label">Vocabulary set</span>
              <Select
                value={selectedSetId}
                onChange={(event) => onSelectSet(event.target.value)}
                aria-label="Vocabulary set"
                aria-invalid={!resolution.valid && selectedSetId !== "" ? true : undefined}
              >
                {setOptions.map((option) => (
                  <option key={option.id} value={option.id} disabled={option.unavailable}>
                    {option.label}
                  </option>
                ))}
              </Select>
            </label>
            <a
              className={buttonClass({ size: "sm" })}
              href="#/vocabulary"
              onClick={onManageSets}
            >
              Manage vocabulary
            </a>
          </div>
          {selectedSet ? (
            <p className="hint">
              <strong>{selectedSet.name}</strong> · {setPlanLine(selectedSet)}
            </p>
          ) : null}
        </section>
      ) : null}

      {resumable.length > 0 ? (
        <div className="banner banner-warn">
          <div className="stack">
            {resumable.map((session) => (
              <div className="row space-between" key={session.id}>
                <span>
                  Interrupted session · {session.participantCode ?? session.participantId.slice(0, 8)} ·{" "}
                  {session.state}
                </span>
                <Button type="button" size="sm" onClick={() => onOpenVolunteer(session.id)}>
                  Resume
                </Button>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      <div className="card">
        <div className="row space-between wrap" style={{ marginBottom: 12 }}>
          <h2>{mode === "new" ? "New volunteer" : "Returning volunteer"}</h2>
          <div className="row" role="group" aria-label="Volunteer mode">
            <Button
              type="button"
              size="sm"
              variant={mode === "new" ? "primary" : "secondary"}
              aria-pressed={mode === "new"}
              onClick={() => onModeChange("new")}
            >
              New volunteer
            </Button>
            <Button
              type="button"
              size="sm"
              variant={mode === "returning" ? "primary" : "secondary"}
              aria-pressed={mode === "returning"}
              onClick={() => onModeChange("returning")}
            >
              Returning volunteer
            </Button>
          </div>
        </div>

        <div className="stack" style={{ gap: 12 }}>
          {mode === "new" ? (
            <>
              <label className="field" style={{ marginBottom: 0 }}>
                <span className="field-label">Volunteer name</span>
                <Input
                  type="text"
                  value={name}
                  onChange={(event) => onNameChange(event.target.value)}
                  onBlur={onNameBlur}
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
                    <Button type="button" size="sm" disabled={!participantCode} onClick={onCopy}>
                      {copied ? "Copied" : "Copy"}
                    </Button>
                  </div>
                  <p className="hint">
                    Generated after the name is entered. Write this ID on the consent form.
                  </p>
                </div>
              </div>
            </>
          ) : (
            <>
              <label className="field" style={{ marginBottom: 0 }}>
                <span className="field-label">Returning volunteer</span>
                <Input
                  type="search"
                  value={search}
                  onChange={(event) => onSearchChange(event.target.value)}
                  placeholder="Search by name or ID"
                  aria-label="Search existing participants"
                />
              </label>
              {matches.length > 0 ? (
                <ul className="participant-matches" role="listbox" aria-label="Existing participants">
                  {matches.map((candidate) => (
                    <li key={candidate.id}>
                      <Button type="button" onClick={() => onSelectExisting(candidate)}>
                        <span className="mono">{candidate.code}</span> {candidate.name || "(no name)"}
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : null}
              {existing ? (
                <p className="hint">
                  Using existing participant {existing.code}
                  {existing.name ? ` · ${existing.name}` : ""}.{" "}
                  <Button type="button" size="sm" onClick={onNewPerson}>
                    New person instead
                  </Button>
                </p>
              ) : (
                <p className="hint">Select an existing participant to reuse their original ID.</p>
              )}
            </>
          )}

          {participantCode ? (
            <section className="collection-history" aria-label="Recorded sessions">
              <h3>Recorded sessions for {participantCode}</h3>
              {historyLoading ? <p className="hint">Loading collection history…</p> : null}
              {historyError ? (
                <p className="hint" role="alert">
                  Could not load collection history: {historyError}
                </p>
              ) : null}
              {history && !historyLoading ? (
                history.sets.length === 0 && history.legacyImports.length === 0 ? (
                  <p className="hint">No recorded sessions yet.</p>
                ) : (
                  <ul className="history-list">
                    {history.sets.map((entry) => (
                      <li key={`set-${entry.setId}`}>
                        {entry.setName} · {entry.sessionCount} recorded session
                        {entry.sessionCount === 1 ? "" : "s"}
                        {entry.archived ? " · archived" : ""}
                        {entry.lastSessionAtMs ? ` · last ${formatDateTime(entry.lastSessionAtMs)}` : ""}
                      </li>
                    ))}
                    {history.legacyImports.map((entry) => (
                      <li key={`import-${entry.importId}`}>
                        {entry.sourceName} · legacy import · {entry.sessionCount} recorded session
                        {entry.sessionCount === 1 ? "" : "s"}
                        {entry.lastSessionAtMs ? ` · last ${formatDateTime(entry.lastSessionAtMs)}` : ""}
                      </li>
                    ))}
                  </ul>
                )
              ) : null}
              <p className="hint">Recorded sessions only; review and approval status are not shown.</p>
            </section>
          ) : null}

          {error ? (
            <p role="alert" style={{ color: "var(--bad)" }}>
              {error}
            </p>
          ) : null}

          <div className="row">
            <Button
              type="button"
              variant="primary"
              size="lg"
              onClick={onStart}
              disabled={!canStart}
            >
              {starting ? "Preparing session…" : "Start session"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function CollectScreen({ onOpenVolunteer }: { onOpenVolunteer: (sessionId: string) => void }) {
  const {
    api,
    health,
    participants,
    sessions,
    sets,
    setsLoaded,
    selectedSetId,
    setSelectedSetId,
    setView,
    refreshCollect,
  } = useApp();
  const resolution = useMemo(
    () => resolveSelectedSet(sets, selectedSetId, !setsLoaded),
    [sets, selectedSetId, setsLoaded],
  );

  const [vocabularySearch, setVocabularySearch] = useState("");
  const [mode, setMode] = useState<"new" | "returning">("new");
  const [name, setName] = useState("");
  const [existing, setExisting] = useState<Participant | null>(null);
  const [personSearch, setPersonSearch] = useState("");
  const [participantId, setParticipantId] = useState<string | null>(null);
  const [participantCode, setParticipantCode] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<ParticipantCollectionHistory | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);

  // A stable request id spans the whole form interaction: reserve, name, start.
  const requestIdRef = useRef<string>("");
  if (requestIdRef.current === "") {
    requestIdRef.current =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `collect-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
  const reservedRef = useRef(false);

  const resumable = sessions.filter((session) => ACTIVE_STATES.includes(session.state));
  const activeParticipantId = mode === "new" ? participantId : existing?.id ?? null;
  const activeParticipantCode = mode === "new" ? participantCode : existing?.code ?? null;
  const setOptions = useMemo(
    () => selectableSetOptions(sets, selectedSetId, vocabularySearch, !setsLoaded),
    [sets, selectedSetId, vocabularySearch, setsLoaded],
  );
  const matches = useMemo(() => {
    const query = personSearch.trim().toLowerCase();
    if (!query) return [] as Participant[];
    return participants
      .filter(
        (candidate) =>
          candidate.name?.toLowerCase().includes(query) || candidate.code.toLowerCase().includes(query),
      )
      .slice(0, 5);
  }, [participants, personSearch]);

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
    if (mode !== "new" || reservedRef.current || name.trim().length === 0) return;
    if (typeof window === "undefined") return;
    reservedRef.current = true;
    void reserve(requestIdRef.current);
  }, [mode, name, reserve]);

  // Truthful recorded-session history for the selected participant only.
  useEffect(() => {
    if (!activeParticipantId) {
      setHistory(null);
      setHistoryError(null);
      setHistoryLoading(false);
      return;
    }
    let active = true;
    setHistory(null);
    setHistoryError(null);
    setHistoryLoading(true);
    api
      .getParticipantCollectionHistory(activeParticipantId)
      .then((response) => {
        if (active) setHistory(response);
      })
      .catch((err) => {
        if (active) setHistoryError(errorMessage(err));
      })
      .finally(() => {
        if (active) setHistoryLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, activeParticipantId]);

  async function start() {
    if (starting) return;
    setError(null);
    if (!resolution.valid || !resolution.set) {
      setError(resolution.reason ?? "No active vocabulary. Configure it in Vocabulary first.");
      return;
    }
    if (mode === "returning" && !existing) {
      setError("Select an existing participant first.");
      return;
    }
    if (mode === "new" && name.trim() === "") {
      setError("Enter the volunteer's name first.");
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
      const result = await api.startCollection(
        buildCollectionStartRequest({
          clientRequestId: requestIdRef.current,
          existingId: mode === "returning" ? existing?.id : undefined,
          participantName: mode === "new" ? name.trim() : undefined,
          setVersionId: resolution.set.currentVersionId,
        }),
      );
      onOpenVolunteer(result.session.id);
    } catch (err) {
      setError(errorMessage(err));
      // A failed start may have consumed the reservation; get a fresh one.
      reservedRef.current = false;
      requestIdRef.current =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `collect-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      if (mode === "new" && name.trim() !== "") void reserve(requestIdRef.current);
    } finally {
      setStarting(false);
    }
  }

  function newPersonInstead() {
    setExisting(null);
    setPersonSearch("");
    setName("");
    setParticipantId(null);
    setParticipantCode(null);
    setCopied(false);
    setError(null);
    setMode("new");
    reservedRef.current = false;
  }

  function selectExisting(candidate: Participant) {
    setExisting(candidate);
    setPersonSearch(`${candidate.name ?? ""} (${candidate.code})`.trim());
    setCopied(false);
  }

  function copyCode() {
    if (!activeParticipantCode) return;
    navigator.clipboard
      ?.writeText(activeParticipantCode)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 2000);
      })
      .catch(() => {
        // Clipboard permission denied: the ID stays visible.
        setCopied(false);
      });
  }

  useEffect(() => {
    void refreshCollect();
  }, [refreshCollect]);

  return (
    <CollectView
      resolution={resolution}
      selectedSetId={selectedSetId}
      setSearch={vocabularySearch}
      setOptions={setOptions}
      onSetSearch={setVocabularySearch}
      onSelectSet={setSelectedSetId}
      mode={mode}
      onModeChange={setMode}
      name={name}
      onNameChange={setName}
      onNameBlur={() => {
        if (mode === "new" && name.trim() && !reservedRef.current) {
          reservedRef.current = true;
          void reserve(requestIdRef.current);
        }
      }}
      existing={existing}
      participantCode={activeParticipantCode}
      copied={copied}
      onCopy={copyCode}
      search={personSearch}
      onSearchChange={setPersonSearch}
      matches={matches}
      onSelectExisting={selectExisting}
      onNewPerson={newPersonInstead}
      history={history}
      historyLoading={historyLoading}
      historyError={historyError}
      resumable={resumable}
      starting={starting}
      error={error}
      onStart={() => void start()}
      onOpenVolunteer={onOpenVolunteer}
      onManageSets={() => setView("vocabulary")}
    />
  );
}
