import { getAppLanguage, t } from "../../i18n";
import { useState } from "react";
import type { LocalJob } from "./api";
import type { BoundingBox, Point, PoseSample, WistarLabObservation, WistarLandmark } from "../../types";
import type { PreviewLandmarks } from "../../lib/resnet-preview";
import { acceptedLocalBody } from "../../lib/local-motion";

const parts: [WistarLandmark | "mid_back",string,string][] = [
  ["nose","Focinho","#ffd164"], ["head_midpoint","Centro da cabeça","#65d8ef"],
  ["neck","Nuca","#8ce48e"], ["mid_back","Centro do dorso","#c3abff"], ["tail_base","Base da cauda","#e7a4f7"],
];

const layerChoices = [
  ["box", "Caixa e centro"], ["contour", "Contorno corporal"], ["landmarks", "Landmarks aceitos"],
  ["skeleton", "Linha corporal"], ["direction", "Ângulo na legenda"], ["region", "Região experimental"],
  ["scores", "Scores"], ["raw", "Candidatos neurais brutos"],
  ["poseCrop", "Recorte de pose (diagnóstico)"],
] as const;

type Layers = Record<(typeof layerChoices)[number][0], boolean>;

export function useWistarLabLayers() {
  return useState<Layers>({ box: true, contour: true, landmarks: true, skeleton: true, direction: true,
    region: true, scores: false, raw: false, poseCrop: false });
}

export function WistarLabLayerControls({ layers, onChange, showPoseCrop = false }: {
  layers: Layers; onChange: (value: Layers) => void; showPoseCrop?: boolean;
}) {
  return <details className="details-corrections">
    <summary>{t("Camadas de anatomia experimental")}</summary>
    <fieldset className="wistar-layer-controls">
      <legend>{t("Exibir no vídeo original")}</legend>
      {layerChoices.filter(([key]) => key !== "poseCrop" || showPoseCrop).map(([key, label]) => <label key={key}><input type="checkbox" checked={layers[key]}
        onChange={event => onChange({ ...layers, [key]: event.target.checked })} /> {t(label)}</label>)}
    </fieldset>
  </details>;
}

export function resnetBodyOverlay(sample: PoseSample): { box?: BoundingBox; contour?: Point[]; uncertain?: boolean; contourReason?: string } {
  const { bbox: box, contour, localQuality, wistarLab: pose } = sample;
  const rejected = (reason: string) => ({ contourReason: contour?.length ? reason : t("Máscara não produzida") });
  if (!box || sample.source !== "segmented" || !acceptedLocalBody(sample) || localQuality?.identity === "unverified"
      || ["occluded", "researcher_intervention", "researcher_intervention_pending", "animal_removed"].includes(sample.reason ?? "")
      || (localQuality && localQuality.geometry !== "floor" && localQuality.geometry !== "boundary")) {
    return rejected(t("Máscara rejeitada pela qualidade do rastreamento ou pela geometria"));
  }
  const coversBody = (["head_midpoint", "mid_back", "tail_base"] as const).every(name => {
    const landmark = pose?.landmarks[name];
    const point = landmark?.point;
    return landmark?.state !== "observed" || !point || (point.x >= box.x && point.x <= box.x + box.width
      && point.y >= box.y && point.y <= box.y + box.height);
  });
  if (!coversBody && localQuality?.geometry !== "boundary") return rejected(t("Máscara rejeitada por desacordo com os landmarks"));
  const uncertain = sample.status !== "valid" || localQuality?.geometry === "boundary";
  return contour && contour.length >= 3 && contour.every(p => Number.isFinite(p.x) && Number.isFinite(p.y))
    ? { box, contour, uncertain } : { box, ...rejected(t("Máscara rejeitada por contorno inválido")) };
}

