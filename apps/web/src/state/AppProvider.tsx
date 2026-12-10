import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type {
  CollectionConfig,
  Health,
  Participant,
  Settings,
  Session,
  Stats,
  VocabularyImport,
  Volume,
} from "@nsl/contracts";
import { createApiClient, errorMessage, subscribeEvents, type ApiClient } from "../api/client";

export type View = "collect" | "vocabulary" | "recordings" | "review" | "explorer" | "exports" | "settings";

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
  if (input?.activeConfig) normalized.activeConfig = input.activeConfig;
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
  config: { configured: boolean; config: CollectionConfig | null };
  loading: boolean;
  loadError: string | null;
  selectedVolumeId: string;
  setSelectedVolumeId(id: string): void;
  reviewSessionId: string;
  setReviewSessionId(id: string): void;
  toasts: ToastMessage[];
  notify(message: string, tone?: ToastMessage["tone"]): void;
  dismissToast(id: number): void;
  refreshHealth(): Promise<void>;
  refreshCollect(): Promise<void>;
  refreshStats(): Promise<void>;
  refreshConfig(): Promise<void>;
  refreshSessions(): Promise<void>;
  refreshImports(): Promise<void>;
  refreshVolumes(): Promise<void>;
  setSettings(next: Settings): void;
}

const AppContext = createContext<AppContextValue | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const api = useMemo(() => createApiClient(), []);
  const [view, setView] = useState<View>("collect");
  const [health, setHealth] = useState<Health | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [volumes, setVolumes] = useState<Volume[]>([]);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [imports, setImports] = useState<VocabularyImport[]>([]);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [config, setConfig] = useState<{ configured: boolean; config: CollectionConfig | null }>({
    configured: false,
    config: null,
  });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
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
      setParticipants((await api.listParticipants()).participants);
    } catch {
      /* surfaced by loadError */
    }
  }, [api]);

  const refreshImports = useCallback(async () => {
    try {
      setImports([...(await api.listVocabularyImports()).imports].sort((a, b) => b.createdAtMs - a.createdAtMs));
    } catch {
      /* surfaced by loadError */
    }
  }, [api]);

  const refreshVolumes = useCallback(async () => {
    try {
      setVolumes((await api.listVolumes()).volumes);
    } catch {
      /* surfaced by loadError */
    }
  }, [api]);

  const refreshStats = useCallback(async () => {
    try {
      setStats(await api.getStats());
    } catch {
      /* the collect page shows its own error state */
    }
  }, [api]);

  const refreshSessions = useCallback(async () => {
    try {
      setSessions((await api.listSessions({ limit: 20 })).sessions);
    } catch {
      /* surfaced by loadError */
    }
  }, [api]);

  const refreshConfig = useCallback(async () => {
    try {
      const response = await api.getCollectionConfig();
      setConfig({ configured: response.configured, config: response.config ?? null });
    } catch {
      setConfig({ configured: false, config: null });
    }
  }, [api]);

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
      api.getCollectionConfig(),
    ]);
    const [healthR, settingsR, volumesR, participantsR, importsR, statsR, sessionsR, configR] = results;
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
    if (configR.status === "fulfilled") {
      setConfig({ configured: configR.value.configured, config: configR.value.config ?? null });
    }
    const failures = results
      .filter((r) => r.status === "rejected")
      .map((r) => errorMessage(r.reason));
    setLoadError(failures.length > 0 ? failures.join(" · ") : null);
    setLoading(false);
  }, [api]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Server-driven freshness: one SSE subscription replaces manual refreshing.
  useEffect(() => {
    const unsubscribe = subscribeEvents((type) => {
      if (type === "session") void refreshSessions();
      if (type === "participants") void refreshParticipants();
      if (type === "config") void refreshConfig();
      if (type === "job" || type === "sample") void refreshStats();
    });
    return unsubscribe;
  }, [refreshSessions, refreshParticipants, refreshConfig, refreshStats]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      void refreshHealth();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [refreshHealth]);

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

  const refreshCollect = useCallback(async () => {
    await Promise.all([refreshParticipants(), refreshImports(), refreshSessions(), refreshStats(), refreshConfig(), refreshVolumes()]);
  }, [refreshParticipants, refreshImports, refreshSessions, refreshStats, refreshConfig, refreshVolumes]);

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
      config,
      loading,
      loadError,
      selectedVolumeId,
      setSelectedVolumeId,
      reviewSessionId,
      setReviewSessionId,
      toasts,
      notify,
      dismissToast,
      refreshHealth,
      refreshCollect,
      refreshStats,
      refreshConfig,
      refreshSessions,
      refreshImports,
      refreshVolumes,
      setSettings,
    }),
    [
      api, view, health, healthError, settings, volumes, participants, imports, sessions, stats,
      config, loading, loadError, selectedVolumeId, reviewSessionId, toasts, notify, dismissToast,
      refreshHealth, refreshCollect, refreshStats, refreshConfig,
      refreshSessions, refreshImports, refreshVolumes,
    ],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const value = useContext(AppContext);
  if (!value) throw new Error("useApp must be used inside AppProvider");
  return value;
}
