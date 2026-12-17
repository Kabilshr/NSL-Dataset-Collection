import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  VocabularyImportDetail,
  VocabularyPreview,
  VocabularySetDetail,
} from "@nsl/contracts";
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
import { ImportDialog } from "../vocabulary/ImportDialog";
import {
  VocabularyLibraryView,
  VocabularySetDetailView,
  VocabularyUnavailableView,
  type SignEditorState,
} from "../vocabulary/views";
import {
  DetailsDialog,
  DuplicateSetDialog,
  RenameSetDialog,
  UpdateImportDialog,
  VersionHistoryDialog,
} from "../vocabulary/SetDialogs";
import {
  displaySetName,
  editorIsDirty,
  filterSignDrafts,
  resetEditorToVersion,
  showTypeFilter,
  type VocabularyLibraryDialogAction,
} from "../vocabulary/presentation";
import { vocabularyHash } from "../vocabulary/routes";

type EditorDialog = "rename" | "duplicate" | "update" | "history" | "details" | null;

export interface VocabularyScreenProps {
  /** Route-owned set id from `#/vocabulary/<encodedSetId>`; null is the library route. */
  setId?: string | null;
  /** Guarded hash navigation supplied by the shell. */
  onNavigate?: (hash: string) => void;
  /** Reports unsaved editor changes so the shell can guard route changes. */
  onDirtyChange?: (dirty: boolean) => void;
}

