"""Hold the local analysis slot even if the desktop process exits."""

import os
from pathlib import Path
import runpy
import sys
import time


def acquire(handle):
    if os.name == "nt":
        import msvcrt

        handle.seek(0)
        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl

        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)


def main():
    lock, script, request, *args = sys.argv[1:]
    cancel = Path(request).with_name("cancel")
    with open(lock, "r+b") as handle:
        while not cancel.exists():
            try:
                acquire(handle)
            except OSError as error:
                if error.errno not in (11, 13, 35):
                    raise
                time.sleep(0.1)
                continue
            if not cancel.exists():
                sys.argv = [script, request, *args]
                sys.path.insert(0, str(Path(script).parent))
                runpy.run_path(script, run_name="__main__")
            return


if __name__ == "__main__":
    main()
