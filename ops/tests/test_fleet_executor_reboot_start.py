import json
import pathlib
import runpy
import sys
import unittest
import uuid
from contextlib import redirect_stdout
from io import StringIO
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / 'cli'))
from fleet_executor_policy import SafeFailure, validate_payload  # noqa: E402


def payload(host, alias, kind='start'):
    operation_id = str(uuid.uuid4())
    return {
        'operation_id': operation_id,
        'request': {'kind': kind, 'target': {'resource': 'agent', 'tenant_id': 'A', 'alias': alias},
                    'parameters': {}, 'expected_revision': 1, 'idempotency_key': f'reboot:{host}:{uuid.uuid4()}:{alias}'},
        'fleet_scope': {'operation_id': operation_id, 'host_id': host, 'scope_sha256': 'a' * 64,
                        'prepared_revision': 2, 'worker_id': 'runner', 'claim_token': str(uuid.uuid4()), 'claim_epoch': 1},
        'fenced_targets': [], 'previous_agents': [], 'desired_memberships': [],
    }


class RebootStartTest(unittest.TestCase):
    def test_enrolled_capability_comes_from_a_reboot_aware_policy(self):
        executor = pathlib.Path(__file__).resolve().parents[1] / 'cli' / 'fleet-executor.py'
        main = runpy.run_path(str(executor))['main']
        arguments = [str(executor), '--policy', 'fixture.json', '--capabilities']
        capability = {'available': True, 'actions': ['start'], 'placements': []}
        for opted_in in ('0', '1'):
            with self.subTest(opted_in=opted_in), StringIO() as output, redirect_stdout(output), \
                    patch.dict('os.environ', {'CAUCE_FLEET_ENROLLED_CAPABILITIES': opted_in}), \
                    patch.object(sys, 'argv', arguments), patch.dict(main.__globals__, {'load_policy': lambda _: {}}), \
                    patch('fleet_executor_templates.capabilities', return_value=capability.copy()):
                self.assertEqual(main(), 0)
                expected = {**capability, 'reboot_start': True} if opted_in == '1' else capability
                self.assertEqual(json.loads(output.getvalue()), expected)

    def test_accepts_exact_start_key_for_the_prepared_host_and_alias(self):
        operation = payload('h' * 64, 'a' * 64)
        self.assertIs(validate_payload(operation), operation)

    def test_rejects_key_outside_its_host_alias_or_action(self):
        wrong_host = payload('host', 'worker')
        wrong_host['fleet_scope']['host_id'] = 'other'
        wrong_alias = payload('host', 'worker')
        wrong_alias['request']['target']['alias'] = 'other'
        missing_scope = payload('host', 'worker')
        del missing_scope['fleet_scope']
        for operation in (wrong_host, wrong_alias, missing_scope, payload('host', 'worker', 'stop')):
            with self.subTest(operation=operation), self.assertRaises(SafeFailure):
                validate_payload(operation)


if __name__ == '__main__':
    unittest.main()
