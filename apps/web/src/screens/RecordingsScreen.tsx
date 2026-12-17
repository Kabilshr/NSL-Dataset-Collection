import { useCallback, useEffect, useMemo, useState } from "react";
import type { Session } from "@nsl/contracts";
import { errorMessage } from "../api/client";
import { useApp } from "../state/AppProvider";
import { formatDateTime, formatDuration } from "../lib/format";
import { Button, buttonClass } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Checkbox } from "../components/ui/checkbox";
import { Select } from "../components/ui/select";
import { Table, TBody, TD, TH, THead, TR } from "../components/ui/table";
import {
  AlertDialog, AlertDialogActions, AlertDialogCancel, AlertDialogConfirm,
  AlertDialogContent, AlertDialogDescription, AlertDialogTitle,
} from "../components/ui/alert-dialog";

const ACTIVE_STATES = ["recording", "paused", "interrupted", "finalizing"];

export function RecordingsScreen({ onOpenVolunteer }: { onOpenVolunteer: (sessionId: string) => void }) {
  const { api, sessions, notify, setReviewSessionId, setView, refreshSessions, refreshStats } = useApp();
  const [busy, setBusy] = useState(false);
  const [pendingFinalize, setPendingFinalize] = useState<Session | null>(null);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("all");

  useEffect(() => {
    void refreshSessions();
  }, [refreshSessions]);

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

  const visible = useMemo(() => {
    const query = search.trim().toLowerCase();
    return [...sessions]
      .filter((session) => status === "all" || session.state === status)
      .filter((session) => !query || `${session.participantCode ?? ""} ${session.participantId}`.toLowerCase().includes(query))
      .sort((a, b) => (b.startedAtMs ?? 0) - (a.startedAtMs ?? 0));
  }, [search, sessions, status]);
  const history = visible.filter((session) => !ACTIVE_STATES.includes(session.state));

  return (
    <div className="stack">
      <div className="page-heading">
        <h1>Recordings</h1>
        <Button type="button" variant="primary" onClick={() => { setView("collect"); window.location.hash = "#/collect"; }}>New recording</Button>
      </div>
      <div className="recordings-toolbar">
        <Input type="search" placeholder="Search recent recordings" aria-label="Search recent recordings" value={search} onChange={(event) => setSearch(event.target.value)} />
        <Select aria-label="Filter recordings by status" value={status} onChange={(event) => setStatus(event.target.value)}>
          <option value="all">All statuses</option>
          {[...new Set(sessions.map((session) => session.state))].sort().map((value) => <option key={value} value={value}>{value}</option>)}
        </Select>
        <span className="hint">{visible.length} of {sessions.length} recent recordings</span>
      </div>
      {visible.some((session) => ACTIVE_STATES.includes(session.state)) ? (
        <section className="recordings-section">
          <h2>In progress</h2>
          <Table>
            <THead>
              <TR>
                <TH>Participant</TH>
                <TH>State</TH>
                <TH>Started</TH>
                <TH aria-label="Actions" />
              </TR>
            </THead>
            <TBody>
              {visible.filter((session) => ACTIVE_STATES.includes(session.state)).map((session) => (
                <TR key={session.id}>
                  <TD>
                    <span>{session.participantCode ?? "Participant"}</span>
                  </TD>
                  <TD>{session.state === "completed" ? "Completed" : session.state === "failed" ? "Capture failed" : session.state}</TD>
                  <TD>{session.startedAtMs ? formatDateTime(session.startedAtMs) : "—"}</TD>
                  <TD className="row space-between">
                    <Button type="button" size="sm" variant="primary" onClick={() => onOpenVolunteer(session.id)}>
                      Resume
                    </Button>
                    <Button type="button" size="sm" onClick={() => setPendingFinalize(session)} disabled={busy}>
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
                  <TD>{session.startedAtMs ? formatDateTime(session.startedAtMs) : "—"}</TD>
                  <TD>{session.durationMs ? formatDuration(session.durationMs) : "—"}</TD>
                  <TD>{session.state === "completed" ? "Completed" : session.state === "failed" ? "Incomplete capture" : session.state}</TD>
                  <TD className="row space-between">
                    {session.state === "failed" && session.failureReason ? <details className="recording-error">
                      <summary>Details</summary><p>{session.failureReason}</p>
                      <p>Review the source status before retrying; incomplete captures are not automatically recoverable.</p>
                    </details> : null}
                    {session.state === "failed" ? (
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => void api.reprocessSession(session.id).then(() => refreshSessions()).catch((error) => notify(errorMessage(error), "error"))}
                      >
                        Retry processing
                      </Button>
                    ) : null}
                    {["completed", "failed", "finalizing"].includes(session.state) ? (
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => {
                          setReviewSessionId(session.id);
                          window.location.hash = `#/review/${session.id}`;
                          setView("review");
                        }}
                      >
                        Review
                      </Button>
                    ) : null}
                    {session.state === "draft" ? (
                      <Button type="button" size="sm" variant="primary" onClick={() => onOpenVolunteer(session.id)}>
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
      <AlertDialog open={pendingFinalize !== null} onOpenChange={(open) => { if (!open) setPendingFinalize(null); }}>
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
    </div>
  );
}
