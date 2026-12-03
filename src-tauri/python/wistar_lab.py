"""Optional Wistar Lab V1 anatomy pass. Tracking samples are read only."""

from collections import Counter
from contextlib import closing
from hashlib import sha256
import json
from math import atan2, cos, degrees, dist, hypot, isfinite, radians, sin
from pathlib import Path
import platform
import sqlite3
import sys
from time import perf_counter, time

import cv2 as cv
import numpy as np

from body_axis import inside, measure
from model_delivery import verified
import wistar_hardware as hardware

POINTS = ('nose','head_midpoint','neck','tail_base')
GATE = .55
SIDE = 512
BATCH_SIZE = 2
MAX_INFERENCE_THREADS = 12
SCHEMA = 'wistar-lab-anatomy-1'


def pair(p):
    return float(p['x']),float(p['y'])


def dot(a,b):
    return a[0]*b[0]+a[1]*b[1]


def angular(a,b):
    return abs((a-b+180.)%360.-180.)


def axial(a,b):
    d=angular(a,b)
    return min(d,180.-d)


def search(box):
    x,y,w,h=(float(box[k]) for k in ('x','y','width','height'))
    if not all(map(isfinite,(x,y,w,h))) or min(w,h)<=0:
        raise ValueError('Caixa corporal inválida')
    span=max(29.,2*max(w,h))
    cx,cy=x+w/2,y+h/2
    scale=SIDE/span
    tx,ty=SIDE/2-scale*cx,SIDE/2-scale*cy
    return dict(x=-tx/scale,y=-ty/scale,width=span,height=span,scale=scale,tx=tx,ty=ty)


def extract(frame, crop):
    affine=np.array([[crop['scale'],0.,crop['tx']],[0.,crop['scale'],crop['ty']]],float)
    return cv.cvtColor(cv.warpAffine(frame,affine,(SIDE,SIDE),flags=cv.INTER_LINEAR),cv.COLOR_BGR2RGB)


def decode(values,crop,width,height):
    output={}
    for i,name in enumerate(POINTS):
        p=dict(raw=None,score=None,point=None,state='unknown',reason='no_body_crop')
        if values is not None:
            u,v,score=map(float,values[i])
            x=(u-crop['tx'])/crop['scale']
            y=(v-crop['ty'])/crop['scale']
            if all(map(isfinite,(x,y,score))):
                raw=dict(x=x,y=y)
                if not (0<=u<SIDE and 0<=v<SIDE and 0<=x<width and 0<=y<height):
                    reason='padding_or_outside_source'
                elif score<GATE:
                    reason='below_score'
                else:
                    reason=None
                p.update(raw=raw,score=score,point=raw if reason is None else None,
                         state='observed' if reason is None else 'unknown',reason=reason)
        output[name]=p
    return output


def body_is_usable(sample):
    quality=sample.get('localQuality') or {}
    tracked_wall=sample['status']=='low_confidence' and sample.get('trackingAccepted') is True and quality.get('tracking')=='observed'
    return ((sample['status']=='valid' or tracked_wall) and bool(sample.get('bbox'))
        and sample['source'] not in ('predicted','recovered') and sample.get('trackingAccepted') is not False
        and sample.get('reason') not in ('camera_shift','identity_pending','researcher_intervention','researcher_intervention_pending')
        and quality.get('tracking') not in ('missing','uncertain','ambiguous'))


def polygon_contains(p, polygon):
    return len(polygon or [])>=3 and cv.pointPolygonTest(np.asarray([pair(q) for q in polygon],np.float32),p,False)>=0


def region(center,geometry):
    if not geometry:
        return 'unknown',None
    if polygon_contains(center,geometry.get('centerPolygonPx')):
        return 'center',None
    matches=[a for a in geometry.get('arms',[]) if polygon_contains(center,a.get('polygonPx'))]
    if len(matches)!=1:
        return 'unknown',None
    arm=matches[0]
    if polygon_contains(center,arm.get('cupPolygonPx')):
        return f'pot_{arm["id"]}',None
    return f'arm_{arm["id"]}',arm if len(arm.get('cupPolygonPx') or [])>=3 else None


def centroid(polygon):
    return tuple(sum(float(p[k]) for p in polygon)/len(polygon) for k in ('x','y'))


