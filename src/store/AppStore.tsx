import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { AppRoute, Experiment, ForcedSwimExperiment, OpenFieldExperiment, PoseSample, RadialMazeExperiment, VideoAsset } from "../types";
import { makeDemoExperiment, makeDemoPose } from "../lib/demo-data";
import { clearAnalysisCache } from "../lib/session-cache";
import type { ValidationPilot } from "../lib/validation";

const STORAGE_KEY = "behavetracker.experiments.v1";
const RESEARCHER_KEY = "behavetracker.researcher.v1";

export interface ResearcherProfile {
  name: string;
  laboratory: string;
  university: string;
}

const EMPTY_RESEARCHER: ResearcherProfile = { name: "", laboratory: "", university: "" };

function loadResearcherProfile(): ResearcherProfile {
  try {
    const saved = JSON.parse(localStorage.getItem(RESEARCHER_KEY) ?? "null");
    if (!saved || typeof saved !== "object") return EMPTY_RESEARCHER;
    return {
      name: typeof saved.name === "string" ? saved.name : "",
      laboratory: typeof saved.laboratory === "string" ? saved.laboratory : "",
      university: typeof saved.university === "string" ? saved.university : "",
    };
  } catch {
    return EMPTY_RESEARCHER;
  }
}

export function migrateExperiment(experiment: Experiment): Experiment {
  if (experiment.testType === "forced_swim") return {
    ...experiment, schemaVersion: "1.0", analysisMethodVersion: "fst-0.1",
    annotations: experiment.annotations ?? [],
  };
  if (experiment.testType === "radial_arm_maze") return {
    ...experiment, schemaVersion: "1.0", analysisMethodVersion: "ram-1.0",
    corrections: experiment.corrections ?? [],
  };
  return {
    ...experiment,
    schemaVersion: "1.0",
    analysisMethodVersion: experiment.analysisMethodVersion ?? "oft-0.2",
    corrections: (experiment.corrections ?? []).map((event) => ({
      ...event,
      source: "manual",
    })),
  };
}

function loadExperiments(): Experiment[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Experiment[]).map(migrateExperiment) : [];
  } catch {
    return [];
  }
}

interface AppStoreValue {
  researcherProfile: ResearcherProfile;
  saveResearcherProfile: (profile: ResearcherProfile) => void;
  route: AppRoute;
  navigate: (route: AppRoute) => void;
  experiments: Experiment[];
  getExperiment: (id: string) => Experiment | undefined;
  saveExperiment: (experiment: Experiment, asset?: VideoAsset) => void;
  updateExperiment: (id: string, update: Partial<OpenFieldExperiment> | ((current: OpenFieldExperiment) => Partial<OpenFieldExperiment>)) => void;
  updateForcedSwimExperiment: (id: string, update: Partial<ForcedSwimExperiment> | ((current: ForcedSwimExperiment) => Partial<ForcedSwimExperiment>)) => void;
  updateRadialMazeExperiment: (id: string, update: Partial<RadialMazeExperiment> | ((current: RadialMazeExperiment) => Partial<RadialMazeExperiment>)) => void;
  deleteExperiment: (id: string) => void;
  openDemo: () => void;
  assets: Record<string, VideoAsset>;
  setAsset: (id: string, asset: VideoAsset) => void;
  trackingData: Record<string, PoseSample[]>;
  setTrackingData: (id: string, samples: PoseSample[]) => void;
  analysisActivity: Record<string, AnalysisActivity>;
  setAnalysisActivity: (id: string, update: Partial<AnalysisActivity>) => void;
  draftPreparationActive: boolean;
  setDraftPreparationActive: (active: boolean) => void;
  validationPlan: ValidationPilot | null;
  setValidationPlan: (plan: ValidationPilot | null) => void;
}

export type LocalVideoProgress = { phase: "staging" | "checking" | "encoding" | "verifying" | "complete"; percent: number | null; remainingSec: number | null };
type AnalysisActivity = { starting: boolean; message: string; error: string | null; startedAt: number | null; videoProgress?: LocalVideoProgress | null; engine?: "colab" | "opencv" };

const AppStoreContext = createContext<AppStoreValue | null>(null);

