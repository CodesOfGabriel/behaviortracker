"""Make an offline, overlay-free review package from saved peaks or full sessions."""
import argparse
import base64
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
import json
import math
from pathlib import Path
import sqlite3
import subprocess
import tempfile

from common import write_json
from behavior.export_dataset import active_annotations
from behavior.open_field import read_samples, sha256


def desktop_sessions(profile):
    database = (profile/"behavetracker.sqlite3").resolve()
    by_job = defaultdict(list)
    wal = database.with_name(database.name+"-wal")
    uri = database.as_uri()+"?mode=ro"+("" if wal.exists() else "&immutable=1")
    with sqlite3.connect(uri, uri=True) as db:
        for job, value in db.execute("SELECT tracking_job_id, annotation_json FROM behavior_annotations ORDER BY sequence"):
            by_job[job].append(json.loads(value))
        sessions = []
        for job, history in by_job.items():
            _, peaks = active_annotations(history)
            peaks = [p for p in peaks if p["label"].startswith("REARING_")]
            if not peaks:
                continue
            directory = profile/"local-tracking"/job
            request = json.loads((directory/"request.json").read_text(encoding="utf-8"))
            digest, filename, original = db.execute(
                """SELECT job.video_sha256, staging.original_filename, staging.local_path
                   FROM local_tracking_jobs job JOIN video_staging staging ON staging.upload_id=job.upload_id
                   WHERE job.job_id=? AND job.state='succeeded'""", (job,)).fetchone()
            if any(p["videoSha256"] != digest or p["trackingJobId"] != job for p in peaks):
                raise ValueError("Apex provenance differs from the selected recording")
            sessions.append(dict(videoId=f"rearing-{len(sessions)+1:02d}", trackingJobId=job, videoSha256=digest,
                file=original, name=filename, trackingDirectory=str(directory), peaks=peaks,
                autorotate=bool(request.get("config", {}).get("autorotate", False))))
    return sessions


def packet_clock(path, ffprobe):
    result = subprocess.run([ffprobe, "-v", "error", "-select_streams", "v:0",
        "-show_entries", "packet=pts_time,duration_time:stream=duration", "-of", "json", str(path)],
        check=True, capture_output=True, text=True, encoding="utf-8")
    video = json.loads(result.stdout)
    times = sorted(float(p["pts_time"]) for p in video.get("packets", []) if "pts_time" in p)
    duration = float(video["streams"][0]["duration"])
    if not times or not all(math.isfinite(t) for t in times) or not math.isfinite(duration) or duration <= times[-1]:
        raise ValueError("Video clock is unavailable")
    return times, duration


def make_media(session, temporary, ffmpeg, ffprobe):
    source = Path(session["file"])
    if sha256(source) != session["videoSha256"]:
        raise ValueError(f"Original SHA-256 differs for {session['videoId']}")
    original_times, duration = packet_clock(source, ffprobe)
    times = [r["timestampSec"] for r in read_samples(Path(session["trackingDirectory"])/"samples.jsonl")]
    error = max((abs(a-b) for a, b in zip(times, original_times)), default=math.inf)
    if len(times) != len(original_times) or error > .002:
        raise ValueError("Saved tracking clock does not match the source video")
    proxy = temporary/f"{session['videoId']}.mp4"
    subprocess.run([ffmpeg, "-nostdin", "-v", "error",
        *([] if session.get("autorotate") else ["-noautorotate"]), "-i", str(source),
        "-map", "0:v:0", "-an", "-vf", "scale='min(960,iw)':-2", "-c:v", "libx264",
        "-threads", "2", "-preset", "veryfast", "-crf", "24", "-pix_fmt", "yuv420p",
        "-fps_mode", "passthrough", "-enc_time_base", "1:90000", "-video_track_timescale", "90000",
        "-movflags", "+faststart", str(proxy)], check=True)
    display_times, display_duration = packet_clock(proxy, ffprobe)
    proxy_error = max((abs(a-b) for a, b in zip(original_times, display_times)), default=math.inf)
    if len(display_times) != len(times) or proxy_error > .002 or abs(duration-display_duration) > .01:
        raise ValueError(f"Browser proxy timing differs for {session['videoId']}: "
                         f"{len(times)}/{len(display_times)} frames, max delta {proxy_error:.6f}s, "
                         f"durations {duration:.6f}/{display_duration:.6f}s")
    for peak in session.get("peaks", []):
        i = peak["frameIndex"]
        if not 0 <= i < len(times) or abs(times[i]-peak["timestampSec"]) > 1e-6:
            raise ValueError("Saved apex does not match its source frame")
    return dict(videoId=session["videoId"], name=session["name"], videoSha256=session["videoSha256"],
                trackingJobId=session["trackingJobId"], times=times, displayTimes=display_times, duration=duration,
                displayDuration=display_duration, timingErrorSec=max(error, proxy_error),
                media=base64.b64encode(proxy.read_bytes()).decode("ascii"))


def package(sessions, output, ffmpeg, ffprobe, blind=False):
    if not sessions:
        raise ValueError("No recordings available for review")
    if len({s["videoId"] for s in sessions}) != len(sessions) or any(
            not s["videoId"] or any(ch not in "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_" for ch in s["videoId"])
            for s in sessions):
        raise ValueError("Review video IDs must be unique and filename safe")
    output = Path(output)
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="rearing-media-", dir=output.parent) as temporary:
        with ThreadPoolExecutor(max_workers=2) as executor:
            videos = list(executor.map(lambda s: make_media(s, Path(temporary), ffmpeg, ffprobe), sessions))
    tasks = []
    for source, video in zip(sessions, videos, strict=True):
        tasks.append(dict(videoId=video["videoId"], kind="session", frame=0))
        if not blind:
            for p in sorted(source.get("peaks", []), key=lambda p: p["frameIndex"]):
                tasks.append(dict(videoId=video["videoId"], kind="peak", frame=p["frameIndex"], peakId=p["id"]))
            for fraction in (.2, .5, .8):
                tasks.append(dict(videoId=video["videoId"], kind="sample", frame=round(fraction*(len(video["times"])-1))))
    payload = dict(schemaVersion=1, mode="blind" if blind else "development", videos=videos, tasks=tasks)
    html = Path(__file__).with_name("rearing_review.html").read_text(encoding="utf-8")
    encoded = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
    with output.open("x", encoding="utf-8", newline="\n") as stream:
        stream.write(html.replace("__OFT_REARING_REVIEW_DATA__", encoded))
    print(json.dumps(dict(videos=len(videos), tasks=len(tasks),
        peaks=sum(t["kind"] == "peak" for t in tasks), output=str(output)), ensure_ascii=True))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--desktop-profile", type=Path)
    source.add_argument("--sessions", type=Path, help="JSON array of full-session source records")
    parser.add_argument("--ffmpeg", default="ffmpeg")
    parser.add_argument("--ffprobe", default="ffprobe")
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    sessions = desktop_sessions(args.desktop_profile) if args.desktop_profile else json.loads(args.sessions.read_text(encoding="utf-8"))
    package(sessions, args.output, args.ffmpeg, args.ffprobe, blind=args.sessions is not None)
