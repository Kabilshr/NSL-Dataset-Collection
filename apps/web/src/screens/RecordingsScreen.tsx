import { useCallback, useEffect, useMemo, useState } from "react";
import type { Session, VocabularyImport, VocabularySet } from "@nsl/contracts";
import { errorMessage } from "../api/client";
import { useApp } from "../state/AppProvider";
import { formatDateTime, formatDuration } from "../lib/format";
import { sessionVocabularyOriginLabel } from "../lib/vocabulary";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Select } from "../components/ui/select";
import { Table, TBody, TD, TH, THead, TR } from "../components/ui/table";
import {
  AlertDialog,
  AlertDialogActions,
  AlertDialogCancel,
  AlertDialogConfirm,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "../components/ui/alert-dialog";

const ACTIVE_STATES = ["recording", "paused", "interrupted", "finalizing"];

export interface RecordingsViewProps {
  sessions: readonly Session[];
  sets: readonly VocabularySet[];
  imports: readonly VocabularyImport[];
  search: string;
  status: string;
  setFilter: string;
  filterLoading: boolean;
  filterError: string | null;
  filterTotal?: number;
  busy: boolean;
  onSearch(value: string): void;
  onStatus(value: string): void;
  onSetFilter(value: string): void;
  onOpenVolunteer(sessionId: string): void;
  onReview(sessionId: string): void;
  onFinalize(session: Session): void;
  onRetryProcessing(session: Session): void;
  onNewRecording(): void;
  onRetryFilter?(): void;
}

function stateLabel(state: Session["state"]): string {
  return state === "completed"
    ? "Completed"
    : state === "failed"
      ? "Incomplete capture"
      : state;
}

export function RecordingsView({
  sessions,
  sets,
  imports,
  search,
  status,
  setFilter,
  filterLoading,
  filterError,
  filterTotal,
  busy,
  onSearch,
  onStatus,
  onSetFilter,
  onOpenVolunteer,
  onReview,
  onFinalize,
  onRetryProcessing,
  onNewRecording,
  onRetryFilter,
}: RecordingsViewProps) {
  const visible = useMemo(() => {
    const query = search.trim().toLowerCase();
    return [...sessions]
      .filter((session) => status === "all" || session.state === status)
      .filter(
        (session) =>
          !query ||
          `${session.participantCode ?? ""} ${session.participantId}`.toLowerCase().includes(query),
      )
      .sort((a, b) => (b.startedAtMs ?? 0) - (a.startedAtMs ?? 0));
  }, [search, sessions, status]);
  const history = visible.filter((session) => !ACTIVE_STATES.includes(session.state));
  const activeStates =
    status === "all"
      ? [...new Set(sessions.map((session) => session.state))].sort()
      : [status];

  return (
    <div className="stack">
      <div className="page-heading">
        <h1>Recordings</h1>
        <Button type="button" variant="primary" onClick={onNewRecording}>
          New recording
        </Button>
      </div>
      <div className="recordings-toolbar">
        <Input
          type="search"
          placeholder="Search recent recordings"
          aria-label="Search recent recordings"
          value={search}
          onChange={(event) => onSearch(event.target.value)}
        />
        <Select
          aria-label="Filter recordings by status"
          value={status}
          onChange={(event) => onStatus(event.target.value)}
        >
          <option value="all">All statuses</option>
          {activeStates.map((value) => (
            <option key={value} value={value}>
              {stateLabel(value as Session["state"])}
            </option>
          ))}
        </Select>
        <Select
          aria-label="Filter recordings by vocabulary set"
          value={setFilter}
          onChange={(event) => onSetFilter(event.target.value)}
        >
          <option value="">All vocabulary sets</option>
          {sets.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {entry.name}
              {entry.archivedAtMs ? " (archived)" : ""}
            </option>
          ))}
        </Select>
        <span className="hint">
          {visible.length} of {sessions.length} recent recordings
          {setFilter && filterTotal !== undefined ? ` · ${filterTotal} total in set` : ""}
        </span>
      </div>
      {setFilter ? (
        <p className="hint">
          Explicit set origin only · legacy recordings are not assigned to a set.
        </p>
      ) : null}
      {filterLoading ? <p className="hint">Loading filtered recordings…</p> : null}
      {filterError ? (
        <div className="banner banner-error" role="alert">
          <span>{filterError}</span>
          <Button type="button" size="sm" onClick={() => onRetryFilter?.()}>
            Retry
          </Button>
        </div>
      ) : null}
      {visible.some((session) => ACTIVE_STATES.includes(session.state)) ? (
        <section className="recordings-section">
          <h2>In progress</h2>
          <Table>
            <THead>
              <TR>
                <TH>Participant</TH>
                <TH>Vocabulary</TH>
                <TH>State</TH>
                <TH>Started</TH>
                <TH aria-label="Actions" />
              </TR>
            </THead>
            <TBody>
              {visible
                .filter((session) => ACTIVE_STATES.includes(session.state))
                .map((session) => (
                  <TR key={session.id}>
                    <TD>
                      <span>{session.participantCode ?? "Participant"}</span>
                    </TD>
                    <TD>{sessionVocabularyOriginLabel(session, imports)}</TD>
                    <TD>{stateLabel(session.state)}</TD>
                    <TD>{session.startedAtMs ? formatDateTime(session.startedAtMs) : "—"}</TD>
                    <TD className="row space-between">
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        onClick={() => onOpenVolunteer(session.id)}
                      >
                        Resume
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => onFinalize(session)}
                        disabled={busy}
                      >
                        Finalize
                      </Button>
                    </TD>
                  </TR>
                ))}
            </TBody>
          </Table>
        </section>
      ) : null}

      <section>
        <h2 className="recordings-section-title">All recordings</h2>
        {history.length === 0 ? (
          <p className="empty">
            {sessions.length === 0
              ? "No recordings yet. Start a new recording to begin."
              : visible.length === 0
                ? "No recordings match these filters."
                : "No completed recordings match this status."}
          </p>
        ) : (
          <Table>
            <THead>
              <TR>
                <TH>Participant</TH>
                <TH>Vocabulary</TH>
                <TH>Recorded</TH>
                <TH>Duration</TH>
                <TH>Status</TH>
                <TH aria-label="Actions" />
              </TR>
            </THead>
            <TBody>
              {history.map((session) => (
                <TR key={session.id}>
                  <TD>
                    <span>{session.participantCode ?? "Participant"}</span>
                  </TD>
                  <TD>{sessionVocabularyOriginLabel(session, imports)}</TD>
                  <TD>{session.startedAtMs ? formatDateTime(session.startedAtMs) : "—"}</TD>
                  <TD>{session.durationMs ? formatDuration(session.durationMs) : "—"}</TD>
                  <TD>{stateLabel(session.state)}</TD>
                  <TD className="row space-between">
                    {session.state === "failed" && session.failureReason ? (
                      <details className="recording-error">
                        <summary>Details</summary>
                        <p>{session.failureReason}</p>
                        <p>
                          Review the source status before retrying; incomplete captures are not automatically
                          recoverable.
                        </p>
                      </details>
                    ) : null}
                    {session.state === "failed" ? (
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => onRetryProcessing(session)}
                      >
                        Retry processing
                      </Button>
                    ) : null}
                    {["completed", "failed", "finalizing"].includes(session.state) ? (
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => onReview(session.id)}
                      >
                        Review
                      </Button>
                    ) : null}
                    {session.state === "draft" ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        onClick={() => onOpenVolunteer(session.id)}
                      >
                        Open
                      </Button>
                    ) : null}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
      </section>
    </div>
  );
}

