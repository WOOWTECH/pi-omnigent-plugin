"""Isolated contract tests; no real server login or agent turn is sent."""
from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
import signal
import subprocess
import time
import concurrent.futures
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("pi_omnigent_adapter", ROOT / "src" / "omnigent.py")
adapter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(adapter)


class FakeAuth:
    def __init__(self, token="existing-test-token"):
        self.value = token
        self.saved = []
        self.reads = []
        self.cleared = []

    def token(self, server, *, refresh=True):
        self.reads.append((server, refresh))
        return self.value

    def save(self, server, body):
        self.saved.append((server, body))
        self.value = body["token"]

    def clear(self, server):
        self.cleared.append(server)
        self.value = None


class FakeClient:
    def __init__(self, auth_mode="accounts", readiness=True, items=None, offline=False):
        self.auth_mode = auth_mode
        self.readiness = readiness
        self.items = items if items is not None else [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": adapter.SENTINEL}]}]
        self.offline = offline
        self.calls = []
        self.poll_error = None
        self.session_info = {}
        self.stop_error = None
        self.stop_errors = []
        self.stop_attempts = []
        self.cleanup_options = None
        self.held_token = None

    def hold_token(self, token):
        self.held_token = token

    def auth_probe(self):
        return self.auth_mode

    def request(self, method, path, payload=None, *, authenticated=True, timeout_seconds=15.0, refresh_auth=None):
        self.calls.append((method, path, payload, authenticated))
        if path == "/auth/login":
            return {"token": "server-test-token", "refresh_token": "server-test-refresh", "user": {"id": "test-user"}, "expires_in": 3600}
        if path == "/v1/me":
            return {"user_id": "test-user", "is_admin": False}
        if path == "/v1/hosts":
            return {"hosts": [{"host_id": "another-machine", "status": "online"},
                              {"host_id": "this-machine", "name": "test host", "owner": "test-user", "status": "offline" if self.offline else "online",
                               "configured_harnesses": {data["harness"]: self.readiness for data in adapter.ENGINES.values()}}]}
        if path == '/v1/hosts/this-machine':
            return {'host_id': 'this-machine', 'owner': 'test-user', 'status': 'offline' if self.offline else 'online'}
        if path == "/v1/harnesses":
            return {"data": [{"id": "claude-native", "label": "Claude Code", "unknownSecret": "do-not-output-this"}]}
        if path.startswith("/v1/agents?"):
            return {"data": [{"id": "agent-" + key, "name": data["agent"], "harness": data["harness"]} for key, data in adapter.ENGINES.items()], "has_more": False}
        if path.endswith("/model-options"):
            return {"models": [{"id": "real-model", "displayName": "Real Model", "isDefault": True, "api_key": "do-not-output-this"}]}
        if path == "/v1/sessions" and method == "POST":
            return {"id": "own-verification-session"}
        if path == "/v1/sessions/own-verification-session" and method == "GET":
            return self.session_info
        if "/items?" in path:
            if self.poll_error:
                raise self.poll_error
            return {"data": self.items}
        if path.endswith("/events"):
            self.cleanup_options = {"timeout_seconds": timeout_seconds, "refresh_auth": refresh_auth}
            if payload.get("type") == "stop_session":
                self.stop_attempts.append(self.cleanup_options)
                if self.stop_errors:
                    raise self.stop_errors.pop(0)
            if self.stop_error:
                raise self.stop_error
            return {"ok": True}
        raise AssertionError((method, path))


class FakeClock:
    value = 0

    def clock(self):
        return self.value

    def sleep(self, seconds):
        self.value += seconds


class AdapterTests(unittest.TestCase):
    def setUp(self):
        # Existing adapter behavior tests mock the new external source guard.
        # Its real pins/stdlib execution and launch ordering have separate
        # synthetic installed-SDK / AST-only tests in this integration.
        maintenance = patch.object(adapter.Plugin, 'require_maintenance_preservation', autospec=True,
                                   side_effect=lambda plugin: {'pythonExecutable': sys.executable,
                                                              'consoleScript': plugin.request.get('omnigentBin') or sys.executable})
        maintenance.start()
        self.addCleanup(maintenance.stop)
        import yaml

        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.config_home = self.home / "config"
        self.config_home.mkdir()
        self.environment = patch.dict(os.environ, {"HOME": str(self.home), "OMNIGENT_CONFIG_HOME": str(self.config_home),
                                                   "OMNIGENT_DATA_DIR": str(self.config_home), "OG_HOST_ENABLED": "0", "CODEX_HOME": str(self.home / '.codex'),
                                                   "OG_STATUS_FILE": str(self.home / "absent-status.json")})
        self.environment.start()
        self.addCleanup(self.environment.stop)
        self.addCleanup(self.tmp.cleanup)
        self.initial_config = {"server": "https://server.example", "host": {"host_id": "this-machine", "name": "original host"},
                               "custom": {"keep": True}, "providers": {"existing-pi": {"kind": "subscription", "cli": "pi", "default": "pi"}}}
        (self.config_home / "config.yaml").write_text(yaml.safe_dump(self.initial_config))
        self.auth = FakeAuth()
        self.client = FakeClient()
        self.clock = FakeClock()

    def plugin(self, **request):
        return adapter.Plugin({"configHome": str(self.config_home), "workspace": str(self.home), **request},
                              auth=self.auth, client_factory=lambda *args: self.client,
                              sleeper=self.clock.sleep, clock=self.clock.clock)

    def assert_code(self, expected, function):
        with self.assertRaises(adapter.PluginError) as context:
            function()
        self.assertEqual(context.exception.code, expected)

    def test_resume_existing_host_preserves_config_and_never_performs_fresh_login(self):
        plugin = self.plugin(server='https://server.example', resumeHostId='this-machine', allowManagedHost=True)
        before = (self.config_home / 'config.yaml').read_bytes()
        # Existing deployment manager owns the process; resumption must reuse it.
        with patch.object(plugin, 'local_host', return_value={**plugin.local_host(), 'managerRunning': True}), \
                patch.object(adapter.subprocess, 'Popen', side_effect=AssertionError('duplicate host')):
            result = plugin.resume()
        self.assertTrue(result['host']['connected'])
        self.assertEqual(result['host']['id'], 'this-machine')
        self.assertEqual((self.config_home / 'config.yaml').read_bytes(), before)
        self.assertFalse(self.auth.saved)
        self.assertFalse(any(method != 'GET' for method, *_ in self.client.calls))

    def managed_process(self, plugin, *, server="https://server.example", cwd=None, extra_args=(), **changes):
        env = {**os.environ, 'OMNIGENT_CONFIG_HOME': str(plugin.config_home),
               'OMNIGENT_DATA_DIR': str(plugin.data_dir)}
        # Match ensure_host: an ambient runner binding must not make the fake
        # managed process look foreign in CI or inside an Omnigent turn.
        for key in ('OMNIGENT_HOST_ID', 'OMNIGENT_HOST_NAME', 'RUNNER_SERVER_URL',
                    'RUNNER_AUTH_TOKEN', 'OMNIGENT_RUNNER_AUTH_TOKEN', 'OMNIGENT_HOST_BINDING_TOKEN'):
            env.pop(key, None)
        env.update(changes)
        child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)',
                                  'omnigent', 'host', '--server', server, *extra_args], env=env, cwd=cwd or self.home)
        def cleanup():
            if child.poll() is None:
                child.terminate()
            child.wait(timeout=5)
        self.addCleanup(cleanup)
        plugin.state_dir.mkdir(parents=True, exist_ok=True)
        adapter.atomic_json(plugin.state_dir / 'host-process.json', {'pid': child.pid, 'server': 'https://server.example'})
        return child

    def test_host_reuse_rejects_matching_pid_marker_with_wrong_installation(self):
        plugin = self.plugin(allowManagedHost=True, omnigentBin=sys.executable)
        child = self.managed_process(plugin, OMNIGENT_CONFIG_HOME=str(self.home / 'other-installation'))
        with patch.object(adapter.subprocess, 'Popen', side_effect=AssertionError('must not spawn over mismatch')):
            self.assert_code('HOST_PROCESS_MISMATCH', lambda: plugin.ensure_host('https://server.example'))
        self.assertIsNone(child.poll())

    def test_resume_refuses_config_server_or_host_changes_without_writing(self):
        import yaml
        for field in ['server', 'host']:
            config = dict(self.initial_config)
            config[field] = 'https://different.example' if field == 'server' else {'host_id': 'different-host'}
            file = self.config_home / 'config.yaml'; file.write_text(yaml.safe_dump(config)); before = file.read_bytes()
            plugin = self.plugin(server='https://server.example', resumeHostId='this-machine', allowManagedHost=True)
            with patch.object(adapter.subprocess, 'Popen', side_effect=AssertionError('must not launch')):
                self.assert_code('CONNECTION_IDENTITY_MISMATCH', plugin.resume)
            self.assertEqual(file.read_bytes(), before)
            self.assertFalse(self.auth.saved); self.assertFalse(self.client.calls)

    def test_resume_requires_exact_existing_login_without_header_auth_fallback(self):
        self.auth.value = None; self.client.auth_mode = 'header'
        plugin = self.plugin(server='https://server.example', resumeHostId='this-machine', allowManagedHost=True)
        self.assert_code('NEEDS_LOGIN', plugin.resume)
        self.assertFalse(self.client.calls); self.assertFalse(self.auth.saved)

    def test_resume_rejects_unregistered_remote_host_and_does_not_create_a_replacement(self):
        original = self.client.request
        self.client.request = lambda method, path, *a, **kw: {'host_id': 'different-host', 'owner': 'test-user'} if path == '/v1/hosts/this-machine' else original(method, path, *a, **kw)
        plugin = self.plugin(server='https://server.example', resumeHostId='this-machine', allowManagedHost=True)
        with patch.object(adapter.subprocess, 'Popen', side_effect=AssertionError('must not create host')):
            self.assert_code('CONNECTION_IDENTITY_MISMATCH', plugin.resume)

    def test_resume_fails_closed_without_valid_matching_owner_and_account(self):
        original = self.client.request
        for owner, account in [(None, 'test-user'), ('', 'test-user'), ('test-user', None),
                               ('test-user', ''), ({'id': 'test-user'}, 'test-user'), ('test-user', []),
                               ('different-user', 'test-user')]:
            def response(method, path, *a, **kw):
                if path == '/v1/me': return {} if account is None else {'user_id': account}
                result = original(method, path, *a, **kw)
                if path == '/v1/hosts/this-machine':
                    if owner is None: result.pop('owner', None)
                    else: result['owner'] = owner
                return result
            self.client.request = response
            plugin = self.plugin(server='https://server.example', resumeHostId='this-machine', allowManagedHost=True)
            with self.subTest(owner=owner, account=account), patch.object(plugin, 'ensure_host', return_value='kit'):
                self.assert_code('CONNECTION_IDENTITY_MISMATCH', plugin.resume)

    def test_managed_process_reuse_validates_server_data_uid_and_start_identity(self):
        plugin = self.plugin(allowManagedHost=True, omnigentBin=sys.executable)
        child = self.managed_process(plugin)
        self.assertEqual(plugin.ensure_host('https://server.example'), 'plugin')
        self.assert_code('HOST_PROCESS_MISMATCH', lambda: plugin.ensure_host('https://other.example'))
        with patch.object(adapter.os, 'getuid', return_value=os.getuid()+1):
            self.assert_code('HOST_PROCESS_MISMATCH', lambda: plugin.ensure_host('https://server.example'))
        original = adapter.read_json(plugin.state_dir / 'host-process.json')
        adapter.atomic_json(plugin.state_dir / 'host-process.json', {**original, 'processStart': 'different-incarnation'})
        self.assert_code('HOST_PROCESS_MISMATCH', lambda: plugin.ensure_host('https://server.example'))
        adapter.atomic_json(plugin.state_dir / 'host-process.json', original)
        with patch.object(plugin, 'data_dir', self.home / 'different-data'):
            self.assert_code('HOST_PROCESS_MISMATCH', lambda: plugin.ensure_host('https://server.example'))
        self.assertIsNone(child.poll())

    def test_live_unrelated_pid_is_not_reused_or_killed(self):
        plugin = self.plugin(allowManagedHost=True, omnigentBin=sys.executable)
        plugin.state_dir.mkdir(parents=True)
        adapter.atomic_json(plugin.state_dir / 'host-process.json', {'pid': os.getpid(), 'server': 'https://server.example'})
        self.assert_code('HOST_PROCESS_MISMATCH', lambda: plugin.ensure_host('https://server.example'))
        self.assert_code('HOST_PROCESS_MISMATCH', plugin.disconnect)
        self.assertFalse(self.auth.cleared)

    def test_resume_after_vm_restart_ignores_proven_stale_pid_without_signaling_current_process(self):
        # Real HA 0.15.5 VM evidence: unrelated libuv-worker reused the saved PID;
        # both boot ID and start tick differed, while original consent/host matched.
        binary = self.home / 'omnigent'
        binary.write_text(f'#!{sys.executable}\nimport time\ntime.sleep(60)\n'); binary.chmod(0o700)
        plugin = self.plugin(server='https://server.example', resumeHostId='this-machine',
                             allowManagedHost=True, omnigentBin=str(binary))
        plugin.state_dir.mkdir(parents=True, exist_ok=True)
        current = plugin.process_identity(os.getpid())
        self.assertTrue(current)
        old_boot = '00000000-0000-4000-8000-000000000001'
        self.assertNotEqual(current['bootId'], old_boot)
        adapter.atomic_json(plugin.state_dir / 'host-process.json', {
            'pid': os.getpid(), 'server': 'https://server.example',
            'bootId': old_boot, 'processStart': str(int(current['processStart']) + 1)})
        original_config = (self.config_home / 'config.yaml').read_bytes()
        children = []
        real_popen = adapter.subprocess.Popen
        def launch(*a, **kw):
            child = real_popen(*a, **kw); children.append(child); return child
        def cleanup():
            for child in children:
                if child.poll() is None: child.terminate()
                child.wait(timeout=5)
        self.addCleanup(cleanup)
        with patch.object(adapter.os, 'kill', side_effect=AssertionError('foreign process must never be signaled')), \
                patch.object(adapter.subprocess, 'Popen', side_effect=launch):
            self.assert_code('HOST_PROCESS_MISMATCH', plugin.disconnect)
            first = plugin.resume()
            second = plugin.resume()
        self.assertTrue(first['host']['connected']); self.assertTrue(second['host']['connected'])
        self.assertEqual(first['host']['id'], 'this-machine')
        self.assertEqual(len(children), 1)
        self.assertEqual(adapter.read_json(plugin.state_dir / 'host-process.json')['pid'], children[0].pid)
        self.assertEqual((self.config_home / 'config.yaml').read_bytes(), original_config)
        self.assertFalse(self.auth.saved); self.assertFalse(self.auth.cleared)
        self.assertFalse(any(method != 'GET' for method, *_ in self.client.calls))

    def stale_resume_plugin(self, **changes):
        binary = self.home / 'omnigent'
        binary.write_text(f'#!{sys.executable}\nimport time\ntime.sleep(60)\n'); binary.chmod(0o700)
        plugin = self.plugin(server='https://server.example', resumeHostId='this-machine',
                             allowManagedHost=True, omnigentBin=str(binary))
        plugin.state_dir.mkdir(parents=True, exist_ok=True)
        current = plugin.process_identity(os.getpid())
        record = {'pid': os.getpid(), 'server': 'https://server.example', **current,
                  'processStart': str(int(current['processStart']) + 1), **changes}
        adapter.atomic_json(plugin.state_dir / 'host-process.json', record)
        return plugin

    def test_stale_marker_adopts_one_existing_exact_host_without_duplicate_or_signal(self):
        plugin = self.stale_resume_plugin()
        marker = (plugin.state_dir / 'host-process.json').read_bytes()
        child = self.managed_process(plugin)
        (plugin.state_dir / 'host-process.json').write_bytes(marker)
        with patch.object(adapter.os, 'kill', side_effect=AssertionError('must not signal')), \
                patch.object(adapter.subprocess, 'Popen', side_effect=AssertionError('must adopt existing host')):
            self.assertTrue(plugin.resume()['host']['connected'])
            self.assertTrue(plugin.resume()['host']['connected'])
        self.assertEqual(adapter.read_json(plugin.state_dir / 'host-process.json')['pid'], child.pid)
        self.assertIsNone(child.poll())

    def test_resume_recovers_reused_pid_even_if_new_process_has_another_uid(self):
        plugin = self.stale_resume_plugin()
        old_pid = os.getpid()
        actual_stat = Path.stat
        children = []
        actual_popen = adapter.subprocess.Popen

        def foreign_uid_stat(path, *args, **kwargs):
            result = actual_stat(path, *args, **kwargs)
            if path == Path(f'/proc/{old_pid}'):
                return types.SimpleNamespace(st_uid=os.getuid() + 1)
            return result

        def launch(*args, **kwargs):
            child = actual_popen(*args, **kwargs)
            children.append(child)
            return child

        def cleanup():
            for child in children:
                if child.poll() is None:
                    child.terminate()
                child.wait(timeout=5)
        self.addCleanup(cleanup)

        with patch.object(adapter.Path, 'stat', foreign_uid_stat), \
                patch.object(adapter.os, 'kill', side_effect=AssertionError('foreign PID must never be signaled')), \
                patch.object(adapter.subprocess, 'Popen', side_effect=launch):
            self.assertTrue(plugin.resume()['host']['connected'])
        self.assertEqual(len(children), 1)
        self.assertEqual(adapter.read_json(plugin.state_dir / 'host-process.json')['pid'], children[0].pid)
        self.assertFalse(self.auth.saved)
        self.assertFalse(self.auth.cleared)

    def assert_recovery_rejected(self, plugin, expected='HOST_PROCESS_MISMATCH'):
        marker = plugin.state_dir / 'host-process.json'
        before = marker.read_bytes()
        config = (self.config_home / 'config.yaml').read_bytes()
        with patch.object(adapter.os, 'kill', side_effect=AssertionError('must not signal')), \
                patch.object(adapter.subprocess, 'Popen', side_effect=AssertionError('must not launch')):
            self.assert_code(expected, plugin.resume)
        self.assertEqual(marker.read_bytes(), before)
        self.assertEqual((self.config_home / 'config.yaml').read_bytes(), config)
        self.assertFalse(self.auth.saved); self.assertFalse(self.auth.cleared)

    def test_stale_recovery_requires_valid_complete_proof(self):
        current = adapter.Plugin.process_identity(os.getpid())
        for changes in [{'bootId': None}, {'bootId': 'invalid'}, {'processStart': None},
                        {'processStart': 'invalid'}, {'processStart': '-1'},
                        {'processStart': current['processStart']},
                        {'server': 'https://another.example'}, {'pid': None}, {'pid': True}, {'pid': 0}]:
            with self.subTest(changes=changes):
                self.assert_recovery_rejected(self.stale_resume_plugin(**changes))

    def test_stale_recovery_requires_private_regular_owned_receipt(self):
        for kind in ['mode', 'uid', 'symlink', 'json', 'missing-pid']:
            with self.subTest(kind=kind):
                plugin = self.stale_resume_plugin()
                marker = plugin.state_dir / 'host-process.json'
                if kind == 'mode': marker.chmod(0o644)
                if kind == 'json': marker.write_text('{')
                if kind == 'missing-pid': marker.write_text('{}')
                if kind == 'symlink':
                    target = self.home / 'other-record.json'; marker.rename(target); marker.symlink_to(target)
                with patch.object(adapter.os, 'getuid', return_value=os.getuid() + (1 if kind == 'uid' else 0)):
                    self.assert_recovery_rejected(plugin)
                marker.unlink()

    def test_stale_recovery_cannot_bypass_resume_host_or_account_guards(self):
        plugin = self.stale_resume_plugin()
        plugin.request['resumeHostId'] = 'different-host'
        self.assert_recovery_rejected(plugin, 'CONNECTION_IDENTITY_MISMATCH')
        plugin.request['resumeHostId'] = 'this-machine'
        original = self.client.request
        self.client.request = lambda method, path, *a, **kw: {'user_id': 'different-account'} if path == '/v1/me' else original(method, path, *a, **kw)
        self.assert_recovery_rejected(plugin, 'CONNECTION_IDENTITY_MISMATCH')

    def test_fresh_connect_cannot_use_stale_resume_exception(self):
        plugin = self.stale_resume_plugin()
        plugin.request.pop('resumeHostId')
        with patch.object(adapter.subprocess, 'Popen', side_effect=AssertionError('must not launch')):
            self.assert_code('HOST_PROCESS_MISMATCH', lambda: plugin.ensure_host('https://server.example'))

    def test_stale_recovery_fails_closed_for_conflicting_installation_hosts(self):
        for change in [{'OMNIGENT_CONFIG_HOME': str(self.home / 'foreign')},
                       {'OMNIGENT_DATA_DIR': str(self.home / 'foreign')},
                       {'RUNNER_SERVER_URL': 'https://foreign.example'},
                       {'OMNIGENT_HOST_ID': 'different-host'}]:
            with self.subTest(change=change):
                plugin = self.stale_resume_plugin()
                marker = plugin.state_dir / 'host-process.json'; before = marker.read_bytes()
                child = self.managed_process(plugin, **change); marker.write_bytes(before)
                self.assert_recovery_rejected(plugin)
                self.assertIsNone(child.poll())
                child.terminate(); child.wait(timeout=5)

    def test_stale_recovery_rejects_wrong_server_cwd_or_ambiguous_host_arguments(self):
        for options in [{'server': 'https://foreign.example'}, {'cwd': self.config_home},
                        {'extra_args': ('--server', 'https://foreign.example')},
                        {'extra_args': ('--config', '/other/config.yaml')}]:
            with self.subTest(options=options):
                plugin = self.stale_resume_plugin()
                marker = plugin.state_dir / 'host-process.json'; before = marker.read_bytes()
                child = self.managed_process(plugin, **options); marker.write_bytes(before)
                self.assert_recovery_rejected(plugin)
                self.assertIsNone(child.poll())
                child.terminate(); child.wait(timeout=5)

    def test_stale_recovery_refuses_unreadable_possible_host(self):
        plugin = self.stale_resume_plugin()
        marker = plugin.state_dir / 'host-process.json'; before = marker.read_bytes()
        child = self.managed_process(plugin); marker.write_bytes(before)
        read_bytes = Path.read_bytes
        def guarded(path):
            if path == Path(f'/proc/{child.pid}/environ'): raise PermissionError('fixture process hidden')
            return read_bytes(path)
        with patch.object(Path, 'read_bytes', guarded):
            self.assert_recovery_rejected(plugin)
        self.assertIsNone(child.poll())

    def test_stale_recovery_fails_closed_for_duplicate_exact_hosts(self):
        plugin = self.stale_resume_plugin()
        marker = plugin.state_dir / 'host-process.json'; before = marker.read_bytes()
        children = [self.managed_process(plugin) for _ in range(2)]; marker.write_bytes(before)
        self.assert_recovery_rejected(plugin)
        self.assertTrue(all(child.poll() is None for child in children))

    def test_stale_recovery_ignores_foreign_installation_and_serializes_parallel_boots(self):
        plugin = self.stale_resume_plugin()
        marker = plugin.state_dir / 'host-process.json'; before = marker.read_bytes()
        foreign = self.managed_process(plugin, OMNIGENT_CONFIG_HOME=str(self.home / 'foreign'),
                                       OMNIGENT_DATA_DIR=str(self.home / 'foreign'))
        marker.write_bytes(before)
        children = []; real_popen = adapter.subprocess.Popen
        def launch(*a, **kw):
            child = real_popen(*a, **kw); children.append(child); return child
        def cleanup():
            for child in children:
                if child.poll() is None: child.terminate()
                child.wait(timeout=5)
        self.addCleanup(cleanup)
        with patch.object(adapter.os, 'kill', side_effect=AssertionError('must not signal foreign process')), \
                patch.object(adapter.subprocess, 'Popen', side_effect=launch):
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
                results = list(executor.map(lambda _: plugin.resume(), range(2)))
        self.assertTrue(all(result['host']['connected'] for result in results))
        self.assertEqual(len(children), 1)
        self.assertIsNone(foreign.poll())
        self.assertEqual(adapter.read_json(marker)['pid'], children[0].pid)

    def test_two_launchers_share_lock_and_dead_host_can_restart_with_same_config(self):
        binary = self.home / 'omnigent'
        binary.write_text(f'#!{sys.executable}\nimport time\ntime.sleep(60)\n'); binary.chmod(0o700)
        plugin = self.plugin(allowManagedHost=True, omnigentBin=str(binary), resumeHostId='this-machine')
        children = []
        real_popen = adapter.subprocess.Popen
        def launch(*a, **kw):
            child = real_popen(*a, **kw); children.append(child); return child
        def cleanup():
            for child in children:
                if child.poll() is None: child.terminate()
                child.wait(timeout=5)
        self.addCleanup(cleanup)
        before = (self.config_home / 'config.yaml').read_bytes()
        with patch.object(adapter.subprocess, 'Popen', side_effect=launch):
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
                results = list(executor.map(lambda _: plugin.ensure_host('https://server.example'), range(2)))
            self.assertEqual(results, ['plugin', 'plugin']); self.assertEqual(len(children), 1)
            children[0].terminate(); children[0].wait(timeout=5)
            self.assertEqual(plugin.ensure_host('https://server.example'), 'plugin'); self.assertEqual(len(children), 2)
        self.assertEqual((self.config_home / 'config.yaml').read_bytes(), before)

    def test_normalization_rejects_credentials_and_query_tokens(self):
        self.assertEqual(adapter.normalize_server("HTTPS://SERVER.EXAMPLE/base/"), "https://server.example/base")
        for value in ("https://user:secret@server.example", "https://server.example?token=secret", "javascript:alert(1)", "http://server.example", "https://server.example/#secret", "https://server.example\n"):
            if value.endswith("\n"):
                # Whitespace around a URL can be pasted safely.
                self.assertEqual(adapter.normalize_server(value), "https://server.example")
            else:
                self.assert_code("INVALID_SERVER", lambda value=value: adapter.normalize_server(value))
        self.assertEqual(adapter.normalize_server("http://127.0.0.1:6767"), "http://127.0.0.1:6767")

    def test_status_is_read_only_and_online_requires_exact_identity(self):
        before = {path.relative_to(self.home): path.read_bytes() for path in self.home.rglob("*") if path.is_file()}
        with patch.object(adapter.shutil, "which", return_value=None):
            result = self.plugin().status()
        after = {path.relative_to(self.home): path.read_bytes() for path in self.home.rglob("*") if path.is_file()}
        self.assertEqual(before, after)
        self.assertTrue(result["host"]["connected"])
        self.assertEqual(result["host"]["id"], "this-machine")
        self.assertEqual(set(result["engines"]), {"claude", "codex", "pi"})
        self.client.offline = True
        self.assertFalse(self.plugin().status()["host"]["connected"])

    def test_status_uses_inventory_without_duplicate_cli_probes_but_checks_host_each_time(self):
        inventory = {key: {"installed": True, "version": "1.2.3"} for key in adapter.ENGINES}
        with patch.object(adapter.subprocess, "run", side_effect=AssertionError("duplicate version probe")):
            self.assertTrue(self.plugin(engineInventory=inventory).status()["host"]["connected"])
            self.client.offline = True
            result = self.plugin(engineInventory=inventory).status()
        self.assertFalse(result["host"]["connected"])
        self.assertEqual(result["engines"]["pi"]["version"], "1.2.3")
        self.assertEqual(sum(call[1] == "/v1/hosts" for call in self.client.calls), 2)

    def test_engine_version_probe_waits_30_seconds_for_a_slow_board_or_the_configured_override(self):
        waits = []

        def version(argv, **options):
            self.assertEqual(argv[1:], ["--version"])
            waits.append(options["timeout"])
            return subprocess.CompletedProcess(argv, 0, stdout="2.1.296\n", stderr="")

        with patch.object(adapter.shutil, "which", side_effect=lambda name: f"/usr/bin/{name}"), \
                patch.object(adapter.subprocess, "run", side_effect=version), patch.dict(os.environ):
            os.environ.pop("PI_OMNIGENT_PROBE_TIMEOUT_SECONDS", None)
            engines = self.plugin().status()["engines"]
            self.assertEqual(waits, [30, 30, 30])
            self.assertEqual({key: engine["version"] for key, engine in engines.items()},
                             {"claude": "2.1.296", "codex": "2.1.296", "pi": "2.1.296"})
            os.environ["PI_OMNIGENT_PROBE_TIMEOUT_SECONDS"] = "90"
            self.plugin().status()
            self.assertEqual(waits[3:], [90, 90, 90])
            for value in ("", "0", "301", "1.5", "30s", " 45", "٣٠"):
                os.environ["PI_OMNIGENT_PROBE_TIMEOUT_SECONDS"] = value
                self.assertEqual(adapter.probe_timeout_seconds(), 30, repr(value))

    def test_verify_only_fetches_selected_engine_models(self):
        result = self.plugin(engine="pi", model="real-model").verify()
        self.assertTrue(result["ok"])
        paths = [call[1] for call in self.client.calls]
        self.assertEqual([path for path in paths if path.endswith("/model-options")],
                         ["/v1/hosts/this-machine/harnesses/pi-native/model-options"])
        self.assertNotIn("/v1/harnesses", paths)

    def test_claude_probe_uses_session_default_mode_and_settles_before_its_only_prompt(self):
        original = self.client.request
        events = []
        def request(method, path, payload=None, **kwargs):
            if path.endswith('/events') and payload.get('type') == 'message':
                events.append(self.clock.clock())
            return original(method, path, payload, **kwargs)
        self.client.request = request
        self.assertTrue(self.plugin(engine='claude').verify()['ok'])
        self.assertEqual(events, [3.0])
        created = next(call[2] for call in self.client.calls if call[1] == '/v1/sessions')
        self.assertNotIn('permission_mode', created)
        self.assertNotIn('policy', created)
        self.assertEqual(created['terminal_launch_args'], ['--permission-mode', 'default'])

    def test_claude_startup_deadline_stops_session_without_sending_a_late_prompt(self):
        result = self.plugin(engine='claude', timeoutSeconds=1).verify()
        self.assertEqual(result['reason'], 'NATIVE_START_TIMEOUT')
        self.assertEqual(result['cleanup'], 'stopped')
        self.assertFalse(any(call[1].endswith('/events') and call[2].get('type') == 'message' for call in self.client.calls))

    def test_unavailable_engines_do_not_request_model_options(self):
        self.client.readiness = 'binary-missing'
        self.plugin().catalog()
        self.assertFalse(any(call[1].endswith('/model-options') for call in self.client.calls))

    def test_only_complete_fixed_probe_inside_last_composer_can_be_recovered(self):
        rule = '─' * 80
        self.assertTrue(adapter.Plugin.exact_probe_draft(f'{rule}\n❯ {adapter.PROBE_PROMPT}\n{rule}'))
        self.assertTrue(adapter.Plugin.exact_probe_draft(f'{rule}\n❯ \n  {adapter.PROBE_PROMPT}\n\n{rule}'))
        for text in [f'❯ {adapter.PROBE_PROMPT}\n{rule}\n❯ \n{rule}',
                     f'{rule}\n❯ {adapter.PROBE_PROMPT} extra\n{rule}',
                     f'{rule}\n❯ 2. Yes\n{rule}',
                     f'{rule}\n❯ Reply exactly\n{rule}', adapter.PROBE_PROMPT]:
            self.assertFalse(adapter.Plugin.exact_probe_draft(text))

    def test_native_probe_recovers_one_submit_without_posting_another_message(self):
        self.client.items = []
        calls = []
        def recover(sid):
            calls.append(sid)
            self.client.items = [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": adapter.SENTINEL}]}]
            return True
        p = self.plugin(engine='claude');p.probe_submit = recover
        result = p.verify()
        self.assertTrue(result['ok']);self.assertTrue(result['nativeSubmitRecovered'])
        self.assertEqual(calls, ['own-verification-session'])
        self.assertEqual(sum(call[1].endswith('/events') and call[2].get('type') == 'message' for call in self.client.calls), 1)

    def test_default_verification_preserves_existing_native_model_configuration(self):
        result = self.plugin(engine='codex').verify()
        self.assertIsNone(result['model'])
        self.assertNotIn('model_override',next(call[2] for call in self.client.calls if call[1] == '/v1/sessions'))

    def test_submit_guard_never_types_into_another_session_or_pending_dialog(self):
        from omnigent.harnesses.claude_native import bridge
        root=self.home/'bridges';directory=root/'own';directory.mkdir(parents=True)
        (directory/'tmux.json').write_text(json.dumps({'socket_path':'/own/socket','tmux_target':'own'}))
        p=self.plugin()
        with patch.object(bridge, '_BRIDGE_ROOT', root), patch.object(bridge, 'read_active_session_id', return_value='other'):
            with patch.object(adapter.subprocess, 'run', side_effect=AssertionError('must not touch other sessions')):
                self.assertFalse(p.submit_owned_probe_draft('own'))
        with patch.object(bridge, '_BRIDGE_ROOT', root), patch.object(bridge, 'read_active_session_id', return_value='own'), \
                patch.object(bridge, 'has_pending_user_prompt', return_value=True):
            with patch.object(adapter.subprocess, 'run', side_effect=AssertionError('must not answer dialogs')):
                self.assertFalse(p.submit_owned_probe_draft('own'))

    def test_submit_guard_checks_stable_exact_draft_then_sends_only_one_enter(self):
        from omnigent.harnesses.claude_native import bridge
        root=self.home/'bridges';directory=root/'own';directory.mkdir(parents=True)
        (directory/'tmux.json').write_text(json.dumps({'socket_path':'/own/socket','tmux_target':'own'}))
        rule='─'*80;pane=f'{rule}\n❯ \n {adapter.PROBE_PROMPT}\n{rule}'
        result=types.SimpleNamespace(returncode=0,stdout=pane)
        with patch.object(bridge, '_BRIDGE_ROOT', root), patch.object(bridge, 'read_active_session_id', return_value='own'), \
                patch.object(bridge, 'has_pending_user_prompt', return_value=False), \
                patch.object(bridge, '_terminal_dialog_headline', return_value=None), \
                patch.object(bridge, 'auto_mode_billing_notice_visible', return_value=False), \
                patch.object(bridge, '_history_search_footer_shown', return_value=False), \
                patch.object(adapter.time, 'sleep'), patch.object(adapter.subprocess, 'run', return_value=result) as run:
            self.assertTrue(self.plugin().submit_owned_probe_draft('own'))
        self.assertEqual(run.call_count,4)
        self.assertEqual(run.call_args_list[-1].args[0],['tmux','-S','/own/socket','send-keys','-t','own','Enter'])

    def test_submit_guard_rejects_a_draft_that_changes_during_capture(self):
        from omnigent.harnesses.claude_native import bridge
        root=self.home/'bridges';directory=root/'own';directory.mkdir(parents=True)
        (directory/'tmux.json').write_text(json.dumps({'socket_path':'/own/socket','tmux_target':'own'}))
        rule='─'*80;pane=f'{rule}\n❯ {adapter.PROBE_PROMPT}\n{rule}'
        results=[types.SimpleNamespace(returncode=0,stdout=pane),types.SimpleNamespace(returncode=0,stdout=f'{rule}\n❯\n{rule}')]
        with patch.object(bridge, '_BRIDGE_ROOT', root), patch.object(bridge, 'read_active_session_id', return_value='own'), \
                patch.object(bridge, 'has_pending_user_prompt', return_value=False), \
                patch.object(bridge, '_terminal_dialog_headline', return_value=None), \
                patch.object(bridge, 'auto_mode_billing_notice_visible', return_value=False), \
                patch.object(bridge, '_history_search_footer_shown', return_value=False), \
                patch.object(adapter.time, 'sleep'), patch.object(adapter.subprocess, 'run', side_effect=results) as run:
            self.assertFalse(self.plugin().submit_owned_probe_draft('own'))
        self.assertEqual(run.call_count,2)

    def test_disconnect_clears_exact_server_and_checks_own_host_offline(self):
        before = (self.config_home / "config.yaml").read_bytes()
        self.client.offline = True
        result = self.plugin().disconnect()
        self.assertEqual(self.auth.cleared, ["https://server.example"])
        self.assertEqual(self.client.held_token, "existing-test-token")
        self.assertFalse(result["host"]["connected"])
        self.assertEqual(result["host"]["id"], "this-machine")
        self.assertTrue(result["registrationRetained"])
        self.assertEqual(before, (self.config_home / "config.yaml").read_bytes())
        self.assertTrue(all(call[0] == "GET" for call in self.client.calls))
        self.assertNotIn("existing-test-token", json.dumps(result))

    def test_disconnect_timeout_does_not_claim_offline(self):
        self.assert_code("HOST_DISCONNECT_TIMEOUT", self.plugin(timeoutSeconds=2).disconnect)
        self.assertEqual(self.auth.cleared, ["https://server.example"])

    def test_disconnect_rejects_wrong_deployment_server_before_clearing_login(self):
        plugin = self.plugin(server="https://other.example")
        with patch.dict(os.environ, {"OG_SERVER_URL": "https://deployment.example"}), patch.object(plugin, "local_host", return_value={"managerRunning": True}):
            self.assert_code("SERVER_MANAGED_BY_DEPLOYMENT", plugin.disconnect)
        self.assertEqual(self.auth.cleared, [])
        self.assertEqual(self.client.calls, [])

    def test_catalog_only_queries_own_host_and_whitelists_fields(self):
        result = self.plugin().catalog()
        encoded = json.dumps(result)
        self.assertNotIn("do-not-output-this", encoded)
        self.assertNotIn("another-machine", encoded)
        self.assertTrue(result["engines"]["codex"]["ready"])
        self.assertEqual(result["modules"], [{"key": "claude-native", "name": "Claude Code"}])
        self.assertTrue(all(method == "GET" for method, _, _, _ in self.client.calls))
        queried = [path for _, path, _, _ in self.client.calls if "model-options" in path]
        self.assertEqual(len(queried), 3)
        self.assertTrue(all("this-machine" in path for path in queried))

    def test_codex_gateway_uses_declared_models_instead_of_stale_cli_catalog(self):
        import yaml

        self.initial_config["providers"]["codex-gateway"] = {"kind": "gateway", "default": "openai", "openai": {
            "base_url": "https://gateway.example/v1", "wire_api": "responses",
            "auth_command": "printf private-token", "models": {
                "default": "deepseek/v4-flash", "fast": "deepseek/v4-flash"}}}
        (self.config_home / "config.yaml").write_text(yaml.safe_dump(self.initial_config))
        catalog = self.plugin().catalog()
        models = catalog["engines"]["codex"]["models"]
        self.assertEqual(models, [{"id": "deepseek/v4-flash", "model": "deepseek/v4-flash",
                                   "displayName": "deepseek/v4-flash", "isDefault": True}])
        self.assertFalse(any("codex-native/model-options" in path for _, path, _, _ in self.client.calls))
        self.assertNotIn("private-token", json.dumps(catalog))
        with patch.object(adapter.Plugin, 'sync_codex_catalog'):
            result = self.plugin(engine="codex", model="deepseek/v4-flash").verify()
        self.assertTrue(result["ok"])
        created = next(payload for method, path, payload, _ in self.client.calls
                       if method == "POST" and path == "/v1/sessions")
        self.assertEqual(created["model_override"], "deepseek/v4-flash")

    def gateway_plugin(self):
        import yaml
        binary = patch.object(adapter.shutil, 'which', return_value=sys.executable)
        binary.start(); self.addCleanup(binary.stop)
        self.initial_config['providers']['gateway'] = {'kind': 'gateway', 'default': 'openai', 'openai': {
            'base_url': 'https://gateway.example/v1', 'wire_api': 'responses',
            'auth_command': 'printf private-token', 'models': {'default': 'vendor/model', 'fast': 'vendor/model'}}}
        (self.config_home / 'config.yaml').write_text(yaml.safe_dump(self.initial_config))
        return self.plugin()

    def test_sync_skips_missing_engine_without_changing_any_settings(self):
        plugin = self.gateway_plugin()
        with patch.object(adapter.shutil, 'which', return_value=None):
            self.assertEqual(plugin.sync_codex_catalog(), {'changed': False, 'reason': 'binary-missing'})
        self.assertFalse((self.home / '.codex').exists())

    def test_sync_updates_provider_models_and_preserves_old_session_catalog_on_restore(self):
        import yaml, tomlkit
        plugin = self.gateway_plugin()
        with patch.object(adapter.Plugin, 'codex_bundled_catalog', return_value={'models': [{'slug':'native'}]}):
            plugin.sync_codex_catalog()
            self.initial_config['providers']['gateway']['openai']['models'] = {'default':'vendor/new'}
            (self.config_home / 'config.yaml').write_text(yaml.safe_dump(self.initial_config))
            self.assertTrue(plugin.sync_codex_catalog()['changed'])
        managed = plugin.state_dir / 'codex-model-catalog.json'
        self.assertEqual([x['slug'] for x in json.loads(managed.read_text())['models']], ['vendor/new'])
        plugin.sync_codex_catalog(restore=True)
        self.assertTrue(managed.exists())
        self.assertNotIn('model_catalog_json', tomlkit.parse((self.home / '.codex/config.toml').read_text()))

    def test_sync_codex_catalog_projects_gateway_and_is_idempotent(self):
        import tomlkit
        plugin = self.gateway_plugin()
        source = self.home / '.codex'; source.mkdir()
        config = source / 'config.toml'
        config.write_text('# keep comment\n[features]\nmulti_agent = true\n')
        native = {'models': [{'slug': 'native-model', 'base_instructions': 'native instructions',
                              'supported_reasoning_levels': [{'effort': 'medium'}]}]}
        with patch.object(adapter.Plugin, 'codex_bundled_catalog', return_value=native) as probe:
            first = plugin.sync_codex_catalog()
            document = tomlkit.parse(config.read_text())
            catalog = Path(document['model_catalog_json'])
            contents = json.loads(catalog.read_text())
            self.assertEqual([x['slug'] for x in contents['models']], ['vendor/model'])
            self.assertNotIn('private-token', catalog.read_text())
            self.assertIn('# keep comment', config.read_text())
            self.assertTrue(document['features']['multi_agent'])
            self.assertEqual(catalog.stat().st_mode & 0o777, 0o600)
            stamp = (catalog.stat().st_mtime_ns, config.stat().st_mtime_ns)
            second = plugin.sync_codex_catalog()
            self.assertEqual(stamp, (catalog.stat().st_mtime_ns, config.stat().st_mtime_ns))
            self.assertTrue(first['changed']); self.assertFalse(second['changed'])
            self.assertEqual(probe.call_count, 1)

    def test_sync_preserves_user_catalog_and_reports_conflict(self):
        plugin = self.gateway_plugin()
        source = self.home / '.codex'; source.mkdir()
        original = 'model_catalog_json = "/user/custom.json"\n'
        (source / 'config.toml').write_text(original)
        self.assert_code('CODEX_CATALOG_CONFLICT', plugin.sync_codex_catalog)
        self.assertEqual((source / 'config.toml').read_text(), original)

    def test_sync_subscription_restores_only_owned_setting(self):
        import tomlkit
        plugin = self.plugin()
        source = self.home / '.codex'; source.mkdir()
        catalog = plugin.state_dir / 'codex-model-catalog.json'
        (source / 'config.toml').write_text('model_catalog_json = ' + json.dumps(str(catalog)) + '\nmodel = "user-model"\n')
        result = plugin.sync_codex_catalog()
        document = tomlkit.parse((source / 'config.toml').read_text())
        self.assertTrue(result['changed'])
        self.assertNotIn('model_catalog_json', document)
        self.assertEqual(document['model'], 'user-model')

    def test_sync_invalid_config_or_probe_failure_does_not_change_config(self):
        plugin = self.gateway_plugin()
        source = self.home / '.codex'; source.mkdir()
        config = source / 'config.toml'; config.write_text('invalid [ toml')
        self.assert_code('INVALID_CODEX_CONFIG', plugin.sync_codex_catalog)
        self.assertEqual(config.read_text(), 'invalid [ toml')
        config.write_text('# unchanged\n')
        with patch.object(adapter.Plugin, 'codex_bundled_catalog', return_value={}):
            self.assert_code('CODEX_CATALOG_UNAVAILABLE', plugin.sync_codex_catalog)
        self.assertEqual(config.read_text(), '# unchanged\n')

    def test_pi_error_event_classifies_payment_failure_without_exporting_text(self):
        self.client.items = [{'type':'error', 'code':'RuntimeError',
                             'message':'Pi model error: 402: private-provider-error-secret'}]
        result = self.plugin(engine='pi').verify()
        self.assertFalse(result['ok'])
        self.assertEqual(result['reason'], 'PROVIDER_PAYMENT_REQUIRED')
        self.assertNotIn('private-provider-error-secret', json.dumps(result))
        self.assertEqual(result['cleanup'], 'stopped')

    def test_connect_reuses_auth_and_kit_without_second_host(self):
        plugin = self.plugin()
        with patch.object(plugin, "ensure_host", return_value="kit") as ensure, patch.object(adapter.shutil, "which", return_value="/test/bin/engine"):
            result = plugin.connect()
        self.assertTrue(result["host"]["connected"])
        ensure.assert_called_once_with("https://server.example")
        self.assertEqual(self.auth.saved, [])
        self.assertFalse(any(path == "/auth/login" for _, path, _, _ in self.client.calls))
        config = plugin.config()
        self.assertEqual(config["host"]["host_id"], "this-machine")
        self.assertEqual(config["custom"], {"keep": True})
        self.assertEqual(config["providers"]["existing-pi"], self.initial_config["providers"]["existing-pi"])
        self.assertNotIn("pi-subscription", config["providers"])
        self.assertEqual(config["providers"]["codex-subscription"], {"kind": "subscription", "cli": "codex", "default": "openai"})
        self.assertEqual((self.config_home / "config.yaml").stat().st_mode & 0o777, 0o600)

    def test_connect_login_requests_refresh_but_never_persists_password(self):
        self.auth.value = None
        plugin = self.plugin(username="test-user", password="test-password")
        with patch.object(plugin, "ensure_host", return_value="kit"), patch.object(adapter.shutil, "which", return_value=None):
            result = plugin.connect()
        self.assertEqual(len(self.auth.saved), 1)
        login = next(call for call in self.client.calls if call[1] == "/auth/login")
        self.assertEqual(login[2], {"username": "test-user", "password": "test-password", "issue_refresh": True})
        self.assertFalse(login[3])
        for path in self.home.rglob("*"):
            if path.is_file():
                self.assertNotIn("test-password", path.read_text())
        self.assertNotIn("test-password", json.dumps(result))

    def test_oidc_never_receives_password_login(self):
        self.client.auth_mode = "oidc"
        self.assert_code("NEEDS_BROWSER_AUTH", lambda: self.plugin(username="user", password="secret").connect())
        self.assertEqual(self.client.calls, [])

    def test_missing_login_never_changes_config(self):
        self.auth.value = None
        before = (self.config_home / "config.yaml").read_bytes()
        self.assert_code("NEEDS_LOGIN", lambda: self.plugin().connect())
        self.assertEqual(before, (self.config_home / "config.yaml").read_bytes())

    def test_existing_default_gateway_is_preserved(self):
        import yaml

        self.initial_config["providers"]["gateway"] = {"kind": "gateway", "default": "openai", "openai": {"base_url": "https://gateway.example/v1", "api_key_ref": "env:EXAMPLE_KEY"}}
        (self.config_home / "config.yaml").write_text(yaml.safe_dump(self.initial_config))
        plugin = self.plugin()
        with patch.object(adapter.shutil, "which", return_value="/test/bin/engine"):
            plugin.merge_config("https://server.example")
        self.assertEqual(plugin.config()["providers"]["gateway"], self.initial_config["providers"]["gateway"])
        self.assertNotIn("default", plugin.config()["providers"]["codex-subscription"])

    def test_merge_repairs_a_missing_standard_cli_path_after_engine_moves(self):
        import yaml

        binary = self.home / "new-bin" / "claude"
        binary.parent.mkdir()
        binary.write_text("#!/bin/sh\nexit 0\n")
        binary.chmod(0o755)
        old = str(self.home / "old-bin" / "claude")
        self.initial_config["harness"] = {"claude-native": {"command": old, "launch_args": ["--verbose"]}}
        (self.config_home / "config.yaml").write_text(yaml.safe_dump(self.initial_config))
        plugin = self.plugin()
        with patch.object(adapter.shutil, "which", side_effect=lambda key: str(binary) if key == "claude" else None):
            plugin.merge_config("https://server.example")
        self.assertEqual(plugin.config()["harness"]["claude-native"], {"command": str(binary), "launch_args": ["--verbose"]})
        self.assertEqual(plugin.config()["host"]["host_id"], "this-machine")

    def test_merge_preserves_working_or_custom_harness_commands(self):
        import yaml

        binary = self.home / "claude"
        binary.write_text("#!/bin/sh\nexit 0\n")
        binary.chmod(0o755)
        for command in (str(binary), str(self.home / "custom-launcher")):
            self.initial_config["harness"] = {"claude-native": {"command": command}}
            (self.config_home / "config.yaml").write_text(yaml.safe_dump(self.initial_config))
            plugin = self.plugin()
            with patch.object(adapter.shutil, "which", return_value=str(binary)):
                plugin.merge_config("https://server.example")
            self.assertEqual(plugin.config()["harness"]["claude-native"]["command"], command)

    def test_verify_reports_native_start_failure_without_waiting_for_reply_timeout(self):
        self.client.items = [{"type": "error", "code": "native_terminal_start_failed", "message": "sensitive raw error"}]
        result = self.plugin(engine="claude").verify()
        self.assertFalse(result["ok"])
        self.assertEqual(result["reason"], "NATIVE_TERMINAL_START_FAILED")
        self.assertEqual(result["cleanup"], "stopped")
        self.assertEqual(self.clock.value, 3.0)  # Startup settling only; no reply polling wait.
        self.assertNotIn("sensitive raw error", json.dumps(result))

    @staticmethod
    def terminal_event(action='deleted', *, engine='pi', event_id='terminal-event', **fields):
        return {'type': 'resource_event', 'event_type': f'session.resource.{action}',
                'resource_type': 'terminal', 'resource_id': f'terminal_{engine}_main',
                'id': event_id, **fields}

    def run_terminal_lifecycle(self, pages, *, engine='pi', **options):
        """Feed descending pages into the real verifier with a fake clock/client."""
        request = self.client.request
        observations = []
        def scripted(method, path, *args, **kwargs):
            if '/items?' in path:
                self.client.items = pages[min(len(observations), len(pages) - 1)]
                observations.append(self.clock.value)
            return request(method, path, *args, **kwargs)
        with patch.object(self.client, 'request', side_effect=scripted):
            result = self.plugin(engine=engine, timeoutSeconds=options.pop('timeoutSeconds', 120), **options).verify()
        return result, observations

    def test_idle_native_terminal_removal_ends_wait_before_cleanup(self):
        for engine in ('pi', 'claude'):
            with self.subTest(engine=engine):
                self.clock.value = 0
                self.client.calls.clear()
                self.client.session_info = {'status': 'idle', 'last_task_error': None}
                created = self.terminal_event('created', engine=engine, event_id='created')
                deleted = self.terminal_event(engine=engine, event_id='deleted', message='private-output')
                result, polls = self.run_terminal_lifecycle([[created], [created], [deleted, created]], engine=engine)
                self.assertEqual(result['reason'], 'NATIVE_TERMINAL_REMOVED')
                self.assertFalse(result['ok'])
                self.assertEqual(result['cleanup'], 'stopped')
                self.assertLessEqual(self.clock.value, 9)
                self.assertEqual(len(polls), 4)
                self.assertEqual(result['terminalDiagnostic'], {
                    'resourceId': f'terminal_{engine}_main', 'event': 'session.resource.deleted',
                    'phase': 'before_cleanup', 'exitCode': None})
                self.assertNotIn('private-output', json.dumps(result))
                posts = [body['type'] for method, path, body, _ in self.client.calls if path.endswith('/events')]
                self.assertEqual(posts, ['message', 'stop_session'])

    def test_terminal_replacement_and_late_reply_cancel_removal_candidate(self):
        created = self.terminal_event('created', event_id='original')
        deleted = self.terminal_event(event_id='deleted')
        replacement = self.terminal_event('created', event_id='replacement')
        reply = {'type': 'message', 'role': 'assistant', 'content': [{'type': 'output_text', 'text': adapter.SENTINEL}]}
        # A newer create wins over a stale delete, including across polls.
        for pages in ([[deleted, created], [replacement, deleted, created], [reply]],
                      [[replacement, deleted, created], [reply]],
                      [[deleted, created], [reply, deleted, created]]):
            with self.subTest(pages=pages):
                self.clock.value = 0
                result, _ = self.run_terminal_lifecycle(pages)
                self.assertTrue(result['ok'])
                self.assertNotIn('terminalDiagnostic', result)

    def test_only_matching_native_main_terminal_can_end_wait(self):
        for engine, event in [('codex', self.terminal_event(engine='codex')),
                              ('pi', self.terminal_event(resource_id='terminal_pi_secondary')),
                              ('pi', self.terminal_event(resource_type='browser')),
                              ('pi', self.terminal_event(type='message')),
                              ('pi', self.terminal_event(session_id='unrelated-session')),
                              ('pi', self.terminal_event(resource={'session_id': 'unrelated-session'})),
                              ('pi', self.terminal_event(id=None))]:
            with self.subTest(engine=engine, event=event):
                self.clock.value = 0
                result, _ = self.run_terminal_lifecycle([[event]], engine=engine, timeoutSeconds=6)
                self.assertEqual(result['reason'], 'REPLY_TIMEOUT')
                self.assertNotIn('terminalDiagnostic', result)

    def test_removal_already_present_on_first_poll_is_not_own_cleanup(self):
        result, polls = self.run_terminal_lifecycle([[self.terminal_event()]])
        self.assertEqual(result['reason'], 'NATIVE_TERMINAL_REMOVED')
        self.assertEqual(polls, [0, 2])
        self.assertEqual(result['terminalDiagnostic']['phase'], 'before_cleanup')

    def test_new_terminal_generation_gets_its_own_removal_grace(self):
        first = self.terminal_event(event_id='first-removal', exit_status=1)
        replacement = self.terminal_event('created', event_id='replacement')
        second = self.terminal_event(event_id='second-removal', exit_status=2)
        result, polls = self.run_terminal_lifecycle([[first], [replacement, first], [second, replacement, first]])
        self.assertEqual(polls, [0, 2, 4, 6])
        self.assertEqual(result['reason'], 'NATIVE_TERMINAL_REMOVED')
        self.assertEqual(result['terminalDiagnostic']['exitCode'], 2)

    def test_terminal_diagnostic_keeps_only_explicit_numeric_exit_status(self):
        for value in (None, 0, 1, 137, -9, True, '1 private-output', 1.5, 2**63):
            with self.subTest(value=value):
                self.clock.value = 0
                result, _ = self.run_terminal_lifecycle([[self.terminal_event(exit_status=value)]])
                expected = value if type(value) is int and -(2**31) <= value < 2**31 else None
                self.assertEqual(result['terminalDiagnostic']['exitCode'], expected)
                self.assertNotIn('private-output', json.dumps(result))

    def test_structured_error_keeps_priority_over_terminal_loss(self):
        deleted = self.terminal_event()
        for event_error in (True, False):
            with self.subTest(event_error=event_error):
                self.clock.value = 0
                error = {'type': 'error', 'code': 'native_error', 'status_code': 402, 'message': 'private-output'}
                self.client.session_info = {} if event_error else {'last_task_error': error}
                result, _ = self.run_terminal_lifecycle([[deleted], [error, deleted]] if event_error else [[deleted]])
                self.assertEqual(result['reason'], 'PROVIDER_PAYMENT_REQUIRED')
                self.assertNotIn('private-output', json.dumps(result))

    def test_terminal_loss_does_not_require_successful_session_info_lookup(self):
        request = self.client.request
        def unavailable(method, path, *args, **kwargs):
            if method == 'GET' and path == '/v1/sessions/own-verification-session':
                self.assertEqual(kwargs['timeout_seconds'], 3.0)
                self.assertFalse(kwargs['refresh_auth'])
                raise adapter.PluginError('server_unreachable', 'private-output')
            return request(method, path, *args, **kwargs)
        with patch.object(self.client, 'request', side_effect=unavailable):
            result, polls = self.run_terminal_lifecycle([[self.terminal_event()]])
        self.assertEqual(result['reason'], 'NATIVE_TERMINAL_REMOVED')
        self.assertEqual(polls, [0, 2])
        self.assertEqual(result['cleanup'], 'stopped')

    def test_cleanup_exit_does_not_turn_success_or_timeout_into_early_failure(self):
        request = self.client.request
        def stopping(method, path, payload=None, **kwargs):
            if method == 'POST' and payload.get('type') == 'stop_session':
                self.client.items = [self.terminal_event()]
            return request(method, path, payload, **kwargs)
        for reply in (True, False):
            with self.subTest(reply=reply):
                self.clock.value = 0
                self.client.items = [{'type': 'message', 'role': 'assistant', 'content': [
                    {'type': 'output_text', 'text': adapter.SENTINEL}]}] if reply else []
                with patch.object(self.client, 'request', side_effect=stopping):
                    result = self.plugin(engine='pi', timeoutSeconds=2).verify()
                self.assertEqual(result['ok'], reply)
                self.assertEqual(result['reason'], None if reply else 'REPLY_TIMEOUT')
                self.assertNotIn('terminalDiagnostic', result)

    def test_cleanup_failure_preserves_prior_terminal_loss_evidence(self):
        self.client.stop_errors = [adapter.PluginError('forbidden', 'private-output')]
        result, _ = self.run_terminal_lifecycle([[self.terminal_event(exit_status=1)]])
        self.assertEqual(result['reason'], 'NATIVE_TERMINAL_REMOVED')
        self.assertEqual(result['cleanup'], 'stop_failed')
        self.assertEqual(result['terminalDiagnostic']['exitCode'], 1)

    def test_config_backup_is_private_exact_and_only_when_changed(self):
        original = (self.config_home / "config.yaml").read_bytes()
        plugin = self.plugin()
        with patch.object(adapter.shutil, "which", return_value=None):
            plugin.merge_config("https://server.example")
        self.assertEqual(list(self.config_home.glob(".pi-web-plugin-backup-*.yaml")), [])
        with patch.object(adapter.shutil, "which", return_value=None):
            plugin.merge_config("https://other.example")
            plugin.merge_config("https://other.example")
        backups = list(self.config_home.glob(".pi-web-plugin-backup-*.yaml"))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_bytes(), original)
        self.assertEqual(backups[0].stat().st_mode & 0o777, 0o600)

    def test_managed_server_mismatch_is_rejected_before_auth_and_config(self):
        runtime = self.home / "server-url"
        runtime.write_text("https://deployment.example\n")
        before = (self.config_home / "config.yaml").read_bytes()
        plugin = self.plugin(server="https://other.example", username="user", password="secret")
        with patch.dict(os.environ, {"OG_SERVER_URL_FILE": str(runtime)}), patch.object(plugin, "local_host", return_value={"managerRunning": True}):
            self.assert_code("SERVER_MANAGED_BY_DEPLOYMENT", plugin.connect)
        self.assertEqual(before, (self.config_home / "config.yaml").read_bytes())
        self.assertEqual(self.auth.saved, [])
        self.assertEqual(self.auth.reads, [])
        self.assertEqual(self.client.calls, [])

    def test_managed_active_server_overrides_runtime_hint(self):
        runtime = self.home / "server-url"
        runtime.write_text("https://deployment.example\n")
        status = self.home / "status.json"
        status.write_text(json.dumps({"server": "https://server.example"}))
        plugin = self.plugin(server="https://server.example", username="user", password="secret", allowManagedHost=True)
        host = {**plugin.local_host(), "managerRunning": True}
        with patch.dict(os.environ, {"OG_SERVER_URL": "", "OG_SERVER_URL_FILE": str(runtime), "OG_STATUS_FILE": str(status)}), \
                patch.object(plugin, "local_host", return_value=host), \
                patch.object(plugin, "merge_config") as merge, \
                patch.object(plugin, "sync_codex_catalog"), \
                patch.object(plugin, "configured_codex_models", return_value=None), \
                patch.object(adapter.subprocess, "Popen", side_effect=AssertionError("duplicate host")):
            result = plugin.connect()
        self.assertTrue(result["host"]["connected"])
        self.assertEqual(result["server"], "https://server.example")
        self.assertEqual(len(self.auth.saved), 1)
        merge.assert_called_once_with("https://server.example")

    def test_managed_active_sources_disagree_before_login(self):
        status = self.home / "status.json"
        status.write_text(json.dumps({"server": "https://other.example"}))
        plugin = self.plugin(server="https://server.example", username="user", password="secret")
        with patch.dict(os.environ, {"OG_STATUS_FILE": str(status), "OG_SERVER_URL": "", "OG_SERVER_URL_FILE": ""}), \
                patch.object(plugin, "local_host", return_value={"managerRunning": True}):
            self.assert_code("SERVER_MANAGED_BY_DEPLOYMENT", plugin.connect)
        self.assertEqual(self.auth.saved, [])
        self.assertEqual(self.client.calls, [])

    def test_managed_missing_status_keeps_runtime_hint_guard(self):
        runtime = self.home / "server-url"
        runtime.write_text("https://deployment.example\n")
        plugin = self.plugin(server="https://server.example", username="user", password="secret")
        with patch.dict(os.environ, {"OG_SERVER_URL": "", "OG_SERVER_URL_FILE": str(runtime),
                                          "OG_STATUS_FILE": str(self.home / "missing-status.json")}), \
                patch.object(plugin, "local_host", return_value={"managerRunning": True}):
            self.assert_code("SERVER_MANAGED_BY_DEPLOYMENT", plugin.connect)
        self.assertEqual(self.auth.saved, [])
        self.assertEqual(self.client.calls, [])

    def test_invalid_managed_status_cannot_bypass_server_guard(self):
        status = self.home / "status.json"
        status.write_text(json.dumps({"server": "not-a-url"}))
        plugin = self.plugin(server="https://server.example", username="user", password="secret")
        with patch.dict(os.environ, {"OG_STATUS_FILE": str(status), "OG_SERVER_URL": "", "OG_SERVER_URL_FILE": ""}), \
                patch.object(plugin, "local_host", return_value={"managerRunning": True}):
            self.assert_code("SERVER_MANAGED_BY_DEPLOYMENT", plugin.connect)
        self.assertEqual(self.auth.saved, [])
        self.assertEqual(self.client.calls, [])

    def test_status_server_mismatch_is_also_rejected_before_auth(self):
        status = self.home / "status.json"
        status.write_text(json.dumps({"server": "https://deployment.example"}))
        plugin = self.plugin(server="https://other.example")
        with patch.dict(os.environ, {"OG_STATUS_FILE": str(status), "OG_SERVER_URL": "", "OG_SERVER_URL_FILE": ""}), patch.object(plugin, "local_host", return_value={"managerRunning": True}):
            self.assert_code("SERVER_MANAGED_BY_DEPLOYMENT", plugin.connect)
        self.assertEqual(self.auth.reads, [])

    def test_account_host_conflict_returns_reset_action_without_waiting(self):
        plugin = self.plugin()
        host = {"id": "this-machine", "name": "original host", "managerRunning": True,
                "managed": True, "manager": "kit", "state": "needs-reset-id", "connected": False}
        self.client.offline = True
        with patch.object(plugin, "local_host", return_value=host), patch.object(plugin, "merge_config"):
            self.assert_code("NEEDS_RESET_ID", plugin.connect)
        self.assertEqual(self.clock.value, 0)
        self.assertFalse(any("reset-id" in path for _, path, _, _ in self.client.calls))

    def test_kit_is_reused_without_subprocess(self):
        plugin = self.plugin(allowManagedHost=True)
        with patch.object(plugin, "local_host", return_value={"managerRunning": True}), patch.object(adapter.subprocess, "Popen") as popen:
            self.assertEqual(plugin.ensure_host("https://server.example"), "kit")
        popen.assert_not_called()

    def test_verify_requires_actual_assistant_reply_and_stops_own_session(self):
        result = self.plugin(engine="codex", model="real-model").verify()
        self.assertTrue(result["ok"])
        self.assertEqual(result["reply"], adapter.SENTINEL)
        self.assertEqual(result["url"], "https://server.example/c/own-verification-session")
        create = next(payload for method, path, payload, _ in self.client.calls if path == "/v1/sessions" and method == "POST")
        self.assertEqual(create["model_override"], "real-model")
        self.assertEqual(create["harness_override"], "codex-native")
        self.assertNotIn("initial_items", create)
        messages = [payload for method, path, payload, _ in self.client.calls
                    if method == "POST" and path.endswith("/events") and payload.get("type") == "message"]
        self.assertEqual(messages, [{"type": "message", "data": {"role": "user", "content": [
            {"type": "input_text", "text": adapter.PROBE_PROMPT}]}}])
        stopped = [path for method, path, payload, _ in self.client.calls if method == "POST" and payload.get("type") == "stop_session"]
        self.assertEqual(stopped, ["/v1/sessions/own-verification-session/events"])
        self.assertEqual(self.client.cleanup_options, {"timeout_seconds": 15.0, "refresh_auth": False})

    def test_transient_stop_error_retries_with_refreshed_auth(self):
        self.client.stop_errors = [adapter.PluginError("server_unreachable", "temporary disconnect")]
        result = self.plugin(engine="codex", model="real-model").verify()
        self.assertTrue(result["ok"])
        self.assertEqual(result["cleanup"], "stopped")
        self.assertEqual(self.client.stop_attempts, [
            {"timeout_seconds": 15.0, "refresh_auth": False},
            {"timeout_seconds": 15.0, "refresh_auth": True},
        ])

    def test_persistent_stop_error_keeps_verification_incomplete(self):
        self.client.stop_errors = [adapter.PluginError("server_unreachable", "temporary disconnect"),
                                   adapter.PluginError("server_unreachable", "temporary disconnect")]
        result = self.plugin(engine="codex", model="real-model").verify()
        self.assertEqual(result["cleanup"], "stop_failed")
        self.assertEqual(len(self.client.stop_attempts), 2)

    def test_permanent_stop_error_is_not_retried(self):
        self.client.stop_errors = [adapter.PluginError("forbidden", "not allowed")]
        result = self.plugin(engine="codex", model="real-model").verify()
        self.assertEqual(result["cleanup"], "stop_failed")
        self.assertEqual(len(self.client.stop_attempts), 1)

    def test_provider_payment_error_is_reported_without_waiting_for_reply_timeout(self):
        self.client.items = []
        self.client.session_info = {"status": "failed", "last_task_error": {
            "code": "codex_turn_error",
            "message": "unexpected status 402 Payment Required: upstream billing failure secret-token"}}
        result = self.plugin(engine="codex").verify()
        self.assertFalse(result["ok"])
        self.assertEqual(result["reason"], "PROVIDER_PAYMENT_REQUIRED")
        self.assertEqual(result["cleanup"], "stopped")
        self.assertLess(self.clock.value, 120)
        self.assertNotIn("secret-token", json.dumps(result))

    def test_other_failed_session_task_returns_safe_error_code(self):
        self.client.items = []
        self.client.session_info = {"status": "failed", "last_task_error": {
            "code": "codex_turn_error", "message": "private upstream detail"}}
        result = self.plugin(engine="codex").verify()
        self.assertFalse(result["ok"])
        self.assertEqual(result["reason"], "SESSION_TASK_FAILED")
        self.assertNotIn("private upstream detail", json.dumps(result))

    def test_provider_failures_are_classified_on_both_native_error_paths(self):
        cases = [
            ({'code': 'native_error', 'message': 'API Error: 402 private-provider-secret'}, 'PROVIDER_PAYMENT_REQUIRED'),
            ({'code': 'native_error', 'message': "You've hit your usage limit. private-provider-secret"}, 'PROVIDER_USAGE_LIMIT_REACHED'),
            ({'code': 'RuntimeError', 'message': 'Pi model error: 429: usage limit reached private-provider-secret'}, 'PROVIDER_USAGE_LIMIT_REACHED'),
            ({'code': 'RuntimeError', 'message': 'HTTP 429 Too Many Requests private-provider-secret'}, 'PROVIDER_RATE_LIMITED'),
            ({'code': 'native_error', 'message': 'Upstream failure', 'details': {'error': {'code': 'insufficient_quota'}}}, 'PROVIDER_USAGE_LIMIT_REACHED'),
            ({'code': 'native_error', 'status_code': 402}, 'PROVIDER_PAYMENT_REQUIRED'),
            ({'code': 'native_error', 'status_code': 429}, 'PROVIDER_RATE_LIMITED'),
        ]
        for error, expected in cases:
            for event in [False, True]:
                with self.subTest(expected=expected, event=event):
                    self.client.items = [dict(error, type='error')] if event else []
                    self.client.session_info = {} if event else {'status': 'failed', 'last_task_error': error}
                    result = self.plugin(engine='pi').verify()
                    self.assertEqual(result['reason'], expected)
                    self.assertFalse(result['ok'])
                    self.assertEqual(result['cleanup'], 'stopped')
                    self.assertNotIn('private-provider-secret', json.dumps(result))

    def test_provider_classifier_does_not_treat_unrelated_numbers_as_http_status(self):
        for message in ['Request 402 failed', 'Turn 429 failed', 'billing setting exists', 'try again later', 'context limit reached']:
            with self.subTest(message=message):
                self.assertEqual(adapter.Plugin.session_failure_reason({'last_task_error': {'message': message}}), 'SESSION_TASK_FAILED')

    def test_verify_records_resolved_model_without_changing_default_selection(self):
        self.client.session_info = {'llm_model': 'omnigent/provider/actual-model'}
        result = self.plugin(engine='pi').verify()
        self.assertEqual(result['model'], 'omnigent/provider/actual-model')
        self.assertEqual(result['resolvedModel'], 'omnigent/provider/actual-model')
        create = next(payload for method, path, payload, _ in self.client.calls if path == '/v1/sessions' and method == 'POST')
        self.assertNotIn('model_override', create)

    def test_resolved_model_keeps_requested_alias_and_rejects_unsafe_values(self):
        self.client.session_info = {'llm_model': 'provider/actual-model'}
        result = self.plugin(engine='pi', model='real-model').verify()
        self.assertEqual(result['model'], 'real-model')
        self.assertEqual(result['resolvedModel'], 'provider/actual-model')
        self.client.session_info = {'llm_model': 'https://private.example/?token=private-provider-secret'}
        result = self.plugin(engine='pi').verify()
        self.assertIsNone(result['resolvedModel'])
        self.assertNotIn('private-provider-secret', json.dumps(result))

    def test_resolved_model_lookup_failure_does_not_skip_cleanup(self):
        request = self.client.request
        def flaky(method, path, *args, **kwargs):
            if method == 'GET' and path == '/v1/sessions/own-verification-session':
                raise adapter.PluginError('server_unreachable', 'private-provider-secret')
            return request(method, path, *args, **kwargs)
        with patch.object(self.client, 'request', side_effect=flaky):
            result = self.plugin(engine='pi').verify()
        self.assertTrue(result['ok'])
        self.assertIsNone(result['resolvedModel'])
        self.assertEqual(result['cleanup'], 'stopped')

    def test_user_echo_and_unrelated_text_do_not_pass_verification(self):
        self.client.items = [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": adapter.SENTINEL}]},
                             {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "private reply containing a secret"}]}]
        result = self.plugin(engine="pi", timeoutSeconds=1).verify()
        self.assertFalse(result["ok"])
        self.assertIsNone(result["reply"])
        self.assertNotIn("private reply", json.dumps(result))
        self.assertEqual(result["cleanup"], "stopped")

    def test_poll_failure_still_stops_verification_session(self):
        self.client.poll_error = adapter.PluginError("server_unreachable", "connection failed")
        result = self.plugin(engine="claude").verify()
        self.assertFalse(result["ok"])
        self.assertEqual(result["reason"], "SERVER_UNREACHABLE")
        self.assertEqual(result["cleanup"], "stopped")

    def test_invalid_model_never_creates_session(self):
        self.assert_code("INVALID_MODEL", lambda: self.plugin(engine="codex", model="invented-model").verify())
        self.assertFalse(any(method == "POST" for method, _, _, _ in self.client.calls))

    def test_catalog_delay_consumes_verify_budget_before_session_creation(self):
        plugin = self.plugin(engine="codex", timeoutSeconds=1)
        catalog = plugin.catalog

        def delayed_catalog(**kwargs):
            self.clock.sleep(2)
            return catalog(**kwargs)

        with patch.object(plugin, "catalog", side_effect=delayed_catalog):
            self.assert_code("VERIFY_TIMEOUT", plugin.verify)
        self.assertFalse(any(method == "POST" for method, _, _, _ in self.client.calls))

    def test_official_store_is_called_inside_sdk_token_lock(self):
        events = []

        @contextlib.contextmanager
        def lock():
            events.append("locked")
            yield
            events.append("unlocked")

        import omnigent.cli_auth
        with patch.object(omnigent.cli_auth, "_token_file_lock", lock), patch.object(omnigent.cli_auth, "store_token", side_effect=lambda *args, **kwargs: events.append(("stored", args, kwargs))):
            adapter.OfficialAuth.save("https://server.example", {"token": "token", "user": {"id": "user"}, "expires_in": 60, "refresh_token": "refresh"})
        self.assertEqual(events[0], "locked")
        self.assertEqual(events[1][0], "stored")
        self.assertEqual(events[1][2], {"refresh_token": "refresh"})
        self.assertEqual(events[-1], "unlocked")

    def test_official_clear_preserves_other_server_login_and_uses_lock(self):
        import omnigent.cli_auth

        events = []
        tokens = {"https://server.example": {"token": "remove"}, "https://other.example": {"token": "keep"}}
        path = self.config_home / "auth_tokens.json"
        path.write_text(json.dumps(tokens))

        @contextlib.contextmanager
        def lock():
            events.append("locked")
            yield
            events.append("unlocked")

        with patch.object(omnigent.cli_auth, "_token_file_lock", lock):
            adapter.OfficialAuth.clear("https://server.example")
        self.assertEqual(json.loads(path.read_text()), {"https://other.example": {"token": "keep"}})
        self.assertEqual(events, ["locked", "unlocked"])
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    def test_disconnect_refuses_a_process_record_for_another_server(self):
        plugin = self.plugin()
        plugin.state_dir.mkdir(parents=True)
        adapter.atomic_json(plugin.state_dir / "host-process.json", {"pid": os.getpid(), "server": "https://other.example"})
        with patch.object(plugin, "process_matches", return_value=True), patch.object(plugin, "local_host", return_value={"id": "this-machine", "managerRunning": False}):
            self.assert_code("HOST_PROCESS_MISMATCH", plugin.disconnect)
        self.assertEqual(self.auth.cleared, [])
        self.assertEqual(self.client.calls, [])

    def real_time_plugin(self, **request):
        # The fake clock would count the wait out before a real process could act on its signal.
        return adapter.Plugin({"configHome": str(self.config_home), "workspace": str(self.home), **request},
                              auth=self.auth, client_factory=lambda *args: self.client,
                              sleeper=lambda seconds: time.sleep(0.02), clock=time.monotonic)

    def test_stop_host_ends_only_the_proven_plugin_host_and_keeps_login_and_receipts(self):
        plugin = self.real_time_plugin(allowManagedHost=True, omnigentBin=sys.executable, timeoutSeconds=30)
        child = self.managed_process(plugin)
        before = (self.config_home / "config.yaml").read_bytes()
        receipt = (plugin.state_dir / "host-process.json").read_bytes()
        result = plugin.stop_host()
        self.assertEqual(result, {"stopped": True, "reason": "terminated"})
        self.assertEqual(child.wait(timeout=5), -signal.SIGTERM)
        self.assertEqual(self.auth.cleared, [], "stopping the host is not a sign-out")
        self.assertEqual(self.client.calls, [])
        self.assertEqual(before, (self.config_home / "config.yaml").read_bytes())
        self.assertEqual(receipt, (plugin.state_dir / "host-process.json").read_bytes())

    def test_stop_host_without_a_receipt_or_with_a_departed_host_does_nothing(self):
        plugin = self.plugin(allowManagedHost=True, omnigentBin=sys.executable)
        with patch.object(adapter.os, "kill", side_effect=AssertionError("nothing to signal")):
            self.assertEqual(plugin.stop_host(), {"stopped": False, "reason": "no-managed-host"})
            plugin.state_dir.mkdir(parents=True, exist_ok=True)
            adapter.atomic_json(plugin.state_dir / "host-process.json", {"pid": 2 ** 22 + 12345, "server": "https://server.example"})
            self.assertEqual(plugin.stop_host(), {"stopped": False, "reason": "not-running"})

    def test_stop_host_never_signals_an_unproven_process_or_a_deployment_supervisor(self):
        plugin = self.plugin(allowManagedHost=True, omnigentBin=sys.executable)
        plugin.state_dir.mkdir(parents=True)
        adapter.atomic_json(plugin.state_dir / "host-process.json", {"pid": os.getpid(), "server": "https://server.example"})
        with patch.object(adapter.os, "kill", side_effect=AssertionError("must not signal")):
            self.assert_code("HOST_PROCESS_MISMATCH", plugin.stop_host)
            with patch.object(plugin, "local_host", return_value={"id": "this-machine", "managerRunning": True}):
                self.assertEqual(plugin.stop_host(), {"stopped": False, "reason": "kit-managed"})
        child = self.managed_process(plugin, OMNIGENT_CONFIG_HOME=str(self.home / "other-installation"))
        with patch.object(adapter.os, "kill", side_effect=AssertionError("another installation's host is not ours")):
            self.assert_code("HOST_PROCESS_MISMATCH", plugin.stop_host)
        self.assertIsNone(child.poll())

    def test_stop_host_ignores_a_receipt_proven_stale_by_a_restart_without_signaling_the_new_owner_of_the_pid(self):
        plugin = self.plugin(allowManagedHost=True, omnigentBin=sys.executable)
        plugin.state_dir.mkdir(parents=True)
        adapter.atomic_json(plugin.state_dir / "host-process.json", {
            "pid": os.getpid(), "server": "https://server.example",
            "processStart": "1", "bootId": "00000000-0000-0000-0000-000000000000"})
        with patch.object(adapter.os, "kill", side_effect=AssertionError("must not signal the unrelated process")):
            self.assertEqual(plugin.stop_host(), {"stopped": False, "reason": "stale-record"})

    def test_stop_host_reports_a_host_that_does_not_leave_and_never_escalates(self):
        plugin = self.plugin(allowManagedHost=True, omnigentBin=sys.executable)
        child = self.managed_process(plugin)
        with patch.object(adapter.os, "kill") as kill:
            self.assert_code("HOST_STOP_TIMEOUT", plugin.stop_host)
        kill.assert_called_once_with(child.pid, signal.SIGTERM)
        self.assertIsNone(child.poll())
        self.assertGreaterEqual(self.clock.value, 60)

    def test_stop_host_takes_the_launch_lock_so_it_cannot_race_a_host_start(self):
        plugin = self.real_time_plugin(allowManagedHost=True, omnigentBin=sys.executable, timeoutSeconds=30)
        self.managed_process(plugin)
        with patch.object(adapter.fcntl, "flock", wraps=adapter.fcntl.flock) as flock:
            plugin.stop_host()
        self.assertEqual([call.args[1] for call in flock.call_args_list][:1], [adapter.fcntl.LOCK_EX])

    def test_process_gone_counts_exited_and_zombie_processes_but_not_live_ones(self):
        self.assertTrue(adapter.Plugin.process_gone(2 ** 22 + 54321))
        self.assertFalse(adapter.Plugin.process_gone(os.getpid()))
        child = subprocess.Popen([sys.executable, "-c", "pass"])
        self.addCleanup(child.wait)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            text = Path(f"/proc/{child.pid}/stat").read_text()
            if text[text.rfind(")") + 2:].split()[0] == "Z":
                break
            time.sleep(0.02)
        self.assertTrue(adapter.Plugin.process_gone(child.pid), "a dead process that is not yet reaped is gone")

    @staticmethod
    def stat_line(pid, comm, state):
        # /proc/<pid>/stat: pid (comm) state ppid pgrp session tty tpgid flags ... starttime is the 20th field after comm.
        return f"{pid} ({comm}) {state} 1 {pid} {pid} 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 5555 1048576 200 18446744073709551615 1 1 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0\n"

    def test_process_state_is_the_letter_after_the_last_parenthesis_whatever_the_command_is_called(self):
        def fake_path(text):
            class FakePath:
                def __init__(self, *parts):
                    pass

                def read_text(self, *args, **kwargs):
                    if text is None:
                        raise FileNotFoundError("no such process")
                    return text
            return FakePath
        for state in "RSDTIZX":
            with self.subTest(state=state), patch.object(adapter, "Path", fake_path(self.stat_line(77, "node", state))):
                self.assertEqual(adapter.Plugin.process_state(77), state)
                self.assertEqual(adapter.Plugin.process_zombie(77), state in "ZX")
        # The command name may hold spaces and parentheses, even something that looks like the rest of the line.
        for comm in ("a b", "a) Z (b", "x)", "(", ") S 1 1 1 0"):
            with self.subTest(comm=comm), patch.object(adapter, "Path", fake_path(self.stat_line(77, comm, "Z"))):
                self.assertEqual(adapter.Plugin.process_state(77), "Z")
                self.assertTrue(adapter.Plugin.process_zombie(77))
        # Whatever cannot be read is not a zombie (and not a state): the callers go on to their own checks.
        for text in (None, "", "77 (node)", "no parenthesis at all"):
            with self.subTest(text=text), patch.object(adapter, "Path", fake_path(text)):
                self.assertIsNone(adapter.Plugin.process_state(77))
                self.assertFalse(adapter.Plugin.process_zombie(77))
        self.assertIsNone(adapter.Plugin.process_state(2 ** 22 + 54321))
        self.assertFalse(adapter.Plugin.process_zombie(2 ** 22 + 54321))
        if Path("/proc/self/stat").exists():
            self.assertIn(adapter.Plugin.process_state(os.getpid()), ("R", "S"))
            self.assertFalse(adapter.Plugin.process_zombie(os.getpid()))

    def wait_for_zombie(self, pid):
        # Nothing may collect the child here: no poll(), no wait(), until the test is over.
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if adapter.Plugin.process_state(pid) == "Z":
                return
            time.sleep(0.02)
        self.fail(f"pid {pid} did not become a zombie")

    def test_a_host_that_was_killed_and_not_yet_collected_is_not_running_and_a_new_one_starts(self):
        # A killed host stays listed as a zombie until its parent collects it, for ever when the parent never does
        # (a container whose first process is not an init). Its empty command line used to read as a process that
        # could not be confirmed: HOST_PROCESS_MISMATCH from every start, stop and disconnect.
        plugin = self.real_time_plugin(allowManagedHost=True, omnigentBin=sys.executable, timeoutSeconds=30)
        child = self.managed_process(plugin)
        self.assertEqual(plugin.managed_host_pid("https://server.example"), child.pid, "control: a running host is found")
        os.kill(child.pid, signal.SIGKILL)
        self.wait_for_zombie(child.pid)
        self.assertIsNone(plugin.managed_host_pid("https://server.example"))
        with patch.object(adapter.os, "kill", side_effect=AssertionError("nothing to signal")):
            self.assertEqual(plugin.stop_host(), {"stopped": False, "reason": "not-running"})
        with patch.object(adapter.subprocess, "Popen", return_value=types.SimpleNamespace(pid=os.getpid())) as popen:
            self.assertEqual(plugin.ensure_host("https://server.example"), "plugin")
        popen.assert_called_once()
        self.assertEqual(json.loads((plugin.state_dir / "host-process.json").read_text())["pid"], os.getpid(), "the receipt names the new host")
        self.assertEqual(adapter.Plugin.process_state(child.pid), "Z", "the dead host was never touched, and nothing collected it")

    def test_only_a_dead_host_is_let_go_a_live_process_that_is_not_the_host_is_still_a_mismatch(self):
        plugin = self.real_time_plugin(allowManagedHost=True, omnigentBin=sys.executable, timeoutSeconds=30)
        child = self.managed_process(plugin, OMNIGENT_CONFIG_HOME=str(self.home / "other-installation"))
        self.assertIsNone(child.poll())
        self.assert_code("HOST_PROCESS_MISMATCH", lambda: plugin.managed_host_pid("https://server.example"))
        plugin.state_dir.mkdir(parents=True, exist_ok=True)
        adapter.atomic_json(plugin.state_dir / "host-process.json", {"pid": os.getpid(), "server": "https://server.example"})
        self.assert_code("HOST_PROCESS_MISMATCH", lambda: plugin.managed_host_pid("https://server.example"))

    # ---- without /proc (macOS): the same questions, answered by `ps` ----

    START = "Fri Dec 18 10:00:00 2026"
    MAC_SERVER = "https://server.example"
    MAC_HOST = "/Users/me/.pi/state/uv/tools/omnigent/bin/python -I -B /Users/me/.pi/state/uv/tools/omnigent/bin/omnigent host --server https://server.example --non-interactive --no-open"

    @staticmethod
    def ps_row(command, state="S", uid=None, start="Fri Dec 18 10:00:00 2026"):
        # What `ps -ww -o stat= -o uid= -o lstart= -o command= -p PID` prints: the columns are padded to a fixed width.
        return f"{state:<8}{os.getuid() if uid is None else uid:>6} {start} {command}\n"

    class PsWorld:
        """The processes of a Mac as `ps` and kill(2) show them: a row per pid, a parent per pid, and what a signal does."""

        def __init__(self, rows=None, parents=None):
            self.rows, self.parents = dict(rows or {}), dict(parents or {})
            self.calls, self.signals = [], []
            self.fail = None          # an exception ps itself dies of
            self.stubborn = False     # a host that does not leave when asked
            self.foreign = set()      # pids kill(pid, 0) answers EPERM for

        def run(self, command, **kwargs):
            self.calls.append((list(command), kwargs))
            if self.fail:
                raise self.fail
            assert command[0] == "ps", command
            if "-p" in command:
                row = self.rows.get(int(command[command.index("-p") + 1]))
                return types.SimpleNamespace(returncode=0 if row else 1, stdout=row or "", stderr="")
            assert command[1:] == ["-ax", "-o", "pid=", "-o", "ppid="], command
            return types.SimpleNamespace(returncode=0, stdout="".join(f"{pid:>6}{parent:>6}\n" for pid, parent in self.parents.items()), stderr="")

        def kill(self, pid, sig):
            self.signals.append((pid, sig))
            if pid in self.foreign:
                raise PermissionError()
            if pid not in self.rows:
                raise ProcessLookupError()
            if sig == signal.SIGTERM and not self.stubborn:
                self.rows.pop(pid)

    def mac(self, rows=None, parents=None):
        world = self.PsWorld(rows, parents)
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.object(adapter.Plugin, "has_proc", return_value=False))
        stack.enter_context(patch.object(adapter.subprocess, "run", side_effect=world.run))
        stack.enter_context(patch.object(adapter.os, "kill", side_effect=world.kill))
        return world

    def mac_plugin(self, receipt=None, **request):
        plugin = self.plugin(allowManagedHost=True, omnigentBin=sys.executable, **request)
        plugin.state_dir.mkdir(parents=True, exist_ok=True)
        if receipt is not None:
            adapter.atomic_json(plugin.state_dir / "host-process.json", {"server": self.MAC_SERVER, **receipt})
        return plugin

    def test_without_proc_ps_answers_state_owner_start_and_the_whole_command_line(self):
        world = self.mac({4242: self.ps_row(self.MAC_HOST, state="S+"), 4243: self.ps_row("(python3.12)", state="Z"),
                          4244: self.ps_row("/bin/sleep 5", start="Fri Dec  4 07:05:09 2026"),
                          4245: self.ps_row("", state="Ss")})
        self.assertEqual(adapter.Plugin.ps_info(4242), {"state": "S", "uid": os.getuid(), "start": self.START, "command": self.MAC_HOST})
        command, kwargs = world.calls[0]
        self.assertEqual(command, ["ps", "-ww", "-o", "stat=", "-o", "uid=", "-o", "lstart=", "-o", "command=", "-p", "4242"])
        self.assertEqual((kwargs["env"]["TZ"], kwargs["env"]["LC_ALL"]), ("UTC", "C"), "one process always prints the same start text")
        self.assertGreater(kwargs["timeout"], 0)
        self.assertEqual(adapter.Plugin.ps_info(4243)["state"], "Z")
        # ps pads a day of one digit with a space; the text kept is the same whichever way it was padded.
        self.assertEqual(adapter.Plugin.ps_info(4244)["start"], "Fri Dec 4 07:05:09 2026")
        self.assertEqual(adapter.Plugin.ps_info(4245)["command"], "")
        self.assertEqual(adapter.Plugin.ps_info(999), {}, "no such process")

    def test_without_proc_what_ps_cannot_say_is_not_taken_for_an_answer(self):
        world = self.mac({1: "S 501 not a date at all /bin/x\n", 2: "S abc Fri Dec 18 10:00:00 2026 /bin/x\n", 3: "77 501 Fri Dec 18 10:00:00 2026 /bin/x\n",
                          4: "S 501 Fri Dec 18 10:00:00 /bin/x\n", 5: "\n"})
        for pid in (1, 2, 3, 4, 5):
            with self.subTest(pid=pid):
                self.assertIsNone(adapter.Plugin.ps_info(pid))
        for error in (FileNotFoundError("no ps"), subprocess.TimeoutExpired("ps", 10), PermissionError("sandbox")):
            with self.subTest(error=type(error).__name__):
                world.fail = error
                self.assertIsNone(adapter.Plugin.ps_info(4242))
                self.assertIsNone(adapter.Plugin.process_state(4242))
                self.assertFalse(adapter.Plugin.process_gone(4242), "a process ps cannot be asked about is not called gone")
                self.assertEqual(adapter.Plugin.process_identity(4242), {})
                self.assertFalse(adapter.Plugin.process_matches(4242, "omnigent"))

    def test_without_proc_state_gone_and_identity_come_from_ps(self):
        self.mac({10: self.ps_row(self.MAC_HOST), 11: self.ps_row("(omnigent)", state="Z"), 12: self.ps_row("x", state="X"), 13: self.ps_row("x", state="R+")})
        for pid, state in ((10, "S"), (11, "Z"), (12, "X"), (13, "R")):
            with self.subTest(pid=pid):
                self.assertEqual(adapter.Plugin.process_state(pid), state)
                self.assertEqual(adapter.Plugin.process_gone(pid), state in "ZX")
                self.assertEqual(adapter.Plugin.process_zombie(pid), state in "ZX")
        self.assertTrue(adapter.Plugin.process_gone(99), "no such process")
        self.assertIsNone(adapter.Plugin.process_state(99))
        # The incarnation of a pid is its start time as text, and no boot id: macOS has no boot id to read.
        self.assertEqual(adapter.Plugin.process_identity(10), {"processStart": self.START})
        self.assertEqual(adapter.Plugin.process_identity(99), {})
        self.assertTrue(adapter.Plugin.process_matches(10, "omnigent"))
        self.assertFalse(adapter.Plugin.process_matches(13, "omnigent"))
        self.assertFalse(adapter.Plugin.process_matches(99, "omnigent"))
        self.assertFalse(adapter.Plugin.process_matches(1, "omnigent"))

    def test_without_proc_a_receipt_is_stale_only_when_the_pid_now_starts_at_another_time(self):
        self.mac({4242: self.ps_row("/usr/bin/vim notes.txt", start="Sat Dec 19 08:00:00 2026")})
        plugin = self.plugin()
        stale = {"pid": 4242, "server": self.MAC_SERVER, "processStart": self.START}
        self.assertTrue(plugin.proven_stale_process(stale), "another start time: another process under the same pid")
        self.assertFalse(plugin.proven_stale_process({**stale, "processStart": "Sat Dec 19 08:00:00 2026"}), "the same process")
        self.assertFalse(plugin.proven_stale_process({"pid": 4242, "server": self.MAC_SERVER}), "no start recorded: nothing is proven")
        self.assertFalse(plugin.proven_stale_process({**stale, "processStart": "yesterday"}))
        self.assertFalse(plugin.proven_stale_process({**stale, "processStart": "12345"}), "a start tick is a Linux receipt; it is not compared with a date")
        self.assertFalse(plugin.proven_stale_process({**stale, "bootId": "00000000-0000-4000-8000-000000000001"}), "a receipt with a boot id is not one written without /proc")
        self.assertFalse(plugin.proven_stale_process({**stale, "pid": 999}), "no process at all under the pid: the receipt is not stale, nothing holds it")
        with patch.object(adapter.Plugin, "ps_info", return_value=None):
            self.assertFalse(plugin.proven_stale_process(stale), "ps could not be asked: not proven")

    def test_with_proc_a_start_text_receipt_is_never_judged_by_the_start_text_rule(self):
        # The rule exists for systems without /proc only: on Linux the kernel start tick and the boot id decide.
        plugin = self.plugin()
        with patch.object(adapter.Plugin, "ps_info", side_effect=AssertionError("not asked where /proc exists")):
            self.assertFalse(plugin.proven_stale_process({"pid": os.getpid(), "server": self.MAC_SERVER, "processStart": "Thu Jan 1 00:00:00 1970"}))

    def test_without_proc_stop_host_ends_the_host_it_can_prove_and_only_that(self):
        world = self.mac({4242: self.ps_row(self.MAC_HOST)}, {os.getpid(): 5000, 5000: 1})
        plugin = self.mac_plugin({"pid": 4242, "processStart": self.START}, timeoutSeconds=30)
        before = (plugin.state_dir / "host-process.json").read_bytes()
        self.assertEqual(plugin.stop_host(), {"stopped": True, "reason": "terminated"})
        self.assertEqual(world.signals, [(4242, 0), (4242, signal.SIGTERM)], "looked at with signal 0, asked to leave once, never killed")
        self.assertEqual(self.auth.cleared, [], "stopping the host is not a sign-out")
        self.assertEqual(before, (plugin.state_dir / "host-process.json").read_bytes(), "the receipt stays")

    def test_without_proc_stop_host_reports_a_host_that_does_not_leave_and_never_escalates(self):
        world = self.mac({4242: self.ps_row(self.MAC_HOST)}, {os.getpid(): 1})
        world.stubborn = True
        plugin = self.mac_plugin({"pid": 4242, "processStart": self.START})
        self.assert_code("HOST_STOP_TIMEOUT", plugin.stop_host)
        self.assertEqual([item for item in world.signals if item[1] != 0], [(4242, signal.SIGTERM)])
        self.assertGreaterEqual(self.clock.value, 60)

    def test_without_proc_stop_host_does_nothing_for_a_host_that_is_gone_or_only_waiting_to_be_collected(self):
        world = self.mac({4243: self.ps_row("(python3.12)", state="Z")})
        plugin = self.mac_plugin({"pid": 4242, "processStart": self.START})
        self.assertEqual(plugin.stop_host(), {"stopped": False, "reason": "not-running"}, "nothing holds the pid")
        adapter.atomic_json(plugin.state_dir / "host-process.json", {"pid": 4243, "server": self.MAC_SERVER, "processStart": self.START})
        self.assertEqual(plugin.stop_host(), {"stopped": False, "reason": "not-running"}, "a zombie runs nothing")
        self.assertEqual([item for item in world.signals if item[1] != 0], [])
        os.unlink(plugin.state_dir / "host-process.json")
        self.assertEqual(plugin.stop_host(), {"stopped": False, "reason": "no-managed-host"})

    def test_without_proc_stop_host_never_signals_what_it_cannot_prove_to_be_the_host(self):
        other = self.MAC_HOST.replace("https://server.example", "https://other.example")
        cases = {
            "not a host at all": ({4242: self.ps_row("/usr/bin/vim notes.txt")}, {"processStart": self.START}),
            "a host of another server": ({4242: self.ps_row(other)}, {"processStart": self.START}),
            "another user's process": ({4242: self.ps_row(self.MAC_HOST, uid=os.getuid() + 1)}, {"processStart": self.START}),
            "another start time: the receipt is stale": ({4242: self.ps_row(self.MAC_HOST, start="Sat Dec 19 08:00:00 2026")}, {"processStart": self.START}),
            "a receipt without a start": ({4242: self.ps_row(self.MAC_HOST)}, {}),
            "a receipt with a boot id": ({4242: self.ps_row(self.MAC_HOST)}, {"processStart": self.START, "bootId": "00000000-0000-4000-8000-000000000001"}),
            "the word omnigent only in an argument": ({4242: self.ps_row("/usr/bin/vim omnigent host --server https://server.example.txt")}, {"processStart": self.START}),
        }
        for name, (rows, receipt) in cases.items():
            with self.subTest(name):
                world = self.mac(rows, {os.getpid(): 1})
                plugin = self.mac_plugin({"pid": 4242, **receipt})
                if name.startswith("another start time"):
                    # the start differs, so the receipt names a process that is gone: the pid is not signaled, and it is said so
                    self.assertEqual(plugin.stop_host(), {"stopped": False, "reason": "stale-record"})
                else:
                    self.assert_code("HOST_PROCESS_MISMATCH", plugin.stop_host)
                self.assertEqual([item for item in world.signals if item[1] != 0], [], "nothing was signaled")

    def test_without_proc_stop_host_fails_closed_when_ps_or_the_process_cannot_be_read(self):
        world = self.mac({4242: self.ps_row(self.MAC_HOST)}, {os.getpid(): 1})
        plugin = self.mac_plugin({"pid": 4242, "processStart": self.START})
        world.fail = subprocess.TimeoutExpired("ps", 10)
        self.assert_code("HOST_PROCESS_MISMATCH", plugin.stop_host)
        world.fail = None
        world.foreign.add(4242)  # kill(pid, 0): it exists, under another user
        self.assert_code("HOST_PROCESS_MISMATCH", plugin.stop_host)
        self.assertEqual([item for item in world.signals if item[1] != 0], [])

    def test_a_command_inside_a_conversation_of_the_host_it_would_stop_is_refused_before_anything_is_signaled(self):
        # python adapter -> pi-omnigent (node) -> a conversation's shell -> a runner -> the host.
        mine = os.getpid()
        world = self.mac({4242: self.ps_row(self.MAC_HOST)}, {mine: 6001, 6001: 6000, 6000: 5000, 5000: 4242, 4242: 1})
        plugin = self.mac_plugin({"pid": 4242, "processStart": self.START})
        with self.assertRaises(adapter.PluginError) as caught:
            plugin.stop_host()
        self.assertEqual(caught.exception.code, "HOST_RUNS_THIS_COMMAND")
        self.assertEqual([item for item in world.signals if item[1] != 0], [], "the host was not asked to leave")
        self.assertIn(4242, world.rows)
        # From an ordinary terminal, the same host is stopped.
        world.parents = {mine: 6001, 6001: 6000, 6000: 1}
        self.assertEqual(plugin.stop_host(), {"stopped": True, "reason": "terminated"})

    def test_runs_below_follows_the_parent_chain_and_a_chain_that_breaks_off_leads_nowhere(self):
        mine = os.getpid()
        self.mac(parents={mine: 30, 30: 20, 20: 10, 10: 1, 77: 78, 78: 77})
        for ancestor, expected in ((30, True), (20, True), (10, True), (1, False), (99, False)):
            with self.subTest(ancestor=ancestor):
                self.assertEqual(adapter.Plugin.runs_below(ancestor), expected)
        self.assertFalse(adapter.Plugin.runs_below(9, pid=77), "a loop in the table ends the walk")
        self.assertTrue(adapter.Plugin.runs_below(10, pid=30))
        self.assertFalse(adapter.Plugin.runs_below(30, pid=10), "a process is not below its own child")

    def test_runs_below_without_a_readable_chain_does_not_claim_anything(self):
        world = self.mac(parents={os.getpid(): 30})
        self.assertFalse(adapter.Plugin.runs_below(40), "the chain stops at a process the table does not know")
        world.fail = FileNotFoundError("no ps")
        self.assertFalse(adapter.Plugin.runs_below(30))

    def test_with_proc_the_parent_chain_is_read_from_proc_stat(self):
        def fake_path(chain):
            class FakePath:
                def __init__(self, text):
                    self.text = str(text)

                def read_text(self, *args, **kwargs):
                    pid = int(self.text.split("/")[2])
                    if pid not in chain:
                        raise FileNotFoundError(self.text)
                    return self.stat_line(pid, "a b) c", "S", chain[pid])
                stat_line = staticmethod(lambda pid, comm, state, parent: f"{pid} ({comm}) {state} {parent} {pid} {pid} 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 5555 1048576 200\n")
            return FakePath
        mine = os.getpid()
        with patch.object(adapter, "Path", fake_path({mine: 300, 300: 200, 200: 100, 100: 1})), patch.object(adapter.subprocess, "run", side_effect=AssertionError("/proc is read, not ps")):
            self.assertTrue(adapter.Plugin.runs_below(200))
            self.assertTrue(adapter.Plugin.runs_below(100))
            self.assertFalse(adapter.Plugin.runs_below(5))
        with patch.object(adapter, "Path", fake_path({mine: 300})):
            self.assertFalse(adapter.Plugin.runs_below(200), "an unreadable parent ends the walk")

    def test_stop_host_refuses_from_inside_a_conversation_of_its_host_on_linux_too(self):
        plugin = self.real_time_plugin(allowManagedHost=True, omnigentBin=sys.executable, timeoutSeconds=30)
        child = self.managed_process(plugin)
        with patch.object(adapter.Plugin, "runs_below", return_value=True) as below, patch.object(adapter.os, "kill", side_effect=AssertionError("must not signal")):
            with self.assertRaises(adapter.PluginError) as caught:
                plugin.stop_host()
        below.assert_called_once_with(child.pid)
        self.assertEqual(caught.exception.code, "HOST_RUNS_THIS_COMMAND")
        self.assertIsNone(child.poll(), "the host was left running")
        self.assertEqual(plugin.stop_host(), {"stopped": True, "reason": "terminated"}, "from an ordinary terminal it stops")

    def test_stop_host_says_nothing_about_ancestry_when_there_is_no_host_to_stop(self):
        plugin = self.plugin(allowManagedHost=True, omnigentBin=sys.executable)
        with patch.object(adapter.Plugin, "runs_below", side_effect=AssertionError("no host, no question")):
            self.assertEqual(plugin.stop_host(), {"stopped": False, "reason": "no-managed-host"})
            plugin.state_dir.mkdir(parents=True, exist_ok=True)
            adapter.atomic_json(plugin.state_dir / "host-process.json", {"pid": 2 ** 22 + 12345, "server": self.MAC_SERVER})
            self.assertEqual(plugin.stop_host(), {"stopped": False, "reason": "not-running"})

    def test_without_proc_a_running_host_of_this_installation_is_reused_not_started_twice(self):
        # Without /proc the receipt's pid always read as "not running", and every connect started another host.
        world = self.mac({4242: self.ps_row(self.MAC_HOST)})
        plugin = self.mac_plugin({"pid": 4242, "processStart": self.START})
        with patch.object(adapter.subprocess, "Popen", side_effect=AssertionError("a second host must not be started")):
            self.assertEqual(plugin.ensure_host(self.MAC_SERVER), "plugin")
        self.assertEqual([item for item in world.signals if item[1] != 0], [])

    def test_without_proc_no_host_is_searched_for_to_adopt(self):
        self.mac()
        plugin = self.plugin(allowManagedHost=True, omnigentBin=sys.executable)
        # On a Mac there is no /proc to list: that is no host found and none ambiguous, not a refusal.
        with patch.object(adapter.Path, "iterdir", side_effect=FileNotFoundError("/proc")):
            self.assertIsNone(plugin.current_owned_host(self.MAC_SERVER))
        with patch.object(adapter.Path, "iterdir", side_effect=FileNotFoundError("/proc")), patch.object(adapter.Plugin, "has_proc", return_value=True):
            self.assert_code("HOST_PROCESS_MISMATCH", lambda: plugin.current_owned_host(self.MAC_SERVER))

    # ---- the same, with the real `ps` of this machine ----

    def real_ps_plugin(self, **request):
        patcher = patch.object(adapter.Plugin, "has_proc", return_value=False)
        patcher.start()
        self.addCleanup(patcher.stop)
        return self.real_time_plugin(allowManagedHost=True, omnigentBin=sys.executable, timeoutSeconds=30, **request)

    def test_real_ps_describes_this_very_process(self):
        with patch.object(adapter.Plugin, "has_proc", return_value=False):
            info = adapter.Plugin.ps_info(os.getpid())
            identity = adapter.Plugin.process_identity(os.getpid())
            state = adapter.Plugin.process_state(os.getpid())
        self.assertEqual(info["uid"], os.getuid())
        self.assertRegex(info["start"], adapter.Plugin.PS_START.pattern)
        self.assertIn("python", info["command"].lower())
        self.assertEqual(identity, {"processStart": info["start"]})
        self.assertIn(state, ("R", "S"))

    def test_real_ps_proves_stops_and_sees_gone_a_real_host(self):
        plugin = self.real_ps_plugin()
        child = self.managed_process(plugin)
        adapter.atomic_json(plugin.state_dir / "host-process.json", {"pid": child.pid, "server": self.MAC_SERVER, **plugin.process_identity(child.pid)})
        self.assertRegex(json.loads((plugin.state_dir / "host-process.json").read_text())["processStart"], adapter.Plugin.PS_START.pattern)
        self.assertEqual(plugin.managed_host_pid(self.MAC_SERVER), child.pid, "control: the running host is found")
        self.assertFalse(adapter.Plugin.process_gone(child.pid))
        self.assertEqual(plugin.stop_host(), {"stopped": True, "reason": "terminated"})
        self.assertEqual(child.wait(timeout=5), -signal.SIGTERM)
        self.assertTrue(adapter.Plugin.process_gone(child.pid))
        self.assertIsNone(plugin.managed_host_pid(self.MAC_SERVER), "nothing runs under the receipt any more")

    def test_real_ps_a_receipt_that_names_another_start_is_stale_and_a_receipt_without_a_start_proves_nothing(self):
        plugin = self.real_ps_plugin()
        child = self.managed_process(plugin)
        # The receipt claims another start: the process that holds the pid now is not the one the receipt recorded.
        adapter.atomic_json(plugin.state_dir / "host-process.json", {"pid": child.pid, "server": self.MAC_SERVER, "processStart": "Thu Jan 1 00:00:00 1970"})
        self.assertTrue(plugin.proven_stale_process(plugin.host_process_record()))
        with patch.object(adapter.os, "kill", wraps=os.kill) as kill:
            self.assertEqual(plugin.stop_host(), {"stopped": False, "reason": "stale-record"})
        self.assertEqual([call.args[1] for call in kill.call_args_list], [0], "looked at, never signaled")
        self.assertIsNone(child.poll())
        # A receipt without any start is not enough to signal a process either.
        adapter.atomic_json(plugin.state_dir / "host-process.json", {"pid": child.pid, "server": self.MAC_SERVER})
        with patch.object(adapter.os, "kill", wraps=os.kill):
            self.assert_code("HOST_PROCESS_MISMATCH", plugin.stop_host)
        self.assertIsNone(child.poll())

    def test_real_ps_calls_a_killed_host_that_was_not_collected_not_running(self):
        plugin = self.real_ps_plugin()
        child = self.managed_process(plugin)
        adapter.atomic_json(plugin.state_dir / "host-process.json", {"pid": child.pid, "server": self.MAC_SERVER, **plugin.process_identity(child.pid)})
        os.kill(child.pid, signal.SIGKILL)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and adapter.Plugin.process_state(child.pid) != "Z":
            time.sleep(0.02)
        self.assertEqual(adapter.Plugin.process_state(child.pid), "Z", "dead and not collected: nothing here collects it")
        self.assertTrue(adapter.Plugin.process_gone(child.pid))
        self.assertIsNone(plugin.managed_host_pid(self.MAC_SERVER))
        with patch.object(adapter.os, "kill", wraps=os.kill) as kill:
            self.assertEqual(plugin.stop_host(), {"stopped": False, "reason": "not-running"})
        self.assertNotIn(signal.SIGTERM, [call.args[1] for call in kill.call_args_list])

    def test_real_ps_resume_after_a_restart_replaces_a_stale_receipt_and_starts_one_host(self):
        binary = self.home / "omnigent"
        binary.write_text(f"#!{sys.executable}\nimport time\ntime.sleep(60)\n"); binary.chmod(0o700)
        plugin = self.real_time_plugin(server=self.MAC_SERVER, resumeHostId="this-machine", allowManagedHost=True, omnigentBin=str(binary))
        plugin.state_dir.mkdir(parents=True, exist_ok=True)
        # A receipt of an earlier boot: the pid it names is this test process now, and its start is not the one recorded.
        adapter.atomic_json(plugin.state_dir / "host-process.json", {"pid": os.getpid(), "server": self.MAC_SERVER, "processStart": "Thu Jan 1 00:00:00 1970"})
        children, real_popen = [], adapter.subprocess.Popen
        def launch(*args, **kwargs):
            child = real_popen(*args, **kwargs)
            if "host" in args[0]:  # `ps` runs through Popen too
                children.append(child)
            return child
        def cleanup():
            for child in children:
                if child.poll() is None:
                    child.terminate()
                child.wait(timeout=5)
        self.addCleanup(cleanup)
        with patch.object(adapter.Plugin, "has_proc", return_value=False), patch.object(adapter.subprocess, "Popen", side_effect=launch), \
                patch.object(adapter.os, "kill", wraps=os.kill) as kill, patch.object(adapter.Path, "iterdir", side_effect=FileNotFoundError("/proc")):
            first = plugin.resume()
            second = plugin.resume()
        self.assertTrue(first["host"]["connected"] and second["host"]["connected"])
        self.assertEqual(len(children), 1, "one host was started, and the second resume found it by its receipt")
        self.assertEqual(adapter.read_json(plugin.state_dir / "host-process.json")["pid"], children[0].pid)
        self.assertRegex(adapter.read_json(plugin.state_dir / "host-process.json")["processStart"], adapter.Plugin.PS_START.pattern)
        self.assertNotIn(signal.SIGTERM, [call.args[1] for call in kill.call_args_list], "the process that holds the old pid was never signaled")

    CHILD_ASKS = (
        "import importlib.util, sys, subprocess\n"
        "spec = importlib.util.spec_from_file_location('asked', sys.argv[1]); asked = importlib.util.module_from_spec(spec); spec.loader.exec_module(asked)\n"
        "if sys.argv[3] == 'noproc': asked.Plugin.has_proc = staticmethod(lambda: False)\n"
        "if len(sys.argv) > 4:\n"
        "    sys.exit(subprocess.run([sys.executable, '-I', '-c', open(sys.argv[4]).read(), *sys.argv[1:4]]).returncode)\n"
        "print(asked.Plugin.runs_below(int(sys.argv[2])))\n")

    def test_a_real_child_and_grandchild_find_the_test_process_above_them_with_proc_and_with_ps(self):
        script = self.home / "ask.py"
        script.write_text(self.CHILD_ASKS)
        adapter_file = str(ROOT / "src" / "omnigent.py")
        for mode in ("proc", "noproc"):
            for levels in (0, 1):
                with self.subTest(mode=mode, levels=levels):
                    command = [sys.executable, "-I", "-c", self.CHILD_ASKS, adapter_file, str(os.getpid()), mode, *([str(script)] if levels else [])]
                    done = subprocess.run(command, capture_output=True, text=True, timeout=60)
                    self.assertEqual(done.stdout.strip().splitlines()[-1:], ["True"], done.stderr)
        # Some other pid is not above it.
        done = subprocess.run([sys.executable, "-I", "-c", self.CHILD_ASKS, adapter_file, str(2 ** 22 + 777), "noproc"], capture_output=True, text=True, timeout=60)
        self.assertEqual(done.stdout.strip(), "False", done.stderr)

    def test_dispatch_allows_stop_host_and_still_rejects_other_actions(self):
        with patch.object(adapter.Plugin, "stop_host", return_value={"stopped": False, "reason": "no-managed-host"}) as stop:
            result = adapter.dispatch({"action": "stop_host", "configHome": str(self.config_home), "workspace": str(self.home)},
                                      auth=self.auth, client_factory=lambda *args: self.client)
        self.assertEqual(result, {"stopped": False, "reason": "no-managed-host"})
        stop.assert_called_once()
        self.assert_code("INVALID_ACTION", lambda: adapter.dispatch({"action": "stop"}))

    def test_a_symlinked_data_dir_reaches_the_host_and_the_receipts_as_its_real_directory(self):
        real = self.home / "real-data"
        real.mkdir()
        link = self.home / "linked-data"
        link.symlink_to(real)
        plugin = adapter.Plugin({"configHome": str(self.config_home), "dataDir": str(link), "workspace": str(self.home)},
                                auth=self.auth, client_factory=lambda *args: self.client)
        self.assertEqual(plugin.data_dir, real.resolve())
        self.assertEqual(plugin.state_dir, real.resolve() / "pi-web-plugin")
        self.assertEqual(os.environ["OMNIGENT_DATA_DIR"], str(real.resolve()), "the host inherits the real path")
        # The same answer when the directory arrives through the environment instead of the request.
        with patch.dict(os.environ, {"OMNIGENT_DATA_DIR": str(link)}):
            other = adapter.Plugin({"configHome": str(self.config_home), "workspace": str(self.home)}, auth=self.auth,
                                   client_factory=lambda *args: self.client)
        self.assertEqual(other.data_dir, real.resolve())

    def test_a_data_dir_that_cannot_work_is_reported_instead_of_started_on(self):
        dangling = self.home / "dangling"
        dangling.symlink_to(self.home / "nowhere")
        a_file = self.home / "a-file"
        a_file.write_text("x")
        through_file = self.home / "file-link"
        through_file.symlink_to(a_file)
        for name, path in (("dangling link", dangling), ("regular file", a_file), ("link to a file", through_file)):
            with self.subTest(name):
                self.assert_code("DATA_DIR_UNSAFE", lambda: adapter.Plugin(
                    {"configHome": str(self.config_home), "dataDir": str(path), "workspace": str(self.home)},
                    auth=self.auth, client_factory=lambda *args: self.client))
        missing = self.home / "not-yet-created"
        plugin = adapter.Plugin({"configHome": str(self.config_home), "dataDir": str(missing), "workspace": str(self.home)},
                                auth=self.auth, client_factory=lambda *args: self.client)
        self.assertEqual(plugin.data_dir, missing, "a directory Omnigent has not created yet is left to Omnigent")
        self.assert_code("INVALID_PATH", lambda: adapter.Plugin(
            {"configHome": str(self.config_home), "dataDir": "relative/dir", "workspace": str(self.home)}))

    def test_a_host_started_under_the_link_spelling_of_the_data_dir_is_still_this_installations_host(self):
        real = self.home / "real-data"
        real.mkdir()
        link = self.home / "linked-data"
        link.symlink_to(real)
        plugin = adapter.Plugin({"configHome": str(self.config_home), "dataDir": str(real), "workspace": str(self.home),
                                 "allowManagedHost": True, "omnigentBin": sys.executable},
                                auth=self.auth, client_factory=lambda *args: self.client)
        child = self.managed_process(plugin, OMNIGENT_DATA_DIR=str(link))
        self.assertEqual(plugin.managed_host_pid("https://server.example"), child.pid)
        other = self.home / "other-data"
        other.mkdir()
        elsewhere = self.managed_process(plugin, OMNIGENT_DATA_DIR=str(other))
        self.assert_code("HOST_PROCESS_MISMATCH", lambda: plugin.managed_host_pid("https://server.example"))
        self.assertIsNone(elsewhere.poll())

    def test_same_directory_compares_spellings_of_one_directory_and_nothing_else(self):
        real = self.home / "real-data"
        real.mkdir()
        link = self.home / "linked-data"
        link.symlink_to(real)
        same = adapter.Plugin.same_directory
        self.assertTrue(same(str(real), real))
        self.assertTrue(same(str(link), real))
        self.assertTrue(same(str(real), link))
        self.assertFalse(same(str(self.home), real))
        for value in (None, "", 7, ["x"], b"x"):
            self.assertFalse(same(value, real), repr(value))
        self.assertFalse(same("\0bad", real))

    def test_json_boundary_sanitizes_exception_and_uses_uppercase_codes(self):
        stdout = io.StringIO()
        with patch.object(adapter.sys, "stdin", io.StringIO('{"action":"status"}')), patch.object(adapter.sys, "stdout", stdout), patch.object(adapter, "dispatch", side_effect=RuntimeError("password=test-secret-token")):
            adapter.main()
        result = json.loads(stdout.getvalue())
        self.assertEqual(result["error"]["code"], "INTERNAL_ERROR")
        self.assertNotIn("test-secret", stdout.getvalue())
        stdout = io.StringIO()
        with patch.object(adapter.sys, "stdin", io.StringIO("not json")), patch.object(adapter.sys, "stdout", stdout):
            adapter.main()
        self.assertEqual(json.loads(stdout.getvalue())["error"]["code"], "INVALID_JSON")


