"""Measure the behavior job on a completed Open Field tracking run."""
import argparse
import json
from pathlib import Path
import platform
from statistics import median
try:
    import resource
except ImportError:
    resource = None
import tempfile
import time
from common import write_json
from behavior.open_field import run


def measure(request):
    started=time.perf_counter()
    with tempfile.TemporaryDirectory(prefix='oft-behavior-benchmark-') as temporary:
        path=Path(temporary)/'request.json';write_json(path,request)
        result=run(path)
        if result['state']!='succeeded':raise ValueError(result.get('error',result['state']))
        report=json.loads((Path(temporary)/'result/run_manifest.json').read_text())
        timings=report['timings']
        rss=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss if resource else None
        return dict(**timings,tracking_time_sec=None,peak_memory_mb=rss/(1024*1024 if platform.system()=='Darwin' else 1024) if rss is not None else None,
            cpu_threads=request.get('cpuThreads',2),model_size_mb=sum(p.stat().st_size for p in Path(request['modelDirectory']).glob('*.onnx'))/1024**2,
            elapsedWallSec=time.perf_counter()-started,platform=platform.platform(),videoSha256=request['videoSha256'],trackingJobId=request['trackingJobId'],
            durationSec=report['durationSec'],trackingTimingNote='Tracking is reused; measure its own run separately',
            scientificAccuracyMeasured=False)


def benchmark(request_path, output, warm_runs=0, reference_machine=None):
    if warm_runs < 0:
        raise ValueError('The number of warm runs cannot be negative')
    request=json.loads(Path(request_path).read_text(encoding='utf-8'))
    first=measure(request)
    warm=[measure(request) for _ in range(warm_runs)]
    if warm:
        med=median(run['elapsedWallSec'] for run in warm)
        first=dict(firstRun=first,warmRuns=warm,warmMedianSec=med,referenceMachine=reference_machine,
            addedTimeBudgetSec=first['durationSec']*.05,meetsProvisionalBudget=med<=first['durationSec']*.05)
    write_json(output,first)
    return first


if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('request');p.add_argument('output')
    p.add_argument('--warm-runs',type=int,default=0);p.add_argument('--reference-machine')
    a=p.parse_args();benchmark(a.request,a.output,a.warm_runs,a.reference_machine)
