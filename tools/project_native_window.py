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
    rows = json.loads(args.source.read_text())
    for symbol, slug in [('sUSDS', 'susds'), ('sUSDAi', 'susdai')]:
        target = args.data_dir / (slug + '_backing.json')
        if not target.exists():
            continue
        document = json.loads(target.read_text())
        project_native_window(document, rows.get(symbol, {}))
        descriptor, temporary = tempfile.mkstemp(prefix='.' + slug, dir=target.parent)
        try:
            with os.fdopen(descriptor, 'w') as stream:
                json.dump(document, stream, indent=2)
                stream.write('\n')
            os.replace(temporary, target)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
