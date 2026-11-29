"""Shared model worker: one JSON request on stdin, one JSON result on stdout.

Runs the conventional method families (M03 to M06, M08, M10, M11, M17) with scikit-learn.
The worker has no network access of its own, keeps no state and writes no files. The Node
service decides what data it sees and records every run in decision lineage (D-018).
"""
import json
import platform
import sys
import time

from . import evaluate

MAX_BYTES = 16 * 1024 * 1024


def main():
    raw = sys.stdin.buffer.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        return fail("Request larger than 16 MiB")
    try:
        request = json.loads(raw)
    except ValueError:
        return fail("Request is not JSON")
    if not isinstance(request, dict):
        return fail("Request must be a JSON object")
    started = time.process_time()
    try:
        if request.get("op") == "version":
            result = version()
        elif request.get("op") == "evaluate":
            result = evaluate.run(request)
        else:
            return fail("Unknown op")
    except evaluate.InputError as e:
        return fail(str(e))
    result["cpuSeconds"] = round(time.process_time() - started, 3)
    sys.stdout.write(json.dumps(result, allow_nan=False))
    return 0


def version():
    import numpy
    import scipy
    import sklearn
    return {"ok": True, "runtime": {"python": platform.python_version(), "sklearn": sklearn.__version__,
                                    "numpy": numpy.__version__, "scipy": scipy.__version__},
            "families": evaluate.FAMILIES}


def fail(message):
    sys.stdout.write(json.dumps({"ok": False, "error": message}))
    return 2


if __name__ == "__main__":
    sys.exit(main())
