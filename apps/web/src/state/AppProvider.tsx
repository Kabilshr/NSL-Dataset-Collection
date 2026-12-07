import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { Health, Participant, Settings, Session, Stats, VocabularyImport, Volume } from "@nsl/contracts";
import { createApiClient, errorMessage, type ApiClient } from "../api/client";

export type View = "dashboard" | "vocabulary" | "sessions" | "review" | "exports" | "settings";

export interface ToastMessage {
  id: number;
  tone: "info" | "success" | "error";
  message: string;
}

export const DEFAULT_SETTINGS: Settings = {
  targetRepetitions: 2,
  autoProvisional: true,
  recordingProfile: {
    width: 1280,
    height: 720,
    fps: 30,
    videoBitsPerSecond: 2_500_000,
  },
};

export function normalizeSettings(input: Settings | null | undefined): Settings {
  const profile = input?.recordingProfile;
  const normalized: Settings = {
    targetRepetitions:
      typeof input?.targetRepetitions === "number" && input.targetRepetitions > 0
        ? input.targetRepetitions
        : DEFAULT_SETTINGS.targetRepetitions,
    autoProvisional: input?.autoProvisional ?? DEFAULT_SETTINGS.autoProvisional,
    recordingProfile: {
      width: profile?.width ?? DEFAULT_SETTINGS.recordingProfile.width,
      height: profile?.height ?? DEFAULT_SETTINGS.recordingProfile.height,
      fps: profile?.fps ?? DEFAULT_SETTINGS.recordingProfile.fps,
      videoBitsPerSecond:
        profile?.videoBitsPerSecond ?? DEFAULT_SETTINGS.recordingProfile.videoBitsPerSecond,
    },
  };
  if (input?.defaultVolumeId) normalized.defaultVolumeId = input.defaultVolumeId;
  if (typeof input?.retentionDays === "number") normalized.retentionDays = input.retentionDays;
  if (typeof input?.contactEmail === "string") normalized.contactEmail = input.contactEmail;
  return normalized;
}

export interface AppContextValue {
  api: ApiClient;
  view: View;
  setView(view: View): void;
  health: Health | null;
  healthError: string | null;
  settings: Settings;
  volumes: Volume[];
  participants: Participant[];
  imports: VocabularyImport[];
  sessions: Session[];
  stats: Stats | null;
  loading: boolean;
  loadError: string | null;
  selectedParticipantId: string;
  setSelectedParticipantId(id: string): void;
  selectedImportId: string;
  setSelectedImportId(id: string): void;
  selectedVolumeId: string;
  setSelectedVolumeId(id: string): void;
  reviewSessionId: string;
  setReviewSessionId(id: string): void;
  toasts: ToastMessage[];
  notify(message: string, tone?: ToastMessage["tone"]): void;
  dismissToast(id: number): void;
  refreshHealth(): Promise<void>;
  refreshAdmin(): Promise<void>;
  refreshStats(): Promise<void>;
  refreshImports(): Promise<void>;
  refreshVolumes(): Promise<void>;
  refreshSessions(): Promise<void>;
  setSettings(next: Settings): void;
}

