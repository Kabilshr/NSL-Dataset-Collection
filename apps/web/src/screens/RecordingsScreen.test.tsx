import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Session, VocabularyImport, VocabularySet } from "@nsl/contracts";
import { RecordingsView, type RecordingsViewProps } from "./RecordingsScreen";

const noop = () => undefined;

const set: VocabularySet = {
  id: "set_1",
  name: "Everyday signs",
  createdAtMs: 1,
  updatedAtMs: 2,
  currentVersionId: "ver_2",
  versionNo: 2,
  sourceImportId: "imp_1",
  sourceName: "signs.csv",
  sha256: "a".repeat(64),
  format: "csv",
  signCount: 2,
  selectedSignCount: 2,
  defaultRepetitions: 2,
  totalAttempts: 4,
};

const archivedSet: VocabularySet = {
  ...set,
  id: "set_old",
  name: "Old library",
  archivedAtMs: 5,
};

const imports: VocabularyImport[] = [
  {
    id: "imp_legacy",
    sourceName: "legacy-signs.csv",
    sha256: "b".repeat(64),
    format: "csv",
    rowCount: 2,
    createdAtMs: 1,
  },
];

const session = (overrides: Partial<Session>): Session => ({
  id: "ses_1",
  participantId: "par_1",
  participantCode: "NSL01",
  state: "completed",
  targetRepetitions: 2,
  createdAtMs: 1,
  lastSeq: 1,
  lastEventSeq: 1,
  ...overrides,
});

function baseProps(overrides: Partial<RecordingsViewProps> = {}): RecordingsViewProps {
  return {
    sessions: [
      session({
        id: "ses_set",
        vocabularyOrigin: {
          kind: "set",
          vocabularySetId: "set_1",
          vocabularySetName: "Everyday signs",
          vocabularySetVersion: 2,
          vocabularySetVersionId: "ver_2",
          snapshotLabelCount: 2,
        },
      }),
      session({
        id: "ses_legacy",
        participantCode: "NSL02",
        vocabularyImportId: "imp_legacy",
        vocabularyOrigin: {
          kind: "legacy",
          vocabularyImportId: "imp_legacy",
          vocabularySourceName: "legacy-signs.csv",
          snapshotLabelCount: 2,
        },
      }),
      session({
        id: "ses_missing",
        participantCode: "NSL03",
        vocabularyOrigin: { kind: "missing", snapshotLabelCount: 0 },
      }),
    ],
    sets: [set, archivedSet],
    imports,
    search: "",
    status: "all",
    setFilter: "",
    filterLoading: false,
    filterError: null,
    busy: false,
    onSearch: noop,
    onStatus: noop,
    onSetFilter: noop,
    onOpenVolunteer: noop,
    onReview: noop,
    onFinalize: noop,
    onRetryProcessing: noop,
    onNewRecording: noop,
    ...overrides,
  };
}

describe("Recordings vocabulary origin and set filter", () => {
  it("shows historical origin per recording from origin snapshot or immutable import", () => {
    const html = renderToStaticMarkup(<RecordingsView {...baseProps()} />);
    expect(html).toContain("Vocabulary");
    expect(html).toContain("Everyday signs v2");
    expect(html).toContain("legacy-signs.csv · legacy import");
    expect(html).toContain("Vocabulary not recorded");
  });

  it("offers a set filter with active and archived sets and explains explicit-origin scope", () => {
    const html = renderToStaticMarkup(<RecordingsView {...baseProps()} />);
    expect(html).toContain('aria-label="Filter recordings by vocabulary set"');
    expect(html).toContain("All vocabulary sets");
    expect(html).toContain("Everyday signs");
    expect(html).toContain("Old library (archived)");

    const filtered = renderToStaticMarkup(
      <RecordingsView
        {...baseProps({ setFilter: "set_1", filterLoading: false })}
      />,
    );
    expect(filtered).toContain("Explicit set origin only");
    expect(filtered).toContain("legacy recordings are not assigned to a set");
  });

  it("shows load errors for filtered recordings with a retry path", () => {
    const html = renderToStaticMarkup(
      <RecordingsView {...baseProps({ setFilter: "set_1", filterError: "network down" })} />,
    );
    expect(html).toContain("network down");
    expect(html).toContain("Retry");
  });
});
