from __future__ import annotations

import copy
import importlib.util
import json
import pathlib
import sys
import tempfile
import unittest
import uuid
from unittest import mock

CLI = pathlib.Path(__file__).resolve().parents[1] / 'cli'
sys.path.insert(0, str(CLI))
import fleet_executor_container as container  # noqa: E402
import fleet_executor_image as image  # noqa: E402
import fleet_executor_rebind as rebind  # noqa: E402
import fleet_executor_resume as resume  # noqa: E402
import fleet_executor_runtime as runtime  # noqa: E402
import fleet_executor_sidecars as sidecars  # noqa: E402
import fleet_executor_steps as steps  # noqa: E402
import fleet_executor_update_resume as update_resume  # noqa: E402
from fleet_executor_policy import SafeFailure, approve_agent  # noqa: E402
from test_fleet_executor_rebind import FakeDocker, ReleaseFixture  # noqa: E402

specification = importlib.util.spec_from_file_location('fleet_executor_cli', CLI / 'fleet-executor.py')
assert specification is not None and specification.loader is not None
cli = importlib.util.module_from_spec(specification)
specification.loader.exec_module(cli)


class UpdateResumePreflightTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='cauce-update-resume-')
        self.addCleanup(temporary.cleanup)
        state = pathlib.Path(temporary.name) / 'state'
        state.mkdir(mode=0o700)
        self.policy = {'roots': {'state': str(state)}, 'host_id': 'owned-host',
            'bundles': {'codex': {'shared_tui': True}}, 'containers': {'owned-container': {
                'image': 'sha256:' + 'b' * 64, 'runtime_user': 'cauce', 'systemd_user': 'stev',
                'home_directory': '/home/cauce', 'state_root': '/home/cauce/.cauce'}}}
        self.previous = {'tenant_id': 'OwnedTenant', 'alias': 'owned', 'runtime_key': 'owned-runtime',
            'harness_id': 'codex', 'runtime_mode': 'container', 'host_id': 'owned-host',
            'container_name': 'owned-container', 'runtime_user': 'cauce', 'home_directory': '/home/cauce',
            'state_directory': '/home/cauce/.cauce/owned-runtime', 'model_id': 'gpt-5.5',
            'reasoning_effort': 'medium', 'extensions': []}
        self.base = {**approve_agent(self.policy, self.previous), '_require_shared_resume': True}
        self.desired = copy.deepcopy(self.base)
        self.context = {'operation_id': str(uuid.uuid4()), 'request': {'kind': 'update',
            'target': {'resource': 'agent', 'tenant_id': 'OwnedTenant', 'alias': 'owned'},
            'parameters': {}}, 'previous_agents': [self.previous], 'desired_memberships': [],
            'fenced_targets': [{'resource': 'agent', 'tenant_id': 'OwnedTenant', 'alias': 'owned'}]}
        self.events = []
        self.observed = {'Id': 'a' * 64, 'State': {'Running': True}}
        self.patch(steps, 'stop', side_effect=lambda *_: self.events.append('adapter_stop'))
        self.patch(steps.Executor, 'close_previous_tui', side_effect=lambda *_args, **_options: None)
        self.patch(steps, 'scoped_agents', side_effect=lambda *_: [self.previous])
        self.patch(container, 'inspect_container', side_effect=lambda _name: self.observed)
        self.patch(container, 'adapter_restart_state', return_value={'adapter_running': True})
        self.patch(container, 'identity_for', return_value={'container_id': 'a' * 64})
        self.patch(container, 'user_identity', return_value=('1500', '1500'))
        self.patch(image, 'validate_previous', side_effect=lambda _policy, agent, _observed: agent)
        self.patch(runtime, 'approved_bundle', return_value={'directory': '/bundle'})
        self.proof = self.patch(resume, 'resume_proof', side_effect=lambda *_: (self.events.append('resume_proof'),
            {'resumable': True, 'fingerprint': 'c' * 64})[1])
        self.launch = self.patch(resume, 'launch_proof', side_effect=lambda *_: (self.events.append('launch_proof'),
            {'launchable': True, 'resumed': False})[1])

    def patch(self, target, name, **options):
        patcher = mock.patch.object(target, name, **options)
        result = patcher.start()
        self.addCleanup(patcher.stop)
        return result

    def executor(self):
        executor = steps.Executor(self.policy, self.context)
        executor.agent = mock.Mock(side_effect=lambda: self.desired)
        return executor

    def test_proof_mode_approves_the_raw_previous_agent_from_the_context(self):
        previous = self.executor().context['previous_agents'][0]
        self.assertNotIn('_placement', previous)
        self.assertIsNone(previous.get('systemd_user'))
        self.assertEqual(self.base['systemd_user'], self.policy['containers']['owned-container']['systemd_user'])
        for changes, expected in (({}, 'resume'), ({'model_id': 'gpt-6', '_require_shared_resume': False}, 'launch')):
            with self.subTest(mode=expected), mock.patch.object(update_resume, 'approve_agent', wraps=approve_agent) as approve:
                self.assertEqual(update_resume.proof_mode(self.policy, {**self.base, **changes}, previous), expected)
                approve.assert_called_once_with(self.policy, previous)

    def test_an_update_that_must_resume_is_accredited_before_anything_stops(self):
        current = self.executor()
        self.assertEqual(current.stop(), {'stopped_verified': True})
        self.assertEqual(self.events, ['resume_proof', 'adapter_stop'])
        args = self.proof.call_args.args
        self.assertEqual((args[1], args[2], args[4], args[5]), (self.desired, self.observed, '1500', '1500'))
        self.assertIs(current.journal['shared_resume_accredited'], True)
        self.executor().stop()
        self.assertEqual(self.events, ['resume_proof', 'adapter_stop', 'adapter_stop'])

    def test_an_unaccredited_conversation_refuses_the_update_without_stopping_the_running_adapter(self):
        self.proof.side_effect = SafeFailure('current SDK did not accredit an exact shared resume')
        current = self.executor()
        with self.assertRaisesRegex(SafeFailure, '^shared terminal has no accredited conversation to continue$') as raised:
            current.stop()
        self.assertEqual(self.events, [])
        self.assertNotIn('stopped', current.journal)
        self.assertNotIn('shared_resume_accredited', current.journal)
        self.assertIs(current.journal['shared_resume_refused'], True)
        self.assertEqual(current.journal['previous_adapter_state'], {'owned-runtime': {'adapter_running': True}})
        self.assertEqual(cli.fleet_failure_reason(raised.exception), 'shared_conversation_unaccredited')

    def test_a_model_change_proves_the_shared_terminal_can_start_before_anything_stops(self):
        self.desired = {**self.base, '_require_shared_resume': False, 'model_id': 'gpt-6'}
        current = self.executor()
        self.assertEqual(current.stop(), {'stopped_verified': True})
        self.assertEqual(self.events, ['launch_proof', 'adapter_stop'])
        args = self.launch.call_args.args
        self.assertEqual((args[1], args[2], args[4], args[5], args[6]),
                         (self.desired, self.observed, '1500', '1500', self.context['operation_id']))
        self.proof.assert_not_called()
        self.assertIs(current.journal['shared_resume_accredited'], True)

    def test_a_model_change_whose_terminal_cannot_start_is_refused_before_the_adapter_stops(self):
        self.desired = {**self.base, '_require_shared_resume': False, 'model_id': 'gpt-6'}
        self.launch.side_effect = SafeFailure('current SDK did not accredit a shared terminal launch')
        current = self.executor()
        with self.assertRaisesRegex(SafeFailure, '^shared terminal has no accredited conversation to continue$') as raised:
            current.stop()
        self.assertEqual(self.events, [])
        self.assertIs(current.journal['shared_resume_refused'], True)
        self.assertEqual(cli.fleet_failure_reason(raised.exception), 'shared_conversation_unaccredited')

    def test_every_shared_terminal_harness_is_proved_before_its_update_stops_it(self):
        for harness in ('claude', 'grok', 'muse'):
            for change, proof in (({}, 'resume_proof'), ({'_require_shared_resume': False, 'reasoning_effort': 'high'}, 'launch_proof')):
                with self.subTest(harness=harness, proof=proof):
                    self.events.clear()
                    self.policy['bundles'][harness] = {'shared_tui': True}
                    self.previous['harness_id'] = harness
                    self.context['operation_id'] = str(uuid.uuid4())
                    self.desired = {**self.base, 'harness_id': harness, **change}
                    self.executor().stop()
                    self.assertEqual(self.events, [proof, 'adapter_stop'])

    def test_updates_without_a_dedicated_shared_terminal_of_the_same_harness_are_not_probed(self):
        self.policy['bundles']['claude'] = {'shared_tui': True}
        launch = {'_require_shared_resume': False}
        cases = {'harness_changed': {**launch, 'harness_id': 'claude'},
                 'native': {'runtime_mode': 'native'}, 'shared_container': {'_placement': {'ownership': 'shared'}},
                 'without_shared_terminal': {'harness_id': 'openclaw'}}
        for name, change in cases.items():
            with self.subTest(name=name):
                self.context['operation_id'] = str(uuid.uuid4())
                self.desired = {**self.base, **change}
                self.executor().stop()
        self.desired = copy.deepcopy(self.base)
        self.policy['bundles']['codex']['shared_tui'] = False
        self.context['operation_id'] = str(uuid.uuid4())
        self.executor().stop()
        self.proof.assert_not_called()
        self.launch.assert_not_called()
        self.policy['bundles']['codex']['shared_tui'] = True
        for field in ('runtime_key', 'container_name'):
            with self.subTest(moved=field):
                self.assertIsNone(update_resume.proof_mode(self.policy, {**self.base, **launch, field: 'moved'}, self.previous))
        self.assertEqual(update_resume.proof_mode(self.policy, {**self.base, **launch}, self.previous), 'launch')

    def test_update_without_one_original_placement_refuses_to_stop(self):
        self.context['previous_agents'].append(self.previous)
        with self.assertRaisesRegex(SafeFailure, 'update requires the original runtime placement'):
            self.executor().stop()
        self.assertEqual(self.events, [])

    def test_a_container_that_is_absent_or_stopped_is_left_to_the_runtime_step(self):
        for observed in (None, {'Id': 'a' * 64, 'State': {'Running': False}}):
            with self.subTest(observed=observed):
                self.observed = observed
                self.assertFalse(update_resume.assert_update_resumes(self.policy, self.desired, self.previous, str(uuid.uuid4())))
        self.proof.assert_not_called()


