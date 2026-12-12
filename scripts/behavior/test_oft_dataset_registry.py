import json
from pathlib import Path
import tempfile
import unittest

from oft_dataset_registry import annotation_plan, assign_splits, groups_for, load_frozen_splits, reviewed_rows, write_catalog


def row(number, **overrides):
    return dict({"video_id": f"video-{number:02}", "animal_id": f"animal-{number}", "session_id": f"session-{number}",
                 "sha256": f"{number:064x}", "prior_use": "independent"}, **overrides)


class OftDatasetRegistryTests(unittest.TestCase):
    def test_freezing_excludes_previously_used_and_unknown_groups_from_test(self):
        videos = [row(i, prior_use="development" if i == 0 else "unknown" if i == 1 else "independent") for i in range(20)]
        assignment = assign_splits(videos, 42)
        self.assertEqual(assignment, assign_splits(list(reversed(videos)), 42))
        self.assertEqual({split: list(assignment.values()).count(split) for split in ("train", "validation", "test")},
                         {"train": 12, "validation": 4, "test": 4})
        self.assertNotEqual(assignment["video-00"], "test")
        self.assertNotEqual(assignment["video-01"], "test")
        with tempfile.TemporaryDirectory() as tmp:
            frozen = Path(tmp)/"splits.json"
            frozen.write_text(json.dumps(dict(schemaVersion=1, recordings=videos, videos=assignment)), encoding="utf-8")
            self.assertEqual(load_frozen_splits(frozen, videos)["videos"], assignment)
            changed = [row(0, animal_id="different"), *videos[1:]]
            with self.assertRaisesRegex(ValueError, "Identidade diferente"):
                load_frozen_splits(frozen, changed)
        with self.assertRaisesRegex(ValueError, "independente confirmada"):
            assign_splits([row(i, prior_use="unknown") for i in range(20)], 42)

    def test_transitive_links_include_duplicate_videos_and_related_versions(self):
        videos = [row(0), row(1, animal_id="animal-0"), row(2, session_id="session-1", origin_group="source-2"),
                  row(3, origin_group="source-2", sha256=f"{4:064x}"), row(4), row(5), row(6)]
        self.assertIn([v["video_id"] for v in videos[:5]], [[v["video_id"] for v in group] for group in groups_for(videos)])
        assignments = assign_splits(videos, 42)
        self.assertEqual(len({assignments[v["video_id"]] for v in videos[:5]}), 1)
        assignments["video-00"] = next(value for value in assignments.values() if value != assignments["video-00"])
        with tempfile.TemporaryDirectory() as tmp:
            frozen = Path(tmp)/"splits.json"
            frozen.write_text(json.dumps(dict(schemaVersion=1, recordings=videos, videos=assignments)), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Vazamento"):
                load_frozen_splits(frozen, videos)

    def test_external_test_policy_keeps_development_groups_intact(self):
        videos = [row(i, prior_use="unknown", session_id="shared" if i in (0, 1) else f"session-{i}")
                  for i in range(6)]
        assignment = assign_splits(videos, 42, external_test=True)
        self.assertEqual(set(assignment.values()), {"train", "validation"})
        self.assertEqual(assignment["video-00"], assignment["video-01"])
        self.assertEqual(assignment, assign_splits(list(reversed(videos)), 42, external_test=True))
        with tempfile.TemporaryDirectory() as tmp:
            frozen = Path(tmp)/"splits.json"
            document = dict(schemaVersion=1, evaluationMode="external_test_pending", recordings=videos, videos=assignment)
            frozen.write_text(json.dumps(document), encoding="utf-8")
            self.assertEqual(load_frozen_splits(frozen, videos)["videos"], assignment)
            document["videos"]["video-01"] = "test"
            frozen.write_text(json.dumps(document), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Partições congeladas inválidas"):
                load_frozen_splits(frozen, videos)

    def test_provisional_manifest_is_importable_and_does_not_claim_independence(self):
        original = dict(videoId="video-1", protocol="open_field", filename="input.mov", videoSha256="1"*64,
                        width=320, height=240, frameCount=120, timingSource="ffprobe_best_effort_pts",
                        timestampsSec=[i/30+(i//12)*.1 for i in range(120)], knownDevelopmentUse=["Ensaio anterior"])
        plan = annotation_plan([original], 12, 42)
        planned = plan["recordings"][0]
        self.assertEqual(planned["partition"], "unassigned")
        self.assertEqual(len(planned["frames"]), 12)
        self.assertNotIn("knownDevelopmentUse", planned)
        for frame in planned["frames"]:
            self.assertEqual(frame["timestampSec"], original["timestampsSec"][frame["frameIndex"]])
            self.assertGreater(frame["seekSec"], frame["timestampSec"])
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp)/"catalog"
            write_catalog(dest, [original], 12, 42)
            catalog = json.loads((dest/"catalog.json").read_text(encoding="utf-8"))
            with self.assertRaisesRegex(ValueError, "estão pendentes"):
                reviewed_rows(catalog, dest/"review.csv")


if __name__ == "__main__":
    unittest.main()
