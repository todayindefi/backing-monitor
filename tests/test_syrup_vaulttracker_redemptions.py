"""Migration boundaries using a frozen public protocol-only native fixture."""
import copy
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, '/home/danger/VaultTracker/src')
spec = importlib.util.spec_from_file_location('vt_redemptions_adapter',
    ROOT / 'tools/read_syrup_redemptions_vaulttracker.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
FIXTURE = json.loads((ROOT / 'specs/reviews/syrup-vt-redemption-migration-2026-12-02/public-native-fixture-v1.json').read_text())


class VTSourceBoundaries(unittest.TestCase):
    def setUp(self):
        self.record = copy.deepcopy(FIXTURE['records']['syrupusdc'])
        self.view = {'status': 'within_policy', 'source_age_seconds': '60',
                     'generation_id': FIXTURE['generation_id'], 'record': self.record}
        self.client = Mock()
        self.client.read.return_value = self.view

    def test_numeric_legacy_display_preserves_native_raw_and_clocks(self):
        value = module.project(self.client, 'syrupusdc', 'test-clock')
        self.assertIsInstance(value['pool_cash'], float)
        self.assertEqual(value['pool_cash_raw'], self.record['pool_cash_raw'])
        self.assertEqual(value['block_timestamp'], self.record['block_timestamp'])
        self.assertEqual(value['source_native'], self.record['source'])
        self.assertIsNone(value['executable_capacity'])
        self.assertFalse(value['claimant_payout_verified'])

    def test_vt_three_hour_policy_does_not_relax_bm_two_hour_policy(self):
        self.view['source_age_seconds'] = '7201'
        with self.assertRaises(ValueError):
            module.project(self.client, 'syrupusdc', 'test-clock')

    def test_source_failure_future_and_stale_do_not_fall_back(self):
        for status in ['missing', 'future_clock', 'stale', 'last_good_after_failed_attempt']:
            self.view['status'] = status
            with self.assertRaises(ValueError):
                module.project(self.client, 'syrupusdc', 'test-clock')

    def test_wrong_identity_or_units_rejected(self):
        for field, value in [('asset_slug', 'syrupusdt'), ('share_decimals', 18),
                             ('asset_decimals', 18)]:
            old = self.record[field]
            self.record[field] = value
            with self.assertRaises(ValueError):
                module.project(self.client, 'syrupusdc', 'test-clock')
            self.record[field] = old

    def test_nonfinite_display_value_is_not_published(self):
        self.record['pool_cash'] = 'NaN'
        with self.assertRaises(ValueError):
            module.project(self.client, 'syrupusdc', 'test-clock')

    def test_selected_failure_publishes_unavailable_preserving_lastgood_and_other_axes(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            selector = root / 'private/selector.json'
            selector.parent.mkdir()
            selector.write_text('{"schema_version":"invalid"}')
            data = root / 'data'
            data.mkdir()
            old = {'status': 'ok', 'block_number': 123, 'pool_cash': 7}
            (data / 'syrupusdc_redemptions.json').write_text(json.dumps(old))
            base = {'timestamp': 'original-clock', 'scores': {'overall': 5},
                    'asset_specific': {'other': 'preserve', 'redemptions': old}}
            (data / 'syrupusdc_backing.json').write_text(json.dumps(base))
            with patch.object(module, 'project', side_effect=AssertionError('No source/fallback')):
                self.assertEqual(module.sync_selected(selector, data, 'test-clock'), 1)
            current = json.loads((data / 'syrupusdc_backing.json').read_text())
            self.assertEqual(current['timestamp'], base['timestamp'])
            self.assertEqual(current['scores'], base['scores'])
            self.assertEqual(current['asset_specific']['other'], 'preserve')
            unavailable = current['asset_specific']['redemptions']
            self.assertEqual(unavailable['status'], 'unavailable')
            self.assertNotIn('pool_cash', unavailable)
            self.assertEqual(json.loads((selector.parent / 'syrupusdc-last-good.json').read_text()), old)

    def test_selected_success_writes_only_vt_redemption_projection(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            selector = root / 'selector.json'
            selector.write_text(json.dumps(dict(schema_version='bm-vt-syrup-redemptions-selection/1',
                source='VaultTracker', pointer=str(module.POINTER), consumer_max_age_seconds=7200)))
            data = root / 'data'
            with patch('vaulttracker.syrup_redemption_feed.SyrupRedemptionClient'), \
                    patch.object(module, 'project', side_effect=lambda c, s, n: {'status': 'ok', 'asset_slug': s, 'source_owner': 'VaultTracker'}):
                self.assertEqual(module.sync_selected(selector, data, 'test-clock'), 0)
            for slug in module.POOLS:
                self.assertEqual(json.loads((data / (slug + '_redemptions.json')).read_text())['source_owner'], 'VaultTracker')

    def test_publisher_entrypoint_skips_native_rpc_when_vt_selected(self):
        reader_spec = importlib.util.spec_from_file_location('legacy_redemption_entrypoint',
            ROOT / 'tools/refresh_syrup_redemptions.py')
        reader = importlib.util.module_from_spec(reader_spec)
        reader_spec.loader.exec_module(reader)
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            selection = root / '.private-reviews/syrup-redemptions-vt-route/selector.json'
            selection.parent.mkdir(parents=True)
            selection.write_text('{}')
            with patch.object(reader, 'ROOT', root), \
                    patch.object(reader, 'RPC', side_effect=AssertionError('Native RPC must not run')), \
                    patch.object(module, 'sync_selected', return_value=1) as sync, \
                    patch.dict(sys.modules, {'read_syrup_redemptions_vaulttracker': module}), \
                    patch.object(sys, 'argv', ['refresh_syrup_redemptions.py', '--data-dir', str(root / 'data')]):
                self.assertEqual(reader.main(), 1)
                sync.assert_called_once()

    def test_missing_selector_cannot_reopen_duplicate_collection(self):
        reader_spec = importlib.util.spec_from_file_location('missing_selector_entrypoint',
            ROOT / 'tools/refresh_syrup_redemptions.py')
        reader = importlib.util.module_from_spec(reader_spec)
        reader_spec.loader.exec_module(reader)
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(reader, 'ROOT', Path(folder)), \
                patch.object(reader, 'RPC', side_effect=AssertionError('No automatic native fallback')), \
                patch.object(module, 'sync_selected', return_value=1) as sync, \
                patch.dict(sys.modules, {'read_syrup_redemptions_vaulttracker': module}), \
                patch.object(sys, 'argv', ['refresh_syrup_redemptions.py', '--data-dir', folder]):
            self.assertEqual(reader.main(), 1)
            sync.assert_called_once()

    def test_explicit_approved_legacy_rollback_remains_available(self):
        reader_spec = importlib.util.spec_from_file_location('rollback_entrypoint',
            ROOT / 'tools/refresh_syrup_redemptions.py')
        reader = importlib.util.module_from_spec(reader_spec)
        reader_spec.loader.exec_module(reader)
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            selection = root / '.private-reviews/syrup-redemptions-vt-route/selector.json'
            selection.parent.mkdir(parents=True)
            selection.write_text(json.dumps(dict(schema_version='bm-vt-syrup-redemptions-selection/1',
                source='BackingMonitorLegacy', rollback_approved=True)))
            with patch.object(reader, 'ROOT', root), patch.object(reader, 'RPC') as rpc, \
                    patch.object(reader, 'observe', return_value={'status': 'ok'}), \
                    patch.object(sys, 'argv', ['refresh_syrup_redemptions.py', '--data-dir', folder]):
                self.assertEqual(reader.main(), 0)
                self.assertEqual(rpc.call_count, 2)


if __name__ == '__main__':
    unittest.main()
