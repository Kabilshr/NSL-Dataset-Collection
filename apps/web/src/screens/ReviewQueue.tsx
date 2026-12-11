import { useCallback, useEffect, useMemo, useState } from "react";
import type { Session, SessionState } from "@nsl/contracts";
import { errorMessage } from "../api/client";
import { useApp } from "../state/AppProvider";
import { formatDateTime } from "../lib/format";
import { reviewProgress, type ReviewProgressSummary } from "../lib/review-progress";
import { Banner } from "../components/Banner";
import { Button } from "../components/ui/button";
import { Table, TBody, TD, TH, THead, TR } from "../components/ui/table";
import { ReviewProgressPart } from "../components/ReviewProgress";

const REVIEWABLE_STATES: ReadonlySet<SessionState> = new Set<SessionState>([
  "completed",
  "failed",
  "finalizing",
]);

function sessionTime(session: Session): number {
  return session.startedAtMs ?? session.createdAtMs;
}

function statusLabel(progress: ReviewProgressSummary | null, state: SessionState): string {
  if (!progress) return state === "failed" ? "Capture failed" : "—";
  const total = progress.positive.total + progress.negative.total;
  const reviewed = progress.positive.reviewed + progress.negative.reviewed;
  if (total > 0 && reviewed === total) return "All reviewed";
  if (reviewed > 0) return "In review";
  return state === "failed" ? "Capture failed" : "Needs review";
}

function participantLabel(session: Session): string {
  return session.participantCode ?? session.participantId.slice(0, 8);
}

type LoadedProgress = ReviewProgressSummary | null;

export function ReviewQueue() {
  const { api, sessions, loading, setView, refreshSessions } = useApp();
  const [progressById, setProgressById] = useState<Record<string, LoadedProgress>>({});
  const [progressLoading, setProgressLoading] = useState(false);
  const [progressError, setProgressError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    // Pick up sessions completed since the admin shell last refreshed.
    void refreshSessions();
  }, [refreshSessions]);

  const reviewable = useMemo(
    () =>
      sessions
        .filter((session) => REVIEWABLE_STATES.has(session.state))
        .sort((a, b) => sessionTime(b) - sessionTime(a)),
    [sessions],
  );

  const sessionKey = useMemo(() => reviewable.map((session) => session.id).join("|"), [reviewable]);

  useEffect(() => {
    const ids = sessionKey ? sessionKey.split("|") : [];
    if (ids.length === 0) {
      setProgressById({});
      setProgressLoading(false);
      setProgressError(null);
      return;
    }

    let cancelled = false;
    setProgressLoading(true);
    setProgressError(null);

    void Promise.all(
      ids.map(async (id) => {
        try {
          // Page through large sessions so progress never undercounts samples
          // beyond the API's per-request limit.
          const samples: Awaited<ReturnType<typeof api.listSamples>>["samples"] = [];
          let offset = 0;
          for (;;) {
            const page = await api.listSamples({ sessionId: id, limit: 500, offset });
            samples.push(...page.samples);
            offset += page.samples.length;
            if (page.samples.length === 0 || samples.length >= page.total) break;
          }
          return { id, summary: reviewProgress(samples), error: null as string | null };
        } catch (error) {
          return { id, summary: null, error: errorMessage(error) };
        }
      }),
    ).then((results) => {
      if (cancelled) return;
      const next: Record<string, LoadedProgress> = {};
      const failures = new Set<string>();
      for (const result of results) {
        next[result.id] = result.summary;
        if (result.error) failures.add(result.error);
      }
      setProgressById(next);
      setProgressError(failures.size > 0 ? Array.from(failures).join(" · ") : null);
      setProgressLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [api, sessionKey, reloadToken]);

  const openReview = useCallback(
    (sessionId: string) => {
      setView("review");
      window.location.hash = `#/review/${sessionId}`;
    },
    [setView],
  );

  return (
    <div className="stack">
      <h1>Review</h1>

      {progressError ? (
        <Banner
          tone="warn"
          title="Some review progress could not load"
          action={
            <Button type="button" size="sm" onClick={() => setReloadToken((token) => token + 1)}>
              Retry
            </Button>
          }
        >
          {progressError}
        </Banner>
      ) : null}

      {loading && sessions.length === 0 ? (
        <p className="hint" role="status">
          Loading sessions…
        </p>
      ) : null}

      {!loading && reviewable.length === 0 ? (
        <p className="empty">No sessions ready for review yet</p>
      ) : null}

      {reviewable.length > 0 ? (
        <div aria-busy={progressLoading}>
          <span className="sr-only" role="status">
            {progressLoading ? "Loading review progress" : ""}
          </span>
          <Table className="review-queue-table" aria-label="Sessions ready for review">
            <THead>
              <TR>
                <TH scope="col">Participant code</TH>
                <TH scope="col">Session date</TH>
                <TH scope="col">Positive signs</TH>
                <TH scope="col">Negative samples</TH>
                <TH scope="col">Review status</TH>
                <TH scope="col" aria-label="Actions" />
              </TR>
            </THead>
            <TBody>
              {reviewable.map((session) => {
                const progress = progressById[session.id];
                const participant = participantLabel(session);
                const reviewed = progress
                  ? progress.positive.reviewed + progress.negative.reviewed
                  : 0;
                // Unknown progress (fetch failed) must not masquerade as "Start".
                const action = progress === undefined || progress === null
                  ? "Open"
                  : reviewed > 0 ? "Continue" : "Start";

                return (
                  <TR
                    key={session.id}
                    onClick={() => openReview(session.id)}
                    style={{ cursor: "pointer" }}
                  >
                    <TD data-label="Participant code">
                      <span className="mono">{participant}</span>
                    </TD>
                    <TD data-label="Session date">{formatDateTime(sessionTime(session))}</TD>
                    <TD data-label="Positive signs">
                      {progress ? (
                        <ReviewProgressPart kind="positive" count={progress.positive} />
                      ) : (
                        <span className="hint">{progress === null ? "—" : "…"}</span>
                      )}
                    </TD>
                    <TD data-label="Negative samples">
                      {progress ? (
                        <ReviewProgressPart kind="negative" count={progress.negative} />
                      ) : (
                        <span className="hint">{progress === null ? "—" : "…"}</span>
                      )}
                    </TD>
                    <TD data-label="Review status">{statusLabel(progress ?? null, session.state)}</TD>
                    <TD data-label="">
                      <Button
                        type="button"
                        size="sm"
                        aria-label={`${action} review for ${participant}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          openReview(session.id);
                        }}
                      >
                        {action}
                      </Button>
                    </TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
        </div>
      ) : null}
    </div>
  );
}
