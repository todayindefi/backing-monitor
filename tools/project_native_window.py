#!/usr/bin/env python3
"""Project supported secondary diagnostics from the existing Peg normal feed."""
import copy

def project_native_window(target, source):
    # Never write headline rate fields. Preserve the supported source object whole.
    for key in ('native_24h_diagnostic', 'native_24h_warning', 'native_24h_consumption_status'):
        target.pop(key, None)
        if key in source:
            target[key] = copy.deepcopy(source[key])
    return target


def current_window_row(symbol):
    """Read the existing producer through its strict maintained qualifier."""
    import sys
    from datetime import datetime, timezone
    from pathlib import Path
    sys.dont_write_bytecode = True
    sys.path.insert(0, '/home/danger/PegTracker')
    slug = {'sUSDS': 'susds', 'sUSDAi': 'susdai'}[symbol]
    pointer = Path('/home/danger/VaultTracker/data/runtime/yield-wrappers-native') / slug / 'feed/current.json'
    at = datetime.now(timezone.utc).isoformat()
    try:
        from vaulttracker_native_client import read_candidate
        reference = read_candidate(symbol, pointer, at=at)
        diagnostic = reference['native_24h_diagnostic']
        return {
            'native_24h_diagnostic': diagnostic,
            'native_24h_warning': diagnostic.get('warning', 'Sparse native endpoint diagnostic; cash return unverified.'),
            'native_24h_consumption_status': 'diagnostic_only',
        }
    except (ImportError, ValueError, KeyError, OSError, TypeError) as error:
        return {
            'native_24h_diagnostic': {'status': 'unavailable', 'reason': str(error)},
            'native_24h_warning': 'Current native window unavailable; headline yield remains unqualified.',
            'native_24h_consumption_status': 'withheld_window_stale_or_unavailable',
        }

if __name__ == '__main__':
    import argparse
    import json
    import os
    import tempfile
    from pathlib import Path

    parser = argparse.ArgumentParser()
    parser.add_argument('--source', type=Path, default=Path('/home/danger/PegTracker/data/peg_tracker_latest_usd.json'))
    parser.add_argument('--data-dir', type=Path, default=Path('data'))
    args = parser.parse_args()
    for symbol, slug in [('sUSDS', 'susds'), ('sUSDAi', 'susdai')]:
        target = args.data_dir / (slug + '_backing.json')
        if not target.exists():
            continue
        document = json.loads(target.read_text())
        project_native_window(document, current_window_row(symbol))
        descriptor, temporary = tempfile.mkstemp(prefix='.' + slug, dir=target.parent)
        try:
            with os.fdopen(descriptor, 'w') as stream:
                json.dump(document, stream, indent=2)
                stream.write('\n')
            os.replace(temporary, target)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
