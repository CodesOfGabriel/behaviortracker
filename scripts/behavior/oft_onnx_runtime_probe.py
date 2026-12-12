"""Run prepared OFT pose tensors in the application's ONNX Runtime environment."""

import argparse
import json
from pathlib import Path
import sys
from time import perf_counter

import numpy as np


def peak_resident_bytes():
    if sys.platform == "win32":
        import ctypes as c
        from ctypes import wintypes

        class Counters(c.Structure):
            _fields_ = [("size", wintypes.DWORD), ("page_faults", wintypes.DWORD), ("peak", c.c_size_t),
                ("working", c.c_size_t), ("peak_paged", c.c_size_t), ("paged", c.c_size_t),
                ("peak_nonpaged", c.c_size_t), ("nonpaged", c.c_size_t), ("pagefile", c.c_size_t), ("peak_pagefile", c.c_size_t)]

        current_process = c.WinDLL("kernel32").GetCurrentProcess
        current_process.restype = wintypes.HANDLE
        read_memory = c.WinDLL("psapi").GetProcessMemoryInfo
        read_memory.argtypes = [wintypes.HANDLE, c.POINTER(Counters), wintypes.DWORD]
        read_memory.restype = wintypes.BOOL
        stats = Counters()
        stats.size = c.sizeof(stats)
        return stats.peak if read_memory(current_process(), c.byref(stats), stats.size) else None
    if sys.platform in {"linux", "darwin"}:
        import resource
        peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return peak if sys.platform == "darwin" else peak*1024
    return None


def run(model, work, runtime_version, threads):
    import onnxruntime as ort

    if ort.__version__ != runtime_version:
        raise ValueError(f"Runtime do aplicativo esperado {runtime_version}, encontrado {ort.__version__}")
    config = ort.SessionOptions()
    config.intra_op_num_threads = threads
    config.inter_op_num_threads = 1
    config.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    session = ort.InferenceSession(str(model), config, providers=["CPUExecutionProvider"])
    if session.get_providers() != ["CPUExecutionProvider"]:
        raise ValueError("O teste exige o provedor de CPU do ONNX Runtime")
    timings = []
    for file in sorted(work.glob("input-*.npy")):
        images = np.load(file, allow_pickle=False)
        started = perf_counter()
        (pose,) = session.run(["pose"], {"images": images})
        timings.append(perf_counter()-started)
        np.save(work/f"output-{file.name[6:]}", pose, allow_pickle=False)
    print(json.dumps(dict(onnxruntime=ort.__version__, provider=session.get_providers()[0],
                          batches=len(timings), forwardSeconds=sum(timings), forwardSecondsByBatch=timings,
                          peakResidentBytes=peak_resident_bytes())))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model", type=Path)
    parser.add_argument("work", type=Path)
    parser.add_argument("runtime_version")
    parser.add_argument("threads", type=int)
    args = parser.parse_args()
    run(args.model, args.work, args.runtime_version, args.threads)
