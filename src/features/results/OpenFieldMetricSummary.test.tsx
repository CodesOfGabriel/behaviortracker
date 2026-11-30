// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { BehaviorAnnotation } from "../../lib/behavior/types";
import type { OpenFieldExperiment } from "../../types";
import { BehaviorExperimentSummary } from "../behavior/BehaviorExperimentSummary";
import { listAnnotations, loadLocalRearingPreview } from "../behavior/api";
import { OpenFieldMetricSummary } from "./OpenFieldMetricSummary";

vi.mock("../colab/connection", () => ({ isTauriRuntime: () => true }));
vi.mock("../local/api", () => ({ listLocalJobs: vi.fn(async () => []) }));
vi.mock("../behavior/api", () => ({
  cachedAnnotations: vi.fn(),
  listAnnotations: vi.fn(),
  listBehaviorJobs: vi.fn(async () => []),
  listBehaviorReviews: vi.fn(),
  loadBehaviorResult: vi.fn(),
  loadColabRearingProposals: vi.fn(),
  loadLocalRearingPreview: vi.fn(),
}));
afterEach(cleanup);

it("shows the five metrics before analysis information and updates rearing after reopening the summary", async () => {
  const experiment = {
    id: "experiment", video: {sha256: "digest"}, trackingSelection: {engine:"opencv",jobId:"tracking"},
  } as OpenFieldExperiment;
  const markers = [{frameIndex:12,timestampSec:.5},{frameIndex:24,timestampSec:1}];
  vi.mocked(loadLocalRearingPreview).mockResolvedValue({kind:"model",value:{
    candidates: markers.map(marker => ({...marker,score:.9,label:"REARING_UNSPECIFIED",observation:"OBSERVED"})),
    trackingTermination:null,message:"",resultDirectory:"",sameTrainingVideo:false,
  }});
  vi.mocked(listAnnotations).mockResolvedValue([]);
  const summary = () => <OpenFieldMetricSummary mode="floor_box_estimate" metrics={null}
    hasBoxes={false} hasPendingReference={false} onModeChange={vi.fn()} onExport={vi.fn()}
    behavior={<BehaviorExperimentSummary experiment={experiment} onOpen={vi.fn()}/>}
    analysisInfo={<h2>Informações da análise</h2>}/>;
  const view = render(summary());
  const metrics = screen.getByRole("region",{name:"Principais métricas"});
  const info = screen.getByRole("heading",{name:"Informações da análise"});
  expect(metrics.compareDocumentPosition(info) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  for(const label of ["Distância estimada","Velocidade média estimada","Tempo estimado no centro","Entradas estimadas no centro","Episódios de rearing"]){
    expect(within(metrics).getByText(label)).toBeTruthy();
  }
  const count = (label: string) => within(screen.getByRole("article",{name:"Episódios de rearing"}))
    .getByText(label).nextElementSibling?.textContent;
  await waitFor(()=>expect(count("Não revisados")).toBe("2"));
  expect(count("Revisados")).toBe("0");
  view.unmount();

  const peak:BehaviorAnnotation={
    schemaVersion:1,id:"peak",type:"PEAK",source:"human",experimentId:experiment.id,trackingJobId:"tracking",
    videoSha256:"digest",createdAt:"2026-01-01",label:"REARING_UNSPECIFIED",...markers[0],
  };
  vi.mocked(listAnnotations).mockResolvedValue([
    peak,{...peak,id:"accepted",type:"PROPOSAL_REVIEW",decision:"accept",peakId:peak.id},
    {...peak,...markers[1],id:"rejected",type:"PROPOSAL_REVIEW",decision:"reject",label:undefined},
    {...peak,id:"manual",type:"INTERVAL",startSec:2,endSec:3},
  ]);
  render(summary());
  await waitFor(()=>expect(count("Revisados")).toBe("2"));
  expect(count("Não revisados")).toBe("0");
  expect(screen.getByText("1 proposta rejeitada")).toBeTruthy();
});