export function RecordingsScreen({ onOpenVolunteer }: { onOpenVolunteer: (sessionId: string) => void }) {
  const {
    api,
    sessions,
    sets,
    imports,
    notify,
    setReviewSessionId,
    setView,
    refreshSessions,
    refreshStats,
    refreshSets,
  } = useApp();
  const [busy, setBusy] = useState(false);
  const [pendingFinalize, setPendingFinalize] = useState<Session | null>(null);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("all");
  const [setFilter, setSetFilter] = useState("");
  const [filteredSessions, setFilteredSessions] = useState<Session[] | null>(null);
  const [filterTotal, setFilterTotal] = useState<number | undefined>(undefined);
  const [filterLoading, setFilterLoading] = useState(false);
  const [filterError, setFilterError] = useState<string | null>(null);
  const [filterRetryToken, setFilterRetryToken] = useState(0);

  useEffect(() => {
    void refreshSessions();
    void refreshSets();
  }, [refreshSessions, refreshSets]);

  // When a set filter is active, ask the server for sessions with that explicit
  // set-version origin; the provider's recent list refreshes trigger a refetch.
  useEffect(() => {
    if (!setFilter) {
      setFilteredSessions(null);
      setFilterTotal(undefined);
      setFilterLoading(false);
      setFilterError(null);
      return;
    }
    let active = true;
    setFilteredSessions(null);
    setFilterTotal(undefined);
    setFilterLoading(true);
    setFilterError(null);
    api
      .listSessions({ limit: 20, vocabularySetId: setFilter })
      .then((response) => {
        if (!active) return;
        setFilteredSessions(response.sessions);
        setFilterTotal(response.total);
      })
      .catch((error) => {
        if (!active) return;
        setFilteredSessions([]);
        setFilterError(errorMessage(error));
      })
      .finally(() => {
        if (active) setFilterLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, setFilter, sessions, filterRetryToken]);

  const finalize = useCallback(
    async (session: Session) => {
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

  const viewSessions = setFilter ? (filteredSessions ?? []) : sessions;

  return (
    <>
      <RecordingsView
        sessions={viewSessions}
        sets={sets}
        imports={imports}
        search={search}
        status={status}
        setFilter={setFilter}
        filterLoading={filterLoading}
        filterError={filterError}
        filterTotal={setFilter ? filterTotal : undefined}
        busy={busy}
        onSearch={setSearch}
        onStatus={setStatus}
        onSetFilter={setSetFilter}
        onOpenVolunteer={onOpenVolunteer}
        onReview={(sessionId) => {
          setReviewSessionId(sessionId);
          window.location.hash = `#/review/${sessionId}`;
          setView("review");
        }}
        onFinalize={setPendingFinalize}
        onRetryProcessing={(session) => {
          void api
            .reprocessSession(session.id)
            .then(() => refreshSessions())
            .catch((error) => notify(errorMessage(error), "error"));
        }}
        onNewRecording={() => {
          setView("collect");
          window.location.hash = "#/collect";
        }}
        onRetryFilter={() => setFilterRetryToken((token) => token + 1)}
      />
      <AlertDialog
        open={pendingFinalize !== null}
        onOpenChange={(open) => {
          if (!open) setPendingFinalize(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogTitle>Finalize this session?</AlertDialogTitle>
          <AlertDialogDescription>
            The durable chunks are concatenated into the immutable source and automatic proposals run.
            This cannot be undone from the interface.
          </AlertDialogDescription>
          <AlertDialogActions>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogConfirm
              onClick={() => {
                const session = pendingFinalize;
                setPendingFinalize(null);
                if (session) void finalize(session);
              }}
            >
              Finalize
            </AlertDialogConfirm>
          </AlertDialogActions>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