export function WistarLabCoverage({ summary }: { summary: NonNullable<LocalJob["report"]["wistarLab"]> }) {
  return <div className="details-chart-note">
    {summary.backend && <p>{t("Inferência em ")}{summary.backend}{t(" · lote de ")}{summary.batchSize ?? 2}</p>}
    <p>{t("Orientação em ")}{summary.frames.toLocaleString(getAppLanguage())}{t(" quadros · ")}{(summary.counts.observed ?? 0).toLocaleString(getAppLanguage())}{t(" com duas âncoras · ")}{(summary.counts.estimated ?? 0).toLocaleString(getAppLanguage())}{t(" estimadas · ")}{(summary.counts.unoriented ?? 0).toLocaleString(getAppLanguage())}{t(" eixos sem direção")}</p>
    {summary.orientationRecovery && <p>{t("Segunda passagem experimental · ")}{summary.orientationRecovery.newSigned.toLocaleString(getAppLanguage())}{t(" novas orientações · ")}{summary.orientationRecovery.newUnsigned.toLocaleString(getAppLanguage())}{t(" novos eixos sem sentido")}</p>}
    <p>{parts.filter(([key]) => key !== "mid_back" || summary.modelId === "oft_resnet50_d").map(([key,label]) => `${t(label)} ${((summary.counts[key] ?? 0)/Math.max(1,summary.frames)*100).toLocaleString(getAppLanguage(), {maximumFractionDigits:1})}%`).join(" · ")}</p>
  </div>;
}

function regionLabel(region: string) {
  if (region === "center" || region === "central") return t("Centro");
  if (region === "periphery") return t("Periferia");
  if (region === "boundary") return t("Limite da arena");
  if (region.startsWith("arm_")) return t("Braço {0}", region.slice(4));
  if (region.startsWith("pot_")) return t("Região do pote {0}", region.slice(4));
  return t("Região indeterminada");
}

export function WistarLabFrameNote({ pose, layers }: { pose: WistarLabObservation; layers: Layers }) {
  const labels={observed:t("Duas âncoras neurais aceitas"),estimated:t("Orientação estimada"),unoriented:t("Eixo sem direção"),unknown:t("Orientação desconhecida")};
  const orientation = pose.recovery?.orientation ?? pose.orientation;
  return <p className="details-chart-note">{t("Quadro ")}{pose.frameIndex} · {pose.timestampSec.toFixed(3)} s · {labels[orientation.state]}
    {pose.cropSource === "observed_body_fallback" && " · Recorte pela caixa corporal observada"}
    {pose.recovery?.orientation && t(" na segunda passagem")}
    {layers.direction && orientation.state === "estimated" && orientation.angleDeg != null && ` (${orientation.angleDeg.toFixed(1)}°)`}
    {pose.recovery?.headDirection && t(" · Direção da cabeça estimada em {0}°", pose.recovery.headDirection.angleDeg.toFixed(1))}
    {pose.orientation.source === "nose+aligned_ram_arm" && t(" pelo focinho e pelo braço")}
    {layers.region && ` · ${regionLabel(pose.region)}`} · {parts.flatMap(([key,label]) => {
    const r=pose.recovery?.landmarks?.[key] ?? pose.landmarks[key];
    return r ? [`${t(label)}${t(r.point ? r.state === "estimated" || pose.recovery?.landmarks ? " estimado" : " aceito" : " desconhecido")}${!layers.scores || r.score == null ? "" : ` (${r.score.toFixed(2)})`}`] : [];
  }).join(" · ")}</p>;
}