def orientation(sample,landmarks,geometry,previous):
    unknown=dict(level=None,state='unknown',angleDeg=None,source=None,uncertainty='unknown')
    if not body_is_usable(sample):
        return unknown,None,'unknown'
    box=sample['bbox']
    center=(box['x']+box['width']/2,box['y']+box['height']/2)
    size=hypot(box['width'],box['height'])
    region_name,arm=region(center,geometry) if geometry is not None else (sample.get('spatialRegion') or 'unknown',None)
    contour=sample.get('bodyAxisContour') or sample.get('contour')
    body=sample.get('bodyAxis') or {}
    curve=body.get('points') if body.get('state')=='reliable' else None
    if not curve and contour and body.get('state') not in ('outlier','missing'):
        curve=measure(contour)['points']
    theta=None
    if curve and len(curve)>1:
        a,b=pair(curve[0]),pair(curve[-1])
        theta=degrees(atan2(b[1]-a[1],b[0]-a[0])) if a!=b else None
    front=landmarks['head_midpoint']['point']
    tail=landmarks['tail_base']['point']
    chosen=unknown
    if front and tail and .12*size<=dist(pair(front),pair(tail))<=1.25*size:
        x,y=pair(front)
        u,v=pair(tail)
        heading=degrees(atan2(y-v,x-u))
        if theta is None or axial(heading,theta)<=40:
            chosen=dict(level=1,state='observed',angleDeg=heading,source='head_midpoint+tail_base',uncertainty='uncalibrated')
    if chosen['level'] is None and theta is not None:
        nose=landmarks['nose']['point']
        neck=landmarks['neck']['point']
        turn=previous is not None and previous.get('imageAxis') is not None and axial(theta,previous['imageAxis'])>28
        if arm and geometry.get('eventGeometryConfirmed') is True and nose and not turn and (previous is None or previous['region']==region_name):
            p=centroid(geometry['centerPolygonPx'])
            dest=centroid(arm['cupPolygonPx'])
            heading=degrees(atan2(dest[1]-p[1],dest[0]-p[0]))
            unit=(cos(radians(heading)),sin(radians(heading)))
            proj=dot((nose['x']-center[0],nose['y']-center[1]),unit)
            candidate=heading if proj>0 else heading+180
            prior_angle=previous['orientation']['angleDeg'] if previous and previous['orientation']['level'] in (1,2) else None
            ambiguous_change=prior_angle is not None and angular(candidate,prior_angle)>90
            if axial(theta,heading)<=25 and abs(proj)>=.15*size and not ambiguous_change:
                chosen=dict(level=2,state='estimated',angleDeg=candidate,
                            source='nose+aligned_ram_arm',uncertainty='uncalibrated')
        if chosen['level'] is None and not turn and geometry is None:
            unit=(cos(radians(theta)),sin(radians(theta)))
            anchor=nose or neck
            if anchor:
                m=dot((anchor['x']-center[0],anchor['y']-center[1]),unit)
                if abs(m)>=.15*size:
                    chosen=dict(level=2,state='estimated',angleDeg=theta if m>0 else theta+180,
                        source=('nose' if nose else 'neck')+'+body_contour',uncertainty='uncalibrated')
        if chosen['level'] is None and previous and not turn and previous['orientation']['level']==1 and (geometry is None or arm):
            lag=sample['timestampSec']-previous['timestampSec']
            angle=previous['orientation']['angleDeg']
            if (0<lag<=.125 and previous['frameIndex']==sample['frameIndex']-1 and previous['region']==region_name
                    and dist(center,previous['center'])<.12*size and axial(theta,angle)<=25):
                chosen=dict(level=2,state='estimated',angleDeg=angle,source='recent_observed_axis+body_contour',uncertainty='uncalibrated')
    if chosen['level'] is None and theta is not None:
        chosen=dict(level=3,state='unoriented',angleDeg=theta%180,source='body_contour',uncertainty='uncalibrated')
    skeleton=None
    if curve and contour:
        path=list(curve)
        if chosen['level'] in (1,2) and theta is not None and angular(theta,chosen['angleDeg'])>90:
            path.reverse()
        anchored=False
        if chosen['level']==1:
            for index,anchor in ((0,tail),(-1,front)):
                goal,near=pair(anchor),pair(path[index])
                if dist(goal,near)<=.4*size and all(inside(tuple(a+(b-a)*k/8 for a,b in zip(goal,near)),contour) for k in range(9)):
                    path[index]=anchor
                    anchored=True
        skeleton=dict(points=path,state='anchored' if anchored else 'estimated' if chosen['level']==2 else 'geometry',
                      source='body_contour',anatomicalLandmarks=False)
    chosen.update(imageAxis=theta)
    return chosen,skeleton,region_name


def inference_threads():
    available = hardware.available_cpus()
    # Leave room for the decoder and desktop on hosts with spare logical CPUs.
    reserved = 2 if available >= 8 else 0
    return max(1, min(MAX_INFERENCE_THREADS, available - reserved))


