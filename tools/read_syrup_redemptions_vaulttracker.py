"""Read-only VT redemption adapter. Not wired to the publisher until cutover acceptance."""
import argparse
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import sys

POINTER = Path('/home/danger/VaultTracker/data/runtime/syrup-redemptions/feed/current.json')

CONSUMER_MAX_AGE_SECONDS = 7200  # Preserve the current BM dashboard's two-hour limit.
POOLS = {
    'syrupusdc': '0x80ac24aa929eaf5013f6436cda2a7ba190f5cc0b',
    'syrupusdt': '0x356b8d89c1e1239cbbb9de4815c39a1474d5ba7d',
}


def project(client, slug, now):
    """Hash/identity checks live in the VT client; retain stricter BM freshness."""
    if slug not in POOLS:
        raise ValueError('Exact Syrup product required')
    view = client.read(slug, now)
    if view['status'] != 'within_policy' or view.get('record') is None:
        raise ValueError('VT redemption observation unavailable')
    record = view['record']
    if (record['asset_slug'] != slug or record['pool'] != POOLS[slug]
            or record['vault_id'] != 'eip155:1:' + POOLS[slug]
            or record['share_decimals'] != 6 or record['asset_decimals'] != 6):
        raise ValueError('VT redemption identity mismatch')
    if not 0 <= float(view['source_age_seconds']) <= CONSUMER_MAX_AGE_SECONDS:
        raise ValueError('Outside BM redemption freshness limit')
    from vaulttracker.syrup_redemption_feed import legacy_projection
    output = legacy_projection(record)
    if any(value is not None and not math.isfinite(value) for value in
           (output[k] for k in ('pool_cash', 'queued_shares', 'queued_assets',
                               'cash_coverage_pct', 'additional_funding_needed',
                               'queue_supply_pct'))):
        raise ValueError('Nonfinite display conversion')
    output['vaulttracker_generation'] = view['generation_id']
    output['source_age_policy_seconds'] = CONSUMER_MAX_AGE_SECONDS
    output['source_identity'] = 'vaulttracker:syrup-redemptions'
    return output


def read(pointer, slug, now):
    from vaulttracker.syrup_redemption_feed import SyrupRedemptionClient
    return project(SyrupRedemptionClient(pointer), slug, now)


def sync_selected(selector, data_dir, now=None):
    """Selected VT never falls back to a native BM collection on failure."""
    sys.path.insert(0, '/home/danger/VaultTracker/src')
    selector, data_dir = Path(selector), Path(data_dir)
    now = now or datetime.now(timezone.utc).isoformat()
    failed = False
    try:
        selection = json.loads(selector.read_text())
        if (selection.get('schema_version') != 'bm-vt-syrup-redemptions-selection/1'
                or selection.get('source') != 'VaultTracker'
                or selection.get('pointer') != str(POINTER)
                or selection.get('consumer_max_age_seconds') != CONSUMER_MAX_AGE_SECONDS):
            raise ValueError('Invalid selected source')
        from vaulttracker.syrup_redemption_feed import SyrupRedemptionClient
        client = SyrupRedemptionClient(POINTER)
    except (ImportError, OSError, ValueError, KeyError, TypeError):
        client = None
    for slug in POOLS:
        path = data_dir / (slug + '_redemptions.json')
        try:
            if client is None:
                raise ValueError('Selected source unavailable')
            observation = project(client, slug, now)
        except (ImportError, OSError, ValueError, KeyError, TypeError, OverflowError):
            failed = True
            observation = dict(schema_version=1, asset_slug=slug, status='unavailable',
                source_owner='VaultTracker', source_identity='vaulttracker:syrup-redemptions',
                attempted_at=now, reason='Selected VT evidence unavailable; no native fallback')
        if path.exists():
            try:
                previous = json.loads(path.read_text())
                if previous.get('status') == 'ok':
                    _atomic(selector.parent / (slug + '-last-good.json'), previous)
            except (OSError, ValueError, TypeError):
                pass
        _atomic(path, observation)
        backing_path = data_dir / (slug + '_backing.json')
        if backing_path.exists():
            backing = json.loads(backing_path.read_text())
            backing.setdefault('asset_specific', {})['redemptions'] = observation
            _atomic(backing_path, backing)
    return 1 if failed else 0


def _atomic(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + '.tmp')
    temporary.write_text(json.dumps(value, indent=2, allow_nan=False) + '\n')
    temporary.replace(path)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--feed', type=Path, required=True)
    parser.add_argument('--output-dir', type=Path, required=True)
    parser.add_argument('--now', default=None)
    args = parser.parse_args()
    # Explicit candidate only. No selector, source collection, scheduling or publication.
    sys.path.insert(0, '/home/danger/VaultTracker/src')
    now = args.now or datetime.now(timezone.utc).isoformat()
    candidates = {slug: read(args.feed, slug, now) for slug in POOLS}
    args.output_dir.mkdir(parents=True, exist_ok=True)
    for slug, body in candidates.items():
        path = args.output_dir / (slug + '_redemptions.json')
        temporary = path.with_suffix('.tmp')
        temporary.write_text(json.dumps(body, indent=2, allow_nan=False) + '\n')
        temporary.replace(path)
    print('Projected two VT redemption candidates; no collector or route changed.')
