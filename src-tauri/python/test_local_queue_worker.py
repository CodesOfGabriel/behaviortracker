from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest


WORKER = Path(__file__).with_name("local_queue_worker.py").resolve()


class LocalQueueWorkerTest(unittest.TestCase):
    def test_waiting_workers_never_overlap_and_cancelled_worker_never_enters(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            lock = root / "engine.lock"
            lock.touch()
            script = root / "engine.py"
            script.write_text(
                "from pathlib import Path\n"
                "import sys, time\n"
                "root = Path(sys.argv[1]).parent\n"
                "(root/'entered').touch()\n"
                "while not (root/'release').exists(): time.sleep(.02)\n",
                encoding="utf-8",
            )

            def start(name):
                directory = root / name
                directory.mkdir()
                child = subprocess.Popen([sys.executable, str(WORKER), str(lock), str(script),
                                          str(directory / "request.json")])
                self.addCleanup(reap, child)
                return directory, child

            def reap(child):
                if child.poll() is None:
                    child.kill()
                    child.wait(timeout=5)

            def wait_for(path):
                deadline = time.monotonic() + 8
                while not path.exists() and time.monotonic() < deadline:
                    time.sleep(.02)
                self.assertTrue(path.exists(), path)

            first, first_child = start("first")
            wait_for(first / "entered")
            cancelled, cancelled_child = start("cancelled")
            (cancelled / "cancel").touch()
            self.assertEqual(cancelled_child.wait(timeout=5), 0)
            self.assertFalse((cancelled / "entered").exists())
            next_job, next_child = start("next")
            # Keep the first worker alive after its original dispatcher would have exited.
            with self.assertRaises(subprocess.TimeoutExpired):
                next_child.wait(timeout=.3)
            self.assertFalse((next_job / "entered").exists())
            (first / "release").touch()
            self.assertEqual(first_child.wait(timeout=5), 0)
            wait_for(next_job / "entered")
            (next_job / "release").touch()
            self.assertEqual(next_child.wait(timeout=5), 0)


if __name__ == "__main__":
    unittest.main()
