"""Preserve a rejected scheduled data commit, then resume from approved remote main.

No fetch, collection, push, reset, stash or cherry-pick. Caller holds publisher lock.
Only machine-titled data-only commits qualify; other work always fails closed.
"""
import argparse
import datetime
import hashlib
import json
import subprocess
from pathlib import Path


def git(root, *args):
    return subprocess.check_output(['git', '-C', str(root), *args], text=True).strip()


def allowed(path):
    return (path.startswith('data/') or path == 'previews/sswanusd/data/dashboard.json'
            or path.startswith('previews/swanusd/data/'))


def recover(root):
    root = Path(root).resolve()
    if git(root, 'branch', '--show-current') != 'main':
        raise ValueError('Publisher must be on main')
    before, remote = git(root, 'rev-parse', 'HEAD'), git(root, 'rev-parse', 'origin/main')
    if before == remote:
        return {'status': 'already_aligned', 'head': before}
    # Do not absorb staged changes, untracked work or dirty outputs. sync.log is
    # an append-only runtime log, preserved byte-for-byte across branch switches.
    if git(root, 'diff', '--cached', '--name-only'):
        raise ValueError('Staged work requires review')
    dirty = git(root, 'diff', '--name-only').splitlines()
    if any(path != 'sync.log' for path in dirty):
        raise ValueError('Uncommitted work requires review')
    if git(root, 'ls-files', '--others', '--exclude-standard'):
        raise ValueError('Untracked work requires review')
    local = git(root, 'rev-list', '--reverse', 'origin/main..HEAD').splitlines()
    if not local:
        return {'status': 'fast_forward_available', 'head': before, 'remote': remote}
    paths = set()
    for commit in local:
        if len(git(root, 'rev-list', '--parents', '-n', '1', commit).split()) != 2:
            raise ValueError('Merge commit requires review')
        if not git(root, 'show', '-s', '--format=%s', commit).startswith('Update backing '):
            raise ValueError('Non-scheduled commit requires review')
        changed = git(root, 'diff-tree', '--no-commit-id', '--name-only', '-r', commit).splitlines()
        if not changed or any(not allowed(path) for path in changed):
            raise ValueError('Non-data commit requires review')
        paths.update(changed)
    log = root/'sync.log'
    digest = hashlib.sha256(log.read_bytes()).hexdigest() if log.exists() else None
    name = 'publisher-unpublished-' + datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%S') + '-' + before[:12]
    # Naming rather than resetting retains the entire unpublished history. A
    # branch-switch error leaves a reachable history and fails before collection.
    git(root, 'switch', '--detach', 'origin/main')
    git(root, 'branch', '-m', 'main', name)
    git(root, 'switch', '-c', 'main', '--track', 'origin/main')
    if digest is not None and hashlib.sha256(log.read_bytes()).hexdigest() != digest:
        raise ValueError('Runtime log changed during guarded recovery')
    if git(root, 'rev-parse', name) != before or git(root, 'rev-parse', 'HEAD') != remote:
        raise ValueError('Recovery ancestry verification failed')
    return {'status': 'preserved_scheduled_commit_and_aligned', 'archived_branch': name,
            'archived_head': before, 'approved_remote_head': remote, 'unpublished_commits': local,
            'preserved_paths': sorted(paths), 'sync_log_sha256': digest,
            'network_calls': 0, 'collector_calls': 0}


if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--repository', type=Path, required=True)
    args = p.parse_args()
    try:
        print(json.dumps(recover(args.repository), sort_keys=True))
    except (ValueError, subprocess.CalledProcessError, OSError) as exc:
        print(json.dumps({'status': 'blocked_requires_review', 'error_type': type(exc).__name__}))
        raise SystemExit(1)
