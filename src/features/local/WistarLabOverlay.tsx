import { useState } from "react";
import type { LocalJob } from "./api";
import type { Point, WistarLabObservation, WistarLandmark } from "../../types";

const parts: [WistarLandmark,string,string][] = [
  ["nose","Focinho","#ffd164"], ["head_midpoint","Centro da cabeça","#65d8ef"],
  ["neck","Nuca","#8ce48e"], ["tail_base","Base da cauda","#e7a4f7"],
];

const layerChoices = [
  ["box", "Caixa e centro"], ["contour", "Contorno corporal"], ["landmarks", "Landmarks aceitos"],
  ["skeleton", "Linha corporal"], ["direction", "Ângulo na legenda"], ["region", "Região experimental"],
  ["scores", "Scores"], ["raw", "Candidatos neurais brutos"],
] as const;

type Layers = Record<(typeof layerChoices)[number][0], boolean>;

export function useWistarLabLayers() {
  return useState<Layers>({ box: true, contour: true, landmarks: true, skeleton: true, direction: true,
    region: true, scores: false, raw: false });
}

export function WistarLabLayerControls({ layers, onChange }: { layers: Layers; onChange: (value: Layers) => void }) {
  return <details className="details-corrections">
    <summary>Camadas do Wistar Lab</summary>
    <fieldset className="wistar-layer-controls">
      <legend>Exibir no vídeo original</legend>
      {layerChoices.map(([key, label]) => <label key={key}><input type="checkbox" checked={layers[key]}
        onChange={event => onChange({ ...layers, [key]: event.target.checked })} /> {label}</label>)}
    </fieldset>
  </details>;
}

export function WistarLabCoverage({ summary }: { summary: NonNullable<LocalJob["report"]["wistarLab"]> }) {
  return <div className="details-chart-note">
    {summary.backend && <p>Inferência em {summary.backend} · lote de {summary.batchSize ?? 2}</p>}
    <p>Orientação em {summary.frames.toLocaleString("pt-BR")} quadros · {(summary.counts.observed ?? 0).toLocaleString("pt-BR")} com duas âncoras · {(summary.counts.estimated ?? 0).toLocaleString("pt-BR")} estimadas · {(summary.counts.unoriented ?? 0).toLocaleString("pt-BR")} eixos sem direção</p>
    {summary.orientationRecovery && <p>Segunda passagem experimental · {summary.orientationRecovery.newSigned.toLocaleString("pt-BR")} novas orientações · {summary.orientationRecovery.newUnsigned.toLocaleString("pt-BR")} novos eixos sem sentido</p>}
    <p>{parts.map(([key,label]) => `${label} ${((summary.counts[key] ?? 0)/Math.max(1,summary.frames)*100).toLocaleString("pt-BR", {maximumFractionDigits:1})}%`).join(" · ")}</p>
  </div>;
}

function regionLabel(region: string) {
  if (region === "center" || region === "central") return "Centro";
  if (region === "periphery") return "Periferia";
  if (region === "boundary") return "Limite da arena";
  if (region.startsWith("arm_")) return `Braço ${region.slice(4)}`;
  if (region.startsWith("pot_")) return `Região do pote ${region.slice(4)}`;
  return "Região indeterminada";
}

