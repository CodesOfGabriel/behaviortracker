import csv
import json
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
import unittest

from build_oft_pose_dataset import LANDMARKS, approved_labels, build
from oft_dataset_registry import CATALOG_VERSION, annotation_plan, inspect_video, sha256, write_json


def reference(source, animal_id, frames, points):
    return dict(schemaVersion=1, anatomySchema="wistar_anatomy_v1", recording=source, annotations=[
        dict(id=f"{frame}-{point}", revision=2, status="approved", videoSha256=source["videoSha256"],
             frameIndex=frame, timestampSec=source["timestampsSec"][frame], animalId=animal_id,
             keypoint=point, annotatorId="Observer_1", reviewerId="Observer_2", visibility="visible", xPx=10, yPx=20)
        for frame in frames for point in points])


class PoseDatasetTests(unittest.TestCase):
    def test_reviewed_identity_and_timestamp_are_required(self):
        source = dict(videoId="test", videoSha256="9"*64, width=150, height=100, protocol="open_field",
                      timestampsSec=[0., .08, .21])
        document = reference(source, "animal-a", [1], ["nose"])
        identity = {"animal_id": "animal-a"}
        self.assertEqual(set(approved_labels(document, source, identity)), {1})
        for change in ({"timestampSec": .21}, {"animalId": "animal-b"}, {"reviewerId": "observer_1"},
                       {"visibility": "occluded"}, {"xPx": float("nan")}):
            bad = dict(document, annotations=[{**document["annotations"][0], **change}])
            with self.subTest(change=change), self.assertRaises(ValueError):
                approved_labels(bad, source, identity)
        duplicate = dict(document, annotations=document["annotations"]*2)
        with self.assertRaisesRegex(ValueError, "duplicadas"):
            approved_labels(duplicate, source, identity)

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg and FFprobe required")
    def test_exports_real_pts_pngs_and_protects_frozen_test(self):
        ffmpeg, ffprobe = shutil.which("ffmpeg"), shutil.which("ffprobe")
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            originals, identities, assignments = [], [], {}
            for i, split in enumerate(("train", "validation", "test")):
                source = root/f"original-{i}.mp4"
                subprocess.run([ffmpeg, "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=12",
                    "-vf", f"setpts=PTS+floor(N/3)+{18+i}", "-frames:v", "12", "-fps_mode", "passthrough",
                    "-c:v", "libx264", str(source)], check=True)
                item = inspect_video(source, ffprobe)
                self.assertGreater(item["firstSourcePtsSec"], 0)
                originals.append(item)
                assignments[item["videoId"]] = split
                identities.append(dict(video_id=item["videoId"], sha256=item["videoSha256"], prior_use="independent",
                                       animal_id=f"animal-{i}", session_id=f"session-{i}"))

            catalog = root/"catalog.json"
            split_file = root/"splits.json"
            plan_file = root/"annotation-plan.json"
            write_json(catalog, dict(schemaVersion=CATALOG_VERSION, recordings=originals))
            plan = annotation_plan(originals, 2, 42, {row["video_id"]: {"partition": assignments[row["video_id"]],
                                                                       "animalId": row["animal_id"]} for row in identities})
            write_json(plan_file, plan)
            write_json(split_file, dict(schemaVersion=1, catalogSha256=sha256(catalog), annotationPlanSha256=sha256(plan_file),
                                       videos=assignments, recordings=identities))
            dev_ref, test_ref, full_ref = [root/name for name in ("dev.json", "partial-test.json", "full-test.json")]
            validation_ref = root/"validation.json"
            dev_record = reference(originals[0], "animal-0", [0, 8], ["nose", "tail_base"])
            dev_record["annotations"][1].update(visibility="occluded", xPx=None, yPx=None)
            write_json(dev_ref, dev_record)
            test_indices = [row["frameIndex"] for row in plan["recordings"][2]["frames"]]
            write_json(test_ref, reference(originals[2], "animal-2", test_indices, ["nose"]))
            write_json(full_ref, reference(originals[2], "animal-2", test_indices, LANDMARKS))
            val_indices = [row["frameIndex"] for row in plan["recordings"][1]["frames"]]
            outside = next(index for index in range(12) if index not in val_indices)
            write_json(validation_ref, reference(originals[1], "animal-1", [*val_indices, outside], ["nose"]))

            out = root/"development"
            build(catalog, split_file, root, [dev_ref], "development", out, ffmpeg)
            manifest = json.loads((out/"pose-dataset.json").read_text(encoding="utf-8"))
            self.assertEqual([row["frameIndex"] for row in manifest["samples"]], [0, 8])
            first = manifest["samples"][0]
            self.assertEqual(first["imageSha256"], sha256(out/first["image"]))
            self.assertEqual(first["landmarks"]["mid_back"]["state"], "unlabeled")
            self.assertEqual(first["landmarks"]["tail_base"], dict(state="occluded", xPx=None, yPx=None))
            with (out/Path(first["image"]).parent/"human-reference.csv").open(encoding="utf-8", newline="") as stream:
                self.assertEqual({row["annotation_source"] for row in csv.DictReader(stream)}, {"human"})
            with self.assertRaisesRegex(ValueError, "fora da partição"):
                build(catalog, split_file, root, [full_ref], "development", root/"wrong", ffmpeg)
            with self.assertRaisesRegex(ValueError, "Faltam estados"):
                build(catalog, split_file, root, [test_ref], "test", root/"incomplete", ffmpeg)
            build(catalog, split_file, root, [full_ref], "test", root/"blind-test", ffmpeg)
            self.assertEqual(len(list((root/"blind-test"/"test").rglob("*.png"))), 2)
            build(catalog, split_file, root, [validation_ref], "development", root/"validation", ffmpeg)
            validation = json.loads((root/"validation"/"pose-dataset.json").read_text(encoding="utf-8"))
            self.assertEqual([row["frameIndex"] for row in validation["samples"]], sorted(val_indices))

            documents = [dev_record, json.loads(validation_ref.read_text(encoding="utf-8"))]
            collection = dict(kind="oft-pose-reference-collection", schemaVersion=1, anatomySchema="wistar_anatomy_v1",
                              partition="development", references=[
                                  dict(recording=plan["recordings"][i], annotations=doc["annotations"])
                                  for i, doc in enumerate(documents)])
            collection_path = root/"collection.json"
            write_json(collection_path, collection)
            build(catalog, split_file, root, [collection_path], "development", root/"combined", ffmpeg)
            combined = json.loads((root/"combined"/"pose-dataset.json").read_text(encoding="utf-8"))
            self.assertEqual({r["split"] for r in combined["recordings"]}, {"train", "validation"})
            self.assertEqual({r["referenceSha256"] for r in combined["recordings"]}, {sha256(collection_path)})
            with self.assertRaisesRegex(ValueError, "incompatível com a partição"):
                build(catalog, split_file, root, [collection_path], "test", root/"mixed", ffmpeg)
            with self.assertRaisesRegex(ValueError, "duplicada"):
                build(catalog, split_file, root, [collection_path, dev_ref], "development", root/"duplicate", ffmpeg)
            collection["references"][0]["recording"]["partition"] = "validation"
            edited = root/"wrong-collection.json"
            write_json(edited, collection)
            with self.assertRaisesRegex(ValueError, "difere da identidade ou da partição"):
                build(catalog, split_file, root, [edited], "development", root/"misassigned", ffmpeg)
            test_collection = root/"test-collection.json"
            approved_test = json.loads(full_ref.read_text(encoding="utf-8"))
            write_json(test_collection, dict(collection, partition="test", references=[
                dict(recording=plan["recordings"][2], annotations=approved_test["annotations"])
            ]))
            build(catalog, split_file, root, [test_collection], "test", root/"test-combined", ffmpeg)
            blind = json.loads((root/"test-combined"/"pose-dataset.json").read_text(encoding="utf-8"))
            self.assertEqual({r["split"] for r in blind["recordings"]}, {"test"})
            self.assertEqual({r["frameIndex"] for r in blind["samples"]}, set(test_indices))


if __name__ == "__main__":
    unittest.main()
