#!/usr/bin/env python3
"""Product-local VT intake after specialist copies; no network or native fallback."""
import argparse
from copy import deepcopy
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import tempfile

if __package__:
    from .merge_thusd_vaulttracker import POLICY, POINTER, merge, read
else:
    from merge_thusd_vaulttracker import POLICY, POINTER, merge, read

ROOT = Path(__file__).resolve().parents[1]
FILES = ('thusd_backing.json', 'thusd_nav_history.json', 'thusd_coverage_history.json')


def atomic(path, body):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        f.write(body)
        pending = f.name
    os.replace(pending, path)


def wire(value):
    body = (json.dumps(value, indent=2, ensure_ascii=False, allow_nan=False) + '\n').encode()
    if any(marker in body for marker in (b'/home/', b'.private-reviews', b'"raw_rpc"', b'"private_holdings"')):
        raise ValueError('Private context in public Theo projection')
    return body


def unavailable(base, checked_at, last_good=None):
    """Clear all selected native fields; never leave freshly copied Peg values."""
    result = deepcopy(base)
    if result.get('asset_slug') != 'thusd':
        raise ValueError('Wrong Theo base')
    policy = json.loads(POLICY.read_text())
    values = {path: None for path in policy['allowed_paths']}
    values.update({
        '/backing_breakdown': [], '/backing/breakdown': [],
        '/asset_specific/tier1_supplies': {},
        '/asset_specific/vaulttracker_native_qualification': {
            'source_status': 'unavailable', 'source_clocks': {},
            'qualifications': {'current_native_observation_available': False},
            'history_status': 'Retained historical observations are not current native source health',
        },
        '/backing/on_chain_coverage_pct_is_fraction': True,
        '/backing/off_chain_backing_is_residual': True,
    })
    for path, value in values.items():
        keys = path[1:].split('/')
        parent = result
        for key in keys[:-1]:
            parent = parent.setdefault(key, {})
        parent[keys[-1]] = value
    result['native_source'] = {
        'owner': 'VaultTracker', 'status': 'unavailable',
        'consumer_checked_at': checked_at,
        'last_good_source_clocks': (last_good or {}).get('source_clocks'),
        'scope': 'Current native values withheld; no Peg native fallback',
    }
    return result


def sync(data_dir, state_dir, selector=None, now=None, reader=None):
    data_dir, state_dir = Path(data_dir), Path(state_dir)
    selector = Path(selector or ROOT / 'config/thusd_native_source.json')
    now = now or datetime.now(timezone.utc).isoformat()
    base = json.loads((data_dir / FILES[0]).read_text())
    cache_path = state_dir / 'last-good-bundle.json'
    try:
        cache = json.loads(cache_path.read_text()) if cache_path.exists() else None
        if cache is not None and not isinstance(cache, dict):
            cache = None
    except (OSError, ValueError):
        cache = None
    try:
        selection = json.loads(selector.read_text())
        if selection.get('schema_version') != 'bm-thusd-native-selection/1':
            raise ValueError('Invalid native selector')
        if selection.get('owner') == 'PegTracker' and selection.get('rollback_approved') is True:
            return {'status': 'explicit_legacy_rollback', 'source_calls': 0}
        if selection.get('owner') != 'VaultTracker' or selection.get('pointer') != str(POINTER):
            raise ValueError('Invalid selected VT source; no fallback')
        existing = {name: json.loads((data_dir / name).read_text())
                    for name in FILES[1:] if (data_dir / name).exists()}
        previous = {name: (cache or {}).get('files', {}).get(name, []) for name in FILES[1:]}
        view = (reader or read)(now=now, existing_public_histories=existing,
                               previous_public_histories=previous)
        projected = merge(base, view['financial_patch'], view['generation_id'])
        outputs = {FILES[0]: projected, **view['history_files']}
        if set(outputs) != set(FILES):
            raise ValueError('Incomplete Theo file group')
        status = view['status']
        accepted = dict(files=outputs, generation_id=view['generation_id'],
                        source_clocks=view['financial_patch']['source_clocks'])
    except (OSError, ValueError, KeyError, TypeError, ImportError) as error:
        status = 'native_unavailable'
        outputs = {FILES[0]: unavailable(base, now, cache)}
        for name in FILES[1:]:
            outputs[name] = deepcopy((cache or {}).get('files', {}).get(name, []))
        accepted = None
        error_type = type(error).__name__
    bodies = {name: wire(outputs[name]) for name in FILES}
    before = {name: (data_dir / name).read_bytes() if (data_dir / name).exists() else None for name in FILES}
    try:
        for name, body in bodies.items():
            atomic(data_dir / name, body)
    except OSError:
        for name, body in before.items():
            if body is None:
                (data_dir / name).unlink(missing_ok=True)
            else:
                atomic(data_dir / name, body)
        raise
    if accepted is not None:
        atomic(cache_path, wire(accepted))
    receipt = dict(status=status, checked_at=now, source_calls=0,
                   generation_id=accepted['generation_id'] if accepted else None)
    if accepted is None:
        receipt['error_type'] = error_type
    atomic(state_dir / 'last-attempt.json', wire(receipt))
    return receipt


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--data-dir', type=Path, default=ROOT / 'data')
    parser.add_argument('--state-dir', type=Path, default=ROOT / '.private-reviews/thusd-vt-consumer')
    args = parser.parse_args()
    print(json.dumps(sync(args.data_dir, args.state_dir)))