export function WistarLabOverlay({ pose, layers, contour, uncertainContour, width, motion, preview }: {
  pose: WistarLabObservation; layers: Layers; contour?: Point[]; width: number; motion?: string;
  preview?: PreviewLandmarks; uncertainContour?: boolean;
}) {
  const stroke=Math.max(2,width/600);
  const skeleton = pose.recovery?.skeleton ?? pose.skeleton;
  const orientation = pose.recovery?.orientation ?? pose.orientation;
  const trackingBox = pose.recovery?.recoveredTrackingBox ?? pose.trackingBox;
  const debugCrop = pose.modelId === "oft_resnet50_d" && layers.poseCrop ? pose.anatomicalSearchBox : null;
  const direction=!skeleton && orientation.state === "unoriented" && orientation.angleDeg != null ? orientation.angleDeg*Math.PI/180 : null;
  const start=trackingBox && {x:trackingBox.x+trackingBox.width/2,y:trackingBox.y+trackingBox.height/2};
  const axisHalfLength=trackingBox ? Math.max(25,Math.min(Math.max(trackingBox.width,trackingBox.height)*.48,width*.055)) : 0;
  const end=start && direction!=null ? {x:start.x+Math.cos(direction)*axisHalfLength,y:start.y+Math.sin(direction)*axisHalfLength} : null;
  return <g aria-label={pose.modelId === "oft_resnet50_d" ? t("Anatomia experimental ResNet-50 D") : t("Anatomia experimental Wistar Lab V1")} data-frame-index={pose.frameIndex}
    data-timestamp-sec={pose.timestampSec} pointerEvents="none">
    <g transform={motion}>
      {debugCrop && <g aria-label={t("Recorte de pose (diagnóstico)")}>
        <rect x={debugCrop.x} y={debugCrop.y} width={debugCrop.width} height={debugCrop.height}
          fill="none" stroke="#ffd164" strokeDasharray={`${3*stroke} ${2*stroke}`} strokeWidth={stroke}/>
        <text x={debugCrop.x+2*stroke} y={debugCrop.y+8*stroke} fill="#ffd164" stroke="#15202a" paintOrder="stroke"
          strokeWidth={stroke*.8} fontSize={6*stroke}>{t("Recorte de pose")}</text>
      </g>}
      {layers.contour && contour && contour.length >= 3 &&
        <polygon aria-label={uncertainContour ? t("Contorno corporal incerto") : t("Contorno corporal")}
          points={contour.map(p => `${p.x},${p.y}`).join(" ")} fill="none" opacity={.85} strokeWidth={stroke}
          stroke={uncertainContour ? "#e8b86d" : "#51ddce"} strokeDasharray={uncertainContour ? `${3*stroke} ${2*stroke}` : undefined} />}
      {layers.skeleton && skeleton && <polyline aria-label={t("Linha corporal")} points={skeleton.points.map(p=>`${p.x},${p.y}`).join(" ")} fill="none"
        stroke={skeleton.state === "anchored" ? "#e7f4ed" : skeleton.state === "estimated" ? "#ffd85f" : "#abb3bd"}
        strokeWidth={stroke} strokeDasharray={skeleton.state === "estimated" ? `${3*stroke} ${2*stroke}` : undefined} />}
      {layers.skeleton && !skeleton && orientation.state === "unoriented" && start && end &&
        <line aria-label={t("Eixo sem direção")} x1={2*start.x-end.x} y1={2*start.y-end.y} x2={end.x} y2={end.y}
          stroke="#abb3bd" strokeWidth={stroke} />}
    </g>
    {parts.map(([key,label,color])=>{
      const p=pose.recovery?.landmarks?.[key] ?? pose.landmarks[key];
      if (!p) return null;
      const display = preview ? preview[key]?.point : p.state !== "unknown" ? p.point : null;
      const estimated = preview ? preview[key]?.state === "interpolated" : p.state === "estimated" || Boolean(pose.recovery?.landmarks);
      return <g key={key} aria-label={t(label)}>
        {layers.raw && p.raw && <path transform={motion} d={`M ${p.raw.x-2*stroke} ${p.raw.y} h ${4*stroke} M ${p.raw.x} ${p.raw.y-2*stroke} v ${4*stroke}`}
          opacity={.68} fill="none" stroke={color} strokeWidth={stroke*.65} />}
        {layers.landmarks && (preview || display) && <circle cx={display?.x ?? 0} cy={display?.y ?? 0} r={1.6*stroke}
          transform={preview ? undefined : motion} visibility={display ? undefined : "hidden"}
          data-preview-state={preview ? preview[key]?.state ?? "missing" : undefined}
          fill={estimated?"none":color} stroke={estimated?color:"#15202a"} strokeWidth={stroke*.65}/>}
      </g>;
    })}
  </g>;
}
