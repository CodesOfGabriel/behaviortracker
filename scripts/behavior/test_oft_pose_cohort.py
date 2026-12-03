import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

from build_oft_pose_dataset import LANDMARKS, build
from oft_dataset_registry import CATALOG_VERSION, annotation_plan, inspect_video, sha256, write_json
from oft_pose_cohort import load_cohort, original_crop
from test_build_oft_pose_dataset import reference


class PoseCohortTests(unittest.TestCase):
    @unittest.skipUnless(importlib.util.find_spec("torch"), "PyTorch is required")
    def test_pose_parity_detects_threshold_and_image_boundary_changes(self):
        import numpy as np
        from export_oft_pose_onnx import ProbeBatch, measure_parity

        expected = np.array([[[4., 5., .59999], [.02, 5., .8]]])
        actual = np.array([[[4., 5., .60001], [-.02, 5., .8]]])
        batch = ProbeBatch([dict(cropBox=[0., 0., 20., 20.])], (30, 40), np.zeros((1, 2)), np.ones((1, 2)), expected)
        summary = measure_parity(batch, actual, .6)
        self.assertLess(summary["maxOriginalCoordinateDeltaPx"], .05)
        self.assertLess(summary["maxScoreDelta"], .0001)
        self.assertEqual(summary["thresholdDecisionChanges"], 1)
        self.assertEqual(summary["spatialAcceptanceChanges"], 2)

    def test_projects_observed_box_from_arena_into_original_pixels(self):
        sample = dict(status="valid", source="segmented", trackingAccepted=True,
                      bbox=dict(x=20, y=15, width=30, height=20),
                      arenaToVideo=[1, .2, -24, -.1, 1, 4])
        self.assertEqual(original_crop(sample, (60, 40)), [0, 14, 33, 23])
        self.assertEqual(original_crop({**sample, "status": "low_confidence", "localQuality": {"tracking": "observed"}}, (60, 40)),
                         [0, 14, 33, 23])
        for change in ({"reason": "camera_shift"}, {"source": "recovered"}, {"source": "manual"},
                       {"trackingAccepted": False}, {"localQuality": {"tracking": "uncertain"}}):
            self.assertIsNone(original_crop({**sample, **change}, (60, 40)))
        with self.assertRaises(ValueError):
            original_crop({**sample, "arenaToVideo": [0]*6}, (60, 40))

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe")
                         and all(importlib.util.find_spec(package) for package in ("torch", "deeplabcut", "cv2")),
                         "The local Wistar research Python and video tools are required")
    def test_trains_two_recordings_and_keeps_unobserved_frames_in_held_out_coverage(self):
        from benchmark_oft_pose_cohort import Candidate, benchmark
        from evaluate_oft_pose import evaluate, load_run, read_approved
        from freeze_oft_pose_test import freeze

        ffmpeg, ffprobe = shutil.which("ffmpeg"), shutil.which("ffprobe")
        repo = Path(__file__).resolve().parents[2]
        trainer = Path(__file__).with_name("oft_anatomy_lab.py")
        config = repo/"models/wistar_df_v2/pytorch_config.yaml"
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            sources, identities, assignments, refs, plans = [], [], {}, {}, []
            tracking = {}
            for i, split in enumerate(("train", "train", "validation", "test")):
                video = root/f"source-{i}.mp4"
                subprocess.run([ffmpeg, "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=10",
                                "-vf", f"hue=h={i*45}", "-frames:v", "8", "-c:v", "libx264", str(video)], check=True)
                source = inspect_video(video, ffprobe)
                video_id, animal = source["videoId"], f"animal-{i}"
                sources.append(source)
                identities.append(dict(video_id=video_id, sha256=source["videoSha256"], animal_id=animal,
                                       session_id=f"session-{i}", prior_use="independent"))
                assignments[video_id] = dict(partition=split, animalId=animal)
                ref = root/f"reference-{i}.json"
                plan = annotation_plan([source], 4 if split == "validation" else 2, 42, assignments)
                plans.append(plan)
                indices = [row["frameIndex"] for row in plan["recordings"][0]["frames"]]
                write_json(ref, reference(source, animal, indices, LANDMARKS))
                refs[video_id] = ref
                run = root/f"run-{i}"
                run.mkdir()
                request = dict(video=str(video), config=dict(protocol="open_field", width=160, height=120))
                write_json(run/"request.json", request)
                write_json(run/"status.json", dict(state="succeeded"))
                samples = [dict(frameIndex=frame, timestampSec=source["timestampsSec"][frame],
                                keypoint="box_center", source="segmented", status="valid", trackingAccepted=True,
                                bbox=dict(x=2, y=9, width=42, height=48), arenaToVideo=[1, 0, 2, 0, 1, 1])
                           for frame in (indices if split == "train" else indices[:1])]
                (run/"samples.jsonl").write_text("".join(json.dumps(row)+"\n" for row in samples), encoding="utf-8")
                tracking[video_id] = run

            catalog, splits, plan_file = (root/name for name in ("catalog.json", "splits.json", "annotation-plan.json"))
            write_json(catalog, dict(schemaVersion=CATALOG_VERSION, recordings=sources))
            write_json(plan_file, dict(plans[0], recordings=[plan["recordings"][0] for plan in plans]))
            write_json(splits, dict(schemaVersion=1, catalogSha256=sha256(catalog), annotationPlanSha256=sha256(plan_file),
                                    recordings=identities, videos={video: row["partition"] for video, row in assignments.items()}))
            train_ids, validation_id, test_id = list(tracking)[:2], list(tracking)[2], list(tracking)[3]
            development = root/"development"
            test = root/"test-dataset"
            build(catalog, splits, root, [refs[vid] for vid in [*train_ids, validation_id]], "development", development, ffmpeg)
            build(catalog, splits, root, [refs[test_id]], "test", test, ffmpeg)
            with self.assertRaisesRegex(ValueError, "partição train"):
                load_cohort(test/"pose-dataset.json", catalog, splits, "train")

            def invoke(command, dataset, output, recordings, *extra, model="cnn5"):
                process = subprocess.run([sys.executable, str(trainer), command, "--model", model,
                                          "--dataset", str(dataset/"pose-dataset.json"), "--catalog", str(catalog),
                                          "--splits", str(splits), "--config", str(config), "--output", str(output),
                                          "--threads", "1", "--epochs", "1", *extra, *[arg for vid in recordings
                                          for arg in ("--tracking-run", f"{vid}={tracking[vid]}")]],
                                         capture_output=True, text=True, encoding="utf-8", errors="replace")
                self.assertEqual(process.returncode, 0, process.stdout+process.stderr)
                return json.loads((output/"report.json").read_text(encoding="utf-8"))

            fit_dir = root/"weights"
            training = invoke("fit", development, fit_dir, train_ids)
            self.assertEqual(set(training["trainingVideoIds"]), set(train_ids))
            self.assertEqual(training["training"][0]["visibleLandmarksInModelInput"], 20)
            self.assertEqual(training["training"][0]["framesWithVisibleLandmarks"], 4)
            checkpoint = fit_dir/"model.pt"
            for part, dataset, video_id in (("validation", development, validation_id), ("test", test, test_id)):
                output = root/f"predict-{part}"
                inference = invoke("predict", dataset, output, [video_id], "--partition", part, "--checkpoint", str(checkpoint))
                self.assertEqual(set(inference["checkpointTrainingVideoIds"]), set(train_ids))
                self.assertEqual(inference["recordings"][0]["framesWithCrop"], 1)
                report, targets, crops, candidates, _ = load_run(output/video_id)
                labels = read_approved(dataset/part/video_id/"human-reference.csv",
                                       report["videoSha256"], targets, report["dimensions"])
                curves, _, _ = evaluate(candidates, crops, report["dimensions"], labels, [0.], .8, 20)
                expected_frames = 4 if part == "validation" else 2
                self.assertEqual(len(candidates), expected_frames*len(LANDMARKS))
                self.assertEqual(sum(crop is None for crop in crops.values()), expected_frames-1)
                self.assertTrue(all(curve["human_visible"] == expected_frames
                                    and curve["visible_coverage"] <= 1/expected_frames for curve in curves))

            evaluation = root/"predict-test"
            other = root/"second-candidate"
            shutil.copytree(evaluation, other)
            candidate_runs = [Candidate("first", evaluation, 0.), Candidate("second", other, 0.)]
            with self.assertRaisesRegex(ValueError, "Use --test-plan"):
                benchmark(test/"pose-dataset.json", catalog, splits, "test", candidate_runs, root/"no-test-plan")
            validation_runs = [Candidate(name, root/"predict-validation", 0.) for name in ("first", "second")]
            validation_output = root/"benchmark-validation"
            benchmark(development/"pose-dataset.json", catalog, splits, "validation", validation_runs, validation_output)
            plan = root/"test-plan.json"
            freeze(validation_output/"report.json", ["first", "second"], plan)
            summary = benchmark(test/"pose-dataset.json", catalog, splits, "test", candidate_runs, root/"benchmark", plan)
            self.assertEqual(summary["testPlanSha256"], sha256(plan))
            self.assertEqual(summary["validationReportSha256"], sha256(validation_output/"report.json"))
            self.assertEqual(summary["animals"], 1)
            self.assertEqual(len(summary["macroPaired"]), len(LANDMARKS))
            self.assertTrue(all(point["metrics"]["visible_coverage"]["mean"] <= .5 for point in summary["macroByLandmark"]))
            self.assertTrue((root/"benchmark"/"forward-timing.csv").is_file())
            with self.assertRaisesRegex(ValueError, "limiar diferentes"):
                benchmark(test/"pose-dataset.json", catalog, splits, "test",
                    [candidate_runs[0], Candidate("second", other, .4)], root/"adjusted-threshold", plan)
            report_path = other/"report.json"
            report = json.loads(report_path.read_text(encoding="utf-8"))
            with self.assertRaisesRegex(ValueError, "relatório.*validação"):
                freeze(root/"benchmark"/"report.json", ["second"], root/"from-test.json")
            report_path.write_text(json.dumps(dict(report, checkpointSha256="c"*64)), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Pesos.*diferentes"):
                benchmark(test/"pose-dataset.json", catalog, splits, "test", candidate_runs, root/"changed-weights", plan)
            report["checkpointTrainingVideoIds"].append(test_id)
            report_path.write_text(json.dumps(report), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "treino restrito"):
                benchmark(test/"pose-dataset.json", catalog, splits, "test", candidate_runs, root/"invalid", plan)

            runtime = os.environ.get("OFT_ONNX_TEST_PYTHON")
            if runtime:
                from argparse import Namespace
                from export_oft_pose_onnx import export
                from predict_oft_pose_onnx import predict

                validation_tracking = root/"validation-onnx-tracking"
                shutil.copytree(tracking[validation_id], validation_tracking)
                samples_path = validation_tracking/"samples.jsonl"
                template = json.loads(samples_path.read_text(encoding="utf-8").splitlines()[0])
                frames = plans[2]["recordings"][0]["frames"]
                samples_path.write_text("".join(json.dumps(dict(template, frameIndex=row["frameIndex"],
                    timestampSec=row["timestampSec"]))+"\n" for row in frames), encoding="utf-8")
                models = [("cnn5", checkpoint, None)]
                initial = os.environ.get("OFT_ONNX_TEST_HRNET_INITIAL")
                if initial:
                    fit_hrnet = root/"weights-hrnet"
                    invoke("fit", development, fit_hrnet, train_ids, "--initial", initial, model="hrnet")
                    models.append(("hrnet", fit_hrnet/"model.pt", Path(initial)))
                for model, weights, initial_path in models:
                    out = root/f"onnx-{model}"
                    parity = export(Namespace(dataset=development/"pose-dataset.json", catalog=catalog, splits=splits,
                        checkpoint=weights, config=config, initial=initial_path, output=out, threads=1,
                        runtime_python=Path(runtime), batch_size=3, threshold=.55,
                        tracking_run=[f"{validation_id}={validation_tracking}"]))
                    report = json.loads((out/"parity.json").read_text(encoding="utf-8"))
                    self.assertEqual((report["architecture"], report["frames"], report["batches"]), (model, 4, [1, 3]))
                    self.assertEqual(report["files"]["pose.onnx"]["sha256"], sha256(out/"pose.onnx"))
                    self.assertEqual(parity["thresholdDecisionChanges"], 0)
                    self.assertEqual(parity["spatialAcceptanceChanges"], 0)
                    self.assertEqual({path.name for path in out.iterdir()}, {"pose.onnx", "pose-config.yaml", "parity.json"})
                    with self.assertRaisesRegex(ValueError, "recortes de validação diferem"):
                        predict(Namespace(dataset=development/"pose-dataset.json", catalog=catalog, splits=splits,
                            bundle=out, partition="validation", runtime_python=Path(runtime), output=root/"wrong-crops",
                            tracking_run=[f"{validation_id}={tracking[validation_id]}"]))
                    validation_run = root/f"predict-{model}-onnx-validation"
                    test_run = root/f"predict-{model}-onnx-test"
                    for split, dataset, job, vid, output in (
                        ("validation", development, validation_tracking, validation_id, validation_run),
                        ("test", test, tracking[test_id], test_id, test_run),
                    ):
                        result = predict(Namespace(dataset=dataset/"pose-dataset.json", catalog=catalog, splits=splits,
                            bundle=out, partition=split, runtime_python=Path(runtime), output=output, tracking_run=[f"{vid}={job}"]))
                        self.assertEqual(result["modelBytes"], (out/"pose.onnx").stat().st_size)
                        if sys.platform in {"win32", "linux", "darwin"}:
                            self.assertGreater(result["runtimePeakResidentBytes"], 0)
                    onnx_validation_benchmark = root/f"benchmark-{model}-onnx-validation"
                    benchmark(development/"pose-dataset.json", catalog, splits, "validation",
                        [Candidate(model, validation_run, .55)], onnx_validation_benchmark)
                    onnx_plan = root/f"test-plan-{model}-onnx.json"
                    freeze(onnx_validation_benchmark/"report.json", [model], onnx_plan)
                    outcome = benchmark(test/"pose-dataset.json", catalog, splits, "test",
                        [Candidate(model, test_run, .55)], root/f"benchmark-{model}-onnx-test", onnx_plan)
                    self.assertTrue(all(row["metrics"]["visible_coverage"]["mean"] <= .5 for row in outcome["macroByLandmark"]))
                    self.assertEqual(outcome["candidates"][0]["modelSha256"], sha256(out/"pose.onnx"))
                    cfg = out/"pose-config.yaml"
                    cfg.write_bytes(cfg.read_bytes()+b"\n")
                    with self.assertRaisesRegex(ValueError, "Arquivo modificado"):
                        predict(Namespace(dataset=test/"pose-dataset.json", catalog=catalog, splits=splits,
                            bundle=out, partition="test", runtime_python=Path(runtime), output=root/"tampered",
                            tracking_run=[f"{test_id}={tracking[test_id]}"]))


if __name__ == "__main__":
    unittest.main()
