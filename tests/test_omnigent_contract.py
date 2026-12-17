"""What this plugin relies on in the REAL Omnigent package it pins (0.23.0), checked on the installed copy.

Nothing here starts a server, a host or a model turn; it imports and reads the package. A new Omnigent
release that moves one of these facts fails here first, before a host starts on it.
"""
from __future__ import annotations

import ast
import hashlib
import importlib
import importlib.metadata
import importlib.util
import os
import stat
import tempfile
import unittest
from pathlib import Path

import real_sdk

ROOT = Path(__file__).resolve().parents[1]
BEFORE = "d287e48384e7e11eccdbd3571eaa5f89fb3d2ab43493478c2d86522f1d3d1b0a"
AFTER = "1b62da34d054cd56df1172241985566a4177ddc9c131e40bb51ca3bafe4f345d"


def adapter_sdk_imports() -> list[tuple[str, str | None]]:
    """(module, name) for every `from omnigent... import name` and (module, None) for `import omnigent...`
    anywhere in the adapter, read from its source so a new import is covered without editing this file."""
    found: list[tuple[str, str | None]] = []
    for node in ast.walk(ast.parse((ROOT / "src" / "omnigent.py").read_text(encoding="utf-8"))):
        if isinstance(node, ast.ImportFrom) and node.module and node.module.split(".")[0] == "omnigent" and node.level == 0:
            found.extend((node.module, alias.name) for alias in node.names)
        elif isinstance(node, ast.Import):
            found.extend((alias.name, None) for alias in node.names if alias.name.split(".")[0] == "omnigent")
    return found


class PinnedOmnigentContract(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        real_sdk.require_sdk()

    def test_the_installed_core_is_the_pin_and_the_console_entry_is_the_one_the_guard_binds(self):
        self.assertEqual(importlib.metadata.version("omnigent"), real_sdk.PINNED)
        entries = [e for e in importlib.metadata.distribution("omnigent").entry_points if e.group == "console_scripts"]
        self.assertIn(("omnigent", "omnigent.cli:main"), [(e.name, e.value) for e in entries])

    def test_every_sdk_name_the_adapter_imports_exists(self):
        imports = adapter_sdk_imports()
        self.assertGreaterEqual(len(imports), 8, imports)
        for module, name in imports:
            with self.subTest(module=module, name=name):
                loaded = importlib.import_module(module)
                if name is None:
                    continue
                if not hasattr(loaded, name):
                    importlib.import_module(f"{module}.{name}")  # `from package import submodule`

    def test_the_installed_bridge_source_is_the_stock_or_the_reviewed_overlay(self):
        installed = Path(importlib.util.find_spec("omnigent").submodule_search_locations[0]) / "native" / "native_bridge_common.py"
        self.assertIn(hashlib.sha256(installed.read_bytes()).hexdigest(), (BEFORE, AFTER))

    def test_native_bridges_refuse_a_symlinked_data_directory_so_the_plugin_hands_the_host_the_real_one(self):
        bridge = importlib.import_module("omnigent.harnesses.claude_native.bridge")
        uid = os.getuid()
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            real = root / "real"
            real.mkdir(mode=0o700)
            link = root / "link"
            link.symlink_to(real, target_is_directory=True)
            bridge._ensure_private_dir(real, uid)  # a real directory is fine
            with self.assertRaisesRegex(RuntimeError, "is a symlink"):
                bridge._ensure_private_dir(link, uid)  # the link the plugin resolves before starting the host
            dangling = root / "dangling"
            dangling.symlink_to(root / "nowhere")
            with self.assertRaisesRegex(RuntimeError, "is a symlink"):
                bridge._ensure_private_dir(dangling, uid)
            plain = root / "file"
            plain.write_text("x")
            with self.assertRaisesRegex(RuntimeError, "not a directory"):
                bridge._ensure_private_dir(plain, uid)
            loose = root / "loose"
            loose.mkdir()
            loose.chmod(0o777)
            bridge._ensure_private_dir(loose, uid)  # a wide mode is tightened, not refused
            self.assertEqual(stat.S_IMODE(loose.stat().st_mode), 0o700)
            made = root / "made"
            bridge._ensure_private_dir(made, uid)
            self.assertEqual(stat.S_IMODE(made.stat().st_mode), 0o700)

    def test_the_workspace_api_is_advertised_only_with_its_optional_extra_so_the_plugin_installs_plain_omnigent(self):
        # A.4: omnigent[workspace-api] adds connectrpc. Without it the host does not advertise the
        # capability, so the server's workspace route answers "The session's host needs an update"
        # instead of calling it; the plugin uses no workspace API.
        frames = importlib.import_module("omnigent.host.frames")
        has_extra = importlib.util.find_spec("connectrpc") is not None
        self.assertEqual(frames.CAP_WORKSPACE_API in frames.HOST_CAPABILITIES, has_extra)
        metadata = importlib.metadata.distribution("omnigent")
        self.assertIn("workspace-api", set(metadata.metadata.get_all("Provides-Extra") or []))
        connectrpc = [r for r in (metadata.requires or []) if r.lower().startswith("connectrpc")]
        self.assertTrue(connectrpc and all('extra == "workspace-api"' in r for r in connectrpc),
                        f"connectrpc must stay optional, or a plain install would already carry it: {connectrpc}")

    def test_the_server_sends_workspace_calls_only_to_hosts_that_advertise_the_capability(self):
        # The host-side import of connectrpc is unguarded in the branch that answers a HostWorkspaceCallFrame,
        # so the decision not to install the extra rests on the server never sending that frame to a host
        # without the capability. Read, not imported: where a server builds the frame and its target, and the
        # capability check in front of the only route that does. A second path appearing here means the
        # decision has to be made again.
        package = Path(importlib.util.find_spec("omnigent").submodule_search_locations[0])
        server = sorted((package / "server").rglob("*.py"))

        def files_with(text: str) -> list[str]:
            return [str(path.relative_to(package)) for path in server if text in path.read_text(encoding="utf-8")]

        self.assertEqual(files_with("HostWorkspaceCallFrame("), ["server/workspace_api.py"])
        self.assertEqual(files_with("HostTarget("), ["server/routes/sessions/routes_resources.py"])
        routes = (package / "server" / "routes" / "sessions" / "routes_resources.py").read_text(encoding="utf-8")
        self.assertLess(routes.index("CAP_WORKSPACE_API not in host.hello.capabilities"), routes.index("HostTarget("))


if __name__ == "__main__":
    unittest.main()
