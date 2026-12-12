import {createHash} from "node:crypto";
import {mkdirSync, readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {test,expect,openExperiment,prepareDesktop} from "./desktop";
import {experimentFixture,jobFixture,sampleFixture} from "../fixtures/experiment";
import type {PoseSample} from "../../src/types";
import type {HumanAnnotation} from "../../src/lib/validation";

test("An Open Field collection uses one folder and verifies each selected original before allowing annotation", async ({page}, testInfo) => {
  const original = readFileSync(new URL("../fixtures/arena.mp4", import.meta.url));
  const padding = Buffer.alloc(4 * 1024 * 1024);
  padding.writeUInt32BE(padding.length);
  padding.write("free", 4);
  const other = Buffer.concat([original, padding]);
  const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const folder = testInfo.outputPath("originals");
  mkdirSync(folder, {recursive: true});
  writeFileSync(join(folder, "first.mp4"), original);
  writeFileSync(join(folder, "second.mp4"), other);
  writeFileSync(join(folder, "wrong.mp4"), original);
  const recordings = [
    {filename: "first.mp4", sha: digest(original)},
    {filename: "second.mp4", sha: digest(other)},
    {filename: "wrong.mp4", sha: "9".repeat(64)},
  ].map(({filename, sha}, i) => ({
    videoId: `oft-${sha.slice(0,16)}`, videoSha256: sha, filename, protocol: "open_field",
    partition: i === 2 ? "test" : "train", animalId: `animal-${i}`, width: 640, height: 480, timingSource: "ffprobe_best_effort_pts",
    frames: [{frameIndex: 10, timestampSec: .4, seekSec: .42}], clips: [],
  }));

  const existing: HumanAnnotation = {id:"approved-first", experimentId:`oft-reference-${digest(original)}`,
    videoSha256:digest(original), frameIndex:10, timestampSec:.4, animalId:"animal-0", keypoint:"neck",
    xPx:300, yPx:200, visibility:"visible", annotatorId:"observer", reviewerId:"reviewer", status:"approved",
    revision:2, createdAt:"now", updatedAt:"now"};
  await prepareDesktop(page, "idle", [], [], {experiments: [], localJobs: [], colabJobs: [], tracking: {},
    forcedSwim: {}, colabResults: {}, validationReferences: [existing, {...existing, id:"draft-first", keypoint:"nose", status:"draft"}]});
  await page.goto("/");
  await page.getByRole("button", {name: "Abrir menu do usuário"}).click();
  await page.getByRole("button", {name: "Anotar conjunto de vídeos"}).click();
  const plan = {schemaVersion: 1, selectionVersion: "oft-temporal-strata-1", anatomySchema: "wistar_anatomy_v1", seed: 42, recordings};
  await page.getByLabel("Plano de amostragem JSON").setInputFiles({name: "plan.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(plan))});
  await page.getByLabel("Pasta dos vídeos originais").setInputFiles(folder);
  await expect(page.getByText("3/3 nomes do plano encontrados na pasta.")).toBeVisible();
  await expect(page.getByText("Frame apresentado confirmado", {exact: false})).toBeVisible();
  await expect(page.getByLabel("Animal", {exact: true})).toHaveValue("animal-0");
  await page.getByLabel("Identificador do anotador").fill("observer");

  const selectVideo = async (name: string) => {
    await page.getByRole("combobox", {name: "Gravação do plano"}).click();
    await page.getByRole("option", {name, exact: true}).click();
  };
  await selectVideo("second.mp4");
  await expect(page.getByText("Frame apresentado confirmado", {exact: false})).toBeVisible();
  await expect(page.getByLabel("Animal", {exact: true})).toHaveValue("animal-1");
  await expect(page.getByLabel("Identificador do anotador")).toHaveValue("observer");
  await page.getByRole("combobox", {name: "Visibilidade"}).click();
  await page.getByRole("option", {name: "Ocluso", exact: true}).click();
  await page.getByRole("button", {name: "Enviar e avançar"}).click();
  await expect(page.getByText("1/5 pontos enviados", {exact: false})).toBeVisible();
  await page.getByRole("button", {name: "observer · animal-1 · nose · submitted", exact: true}).click();
  await page.getByLabel("Identificador do revisor").fill("OBSERVER");
  await expect(page.getByRole("button", {name: "Aprovar", exact: true})).toBeDisabled();
  await page.getByLabel("Identificador do revisor").fill("reviewer");
  await page.getByRole("button", {name: "Aprovar", exact: true}).click();
  await expect(page.getByText("Referência humana aprovada.")).toBeVisible();
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", {name: "Exportar JSON"}).click();
  const download = await downloadPromise;
  const exported = JSON.parse(readFileSync((await download.path())!, "utf8"));
  expect(exported.recording).toEqual(recordings[1]);
  expect(exported.annotations).toEqual([expect.objectContaining({experimentId: `oft-reference-${digest(other)}`,
    videoSha256: digest(other), timestampSec: .4, frameIndex: 10, visibility: "occluded", xPx: null, yPx: null,
    status: "approved", reviewerId: "reviewer", revision: 2})]);
  const bulkDownloadPromise = page.waitForEvent("download");
  await page.getByRole("button", {name: "Exportar referências de desenvolvimento"}).click();
  const bulk = JSON.parse(readFileSync((await (await bulkDownloadPromise).path())!, "utf8"));
  expect(bulk).toMatchObject({kind:"oft-pose-reference-collection", partition:"development",
    references:[{recording:recordings[0], annotations:[existing]}, {recording:recordings[1], annotations:exported.annotations}]});
  await page.getByRole("button", {name: "Exportar referências de teste"}).click();
  await expect(page.getByText(/Faltam pontos aprovados em wrong\.mp4/)).toBeVisible();
  const requests = await page.evaluate(() => window.__desktopTest.calls.filter(call => call.command === "list_approved_validation_collection"));
  expect(requests.map(request => request.args.videoHashes)).toEqual([[digest(original), digest(other)], ["9".repeat(64)]]);

  await selectVideo("wrong.mp4");
  await expect(page.getByText("O SHA-256 do arquivo difere do original desta gravação.")).toBeVisible();
  await expect(page.locator(".validation-video-stage")).toHaveCount(0);
  await selectVideo("second.mp4");
  await expect(page.getByText("1/5 pontos enviados", {exact: false})).toBeVisible();
  const calls = await page.evaluate(() => window.__desktopTest.calls.filter(call => call.command === "hash_validation_video_block"));
  expect(calls.filter(call => call.args.total === other.byteLength).map(call => call.args.offset))
    .toEqual([0, padding.length, 0, padding.length]);
});

test("Campo Aberto opens the human reference editor from Arquivos", async ({page}) => {
  await openExperiment(page);
  await page.getByRole("tab", {name: "Arquivos", exact: true}).click();
  await page.getByRole("button", {name: "Referência humana", exact: true}).click();
  await expect(page.getByLabel("Plano de amostragem JSON")).toBeVisible();
  await expect(page.getByLabel("Vídeo original")).toBeVisible();
  await expect(page.locator(".validation-video-stage")).toHaveCount(0);
});

test("Human reference opens the frozen animal and presents exactly the planned frame", async ({page}) => {
  const original = readFileSync(new URL("../fixtures/arena.mp4", import.meta.url));
  const digest = createHash("sha256").update(original).digest("hex");
  const experiment = experimentFixture();
  experiment.video = {...experiment.video, sizeBytes: original.length, sha256: digest};
  const samples = sampleFixture();
  await prepareDesktop(page, "idle", samples, [], {experiments: [experiment],
    localJobs: [{...jobFixture(), videoSha256: digest}], colabJobs: [], tracking: {"tracking-01": samples}, forcedSwim: {}, colabResults: {}});
  await page.goto("/");
  await page.getByRole("heading", {name: experiment.title, exact: true}).click();
  await page.getByRole("tab", {name: "Arquivos", exact: true}).click();
  await page.getByRole("button", {name: "Referência humana", exact: true}).click();
  const recording = {videoId: `oft-${digest.slice(0,16)}`, videoSha256: digest, filename: experiment.video.filename,
    protocol: "open_field", partition: "test", animalId: "registered-animal", width: 640, height: 480,
    timingSource: "ffprobe_best_effort_pts", frames: [{frameIndex: 10, timestampSec: .4, seekSec: .42},
      {frameIndex: 20, timestampSec: .8, seekSec: .82}], clips: []};
  const plan = {schemaVersion: 1, selectionVersion: "oft-temporal-strata-1", anatomySchema: "wistar_anatomy_v1", seed: 42, recordings: [recording]};
  await page.getByLabel("Plano de amostragem JSON").setInputFiles({name: "plan.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(plan))});
  await page.getByLabel("Vídeo original").setInputFiles({name: recording.filename, mimeType: "video/mp4", buffer: original});
  await expect(page.getByLabel("Animal", {exact: true})).toHaveValue(recording.animalId);
  await expect(page.getByText("Frame apresentado confirmado", {exact: false})).toBeVisible();
  const video = page.locator(".validation-video-stage video");
  await video.evaluate(element => {
    (element as HTMLVideoElement).requestVideoFrameCallback((_now, frame) => {
      element.setAttribute("data-presented-time", String(frame.mediaTime));
    });
  });
  await page.getByRole("button", {name: "Próximo frame"}).click();
  await expect.poll(async () => Number(await video.getAttribute("data-presented-time"))).toBeCloseTo(.8, 3);
  await expect(page.getByText("Frame 20 · 0.800 s · 2/2")).toBeVisible();
  await expect(page.getByText("Frame apresentado confirmado", {exact: false})).toBeVisible();
});

test("One validation plan opens cached originals and skips points already submitted", async ({page}) => {
  const first = {...experimentFixture(), trackingSelection: undefined};
  const second = {...experimentFixture(), id: "another-open-field", title: "Outra gravação",
    trackingSelection: undefined, video: {...first.video, sha256: "b".repeat(64), filename: "another.mp4"}};
  const recordings = [first, second].map((item, i) => ({
    videoId: `oft-${i}`, videoSha256: item.video.sha256, filename: item.video.filename,
    protocol: "open_field", partition: "train", animalId: `animal-${i}`,
    width: 640, height: 480, timingSource: "ffprobe_best_effort_pts",
    frames: [{frameIndex: 10, timestampSec: .4, seekSec: .42}, {frameIndex: 20, timestampSec: .8, seekSec: .82}], clips: [],
  }));
  const validationReferences = ["nose","head_midpoint","neck","mid_back","tail_base"].map((keypoint, i): HumanAnnotation => ({
    id: `annotation-${i}`, experimentId: first.id, videoSha256: recordings[0].videoSha256!,
    frameIndex: 10, timestampSec: .4, annotatorId: "observer", reviewerId: null, animalId: recordings[0].animalId,
    keypoint, xPx: null, yPx: null, visibility: "uncertain", status: "submitted", revision: 1,
    createdAt: "2026-12-02T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z",
  }));
  await prepareDesktop(page, "idle", [], [], {experiments: [first, second], localJobs: [], colabJobs: [], tracking: {}, forcedSwim: {}, colabResults: {},
    cachedValidationExperiments: [first.id, second.id], validationReferences});
  await page.goto("/");
  await page.getByRole("heading", {name: first.title, exact: true}).click();
  await page.getByRole("tab", {name: "Arquivos", exact: true}).click();
  await page.getByRole("button", {name: "Referência humana", exact: true}).click();
  const plan = {schemaVersion: 1, selectionVersion: "oft-temporal-strata-1", anatomySchema: "wistar_anatomy_v1", seed: 42, recordings};
  await page.getByLabel("Plano de amostragem JSON").setInputFiles({name: "plan.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(plan))});
  await expect(page.getByText("Original verificado no cache local.")).toBeVisible();
  await expect(page.getByText("Frame apresentado confirmado", {exact: false})).toBeVisible();
  await expect(page.getByLabel("Animal", {exact: true})).toHaveAttribute("readonly", "");
  await page.getByLabel("Identificador do anotador").fill("observer");
  await expect(page.getByText("5/10 pontos enviados", {exact: false})).toBeVisible();
  await page.getByRole("button", {name: "Próximo ponto pendente"}).click();
  await expect(page.getByText("Frame 20 · 0.800 s · 2/2")).toBeVisible();
  await expect(page.getByRole("combobox", {name: "Ponto", exact: true})).toHaveText("Focinho");
  await page.getByRole("combobox", {name: "Visibilidade"}).click();
  await page.getByRole("option", {name: "Ocluso", exact: true}).click();
  await page.getByRole("button", {name: "Enviar e avançar"}).click();
  await expect(page.getByRole("combobox", {name: "Ponto", exact: true})).toHaveText("Centro da cabeça");
  await expect(page.getByText("6/10 pontos enviados", {exact: false})).toBeVisible();
  const saved = await page.evaluate(() => window.__desktopTest.calls.find(call => call.command === "save_validation_annotation"));
  expect(saved?.args.annotation).toMatchObject({frameIndex: 20, timestampSec: .8, animalId: "animal-0",
    keypoint: "nose", visibility: "occluded", xPx: null, yPx: null, submitForReview: true});
  await page.getByRole("combobox", {name: "Gravação do plano"}).click();
  await page.getByRole("option", {name: second.title}).click();
  await expect(page.getByRole("heading", {name: second.title, exact: true})).toBeVisible();
  await expect(page.getByText("Original verificado no cache local.")).toBeVisible();
  await expect(page.getByText("Frame apresentado confirmado", {exact: false})).toBeVisible();
  await expect(page.getByLabel("Animal", {exact: true})).toHaveValue("animal-1");
  const calls = await page.evaluate(() => window.__desktopTest.calls.filter(call => call.command === "get_verified_validation_video"));
  expect(calls.map(call => [call.args.experimentId, call.args.expectedSha256])).toEqual([
    [first.id, first.video.sha256], [second.id, second.video.sha256],
  ]);
});

test("Visual estimates fill axis and box gaps without resuming after intervention",async({page})=>{
  const samples:PoseSample[]=sampleFixture().map(row=>{
    const stopped=row.frameIndex>=30,gap=row.frameIndex===20||row.frameIndex===21,unknown=row.frameIndex===23;
    const path=Array.from({length:7},(_,i)=>({x:row.xPx!-22+i*7,y:row.yPx!}));
    return {...row,...(gap?{status:"missing" as const,xPx:null,yPx:null,bbox:undefined,trackingAccepted:false}:{}),
      ...(stopped?{status:"missing" as const,xPx:null,yPx:null,bbox:undefined,trackingAccepted:false,reason:"researcher_intervention"}:{}),
      bodyAxis:{schemaVersion:"body-axis-2",frameIndex:row.frameIndex,timestampSec:row.timestampSec,points:gap||stopped?[]:path,
        state:gap||stopped?"missing":"reliable",reason:gap?"no_contour":"ok",rawAngleRad:0,angleRad:0,anisotropy:4,filtered:false,anatomicalPose:false},
      oftLayers:{version:"oft-layers-1",orientation:{state:"missing",reason:"head_tail_unresolved",head:null,tailBase:null,tailTip:null,confidence:0,source:null,metricEligible:false},
        visualization:{version:"image_flow_and_mask_v1",state:stopped?"stopped":"estimated",source:stopped?null:gap?"optical_flow":"observed_geometry",
          points:stopped?[]:path,head:stopped||unknown?null:path[6],tailBase:stopped||unknown?null:path[0],box:stopped?null:row.bbox!,
          orientationSource:stopped||unknown?"unknown":"bidirectional_recovery",ageSec:stopped?null:gap?.08:0,supportScore:stopped||unknown?0:.2,metricEligible:false,
          temporal:{version:"offline_pose_v1",orientationState:stopped||unknown?"unknown":"estimated",margin:unknown?0:4,uncertaintyPx:stopped?null:2,metricEligible:false,...(!stopped&&!unknown?{anchorFrameIndex:25}:{})}},
        rearing:{classification:"UNKNOWN",reviewStatus:"pending",metricEligible:false}}};
  });
  await openExperiment(page,"idle",samples);
  await page.getByRole("tab",{name:"Detalhes",exact:true}).click();
  const video=page.locator(".tracking-details-player video");
  for(const index of [19,20,21,22,23,21]){
    await video.evaluate((v,t)=>{(v as HTMLVideoElement).currentTime=t;},index/25);
    await expect(page.locator('.tracking-details-player rect[data-frame-index]')).toHaveAttribute('data-frame-index',String(index));
    const overlay=page.locator('.tracking-details-player g[data-axis-state]');
    await expect(overlay.locator('polyline')).toHaveCount(1);
    await expect(overlay.locator('[data-head-marker="triangle"]')).toHaveCount(index===23?0:1);
    if(index!==23)await expect(overlay.locator('[data-orientation-source="bidirectional_recovery"]')).toHaveCount(1);
    await expect(overlay.locator('text')).toHaveCount(0);
    if(index===20||index===21)await expect(overlay).toHaveAttribute('data-visual-source','optical_flow');
  }
  await video.evaluate(v=>{(v as HTMLVideoElement).currentTime=1.24;});
  await expect(page.locator(".tracking-details-player > svg :is(rect, polyline, [data-head-marker])")).toHaveCount(0);
});

test("Layered orientation stays identified and disappears after intervention",async({page})=>{
  const samples:PoseSample[]=sampleFixture().map(row=>{
    const stopped=row.frameIndex>=30;
    return {...row,...(stopped?{bbox:undefined,status:"missing" as const,xPx:null,yPx:null,trackingAccepted:false,reason:"researcher_intervention"}:{}),
      bodyAxis:{schemaVersion:"body-axis-2",frameIndex:row.frameIndex,timestampSec:row.timestampSec,
        points:stopped?[]:Array.from({length:7},(_,i)=>({x:row.xPx!-22+i*7,y:row.yPx!})),state:stopped?"missing":"reliable",
        reason:stopped?"researcher_intervention":"ok",rawAngleRad:0,angleRad:0,anisotropy:4,filtered:false,anatomicalPose:false},
      oftLayers:{version:"oft-layers-1",orientation:{state:stopped?"missing":"estimated",reason:"orientation_pending_review",
        head:stopped?null:{x:row.xPx!+22,y:row.yPx!},tailBase:stopped?null:{x:row.xPx!-22,y:row.yPx!},tailTip:null,
        confidence:.4,source:stopped?null:"temporal_estimate",metricEligible:false},
        rearing:{classification:"UNKNOWN",reviewStatus:"pending",metricEligible:false}}};
  });
  await openExperiment(page,"idle",samples);
  await page.getByRole("tab",{name:"Detalhes",exact:true}).click();
  const video=page.locator(".tracking-details-player video");
  await video.evaluate(v=>{(v as HTMLVideoElement).currentTime=.8;});
  const overlay=page.locator('.tracking-details-player g[data-axis-state="reliable"]');
  await expect(overlay).toHaveAttribute("data-frame-index","20");
  await expect(overlay.locator('[data-head-marker="triangle"]')).toHaveCount(1);
  await expect(overlay.locator('text')).toHaveCount(0);
  await expect(overlay.locator('[data-orientation-source="temporal_estimate"]')).toHaveCount(1);
  await video.evaluate(v=>{(v as HTMLVideoElement).currentTime=1.24;});
  await expect(page.locator(".tracking-details-player > svg :is(rect, polyline, [data-head-marker])")).toHaveCount(0);
});

test("Details overlay follows presented frames between timeupdate events and after a paused seek",async({page})=>{
  const samples = sampleFixture().map((row): PoseSample => ({ ...row, arenaToVideo: [1, 0, row.frameIndex, 0, 1, -3] }));
  await openExperiment(page, "idle", samples);
  await page.getByRole("tab",{name:"Detalhes",exact:true}).click();
  const video=page.locator(".tracking-details-player video");
  await expect(video).toBeVisible();
  // Sample the rendered overlay on the next paint after each native frame callback.
  // A timeupdate-driven implementation leaves the previous box for several frames.
  const observations=await video.evaluate(async node=>{
    const v=node as HTMLVideoElement;
    v.playbackRate=.5;
    const rows:{pts:number;frame:number;boxX:number;transform?:string|null}[]=[];
    const done=new Promise<void>(resolve=>{
      const frame:VideoFrameRequestCallback=(_now,metadata)=>{
        requestAnimationFrame(()=>requestAnimationFrame(()=>{
          const rect=document.querySelector(".tracking-details-player rect[data-frame-index]");
          if(rect)rows.push({pts:metadata.mediaTime,frame:Number(rect.getAttribute("data-frame-index")),boxX:Number(rect.getAttribute("x")),
            transform:rect.parentElement?.getAttribute("transform")});
          if(rows.length>=12||v.ended){v.pause();resolve();}else v.requestVideoFrameCallback(frame);
        }));
      };
      v.requestVideoFrameCallback(frame);
    });
    await v.play();await done;return rows;
  });
  expect(observations.length).toBeGreaterThanOrEqual(12);
  for(const row of observations){
    expect(row.frame,`presented PTS ${row.pts}`).toBe(Math.floor((row.pts+1e-6)*25));
    expect(row.boxX).toBe(280+row.frame/2);
    expect(row.transform).toBe(`matrix(1 0 0 1 ${row.frame} -3)`);
  }
  await video.evaluate(v=>{(v as HTMLVideoElement).currentTime=1.24;});
  await expect(page.locator("rect[data-frame-index]")).toHaveAttribute("data-frame-index","31");
  await expect.poll(()=>video.evaluate(v=>(v as HTMLVideoElement).paused)).toBe(true);
});

test("Details fullscreen keeps tracking aligned with the presented video frame", async ({ page }) => {
  const samples = sampleFixture().map((row): PoseSample => ({ ...row, arenaToVideo: [1, 0, row.frameIndex, 0, 1, -3] }));
  await openExperiment(page, "idle", samples);
  await page.getByRole("tab", { name: "Detalhes", exact: true }).click();
  const stage = page.locator(".tracking-details-player");
  const video = stage.locator("video");
  const box = stage.locator("rect[data-frame-index]");
  const seek = (time: number) => video.evaluate((element, seconds) => { (element as HTMLVideoElement).currentTime = seconds; }, time);

  await seek(.4);
  await expect(box).toHaveAttribute("data-frame-index", "10");
  await expect(video).toHaveAttribute("controlsList", "nofullscreen");
  await stage.getByRole("button", { name: "Tela cheia", exact: true }).click();
  await expect(page.locator(".tracking-details-player:fullscreen")).toHaveCount(1);

  await seek(.8);
  await expect(box).toHaveAttribute("data-frame-index", "20");
  await expect(stage.locator("svg > g[transform='matrix(1 0 0 1 20 -3)']")).toBeVisible();
  const alignment = await stage.evaluate(element => {
    const media = element.querySelector("video")!;
    const overlay = element.querySelector<SVGSVGElement>(":scope > svg")!;
    const bounds = media.getBoundingClientRect();
    const scale = Math.min(bounds.width / media.videoWidth, bounds.height / media.videoHeight);
    const transform = overlay.getScreenCTM()!;
    return {
      xOffset: transform.e - (bounds.left + (bounds.width - media.videoWidth * scale) / 2),
      yOffset: transform.f - (bounds.top + (bounds.height - media.videoHeight * scale) / 2),
      xScale: transform.a - scale,
      yScale: transform.d - scale,
    };
  });
  expect(Math.abs(alignment.xOffset)).toBeLessThan(1);
  expect(Math.abs(alignment.yOffset)).toBeLessThan(1);
  expect(alignment.xScale).toBeCloseTo(0, 2);
  expect(alignment.yScale).toBeCloseTo(0, 2);

  await stage.getByRole("button", { name: "Sair da tela cheia" }).click();
  await expect(page.locator(":fullscreen")).toHaveCount(0);
  await expect(box).toHaveAttribute("data-frame-index", "20");

  await stage.getByRole("button", { name: "Tela cheia", exact: true }).click();
  await expect(page.locator(".tracking-details-player:fullscreen")).toBeVisible();
  await video.evaluate(element => (element as HTMLVideoElement).play());
  await expect.poll(async () => Number(await box.getAttribute("data-frame-index"))).toBeGreaterThan(25);
  await video.evaluate(element => (element as HTMLVideoElement).pause());
  await stage.getByRole("button", { name: "Sair da tela cheia" }).click();
  await expect(page.locator(":fullscreen")).toHaveCount(0);
  await expect(box).toBeVisible();
});

test("Body axis rejects a perpendicular spike consistently when seeking forward and backward",async({page})=>{
  const samples=sampleFixture().map(row=>{
    const vertical=row.frameIndex===20;
    const x=row.xPx!,y=row.yPx!;
    return {...row,contour:Array.from({length:40},(_,i)=>{
      const t=i*Math.PI*2/40,a=24*Math.cos(t),b=7*Math.sin(t);
      return {x:x+(vertical?-b:a),y:y+(vertical?a:b)};
    })};
  });
  await openExperiment(page,"idle",samples);
  await page.getByRole("tab",{name:"Detalhes",exact:true}).click();
  const video=page.locator(".tracking-details-player video");
  const overlay=page.locator(".tracking-details-player g[data-axis-state]");
  for(const frame of [19,20,21,20,19]){
    await video.evaluate((v,t)=>{(v as HTMLVideoElement).currentTime=t;},frame/25);
    await expect(page.locator("rect[data-frame-index]")).toHaveAttribute("data-frame-index",String(frame));
    await expect(overlay).toHaveAttribute("data-axis-state",frame===20?"outlier":"reliable");
    if(frame===20){
      await expect(overlay.locator("polyline")).toHaveCount(0);
      await expect(overlay).toHaveAttribute("aria-label","Orientação incerta");
      await expect(overlay.locator("text")).toHaveCount(0);
    }else{
      const points=await overlay.locator("polyline").getAttribute("points");
      const path=points!.split(" ").map(p=>p.split(",").map(Number));
      expect(Math.abs(path.at(-1)![0]-path[0][0])).toBeGreaterThan(20);
      expect(Math.abs(path.at(-1)![1]-path[0][1])).toBeLessThan(3);
    }
  }
});
