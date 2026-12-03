import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tools import sync_thusd_native as subject


class SyncTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.data = self.root / 'data'; self.data.mkdir()
        self.state = self.root / 'state'
        self.selector = self.root / 'selection.json'
        self.selector.write_text(json.dumps({'schema_version': 'bm-thusd-native-selection/1',
                                            'owner': 'VaultTracker', 'pointer': str(subject.POINTER)}))
        self.base = {'asset_slug': 'thusd', 'timestamp': 'market-envelope',
                     'summary': {'total_supply': 999}, 'peg': {'market_price': 0.99},
                     'issuer': {'score': 5.5}, 'backing': {'backing_score': 2.5},
                     'asset_specific': {'guardrails': {'as_of': 'old-control-clock'}}}
        self.write_base()
        for name in subject.FILES[1:]:
            (self.data / name).write_text('[{"timestamp":"old-history"}]')
        policy = json.loads(subject.POLICY.read_text())
        values = {path: None for path in policy['allowed_paths']}
        values['/summary/total_supply'] = 100
        values['/asset_specific/tier1_supplies'] = {}
        values['/asset_specific/vaulttracker_native_qualification'] = {}
        self.view = {'generation_id': 'a'*64, 'status': 'within_policy',
                     'financial_patch': {'schema_version': 'vt-theo-native-financial-patch/1',
                                         'identity': policy['identity'], 'patch': values,
                                         'source_clocks': {'ethereum': {'block_time': 'native-clock'}}},
                     'history_files': {name: [{'timestamp': 'native-point'}] for name in subject.FILES[1:]}}

    def write_base(self):
        (self.data / subject.FILES[0]).write_text(json.dumps(self.base))

    def run_sync(self, reader):
        return subject.sync(self.data, self.state, self.selector, 'consumer-check', reader)

    def test_success_then_failure_clears_native_preserves_specialists(self):
        self.assertEqual(self.run_sync(lambda **kw: self.view)['status'], 'within_policy')
        self.write_base()  # Simulate the normal generic Peg copy before intake.
        def failed(**kw):
            raise ValueError('source unavailable')
        self.assertEqual(self.run_sync(failed)['status'], 'native_unavailable')
        doc = json.loads((self.data / subject.FILES[0]).read_text())
        self.assertIsNone(doc['summary']['total_supply'])
        self.assertEqual(doc['peg'], self.base['peg'])
        self.assertEqual(doc['issuer'], self.base['issuer'])
        self.assertEqual(doc['backing']['backing_score'], 2.5)
        self.assertEqual(doc['timestamp'], 'market-envelope')
        self.assertEqual(doc['native_source']['last_good_source_clocks'], {'ethereum': {'block_time': 'native-clock'}})
        self.assertEqual(json.loads((self.data / subject.FILES[1]).read_text()), [{'timestamp': 'native-point'}])

    def test_missing_selector_cannot_reopen_peg(self):
        self.selector.unlink()
        result = self.run_sync(lambda **kw: self.fail('reader must not run'))
        self.assertEqual(result['status'], 'native_unavailable')
        doc = json.loads((self.data / subject.FILES[0]).read_text())
        self.assertIsNone(doc['summary']['total_supply'])
        self.assertFalse(doc['asset_specific']['vaulttracker_native_qualification']['qualifications']['current_native_observation_available'])

    def test_prior_full_rows_reach_producer_when_current_source_rolls(self):
        old = {'timestamp': 'old', 'exit_mark': {'output': 99}}
        for name in self.view['history_files']:
            self.view['history_files'][name] = [old]
        self.run_sync(lambda **kw: self.view)
        new = {'timestamp': 'new', 'exit_mark': {'output': 98}}
        for name in subject.FILES[1:]:
            (self.data / name).write_text(json.dumps([new]))
        def producer(**kw):
            for name in subject.FILES[1:]:
                self.assertEqual(kw['previous_public_histories'][name], [old])
                self.assertEqual(kw['existing_public_histories'][name], [new])
            return {**self.view, 'history_files': {
                name: kw['previous_public_histories'][name] + kw['existing_public_histories'][name]
                for name in subject.FILES[1:]}}
        self.run_sync(producer)
        for name in subject.FILES[1:]:
            self.assertEqual(json.loads((self.data / name).read_text()), [old, new])

    def test_file_group_rolls_back_on_partial_io_failure(self):
        before = {name: (self.data / name).read_bytes() for name in subject.FILES}
        original = subject.atomic
        calls = 0
        def fail_second(path, body):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise OSError('synthetic write failure')
            return original(path, body)
        with patch.object(subject, 'atomic', fail_second):
            with self.assertRaises(OSError):
                self.run_sync(lambda **kw: self.view)
        self.assertEqual(before, {name: (self.data / name).read_bytes() for name in subject.FILES})


if __name__ == '__main__':
    unittest.main()