class SidecarDocker(FakeDocker):
    def __init__(self):
        super().__init__()
        self.networks = {}

    def __call__(self, *arguments):
        if arguments[0] == 'rm' and arguments[-1] in self.containers:
            self.calls.append(arguments)
            del self.containers[arguments[-1]]
            return b''
        if arguments[0] != 'network':
            return super().__call__(*arguments)
        self.calls.append(arguments)
        action, reference = arguments[1:3]
        if action == 'ls':
            return '\n'.join(self.networks).encode()
        name = next(name for name, row in self.networks.items() if reference in (name, row['Id']))
        if action == 'inspect':
            return json.dumps([self.networks[name]]).encode()
        if action == 'disconnect':
            target = arguments[3]
            row = self.containers[target if target in self.containers else self.by_id(target)]
            del row['NetworkSettings']['Networks'][name]
        elif action == 'rm':
            if any(name in row['NetworkSettings']['Networks'] for row in self.containers.values()):
                raise SafeFailure('network has active endpoints')
            del self.networks[name]
        else:
            raise AssertionError(arguments)
        return b''


class SshExtensionUpdateTest(ReleaseFixture):
    def setUp(self):
        super().setUp()
        self.policy['bundles']['codex']['shared_tui'] = True
        self.policy['extensions_allowed'] = {'types': ['ssh'], 'mount_roots': [], 'networks': []}
        self.previous = {**self.agent, 'primary_room_id': 'fixture-room',
                         'extensions': [{'type': 'ssh', 'hosts': ['ubuntu@old.example.test']}]}
        self.extensions = [{'type': 'ssh', 'hosts': ['ubuntu@new.example.test', 'git@code.example.test']}]
        target = {'resource': 'agent', 'tenant_id': self.agent['tenant_id'], 'alias': self.agent['alias']}
        placement = {key: self.agent[key] for key in ('host_id', 'container_name', 'runtime_user', 'systemd_user',
                                                      'home_directory', 'state_directory')}
        self.context = {'operation_id': str(uuid.uuid4()), 'fenced_targets': [target], 'previous_agents': [self.previous],
                        'desired_memberships': [], 'request': {'kind': 'update', 'target': target,
                            'parameters': {'placement': {**placement, 'mode': 'container'}, 'harness_id': 'codex',
                                'runtime_key': self.agent['runtime_key'], 'primary_room_id': self.previous['primary_room_id'],
                                'extensions': self.extensions}}}
        self.docker = SidecarDocker()
        self.enterContext(mock.patch.object(container, 'checked_command', lambda command, **_options: self.docker(*command[1:])))
        self.observed = container.create_container(self.policy, self.previous)
        self.docker('start', self.observed['Id'])
        self.docker.register_adapter(self.previous, self.docker.containers[self.name], self.policy['bundles']['codex']['digest'])
        self.docker.live.add(self.name)
        self.proof = self.enterContext(mock.patch.object(resume, 'resume_proof'))
        self.executor = steps.Executor(self.policy, self.context)

    def test_stop_uses_previous_ssh_hosts_and_runtime_starts_with_new_ones(self):
        self.assertEqual(self.executor.stop(), {'stopped_verified': True})
        self.assertNotIn(self.name, self.docker.live)
        self.assertEqual(self.proof.call_args.args[1]['extensions'], self.extensions)

        def start(policy, agent, *, operation_id):
            container.ensure_container(policy, agent, operation_id=operation_id)
            return {'runtime_digest': 'e' * 64}

        with mock.patch.object(self.executor, 'generation'), mock.patch.object(steps, 'start', side_effect=start):
            self.assertEqual(self.executor.runtime(), {'runtime_digest': 'e' * 64})
        running = container.inspect_container(self.name)
        self.assertNotEqual(running['Id'], self.observed['Id'])
        self.assertTrue(running['State']['Running'])
        self.assertEqual(running['Config']['Labels'][container.EXTENSIONS_LABEL], container.extensions_label(self.executor.agent()))

    def test_stop_and_recreation_refuse_a_foreign_container_or_unexpected_extensions(self):
        labels = self.docker.containers[self.name]['Config']['Labels']
        for label, value, error in (
                ('cauce.fleet.owner', 'foreign', 'container image or ownership labels differ'),
                (container.EXTENSIONS_LABEL, '[{"hosts":["ubuntu@other.example.test"],"type":"ssh"}]',
                 'container declared extensions differ')):
            with self.subTest(label=label), mock.patch.dict(labels, {label: value}):
                with self.assertRaisesRegex(SafeFailure, error):
                    self.executor.stop()
                with self.assertRaisesRegex(SafeFailure, error):
                    container.recreate_extensions(self.policy, self.previous, self.executor.agent())
        self.proof.assert_not_called()
        self.assertEqual(container.inspect_container(self.name)['Id'], self.observed['Id'])
        self.assertFalse(any(call[:2] == ('helper', 'stop') or call[0] == 'rm' for call in self.docker.calls))

    def test_recreation_refuses_an_unlabelled_runtime_before_any_effect(self):
        self.docker.containers[self.name]['Config']['Labels'] = None
        with self.assertRaisesRegex(SafeFailure, 'container image or ownership labels differ'):
            container.recreate_extensions(self.policy, self.previous, self.executor.agent())
        self.assertFalse(any(call[:2] == ('helper', 'stop') or call[0] == 'rm' for call in self.docker.calls))

    def test_recreation_removes_only_the_container_that_passed_teardown(self):
        owner = container.expected_labels(self.policy, {**self.previous, 'tenant_id': 'ForeignTenant'})
        old_id = self.observed['Id']

        def replace_after_stop(_agent, observed):
            self.assertEqual(observed['Id'], old_id)
            self.docker('rename', old_id, self.name + '-moved')
            self.docker.add(self.name, owner, self.mounts(self.new), running=True)

        with mock.patch.object(container, 'stop_running_adapter', side_effect=replace_after_stop), \
                mock.patch.object(container, 'purge_sidecars') as purge:
            with self.assertRaisesRegex(SafeFailure, 'previous container removal was not observed'):
                container.recreate_extensions(self.policy, self.previous, self.executor.agent())
        purge.assert_not_called()
        self.assertEqual(container.inspect_container(self.name)['Config']['Labels'], owner)
        self.assertEqual([call for call in self.docker.calls if call[0] == 'rm'], [('rm', '-f', old_id)])

    def test_runtime_records_recreation_before_removing_the_previous_container(self):
        self.executor.stop()
        with mock.patch.object(self.executor, 'generation'), \
                mock.patch.object(container, 'purge_sidecars', side_effect=SafeFailure('interrupted after removal')):
            with self.assertRaisesRegex(SafeFailure, 'interrupted after removal'):
                self.executor.perform('runtime')
        self.assertIsNone(container.inspect_container(self.name))
        interrupted = steps.Executor(self.policy, self.context)
        self.assertIs(interrupted.journal['runtime_recreation_attempted'], True)
        self.assertNotIn('runtime_launch_attempted', interrupted.journal)

    def prepare_sidecar_recovery(self, *, attempted):
        self.previous['extensions'] = [{'type': 'browser', 'mode': 'sidecar'}]
        self.context['operation_id'] = str(uuid.uuid4())
        self.executor = steps.Executor(self.policy, self.context)
        self.docker('rm', '-f', self.observed['Id'])
        name = self.name + '-sidecars'
        self.docker.networks[name] = {'Id': 'f' * 64, 'Labels': sidecars.labels_for(self.policy, self.previous, 'network')}
        if attempted:
            self.executor.journal['runtime_recreation_attempted'] = True
            self.executor.save()
        self.enterContext(mock.patch.object(steps.Executor, 'generation'))
        self.enterContext(mock.patch.object(steps, 'start', return_value={'runtime_digest': 'e' * 64}))
        return name, steps.Executor(self.policy, self.context)

    def test_recreation_refuses_a_foreign_runtime_that_appears_after_observing_absence(self):
        network, resumed = self.prepare_sidecar_recovery(attempted=True)
        proxy = self.name + '-docker-proxy'
        self.docker.add(proxy, sidecars.labels_for(self.policy, self.previous, 'docker'), [], running=True)
        observe_network = sidecars.network_observed

        def occupy(name):
            observed = observe_network(name)
            row = self.docker.add(self.name, {'cauce.fleet.owner': 'foreign'}, [], running=True)
            row['NetworkSettings']['Networks'][network] = {'NetworkID': observed['Id']}
            return observed

        with mock.patch.object(sidecars, 'network_observed', side_effect=occupy):
            with self.assertRaisesRegex(SafeFailure, 'container.*another owner'):
                resumed.perform('runtime')
        self.assertTrue(self.docker.containers[self.name]['State']['Running'])
        self.assertIn(network, self.docker.containers[self.name]['NetworkSettings']['Networks'])
        self.assertIn(proxy, self.docker.containers)
        self.assertIn(network, self.docker.networks)
        self.assertFalse(any(call[:2] == ('network', 'disconnect') for call in self.docker.calls))

    def test_recreation_after_removal_cleans_owned_sidecars_by_id(self):
        network, resumed = self.prepare_sidecar_recovery(attempted=True)
        network_id = self.docker.networks[network]['Id']
        browser = self.name + '-browser'
        owned = self.docker.add(browser, sidecars.labels_for(self.policy, self.previous, 'browser'), [], running=True)
        owned['NetworkSettings']['Networks'][network] = {'NetworkID': network_id}

        self.assertEqual(resumed.perform('runtime'), {'evidence': {'runtime_digest': 'e' * 64}})
        self.assertNotIn(browser, self.docker.containers)
        self.assertNotIn(network, self.docker.networks)
        self.assertIn(('rm', '-f', owned['Id']), self.docker.calls)
        self.assertIn(('network', 'rm', network_id), self.docker.calls)

    def test_recreation_disconnects_an_owned_runtime_by_both_validated_ids(self):
        network, resumed = self.prepare_sidecar_recovery(attempted=True)
        observe_network = sidecars.network_observed
        labels = container.expected_labels(self.policy, self.previous)

        def observe_with_runtime(name):
            observed = observe_network(name)
            owned = self.docker.add(self.name, labels, [], running=True)
            owned['NetworkSettings']['Networks'][network] = {'NetworkID': observed['Id']}
            return observed

        with mock.patch.object(sidecars, 'network_observed', side_effect=observe_with_runtime):
            resumed.perform('runtime')
        owned = self.docker.containers[self.name]
        self.assertNotIn(network, owned['NetworkSettings']['Networks'])
        self.assertIn(('network', 'disconnect', 'f' * 64, owned['Id']), self.docker.calls)

    def test_recreation_without_an_attempt_does_not_purge_when_the_runtime_is_absent(self):
        network, current = self.prepare_sidecar_recovery(attempted=False)
        self.assertEqual(current.perform('runtime'), {'evidence': {'runtime_digest': 'e' * 64}})
        self.assertIn(network, self.docker.networks)
        self.assertNotIn('runtime_recreation_attempted', current.journal)

    def test_scoped_sidecar_cleanup_preserves_a_runtime_from_another_operation(self):
        agent = {**self.previous, '_operation_id': str(uuid.uuid4())}
        network = self.name + '-sidecars'
        network_id = 'f' * 64
        self.docker.networks[network] = {'Id': network_id, 'Labels': sidecars.labels_for(self.policy, agent, 'network')}
        attached = self.docker.containers[self.name]['NetworkSettings']['Networks']
        attached[network] = {'NetworkID': network_id}
        with self.assertRaisesRegex(SafeFailure, 'agent container has another owner'):
            sidecars.purge_sidecars(self.policy, agent)
        self.assertIn(network, attached)
        self.assertIn(network, self.docker.networks)

        del attached[network]
        self.assertEqual(sidecars.purge_sidecars(self.policy, agent), {'removed': [{'type': 'network', 'name': network}]})
        self.assertNotIn(network, self.docker.networks)
        self.assertEqual(self.docker.containers[self.name]['Id'], self.observed['Id'])


