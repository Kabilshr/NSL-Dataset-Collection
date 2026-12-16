import type { SessionDetail, Settings } from "@nsl/contracts";
import { estimateDurationMs, sessionPlan } from "../lib/session-math";
import { formatDuration } from "../lib/format";
import { Button } from "../components/ui/button";

const INTRO = [
  {
    ne: "देखाइएको संकेत गर्नुहोस्।",
    en: "Perform the displayed sign.",
  },
  {
    ne: "संकेत पूरा भएपछि ‘अर्को’ थिच्नुहोस्।",
    en: "Press Next after completing the sign.",
  },
  {
    ne: "अर्को संकेत गर्नुअघि हातलाई आराम दिनुहोस्।",
    en: "Relax your hands before performing the next sign.",
  },
];

export function VolunteerIntro({
  session,
  settings,
  onStart,
  error,
  startDisabled = false,
}: {
  session: SessionDetail;
  settings: Settings;
  onStart: () => void;
  error: string | null;
  startDisabled?: boolean;
}) {
  const plan = sessionPlan(session);
  const reps = plan.totalRepetitions || (session.labels?.length ?? 0) * settings.targetRepetitions;
  const contact = settings.contactEmail?.trim();
  return (
    <div className="center-screen">
      <div className="center-card card stack">
        <h1>स्वागत छ / Welcome</h1>
        <div className="intro-lines">
          {INTRO.map((line) => (
            <p key={line.ne}>
              <span className="intro-ne" lang="ne">
                {line.ne}
              </span>
              <br />
              <span className="intro-en">{line.en}</span>
            </p>
          ))}
        </div>
        <p className="intro-en">रेकर्डिङ सम्पूर्ण सत्रभरि चलिरहन्छ / Recording continues throughout the session.</p>
        <div className="notice" lang="en">
          यो रेकर्डिङ शैक्षिक अनुसन्धानका लागि प्रयोग हुनेछ र डेटासेटका रूपमा प्रकाशित हुनसक्छ।
          <br />
          Recordings are used for academic research and may be published as part of a dataset. Formal consent is
          managed separately by the research team.
          {contact ? (
            <>
              <br />
              डेटा फिर्ताका लागि सम्पर्क: {contact} — For data withdrawal requests: {contact}
            </>
          ) : null}
        </div>
        <dl className="completion-stats">
          <div>
            <dt className="stat-label">संकेत / Signs</dt>
            <dd className="stat-value">{session.labels?.length ?? 0}</dd>
          </div>
          <div>
            <dt className="stat-label">दोहोर्याउने / Repetitions</dt>
            <dd className="stat-value">{reps}</dd>
          </div>
          <div>
            <dt className="stat-label">अनुमानित समय / Est. time</dt>
            <dd className="stat-value" style={{ fontSize: 18 }}>
              {formatDuration(estimateDurationMs({ totalRepetitions: reps }))}
            </dd>
          </div>
        </dl>
        {error ? (
          <p role="alert" style={{ color: "var(--bad)" }}>
            {error}
          </p>
        ) : null}
        <Button type="button" variant="primary" size="lg" onClick={onStart} disabled={startDisabled}>
          सुरु गर्नुहोस् / Start
        </Button>
      </div>
    </div>
  );
}
