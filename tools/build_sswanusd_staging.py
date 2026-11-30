#!/usr/bin/env python3
"""Sanitized staging projection from the existing exact VT export. No network calls."""
import argparse
import json
import os
import sys
import tempfile
from datetime import datetime, timezone
from decimal import Decimal, localcontext
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VAULT_ID = 'eip155:1:0xfa80c7349cc2357c42a64c2954b24b1a61c29435'
POINTER = Path('/home/danger/VaultTracker/data/sswanusd-review/feed/current.json')


def quantity(q):
    if q['decimals'] != 18 or q['value_status'] != 'observed':
        raise ValueError('Unqualified wrapper quantity')
    with localcontext() as ctx:
        ctx.prec = 80
        return Decimal(q['raw']) / Decimal(10**18)


def project_record(record):
    if record['vault_id'] != VAULT_ID:
        raise ValueError('Wrong deployment')
    if record['asset_registry'][0]['address'].lower() != '0x9bf2b2f57a2968a0e81546ed50cbbbb7c9d6e05e':
        raise ValueError('Wrong underlying')
    a = record['accounting']
    nodes = {n['id']: n for n in record['exposure_graph']['nodes']}
    held, pending, assets = quantity(nodes['held_coin']['quantity']), quantity(nodes['pending_interest']['quantity']), quantity(a['reported_total_assets'])
    with localcontext() as ctx:
        ctx.prec = 80
        if held + pending != assets:
            raise ValueError('Custody reconciliation mismatch')
    return {k: str(v) for k, v in {'shares':quantity(a['share_supply']), 'assets_swanusd':assets,
        'held_swanusd':held,'pending_interest_swanusd':pending,'nav_swanusd_per_share':quantity(a['native_nav_per_share'])}.items()}


def build(target, now=None, pointer=POINTER, assessment=None):
    sys.dont_write_bytecode = True
    sys.path.insert(0, '/home/danger/VaultTracker/src')
    from vaulttracker.client import VaultClient
    now = now or datetime.now(timezone.utc).isoformat()
    client = VaultClient(pointer)
    view = client.get_vault(VAULT_ID, now, allow_stale=True)
    coverage = client.get_sswanusd_coverage(VAULT_ID, now)
    if view['generation_id'] != coverage['generation_id'] or view['record'] is None:
        raise ValueError('Missing or mixed-generation VT export')
    cov = coverage['coverage']
    if cov is None:
        raise ValueError('Stale or unavailable source; retain last-good dashboard with original clocks')
    source = cov['source']
    amounts = project_record(view['record'])
    history = []
    for row in client.get_history(VAULT_ID)['states']:
        if row.get('record'):
            history.append({'observed_at':row['observed_at'], **project_record(row['record'])})
    doc = {'schema':'sswanusd-staging-dashboard/1','asset':'sSwanUSD','vault_id':VAULT_ID,
        'underlying':'0x9bf2b2f57a2968a0e81546ed50cbbbb7c9d6e05e','production':False,
        'assessment':assessment or json.loads((ROOT/'config/sswanusd_staging_assessment.json').read_text()),
        'financial':{'owner':'VaultTracker','observation_owner':'PegTracker', 'source':{k:source[k] for k in ['block_number','block_time','retrieved_at']},
            'status':view['status'],'generation':view['generation_id'],**amounts,'custody_residual_swanusd':'0',
            'independent_recoverable_backing_usd':None,'market_price_usd':None,'secondary_depth_usd':None,
            'executable_cash_usdc':None,'max_withdraw_swanusd':None,'trailing_native_apr':None,'swan_incentives':None},
        'history':history[-180:], 'refresh':{'interval_seconds':28800,'freshness_seconds':32400,
            'source':'Existing shared eight-hour due-gated financial collection',
            'normalization':'Existing hourly VaultTracker local importer',
            'delivery':'Existing hourly Backing Monitor publisher; browser checks every five minutes',
            'assessment':'Dated RiskAnalyst assessment; scores do not change with financial ticks'}}
    raw=json.dumps(doc,indent=2)+'\n'
    for forbidden in ['/home/', '/tmp/', 'raw_input', 'artifact_sha256', 'record_ref']:
        if forbidden in raw:
            raise ValueError('Restricted source metadata in public projection: '+forbidden)
    target=Path(target);target.parent.mkdir(parents=True,exist_ok=True)
    fd,tmp=tempfile.mkstemp(dir=target.parent,prefix='.sswanusd-')
    try:
        with os.fdopen(fd,'w') as f:f.write(raw)
        os.replace(tmp,target)
    finally:
        if os.path.exists(tmp):os.unlink(tmp)
    return {'status':view['status'],'generation':view['generation_id'],'observed_at':source['block_time'],'network_calls':0,'history_points':len(history)}


if __name__ == '__main__':
    p=argparse.ArgumentParser();p.add_argument('--target',type=Path,default=ROOT/'previews/sswanusd/data/dashboard.json');a=p.parse_args()
    print(json.dumps(build(a.target)))
