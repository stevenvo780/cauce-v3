from __future__ import annotations

import hashlib
import pathlib
import sys
import unittest
import uuid
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / 'cli'))
import fleet_executor_terminal_manager as manager
from fleet_executor_policy import SafeFailure
from fleet_executor_terminal_files import write_file
from fleet_executor_terminal_inventory import desired_agent, launcher_row
from fleet_runtime_apply import publish_applied
from fleet_runtime_materialization import materialize
from test_export_fleet_snapshot import agent as source_agent
from test_export_fleet_snapshot import membership, source
from test_fleet_executor_terminal_provision import TerminalProvisionFixture


class TerminalAdmissionSelectorTest(TerminalProvisionFixture, unittest.TestCase):
    def prepare_stale_selector(self):
        def properties(unit, root):
            fragment = root / unit
            dropin = root / (unit + '.d') / 'zz-fleet-terminal.conf'
            if not fragment.exists():
                return {'LoadState': 'not-found'}
            return {'LoadState': 'loaded', 'FragmentPath': str(fragment),
                    'DropInPaths': str(dropin) if dropin.exists() else ''}

        self.mocks[1].side_effect = desired_agent
        self.mocks[2].return_value = (pathlib.Path(manager.__file__).resolve().parents[1], 'b' * 64, self.template)
        self.mocks[4].side_effect = manager.pin_unit
        for patch in (mock.patch.object(manager, 'properties', side_effect=properties),
                      mock.patch('fleet_executor_rebind.installed_release')):
            patch.start()
            self.addCleanup(patch.stop)
        self.agent['state_directory'] = '/home/dev/.local/state/cauce-v3/physical-one'
        agent = {**self.agent, 'enabled': True, 'lifecycle_state': 'ready', 'primary_room_id': 'grp.steven'}
        member = membership(agent['alias'])
        first = materialize(source(agents=[agent], memberships=[member]), {}, self.state)
        self.generation = self.state / 'generations' / first['generation']
        self.journal['admission_pending_generation'] = self.generation.name
        evidence = self.ensure()
        publish_applied(self.state, first['generation'], None)
        other = {**source_agent('another'), 'container_name': 'fixture-other'}
        applied = materialize(source(agents=[{**agent, 'enabled': False, 'lifecycle_state': 'auth_pending'}, other],
                                     memberships=[member, membership('another')]), {}, self.state)
        publish_applied(self.state, applied['generation'], first['generation'])
        pending = materialize(source(agents=[agent, other], memberships=[member, membership('another')]), {}, self.state)
        self.context = {'operation_id': str(uuid.uuid4())}
        self.generation = self.generation.with_name(pending['generation'])
        self.journal = {'admission_pending_generation': self.generation.name}
        self.issue_mock.reset_mock()
        self.systemctl.reset_mock()
        filename = self.home / '.config/systemd/user' / (evidence['unit'] + '.d') / 'zz-fleet-terminal.conf'
        return filename, first['generation'], evidence

    def test_admission_rewrites_a_stale_selector_when_the_applied_fleet_only_has_bootstrap(self):
        filename, stale, previous = self.prepare_stale_selector()
        row, digest = desired_agent(self.policy, self.generation, self.agent)
        original = filename.read_bytes()
        with self.assertRaisesRegex(SafeFailure, 'terminal identity is absent'):
            launcher_row(self.state, stale, self.agent['runtime_key'], digest)
        evidence = self.ensure()
        self.assertTrue(evidence['terminal_verified'])
        self.assertTrue(evidence['reused'])
        self.assertEqual(evidence['terminal_certificate_sha256'], previous['terminal_certificate_sha256'])
        self.issue_mock.assert_not_called()
        self.assertEqual(filename.read_bytes(), original.replace(stale.encode(), self.generation.name.encode()))
        self.assertEqual(launcher_row(self.state, self.generation.name, self.agent['runtime_key'], digest), row)
        self.assertIn(mock.call('restart', evidence['unit']), self.systemctl.call_args_list)

    def test_stale_selector_repair_rejects_an_unapproved_pending_generation_or_identity(self):
        filename, stale, _ = self.prepare_stale_selector()
        original = filename.read_bytes()
        _, digest = desired_agent(self.policy, self.generation, self.agent)
        for case, pending, raw in (
            ('generation', stale, original),
            ('identity', self.generation.name, original.replace(digest.encode(), b'f' * 64)),
            ('host', self.generation.name, original.replace(b'CAUCE_PTY_FLEET_HOST=host-a', b'CAUCE_PTY_FLEET_HOST=host-b')),
        ):
            with self.subTest(case=case):
                self.journal = {'admission_pending_generation': pending}
                write_file(filename, raw, 0o600, previous=hashlib.sha256(filename.read_bytes()).hexdigest())
                with self.assertRaisesRegex(SafeFailure, '^terminal provisioning failed$'):
                    self.ensure()
                self.assertEqual(filename.read_bytes(), raw)
                self.issue_mock.assert_not_called()
                self.systemctl.assert_not_called()

    def test_stale_selector_repair_rejects_a_concurrent_dropin_replacement(self):
        filename, _, _ = self.prepare_stale_selector()
        original = filename.read_bytes()
        replaced = original + b'# replaced by another writer\n'

        def replace_after_pin(*_):
            write_file(filename, replaced, 0o600, previous=hashlib.sha256(original).hexdigest())
            return {'active': False, 'enabled': False}

        self.mocks[5].side_effect = replace_after_pin
        with self.assertRaisesRegex(SafeFailure, '^terminal provisioning failed$'):
            self.ensure()
        self.assertEqual(filename.read_bytes(), replaced)
        self.issue_mock.assert_not_called()
        self.systemctl.assert_not_called()


if __name__ == '__main__':
    unittest.main()
