import type {
  VocabularyImport,
  VocabularyIssue,
  VocabularyPreview,
  VocabularySet,
  VocabularySetCreate,
  VocabularySetDetail,
} from "@nsl/contracts";
import { errorMessage } from "../api/client";
import { setNameFromFile, uniqueSetName } from "../lib/vocabulary";

export interface ImportQueueApi {
  previewVocabulary(file: File, targetSetId?: string): Promise<VocabularyPreview>;
  importVocabulary(file: File): Promise<VocabularyImport>;
  createVocabularySet(input: VocabularySetCreate): Promise<VocabularySetDetail>;
}

export interface QueueCatalog {
  sets: VocabularySet[];
  imports: VocabularyImport[];
}

export interface DuplicateMatch {
  existingSetId?: string;
  existingSetName?: string;
  existingImportId?: string;
}

export type ImportQueueStatus =
  | "pending"
  | "previewing"
  | "importing"
  | "needs-choice"
  | "imported"
  | "reused"
  | "invalid"
  | "error";

export interface ImportQueueItem {
  id: string;
  file: File;
  fileName: string;
  /** Display name proposed for the created or reused set. */
  name: string;
  status: ImportQueueStatus;
  preview?: VocabularyPreview;
  issues: VocabularyIssue[];
  error?: string;
  message?: string;
  setId?: string;
  duplicate?: DuplicateMatch;
  /** True once this file required an explicit same-SHA decision. */
  hadChoice?: boolean;
}

export interface ImportQueueState {
  items: ImportQueueItem[];
  catalog: QueueCatalog;
}

export interface ImportQueueSummary {
  total: number;
  imported: number;
  reused: number;
  invalid: number;
  failed: number;
  needsChoice: number;
  pending: number;
  successes: number;
  text: string;
}

export function findDuplicateImport(
  sets: readonly VocabularySet[],
  imports: readonly VocabularyImport[],
  sha256: string,
): DuplicateMatch | null {
  const matchingSet = sets.find((entry) => entry.sha256 === sha256);
  const matchingImport = imports.find((entry) => entry.sha256 === sha256);
  if (!matchingSet && !matchingImport) return null;
  const match: DuplicateMatch = {};
  if (matchingSet) {
    match.existingSetId = matchingSet.id;
    match.existingSetName = matchingSet.name;
    match.existingImportId = matchingSet.sourceImportId;
  }
  if (matchingImport && !match.existingImportId) match.existingImportId = matchingImport.id;
  return match;
}

export function summarizeImportQueue(items: readonly ImportQueueItem[]): ImportQueueSummary {
  const count = (status: ImportQueueStatus) => items.filter((item) => item.status === status).length;
  const imported = count("imported");
  const reused = count("reused");
  const invalid = count("invalid");
  const failed = count("error");
  const needsChoice = count("needs-choice");
  const pending = items.filter(
    (item) => item.status === "pending" || item.status === "previewing" || item.status === "importing",
  ).length;
  const successes = imported + reused;
  const total = items.length;
  if (total === 0) {
    return { total, imported, reused, invalid, failed, needsChoice, pending, successes, text: "" };
  }
  const parts = [`${successes} of ${total} file${total === 1 ? "" : "s"} succeeded`];
  if (imported > 0) parts.push(`${imported} imported`);
  if (reused > 0) parts.push(`${reused} reused`);
  if (invalid > 0) parts.push(`${invalid} invalid`);
  if (failed > 0) parts.push(`${failed} failed`);
  if (needsChoice > 0) parts.push(`${needsChoice} need${needsChoice === 1 ? "s" : ""} a choice`);
  if (pending > 0) parts.push(`${pending} pending`);
  return {
    total,
    imported,
    reused,
    invalid,
    failed,
    needsChoice,
    pending,
    successes,
    text: parts.join(" · "),
  };
}

export interface ImportQueueOptions {
  api: ImportQueueApi;
  catalog: QueueCatalog;
  defaultRepetitions: number;
  nextId?: () => string;
  nextRequestId?: () => string;
  /** Called after every observable queue/catalog change. */
  onChange?: (state: ImportQueueState) => void;
}

