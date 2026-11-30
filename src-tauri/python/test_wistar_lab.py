import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np

import wistar_lab as lab


def p(x,y):
    return dict(x=x,y=y)


def rect(x,y,x2,y2):
    return [p(x,y),p(x2,y),p(x2,y2),p(x,y2)]


def sample(frame=0):
    return dict(frameIndex=frame,timestampSec=frame/24,status='valid',source='segmented',
        bbox=dict(x=40,y=45,width=80,height=30),contour=rect(45,50,115,70),
        bodyAxis=dict(state='reliable',points=[p(51,60),p(70,60),p(90,60),p(109,60)]))


GEOMETRY=dict(eventGeometryConfirmed=True,centerPolygonPx=rect(0,40,22,80),
              arms=[dict(id=1,polygonPx=rect(22,40,200,82),cupPolygonPx=rect(180,50,190,70))])


def marks(**points):
    return {k:dict(point=points.get(k)) for k in lab.POINTS}


class WistarLabTest(unittest.TestCase):
    def test_orientation_box_recovery_searches_inside_calibrated_enclosure(self):
        from arena import open_field_tracking_mask, open_field_tracking_polygon
        import wistar_orientation_recovery as recovery

        arena = dict(cornersPx=rect(25,25,100,90))
        frame = np.full((100,120,3), 200, np.uint8)
        mask = open_field_tracking_mask(arena,120,100)
        enclosure = open_field_tracking_polygon(arena,120,100)
        prior = (np.array([5,35,20,20]), np.array([15,45]), np.array([20,20]), (0,2))

        def external_candidate(search_frame, *_):
            self.assertTrue((search_frame[45,10] == 0).all())
            self.assertTrue((search_frame[45,40] == 200).all())
            return dict(bbox=dict(x=5,y=35,width=20,height=20))

        with patch.object(recovery, 'expanded_component', side_effect=external_candidate):
            proposal, reason = recovery.retry_crop(frame, np.zeros_like(frame), mask, prior, {}, mask, enclosure)
        self.assertIsNone(proposal)
        self.assertEqual(reason, 'component_outside_tracking_area')

    def test_inverse_transform_and_padding_preserve_raw(self):
        crop=lab.search(dict(x=0,y=0,width=100,height=40))
        output=lab.decode([[128,50,.99],[256,256,.55],[256,256,.549],[521,256,.99]],crop,500,500)
        self.assertAlmostEqual(output['head_midpoint']['point']['x'],50.)
        self.assertAlmostEqual(output['head_midpoint']['point']['y'],20.)
        self.assertEqual(output['nose']['reason'],'padding_or_outside_source')
        self.assertIsNotNone(output['nose']['raw'])
        self.assertEqual(output['neck']['reason'],'below_score')
        self.assertEqual(output['tail_base']['state'],'unknown')

    def test_two_consistent_anchors_and_level_transitions(self):
        body=sample()
        first,path,_=lab.orientation(body,marks(head_midpoint=p(105,60),tail_base=p(52,60)),GEOMETRY,None)
        self.assertEqual(first['level'],1)
        self.assertEqual(first['angleDeg'],0.)
        self.assertEqual(path['state'],'anchored')
        alone=marks(nose=p(111,60))
        second,curve,_=lab.orientation(body,alone,GEOMETRY,None)
        self.assertEqual(second['source'],'nose+aligned_ram_arm')
        self.assertEqual(curve['state'],'estimated')
        self.assertIsNone(alone['tail_base']['point'])
        ambiguous,_,_=lab.orientation(body,marks(nose=p(82,60)),GEOMETRY,None)
        self.assertEqual(ambiguous['state'],'unoriented')
        body['status']='low_confidence'
        unknown,curve,_=lab.orientation(body,alone,GEOMETRY,None)
        self.assertIsNone(curve)
        self.assertEqual(unknown['state'],'unknown')

    def test_turn_and_center_block_arm_orientation(self):
        body=sample()
        previous=dict(region='arm_1',imageAxis=0.,orientation=dict(level=2,angleDeg=0.))
        turned,_,_=lab.orientation(body,marks(nose=p(49,60)),GEOMETRY,previous)
        self.assertEqual(turned['level'],3)
        wide_center={**GEOMETRY,'centerPolygonPx':rect(0,0,100,100)}
        result,_,zone=lab.orientation(body,marks(nose=p(110,60)),wide_center,None)
        self.assertEqual((result['level'],zone),(3,'center'))

    def test_only_accepted_tracking_at_wall_is_usable_for_anatomy(self):
        body=sample()
        body.update(status='low_confidence',reason='hybrid_near_wall_or_partial',trackingAccepted=True,
                    localQuality=dict(tracking='observed',geometry='boundary'))
        self.assertTrue(lab.body_is_usable(body))
        body['reason']='camera_shift'
        self.assertFalse(lab.body_is_usable(body))

    def test_temporal_estimate_requires_fresh_adjacent_anchor(self):
        previous=dict(region='arm_1',imageAxis=0.,center=(80,60),frameIndex=0,timestampSec=0.,
                      orientation=dict(level=1,angleDeg=0.))
        immediate,_,_=lab.orientation(sample(1),marks(),GEOMETRY,previous)
        stale,_,_=lab.orientation(sample(7),marks(),GEOMETRY,previous)
        self.assertEqual(immediate['source'],'recent_observed_axis+body_contour')
        self.assertEqual(stale['level'],3)

    def test_corrupted_model_is_rejected_before_inference(self):
        with TemporaryDirectory() as temp, patch.dict('sys.modules',{'onnxruntime':SimpleNamespace(__version__='1.24.3')}):
            root=Path(temp)
            (root/'manifest.json').write_text(json.dumps({'files':{'pose.onnx':{'sizeBytes':4,'sha256':'0'*64}}}))
            (root/'pose.onnx').write_bytes(b'bad!')
            with self.assertRaisesRegex(ValueError,'corrompido'):
                lab.Runtime(root)

    def test_cpu_thread_budget_respects_affinity_and_keeps_headroom(self):
        for available, expected in ((1,1),(4,4),(8,6),(12,10),(20,12)):
            with patch.object(lab.hardware,'available_cpus',return_value=available):
                self.assertEqual(lab.inference_threads(),expected)

    def test_backend_parity_rejects_threshold_flip_and_large_native_error(self):
        window=dict(scale=.25,tx=0.,ty=0.)
        reference=np.asarray([[[20.,20.,.55]]*4])
        candidate=reference.copy()
        candidate[0,0,2]-=.00001
        self.assertFalse(lab.same_pose(reference,candidate,[window],200,200))
        self.assertTrue(lab.near_policy_boundary(candidate[0],window,200,200))
        candidate=reference.copy()
        candidate[0,0,0]+=.02
        self.assertFalse(lab.same_pose(reference,candidate,[window],200,200))
        candidate[0,0,0]-=.01
        self.assertTrue(lab.same_pose(reference,candidate,[window],200,200))

    def test_accelerator_falls_back_when_live_check_changes_an_emission(self):
        runtime=lab.Runtime.__new__(lab.Runtime)
        runtime.reference_plan=lab.hardware.Plan(lab.hardware.CPU,2)
        runtime.plan=lab.hardware.Plan(lab.hardware.DIRECTML,2)
        runtime.reference,runtime.session=object(),object()
        runtime.accelerated_crops=runtime.verified_crops=runtime.fallbacks=0
        cpu=np.asarray([[[20.,20.,.55]]*4])
        gpu=cpu.copy()
        gpu[0,0,2]-=.00001
        reference=runtime.reference
        with patch.object(lab.hardware,'predict',side_effect=lambda s,*_:cpu.copy() if s is reference else gpu.copy()):
            values,sources=runtime.infer_checked([np.zeros((512,512,3),np.uint8)],
                                                [dict(scale=1.,tx=0.,ty=0.)],200,200)
        self.assertEqual(values,cpu.tolist())
        self.assertEqual(sources,[runtime.reference_plan.label()])
        self.assertEqual(runtime.plan,runtime.reference_plan)
        self.assertEqual(runtime.fallbacks,1)

    def test_interrupted_job_reuses_complete_batches_and_preserves_body(self):
        with TemporaryDirectory() as temp:
            root=Path(temp)
            text=''.join(json.dumps(sample(i))+'\n' for i in range(6))
            body=root/'samples.jsonl'
            body.write_text(text,encoding='utf-8')
            request=dict(video='local',ffmpeg='local',config={},sourceVideoSha256='abc',
                       wistarLabDirectory=str(root),wistarLabCache=str(root/'cache.sqlite3'))
            runtime=SimpleNamespace(digest='abc-weights',manifest={'modelVersion':'C'},
                plan=lab.hardware.Plan(lab.hardware.CPU,4),trials=[],fallbacks=0,verified_crops=0,reused_profile=False,
                infer_checked=lambda patches,*args:([[[256,256,.6]]*4 for _ in patches],['CPU']*len(patches)))
            def reader(*args,**kwargs):
                yield from (np.zeros((120,200,3),np.uint8) for _ in range(6))
            triggers=iter([False,True])
            with patch.object(lab,'Runtime',return_value=runtime):
                with self.assertRaises(InterruptedError):
                    lab.run(request,root,(200,120),False,reader,lambda:next(triggers),lambda n:None)
                self.assertFalse((root/'wistar-lab.jsonl').exists())
                summary=lab.run(request,root,(200,120),False,reader,lambda:False,lambda n:None)
            self.assertEqual(summary['counts']['cacheHits'],lab.BATCH_SIZE)
            self.assertEqual(summary['counts']['inferredCrops'],6-lab.BATCH_SIZE)
            self.assertEqual((summary['cpuThreads'],summary['batchSize']),(4,lab.BATCH_SIZE))
            self.assertEqual(body.read_text(encoding='utf-8'),text)
            self.assertEqual(len((root/'wistar-lab.jsonl').read_text(encoding='utf-8').splitlines()),6)


if __name__=='__main__':
    unittest.main()
