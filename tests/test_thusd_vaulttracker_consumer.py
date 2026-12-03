import copy
import json
from pathlib import Path
import unittest
from tools.merge_thusd_vaulttracker import merge, read, POLICY


class FinancialBoundaryTests(unittest.TestCase):
    def setUp(self):
        self.policy = json.loads(POLICY.read_text())
        self.base = {'asset_slug': 'thusd', 'timestamp': 'old-envelope',
                     'issuer': {'score': 5.5, 'date': 'original'},
                     'peg': {'market_price': 0.998, 'as_of': 'market-clock'},
                     'backing': {'backing_score': 2.5, 'backing_score_source': 'RA'},
                     'asset_specific': {'guardrails': {'clock': 'control-clock'},
                                        'tier2_peg_nav': {'dex_peg': {'price': 0.998}}}}
        self.financial = {'schema_version': 'vt-theo-native-financial-patch/1',
                          'identity': copy.deepcopy(self.policy['identity']),
                          'source_clocks': {'ethereum': {'block_time': 'native-clock'}},
                          'coverage_status': 'partial',
                          'patch': {p: None for p in self.policy['allowed_paths']}}
        self.financial['patch']['/asset_specific/tier1_supplies'] = {}
        self.financial['patch']['/asset_specific/vaulttracker_native_qualification'] = {}

    def test_preserves_grades_specialists_clocks_and_input(self):
        original = copy.deepcopy(self.base)
        result = merge(self.base, self.financial, 'a'*64)
        self.assertEqual(self.base, original)
        for key in ('issuer', 'peg', 'timestamp'):
            self.assertEqual(result[key], original[key])
        self.assertEqual(result['backing']['backing_score'], 2.5)
        self.assertEqual(result['backing']['backing_score_source'], 'RA')
        self.assertEqual(result['asset_specific']['guardrails'], original['asset_specific']['guardrails'])
        self.assertEqual(result['asset_specific']['tier2_peg_nav']['dex_peg'], {'price': 0.998})

    def test_unknown_is_not_leftover_or_zero(self):
        self.base['summary'] = {'total_supply': 100}
        result = merge(self.base, self.financial, 'a'*64)
        self.assertIsNone(result['summary']['total_supply'])

    def test_unapproved_path_identity_or_incomplete_group_rejected(self):
        for change in (lambda f: f['patch'].update({'/backing/backing_score': 10}),
                       lambda f: f['identity'].update(chain_id=42161),
                       lambda f: f['patch'].pop('/summary/total_supply')):
            f = copy.deepcopy(self.financial); change(f)
            with self.assertRaises(ValueError):
                merge(self.base, f, 'a'*64)

    def test_missing_generation_or_clock_rejected(self):
        with self.assertRaises(ValueError):
            merge(self.base, self.financial, 'not-a-generation')
        self.financial['source_clocks'] = {}
        with self.assertRaises(ValueError):
            merge(self.base, self.financial, 'a'*64)

    def test_native_unavailable_reader_does_not_open_fallback(self):
        for status in ('last_good_basic_withheld', 'last_good_after_failed_normal_build'):
            class Client:
                def __init__(self, pointer):
                    pass
                def read(self, now=None):
                    return {'status': status, 'record': None}
            with self.assertRaisesRegex(ValueError, 'no legacy fallback'):
                read(client_factory=Client)

    def test_client_hash_failure_propagates(self):
        def client(pointer):
            raise ValueError('hash mismatch')
        with self.assertRaisesRegex(ValueError, 'hash mismatch'):
            read(client_factory=client)


if __name__ == '__main__':
    unittest.main()
