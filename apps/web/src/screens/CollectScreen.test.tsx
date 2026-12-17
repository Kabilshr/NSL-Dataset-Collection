import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  Participant,
  ParticipantCollectionHistory,
  Session,
  VocabularySet,
} from "@nsl/contracts";
import { CollectView, type CollectViewProps } from "./CollectScreen";
import { resolveSelectedSet, selectableSetOptions } from "../lib/vocabulary";

const noop = () => undefined;

const activeSet = (overrides: Partial<VocabularySet> = {}): VocabularySet => ({
  id: "set_1",
  name: "Everyday signs",
  createdAtMs: 1,
  updatedAtMs: 2,
  currentVersionId: "ver_7",
  versionNo: 2,
  sourceImportId: "imp_1",
  sourceName: "signs.csv",
  sha256: "a".repeat(64),
  format: "csv",
  signCount: 10,
  selectedSignCount: 5,
  defaultRepetitions: 3,
  totalAttempts: 18,
  ...overrides,
});

const participant: Participant = {
  id: "par_1",
  code: "NSL04",
  name: "Synthetic Volunteer",
  createdAtMs: 10,
};

const history: ParticipantCollectionHistory = {
  sets: [
    { setId: "set_1", setName: "Everyday signs", sessionCount: 2, lastSessionAtMs: 1_700_000_000_000 },
    { setId: "set_old", setName: "Old signs", archived: true, sessionCount: 1 },
  ],
  legacyImports: [
    { importId: "imp_old", sourceName: "old-signs.csv", sessionCount: 1, lastSessionAtMs: 1_600_000_000_000 },
  ],
};

const resumable: Session = {
  id: "ses_resume",
  participantId: "par_9",
  participantCode: "NSL09",
  state: "paused",
  targetRepetitions: 2,
  createdAtMs: 1,
  lastSeq: 1,
  lastEventSeq: 1,
};

function baseProps(overrides: Partial<CollectViewProps> = {}): CollectViewProps {
  const selectedSet = activeSet();
  const sets = [selectedSet];
  const resolution = resolveSelectedSet(sets, selectedSet.id);
  return {
    resolution,
    selectedSetId: selectedSet.id,
    setSearch: "",
    setOptions: selectableSetOptions(sets, selectedSet.id, ""),
    onSetSearch: noop,
    onSelectSet: noop,
    mode: "new",
    onModeChange: noop,
    name: "",
    onNameChange: noop,
    onNameBlur: noop,
    existing: null,
    participantCode: null,
    copied: false,
    onCopy: noop,
    search: "",
    onSearchChange: noop,
    matches: [],
    onSelectExisting: noop,
    onNewPerson: noop,
    history: null,
    historyLoading: false,
    historyError: null,
    resumable: [],
    starting: false,
    error: null,
    onStart: noop,
    onOpenVolunteer: noop,
    onManageSets: noop,
    ...overrides,
  };
}

