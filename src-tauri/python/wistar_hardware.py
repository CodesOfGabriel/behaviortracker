"""Choose resources for the frozen FP32 pose graph using local video crops."""

from dataclasses import dataclass
import os
import sys
from time import perf_counter

import numpy as np


CPU = 'CPUExecutionProvider'
DIRECTML = 'DmlExecutionProvider'
CUDA = 'CUDAExecutionProvider'
COREML = 'CoreMLExecutionProvider'
OPENVINO = 'OpenVINOExecutionProvider'
PROBE_CROPS = 8
POSITION_TOLERANCE = .05
SCORE_TOLERANCE = .0001


def available_cpus():
    if hasattr(os, 'sched_getaffinity'):
        return len(os.sched_getaffinity(0))
    return getattr(os, 'process_cpu_count', os.cpu_count)() or 1


@dataclass(frozen=True)
class Plan:
    provider: str
    threads: int
    batch: int = 2
    adapter: int = 0

    def label(self):
        if self.provider == CPU:
            return f'CPU ({self.threads} threads)'
        name = {DIRECTML: 'DirectML', CUDA: 'CUDA', COREML: 'Core ML', OPENVINO: 'OpenVINO'}[self.provider]
        return f'{name} GPU {self.adapter}' if self.provider in (DIRECTML, CUDA) else f'{name} GPU'


def load_onnxruntime(extension):
    if extension is None or 'onnxruntime' in sys.modules:
        import onnxruntime
        return onnxruntime
    sys.path.insert(0, str(extension))
    try:
        import onnxruntime
        return onnxruntime
    except (ImportError, OSError) as error:
        print(f'Wistar GPU runtime unavailable: {type(error).__name__}', file=sys.stderr, flush=True)
        for name in tuple(sys.modules):
            if name == 'onnxruntime' or name.startswith('onnxruntime.'):
                del sys.modules[name]
    finally:
        sys.path.pop(0)
    import onnxruntime
    return onnxruntime


def make_session(ort, model, plan):
    options = ort.SessionOptions()
    options.intra_op_num_threads = plan.threads
    options.inter_op_num_threads = 1
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    providers = [CPU]
    if plan.provider != CPU:
        config = {
            DIRECTML: {'device_id': str(plan.adapter)},
            CUDA: {'device_id': str(plan.adapter), 'use_tf32': '0'},
            COREML: {'ModelFormat': 'MLProgram', 'MLComputeUnits': 'CPUAndGPU', 'AllowLowPrecisionAccumulationOnGPU': '0'},
            OPENVINO: {'device_type': 'GPU', 'precision': 'FP32'},
        }[plan.provider]
        if plan.provider == DIRECTML:
            options.enable_mem_pattern = False
        providers.insert(0, (plan.provider, config))
    session = ort.InferenceSession(str(model), options, providers=providers)
    if session.get_providers()[0] != plan.provider:
        raise RuntimeError(f'{plan.label()} indisponível para este modelo')
    session.disable_fallback()
    return session


def predict(session, crops, batch):
    output = []
    for start in range(0, len(crops), batch):
        part = crops[start:start+batch]
        [result] = session.run(['pose'], {'rgb': part})
        if result.shape != (len(part), 4, 3) or not np.isfinite(result).all():
            raise ValueError('Saída anatômica ONNX inválida.')
        output.append(result)
    return np.concatenate(output)


def tune(ort, model, reference, reference_session, crops, parity, cancelled):
    """Select by measured throughput with a CPU baseline for every candidate."""
    def check_cancel():
        if cancelled():
            raise InterruptedError('Análise anatômica cancelada.')

    check_cancel()
    expected = predict(reference_session, crops, reference.batch)
    start = perf_counter()
    predict(reference_session, crops, reference.batch)
    best_elapsed = perf_counter() - start
    best = reference
    trials = [dict(backend=reference.label(), batch=reference.batch, seconds=best_elapsed, accepted=True)]

    def try_session(plan, session, batches):
        nonlocal best, best_elapsed
        for batch in batches:
            check_cancel()
            # Warm up the exact batch shape before timing host-to-host inference.
            predict(session, crops[:batch], batch)
            start = perf_counter()
            actual = predict(session, crops, batch)
            elapsed = perf_counter() - start
            accepted = parity(expected, actual)
            trials.append(dict(backend=plan.label(), batch=batch, seconds=elapsed, accepted=accepted))
            if accepted and elapsed < best_elapsed * .97:
                best_elapsed = elapsed
                best = Plan(plan.provider, plan.threads, batch, plan.adapter)

    available = available_cpus()
    threads = dict.fromkeys((reference.threads, max(1, available//2), max(1, available-2), available))
    for count in threads:
        check_cancel()
        plan = Plan(CPU, count)
        try:
            if plan == reference:
                batches = (1, 4) if available >= 4 else ()
                try_session(plan, reference_session, batches)
            else:
                try_session(plan, make_session(ort, model, plan), (2, 4) if count >= 4 else (2,))
        except InterruptedError:
            raise
        except Exception as error:
            trials.append(dict(backend=plan.label(), accepted=False, error=type(error).__name__))

    supported = set(ort.get_available_providers())
    for provider in (DIRECTML, CUDA, COREML, OPENVINO):
        if provider not in supported:
            continue
        for adapter in range(4 if provider in (DIRECTML, CUDA) else 1):
            check_cancel()
            plan = Plan(provider, reference.threads, adapter=adapter)
            try:
                try_session(plan, make_session(ort, model, plan), (1, 2, 4))
            except InterruptedError:
                raise
            except Exception as error:
                trials.append(dict(backend=plan.label(), accepted=False, error=type(error).__name__))
    return best, trials