class Runtime:
    def __init__(self,directory, *, threads=None):
        self.directory=Path(directory)
        self.manifest=json.loads((self.directory/'manifest.json').read_text(encoding='utf-8'))
        pin=self.manifest['files']['pose.onnx']
        self.path=self.directory/'pose.onnx'
        if not verified(self.path,pin['sizeBytes'],pin['sha256']):
            raise ValueError('O arquivo ONNX do Wistar Lab V1 está ausente ou corrompido.')
        extension=self.directory/'providers'/f'directml-{self.manifest["runtimeVersion"]}'
        self.ort=hardware.load_onnxruntime(extension if (extension/'ready').is_file() else None)
        if self.manifest['runtimeVersion']!=self.ort.__version__ or tuple(self.manifest['landmarks'])!=POINTS:
            raise ValueError('Contrato numérico do Wistar Lab V1 incompatível.')
        self.digest=pin['sha256']
        self.reference_plan=hardware.Plan(hardware.CPU,inference_threads() if threads is None else threads,BATCH_SIZE)
        self.reference=hardware.make_session(self.ort,self.path,self.reference_plan)
        self.plan=self.reference_plan
        self.session=self.reference
        self.trials=[]
        self.fallbacks=0
        self.accelerated_crops=0
        self.verified_crops=0
        self.reused_profile=False
        self.profile_key=sha256(json.dumps(['wistar-hardware-1',self.digest,self.ort.__version__,
            platform.system(),platform.release(),platform.machine(),platform.processor(),
            hardware.available_cpus(),sorted(self.ort.get_available_providers())]).encode()).hexdigest()

    def infer(self,patches):
        return hardware.predict(self.session,np.asarray(patches,dtype=np.uint8),self.plan.batch).tolist()

    def calibrate(self,samples,width,height,cancelled,saved=None):
        crops=np.stack([patch for patch,_ in samples])
        windows=[window for _,window in samples]
        parity=lambda expected,actual: same_pose(expected,actual,windows,width,height)
        if saved is not None:
            try:
                plan=hardware.Plan(**json.loads(saved))
                if plan==self.reference_plan:
                    self.reused_profile=True
                    return
                if not (1<=plan.threads<=hardware.available_cpus() and plan.batch in (1,2,4)):
                    raise ValueError('Perfil de hardware incompatível')
                session=hardware.make_session(self.ort,self.path,plan)
                expected=hardware.predict(self.reference,crops,self.reference_plan.batch)
                if parity(expected,hardware.predict(session,crops,plan.batch)):
                    self.plan,self.session=plan,session
                    self.reused_profile=True
                    return
            except Exception as error:
                print(f'Wistar recalibrou o hardware: {type(error).__name__}', file=sys.stderr, flush=True)
        if cancelled():
            raise InterruptedError('Análise anatômica cancelada.')
        plan,self.trials=hardware.tune(self.ort,self.path,self.reference_plan,self.reference,crops,parity,cancelled)
        if plan==self.reference_plan:
            return
        try:
            # Keep the reference for the confidence guards and recovery below.
            self.session=hardware.make_session(self.ort,self.path,plan)
            self.plan=plan
        except Exception as error:
            self.use_reference(error)

    def use_reference(self,error):
        print(f'Wistar recuperou a referência CPU: {type(error).__name__}',file=sys.stderr,flush=True)
        self.session=self.reference
        self.plan=self.reference_plan
        self.fallbacks+=1

    def infer_checked(self,patches,windows,width,height):
        data=np.asarray(patches,dtype=np.uint8)
        if self.plan==self.reference_plan:
            values=self.infer(data)
            return values,[self.plan.label()]*len(values)
        try:
            values=hardware.predict(self.session,data,self.plan.batch)
        except Exception as error:
            self.use_reference(error)
            return self.infer_checked(data,windows,width,height)
        source=[self.plan.label()]*len(values)
        risky=[i for i,(row,window) in enumerate(zip(values,windows)) if near_policy_boundary(row,window,width,height)]
        periodic=(-self.accelerated_crops)%128
        self.accelerated_crops+=len(values)
        verify=sorted(set(risky)|({periodic} if periodic<len(values) else set()))
        if verify:
            reference=hardware.predict(self.reference,data[verify],self.reference_plan.batch)
            self.verified_crops+=len(verify)
            if not same_pose(reference,values[verify],[windows[i] for i in verify],width,height):
                self.use_reference(ValueError('paridade fora da tolerância'))
                return self.infer_checked(data,windows,width,height)
            values[verify]=reference
            for i in verify:
                source[i]=self.reference_plan.label()
        return values.tolist(),source


