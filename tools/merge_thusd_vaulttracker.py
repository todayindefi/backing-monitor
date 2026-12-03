"""Apply an accepted VT financial projection without producing measurements.

Inactive pure consumer helper. Source client, scheduling and production selection
must pass their separate gates before this helper is wired to the publisher.
"""
from copy import deepcopy
import json
from pathlib import Path
import sys

POLICY = Path(__file__).resolve().parents[1] / 'config/thusd_vaulttracker_fields.json'
POINTER = Path('/home/danger/VaultTracker/data/runtime/thusd-native-migration/normal/feed/current.json')


def read(pointer=POINTER, now=None, client_factory=None, existing_public_histories=None,
         previous_public_histories=None):
    if client_factory is None:
        sys.path.insert(0, '/home/danger/VaultTracker/src')
        from vaulttracker.thusd_feed import TheoClient
        client_factory = TheoClient
    result = client_factory(pointer).read(now=now)
    if result.get('status') not in (
            'within_policy', 'within_policy_source_clock_warning', 'partial_remote_withheld'):
        raise ValueError('VT Theo native observation unavailable; no legacy fallback')
    record = result.get('record')
    if not isinstance(record, dict) or record.get('schema_version') != 'vt-theo-native-bundle/1':
        raise ValueError('Invalid VT Theo native bundle')
    histories = result.get('normal_history_files')
    if existing_public_histories is not None:
        from vaulttracker.thusd_feed import normal_history_files, merge_legacy_rows
        if previous_public_histories:
            existing_public_histories = {
                name: merge_legacy_rows(previous_public_histories.get(name, []), rows)[0]
                for name, rows in existing_public_histories.items()
            }
        histories = normal_history_files(record, existing_public_histories=existing_public_histories)
    if (not isinstance(histories, dict)
            or set(histories) != {'thusd_nav_history.json', 'thusd_coverage_history.json'}
            or any(not isinstance(rows, list) for rows in histories.values())):
        raise ValueError('VT Theo normal history group incomplete')
    return {'generation_id': result['generation_id'], 'status': result['status'],
            'financial_patch': deepcopy(record['financial_patch']),
            'coverage_history': deepcopy(record['coverage_history']),
            'nav_history': deepcopy(record['nav_history']),
            'history_files': deepcopy(histories)}


def merge(base, financial, generation_id, policy=None):
    policy = policy or json.loads(POLICY.read_text())
    if (base.get('asset_slug') != 'thusd'
            or financial.get('schema_version') != 'vt-theo-native-financial-patch/1'
            or financial.get('identity') != policy['identity']):
        raise ValueError('Exact Theo thUSD consumer identity required')
    patch = financial.get('patch')
    if not isinstance(patch, dict) or not patch:
        raise ValueError('Empty VT financial patch')
    allowed = set(policy['allowed_paths'])
    if set(patch) - allowed:
        raise ValueError('Unapproved financial path; no grade/market/control overwrite')
    required = allowed - {'/backing/as_of'}
    if not required.issubset(patch):
        raise ValueError('Incomplete native replacement; no leftover legacy scalars')
    if (not isinstance(generation_id, str) or len(generation_id) != 64
            or any(c not in '0123456789abcdef' for c in generation_id)):
        raise ValueError('Immutable VT generation required')
    clocks = financial.get('source_clocks')
    if not isinstance(clocks, dict) or not clocks.get('ethereum'):
        raise ValueError('Native source clocks missing')
    result = deepcopy(base)
    for path, value in patch.items():
        keys = path.removeprefix('/').split('/')
        parent = result
        for key in keys[:-1]:
            if key not in parent:
                parent[key] = {}
            if not isinstance(parent[key], dict):
                raise ValueError('Incompatible financial projection shape')
            parent = parent[key]
        parent[keys[-1]] = deepcopy(value)
    result['native_source'] = {
        'owner': 'VaultTracker', 'generation_id': generation_id,
        'source_clocks': deepcopy(clocks),
        'scope': 'Basic native quantities and selected reserve book marks; not global assurance or executable capacity',
        'coverage_status': financial.get('coverage_status'),
        'exact_decimal_values': deepcopy(financial.get('exact_decimal_values', {})),
    }
    return result