const AppContext = createContext<AppContextValue | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const api = useMemo(() => createApiClient(), []);
  const [view, setView] = useState<View>("dashboard");
  const [health, setHealth] = useState<Health | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [volumes, setVolumes] = useState<Volume[]>([]);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [imports, setImports] = useState<VocabularyImport[]>([]);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedParticipantId, setSelectedParticipantId] = useState("");
  const [selectedImportId, setSelectedImportId] = useState("");
  const [selectedVolumeId, setSelectedVolumeId] = useState("");
  const [reviewSessionId, setReviewSessionId] = useState("");
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const toastId = useRef(0);

  const notify = useCallback((message: string, tone: ToastMessage["tone"] = "info") => {
    toastId.current += 1;
    const id = toastId.current;
    setToasts((current) => [...current.slice(-3), { id, tone, message }]);
    window.setTimeout(() => {
      setToasts((current) => current.filter((toast) => toast.id !== id));
    }, 5000);
  }, []);

  const dismissToast = useCallback((id: number) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);

  const refreshHealth = useCallback(async () => {
    try {
      setHealth(await api.getHealth());
      setHealthError(null);
    } catch (error) {
      setHealthError(errorMessage(error));
    }
  }, [api]);

  const refreshParticipants = useCallback(async () => {
    try {
      const response = await api.listParticipants();
      setParticipants(response.participants);
    } catch (error) {
      notify(errorMessage(error), "error");
    }
  }, [api, notify]);

  const refreshImports = useCallback(async () => {
    try {
      const response = await api.listVocabularyImports();
      setImports([...response.imports].sort((a, b) => b.createdAtMs - a.createdAtMs));
    } catch (error) {
      notify(errorMessage(error), "error");
    }
  }, [api, notify]);

  const refreshVolumes = useCallback(async () => {
    try {
      setVolumes((await api.listVolumes()).volumes);
    } catch (error) {
      notify(errorMessage(error), "error");
    }
  }, [api, notify]);

  const refreshStats = useCallback(async () => {
    try {
      setStats(await api.getStats());
    } catch {
      /* the dashboard shows its own error state */
    }
  }, [api]);

  const refreshSessions = useCallback(async () => {
    try {
      setSessions((await api.listSessions({ limit: 20 })).sessions);
    } catch (error) {
      notify(errorMessage(error), "error");
    }
  }, [api, notify]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    const results = await Promise.allSettled([
      api.getHealth(),
      api.getSettings(),
      api.listVolumes(),
      api.listParticipants(),
      api.listVocabularyImports(),
      api.getStats(),
      api.listSessions({ limit: 20 }),
    ]);
    const [healthR, settingsR, volumesR, participantsR, importsR, statsR, sessionsR] = results;
    if (healthR.status === "fulfilled") {
      setHealth(healthR.value);
      setHealthError(null);
    } else {
      setHealthError(errorMessage(healthR.reason));
    }
    if (settingsR.status === "fulfilled") setSettings(normalizeSettings(settingsR.value));
    if (volumesR.status === "fulfilled") setVolumes(volumesR.value.volumes);
    if (participantsR.status === "fulfilled") setParticipants(participantsR.value.participants);
    if (importsR.status === "fulfilled") {
      setImports([...importsR.value.imports].sort((a, b) => b.createdAtMs - a.createdAtMs));
    }
    if (statsR.status === "fulfilled") setStats(statsR.value);
    if (sessionsR.status === "fulfilled") setSessions(sessionsR.value.sessions);
    const failures = results.filter((r) => r.status === "rejected").map((r) => errorMessage(r.reason));
    setLoadError(failures.length > 0 ? failures.join(" · ") : null);
    setLoading(false);
  }, [api]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      void refreshHealth();
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [refreshHealth]);

  // Prefer a participant with active training consent for the next session.
  useEffect(() => {
    if (selectedParticipantId || participants.length === 0) return;
    const preferred =
      participants.find((p) => p.activeConsent && !p.activeConsent.revokedAtMs && p.activeConsent.scopeTraining) ??
      participants[0];
    if (preferred) setSelectedParticipantId(preferred.id);
  }, [participants, selectedParticipantId]);

  useEffect(() => {
    if (selectedImportId || imports.length === 0) return;
    const first = imports[0];
    if (first) setSelectedImportId(first.id);
  }, [imports, selectedImportId]);

  useEffect(() => {
    if (selectedVolumeId) {
      if (!volumes.some((volume) => volume.id === selectedVolumeId)) setSelectedVolumeId("");
      return;
    }
    if (volumes.length === 0) return;
    const chosen =
      (settings.defaultVolumeId ? volumes.find((v) => v.id === settings.defaultVolumeId) : undefined) ??
      volumes.find((v) => v.writable) ??
      volumes[0];
    if (chosen) setSelectedVolumeId(chosen.id);
  }, [volumes, settings.defaultVolumeId, selectedVolumeId]);

  const refreshAdmin = useCallback(async () => {
    await Promise.all([refreshParticipants(), refreshImports(), refreshVolumes(), refreshStats(), refreshSessions(), refreshHealth()]);
  }, [refreshParticipants, refreshImports, refreshVolumes, refreshStats, refreshSessions, refreshHealth]);

  const value = useMemo<AppContextValue>(
    () => ({
      api,
      view,
      setView,
      health,
      healthError,
      settings,
      volumes,
      participants,
      imports,
      sessions,
      stats,
      loading,
      loadError,
      selectedParticipantId,
      setSelectedParticipantId,
      selectedImportId,
      setSelectedImportId,
      selectedVolumeId,
      setSelectedVolumeId,
      reviewSessionId,
      setReviewSessionId,
      toasts,
      notify,
      dismissToast,
      refreshHealth,
      refreshAdmin,
      refreshStats,
      refreshImports,
      refreshVolumes,
      refreshSessions,
      setSettings,
    }),
    [
      api, view, health, healthError, settings, volumes, participants, imports, sessions, stats,
      loading, loadError, selectedParticipantId, selectedImportId, selectedVolumeId,
      reviewSessionId, toasts, notify, dismissToast, refreshHealth, refreshAdmin, refreshStats,
      refreshImports, refreshVolumes, refreshSessions,
    ],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const value = useContext(AppContext);
  if (!value) throw new Error("useApp must be used inside AppProvider");
  return value;
}
