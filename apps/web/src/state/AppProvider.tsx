import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { Health, Participant, Settings, Stats, VocabularyImport, Volume } from "@nsl/contracts";
import { createApiClient, errorMessage, type ApiClient } from "../api/client";

export type View = "setup" | "session" | "review" | "exports" | "dashboard";

export interface ToastMessage {
  id: number;
  tone: "info" | "success" | "error";
  message: string;
}

export const DEFAULT_SETTINGS: Settings = {
  targetRepetitions: 3,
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
  return normalized;
}

export interface AppContextValue {
  api: ApiClient;
  view: View;
  setView(view: View): void;
  health: Health | null;
  healthError: string | null;
  settings: Settings;
  settingsLoaded: boolean;
  volumes: Volume[];
  participants: Participant[];
  imports: VocabularyImport[];
  stats: Stats | null;
  loading: boolean;
  loadError: string | null;
  selectedParticipantId: string;
  setSelectedParticipantId(id: string): void;
  selectedImportId: string;
  setSelectedImportId(id: string): void;
  selectedVolumeId: string;
  setSelectedVolumeId(id: string): void;
  deviceId: string;
  setDeviceId(id: string): void;
  reviewSessionId: string;
  setReviewSessionId(id: string): void;
  recordingActive: boolean;
  setRecordingActive(active: boolean): void;
  toasts: ToastMessage[];
  notify(message: string, tone?: ToastMessage["tone"]): void;
  dismissToast(id: number): void;
  refreshHealth(): Promise<void>;
  refreshSetup(): Promise<void>;
  refreshParticipants(): Promise<void>;
  refreshImports(): Promise<void>;
  refreshVolumes(): Promise<void>;
  refreshStats(): Promise<void>;
  setSettings(next: Settings): void;
}

