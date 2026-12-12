import { t } from "../../i18n";
import type { BehaviorAnnotation, BehaviorEvent } from "../../lib/behavior/types";
import { postureLabels } from "../../lib/behavior/types";
import { EventTimeline, timelinePercent } from "../results/EventTimeline";

export function BehaviorEthogram({intervals, duration, time, onSeek, peaks=[], selectedPeakId, onSelectPeak}: {
  intervals: (BehaviorAnnotation | BehaviorEvent)[]; duration: number; time: number; onSeek: (time: number) => void;
  peaks?: BehaviorAnnotation[]; selectedPeakId?:string; onSelectPeak?:(peak:BehaviorAnnotation)=>boolean|void;
}) {
  return <EventTimeline label={t("Linha do tempo comportamental")} duration={duration} time={time} onSeek={onSeek}
    seekLabel="Posição no vídeo para anotação" legend={<span>{t("Áreas vazias: ainda não anotadas")}</span>}>
      {intervals.map(item => {
        const label = "behavior" in item ? item.behavior : item.label!;
        const start = item.startSec!, end = item.endSec!;
        return <button type="button" key={"eventId" in item ? item.eventId : item.id} className={`behavior-segment behavior-${label}`}
          style={{left: `${100*start/duration}%`, width: `${Math.max(.15,100*(end-start)/duration)}%`}}
          title={`${t(postureLabels[label])} · ${start.toFixed(3)}–${end.toFixed(3)} s`}
          aria-label={t("{0}, início {1} segundos", t(postureLabels[label]), start.toFixed(3))} onClick={() => onSeek(start)}/>;
      })}
      {peaks.map(peak=><button key={peak.id} type="button" className={`behavior-peak behavior-${peak.label}`}
        style={{left:`${timelinePercent(peak.timestampSec!, duration)}%`}}
        aria-label={t("Ápice em {0} segundos · {1}", peak.timestampSec!.toFixed(3), t(postureLabels[peak.label!]))}
        aria-pressed={selectedPeakId===peak.id} title={t("Ápice · {0} s · {1}", peak.timestampSec!.toFixed(3), t(postureLabels[peak.label!]))}
        onClick={()=>{if(onSelectPeak?.(peak)!==false)onSeek(peak.timestampSec!);}}/>)}
  </EventTimeline>;
}
