import { useCallback, useEffect, useRef, useState } from "react";
import type { VocabularyImportDetail, VocabularyPreview, VocabularySetDetail } from "@nsl/contracts";
import { errorMessage } from "../api/client";
import { useApp } from "../state/AppProvider";
import { Button } from "../components/ui/button";
import {
  AlertDialog,
  AlertDialogActions,
  AlertDialogCancel,
  AlertDialogConfirm,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "../components/ui/alert-dialog";
import {
  buildSetSelections,
  editorValidationError,
  initializeSignDrafts,
} from "../lib/vocabulary";
import {
  createImportQueue,
  type ImportQueueController,
  type ImportQueueItem,
} from "../vocabulary/import-queue";
import {
  ImportQueueView,
  VocabularyLibraryView,
  VocabularySetDetailView,
  type SignEditorState,
} from "../vocabulary/views";

function newRequestId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `vocab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function VocabularyScreen() {
  const {
    api,
    sets,
    setsLoaded,
    selectedSetId,
    setSelectedSetId,
    imports,
    settings,
    refreshSets,
    refreshImports,
    notify,
  } = useApp();

  const [librarySearch, setLibrarySearch] = useState("");
  const [includeArchived, setIncludeArchived] = useState(false);

  const [detailId, setDetailId] = useState<string | null>(null);
  const [detail, setDetail] = useState<VocabularySetDetail | null>(null);
  const [importDetail, setImportDetail] = useState<VocabularyImportDetail | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const detailRequestRef = useRef(0);

  const [editor, setEditor] = useState<SignEditorState>({
    drafts: [],
    defaultRepetitions: "2",
    search: "",
    kind: "all",
  });
  const [rename, setRename] = useState("");
  const [duplicateName, setDuplicateName] = useState("");
  const [duplicateVersionId, setDuplicateVersionId] = useState("");
  const [activeAction, setActiveAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [updateFile, setUpdateFile] = useState<File | null>(null);
  const [updatePreview, setUpdatePreview] = useState<VocabularyPreview | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [confirmArchive, setConfirmArchive] = useState(false);

  const [queueItems, setQueueItems] = useState<ImportQueueItem[]>([]);
  const [queueBusy, setQueueBusy] = useState(false);
  const queueBusyRef = useRef(false);
  const queueRef = useRef<ImportQueueController | null>(null);

  const loadDetail = useCallback(
    async (setId: string) => {
      const requestId = ++detailRequestRef.current;
      setDetailId(setId);
      setDetailError(null);
      setImportError(null);
      setActionError(null);
      setNotice(null);
      setUpdateFile(null);
      setUpdatePreview(null);
      setUpdateError(null);
      setDetailLoading(true);
      try {
        const response = await api.getVocabularySet(setId);
        if (detailRequestRef.current !== requestId) return;
        setDetail(response);
        setRename(response.set.name);
        setDuplicateName(`${response.set.name} copy`.slice(0, 120));
        setDuplicateVersionId(response.set.currentVersionId);
        const currentVersion = response.versions.find(
          (version) => version.id === response.set.currentVersionId,
        );
        const fallbackDefault = String(
          currentVersion?.defaultRepetitions ?? response.set.defaultRepetitions,
        );
        setEditor({
          drafts: [],
          defaultRepetitions: fallbackDefault,
          search: "",
          kind: "all",
        });
        try {
          const imported = await api.getVocabularyImport(response.set.sourceImportId);
          if (detailRequestRef.current !== requestId) return;
          setImportDetail(imported);
          setEditor({
            drafts: initializeSignDrafts(imported.rows, currentVersion?.selections ?? []),
            defaultRepetitions: fallbackDefault,
            search: "",
            kind: "all",
          });
        } catch (err) {
          if (detailRequestRef.current !== requestId) return;
          setImportDetail(null);
          setImportError(errorMessage(err));
        }
      } catch (err) {
        if (detailRequestRef.current !== requestId) return;
        setDetail(null);
        setImportDetail(null);
        setDetailError(errorMessage(err));
      } finally {
        if (detailRequestRef.current === requestId) setDetailLoading(false);
      }
    },
    [api],
  );

  // Open the first available set when the library arrives and nothing is open.
  useEffect(() => {
    if (detailId || !setsLoaded || sets.length === 0) return;
    const first = sets.find((entry) => !entry.archivedAtMs) ?? sets[0];
    if (first) void loadDetail(first.id);
  }, [detailId, setsLoaded, sets, loadDetail]);

  const ensureQueue = useCallback(() => {
    if (!queueRef.current) {
      queueRef.current = createImportQueue({
        api,
        catalog: { sets: [], imports: [] },
        defaultRepetitions: settings.targetRepetitions,
        onChange: (state) => setQueueItems(state.items),
      });
    }
    return queueRef.current;
  }, [api, settings.targetRepetitions]);

  async function handleFiles(files: File[]) {
    if (files.length === 0 || queueBusyRef.current) return;
    const controller = ensureQueue();
    controller.syncCatalog({ sets, imports });
    queueBusyRef.current = true;
    setQueueBusy(true);
    try {
      await controller.enqueue(files);
      await Promise.all([refreshSets(), refreshImports()]);
      const state = controller.getState();
      const lastImported = [...state.items]
        .reverse()
        .find((item) => item.status === "imported" && item.setId);
      if (lastImported?.setId) await loadDetail(lastImported.setId);
    } finally {
      queueBusyRef.current = false;
      setQueueBusy(false);
    }
  }

  async function resolveQueueChoice(itemId: string, choice: "reuse" | "separate") {
    if (queueBusyRef.current) return;
    const controller = ensureQueue();
    controller.syncCatalog({ sets, imports });
    queueBusyRef.current = true;
    setQueueBusy(true);
    try {
      await controller.resolve(itemId, choice);
      await Promise.all([refreshSets(), refreshImports()]);
      const item = controller.getState().items.find((entry) => entry.id === itemId);
      if (
        item?.setId &&
        (item.status === "imported" || item.status === "reused")
      ) {
        await loadDetail(item.setId);
        notify(
          item.status === "reused"
            ? `Reusing existing set “${item.name}”`
            : `Created set “${item.name}”`,
          item.status === "reused" ? "info" : "success",
        );
      }
    } finally {
      queueBusyRef.current = false;
      setQueueBusy(false);
    }
  }

  async function renameSet() {
    if (!detail || activeAction !== null) return;
    const name = rename.trim();
    if (!name) {
      setActionError("Set name is required.");
      return;
    }
    setActiveAction("rename");
    setActionError(null);
    setNotice(null);
    try {
      const updated = await api.renameVocabularySet(detail.set.id, name);
      setDetail((current) => (current ? { ...current, set: updated } : current));
      setRename(updated.name);
      await refreshSets();
      setNotice("Set renamed.");
      notify("Set renamed", "success");
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setActiveAction(null);
    }
  }

  function useForCollection() {
    if (!detail || detail.set.archivedAtMs) return;
    setSelectedSetId(detail.set.id);
    notify(`“${detail.set.name}” selected for collection`, "success");
  }

  async function duplicateSet() {
    if (!detail || activeAction !== null) return;
    const name = duplicateName.trim();
    const sourceVersionId = duplicateVersionId;
    if (!name || !sourceVersionId) return;
    setActiveAction("duplicate");
    setActionError(null);
    setNotice(null);
    try {
      const created = await api.duplicateVocabularySet(detail.set.id, {
        name,
        sourceVersionId,
        clientRequestId: newRequestId(),
      });
      await refreshSets();
      await loadDetail(created.set.id);
      setNotice(`Duplicated as “${created.set.name}” (v${created.set.versionNo}).`);
      notify(`Duplicated set as “${created.set.name}”`, "success");
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setActiveAction(null);
    }
  }

  async function archiveSet() {
    if (!detail || detail.set.archivedAtMs || activeAction !== null) return;
    setActiveAction("archive");
    setActionError(null);
    setNotice(null);
    try {
      const updated = await api.archiveVocabularySet(detail.set.id);
      setDetail((current) => (current ? { ...current, set: updated } : current));
      await refreshSets();
      setNotice("Set archived; historical sessions remain available.");
      notify("Set archived", "success");
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setActiveAction(null);
    }
  }

  async function saveVersion() {
    if (!detail || detail.set.archivedAtMs || activeAction !== null) return;
    const validation = editorValidationError(editor.defaultRepetitions, editor.drafts);
    if (validation) {
      setActionError(validation);
      return;
    }
    const selections = buildSetSelections(editor.drafts);
    setActiveAction("save-version");
    setActionError(null);
    setNotice(null);
    try {
      const updated = await api.createVocabularySetVersion(detail.set.id, {
        expectedCurrentVersionId: detail.set.currentVersionId,
        sourceImportId: detail.set.sourceImportId,
        defaultRepetitions: Number(editor.defaultRepetitions),
        selections,
        clientRequestId: newRequestId(),
      });
      setDetail(updated);
      setRename(updated.set.name);
      setDuplicateVersionId(updated.set.currentVersionId);
      const currentVersion = updated.versions.find(
        (version) => version.id === updated.set.currentVersionId,
      );
      const defaultRepetitions = String(
        currentVersion?.defaultRepetitions ?? updated.set.defaultRepetitions,
      );
      if (importDetail) {
        setEditor((current) => ({
          ...current,
          drafts: initializeSignDrafts(
            importDetail.rows,
            currentVersion?.selections ?? selections,
          ),
          defaultRepetitions,
        }));
      } else {
        setEditor((current) => ({ ...current, defaultRepetitions }));
      }
      await refreshSets();
      setNotice(`Saved as immutable version v${updated.set.versionNo}.`);
      notify(`Saved version v${updated.set.versionNo}`, "success");
    } catch (err) {
      // Keep the user's edits visible; stale versions fail explicitly.
      setActionError(errorMessage(err));
    } finally {
      setActiveAction(null);
    }
  }

  async function updateImportFromFile() {
    if (
      !detail ||
      !updateFile ||
      detail.set.archivedAtMs ||
      activeAction !== null
    ) {
      return;
    }
    setActiveAction("update-import");
    setActionError(null);
    setUpdateError(null);
    setUpdatePreview(null);
    setNotice(null);
    try {
      const preview = await api.previewVocabulary(updateFile, detail.set.id);
      setUpdatePreview(preview);
      if (!preview.valid) {
        setUpdateError("The file has validation errors; the set was not changed.");
        return;
      }
      const createdImport = await api.importVocabulary(updateFile);
      const updated = await api.createVocabularySetVersion(detail.set.id, {
        expectedCurrentVersionId: detail.set.currentVersionId,
        sourceImportId: createdImport.id,
        defaultRepetitions: detail.set.defaultRepetitions,
        selections: preview.rows.map((row) => ({ ordinal: row.ordinal })),
        clientRequestId: newRequestId(),
      });
      await Promise.all([refreshImports(), refreshSets()]);
      await loadDetail(detail.set.id);
      setNotice(`Updated import as immutable version v${updated.set.versionNo}.`);
      notify(`Updated import · version v${updated.set.versionNo}`, "success");
    } catch (err) {
      setUpdateError(errorMessage(err));
      void refreshImports();
    } finally {
      setActiveAction(null);
    }
  }

  return (
    <div className="stack vocab-screen">
      <div className="page-heading">
        <h1>Vocabulary</h1>
      </div>

      <ImportQueueView
        items={queueItems}
        busy={queueBusy}
        onFiles={(files) => void handleFiles(files)}
        onResolve={(itemId, choice) => void resolveQueueChoice(itemId, choice)}
      />

      <VocabularyLibraryView
        sets={sets}
        search={librarySearch}
        includeArchived={includeArchived}
        selectedId={detailId}
        selectedForCollectionId={selectedSetId}
        onSearch={setLibrarySearch}
        onIncludeArchived={setIncludeArchived}
        onOpen={(setId) => void loadDetail(setId)}
        onUse={(setId) => {
          setSelectedSetId(setId);
          const match = sets.find((entry) => entry.id === setId);
          notify(`${match?.name ?? "Set"} selected for collection`, "success");
        }}
      />

      {detailLoading ? <p className="hint">Loading set…</p> : null}
      {detailError ? (
        <div className="banner banner-error" role="alert">
          <span>{detailError}</span>
        </div>
      ) : null}
      {detail ? (
        <VocabularySetDetailView
          detail={detail}
          importDetail={importDetail}
          importError={importError}
          editor={editor}
          rename={rename}
          duplicateName={duplicateName}
          duplicateVersionId={duplicateVersionId}
          selectedForCollection={selectedSetId === detail.set.id}
          activeAction={activeAction}
          error={actionError}
          notice={notice}
          updateFile={updateFile}
          updatePreview={updatePreview}
          updateError={updateError}
          onRenameChange={setRename}
          onRename={() => void renameSet()}
          onUse={useForCollection}
          onDuplicateNameChange={setDuplicateName}
          onDuplicateVersionChange={setDuplicateVersionId}
          onDuplicate={() => void duplicateSet()}
          onArchive={() => setConfirmArchive(true)}
          onDefaultRepetitionsChange={(value) =>
            setEditor((current) => ({ ...current, defaultRepetitions: value }))
          }
          onSignSearchChange={(value) =>
            setEditor((current) => ({ ...current, search: value }))
          }
          onSignKindChange={(kind) => setEditor((current) => ({ ...current, kind }))}
          onDraftChange={(ordinal, patch) =>
            setEditor((current) => ({
              ...current,
              drafts: current.drafts.map((draft) =>
                draft.row.ordinal === ordinal ? { ...draft, ...patch } : draft,
              ),
            }))
          }
          onSaveVersion={() => void saveVersion()}
          onUpdateFile={(file) => {
            setUpdateFile(file);
            setUpdatePreview(null);
            setUpdateError(null);
          }}
          onUpdateImport={() => void updateImportFromFile()}
        />
      ) : !detailLoading && sets.length > 0 ? (
        <p className="hint">Select a set to view its versions or edit its signs.</p>
      ) : null}

      <AlertDialog
        open={confirmArchive}
        onOpenChange={(open) => {
          if (!open) setConfirmArchive(false);
        }}
      >
        <AlertDialogContent>
          <AlertDialogTitle>Archive this vocabulary set?</AlertDialogTitle>
          <AlertDialogDescription>
            Archived sets cannot start new sessions or receive new versions. Existing sessions, recordings
            and exports remain available. This interface does not offer unarchive or delete.
          </AlertDialogDescription>
          <AlertDialogActions>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogConfirm
              onClick={() => {
                setConfirmArchive(false);
                void archiveSet();
              }}
            >
              Archive set
            </AlertDialogConfirm>
          </AlertDialogActions>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

// Keep the shared button import available for future compact row actions in this
// screen's own wrapper without adding a second button implementation.
void Button;