export function AppStoreProvider({ children }: { children: ReactNode }) {
  const [route, setRoute] = useState<AppRoute>({ name: "dashboard" });
  const [experiments, setExperiments] = useState<Experiment[]>(loadExperiments);
  const [researcherProfile, setResearcherProfile] = useState<ResearcherProfile>(loadResearcherProfile);
  const saveResearcherProfile = useCallback((profile: ResearcherProfile) => {
    const next = {
      name: profile.name.trim(),
      laboratory: profile.laboratory.trim(),
      university: profile.university.trim(),
    };
    localStorage.setItem(RESEARCHER_KEY, JSON.stringify(next));
    setResearcherProfile(next);
  }, []);
  const [assets, setAssets] = useState<Record<string, VideoAsset>>({});
  const [trackingData, setTrackingDataState] = useState<Record<string, PoseSample[]>>({});
  const [analysisActivity, setAnalysisActivityState] = useState<AppStoreValue["analysisActivity"]>({});
  const [draftPreparationActive, setDraftPreparationActive] = useState(false);
  const [validationPlan, setValidationPlan] = useState<ValidationPilot | null>(null);
  const setAnalysisActivity = useCallback((id: string, update: Partial<AnalysisActivity>) =>
    setAnalysisActivityState(current => ({ ...current, [id]: { ...(current[id] ?? { starting: false, message: "", error: null, startedAt: null }), ...update } })), []);
  const setTrackingData = useCallback((id: string, samples: PoseSample[]) =>
    setTrackingDataState(current => ({ ...current, [id]: samples })), []);

  const persist = useCallback((change: (current: Experiment[]) => Experiment[]) => {
    setExperiments(current => {
      const next=change(current);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      return next;
    });
  }, []);

  const saveExperiment = useCallback(
    (experiment: Experiment, asset?: VideoAsset) => {
      persist(current => [experiment, ...current.filter((item) => item.id !== experiment.id)]);
      if (asset) setAssets((current) => ({ ...current, [experiment.id]: asset }));
    },
    [persist],
  );

  const updateExperiment = useCallback(
    (id: string, update: Partial<OpenFieldExperiment> | ((current: OpenFieldExperiment) => Partial<OpenFieldExperiment>)) => {
      persist(current => current.map((experiment) =>
          experiment.id === id && experiment.testType === "open_field"
            ? { ...experiment, ...(typeof update === "function" ? update(experiment) : update), updatedAt: new Date().toISOString() }
            : experiment,
        ));
    },
    [persist],
  );

  const updateForcedSwimExperiment = useCallback(
    (id: string, update: Partial<ForcedSwimExperiment> | ((current: ForcedSwimExperiment) => Partial<ForcedSwimExperiment>)) => {
      persist(current => current.map((experiment) =>
        experiment.id === id && experiment.testType === "forced_swim"
          ? { ...experiment, ...(typeof update === "function" ? update(experiment) : update), updatedAt: new Date().toISOString() }
          : experiment,
      ));
    }, [persist],
  );

  const updateRadialMazeExperiment = useCallback(
    (id: string, update: Partial<RadialMazeExperiment> | ((current: RadialMazeExperiment) => Partial<RadialMazeExperiment>)) => {
      persist(current => current.map(experiment =>
        experiment.id === id && experiment.testType === "radial_arm_maze"
          ? { ...experiment, ...(typeof update === "function" ? update(experiment) : update), updatedAt: new Date().toISOString() }
          : experiment,
      ));
    }, [persist],
  );

  const deleteExperiment = useCallback(
    (id: string) => {
      clearAnalysisCache();
      persist(current => current.filter((experiment) => experiment.id !== id));
      setAssets((current) => {
        if (current[id]?.objectUrl) URL.revokeObjectURL(current[id].objectUrl);
        const next = { ...current };
        delete next[id];
        return next;
      });
      setTrackingDataState((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
      setAnalysisActivityState((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
    },
    [persist],
  );

  const openDemo = useCallback(() => {
    const demo = makeDemoExperiment();
    saveExperiment(demo);
    setTrackingDataState((current) => ({ ...current, [demo.id]: makeDemoPose(demo) }));
    setRoute({ name: "results", experimentId: demo.id });
  }, [saveExperiment]);

  const value = useMemo<AppStoreValue>(
    () => ({
      researcherProfile,
      saveResearcherProfile,
      route,
      navigate: setRoute,
      experiments,
      getExperiment: (id) => experiments.find((experiment) => experiment.id === id),
      saveExperiment,
      updateExperiment,
      updateForcedSwimExperiment,
      updateRadialMazeExperiment,
      deleteExperiment,
      openDemo,
      assets,
      setAsset: (id, asset) => setAssets((current) => ({ ...current, [id]: asset })),
      trackingData,
      setTrackingData,
      analysisActivity,
      setAnalysisActivity,
      draftPreparationActive,
      setDraftPreparationActive,
      validationPlan,
      setValidationPlan,
    }),
    [researcherProfile, saveResearcherProfile, route, experiments, saveExperiment, updateExperiment, updateForcedSwimExperiment, updateRadialMazeExperiment, deleteExperiment, openDemo, assets, trackingData, setTrackingData, analysisActivity, setAnalysisActivity, draftPreparationActive, validationPlan],
  );

  return <AppStoreContext.Provider value={value}>{children}</AppStoreContext.Provider>;
}

export function useAppStore() {
  const store = useContext(AppStoreContext);
  if (!store) throw new Error("useAppStore precisa estar dentro de AppStoreProvider");
  return store;
}