function defaultRequestId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `vocab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function validDefaultRepetitions(value: number): number {
  return Number.isInteger(value) && value >= 1 && value <= 20 ? value : 2;
}

function cloneState(state: ImportQueueState): ImportQueueState {
  return {
    items: state.items.map((item) => ({
      ...item,
      issues: [...item.issues],
      ...(item.duplicate ? { duplicate: { ...item.duplicate } } : {}),
    })),
    catalog: {
      sets: [...state.catalog.sets],
      imports: [...state.catalog.imports],
    },
  };
}

/**
 * Sequential, bounded-concurrency-one import queue. Each upload/preview/
 * set-version request runs through one serial chain, one file at a time.
 * Same-SHA files stop at `needs-choice` until the caller explicitly chooses
 * reuse or a separate set; same filenames with different content get unique
 * display names and never overwrite existing sets.
 */
export class ImportQueueController {
  private state: ImportQueueState;
  private readonly api: ImportQueueApi;
  private readonly defaultRepetitions: number;
  private readonly nextId: () => string;
  private readonly nextRequestId: () => string;
  private readonly listeners = new Set<(state: ImportQueueState) => void>();
  private chain: Promise<void> = Promise.resolve();
  private idCounter = 0;

  constructor(options: ImportQueueOptions) {
    this.api = options.api;
    this.defaultRepetitions = validDefaultRepetitions(options.defaultRepetitions);
    this.idCounter = options.catalog.sets.length + options.catalog.imports.length + 1;
    this.nextId =
      options.nextId ??
      (() => {
        this.idCounter += 1;
        return `queue-${Date.now().toString(36)}-${this.idCounter}`;
      });
    this.nextRequestId = options.nextRequestId ?? defaultRequestId;
    this.state = {
      items: [],
      catalog: {
        sets: [...options.catalog.sets],
        imports: [...options.catalog.imports],
      },
    };
    if (options.onChange) this.listeners.add(options.onChange);
  }

  getState(): ImportQueueState {
    return cloneState(this.state);
  }

  subscribe(listener: (state: ImportQueueState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    const snapshot = this.getState();
    for (const listener of this.listeners) listener(snapshot);
  }

  /** Merge the latest server-side sets/imports while keeping queue-created records. */
  syncCatalog(catalog: QueueCatalog): void {
    const sets = new Map(this.state.catalog.sets.map((entry) => [entry.id, entry]));
    for (const entry of catalog.sets) sets.set(entry.id, entry);
    const imports = new Map(this.state.catalog.imports.map((entry) => [entry.id, entry]));
    for (const entry of catalog.imports) imports.set(entry.id, entry);
    this.state.catalog = {
      sets: [...sets.values()],
      imports: [...imports.values()],
    };
  }

  private updateItem(id: string, patch: Partial<ImportQueueItem>): void {
    this.state.items = this.state.items.map((item) =>
      item.id === id ? { ...item, ...patch } : item,
    );
    this.emit();
  }

  private schedule(operation: () => Promise<void>): Promise<void> {
    const run = this.chain.then(operation, operation);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Add files and resolve once every newly added file has been processed or awaits a choice. */
  enqueue(files: readonly File[]): Promise<void> {
    if (files.length === 0) return Promise.resolve();
    const existingNames = new Set<string>([
      ...this.state.catalog.sets.map((entry) => entry.name),
      ...this.state.items.map((item) => item.name),
    ]);
    const added: ImportQueueItem[] = files.map((file) => {
      const base = setNameFromFile(file.name);
      const name = uniqueSetName(base, existingNames);
      existingNames.add(name);
      return {
        id: this.nextId(),
        file,
        fileName: file.name,
        name,
        status: "pending",
        issues: [],
      };
    });
    this.state.items = [...this.state.items, ...added];
    this.emit();
    return this.schedule(async () => {
      for (const item of added) {
        if (!this.state.items.some((entry) => entry.id === item.id)) continue;
        await this.processOne(item.id);
      }
    });
  }

  /** Resolve a `needs-choice` item explicitly. */
  resolve(itemId: string, choice: "reuse" | "separate"): Promise<void> {
    return this.schedule(async () => {
      const item = this.state.items.find((entry) => entry.id === itemId);
      if (!item || item.status !== "needs-choice") return;
      try {
        if (choice === "reuse" && item.duplicate?.existingSetId) {
          this.updateItem(item.id, {
            status: "reused",
            setId: item.duplicate.existingSetId,
            name: item.duplicate.existingSetName ?? item.name,
            message: `Reused existing set “${item.duplicate.existingSetName ?? item.duplicate.existingSetId}”`,
          });
          return;
        }
        if (choice === "reuse" && item.duplicate?.existingImportId) {
          await this.createSetFromImport(item.id, item.duplicate.existingImportId);
          return;
        }
        if (choice === "separate") {
          if (item.duplicate?.existingSetId && item.duplicate.existingImportId) {
            // Reuse the immutable import rows for an independent new set.
            await this.createSetFromImport(item.id, item.duplicate.existingImportId);
            return;
          }
          if (item.duplicate?.existingImportId) {
            // An import without a set yet: importing separately creates its own immutable import.
            await this.importAndCreateSet(item.id);
            return;
          }
          await this.importAndCreateSet(item.id);
        }
      } catch (error) {
        this.updateItem(item.id, { status: "error", error: errorMessage(error) });
      }
    });
  }

  private async processOne(itemId: string): Promise<void> {
    const item = this.state.items.find((entry) => entry.id === itemId);
    if (!item) return;
    this.updateItem(item.id, { status: "previewing", error: undefined, message: undefined });
    let preview: VocabularyPreview;
    try {
      preview = await this.api.previewVocabulary(item.file);
    } catch (error) {
      this.updateItem(item.id, { status: "error", error: errorMessage(error) });
      return;
    }
    this.updateItem(item.id, { preview, issues: preview.issues });
    if (!preview.valid) {
      this.updateItem(item.id, { status: "invalid", message: "Validation failed" });
      return;
    }
    const duplicate = findDuplicateImport(
      this.state.catalog.sets,
      this.state.catalog.imports,
      preview.sha256,
    );
    if (duplicate) {
      this.updateItem(item.id, { status: "needs-choice", duplicate, hadChoice: true });
      return;
    }
    try {
      await this.importAndCreateSet(item.id);
    } catch (error) {
      this.updateItem(item.id, { status: "error", error: errorMessage(error) });
    }
  }

  private uniqueNameFor(item: ImportQueueItem): string {
    return uniqueSetName(
      item.name,
      this.state.catalog.sets.map((entry) => entry.name),
    );
  }

  private selectionsFor(item: ImportQueueItem) {
    return (item.preview?.rows ?? []).map((row) => ({ ordinal: row.ordinal }));
  }

  private async createSetFromImport(itemId: string, sourceImportId: string): Promise<void> {
    const item = this.state.items.find((entry) => entry.id === itemId);
    if (!item) return;
    this.updateItem(item.id, { status: "importing" });
    const name = this.uniqueNameFor(item);
    const detail = await this.api.createVocabularySet({
      name,
      sourceImportId,
      defaultRepetitions: this.defaultRepetitions,
      selections: this.selectionsFor(item),
      clientRequestId: this.nextRequestId(),
    });
    this.state.catalog = {
      ...this.state.catalog,
      sets: [...this.state.catalog.sets, detail.set],
    };
    this.updateItem(item.id, {
      status: "imported",
      setId: detail.set.id,
      name: detail.set.name,
      message: `Created set “${detail.set.name}”`,
      duplicate: undefined,
    });
  }

  private async importAndCreateSet(itemId: string): Promise<void> {
    const item = this.state.items.find((entry) => entry.id === itemId);
    if (!item) return;
    this.updateItem(item.id, { status: "importing" });
    const createdImport = await this.api.importVocabulary(item.file);
    this.state.catalog = {
      ...this.state.catalog,
      imports: [...this.state.catalog.imports, createdImport],
    };
    this.emit();
    await this.createSetFromImport(item.id, createdImport.id);
  }
}

export function createImportQueue(options: ImportQueueOptions): ImportQueueController {
  return new ImportQueueController(options);
}
