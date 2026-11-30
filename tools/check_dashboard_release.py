#!/usr/bin/env python3
"""CI gate for managed and newly added dashboards, without gating legacy data updates."""
import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path
from check_dashboard_content import ROOT,check


def git(*args):
    return subprocess.run(['git','-C',str(ROOT),*args],check=True,capture_output=True,text=True).stdout


def run(base=None):
    registry=json.loads((ROOT/'config/dashboard_content_receipts.json').read_text())
    errors=[];statuses={}
    for slug,ref in registry.items():
        path=ROOT/ref;receipt=json.loads(path.read_text());result=check(receipt);statuses[slug]=result['status']
        errors.extend(slug+': '+e for e in result['errors'])
        hashes=receipt.get('frontend_artifacts',{})
        if not hashes:errors.append(slug+': no reviewed frontend hashes')
        bound=receipt.get('cache_bound_assets')
        if bound:
            doc=(ROOT/bound['document']).read_text()
            for name in bound['assets']:
                asset=ROOT/name;token=hashlib.sha256(asset.read_bytes()).hexdigest()[:12]
                if asset.name+'?v='+token not in doc:errors.append(slug+': stale content-bound asset URL: '+name)

        for name,digest in hashes.items():
            p=(ROOT/name).resolve()
            if not p.is_relative_to(ROOT) or not p.is_file() or hashlib.sha256(p.read_bytes()).hexdigest()!=digest:
                errors.append(slug+': frontend changed without updated content/browser receipt: '+name)
    if base:
        changed=git('diff','--name-only','--diff-filter=A',base,'HEAD').splitlines()
        for name in changed:
            m=re.fullmatch(r'(?:previews|vaults)/([^/]+)/index.html',name)
            if m and m[1] not in registry:errors.append(m[1]+': new dashboard has no content receipt')
        try:old=json.loads(git('show',base+':data/assets.json'))
        except subprocess.CalledProcessError:old=[]
        current=json.loads((ROOT/'data/assets.json').read_text());prior={a['slug']:a for a in old}
        for a in current:
            slug=a['slug'];was=prior.get(slug)
            if was is None and slug not in registry:errors.append(slug+': new asset dashboard has no content receipt')
            if a.get('published') is True and (was is None or was.get('published') is not True) and statuses.get(slug)!='complete':
                errors.append(slug+': production promotion requires complete content receipt')
    return {'errors':errors,'managed_dashboards':statuses}


if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--base');a=p.parse_args();r=run(a.base);print(json.dumps(r,indent=2));raise SystemExit(bool(r['errors']))