def same_pose(expected,actual,windows,width,height):
    delta=np.abs(expected-actual)
    scales=np.asarray([window['scale'] for window in windows])[:,None]
    tensor_error=np.linalg.norm(delta[...,:2],axis=-1)
    if (delta[...,2].max()>hardware.SCORE_TOLERANCE or tensor_error.max()>hardware.POSITION_TOLERANCE
            or np.max(tensor_error/scales)>hardware.POSITION_TOLERANCE):
        return False
    for first,second,window in zip(expected,actual,windows):
        a,b=decode(first,window,width,height),decode(second,window,width,height)
        if any(a[name]['reason']!=b[name]['reason'] for name in POINTS):
            return False
    return True


def near_policy_boundary(row,window,width,height):
    u,v,score=row.T
    x,y=(u-window['tx'])/window['scale'],(v-window['ty'])/window['scale']
    edge=hardware.POSITION_TOLERANCE
    return (np.any(np.abs(score-GATE)<=hardware.SCORE_TOLERANCE)
            or any(np.any(np.minimum(np.abs(coord),np.abs(coord-limit))<=edge)
                   for coord,limit in ((u,SIDE),(v,SIDE),(x,width),(y,height))))


def run(request,root,frame_size,autorotate,reader,cancelled,progress,hardware_status=None,total_frames=None,recovery_progress=None):
    model=Runtime(request['wistarLabDirectory'])
    source=request['video']
    target=root/'wistar-lab.jsonl'
    temporary=target.with_suffix('.tmp')
    config=request['config']
    geometry=(config.get('wistarLabGeometry') or {}) if config.get('protocol')=='radial_arm_maze' else None
    w,h=frame_size
    batch=[]
    probe=[]
    calibrated=total_frames is not None and total_frames<120
    coverage=Counter()
    inference_backends=Counter()
    previous=None
    phase=Counter()
    start=perf_counter()
    cache_key=request['sourceVideoSha256']+':'+model.digest
    cache_path=Path(request['wistarLabCache'])
    if hardware_status: hardware_status(False,model.plan.label())
    with closing(sqlite3.connect(cache_path,timeout=15)) as cache, (root/'samples.jsonl').open(encoding='utf-8') as body, temporary.open('w',encoding='utf-8') as out:
        cache.execute('CREATE TABLE IF NOT EXISTS anatomy(key TEXT PRIMARY KEY,value TEXT NOT NULL)')
        cache.execute('CREATE TABLE IF NOT EXISTS anatomy_backend(key TEXT PRIMARY KEY,backend TEXT NOT NULL)')
        cache.execute('CREATE TABLE IF NOT EXISTS anatomy_hardware(key TEXT PRIMARY KEY,plan TEXT NOT NULL,saved REAL NOT NULL)')

        def emit():
            nonlocal previous,calibrated
            if cancelled():
                raise InterruptedError('Análise anatômica cancelada.')
            missing=[r for r in batch if r['patch'] is not None]
            if missing:
                t=perf_counter()
                previous_plan=model.plan
                values,backends=model.infer_checked([r['patch'] for r in missing],[r['crop'] for r in missing],w,h)
                if hardware_status and model.plan!=previous_plan:
                    hardware_status(False,model.plan.label())
                if model.plan!=previous_plan and calibrated:
                    cache.execute('DELETE FROM anatomy_hardware WHERE key=?',(model.profile_key,))
                for entry,poses,backend in zip(missing,values,backends,strict=True):
                    entry['values']=poses
                    entry['backend']=backend
                    inserted=cache.execute('INSERT OR IGNORE INTO anatomy VALUES (?,?)',(entry['key'],json.dumps(poses)))
                    if inserted.rowcount:
                        cache.execute('INSERT OR REPLACE INTO anatomy_backend VALUES (?,?)',(entry['key'],backend))
                cache.commit()
                coverage['inferredCrops']+=len(missing)
                phase['inference']+=perf_counter()-t
                if not calibrated:
                    probe.extend((r['patch'],r['crop']) for r in missing[:hardware.PROBE_CROPS-len(probe)])
                    if len(probe)==hardware.PROBE_CROPS:
                        if hardware_status: hardware_status(True,model.plan.label())
                        started=perf_counter()
                        saved=cache.execute('SELECT plan FROM anatomy_hardware WHERE key=? AND saved>?',
                                            (model.profile_key,time()-24*3600)).fetchone()
                        model.calibrate(probe,w,h,cancelled,saved[0] if saved else None)
                        if not model.reused_profile:
                            cache.execute('INSERT OR REPLACE INTO anatomy_hardware VALUES (?,?,?)',
                                          (model.profile_key,json.dumps(vars(model.plan)),time()))
                            cache.commit()
                        phase['hardwareTuning']+=perf_counter()-started
                        calibrated=True
                        probe.clear()
                        if hardware_status: hardware_status(False,model.plan.label())
            t=perf_counter()
            for r in batch:
                sample=r['sample']
                landmarks=decode(r['values'],r['crop'],w,h)
                angle,skeleton,region_name=orientation(sample,landmarks,geometry,previous)
                if body_is_usable(sample):
                    box=sample['bbox']
                    previous=dict(frameIndex=sample['frameIndex'],timestampSec=sample['timestampSec'],region=region_name,
                                  center=(box['x']+box['width']/2,box['y']+box['height']/2),
                                  orientation=angle,imageAxis=angle.get('imageAxis'))
                else:
                    previous=None
                coverage[angle['state']]+=1
                if r['backend']:
                    inference_backends[r['backend']]+=1
                for name,p in landmarks.items():
                    coverage[name]+=p['state']=='observed'
                doc=dict(schemaVersion=SCHEMA,frameIndex=sample['frameIndex'],timestampSec=sample['timestampSec'],
                         modelVersion=model.manifest['modelVersion'],modelSha256=model.digest,region=region_name,
                         trackingBox=sample.get('bbox'),anatomicalSearchBox=r['crop'],landmarks=landmarks,
                         predictionBackend=r['backend'],
                         orientation=angle,skeleton=skeleton,metricEligibility={'anatomy':False,'locomotion':'from_body_track'},
                         experimental=True)
                out.write(json.dumps(doc,allow_nan=False,separators=(',',':'))+'\n')
            batch.clear()
            phase['postProcessingAndExport']+=perf_counter()-t

        capture=reader(source,request['ffmpeg'],w,h,autorotate=autorotate)
        try:
            index=0
            for index,line in enumerate(body,1):
                sample=json.loads(line)
                t=perf_counter()
                frame=next(capture,None)
                phase['decode']+=perf_counter()-t
                if frame is None or sample['frameIndex']!=index-1:
                    raise ValueError('A anatomia e o tracking têm números de quadro diferentes.')
                patch,crop,key,values,backend=None,None,None,None,None
                if body_is_usable(sample):
                    t=perf_counter()
                    motion = sample.get('arenaToVideo')
                    crop=search(sample['bbox'])
                    identity=json.dumps([cache_key,index-1,crop,*([motion] if motion else [])],sort_keys=True)
                    key=sha256(identity.encode()).hexdigest()
                    stored=cache.execute('SELECT value,backend FROM anatomy LEFT JOIN anatomy_backend USING(key) WHERE key=?',(key,)).fetchone()
                    if stored:
                        values,backend=json.loads(stored[0]),stored[1] or 'CPU (cache anterior)'
                        coverage['cacheHits']+=1
                    else:
                        if motion:
                            from arena_motion import align_frame
                            frame = align_frame(frame, motion, (w, h))
                        patch=extract(frame,crop)
                    phase['cropAndCache']+=perf_counter()-t
                batch.append(dict(patch=patch,crop=crop,key=key,values=values,backend=backend,sample=sample))
                if len(batch)>=model.plan.batch:
                    emit()
                    if index%24==0:
                        progress(index)
            if batch:
                emit()
            if not index or next(capture,None) is not None:
                raise ValueError('A anatomia e o tracking têm números de quadro diferentes.')
        finally:
            capture.close()
    temporary.replace(target)
    summary = dict(modelVersion=model.manifest['modelVersion'],modelSha256=model.digest,frames=index,counts=dict(coverage),
                stageSeconds=dict(phase),elapsedSec=perf_counter()-start,
                cpuThreads=model.plan.threads,batchSize=model.plan.batch,backend=model.plan.label(),
                hardwareTrials=model.trials,hardwareProfileReused=model.reused_profile,
                backendFallbacks=model.fallbacks,verifiedCrops=model.verified_crops,
                predictionBackends=dict(inference_backends),experimental=True)
    if config.get('orientationRecovery') == 'conservative_v2':
        from wistar_orientation_recovery import run as recover_orientation

        def infer_reference(patches):
            return hardware.predict(model.reference, np.asarray(patches, dtype=np.uint8), model.reference_plan.batch)

        summary['orientationRecovery'] = recover_orientation(request, root, frame_size, infer_reference, model.digest,
                                                             reader, cancelled, recovery_progress or (lambda *_: None))
    return summary
