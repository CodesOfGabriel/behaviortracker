import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
try:
    import cv2
    import numpy as np
except ImportError:
    cv2 = np = None
from opencv_engine import HybridSegmenter, ManualVisualTracker, RobustSegmenter, Segmenter, TemporalTracker, run, select_segmentation, write_json


def config(**overrides):
    return dict(width=320,height=240,mode="light",threshold=150,minAreaFraction=.001,maxAreaFraction=.1,
                maxWidth=1280,maxPredictionSec=.2,referenceApproved=False,
                arena={"cornersPx":[{"x":10,"y":10},{"x":310,"y":10},{"x":310,"y":230},{"x":10,"y":230}]},**overrides)


class TemporalTests(unittest.TestCase):
    def test_predictions_expire_without_claiming_new_observations(self):
        tracker=TemporalTracker(.2)
        tracker.observe((10,20),0)
        tracker.observe((12,20),.1)
        self.assertAlmostEqual(tracker.predict(.2)[0],14)
        self.assertIsNone(tracker.predict(.4))


class StatusFileTests(unittest.TestCase):
    @unittest.skipUnless(sys.platform == "win32", "Bloqueio de substituição específico do Windows")
    def test_retries_atomic_replace_after_windows_reader_releases_file(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "status.json"
            previous = {"state": "running", "framesProcessed": 228}
            current = {"state": "succeeded", "framesProcessed": 300}
            write_json(path, previous)
            with path.open(encoding="utf-8") as reader:
                def release_reader(_delay):
                    self.assertEqual(json.load(reader), previous)
                    reader.close()

                with patch("opencv_engine.time.sleep", side_effect=release_reader) as wait:
                    write_json(path, current)
                wait.assert_called_once()
            self.assertEqual(json.loads(path.read_text(encoding="utf-8")), current)
            self.assertFalse(path.with_suffix(".json.tmp").exists())

    def test_persistent_lock_preserves_previous_status_and_stops_retrying(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "status.json"
            previous = {"state": "running"}
            write_json(path, previous)
            locked = PermissionError("locked")
            locked.winerror = 5
            with patch("opencv_engine.os.replace", side_effect=locked) as replace, patch("opencv_engine.time.sleep") as wait:
                with self.assertRaises(PermissionError):
                    write_json(path, {"state": "succeeded"})
            self.assertGreater(wait.call_count, 0)
            self.assertLessEqual(replace.call_count, 8)
            self.assertEqual(json.loads(path.read_text(encoding="utf-8")), previous)
            self.assertFalse(path.with_suffix(".json.tmp").exists())


@unittest.skipIf(cv2 is None,"OpenCV opcional não instalado no ambiente de testes")
class OpenCVTests(unittest.TestCase):
    def frame(self,x=100,y=100):
        image=np.zeros((240,320,3),np.uint8)
        if x is not None: cv2.ellipse(image,(x,y),(12,8),0,0,360,(255,255,255),-1)
        return image

    def test_auto_recognizes_light_and_dark_animals(self):
        for animal, background, expected in [(255, 0, "light"), (0, 255, "dark")]:
            frames = []
            for index in range(8):
                image = np.full((240, 320, 3), background, np.uint8)
                cv2.ellipse(image, (100 + index * 2, 100), (12, 8), 0, 0, 360, (animal,) * 3, -1)
                frames.append((index, image))
            decision = select_segmentation(frames, config())
            self.assertEqual(decision["mode"], expected)
            self.assertGreaterEqual(decision["sampledFrames"], 8)
            self.assertTrue(1 <= decision["threshold"] <= 254)

    def test_auto_rejects_ambiguous_polarity(self):
        frames = []
        for index in range(8):
            image = np.full((240, 320, 3), 128, np.uint8)
            cv2.ellipse(image, (100 + index, 100), (12, 8), 0, 0, 360, (0, 0, 0), -1)
            cv2.ellipse(image, (210 - index, 100), (12, 8), 0, 0, 360, (255, 255, 255), -1)
            frames.append((index, image))
        with self.assertRaisesRegex(ValueError, "não pôde ser reconhecido"):
            select_segmentation(frames, config())

    def test_stationary_animal_does_not_disappear(self):
        segmenter=Segmenter(config())
        for index in range(30):
            result=segmenter.process(self.frame(),index/24)
            self.assertEqual(result["source"],"segmented")
            self.assertEqual(result["status"],"valid")
            self.assertAlmostEqual(result["xPx"],100,delta=1)
            box=result["bbox"]
            self.assertAlmostEqual(result["xPx"],box["x"]+box["width"]/2)
            self.assertAlmostEqual(result["yPx"],box["y"]+box["height"]/2)

    def test_occlusion_is_prediction_then_missing_not_observation(self):
        segmenter=Segmenter(config())
        segmenter.process(self.frame(),0)
        predicted=segmenter.process(self.frame(None),.1)
        self.assertEqual(predicted["source"],"predicted")
        self.assertEqual(predicted["status"],"low_confidence")
        self.assertIsNotNone(predicted["bbox"])
        self.assertEqual(segmenter.process(self.frame(None),.4)["status"],"missing")

    def test_wall_touch_is_not_eligible_floor_measurement(self):
        self.assertEqual(Segmenter(config()).process(self.frame(17),0)["status"],"low_confidence")

    def test_background_reference_is_frozen(self):
        cfg=config();cfg["mode"]="background";cfg["threshold"]=25
        segmenter=Segmenter(cfg,self.frame(None))
        for index in range(20):self.assertEqual(segmenter.process(self.frame(),index/24)["status"],"valid")

    def test_local_detectors_ignore_the_former_margin_and_keep_calibrated_walls(self):
        def quad(x1, y1, x2, y2):
            return [dict(x=x,y=y) for x,y in [(x1,y1),(x2,y1),(x2,y2),(x1,y2)]]

        cfg=config()
        cfg["arena"]={"cornersPx":quad(50,80,270,200),"rimCornersPx":quad(50,20,270,220)}
        background=self.frame(None)
        outside=background.copy()
        cv2.rectangle(outside,(40,110),(49,180),(255,255,255),-1)
        wall=self.frame(110,45)
        classical=dict(cfg, mode="background", strategy="classical_roi_v1")
        for detector in (Segmenter(cfg), RobustSegmenter(classical,background)):
            with self.subTest(detector=type(detector).__name__):
                self.assertEqual(detector.process(outside,0)["status"],"missing")
                result=detector.process(wall,.04)
                self.assertTrue(result.get("bbox"))
                self.assertEqual(result["spatialRegion"],"wall_projection")

    def test_ambiguous_animals_do_not_select_the_largest_as_certainty(self):
        image=self.frame();cv2.ellipse(image,(200,100),(12,8),0,0,360,(255,255,255),-1)
        self.assertEqual(Segmenter(config()).process(image,0)["reason"],"ambiguous")

    @unittest.skipUnless(shutil.which("ffprobe") and shutil.which("ffmpeg"),"FFmpeg necessário")
    def test_real_video_outputs_pts_and_separate_reference(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);video=root/"input.mp4"
            for index in range(12):(root/f"frame{index:02d}.png").write_bytes(cv2.imencode(".png",self.frame(100+index))[1].tobytes())
            subprocess.run([shutil.which("ffmpeg"),"-v","error","-framerate","24","-i",str(root/"frame%02d.png"),"-c:v","libx264","-pix_fmt","yuv420p",str(video)],check=True)
            cfg=config();cfg["mode"]="auto"
            (root/"request.json").write_text(json.dumps({"video":str(video),"config":cfg,"ffprobe":shutil.which("ffprobe"),"ffmpeg":shutil.which("ffmpeg")}))
            run(root/"request.json")
            report=json.loads((root/"status.json").read_text())
            records=[json.loads(line) for line in (root/"samples.jsonl").read_text().splitlines()]
            self.assertEqual(report["state"],"succeeded")
            self.assertEqual(report["segmentationSelection"]["mode"],"light")
            self.assertGreaterEqual(report["segmentationSelection"]["validFrames"],2)
            self.assertEqual(report["cameraMotionState"],"unavailable")
            self.assertEqual(report["cameraUncertainFrames"],0)
            self.assertEqual(len(records),12)
            self.assertAlmostEqual(records[1]["timestampSec"],1/24,places=5)
            self.assertEqual(records[0]["keypoint"],"box_center")
            self.assertFalse(records[0]["referenceApproved"])
            self.assertEqual(records[0]["likelihood"],0)

            prepared = root / "prepared.mp4"
            subprocess.run([shutil.which("ffmpeg"), "-v", "error", "-i", str(video),
                            "-vf", "scale=160:120", "-c:v", "libx264", str(prepared)], check=True)
            cfg["maxWidth"] = 160
            cfg["videoPreparation"] = {"status": "optimized", "uploadWidth": 160, "uploadHeight": 120}
            audit = root / "results" / "audit.mp4"
            (root/"request.json").write_text(json.dumps({"video": str(prepared), "config": cfg,
                "ffprobe": shutil.which("ffprobe"), "ffmpeg": shutil.which("ffmpeg"), "auditVideo": str(audit)}))
            run(root/"request.json")
            report = json.loads((root/"status.json").read_text(encoding="utf-8"))
            self.assertEqual(report["state"], "succeeded")
            self.assertEqual(report["phase"], "complete")
            self.assertTrue(audit.is_file(), report.get("videoError"))
            prepared_records = [json.loads(line) for line in (root/"samples.jsonl").read_text().splitlines()]
            self.assertEqual(len(prepared_records), len(records))
            self.assertEqual([r["timestampSec"] for r in prepared_records], [r["timestampSec"] for r in records])
            self.assertAlmostEqual(prepared_records[0]["xPx"], records[0]["xPx"], delta=2)
            self.assertAlmostEqual(prepared_records[0]["yPx"], records[0]["yPx"], delta=2)

    def test_initial_box_selects_animal_not_another_bright_object(self):
        image=self.frame();cv2.ellipse(image,(220,100),(12,8),0,0,360,(255,255,255),-1)
        segmenter=Segmenter(config(initialBox={"x":80,"y":80,"width":40,"height":40}))
        self.assertAlmostEqual(segmenter.process(image,0)["xPx"],100,delta=1)

    def test_partial_near_wall_keeps_visible_box_but_not_as_confident_floor(self):
        segmenter=Segmenter(config(initialBox={"x":10,"y":80,"width":30,"height":40}))
        for index in range(30):
            result=segmenter.process(self.frame(13),index/24)
            self.assertEqual(result["source"],"segmented")
            self.assertEqual(result["status"],"low_confidence")
            self.assertIsNotNone(result["bbox"])

    def test_reacquires_after_long_gap_without_returning_to_initial_seed(self):
        segmenter=Segmenter(config(initialBox={"x":80,"y":80,"width":40,"height":40}))
        segmenter.process(self.frame(),0)
        self.assertEqual(segmenter.process(self.frame(None),.4)["status"],"missing")
        result=segmenter.process(self.frame(250),.5)
        self.assertAlmostEqual(result["xPx"],250,delta=1)
        self.assertEqual(result["reason"],"reacquired")
        self.assertEqual(result["status"],"low_confidence")

    def test_scale_restores_box_to_original_video_pixels(self):
        cfg=config();cfg["maxWidth"]=160
        result=Segmenter(cfg).process(self.frame(),0)
        self.assertAlmostEqual(result["xPx"],100,delta=2)
        self.assertGreater(result["bbox"]["width"],20)

    @unittest.skipUnless(shutil.which("ffprobe") and shutil.which("ffmpeg"),"FFmpeg necessário")
    def test_camera_shift_excludes_uncalibrated_frames_and_preserves_observation(self):
        cfg=config();cfg["referenceApproved"]=True
        cfg["arena"]["cornersPx"]=[{"x":40,"y":40},{"x":280,"y":40},{"x":280,"y":200},{"x":40,"y":200}]
        base=np.zeros((240,320,3),np.uint8)
        rng=np.random.default_rng(2)
        for _ in range(150):
            x,y=int(rng.integers(6,314)),int(rng.integers(6,234))
            if 50<x<270 and 50<y<190 and not (85<x<155 and 80<y<140):
                cv2.circle(base,(x,y),2,(90,90,90),-1)
        cv2.ellipse(base,(120,110),(12,8),0,0,360,(255,255,255),-1)
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);video=root/"input.mp4"
            for index in range(18):
                shift=8 if 6<=index<12 else 0
                frame=cv2.warpAffine(base,np.float32([[1,0,shift],[0,1,0]]),(320,240))
                (root/f"frame{index:02d}.png").write_bytes(cv2.imencode(".png",frame)[1].tobytes())
            subprocess.run([shutil.which("ffmpeg"),"-v","error","-framerate","24","-i",str(root/"frame%02d.png"),
                            "-c:v","libx264","-pix_fmt","yuv420p",str(video)],check=True)
            (root/"request.json").write_text(json.dumps({"video":str(video),"config":cfg,
                "ffprobe":shutil.which("ffprobe"),"ffmpeg":shutil.which("ffmpeg")}))
            run(root/"request.json")
            report=json.loads((root/"status.json").read_text())
            records=[json.loads(line) for line in (root/"samples.jsonl").read_text().splitlines()]
            self.assertEqual(report["state"],"succeeded")
            self.assertEqual(report["cameraUncertainFrames"],11)
            self.assertEqual(records[3]["status"],"low_confidence")
            self.assertEqual(records[6]["reason"],"camera_shift")
            self.assertEqual(records[6]["status"],"low_confidence")
            self.assertEqual(records[6]["source"],"segmented")
            self.assertAlmostEqual(records[6]["xPx"],128,delta=2)
            self.assertEqual(records[12]["status"],"valid")

            cfg["protocol"] = "open_field"
            cfg["referenceFrameSec"] = .54  # Use the stationary frame after the camera returns.
            (root/"request.json").write_text(json.dumps({"video":str(video),"config":cfg,
                "ffprobe":shutil.which("ffprobe"),"ffmpeg":shutil.which("ffmpeg")}))
            run(root/"request.json")
            report = json.loads((root/"status.json").read_text())
            records = [json.loads(line) for line in (root/"samples.jsonl").read_text().splitlines()]
            self.assertEqual(report["cameraCorrectedFrames"], 6)
            self.assertEqual(report["cameraUncertainFrames"], 0)
            self.assertEqual(records[6]["status"], "valid")
            self.assertAlmostEqual(records[6]["xPx"], 120, delta=1.5)
            self.assertAlmostEqual(records[6]["arenaToVideo"][2], 8, delta=.5)
            self.assertNotIn("arenaToVideo", records[12])

    def test_floor_registration_rejects_occlusion_and_recovers_rotation_and_scale(self):
        from arena_motion import ArenaRegistration, align_frame

        rng = np.random.default_rng(2026)
        floor = cv2.GaussianBlur(rng.integers(25, 155, size=(240, 320), dtype=np.uint8), (5, 5), 0)
        frame = cv2.cvtColor(floor, cv2.COLOR_GRAY2BGR)
        registration = ArenaRegistration(frame, config()["arena"]["cornersPx"], (320, 240))
        transform = cv2.getRotationMatrix2D((160, 120), 4, 1.04)
        transform[:, 2] += [14, -4]
        shifted = cv2.warpAffine(frame, transform, (320, 240))
        shifted[100:130, 140:195] = 250
        self.assertIsNone(registration.estimate(np.zeros_like(frame)))
        matrix, motion = registration.describe(registration.estimate(shifted))
        self.assertGreater(motion, 15)
        np.testing.assert_allclose(np.reshape(matrix, (2, 3)), transform, atol=.55)
        aligned = align_frame(shifted, matrix, (320, 240))
        self.assertLess(cv2.absdiff(aligned, frame)[40:90, 45:275].mean(), 4.)

    def test_floor_follows_consecutive_shifts_when_part_of_arena_leaves_image(self):
        from arena_motion import ArenaRegistration

        random = np.random.default_rng(2026)
        image = cv2.GaussianBlur(random.integers(25,155,(240,320),dtype=np.uint8),(5,5),0)
        frame = cv2.cvtColor(image,cv2.COLOR_GRAY2BGR)
        floor = [dict(x=x,y=y) for x,y in ((35,30),(285,30),(285,210),(35,210))]
        registration = ArenaRegistration(frame,floor,(320,240))
        registration.estimate(frame)
        for displacement in range(15,91,15):
            expected = np.float32([[1,0,displacement],[0,1,0]])
            shifted = cv2.warpAffine(frame,expected,(320,240))
            aligned, matrix, _ = registration.apply(shifted,retry=False)
            self.assertAlmostEqual(registration.step_motion_px,15,delta=.7)
            np.testing.assert_allclose(np.reshape(matrix,(2,3)),expected,atol=.7)
        self.assertLess(cv2.absdiff(aligned,frame)[40:200,40:217].mean(),3.)
        self.assertEqual(int(aligned[:,235:].max()),0)

    @unittest.skipUnless(shutil.which("ffprobe") and shutil.which("ffmpeg"), "FFmpeg necessário")
    def test_open_field_without_any_localization_reports_failure(self):
        ffmpeg, ffprobe = shutil.which("ffmpeg"), shutil.which("ffprobe")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            video = root / "empty.mp4"
            audit = root / "audit.mp4"
            subprocess.run([ffmpeg, "-v", "error", "-f", "lavfi", "-i", "color=black:s=320x240:r=24",
                            "-frames:v", "12", "-c:v", "libx264", str(video)], check=True)
            request = root / "request.json"
            request.write_text(json.dumps(dict(video=str(video), ffmpeg=ffmpeg, ffprobe=ffprobe,
                                                config=config(protocol="open_field"), auditVideo=str(audit))))
            run(request)
            report = json.loads((root / "status.json").read_text(encoding="utf-8"))
            self.assertEqual(report["state"], "failed")
            self.assertEqual(report["counts"]["missing"], 12)
            self.assertIn("Nenhuma localização", report["error"])
            self.assertFalse(audit.exists())

    def test_hybrid_background_kalman_expires_and_reacquires(self):
        cfg=config();cfg.update(mode="background",threshold=25,maxPredictionSec=.2,
                   initialBox={"x":84,"y":88,"width":32,"height":24},strategy="hybrid_kalman_v1")
        detector=HybridSegmenter(cfg,Segmenter(cfg,self.frame(None)))
        self.assertEqual(detector.process(self.frame(100),0)["source"],"segmented")
        self.assertEqual(detector.process(self.frame(102),.05)["source"],"segmented")
        predicted=detector.process(self.frame(None),.1)
        self.assertEqual(predicted["source"],"predicted")
        self.assertEqual(predicted["status"],"low_confidence")
        self.assertEqual(predicted["reason"],"kalman_prediction")
        self.assertIsNotNone(predicted["uncertaintyPx"])
        self.assertGreater(predicted["xPx"],102)
        self.assertEqual(detector.process(self.frame(None),.4)["status"],"missing")
        reacquired=detector.process(self.frame(112),.45)
        self.assertEqual(reacquired["source"],"segmented")
        self.assertEqual(reacquired["status"],"low_confidence")
        self.assertAlmostEqual(reacquired["xPx"],112,delta=2)

    @unittest.skipUnless(shutil.which("ffprobe") and shutil.which("ffmpeg"),"FFmpeg necessário")
    def test_hybrid_video_is_separate_unapproved_execution(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);video=root/"input.mp4"
            for index in range(16):
                image=self.frame(None if 7<=index<=12 else 100+index)
                (root/f"frame{index:02d}.png").write_bytes(cv2.imencode(".png",image)[1].tobytes())
            subprocess.run([shutil.which("ffmpeg"),"-v","error","-framerate","20","-i",str(root/"frame%02d.png"),"-c:v","libx264","-pix_fmt","yuv420p",str(video)],check=True)
            cfg=config();cfg.update(mode="background",threshold=25,maxPredictionSec=.2,
                       initialBox={"x":84,"y":88,"width":32,"height":24},backgroundFrameIndex=7,
                       strategy="hybrid_kalman_v1",referenceApproved=False)
            (root/"request.json").write_text(json.dumps({"video":str(video),"config":cfg,"ffprobe":shutil.which("ffprobe"),"ffmpeg":shutil.which("ffmpeg")}))
            run(root/"request.json")
            report=json.loads((root/"status.json").read_text())
            records=[json.loads(line) for line in (root/"samples.jsonl").read_text().splitlines()]
            self.assertEqual(report["state"],"succeeded")
            self.assertEqual(report["strategy"],"hybrid_kalman_v1")
            self.assertEqual(report["neuralFallback"],"unavailable")
            self.assertEqual(len(records),16)
            self.assertTrue(all(not item["referenceApproved"] for item in records))
            self.assertEqual(records[7]["reason"],"kalman_prediction")
            self.assertEqual(records[12]["status"],"missing")

    def textured_frame(self, x=None):
        image=np.zeros((240,320,3),np.uint8)
        cv2.rectangle(image,(245,85),(272,111),(190,190,190),-1)  # objeto fixo que não é o animal
        if x is not None:
            cv2.ellipse(image,(x,110),(16,11),0,0,360,(225,225,225),-1)
            cv2.circle(image,(x+8,107),3,(30,30,30),-1)
            cv2.line(image,(x-8,110),(x-2,115),(90,90,90),2)
        return image

    def test_visual_tracker_learns_only_human_crops_and_stops_after_loss(self):
        tracker=ManualVisualTracker(320,240,1)
        box={"x":64,"y":98,"width":32,"height":24}
        tracker.add_anchor(self.textured_frame(80),box)
        tracker.begin(self.textured_frame(80),box)
        for x in range(82,121,2):
            estimate=tracker.update(self.textured_frame(x))
            self.assertIsNotNone(estimate, f"animal na posição {x}")
            self.assertAlmostEqual(estimate["bbox"]["x"]+estimate["bbox"]["width"]/2,x,delta=4)
        self.assertFalse(any(tracker.update(self.textured_frame(None)) for _ in range(6)))

    @unittest.skipUnless(shutil.which("ffprobe") and shutil.which("ffmpeg"),"FFmpeg necessário")
    def test_guided_run_preserves_human_anchors_and_marks_estimates(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);video=root/"input.mp4"
            for index in range(70):
                x=80+index if index<60 else None
                (root/f"frame{index:02d}.png").write_bytes(cv2.imencode(".png",self.textured_frame(x))[1].tobytes())
            subprocess.run([shutil.which("ffmpeg"),"-v","error","-framerate","20","-i",str(root/"frame%02d.png"),"-c:v","libx264","-pix_fmt","yuv420p",str(video)],check=True)
            anchors=[{"frameIndex":i,"timestampSec":i/20,"box":{"x":64+i,"y":98,"width":32,"height":24},"eventId":f"event-{i}"} for i in (0,20)]
            # A referência visual encontra o animal, mas o limiar 254 impede a
            # segmentação de produzir contorno (e portanto também uma bbox).
            cfg=config(guidance={"sourceJobId":"prior-job","anchors":anchors},initialBox=anchors[0]["box"])
            cfg["threshold"]=254
            (root/"request.json").write_text(json.dumps({"video":str(video),"config":cfg,"ffprobe":shutil.which("ffprobe"),"ffmpeg":shutil.which("ffmpeg")}))
            run(root/"request.json")
            report=json.loads((root/"status.json").read_text())
            records=[json.loads(line) for line in (root/"samples.jsonl").read_text().splitlines()]
            self.assertEqual(report["state"],"succeeded")
            self.assertEqual(report["guidanceSourceJobId"],"prior-job")
            self.assertEqual(report["manualAnchorCount"],2)
            self.assertGreater(report["counts"]["visual"],0)
            self.assertEqual(len(records),70)
            self.assertEqual(records[0]["source"],"manual")
            self.assertEqual(records[20]["bbox"],anchors[1]["box"])
            self.assertEqual(records[10]["source"],"predicted")
            self.assertEqual(records[10]["reason"],"manual_keyframe_interpolation")
            self.assertFalse(records[10]["referenceApproved"])
            self.assertEqual(records[30]["reason"],"assisted_visual_match")
            self.assertEqual(records[30]["source"],"recovered")
            self.assertEqual(records[30]["status"],"low_confidence")
            self.assertAlmostEqual(records[30]["xPx"],110,delta=5)
            self.assertEqual(records[69]["status"],"missing")
