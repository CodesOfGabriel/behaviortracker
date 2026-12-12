import unittest

from ram_hybrid import Fusion, Proposal, transform_box


def observation(x, y):
    return dict(point=dict(x=x, y=y), state="observed", score=.9)


def proposal(source, x, score=None, anatomy=False):
    box = dict(x=x, y=20., width=26., height=18.)
    landmarks = {"head_midpoint": observation(x+8, 28.), "neck": observation(x+16, 28.)} if anatomy else {}
    return Proposal(source, box, landmarks, score)


class RamFusionTests(unittest.TestCase):
    def setUp(self):
        polygon = [dict(x=x, y=y) for x, y in [(0, 0), (200, 0), (200, 80), (0, 80)]]
        self.fusion = Fusion(polygon, 200, 80)

    def test_selects_a_supported_candidate_when_detectors_agree(self):
        classic = proposal("ram_color", 60.)
        learned = proposal("learned", 65., .9, anatomy=True)
        selected, reason = self.fusion.select(classic, learned, 0.)
        self.assertIs(selected, learned)
        self.assertEqual(reason, "agreement")

    def test_rejects_disagreement_and_requires_support_for_learned_recovery(self):
        classic = proposal("ram_color", 60.)
        learned = proposal("learned", 120., .9, anatomy=True)
        self.assertEqual(self.fusion.select(classic, learned, 0.), (None, "detectors_disagree"))
        weak = proposal("learned", 120., .59, anatomy=True)
        self.assertIsNone(self.fusion.select(None, weak, .03)[0])
        outside = proposal("learned", 220., .9, anatomy=True)
        self.assertIsNone(self.fusion.select(None, outside, .06)[0])
        self.assertIs(self.fusion.select(None, learned, .09)[0], learned)

    def test_temporal_association_does_not_cross_an_intervention(self):
        near = proposal("ram_color", 30.)
        far = proposal("ram_color", 140.)
        self.assertIs(self.fusion.select(near, None, 0.)[0], near)
        self.assertIsNone(self.fusion.select(far, None, .04)[0])
        self.assertEqual(self.fusion.select(None, None, .08, "researcher_intervention"), (None, "researcher_intervention"))
        self.assertIs(self.fusion.select(far, None, .12)[0], far)

    def test_box_projection_preserves_extents_after_camera_rotation(self):
        raw = dict(x=1., y=2., width=10., height=4.)
        self.assertEqual(transform_box(raw, [0, -1, 8, 1, 0, 10]), dict(x=2., y=11., width=4., height=10.))


if __name__ == "__main__":
    unittest.main()