function newRequestId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `vocab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function VocabularyScreen({
  setId = null,
  onNavigate,
  onDirtyChange,
}: VocabularyScreenProps = {}) {
  const {
    api,
    sets,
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

  const [detail, setDetail] = useState<VocabularySetDetail | null>(null);
  const [importDetail, setImportDetail] = useState<VocabularyImportDetail | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const detailRequestRef = useRef(0);
  const [libraryActionDetail, setLibraryActionDetail] = useState<VocabularySetDetail | null>(null);
  const libraryActionRequestRef = useRef(0);
  const pendingActionRef = useRef<{
    setId: string;
    action: VocabularyLibraryDialogAction;
  } | null>(null);
  const archiveSubmittingRef = useRef(false);
  const archiveOpenerRef = useRef<HTMLElement | null>(null);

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
  const activeActionRef = useRef<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [updateFile, setUpdateFile] = useState<File | null>(null);
  const [updatePreview, setUpdatePreview] = useState<VocabularyPreview | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [dialog, setDialog] = useState<EditorDialog>(null);
  const [importOpen, setImportOpen] = useState(false);

  const [queueItems, setQueueItems] = useState<ImportQueueItem[]>([]);
  const [queueBusy, setQueueBusy] = useState(false);
  const queueBusyRef = useRef(false);
  const queueRef = useRef<ImportQueueController | null>(null);

  const navigate = useCallback(
    (hash: string) => {
      if (onNavigate) {
        onNavigate(hash);
        return;
      }
      if (typeof window !== "undefined") window.location.hash = hash;
    },
    [onNavigate],
  );

  function clearLibraryAction() {
    libraryActionRequestRef.current += 1;
    pendingActionRef.current = null;
    setLibraryActionDetail(null);
    setDialog(null);
    setConfirmArchive(false);
    setActionError(null);
    setUpdateFile(null);
    setUpdatePreview(null);
    setUpdateError(null);
  }

  function closeManagedDialog() {
    if (!setId) {
      clearLibraryAction();
      return;
    }
    setDialog(null);
  }

  function handleDialogOpenChange(open: boolean) {
    if (!open) closeManagedDialog();
  }

  function captureArchiveOpener() {
    if (typeof document === "undefined") {
      archiveOpenerRef.current = null;
      return;
    }
    const active = document.activeElement;
    archiveOpenerRef.current = active instanceof HTMLElement ? active : null;
  }

  const openDialogForAction = useCallback(
    (action: VocabularyLibraryDialogAction, targetDetail: VocabularySetDetail) => {
      setActionError(null);
      if (action === "rename") {
        setRename(targetDetail.set.name);
        setDialog("rename");
        return;
      }
      if (action === "duplicate") {
        setDuplicateName(`${targetDetail.set.name} copy`.slice(0, 120));
        setDuplicateVersionId(targetDetail.set.currentVersionId);
        setDialog("duplicate");
        return;
      }
      if (action === "update") {
        setUpdateFile(null);
        setUpdatePreview(null);
        setUpdateError(null);
        setDialog("update");
        return;
      }
      if (action === "history") {
        setDialog("history");
        return;
      }
      if (action === "details") {
        setDialog("details");
        return;
      }
      setDialog(null);
      setConfirmArchive(true);
    },
    [],
  );

  const loadDetail = useCallback(
    async (setIdToLoad: string) => {
      const requestId = ++detailRequestRef.current;
      setDetail(null);
      setImportDetail(null);
      setDetailError(null);
      setImportError(null);
      setActionError(null);
      setNotice(null);
      setUpdateFile(null);
      setUpdatePreview(null);
      setUpdateError(null);
      setDialog(null);
      setConfirmArchive(false);
      try {
        const response = await api.getVocabularySet(setIdToLoad);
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
          setEditor((current) => ({
            ...current,
            drafts: initializeSignDrafts(imported.rows, currentVersion?.selections ?? []),
            defaultRepetitions: fallbackDefault,
          }));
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
      }
    },
    [api],
  );

  // Library-hosted management actions load their target set without changing
  // the `#/vocabulary` route or the active collection selection.
  const loadLibraryActionDetail = useCallback(
    async (setIdToLoad: string, action: VocabularyLibraryDialogAction) => {
      const requestId = ++libraryActionRequestRef.current;
      pendingActionRef.current = { setId: setIdToLoad, action };
      setLibraryActionDetail(null);
      setDialog(null);
      setConfirmArchive(false);
      setActionError(null);
      setUpdateFile(null);
      setUpdatePreview(null);
      setUpdateError(null);
      setNotice(null);
      try {
        const response = await api.getVocabularySet(setIdToLoad);
        if (libraryActionRequestRef.current !== requestId) return;
        if (pendingActionRef.current?.setId !== setIdToLoad) return;
        pendingActionRef.current = null;
        setLibraryActionDetail(response);
        openDialogForAction(action, response);
      } catch (err) {
        if (libraryActionRequestRef.current !== requestId) return;
        pendingActionRef.current = null;
        setLibraryActionDetail(null);
        setActionError(errorMessage(err));
      }
    },
    [api, openDialogForAction],
  );

  // Route-owned detail loading; no auto-open of the first set.
  useEffect(() => {
    libraryActionRequestRef.current += 1;
    pendingActionRef.current = null;
    setLibraryActionDetail(null);
    if (!setId) {
      detailRequestRef.current += 1;
      archiveSubmittingRef.current = false;
      setDetail(null);
      setImportDetail(null);
      setDetailError(null);
      setImportError(null);
      setActionError(null);
      setNotice(null);
      setUpdateFile(null);
      setUpdatePreview(null);
      setUpdateError(null);
      setDialog(null);
      setConfirmArchive(false);
      setEditor({
        drafts: [],
        defaultRepetitions: "2",
        search: "",
        kind: "all",
      });
      return;
    }
    void loadDetail(setId);
  }, [setId, loadDetail]);

  useEffect(
    () => () => {
      detailRequestRef.current += 1;
      libraryActionRequestRef.current += 1;
    },
    [],
  );

  const routeDetail = setId && detail && detail.set.id === setId ? detail : null;
  const managementDetail = routeDetail ?? libraryActionDetail;
  const dirty = useMemo(
    () => (routeDetail ? editorIsDirty(editor, routeDetail, importDetail) : false),
    [routeDetail, importDetail, editor],
  );

  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  useEffect(() => {
    if (!dirty || typeof window === "undefined") return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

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
      await controller.stage(files);
    } finally {
      queueBusyRef.current = false;
      setQueueBusy(false);
    }
  }

  function renameQueueItem(itemId: string, name: string) {
    if (queueBusyRef.current) return;
    const controller = ensureQueue();
    controller.syncCatalog({ sets, imports });
    controller.rename(itemId, name);
  }

  function removeQueueItem(itemId: string) {
    if (queueBusyRef.current) return;
    const controller = ensureQueue();
    controller.syncCatalog({ sets, imports });
    controller.remove(itemId);
  }

  function resolveQueueChoice(itemId: string, choice: "reuse" | "separate") {
    if (queueBusyRef.current) return;
    const controller = ensureQueue();
    controller.syncCatalog({ sets, imports });
    controller.resolve(itemId, choice);
  }

  async function importReady() {
    if (queueBusyRef.current) return;
    const controller = ensureQueue();
    controller.syncCatalog({ sets, imports });
    queueBusyRef.current = true;
    setQueueBusy(true);
    try {
      await controller.importReady();
      await Promise.all([refreshSets(), refreshImports()]);
      // No automatic navigation: the library updates behind the dialog.
    } finally {
      queueBusyRef.current = false;
      setQueueBusy(false);
    }
  }

  function openDialog(next: Exclude<EditorDialog, null>) {
    if (!routeDetail) return;
    openDialogForAction(next, routeDetail);
  }

  function openLibraryAction(setIdToOpen: string, action: VocabularyLibraryDialogAction) {
    if (action === "archive") captureArchiveOpener();
    void loadLibraryActionDetail(setIdToOpen, action);
  }

  async function renameSet() {
    const target = managementDetail;
    if (!target || activeActionRef.current !== null) return;
    const name = rename.trim();
    if (!name) {
      setActionError("Set name is required.");
      return;
    }
    activeActionRef.current = "rename";
    setActiveAction("rename");
    setActionError(null);
    setNotice(null);
    try {
      const updated = await api.renameVocabularySet(target.set.id, name);
      if (routeDetail) {
        setDetail((current) => (current ? { ...current, set: updated } : current));
      }
      setRename(updated.name);
      await refreshSets();
      setNotice("Set renamed.");
      notify("Set renamed", "success");
      closeManagedDialog();
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      activeActionRef.current = null;
      setActiveAction(null);
    }
  }

  function useForCollection() {
    if (!routeDetail || routeDetail.set.archivedAtMs) return;
    setSelectedSetId(routeDetail.set.id);
    notify(`“${displaySetName(routeDetail.set)}” selected for collection`, "success");
  }

  async function duplicateSet() {
    const target = managementDetail;
    if (!target || activeActionRef.current !== null) return;
    const name = duplicateName.trim();
    const sourceVersionId = duplicateVersionId;
    if (!name || !sourceVersionId) return;
    activeActionRef.current = "duplicate";
    setActiveAction("duplicate");
    setActionError(null);
    setNotice(null);
    try {
      const created = await api.duplicateVocabularySet(target.set.id, {
        name,
        sourceVersionId,
        clientRequestId: newRequestId(),
      });
      await refreshSets();
      const createdName = displaySetName(created.set);
      setNotice(`Duplicated as “${createdName}” (v${created.set.versionNo}).`);
      notify(`Duplicated set as “${createdName}”`, "success");
      if (setId) {
        setDialog(null);
        navigate(vocabularyHash(created.set.id));
      } else {
        closeManagedDialog();
      }
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      activeActionRef.current = null;
      setActiveAction(null);
    }
  }

  async function archiveSet() {
    const target = managementDetail;
    if (!target || target.set.archivedAtMs || activeActionRef.current !== null) return;
    if (selectedSetId === target.set.id) {
      setActionError("In use for collection. Select another set first.");
      return;
    }
    if (dirty) {
      setActionError("Save or discard changes before archiving.");
      return;
    }
    activeActionRef.current = "archive";
    setActiveAction("archive");
    setActionError(null);
    setNotice(null);
    try {
      const updated = await api.archiveVocabularySet(target.set.id);
      if (routeDetail) {
        setDetail((current) => (current ? { ...current, set: updated } : current));
      }
      await refreshSets();
      setNotice("Set archived; historical sessions remain available.");
      notify("Set archived", "success");
      if (!setId) closeManagedDialog();
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      activeActionRef.current = null;
      setActiveAction(null);
    }
  }

  async function saveVersion() {
    if (!detail || detail.set.archivedAtMs || activeActionRef.current !== null) return;
    const validation = editorValidationError(editor.defaultRepetitions, editor.drafts);
    if (validation) {
      setActionError(validation);
      return;
    }
    const selections = buildSetSelections(editor.drafts);
    activeActionRef.current = "save-version";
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
      activeActionRef.current = null;
      setActiveAction(null);
    }
  }

  function discardChanges() {
    if (!detail) return;
    setEditor((current) => resetEditorToVersion(current, detail, importDetail));
    setActionError(null);
    setNotice("Changes discarded.");
  }

  function setVisibleInclude(include: boolean) {
    setEditor((current) => {
      const kindFilterActive = showTypeFilter(importDetail?.rows ?? []);
      const kind = kindFilterActive ? current.kind : "all";
      const visibleOrdinals = new Set(
        filterSignDrafts(current.drafts, current.search, kind).map((draft) => draft.row.ordinal),
      );
      return {
        ...current,
        drafts: current.drafts.map((draft) =>
          visibleOrdinals.has(draft.row.ordinal) ? { ...draft, include } : draft,
        ),
      };
    });
  }

  async function updateImportFromFile() {
    const target = managementDetail;
    if (
      !target ||
      !updateFile ||
      target.set.archivedAtMs ||
      activeActionRef.current !== null
    ) {
      return;
    }
    if (dirty) {
      setUpdateError("Save or discard changes before updating the import.");
      return;
    }
    activeActionRef.current = "update-import";
    setActiveAction("update-import");
    setActionError(null);
    setUpdateError(null);
    setUpdatePreview(null);
    setNotice(null);
    try {
      const preview = await api.previewVocabulary(updateFile, target.set.id);
      setUpdatePreview(preview);
      if (!preview.valid) {
        setUpdateError("The file has validation errors; the set was not changed.");
        return;
      }
      const createdImport = await api.importVocabulary(updateFile);
      const updated = await api.createVocabularySetVersion(target.set.id, {
        expectedCurrentVersionId: target.set.currentVersionId,
        sourceImportId: createdImport.id,
        defaultRepetitions: target.set.defaultRepetitions,
        selections: preview.rows.map((row) => ({ ordinal: row.ordinal })),
        clientRequestId: newRequestId(),
      });
      await Promise.all([refreshImports(), refreshSets()]);
      if (setId) {
        setDialog(null);
        await loadDetail(target.set.id);
        setNotice(`Updated import as immutable version v${updated.set.versionNo}.`);
        notify(`Updated import · version v${updated.set.versionNo}`, "success");
      } else {
        notify(`Updated import · version v${updated.set.versionNo}`, "success");
        closeManagedDialog();
      }
    } catch (err) {
      setUpdateError(errorMessage(err));
      void refreshImports();
    } finally {
      activeActionRef.current = null;
      setActiveAction(null);
    }
  }

  const currentError = routeDetail ? null : detailError;
  const loadingDetail = Boolean(setId) && !routeDetail && !currentError;

  return (
    <div className="stack vocab-screen">
      {!setId ? (
        <div className="page-heading">
          <h1>Vocabulary</h1>
          <Button type="button" variant="primary" onClick={() => setImportOpen(true)}>
            Import files
          </Button>
        </div>
      ) : null}

      {!setId ? (
        <>
          {actionError && dialog === null && !confirmArchive ? (
            <div className="banner banner-error" role="alert">
              <span>{actionError}</span>
            </div>
          ) : null}
          <VocabularyLibraryView
            sets={sets}
            search={librarySearch}
            includeArchived={includeArchived}
            selectedForCollectionId={selectedSetId}
            onSearch={setLibrarySearch}
            onIncludeArchived={setIncludeArchived}
            onClearSearch={() => setLibrarySearch("")}
            onOpen={(setIdToOpen) => navigate(vocabularyHash(setIdToOpen))}
            onUse={(setIdToUse) => {
              setSelectedSetId(setIdToUse);
              const match = sets.find((entry) => entry.id === setIdToUse);
              notify(`${match ? displaySetName(match) : "Set"} selected for collection`, "success");
            }}
            onOpenAction={openLibraryAction}
          />
        </>
      ) : (
        <>
          {loadingDetail ? (
            <p className="hint" role="status">
              Loading set…
            </p>
          ) : null}
          {currentError ? (
            <div className="banner banner-error" role="alert">
              <span>{currentError}</span>
            </div>
          ) : null}
          {routeDetail ? (
            <VocabularySetDetailView
              detail={routeDetail}
              importDetail={importDetail}
              importError={importError}
              editor={editor}
              selectedForCollection={selectedSetId === routeDetail.set.id}
              dirty={dirty}
              activeAction={activeAction}
              error={actionError}
              notice={notice}
              onBack={() => navigate(vocabularyHash(null))}
              onUse={useForCollection}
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
              onSetVisibleInclude={setVisibleInclude}
              onSaveVersion={() => void saveVersion()}
              onDiscard={discardChanges}
              onOpenRename={() => openDialog("rename")}
              onOpenDuplicate={() => openDialog("duplicate")}
              onOpenUpdateImport={() => openDialog("update")}
              onOpenVersionHistory={() => openDialog("history")}
              onOpenDetails={() => openDialog("details")}
              onArchive={() => {
                captureArchiveOpener();
                setConfirmArchive(true);
              }}
            />
          ) : !loadingDetail ? (
            <VocabularyUnavailableView onBack={() => navigate(vocabularyHash(null))} />
          ) : null}
        </>
      )}

      <ImportDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        items={queueItems}
        busy={queueBusy}
        onFiles={(files) => void handleFiles(files)}
        onRemove={removeQueueItem}
        onNameChange={renameQueueItem}
        onResolve={resolveQueueChoice}
        onImport={() => void importReady()}
      />

      {managementDetail ? (
        <>
          <RenameSetDialog
            open={dialog === "rename"}
            onOpenChange={handleDialogOpenChange}
            name={rename}
            onNameChange={setRename}
            busy={activeAction !== null}
            error={actionError}
            onSubmit={() => void renameSet()}
          />
          <DuplicateSetDialog
            open={dialog === "duplicate"}
            onOpenChange={handleDialogOpenChange}
            name={duplicateName}
            onNameChange={setDuplicateName}
            versionId={duplicateVersionId}
            onVersionChange={setDuplicateVersionId}
            versions={managementDetail.versions}
            currentVersionId={managementDetail.set.currentVersionId}
            busy={activeAction !== null}
            error={actionError}
            onSubmit={() => void duplicateSet()}
          />
          <UpdateImportDialog
            open={dialog === "update"}
            onOpenChange={handleDialogOpenChange}
            file={updateFile}
            onFileChange={(file) => {
              setUpdateFile(file);
              setUpdatePreview(null);
              setUpdateError(null);
            }}
            preview={updatePreview}
            error={updateError}
            busy={activeAction !== null}
            archived={Boolean(managementDetail.set.archivedAtMs)}
            onSubmit={() => void updateImportFromFile()}
          />
          <VersionHistoryDialog
            open={dialog === "history"}
            onOpenChange={handleDialogOpenChange}
            versions={managementDetail.versions}
            currentVersionId={managementDetail.set.currentVersionId}
          />
          <DetailsDialog
            open={dialog === "details"}
            onOpenChange={handleDialogOpenChange}
            detail={managementDetail}
          />
        </>
      ) : null}

      <AlertDialog
        open={confirmArchive}
        onOpenChange={(open) => {
          if (open) return;
          setConfirmArchive(false);
          if (!setId && !archiveSubmittingRef.current) clearLibraryAction();
        }}
      >
        <AlertDialogContent
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const opener = archiveOpenerRef.current;
            archiveOpenerRef.current = null;
            if (opener?.isConnected) opener.focus();
          }}
        >
          <AlertDialogTitle>Archive this vocabulary set?</AlertDialogTitle>
          <AlertDialogDescription>
            Archived sets cannot start new sessions or receive new versions. Existing sessions,
            recordings and exports remain available. This interface does not offer unarchive or
            delete.
          </AlertDialogDescription>
          <AlertDialogActions>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogConfirm
              onClick={() => {
                archiveSubmittingRef.current = true;
                setConfirmArchive(false);
                void archiveSet().finally(() => {
                  archiveSubmittingRef.current = false;
                });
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
