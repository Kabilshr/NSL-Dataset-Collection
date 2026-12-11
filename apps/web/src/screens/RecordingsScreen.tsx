import { useCallback, useEffect, useState } from "react";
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

  const active = sessions.filter((session) => ACTIVE_STATES.includes(session.state));
  const history = sessions.filter((session) => !ACTIVE_STATES.includes(session.state));

  return (
    <div className="stack">
      <h1>Recordings</h1>

      {active.length > 0 ? (
        <section>
          <h2 style={{ margin: "0 0 8px" }}>In progress</h2>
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
              {active.map((session) => (
                <TR key={session.id}>
                  <TD>
                    <span className="mono">{session.participantCode ?? session.participantId.slice(0, 8)}</span>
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
      ) : (
        <p className="hint">No recordings in progress.</p>
      )}

      <section>
        <h2 style={{ margin: "0 0 8px" }}>History</h2>
        {history.length === 0 ? (
          <p className="empty">No finished recordings yet</p>
        ) : (
          <Table>
            <THead>
              <TR>
                <TH>Participant</TH>
                <TH>State</TH>
                <TH>Started</TH>
                <TH>Duration</TH>
                <TH aria-label="Actions" />
              </TR>
            </THead>
            <TBody>
              {history.map((session) => (
                <TR key={session.id}>
                  <TD>
                    <span className="mono">{session.participantCode ?? session.participantId.slice(0, 8)}</span>
                  </TD>
                  <TD>{session.state === "completed" ? "Completed" : session.state === "failed" ? "Capture failed" : session.state}</TD>
                  <TD>{session.startedAtMs ? formatDateTime(session.startedAtMs) : "—"}</TD>
                  <TD>{session.durationMs ? formatDuration(session.durationMs) : "—"}</TD>
                  <TD className="row space-between">
                    {session.state === "failed" ? (
                      <span className="hint" title={session.failureReason ?? ""}>
                        {session.failureReason ? `${session.failureReason.split(":")[0]}` : "capture failed"}
                      </span>
                    ) : null}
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
