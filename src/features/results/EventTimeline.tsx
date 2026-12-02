import type { ReactNode } from "react";

export function timelinePercent(seconds: number, duration: number) {
  return duration > 0 ? Math.max(0, Math.min(100, 100 * seconds / duration)) : 0;
}

export function EventTimeline({ label, duration, time, onSeek, seekLabel, legend, children }: {
  label: string;
  duration: number;
  time?: number;
  onSeek?: (seconds: number) => void;
  seekLabel?: string;
  legend?: ReactNode;
  children: ReactNode;
}) {
  return <div className="behavior-ethogram" role="group" aria-label={label}>
    <div className="behavior-ethogram-track">
      {children}
      {time !== undefined && <span className="behavior-playhead" style={{ left: `${timelinePercent(time, duration)}%` }}/>}
    </div>
    {onSeek && <input type="range" min={0} max={duration} step="0.001" value={Math.min(time ?? 0, duration)}
      aria-label={seekLabel} onChange={event => onSeek(Number(event.target.value))}/>}
    <div className="behavior-timeline-labels"><span>0 s</span>{legend}<span>{duration.toFixed(2)} s</span></div>
  </div>;
}