export function WistarLabFrameNote({ pose, layers }: { pose: WistarLabObservation; layers: Layers }) {
  const labels={observed:"Duas âncoras neurais aceitas",estimated:"Orientação estimada",unoriented:"Eixo sem direção",unknown:"Orientação desconhecida"};
  const orientation = pose.recovery?.orientation ?? pose.orientation;
  return <p className="details-chart-note">Quadro {pose.frameIndex} · {pose.timestampSec.toFixed(3)} s · {labels[orientation.state]}
    {pose.recovery?.orientation && " na segunda passagem"}
    {layers.direction && orientation.state === "estimated" && orientation.angleDeg != null && ` (${orientation.angleDeg.toFixed(1)}°)`}
    {pose.recovery?.headDirection && ` · Direção da cabeça estimada em ${pose.recovery.headDirection.angleDeg.toFixed(1)}°`}
    {pose.orientation.source === "nose+aligned_ram_arm" && " pelo focinho e pelo braço"}
    {layers.region && ` · ${regionLabel(pose.region)}`} · {parts.map(([key,label]) => {
    const r=pose.recovery?.landmarks?.[key] ?? pose.landmarks[key];
    return `${label}${r.point ? ` ${r.state === "estimated" || pose.recovery?.landmarks ? "estimado" : "aceito"}` : " desconhecido"}${!layers.scores || r.score == null ? "" : ` (${r.score.toFixed(2)})`}`;
  }).join(" · ")}</p>;
}

export function WistarLabOverlay({ pose, layers, contour, width }: {
  pose: WistarLabObservation; layers: Layers; contour?: Point[]; width: number;
}) {
  const stroke=Math.max(2,width/600);
  const skeleton = pose.recovery?.skeleton ?? pose.skeleton;
  const orientation = pose.recovery?.orientation ?? pose.orientation;
  const trackingBox = pose.recovery?.recoveredTrackingBox ?? pose.trackingBox;
  const direction=!skeleton && orientation.state === "unoriented" && orientation.angleDeg != null ? orientation.angleDeg*Math.PI/180 : null;
  const start=trackingBox && {x:trackingBox.x+trackingBox.width/2,y:trackingBox.y+trackingBox.height/2};
  const axisHalfLength=trackingBox ? Math.max(25,Math.min(Math.max(trackingBox.width,trackingBox.height)*.48,width*.055)) : 0;
  const end=start && direction!=null ? {x:start.x+Math.cos(direction)*axisHalfLength,y:start.y+Math.sin(direction)*axisHalfLength} : null;
  return <g aria-label="Anatomia experimental Wistar Lab V1" data-frame-index={pose.frameIndex}
    data-timestamp-sec={pose.timestampSec} pointerEvents="none">
    {layers.contour && contour && contour.length >= 3 &&
      <polygon aria-label="Contorno corporal" points={contour.map(p => `${p.x},${p.y}`).join(" ")}
        fill="none" stroke="#51ddce" opacity={.75} strokeWidth={stroke * .7} />}
    {layers.skeleton && skeleton && <polyline aria-label="Linha corporal" points={skeleton.points.map(p=>`${p.x},${p.y}`).join(" ")} fill="none"
      stroke={skeleton.state === "anchored" ? "#e7f4ed" : skeleton.state === "estimated" ? "#ffd85f" : "#abb3bd"}
      strokeWidth={stroke} strokeDasharray={skeleton.state === "estimated" ? `${3*stroke} ${2*stroke}` : undefined} />}
    {layers.skeleton && !skeleton && orientation.state === "unoriented" && start && end &&
      <line aria-label="Eixo sem direção" x1={2*start.x-end.x} y1={2*start.y-end.y} x2={end.x} y2={end.y}
        stroke="#abb3bd" strokeWidth={stroke} />}
    {parts.map(([key,label,color])=>{
      const p=pose.recovery?.landmarks?.[key] ?? pose.landmarks[key];
      const estimated = p.state === "estimated" || Boolean(pose.recovery?.landmarks);
      return <g key={key} aria-label={label}>
        {layers.raw && p.raw && <path d={`M ${p.raw.x-2*stroke} ${p.raw.y} h ${4*stroke} M ${p.raw.x} ${p.raw.y-2*stroke} v ${4*stroke}`}
          opacity={.68} fill="none" stroke={color} strokeWidth={stroke*.65} />}
        {layers.landmarks && p.point && p.state!=="unknown" && <circle cx={p.point.x} cy={p.point.y} r={1.6*stroke}
          fill={estimated?"none":color} stroke={estimated?color:"#15202a"} strokeWidth={stroke*.65}/>}
      </g>;
    })}
  </g>;
}
