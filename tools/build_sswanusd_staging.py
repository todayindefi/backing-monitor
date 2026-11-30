#!/usr/bin/env python3
"""Sanitized staging projection from the existing exact VT export. No network calls."""
import argparse
import hashlib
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


def parent_context():
    root = Path('/home/danger/PegTracker/data/dashboard_pending/swanusd')
    current = json.loads((root/'current.json').read_text())
    path = (root/current['artifact']).resolve()
    if not path.is_relative_to(root.resolve()):
        raise ValueError('Parent artifact escapes normal export')
    raw=path.read_bytes()
    if hashlib.sha256(raw).hexdigest()!=current['artifact_sha256']:
        raise ValueError('Parent artifact hash mismatch')
    n=json.loads(raw)
    if n!=current['financial'] or n['subject']['chain_id']!=1 or n['subject']['coin'].lower()!='0x9bf2b2f57a2968a0e81546ed50cbbbb7c9d6e05e':
        raise ValueError('Parent generation/identity mismatch')
    f,p,c=n['supply_reconciliation'],n['psm'],n['collateral']
    debt=Decimal(f['free_debt_swanusd'])+Decimal(f['paid_debt_swanusd'])
    return {'owner':'PegTracker','observed_at':n['observed_at'],'block_number':n['source_block']['number'],
        'supply_swanusd':f['supply_swanusd'],'paid_debt_swanusd':f['paid_debt_swanusd'],'free_debt_swanusd':f['free_debt_swanusd'],
        'psm_usds':f['accounted_psm_usds'],'psm_usds_conversion':p['usds_accounting_conversion'],'psm_direct_usds':p['idle_usds'],
        'psm_nominal_supply_coverage_pct':str(Decimal(f['accounted_psm_usds'])/Decimal(f['supply_swanusd'])*100),
        'borrower_collateral_usd_mark':c['oracle_marked_usd'],'wsteth_units':c['wsteth_units'],
        'borrower_collateral_nominal_debt_coverage_pct':str(Decimal(c['oracle_marked_usd'])/debt*100) if debt else None,
        'collateral_price_usd_per_wsteth':c['price_usd_per_wsteth'],
        'collateral_price_as_of':datetime.fromtimestamp(c['feed_updated_at_epoch'],timezone.utc).isoformat(),
        'basis':'PSM USDS / minted Coin supply and configured oracle collateral mark / stored borrower debt, at nominal 1USD units. Different perimeters. Neither is wrapper/global USD coverage, independently realizable backing or a borrower health factor.'}


def secondary_context():
    path=Path('/home/danger/DexTracker/data/dashboard_pending/sswanusd/secondary_depth.json')
    d=json.loads(path.read_text());ref=d['selection_source'];raw=Path(ref['path']).read_bytes()
    if hashlib.sha256(raw).hexdigest()!=ref['sha256'] or json.loads(raw)!={k:v for k,v in d.items() if k!='selection_source'}:
        raise ValueError('Depth export hash/content mismatch')
    if d['subject']['chain_id']!=1 or d['subject']['vault']!=VAULT_ID.split(':')[-1]:
        raise ValueError('Wrong depth subject')
    share=d['exact_share_secondary'];coin=d['underlying_coin_secondary']
    return {'owner':'DexTracker','share_discovery':{k:share['discovery'][k] for k in ['status','indexed_pool_count','queried_at','scope','basis']},
        'share_quotes':[ {k:r[k] for k in ['usd_par_size','input_shares','receipt_at','status','gross_usdc','net_usdc']} for r in share['size_qualified_quotes']],
        'share_depth_usd':share['executable_depth_usd'],
        'coin_quotes':[ {k:r[k] for k in ['size_swanusd','gross_usdc','signed_cost_vs_par_bps','gas_usd_estimate','net_usdc','receipt_at','provider_at','reported_hop_blocks']} for r in coin['rungs']],
        'coin_scope':'Exact underlying swanUSD to USDC, excludes wrapper redemption. Signed output difference from par includes route costs, not pure price impact. Mixed hop block clocks and provider time 25-26 seconds after receipt retained. Indicative, not executed; gas separate and net output unknown.',
        'refresh':'Dated one-off discovery/quote evidence; native eight-hour refresh does not renew quote clocks.'}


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
        'history':history[-180:], 'parent':parent_context(), 'secondary':secondary_context(),
        'coverage_status':'staging_partial', 'refresh':{'interval_seconds':28800,'freshness_seconds':32400,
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
