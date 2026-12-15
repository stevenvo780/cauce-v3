from __future__ import annotations

import json
import pathlib
import sys
import tempfile
import types
import unittest
from unittest import mock

OPS = pathlib.Path(__file__).resolve().parents[1]
sys.path[:0] = [str(OPS / 'cli'), str(OPS / 'scripts')]
import fleet_executor_replacement_rollback as rollback  # noqa: E402
from fleet_executor_policy import SafeFailure  # noqa: E402


class RestoreSourceRebaseTest(unittest.TestCase):
    def setUp(self):
        from fleet_runtime_materialization import load_applied_fleet, materialize
        from test_export_fleet_snapshot import agent, membership, source
        self.materialize, self.load_applied = materialize, load_applied_fleet
        self.agent, self.membership, self.source = agent, membership, source
        directory = tempfile.TemporaryDirectory(dir='/var/tmp')
        self.addCleanup(directory.cleanup)
        self.state = pathlib.Path(directory.name)

    def row(self, alias, **changes):
        return {**self.agent(alias), 'runtime_key': alias, 'primary_room_id': 'grp.steven', 'lifecycle_state': 'ready',
                'model_id': 'fixture-v1', **changes}

    def fleet(self, *rows):
        return self.source(agents=list(rows), memberships=[self.membership(row['alias']) for row in rows])

    def publish(self, snapshot):
        from fleet_runtime_apply import publish_applied
        receipt = self.materialize(snapshot, {}, self.state)
        current = self.load_applied(self.state)['generation'] if (self.state / 'applied-fleet.json').exists() else None
        publish_applied(self.state, receipt['generation'], current)
        return receipt['generation']

    def executor(self, snapshot, expected):
        executor = types.SimpleNamespace(state=self.state, saves=0,
            journal={'expected_applied': expected, 'replacement_compensation': {}},
            context={'snapshot': snapshot, 'request': {'parameters': {'runtime_key': 'hades'}}})
        executor.save = lambda: setattr(executor, 'saves', executor.saves + 1)
        return executor

    def restore(self, current_fleet, expected):
        before = self.row('hades')
        value = {'previous_agents': [before], 'previous_memberships': [self.membership('hades')]}
        executor = self.executor(current_fleet, expected)
        return executor, lambda: rollback.restore_source(executor, value)

    def test_a_later_operation_on_another_agent_is_kept_and_hades_is_restored(self):
        failed = self.row('hades', enabled=False, lifecycle_state='failed')
        expected = self.publish(self.fleet(self.row('kant'), self.row('hades'), self.row('canary')))
        # The canary was retired by another operation after Hades' update started; the database fleet already says so.
        later = self.publish(self.fleet(self.row('kant'), failed, self.row('canary', enabled=False, lifecycle_state='failed')))
        self.assertNotEqual(expected, later)
        current = self.fleet(self.row('kant'), failed, self.row('canary', enabled=False, lifecycle_state='failed'))
        executor, restore = self.restore(current, expected)
        receipt = restore()
        applied = self.load_applied(self.state)
        self.assertEqual(applied['generation'], receipt['generation'])
        snapshot = json.loads((self.state / 'generations' / receipt['generation'] / 'flota.json').read_bytes())
        self.assertIn('hades', snapshot['fleet'])
        self.assertIn('canary', snapshot['retired'])
        self.assertEqual(executor.journal['replacement_compensation']['rebased_applied'],
                         [{'from': later, 'to': receipt['generation']}])
        # A replay finds its own generation applied and neither rebases again nor republishes anything else.
        self.assertEqual(restore(), receipt)
        self.assertEqual(len(executor.journal['replacement_compensation']['rebased_applied']), 1)

    def test_restores_an_admitted_runtime_that_still_matches_this_operations_generation(self):
        expected = self.publish(self.fleet(self.row('hades')))
        admitted = self.row('hades', model_id='own-admission')
        published = self.publish(self.fleet(admitted))
        self.publish(self.fleet(admitted, self.row('kant')))
        executor, restore = self.restore(self.fleet({**admitted, 'enabled': False, 'lifecycle_state': 'failed'}), expected)
        executor.journal['admission_pending_generation'] = published

        receipt = restore()

        inventory = json.loads((self.state / 'generations' / receipt['generation'] / 'flota.json').read_bytes())
        self.assertEqual(inventory['fleet']['hades']['modelId'], 'fixture-v1')
        self.assertIn('kant', inventory['fleet'])
        self.assertEqual(receipt, self.load_applied(self.state))

    def test_refuses_a_later_admission_for_the_same_runtime_without_writing(self):
        expected = self.publish(self.fleet(self.row('hades')))
        admitted = self.row('hades', model_id='own-admission')
        published = self.publish(self.fleet(admitted))
        self.publish(self.fleet(self.row('hades', model_id='foreign-admission'), self.row('kant')))
        executor, restore = self.restore(self.fleet({**admitted, 'enabled': False, 'lifecycle_state': 'failed'}), expected)
        executor.journal['admission'] = {'generation': published}
        pointers = [self.state / f'{kind}-fleet.json' for kind in ('applied', 'desired')]
        before = [path.read_bytes() for path in pointers]
        generations = sorted((self.state / 'generations').iterdir())

        with self.assertRaisesRegex(SafeFailure, 'replacement runtime changed in the applied fleet'):
            restore()

        self.assertEqual([path.read_bytes() for path in pointers], before)
        self.assertEqual(sorted((self.state / 'generations').iterdir()), generations)
        self.assertEqual(executor.saves, 0)

        sealed = {'snapshot_sha256': 'a' * 64, 'previous_agents': [self.row('hades')],
                  'previous_memberships': [self.membership('hades')]}
        executor.journal['replacement_compensation']['snapshot_sha256'] = sealed['snapshot_sha256']
        executor.context['previous_agents'] = sealed['previous_agents']
        executor.context['request']['parameters']['placement'] = {'container_name': 'destination'}
        with mock.patch.object(rollback, 'restoration', return_value=True), \
                mock.patch.object(rollback, 'snapshot', return_value=sealed), \
                mock.patch.object(rollback, 'recreate_original') as recreate:
            with self.assertRaisesRegex(SafeFailure, 'replacement runtime changed in the applied fleet'):
                rollback.compensate(executor)
        recreate.assert_not_called()
        self.assertEqual([path.read_bytes() for path in pointers], before)
        self.assertEqual(executor.saves, 0)

    def test_rebases_revision_pinned_snapshot_over_another_agents_admission(self):
        host = {'host_id': 'server2', 'runtime_mode': 'container', 'systemd_user': 'stev'}
        bootstrap = {'enabled': False, 'lifecycle_state': 'auth_pending'}
        original = self.row('hades', **host)
        updating = {**original, **bootstrap}
        pending = self.row('kant', **host, **bootstrap)
        ready = {**pending, 'enabled': True, 'lifecycle_state': 'ready', 'model_id': 'fixture-v2'}
        pinned = self.fleet(updating, pending)
        expected = self.publish(self.fleet(original, pending))
        self.publish(self.fleet(updating, ready))
        applied = self.load_applied(self.state)
        executor = self.executor(pinned, expected)
        previous = {'previous_agents': [original], 'previous_memberships': [self.membership('hades')]}

        restored = rollback.restore_source(executor, previous)

        self.assertEqual(self.load_applied(self.state), restored)
        inventory = json.loads((self.state / 'generations' / restored['generation'] / 'flota.json').read_bytes())
        self.assertEqual(inventory['fleet']['kant']['modelId'], 'fixture-v2')
        self.assertTrue(inventory['fleet']['hades']['enabled'])
        self.assertNotIn('bootstrap/container-aliases.json', restored['files'])
        self.assertEqual(restored['files']['manifests/kant.yaml'],
                         applied['files']['manifests/kant.yaml'])

    def test_an_applied_retirement_missing_from_the_pinned_revision_is_preserved(self):
        failed = self.row('hades', enabled=False, lifecycle_state='failed')
        expected = self.publish(self.fleet(self.row('kant'), self.row('hades')))
        self.publish(self.fleet(self.row('kant', enabled=False, lifecycle_state='failed'), failed))
        executor, restore = self.restore(self.fleet(self.row('kant'), failed), expected)
        receipt = restore()
        self.assertEqual(receipt, self.load_applied(self.state))
        self.assertNotIn('manifests/kant.yaml', receipt['files'])
        self.assertIn('manifests/hades.yaml', receipt['files'])
        self.assertIn('rebased_applied', executor.journal['replacement_compensation'])

    def test_reports_a_concurrent_publish_as_a_safe_failure(self):
        from fleet_runtime_apply import publish_applied

        failed = self.row('hades', enabled=False, lifecycle_state='failed')
        expected = self.publish(self.fleet(failed))
        _, restore = self.restore(self.fleet(failed), expected)
        concurrent = self.fleet(failed, self.row('kant'))
        pointer = self.state / 'desired-fleet.json'

        def publish_after_concurrent_change(state, generation, previous):
            desired = pointer.read_bytes()
            other = self.materialize(concurrent, {}, state)
            publish_applied(state, other['generation'], previous)
            pointer.write_bytes(desired)
            publish_applied(state, generation, previous)

        with mock.patch('fleet_runtime_apply.publish_applied', side_effect=publish_after_concurrent_change), \
                self.assertRaisesRegex(SafeFailure, 'fleet generation changed during replacement rollback'):
            restore()

        applied = self.load_applied(self.state)
        self.assertIn('manifests/kant.yaml', applied['files'])
        self.assertNotIn('manifests/hades.yaml', applied['files'])

    def test_preserves_verified_artifacts_rendered_by_an_older_release(self):
        from fleet_derive import HARNESS_RULES

        muse = self.row('legacy-muse', harness_id='muse', state_directory='/home/dev/.cauce/legacy-muse')
        with mock.patch.dict(HARNESS_RULES['muse'], {'workspaceWhenState': []}):
            expected = self.publish(self.fleet(muse, self.row('hades', enabled=False, lifecycle_state='failed')))
        applied = self.load_applied(self.state)
        _, restore = self.restore(self.fleet(muse, self.row('hades', enabled=False, lifecycle_state='failed')), expected)

        receipt = restore()

        self.assertEqual(receipt['files']['manifests/legacy-muse.yaml'], applied['files']['manifests/legacy-muse.yaml'])
        path = 'container-aliases.json'
        before = json.loads((self.state / 'generations' / expected / path).read_bytes())
        after = json.loads((self.state / 'generations' / receipt['generation'] / path).read_bytes())
        self.assertEqual(after['aliases']['legacy-muse'], before['aliases']['legacy-muse'])
        self.assertIn('hades', after['aliases'])

    def test_keeps_the_bootstrap_index_for_another_native_runtime(self):
        host = {'host_id': 'server2', 'systemd_user': 'stev'}
        bootstrap = {'enabled': False, 'lifecycle_state': 'auth_pending'}
        original = self.row('hades', runtime_mode='container', **host)
        updating = {**original, **bootstrap}
        other = self.row('kant', container_name='host:native', runtime_mode='native', **host, **bootstrap)
        expected = self.publish(self.fleet(updating, other))
        executor = self.executor(self.fleet(updating, other), expected)

        receipt = rollback.restore_source(executor, {'previous_agents': [original],
            'previous_memberships': [self.membership('hades')]})

        self.assertIn('bootstrap/container-aliases.json', receipt['files'])
        self.assertIn('bootstrap/manifests/kant.yaml', receipt['files'])
        self.assertNotIn('bootstrap/manifests/hades.yaml', receipt['files'])

    def test_an_extra_agent_only_on_the_host_is_preserved(self):
        failed = self.row('hades', enabled=False, lifecycle_state='failed')
        expected = self.publish(self.fleet(self.row('kant'), self.row('hades')))
        self.publish(self.fleet(self.row('kant'), failed, self.row('argos')))
        applied = self.load_applied(self.state)
        _, restore = self.restore(self.fleet(self.row('kant'), failed), expected)
        receipt = restore()
        self.assertEqual(receipt, self.load_applied(self.state))
        self.assertEqual(receipt['files']['manifests/argos.yaml'], applied['files']['manifests/argos.yaml'])

    def test_a_system_principal_only_on_the_host_is_preserved(self):
        failed = self.row('hades', enabled=False, lifecycle_state='failed')
        expected = self.publish(self.fleet(self.row('kant'), self.row('hades')))
        extra = self.source(agents=[self.row('kant'), failed],
                            memberships=[self.membership('kant'), self.membership('hades'), self.membership('ops-bot')])
        self.publish(extra)
        _, restore = self.restore(self.fleet(self.row('kant'), failed), expected)
        receipt = restore()
        self.assertEqual(receipt, self.load_applied(self.state))
        inventory = json.loads((self.state / 'generations' / receipt['generation'] / 'flota.json').read_bytes())
        self.assertIn('ops-bot', inventory['systemPrincipals'])

    def test_a_runtime_key_reassigned_to_a_different_identity_is_refused(self):
        expected = self.publish(self.fleet(self.row('kant'), self.row('hades')))
        foreign = self.publish(self.fleet(self.row('kant'), self.row('argos', runtime_key='hades',
            state_directory='/home/dev/.local/state/cauce-v3/hades')))
        _, restore = self.restore(self.fleet(self.row('kant'), self.row('hades', enabled=False)), expected)
        with self.assertRaisesRegex(SafeFailure, 'replacement original unverified'):
            restore()
        self.assertEqual(self.load_applied(self.state)['generation'], foreign)

    def test_an_artifact_edited_on_disk_after_publication_is_not_compared(self):
        failed = self.row('hades', enabled=False, lifecycle_state='failed')
        expected = self.publish(self.fleet(self.row('kant'), self.row('hades'), self.row('canary')))
        later = self.publish(self.fleet(self.row('kant'), failed))
        receipt = self.materialize(self.fleet(self.row('kant'), self.row('hades')), {}, self.state)
        applied = self.load_applied(self.state)
        self.assertNotEqual(expected, later)
        self.assertTrue(rollback.differs_only_in_runtime(self.state, applied, receipt, 'hades'))
        edited = self.state / 'generations' / later / 'flota.json'
        edited.write_bytes(edited.read_bytes().replace(b'kant', b'kanz'))
        with self.assertRaises(ValueError):
            rollback.differs_only_in_runtime(self.state, applied, receipt, 'hades')

    def test_a_tampered_applied_artifact_is_refused(self):
        failed = self.row('hades', enabled=False, lifecycle_state='failed')
        expected = self.publish(self.fleet(self.row('kant'), self.row('hades'), self.row('canary')))
        later = self.publish(self.fleet(self.row('kant'), failed))
        current = self.fleet(self.row('kant'), failed)
        _, restore = self.restore(current, expected)
        applied, desired = (self.state / f'{kind}-fleet.json' for kind in ('applied', 'desired'))
        pointers = (applied.read_bytes(), desired.read_bytes())
        artifact = self.state / 'generations' / later / 'flota.json'
        artifact.write_bytes(artifact.read_bytes().replace(b'kant', b'kanz'))
        with self.assertRaisesRegex(SafeFailure, 'replacement original unverified'):
            restore()
        self.assertEqual((applied.read_bytes(), desired.read_bytes()), pointers)


if __name__ == '__main__':
    unittest.main()