const AppContext = createContext<AppContextValue | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const api = useMemo(() => createApiClient(), []);
  const [view, setView] = useState<View>("setup");
  const [health, setHealth] = useState<Health | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [volumes, setVolumes] = useState<Volume[]>([]);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [imports, setImports] = useState<VocabularyImport[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedParticipantId, setSelectedParticipantId] = useState("");
  const [selectedImportId, setSelectedImportId] = useState("");
  const [selectedVolumeId, setSelectedVolumeId] = useState("");
  const [deviceId, setDeviceId] = useState("");
  const [reviewSessionId, setReviewSessionId] = useState("");
  const [recordingActive, setRecordingActive] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const toastId = useRef(0);

  const dismissToast = useCallback((id: number) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);

  const notify = useCallback(
    (message: string, tone: ToastMessage["tone"] = "info") => {
      toastId.current += 1;
      const id = toastId.current;
      setToasts((current) => [...current.slice(-4), { id, tone, message }]);
      window.setTimeout(() => {
        setToasts((current) => current.filter((toast) => toast.id !== id));
      }, 6000);
    },
    [],
  );

  const refreshHealth = useCallback(async () => {
    try {
      const next = await api.getHealth();
      setHealth(next);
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
      notify(`Could not load participants: ${errorMessage(error)}`, "error");
    }
  }, [api, notify]);

  const refreshImports = useCallback(async () => {
    try {
      const response = await api.listVocabularyImports();
      setImports([...response.imports].sort((a, b) => b.createdAtMs - a.createdAtMs));
    } catch (error) {
      notify(`Could not load vocabulary imports: ${errorMessage(error)}`, "error");
    }
  }, [api, notify]);

  const refreshVolumes = useCallback(async () => {
    try {
      const response = await api.listVolumes();
      setVolumes(response.volumes);
    } catch (error) {
      notify(`Could not load storage volumes: ${errorMessage(error)}`, "error");
    }
  }, [api, notify]);

  const refreshStats = useCallback(async () => {
    try {
      const next = await api.getStats();
      setStats(next);
    } catch (error) {
      notify(`Could not load statistics: ${errorMessage(error)}`, "error");
    }
  }, [api, notify]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    const failures: string[] = [];
    const settle = async <T,>(promise: Promise<T>, label: string): Promise<T | undefined> => {
      try {
        return await promise;
      } catch (error) {
        failures.push(`${label}: ${errorMessage(error)}`);
        return undefined;
      }
    };

    const [healthResult, settingsResult, volumesResult, participantsResult, importsResult, statsResult] =
      await Promise.all([
        settle(api.getHealth(), "service health"),
        settle(api.getSettings(), "settings"),
        settle(api.listVolumes(), "volumes"),
        settle(api.listParticipants(), "participants"),
        settle(api.listVocabularyImports(), "vocabulary imports"),
        settle(api.getStats(), "statistics"),
      ]);

    if (healthResult) {
      setHealth(healthResult);
      setHealthError(null);
    } else {
      const healthFailure = failures.find((failure) => failure.startsWith("service health:"));
      setHealthError(healthFailure ? healthFailure.replace(/^service health: /, "") : "Collector service is unreachable.");
    }
    if (settingsResult) {
      setSettings(normalizeSettings(settingsResult));
      setSettingsLoaded(true);
    }
    if (volumesResult) setVolumes(volumesResult.volumes);
    if (participantsResult) setParticipants(participantsResult.participants);
    if (importsResult) {
      setImports([...importsResult.imports].sort((a, b) => b.createdAtMs - a.createdAtMs));
    }
    if (statsResult) setStats(statsResult);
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

  useEffect(() => {
    if (selectedParticipantId || participants.length === 0) return;
    const preferred =
      participants.find(
        (participant) =>
          participant.activeConsent &&
          !participant.activeConsent.revokedAtMs &&
          participant.activeConsent.scopeTraining,
      ) ?? participants[0];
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
    const preferred = settings.defaultVolumeId
      ? volumes.find((volume) => volume.id === settings.defaultVolumeId)
      : undefined;
    const writable = volumes.find((volume) => volume.writable);
    const chosen = preferred ?? writable ?? volumes[0];
    if (chosen) setSelectedVolumeId(chosen.id);
  }, [volumes, settings.defaultVolumeId, selectedVolumeId]);

  const refreshSetup = useCallback(async () => {
    await Promise.all([refreshParticipants(), refreshImports(), refreshVolumes(), refreshStats(), refreshHealth()]);
  }, [refreshParticipants, refreshImports, refreshVolumes, refreshStats, refreshHealth]);

  const value = useMemo<AppContextValue>(
    () => ({
      api,
      view,
      setView,
      health,
      healthError,
      settings,
      settingsLoaded,
      volumes,
      participants,
      imports,
      stats,
      loading,
      loadError,
      selectedParticipantId,
      setSelectedParticipantId,
      selectedImportId,
      setSelectedImportId,
      selectedVolumeId,
      setSelectedVolumeId,
      deviceId,
      setDeviceId,
      reviewSessionId,
      setReviewSessionId,
      recordingActive,
      setRecordingActive,
      toasts,
      notify,
      dismissToast,
      refreshHealth,
      refreshSetup,
      refreshParticipants,
      refreshImports,
      refreshVolumes,
      refreshStats,
      setSettings,
    }),
    [
      api,
      view,
      health,
      healthError,
      settings,
      settingsLoaded,
      volumes,
      participants,
      imports,
      stats,
      loading,
      loadError,
      selectedParticipantId,
      selectedImportId,
      selectedVolumeId,
      deviceId,
      reviewSessionId,
      recordingActive,
      toasts,
      notify,
      dismissToast,
      refreshHealth,
      refreshSetup,
      refreshParticipants,
      refreshImports,
      refreshVolumes,
      refreshStats,
    ],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const value = useContext(AppContext);
  if (!value) throw new Error("useApp must be used inside AppProvider");
  return value;
}
