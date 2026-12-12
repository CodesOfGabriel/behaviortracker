"""Package a blind FST review with a source fingerprint and exact frame clock."""

import argparse
from hashlib import file_digest
import json
from pathlib import Path
import shutil
from statistics import median
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src-tauri" / "python"))
from opencv_engine import timestamps, write_json


def package(args):
    if len(set(args.subject)) != len(args.subject) or any(not item.strip() for item in args.subject):
        raise ValueError("Provide distinct nonempty subject IDs or cylinder IDs")
    source = args.video.resolve(strict=True)
    metadata = json.loads(subprocess.check_output([
        args.ffprobe, "-v", "error", "-select_streams", "v:0", "-show_streams", "-of", "json", str(source),
    ]))["streams"][0]
    if any(float(side.get("rotation", 0)) % 360 for side in metadata.get("side_data_list", [])):
        raise ValueError("Review requires the orientation used by the FST presence engine")
    pts = list(timestamps(str(source), args.ffprobe))
    if len(pts) < 2:
        raise ValueError("Recording has fewer than two source frames")
    with source.open("rb") as stream:
        sha = file_digest(stream, "sha256").hexdigest()
    end = float(metadata.get("duration") or 0.)
    if end <= pts[-1]:
        end = pts[-1] + median(second-first for first, second in zip(pts, pts[1:]))
    manifest = dict(schema="fst-review-recording-1", sourceSha256=sha, sourceName=source.name,
                    sourceBytes=source.stat().st_size, width=metadata["width"], height=metadata["height"],
                    frameTimestampsSec=pts, endSec=end, subjects=args.subject)
    args.output.mkdir(parents=True, exist_ok=True)
    if args.ffmpeg:
        proxy = args.output/"review-video.webm"
        pending = proxy.with_suffix(".pending.webm")
        subprocess.run([args.ffmpeg, "-v", "error", "-y", "-threads", "3", "-noautorotate", "-i", str(source),
                        "-map", "0:v:0", "-an", "-sn", "-dn", "-vf", "scale=1280:-2", "-fps_mode", "passthrough",
                        "-threads", "3", "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "6",
                        "-row-mt", "1", "-crf", "18", "-b:v", "0", "-pix_fmt", "yuv420p", str(pending)], check=True)
        time_error = max(abs(a-b) for a, b in zip(pts, timestamps(str(pending), args.ffprobe), strict=True))
        if time_error > .001001 or min(b-a for a, b in zip(pts, pts[1:])) <= .002002:
            raise ValueError("The review copy did not preserve a unique match to each source frame")
        pending.replace(proxy)
        with proxy.open("rb") as stream:
            proxy_sha = file_digest(stream, "sha256").hexdigest()
        manifest["reviewMedia"] = dict(name=proxy.name, bytes=proxy.stat().st_size, sha256=proxy_sha, maxPtsErrorSec=time_error)
    for name in ("fst_blind_review.html", "fst_blind_review.js"):
        shutil.copyfile(Path(__file__).with_name(name), args.output/name)
    write_json(args.output/"recording.json", manifest)
    print(f"Packaged {len(pts)} source frames for {len(args.subject)} subjects at {args.output}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--video", type=Path, required=True)
    parser.add_argument("--ffprobe", required=True)
    parser.add_argument("--ffmpeg", help="Create a browser-compatible copy with verified frame correspondence")
    parser.add_argument("--subject", action="append", required=True, help="Subject ID or stable cylinder ID, repeat for each subject")
    parser.add_argument("--output", type=Path, required=True)
    package(parser.parse_args())
