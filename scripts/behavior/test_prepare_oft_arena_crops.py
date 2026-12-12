import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

import prepare_oft_arena_crops as crops


class ProjectedArenaTests(unittest.TestCase):
    def test_partially_offscreen_arena_still_runs_detection(self):
        dims = (64,48)
        recording = dict(videoId="recording",filename="recording.mov",videoSha256="video-hash",width=dims[0],height=dims[1])
        agenda = [dict(frameIndex=index,timestampSec=index/30) for index in (0,1)]
        samples = {item["frameIndex"]:dict(**item,image="native.png",imageSha256="image-hash") for item in agenda}
        floor = [dict(x=x,y=y) for x,y in ((8,8),(54,8),(54,39),(8,39))]
        rim = [dict(x=x,y=y) for x,y in ((4,4),(60,4),(60,44),(4,44))]
        reference = dict(calibrationFrame=0,calibrationImageSha256="image-hash",referenceFrameSec=0,
                         videoSha256="video-hash",videoWidth=dims[0],videoHeight=dims[1],cornersPx=floor,rimCornersPx=rim)
        image = np.zeros((dims[1],dims[0],3),dtype=np.uint8)
        observed = dict(bboxRaw=dict(x=20,y=16,width=8,height=9),score=.8)
        with (patch.object(crops,"original_image",return_value=image),
              patch.object(crops,"ArenaRegistration") as registration,
              patch.object(crops,"detector_selection",return_value=observed) as detector):
            registration.return_value.describe.side_effect = [([1.,0.,6.,0.,1.,0.],6.),(None,0.)]
            result = crops.recording_crops(SimpleNamespace(bundle=Path("bundle")),recording,agenda,samples,
                                           reference,"crop-policy",object())
        first,second = result["frames"]
        self.assertEqual(first["status"],"detected_in_arena")
        self.assertEqual(first["cropBox"],[20,16,8,9])
        self.assertEqual(first["arenaMotionPx"],6.)
        self.assertEqual(second["status"],"detected_in_arena")
        self.assertEqual(second["cropBox"],[20,16,8,9])
        self.assertEqual(result["usable_crops"],2)
        self.assertEqual(detector.call_count,2)
        self.assertTrue(detector.call_args_list[0].kwargs["projected_arena"])


if __name__ == "__main__":
    unittest.main()
