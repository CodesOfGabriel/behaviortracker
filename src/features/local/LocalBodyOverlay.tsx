import { t } from "../../i18n";
import { useMemo } from "react";
import type { PoseSample } from "../../types";
import { bodyAxisAt } from "../../lib/body-axis";
import { acceptedLocalBody } from "../../lib/local-motion";
import { anatomicalMarkerSize, headTriangle } from "../../lib/oft-layers";

export function LocalBodyOverlay({ sample, samples, width, height }: { sample?: PoseSample;samples?:readonly PoseSample[]; width: number; height: number }) {
  const observation=useMemo(()=>sample?.oftLayers ? sample.bodyAxis : bodyAxisAt(sample,samples),[sample,samples]);
  const visual=sample?.oftLayers?.visualization;
  const inferred=!!visual&&(visual.source!=="observed_geometry"||visual.temporal?.occlusionBridge===true);
  const path=visual?.points??observation?.points??[];
  if (!path.length) return observation&&observation.state!=="missing"?<g pointerEvents="none" aria-label={t("Orientação incerta")} data-axis-state={observation.state} data-axis-reason={observation.reason}/>:null;
  const uncertain=inferred || !sample || !acceptedLocalBody(sample);
  const color=uncertain?"#ffca70":"#6be7ff";
  const orientation=visual?{state:"estimated",head:visual.head,tailBase:visual.tailBase,source:visual.orientationSource,headRegion:undefined}:sample?.oftLayers?.orientation;
  const marker=orientation?.head&&orientation.tailBase?anatomicalMarkerSize(orientation.head,orientation.tailBase,sample?.bbox??visual?.box):null;
  return <g pointerEvents="none" aria-label={uncertain?t("Silhueta incerta · eixo corporal estimado"):t("Eixo corporal estimado pela silhueta")} data-visual-source={visual?.source} data-estimate-age={visual?.ageSec} data-axis-state={observation?.state} data-axis-reason={observation?.reason} data-frame-index={sample?.frameIndex}>
    <polyline points={path.map(p=>`${p.x},${p.y}`).join(" ")} fill="none" stroke={color} strokeDasharray={uncertain?`${width/160} ${width/250}`:undefined} strokeWidth={Math.max(2,width/500)} strokeLinejoin="round" />
    {path.map((p,i)=><circle key={i} cx={p.x} cy={p.y} r={Math.max(3,width/400)} fill={color} stroke="#16313a" strokeWidth={Math.max(1,width/1400)} />)}
    {orientation?.state==="estimated"&&orientation.head&&orientation.tailBase&&marker&&<g aria-label={t("Cabeça estimada")} data-orientation-source={orientation.source} data-head-region={orientation.headRegion}>
      <polygon data-head-marker="triangle" points={headTriangle(orientation.head,orientation.tailBase,marker.headRadius).map(p=>`${p.x},${p.y}`).join(" ")} fill="none" stroke="#ffca70" strokeWidth={marker.stroke} strokeDasharray={inferred?"2 1.5":undefined}/>
      <circle aria-label={t("Base da cauda estimada")} cx={orientation.tailBase.x} cy={orientation.tailBase.y} r={marker.tailRadius} fill="none" stroke="#ffca70" strokeWidth={marker.stroke} strokeDasharray={inferred?"2 1.5":undefined}/>
    </g>}
  </g>;
}
