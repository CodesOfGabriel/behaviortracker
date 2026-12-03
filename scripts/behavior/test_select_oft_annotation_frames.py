import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from oft_dataset_registry import CATALOG_VERSION, annotation_plan, sha256, write_json
from select_oft_annotation_frames import frame_signals, run


class TrainingAnnotationRoundTests(unittest.TestCase):
    def test_opposed_orientation_is_review_evidence_and_low_score_is_independent(self):
        sample = {"oftLayers": {"orientation": {"source": "tail_silhouette",
            "head": {"x": 5, "y": 0}, "tailBase": {"x": 1, "y": 0}}}}
        wistar = {"anatomicalSearchBox": {"x": 0}, "landmarks": {
            "head_midpoint": {"point": {"x": 1, "y": 0}, "score": .8},
            "tail_base": {"point": {"x": 5, "y": 0}, "score": .7}}}
        self.assertEqual(frame_signals(sample, wistar), {"orientation_disagreement": 1.})
        wistar["landmarks"]["tail_base"] = {"point": None, "score": .3}
        self.assertEqual(frame_signals(sample, wistar), {"low_anatomy_score": .7})

    def test_only_train_gains_frames_with_spacing_and_base_is_immutable(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            catalog, splits, plan_path = (root/name for name in ("catalog.json", "splits.json", "annotation-plan.json"))
            sources, frozen_rows, assignments = [], [], {}
            times = list(map(float, range(40)))
            for i, split in enumerate(("train", "validation", "test")):
                video = root/f"original-{i}.mov"
                video.write_bytes(f"source-{i}".encode())
                digest = sha256(video)
                video_id = f"oft-{digest[:16]}"
                sources.append(dict(videoId=video_id, width=100, height=80, protocol="open_field", filename=video.name,
                                    videoSha256=digest, frameCount=len(times), displayRotationDeg=0,
                                    timingSource="ffprobe_best_effort_pts", timestampsSec=times))
                frozen_rows.append(dict(video_id=video_id, sha256=digest, animal_id=f"animal-{i}",
                                        session_id=f"session-{i}", prior_use="independent"))
                assignments[video_id] = dict(partition=split, animalId=f"animal-{i}")
            write_json(catalog, dict(schemaVersion=CATALOG_VERSION, recordings=sources))
            baseline = annotation_plan(sources, 3, 42, assignments)
            write_json(plan_path, baseline)
            write_json(splits, dict(schemaVersion=1, catalogSha256=sha256(catalog), annotationPlanSha256=sha256(plan_path),
                       recordings=frozen_rows, videos={key: value["partition"] for key, value in assignments.items()}))
            tracking = root/"tracking"
            tracking.mkdir()
            write_json(tracking/"status.json", dict(state="succeeded"))
            write_json(tracking/"request.json", dict(video=str(root/sources[0]["filename"]),
                config=dict(protocol="open_field", width=100, height=80)))
            samples = [dict(frameIndex=i, timestampSec=t, keypoint="box_center", source="segmented", status="valid",
                            bbox=dict(x=20, y=30, width=18, height=8), localQuality=dict(geometry="boundary"),
                            bodyAxis=dict(reason="concave_body") if i % 3 == 0 else {}) for i, t in enumerate(times)]
            samples[3]["reason"] = "camera_shift"
            (tracking/"samples.jsonl").write_text("".join(json.dumps(item)+"\n" for item in samples), encoding="utf-8")
            train_id, validation_id, test_id = [item["videoId"] for item in sources]
            valid = [f"{train_id}={tracking}"]
            original_bytes = plan_path.read_bytes()
            for video_id in (validation_id, test_id):
                with self.assertRaisesRegex(ValueError, "exige partição train"):
                    run(catalog, splits, [f"{video_id}=missing"], root/"bad-partition", 4, 2)
            first = root/"round-1"
            run(catalog, splits, valid, first, 4, 2)
            generated = json.loads((first/"annotation-plan.json").read_text(encoding="utf-8"))
            self.assertEqual(generated["recordings"][1:], baseline["recordings"][1:])
            self.assertEqual(plan_path.read_bytes(), original_bytes)
            train_frames = generated["recordings"][0]["frames"]
            base = {row["frameIndex"] for row in baseline["recordings"][0]["frames"]}
            added = {row["frameIndex"] for row in train_frames}-base
            self.assertEqual(len(added), 4)
            self.assertNotIn(3, added)
            self.assertTrue(all(abs(i-j) >= 2 for i in added for j in (added|base)-{i}))
            self.assertTrue(all(set(row) == {"frameIndex", "timestampSec", "seekSec"} for row in train_frames))
            audit = json.loads((first/"selection-audit.json").read_text(encoding="utf-8"))
            self.assertEqual(set(audit["recordings"][0]["counts"]), {"curved_body", "arena_boundary"})
            repeated = root/"repeated"
            run(catalog, splits, valid, repeated, 4, 2)
            self.assertEqual((repeated/"annotation-plan.json").read_bytes(), (first/"annotation-plan.json").read_bytes())
            second = root/"round-2"
            run(catalog, splits, valid, second, 2, 2, first/"annotation-plan.json")
            after = json.loads((second/"annotation-plan.json").read_text(encoding="utf-8"))
            self.assertTrue(base|added < {row["frameIndex"] for row in after["recordings"][0]["frames"]})
            self.assertEqual(after["recordings"][1:], baseline["recordings"][1:])
            generated["recordings"][2]["frames"].pop()
            tampered = root/"altered.json"
            write_json(tampered, generated)
            with self.assertRaisesRegex(ValueError, "alterou a validação ou o teste"):
                run(catalog, splits, valid, root/"bad-plan", 2, 2, tampered)


if __name__ == "__main__":
    unittest.main()
