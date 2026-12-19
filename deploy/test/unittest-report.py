"""Run a unittest entry point with its usual log on stderr and completed outcomes on stdout."""
from functools import wraps
import json
import os
import runpy
import sys
from types import ModuleType
import unittest


# Keep the event stream independent of prints from the suite and its subprocesses.
events = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8")
os.dup2(sys.stderr.fileno(), sys.stdout.fileno())


def emit(*fields):
    print(json.dumps(fields), file=events, flush=True)


class EvidenceResult(unittest.TextTestResult):
    current = None
    stopped = None

    def record(self, *fields):
        if self is EvidenceRunner.outer_result:
            emit(*fields)

    def failure_count(self):
        return len(self.failures) + len(self.errors) + len(self.unexpectedSuccesses)

    def startTest(self, test):
        super().startTest(test)
        self.current = test
        self.stopped = None
        self.failures_before = self.failure_count()
        self.method_outcome = None

    def stopTest(self, test):
        super().stopTest(test)
        self.current = None
        # Several failing subtests or cleanups still give the method one failing outcome.
        if self.failure_count() > self.failures_before:
            self.method_outcome = "failed"
        if self.method_outcome is not None:
            self.stopped = test

    def addSuccess(self, test):
        super().addSuccess(test)
        self.method_outcome = "passed"

    def addExpectedFailure(self, test, err):
        super().addExpectedFailure(test, err)
        self.method_outcome = "passed"

    def addSubTest(self, test, subtest, err):
        super().addSubTest(test, subtest, err)
        self.record("subtest", "failed" if err else "passed")

    def addSkip(self, test, reason):
        super().addSkip(test, reason)
        if test is self.current:
            self.method_outcome = "skipped"
            scope = "method"
        else:
            scope = "fixture" if self.current is None else "subtest"
            if scope == "subtest" and self.method_outcome is None:
                # unittest omits addSuccess for methods with a skipped subtest.
                self.method_outcome = "passed"
            self.record(scope, "skipped")
        self.record("skip", scope, str(test), str(reason))

    def addError(self, test, err):
        super().addError(test, err)
        if self.current is None:  # setUpClass, tearDownClass or their module equivalents
            self.record("fixture", "failed")


class EvidenceRunner(unittest.TextTestRunner):
    resultclass = EvidenceResult
    outer_result = None

    def _makeResult(self):
        result = super()._makeResult()
        if EvidenceRunner.outer_result is None:
            EvidenceRunner.outer_result = result
        return result

    def run(self, test):
        if EvidenceRunner.outer_result is not None:
            return super().run(test)
        emit("start")
        try:
            result = super().run(test)
            emit("end", result.testsRun)
            return result
        finally:
            EvidenceRunner.outer_result = None


# stopTest is called in a finally block, even if a KeyboardInterrupt interrupts the test
# after a subtest or during cleanup. Publish that callback once its case returns normally.
def record_on_return(invoke):
    @wraps(invoke)
    def run_case(test, *args, **kwargs):
        returned = invoke(test, *args, **kwargs)
        result = EvidenceRunner.outer_result
        if isinstance(result, EvidenceResult) and result.stopped is test:
            emit("method", result.method_outcome)
            result.stopped = None
        return returned
    return run_case


# TestSuite calls case(result), including for subclasses that override run. A caller
# can also run a case directly. Both paths consume the same stopped method just once.
unittest.TestCase.__call__ = record_on_return(unittest.TestCase.__call__)
unittest.TestCase.run = record_on_return(unittest.TestCase.run)
unittest.TextTestRunner = unittest.runner.TextTestRunner = EvidenceRunner
sys.argv = sys.argv[1:]
if sys.argv[0] == "-c":
    source = sys.argv.pop(1)
    sys.path[0] = ""
    entry = ModuleType("__main__")
    sys.modules["__main__"] = entry
    exec(compile(source, "<string>", "exec"), vars(entry))
elif sys.argv[0] == "-m":
    sys.argv.pop(0)
    sys.path[0] = os.getcwd()
    runpy.run_module(sys.argv[0], run_name="__main__", alter_sys=True)
else:
    sys.path[0] = os.path.dirname(os.path.abspath(sys.argv[0]))
    runpy.run_path(sys.argv[0], run_name="__main__")