describe("Collect vocabulary set selector", () => {
  it("shows a searchable selector above the volunteer form with plan and manage link", () => {
    const html = renderToStaticMarkup(<CollectView {...baseProps()} />);
    const selectorIndex = html.indexOf('aria-label="Search vocabulary sets"');
    const formIndex = html.indexOf("New volunteer");
    expect(selectorIndex).toBeGreaterThan(-1);
    expect(formIndex).toBeGreaterThan(-1);
    expect(selectorIndex).toBeLessThan(formIndex);

    expect(html).toContain('aria-label="Search vocabulary sets"');
    expect(html).toContain("<select");
    expect(html).toContain("Everyday signs");
    expect(html).toContain("5 of 10 signs");
    expect(html).toContain("18 attempts");
    expect(html).toContain("~4 min");
    expect(html).toContain('href="#/vocabulary"');
    expect(html).toContain("Manage vocabulary");
    expect(html).not.toContain("Configure vocabulary");
  });

  it("offers only active options in the searchable selector and preserves the stored unavailable choice without auto-switching", () => {
    const archived = activeSet({ id: "set_old", name: "Archived set", archivedAtMs: 5 });
    const live = activeSet();
    const storedSets = [live, archived];
    const resolution = resolveSelectedSet(storedSets, "set_old");
    const html = renderToStaticMarkup(
      <CollectView
        {...baseProps({
          resolution,
          selectedSetId: "set_old",
          setOptions: selectableSetOptions(storedSets, "set_old", ""),
          name: "Entered Name",
          participantCode: "NSL12",
        })}
      />,
    );
    expect(html).toContain("Archived set");
    expect(html).toContain("archived");
    expect(html).toContain('role="alert"');
    expect(html).toContain("Everyday signs");
    // Entered volunteer and reserved participant survive the invalid stored choice.
    expect(html).toContain('value="Entered Name"');
    expect(html).toContain("NSL12");
    const startButton = html.match(/<button[^>]*>Start session<\/button>/)?.[0] ?? "";
    expect(startButton).toContain("disabled");

    const missing = resolveSelectedSet(storedSets, "set_missing");
    const missingHtml = renderToStaticMarkup(
      <CollectView
        {...baseProps({
          resolution: missing,
          selectedSetId: "set_missing",
          setOptions: selectableSetOptions(storedSets, "set_missing", ""),
        })}
      />,
    );
    expect(missingHtml).toContain("Selected set unavailable");
    expect(missingHtml).toContain("unavailable");
    const missingStart = missingHtml.match(/<button[^>]*>Start session<\/button>/)?.[0] ?? "";
    expect(missingStart).toContain("disabled");
  });

  it("shows a configuration link when no set exists and disables start", () => {
    const resolution = resolveSelectedSet([], "");
    const html = renderToStaticMarkup(
      <CollectView
        {...baseProps({
          resolution,
          selectedSetId: "",
          setOptions: [],
        })}
      />,
    );
    expect(html).toContain("Configure vocabulary");
    expect(html).toContain('href="#/vocabulary"');
    const startButton = html.match(/<button[^>]*>Start session<\/button>/)?.[0] ?? "";
    expect(startButton).toContain("disabled");
  });
});

describe("Collect volunteer modes", () => {
  it("keeps New volunteer compact with name, reserved ID and copy", () => {
    const html = renderToStaticMarkup(
      <CollectView {...baseProps({ name: "Sita", participantCode: "NSL12" })} />,
    );
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain("New volunteer");
    expect(html).toContain("Returning volunteer");
    expect(html).toContain("Volunteer name");
    expect(html).toContain("Participant ID");
    expect(html).toContain("NSL12");
    expect(html).toContain("Copy");
    expect(html).not.toContain("Search existing participants");
    // No in-app consent controls.
    expect(html).not.toContain("External consent form signed");
    expect(html).not.toContain("scopeTraining");
  });

  it("separates Returning volunteer search and selected participant", () => {
    const html = renderToStaticMarkup(
      <CollectView
        {...baseProps({
          mode: "returning",
          existing: participant,
          participantCode: participant.code,
          search: "NSL04",
          matches: [participant],
        })}
      />,
    );
    expect(html).toContain("Search existing participants");
    expect(html).toContain("NSL04");
    expect(html).toContain("Synthetic Volunteer");
    expect(html).toContain("Using existing participant");
    expect(html).toContain("New person instead");
    expect(html).not.toContain("Volunteer name");
    // Existing participant selected means start can enable when config is valid.
    const startButton = html.match(/<button[^>]*>Start session<\/button>/)?.[0] ?? "";
    expect(startButton).not.toContain("disabled");
  });
});

describe("Collect participant history", () => {
  it("renders truthful recorded-session history without implying review completion", () => {
    const html = renderToStaticMarkup(
      <CollectView
        {...baseProps({
          mode: "returning",
          existing: participant,
          participantCode: participant.code,
          history,
          resumable: [resumable],
        })}
      />,
    );
    expect(html).toContain("Recorded sessions for NSL04");
    expect(html).toContain("Everyday signs");
    expect(html).toContain("2 recorded sessions");
    expect(html).toContain("Old signs");
    expect(html).toContain("archived");
    expect(html).toContain("old-signs.csv");
    expect(html).toContain("legacy import");
    expect(html).toContain("Recorded sessions only");
    expect(html).not.toContain("Approved");
    expect(html).not.toContain("Reviewed");
    expect(html).not.toContain("Review complete");
    expect(html).toContain("Interrupted session");
    expect(html).toContain("Resume");
  });
});