class ClientTests(unittest.TestCase):
    def test_one_http_client_reuses_transport_and_does_not_redirect_credentials(self):
        import httpx
        requests = []
        def respond(request):
            requests.append(request)
            return httpx.Response(200, json={"ok": True})
        client = adapter.Client("https://server.example", FakeAuth(), read_only=True,
                                transport=httpx.MockTransport(respond))
        try:
            self.assertEqual(client.auth_probe(), "header")
            client.request("GET", "/v1/hosts")
            client.request("GET", "/v1/agents")
            self.assertEqual(len(requests), 3)
            self.assertNotIn("authorization", requests[0].headers)
            self.assertEqual(requests[1].headers["authorization"], "Bearer existing-test-token")
            self.assertFalse(client._http.follow_redirects)
        finally:
            client.close()
        self.assertTrue(client._http.is_closed)

    def test_dispatch_closes_transport_on_failure(self):
        client = types.SimpleNamespace(close=lambda: setattr(client, "closed", True), closed=False)
        def fail(plugin):
            plugin.client_factory("https://server.example")
            raise adapter.PluginError("test_failure", "safe")
        with patch.object(adapter.Plugin, "status", fail):
            with self.assertRaises(adapter.PluginError):
                adapter.dispatch({"action": "status"}, client_factory=lambda *args: client)
        self.assertTrue(client.closed)

if __name__ == "__main__":
    unittest.main()
