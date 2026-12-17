"""Behaviour of Omnigent 0.23.0's own maintenance sweep, with and without the plugin's guard, on the REAL package.

The overlay is the one thing this plugin changes inside Omnigent, so it is tested where it matters: the
rest of omnigent is the installed 0.23.0 and only native_bridge_common is swapped in each case. The two
modules are the reviewed stock bytes (tests/fixtures) and the shipped overlay; the installed copy may be
either one (CI applies the overlay to its SDK first), so neither is read from the install.

PI_OMNIGENT_REQUIRE_SDK=1 (set in CI) turns "the pinned omnigent is not installed here" from a skip into a failure.
"""
from __future__ import annotations

import hashlib
import importlib.util
import subprocess
import sys
import unittest
from pathlib import Path

import real_sdk

ROOT = Path(__file__).resolve().parents[1]
STOCK = ROOT / "tests" / "fixtures" / "maintenance-native-bridge-common.before.py"
GUARD = ROOT / "src" / "native-maintenance" / "overlay" / "omnigent" / "native" / "native_bridge_common.py"
CASES = ROOT / "tests" / "native_guard_behaviour_cases.py"
BEFORE = "d287e48384e7e11eccdbd3571eaa5f89fb3d2ab43493478c2d86522f1d3d1b0a"
AFTER = "1b62da34d054cd56df1172241985566a4177ddc9c131e40bb51ca3bafe4f345d"
CASE_LINES = 11  # ten sweep cases and the symlinked bridge root


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


class NativeGuardBehaviourTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        real_sdk.require_sdk()

    def run_cases(self, module: Path, kind: str) -> subprocess.CompletedProcess:
        # The SDK's own interpreter in isolated mode: no cwd, PYTHONPATH or user-site imports.
        return subprocess.run([sys.executable, "-I", "-B", str(CASES), str(module), kind],
                              capture_output=True, text=True, timeout=180)

    def assert_all_cases(self, module: Path, kind: str):
        done = self.run_cases(module, kind)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        lines = done.stdout.splitlines()
        self.assertEqual(len(lines), CASE_LINES, done.stdout)
        self.assertTrue(all(line.startswith("ok  ") for line in lines), done.stdout)

    def test_the_two_modules_are_the_reviewed_bytes(self):
        self.assertEqual(digest(STOCK), BEFORE)
        self.assertEqual(digest(GUARD), AFTER)

    def test_the_installed_module_is_stock_or_the_reviewed_overlay(self):
        spec = importlib.util.find_spec("omnigent")
        installed = Path(spec.submodule_search_locations[0]) / "native" / "native_bridge_common.py"
        self.assertIn(digest(installed), (BEFORE, AFTER))

    def test_stock_0_23_0_removes_unowned_conversation_folders_and_uploads(self):
        # This is the loss the overlay exists to prevent; it is what an unguarded 0.23.0 host does.
        self.assert_all_cases(STOCK, "stock")

    def test_the_guard_keeps_conversation_data_and_every_upload_and_follows_no_link(self):
        self.assert_all_cases(GUARD, "guard")

    def test_the_cases_tell_the_two_behaviours_apart(self):
        # Negative controls: the stock module does not satisfy the guard's rules and the other way round,
        # so a passing run above cannot come from cases that accept either module.
        for module, kind in ((STOCK, "guard"), (GUARD, "stock")):
            done = self.run_cases(module, kind)
            self.assertEqual(done.returncode, 1, f"{module.name} as {kind}: {done.stdout}")
            self.assertIn("FAIL", done.stdout)

    def test_the_installed_module_behaves_like_the_kind_it_is(self):
        # CI applies the overlay to its SDK; a developer's untouched SDK is stock. Either way it must
        # be exactly one of the two reviewed behaviours.
        spec = importlib.util.find_spec("omnigent")
        installed = Path(spec.submodule_search_locations[0]) / "native" / "native_bridge_common.py"
        self.assert_all_cases(installed, "guard" if digest(installed) == AFTER else "stock")


if __name__ == "__main__":
    unittest.main()
