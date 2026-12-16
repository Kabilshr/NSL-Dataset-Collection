import { useCallback, useEffect, useState } from "react";
import type { SessionDetail } from "@nsl/contracts";
import { api, errorMessage } from "../api/client";
import { useApp } from "../state/AppProvider";
import { CameraPrep } from "./CameraPrep";
import { RecordingView, VolunteerSummary } from "./RecordingView";
import { VolunteerIntro } from "./VolunteerIntro";
import { useVolunteerSession } from "./useVolunteerSession";
import { Button } from "../components/ui/button";
import { Select } from "../components/ui/select";

/**
 * Volunteer experience. No administrative navigation is rendered here; the
 * session id arrives through the URL hash from the administrator dashboard.
 */
export function VolunteerApp({ sessionId, onExit }: { sessionId: string; onExit: () => void }) {
  const { settings, health } = useApp();
  const [summarySession, setSummarySession] = useState<SessionDetail | null>(null);
  const controller = useVolunteerSession(sessionId, () => {
    void api
      .getSession(sessionId)
      .then((detail) => setSummarySession(detail))
      .catch(() => setSummarySession(null));
  });

  const { phase, error } = controller;

  const exitToSummary = useCallback(() => {
    // Summary is rendered from the controller's own fetch; onExit is for failures.
    onExit();
  }, [onExit]);

  useEffect(() => {
    if (phase !== "summary") return;
    void api
      .getSession(sessionId)
      .then((detail) => setSummarySession(detail))
      .catch(() => setSummarySession(null));
  }, [phase, sessionId]);

  if (phase === "loading") {
    return (
      <div className="center-screen">
        <p className="hint">सत्र लोड हुँदै… / Loading session…</p>
      </div>
    );
  }

  if (phase === "missing") {
    return (
      <div className="center-screen">
        <div className="center-card card stack">
          <h1>सत्र भेटिएन / Session not found</h1>
          <p className="intro-en">{error ?? "Ask the research team for a new collection link."}</p>
          <Button type="button" variant="primary" onClick={onExit}>
            बन्द / Close
          </Button>
        </div>
      </div>
    );
  }

  if (phase === "error" || phase === "intro") {
    if (phase === "intro" && controller.detail) {
      return (
        <VolunteerIntro
          session={controller.detail}
          settings={settings}
          error={error}
          startDisabled={controller.startBlocked}
          onStart={() => {
            controller.resetToCamera();
          }}
        />
      );
    }
    return (
      <div className="center-screen">
        <div className="center-card card stack" role="alert">
          <h1 lang="en">Something went wrong</h1>
          <p className="intro-en">{error ?? "The session could not be opened."}</p>
          <Button type="button" variant="primary" onClick={exitToSummary}>
            बन्द / Close
          </Button>
        </div>
      </div>
    );
  }

  if (phase === "camera") {
    return (
      <CameraPrep
        settings={settings}
        health={health}
        onCancel={onExit}
        onReady={(stream) => {
          void controller
            .beginRecording(stream)
            .catch((err) => {
              // beginRecording already reports errors through the controller.
              void errorMessage(err);
            });
        }}
      />
    );
  }

  if (phase === "recording" || phase === "finishing") {
    return <RecordingView controller={controller} />;
  }

  if (phase === "summary") {
    return <VolunteerSummary detail={summarySession ?? controller.detail} onDone={onExit} />;
  }

  return null;
}
