"""Shared by the tests that run against the real, installed Omnigent package (not a unittest module).

PINNED is read from src/installer.mjs, the one place the plugin names the version it installs.
PI_OMNIGENT_REQUIRE_SDK=1 (set in CI) turns "the pinned omnigent is not installed in this Python" from a
skip into a failure, so a CI image that lost the SDK cannot make these tests pass by skipping.
"""
from __future__ import annotations

import importlib.metadata
import os
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PINNED = re.search(r"omnigent:\s*'(\d+\.\d+\.\d+)'", (ROOT / "src" / "installer.mjs").read_text(encoding="utf-8")).group(1)


def sdk_problem() -> str | None:
    try:
        version = importlib.metadata.version("omnigent")
    except importlib.metadata.PackageNotFoundError:
        return "omnigent is not installed in this Python"
    return None if version == PINNED else f"omnigent {version} is installed; the plugin pins {PINNED}"


def require_sdk() -> None:
    """Call from setUpClass."""
    problem = sdk_problem()
    if problem and os.environ.get("PI_OMNIGENT_REQUIRE_SDK") == "1":
        raise AssertionError(problem)
    if problem:
        raise unittest.SkipTest(problem)
