import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import numpy as np

from benchmark_fst_classifiers import render_intervals
from fst_classifier_data import agreed_class, frames_for_decision, motion_vector
from fst_review_data import load_recordings, sha256


class FstClassifierDataTests(unittest.TestCase):
    def test_final_partial_span_and_tracking_gap_do_not_extend_a_decision(self):
        clock = [0., .1, .2, .3, .4, .5, .57]
        rows = {i: (i, "IN_TANK", np.array([float(i)])) for i in range(6)}
        rows[3] = (3, "NOT_IN_TANK", None)
        case = dict(sourceClock=clock, hz=10, motion={"a": rows}, visual={(i, "a"): np.ones(2) for i in range(6)})
        decisions = list(frames_for_decision(case, context=2, stride=2))
        self.assertIsNone(decisions[0][3])
        self.assertEqual(decisions[1][5], [(2, 3, "IN_TANK"), (3, 4, "NOT_IN_TANK")])
        self.assertEqual(decisions[2][5], [(4, 6, "IN_TANK")])
        self.assertIsNone(decisions[2][3])
        discontinuity = [("a", [(2, 3, "IN_TANK"), (3, 4, "NOT_IN_TANK"), (4, 6, "IN_TANK")], [0.8, 0.1, 0.1])]
        decoded = render_intervals(discontinuity, clock, .5)["a"]
        self.assertEqual([interval["state"] for interval in decoded], ["immobility", "absent", "uncertain"])
        self.assertEqual(decoded[-1]["endSec"], .57)

    def test_targets_require_agreement_for_the_entire_window(self):
        rows = lambda value: {"a": [{"startFrame": 1, "endFrame": 5, "state": value}]}
        a, b = ("a", rows("swimming"), {}), ("b", rows("climbing"), {})
        self.assertEqual(agreed_class([a], "a", 1, 5), 1)
        self.assertIsNone(agreed_class([a], "a", 1, 6))
        self.assertIsNone(agreed_class([a, b], "a", 1, 5))
        vector = motion_vector({"centerX": 0., "temporal": {"anatomyVelocity": {"neck": (-.2, .4)}}})
        values, defined = np.split(vector, 2)
        self.assertEqual((values[0], defined[0], defined[1]), (0., 1., 0.))
        self.assertAlmostEqual(values[-4], -.2)

    def test_procedure_log_partitions_output_and_breaks_model_context(self):
        clock = [0., .1, .2, .3, .4, .5, .6, .7, .8]
        rows = {i: (i, "IN_TANK", np.array([float(i)])) for i in range(8)}
        procedures = {"a": [(3, 4, "handling"), (5, 6, "transition")]}
        case = dict(sourceClock=clock, hz=10, motion={"a": rows}, visual={(i, "a"): np.ones(2) for i in range(8)},
                    recording={"procedures": procedures})
        decisions = list(frames_for_decision(case, context=2, stride=2))
        self.assertIsNotNone(decisions[1][3])
        self.assertIsNone(decisions[2][3])
        self.assertIsNone(decisions[3][3])
        raw = [(subject, spans, [0.8, 0.1, 0.1] if motion is not None else None)
               for subject, _, _, motion, _, spans in decisions]
        intervals = render_intervals(raw, clock, .5, procedures)["a"]
        self.assertEqual([(row["startFrame"], row["endFrame"], row["state"]) for row in intervals],
                         [(0,2,"uncertain"), (2,3,"immobility"), (3,4,"handling"), (4,5,"uncertain"),
                          (5,6,"transition"), (6,8,"uncertain")])
        self.assertTrue(all(row["rawPresence"] == "IN_TANK" for row in intervals))
        # A procedure ending before the visible window may still affect its first flow vector.
        case["recording"]["procedures"] = {"a": [(0, 1, "handling")]}
        decisions = list(frames_for_decision(case, context=2, stride=2))
        self.assertIsNone(decisions[1][3])
        self.assertIsNotNone(decisions[2][3])

    def test_corpus_rejects_reused_development_footage_and_partial_holdout_reviews(self):
        with TemporaryDirectory() as output:
            root = Path(output)
            footage = root/"authorized"
            footage.mkdir()

            def save(name, value):
                path = root/name
                path.write_text(json.dumps(value), encoding="utf-8")
                return path.name

            recordings = []
            for split in ("train", "validation", "test"):
                video = footage/f"{split}.mp4"
                video.write_bytes(split.encode())
                digest = sha256(video)
                manifest = dict(schema="fst-review-recording-1", sourceSha256=digest, sourceName=video.name,
                                sourceBytes=video.stat().st_size, width=2, height=2, frameTimestampsSec=[0, 1], endSec=2, subjects=["a"])
                reviews = []
                for reviewer in ("one", "two"):
                    reviews.append(save(f"{split}-{reviewer}.json", dict(schema="fst-blind-review-1", sourceSha256=digest, reviewer=reviewer,
                                       anatomy=[], intervals=[dict(subjectId="a", state="uncertain", startFrame=0, endFrame=2, startSec=0, endSec=2)])))
                recordings.append(dict(video=video.name, recordingId=split, sha256=digest, split=split, animalIdsBySubject={"a": split}, previousUse=[],
                                       reviewManifest=save(f"{split}-manifest.json", manifest), reviews=reviews,
                                       motionDirectory="motion", visualDirectory="visual"))
            catalog = root/save("catalog.json", dict(schema="fst-behavior-corpus-1", recordings=recordings))
            self.assertEqual(len(load_recordings(catalog, footage)), 3)
            with self.assertRaisesRegex(ValueError, "previously used"):
                load_recordings(catalog, footage, {recordings[-1]["sha256"]})
            recordings[-1]["recordingId"] = "TRAIN"
            catalog = root/save("catalog.json", dict(schema="fst-behavior-corpus-1", recordings=recordings))
            with self.assertRaisesRegex(ValueError, "unique stable ID"):
                load_recordings(catalog, footage)
            recordings[-1]["recordingId"] = "test"
            catalog = root/save("catalog.json", dict(schema="fst-behavior-corpus-1", recordings=recordings))
            path = root/recordings[-1]["reviews"][0]
            content = json.loads(path.read_text(encoding="utf-8"))
            content["intervals"][0].update(endSec=1, endFrame=1)
            save(path.name, content)
            with self.assertRaisesRegex(ValueError, "whole recording"):
                load_recordings(catalog, footage)


if __name__ == "__main__":
    unittest.main()