class UntouchedRestorationTest(ReleaseFixture):
    def setUp(self):
        super().setUp()
        self.state = {'adapter_running': True, 'adapter_bootstrap': False, 'adapter_operation_id': str(uuid.uuid4()),
                      'adapter_bundle_digest': 'd' * 64}
        self.journal = {'shared_resume_refused': True, 'previous_adapter_state': {self.agent['runtime_key']: dict(self.state)}}
        self.executor = mock.Mock(policy=self.policy, journal=self.journal)
        self.observed = {'Id': 'a' * 64, 'State': {'Running': True}}
        self.current = dict(self.state)
        self.bundle = {'digest': 'd' * 64}
        for target, name, options in ((container, 'inspect_container', {'side_effect': lambda _name: self.observed}),
                                      (container, 'adapter_restart_state', {'side_effect': lambda *_: self.current}),
                                      (container, 'identity_for', {'return_value': {'container_id': 'a' * 64}}),
                                      (image, 'validate_previous', {'side_effect': lambda _policy, agent, _observed: agent}),
                                      (runtime, 'approved_bundle', {'side_effect': lambda *_: self.bundle})):
            patcher = mock.patch.object(target, name, **options)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.proof = mock.patch.object(container, 'process_proof', return_value={'runtime_digest': 'e' * 64}).start()
        self.addCleanup(mock.patch.stopall)

    def test_the_same_running_adapter_is_kept_and_accredited_without_a_relaunch(self):
        self.assertEqual(update_resume.untouched_restoration(self.executor, self.agent), {'runtime_digest': 'e' * 64})
        self.assertEqual(self.proof.call_args.args[1:], (self.agent, {'container_id': 'a' * 64}, {'digest': 'd' * 64}))
        self.bundle = {'digest': 'f' * 64, 'directory': '/release/adapter', 'executable_sha256': None}
        with mock.patch.object(rebind, 'bound_release', return_value=None):
            self.assertIsNone(update_resume.untouched_restoration(self.executor, self.agent))

    def test_anything_else_falls_back_to_the_ordinary_restoration(self):
        cases = {'not_refused': lambda: self.journal.pop('shared_resume_refused'),
                 'stopped': lambda: self.journal.update(stopped=True),
                 'recorded_stopped': lambda: self.journal['previous_adapter_state'][self.agent['runtime_key']].update(adapter_running=False),
                 'another_process': lambda: self.current.update(adapter_operation_id=str(uuid.uuid4())),
                 'container_stopped': lambda: self.observed['State'].update(Running=False),
                 'proof_refused': lambda: setattr(self.proof, 'side_effect', SafeFailure('container process identity differs'))}
        for name, change in cases.items():
            with self.subTest(name=name):
                self.setUp()
                change()
                self.assertIsNone(update_resume.untouched_restoration(self.executor, self.agent))

    def test_a_refused_update_that_changed_release_keeps_the_adapter_of_its_bound_release(self):
        release = pathlib.Path('/opt/cauce/releases/new')
        self.bundle.update(directory=str(release / 'adapter'), digest='f' * 64, executable_sha256=None)
        with mock.patch.object(container, 'RELEASE_ROOT', release), \
                mock.patch.object(rebind, 'bound_release', return_value=pathlib.Path('/opt/cauce/releases/old')) as bound:
            self.assertEqual(update_resume.untouched_restoration(self.executor, self.agent), {'runtime_digest': 'e' * 64})
            self.assertEqual(bound.call_args.args, (self.observed, release))
            self.assertEqual(self.proof.call_args.args[3], {'directory': '/opt/cauce/releases/old/adapter', 'digest': 'd' * 64,
                                                            'executable_sha256': None})
            bound.return_value = None
            self.assertIsNone(update_resume.untouched_restoration(self.executor, self.agent))


if __name__ == '__main__':
    unittest.main()
