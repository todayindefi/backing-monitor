#!/usr/bin/env python3
"""Offline shared-frame Swan Coin projection. Reads normal owners; never collects."""
import argparse
import hashlib
import json
import os
import tempfile
from datetime import datetime,timezone
from decimal import Decimal,localcontext
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1]
SOURCE=Path('/home/danger/PegTracker/data/dashboard_pending/swanusd')
COIN='0x9bf2b2f57a2968a0e81546ed50cbbbb7c9d6e05e'
LENDER='0x4ed5c72816abc1b67ac31ddabe31cff4a8c56a15'


def load_native(root=SOURCE):
    m=json.loads((root/'current.json').read_text());p=(root/m['artifact']).resolve()
    if not p.is_relative_to(root.resolve()):raise ValueError('Native artifact path escape')
    raw=p.read_bytes()
    if hashlib.sha256(raw).hexdigest()!=m['artifact_sha256']:raise ValueError('Native source hash mismatch')
    d=json.loads(raw)
    if d!=m['financial']:raise ValueError('Mixed native generation')
    validate(d)
    return d,m


def validate(n):
    if n.get('schema')!='swan-financial-derived/2':raise ValueError('Unsupported native schema')
    sub=n['subject']
    if sub['chain_id']!=1 or sub['coin'].lower()!=COIN or sub['lender'].lower()!=LENDER:raise ValueError('Wrong Coin chain/deployment')
    f=n['supply_reconciliation']
    with localcontext() as ctx:
        ctx.prec=80
        total=Decimal(f['free_debt_swanusd'])+Decimal(f['paid_debt_swanusd'])+Decimal(f['accounted_psm_usds'])-Decimal(f['accrued_local_reserves_swanusd'])-Decimal(f['accrued_global_reserves_swanusd'])
        if total!=Decimal(f['supply_swanusd']) or str(f['residual_raw'])!='0':raise ValueError('Native supply reconciliation mismatch')


def native_point(n):
    validate(n);f=n['supply_reconciliation'];c=n['collateral'];p=n['psm']
    with localcontext() as ctx:
        ctx.prec=80
        debt=Decimal(f['free_debt_swanusd'])+Decimal(f['paid_debt_swanusd'])
        ratio=Decimal(f['accounted_psm_usds'])/Decimal(f['supply_swanusd'])*100
        cr=Decimal(c['oracle_marked_usd'])/debt*100 if debt else None
    return {'observed_at':n['observed_at'],'block_number':n['source_block']['number'],
        'supply_swanusd':f['supply_swanusd'],'paid_debt_swanusd':f['paid_debt_swanusd'],'free_debt_swanusd':f['free_debt_swanusd'],
        'psm_usds':f['accounted_psm_usds'],'psm_nominal_supply_pct':str(ratio),
        'psm_receipt_conversion_usds':p['usds_accounting_conversion'],'psm_max_withdraw_lender_usds':p['usds_max_withdraw_lender'],'psm_max_redeem_lender_shares':p['susds_max_redeem_lender'],'local_reserve_claims_swanusd':f['accrued_local_reserves_swanusd'],'global_reserve_claims_swanusd':f['accrued_global_reserves_swanusd'],'idle_psm_usds':p['idle_usds'],
        'susds_shares':p['susds_shares'],'unaccrued_psm_gain_usds':p['unaccrued_vault_gain_usds'],
        'wsteth_units':c['wsteth_units'],'oracle_marked_collateral_usd':c['oracle_marked_usd'],
        'oracle_price_usd_per_wsteth':c['price_usd_per_wsteth'],
        'oracle_price_as_of':datetime.fromtimestamp(c['feed_updated_at_epoch'],timezone.utc).isoformat(),
        'borrower_collateral_nominal_debt_pct':str(cr) if cr else None,'supply_residual_swanusd':'0',
        'independent_recoverable_backing_usd':None,'global_collateral_ratio':None}


def coin_quotes():
    root=Path('/home/danger/DexTracker/data/dashboard_pending/swanusd');d=json.loads((root/'secondary_depth.json').read_text())
    source=d['source'];raw=Path(source['artifact']).read_bytes()
    if hashlib.sha256(raw).hexdigest()!=source['sha256']:raise ValueError('Coin quote source hash mismatch')
    original=json.loads(raw)
    if d['subject']['chain_id']!=1 or d['subject']['coin']!=COIN or d['wrapper_included'] is not False:raise ValueError('Wrong secondary quote scope')
    keys=['size_swanusd','gross_usdc','net_usdc','signed_cost_vs_par_bps','gas_usd_estimate','receipt_at','provider_at','reported_hop_blocks']
    for r in d['rungs']:
        o=next(x for x in original['rungs'] if x['size_swanusd']==r['size_swanusd'])
        if any(r[k]!=o[k] for k in keys):raise ValueError('Quote normalization changed source')
    return {'owner':'DexTracker','rungs':[{**{k:r[k] for k in keys},'incremental_cost_vs_10k_bps':r['incremental_cost_vs_10k_bps']} for r in d['rungs']],
        'depth':d['depth'],'standing_cost_bps':d['standing_cost_at_smallest_rung_bps'],
        'basis':d['cost_convention'],'refresh':source['refresh_status'],
        'warning':'Indicative quotes, not fills. Fees not decomposed; gas separate and net output unknown. Provider timestamps lead receipt by about26seconds. Mixed/old hop states, especially at1m, prevent common-state executable depth assurance.'}


def onward_quotes():
    d=json.loads(Path('/home/danger/PegTracker/data/usds_backing.json').read_text());l=d['liquidity'];q=l.get('exit_mark',{}).get('quotes',{})
    rows=[]
    for _,r in sorted(q.items(),key=lambda kv:float(kv[0])):
        if r.get('token_in','').lower()!='0xdc035d45d973e3ec169d2276ddab16f1e407384f' or r.get('token_out','').lower()!='0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48':raise ValueError('Wrong onward route')
        if r['input_decimals']!=18 or r['output_decimals']!=6:raise ValueError('Wrong onward units')
        rows.append({'usds_input':str(Decimal(r['amount_in_raw'])/10**18),'usdc_output':str(Decimal(r['amount_out_raw'])/10**6),'received_at':r['received_at'],'incremental_slippage_bps':r['slippage_bps'],'gas_usd_estimate':r.get('gas_usd_estimate'),'net_usdc':None})
    return {'owner':'PegTracker canonical USDS','as_of':l['as_of'],'rungs':rows,'status':l.get('two_pct_depth_status'),
        'warning':'The USDS quote path was not size-responsive. Flat outputs/rates do not establish funded pocket capacity. These are separate USDS quantities, not composed swanUSD exits; input uses the source sizing reference. No interpolation to unquoted10k/100k rungs.'}


def market_history(now):
    root=SOURCE/'market';d=json.loads((root/'current.json').read_text());ref=d['selection'];path=(root/ref['artifact']).resolve()
    if not path.is_relative_to(root.resolve()):raise ValueError('Market artifact escapes normal source')
    raw=path.read_bytes()
    if hashlib.sha256(raw).hexdigest()!=ref['artifact_sha256'] or json.loads(raw)!={k:v for k,v in d.items() if k!='selection'}:raise ValueError('Market source hash/content mismatch')
    if d['subject']['chain_id']!=1 or d['subject']['token']!=COIN or d['subject']['quote_token']!='0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48':raise ValueError('Wrong peg history deployment')
    cutoff=now.timestamp()-7*86400
    points=[p for p in d['observations'] if datetime.fromisoformat(p['market_bucket_end']).timestamp()>=cutoff]
    paired=[p for p in points if p['reference_price_usd'] is not None]
    current=d['current'];last=points[-1] if points else None
    market_age=(now-datetime.fromisoformat(last['market_bucket_end'])).total_seconds() if last else None
    reference_age=(now-datetime.fromisoformat(current['reference_observed_at'])).total_seconds() if current.get('reference_observed_at') else None
    qualified=market_age is not None and 0<=market_age<=10800 and reference_age is not None and 0<=reference_age<=10800
    return {'owner':'PegTracker','points':points,'pairs':paired,'retained_market_points':len(d['observations']),
        'market_as_of':last['market_bucket_end'] if last else None,'reference_as_of':current.get('reference_observed_at'),
        'current_market_usd':last['market_price_usd'] if last and market_age is not None and 0<=market_age<=10800 else None,
        'current_premium_pct':current.get('premium_discount_pct') if qualified else None,
        'current_status':'Reference-paired current premium withheld unless both clocks qualify within3h',
        'window_note':str(len(points))+' of '+str(len(d['observations']))+' retained provider hourly buckets, last7d; '+str(len(paired))+' eligible reference pairs; max source market gap13h',
        'basis':'Exact Coin/USDC pool historical provider-USD OHLC closes. Bucket end is a plotting clock, not an exact trade timestamp. Historical USDC/USD conversion clocks are not independently available. USDS oracle reference points require a prior round fresh throughout the bucket; missing references are not filled.',
        'market_age_seconds':market_age,'reference_age_seconds':reference_age,'collection_interval_seconds':d['collection_interval_seconds']}


def atomic(path,obj):
    path.parent.mkdir(parents=True,exist_ok=True);raw=json.dumps(obj,indent=2)+'\n'
    if any(s in raw for s in ['/home/','/tmp/','raw_input','artifact_sha256','input_sha256']):raise ValueError('Restricted metadata in public projection')
    fd,tmp=tempfile.mkstemp(dir=path.parent,prefix='.swan-')
    try:
        with os.fdopen(fd,'w') as f:f.write(raw)
        os.replace(tmp,path)
    finally:
        if os.path.exists(tmp):os.unlink(tmp)


def build(target,now=None,source=SOURCE):
    now=now or datetime.now(timezone.utc);e=json.loads((ROOT/'config/swanusd_staging_editorial.json').read_text());n,m=load_native(source)
    age=(now-datetime.fromisoformat(n['observed_at'].replace('Z','+00:00'))).total_seconds()
    if age<0 or age>36000:raise ValueError('Native source stale/future; retain last good and original clocks')
    native=native_point(n);data=Path(target)/'data';old=data/'swanusd_native_history.json';points=json.loads(old.read_text()).get('points',[]) if old.exists() else []
    seed=e['historical_seed'];p=(source/seed['artifact']).resolve()
    if p.is_relative_to(source.resolve()) and p.exists():
        raw=p.read_bytes()
        if hashlib.sha256(raw).hexdigest()!=seed['sha256']:raise ValueError('Accepted historical seed hash mismatch')
        points.append(native_point(json.loads(raw)))
    points.append(native);points=list({x['observed_at']:x for x in points}.values());points.sort(key=lambda x:x['observed_at'])
    points=points[-180:]
    secondary=coin_quotes();onward=onward_quotes();market=market_history(now);red=n['redemption']
    body={'schema_version':1,'asset':'swanUSD','asset_slug':'swanusd','chain':'ethereum','timestamp':n['observed_at'].replace('+00:00','Z'),
        'overall_score':5,'summary':{'real_supply':float(native['supply_swanusd']),'overall_score':5},
        'peg':{'market_price':None,'nav':1,'premium_discount_pct':None,'source':'PegTracker exact Coin market history pending selection','chart_window_days':7,'peg_mechanism_score':5.5,'peg_mechanism_score_source':'riskAnalyst:authored','as_of':n['observed_at'],'refresh_cadence':'8h native; market source separately dated'},
        'backing':{'collateral_ratio':None,'total_backing':None,'backing_score':5.5,'backing_score_source':'riskAnalyst:authored','backing_score_display':'authored','backing_score_basis':'Native accounting reconciles, but whole-Coin independent recoverable coverage cannot be established from PSM claims plus nominal borrower debt.','as_of':n['observed_at'],'refresh_cadence':'8h'},
        'liquidity':{'liquidity_score':4,'liquidity_score_source':'riskAnalyst:authored','as_of':secondary['rungs'][0]['receipt_at'],'refresh_cadence':'Dated secondary snapshot;8h native primary limits','total_liquidity':None,'liquidity_score_basis':'Dated route quotes and primary accounting limits are separate from funded execution.'},
        'dependencies':{'underlying_score':5,'underlying_score_source':'riskAnalyst:authored','upstream':[{'name':'USDS / sUSDS','risk':'Dominant PSM reserve claims; Sky governance and cash conversion'},{'name':'wstETH / Lido','risk':'Borrower collateral and market/oracle exposure'},{'name':'Chainlink / configured oracle','risk':'Valuation clock and freshness gates'}],'downstream':[],'as_of':'2026-11-30','refresh_cadence':'Dated assessment'},
        'contract':e['contract_overlay']['contract'],'issuer':e['issuer_overlay']['issuer'],
        'risk_flags':[{'severity':'warning','message':'Staging partial: borrower census and funded primary/cash execution remain unverified.'},{'severity':'warning','message':'1m secondary quote has severe shortfall and mixed/old hop state; it is not executed loss or current capacity.'}],
        'asset_specific':{'swan_dashboard':{'native':native,'native_history':points,'market':market,'secondary':secondary,'onward':onward,
            'redemption':{k:red[k] for k in ['redemption_fee_bps','buy_fee_bps','free_debt_swanusd','eligible_borrower_capacity','protocol_free_ratio_including_psm_bps','immutability_deadline_epoch']},
            'psm_generic_1000_preview':n.get('generic_1000_swanusd_psm_preview'),'issuer_summary':e['issuer_overlay']['issuer']['summary'],'contract_selected_rows':e['contract_selected_rows'],
            'issuer_recent_documentary_changes':e['issuer_recent_documentary_changes'],'assessment':{'version':e['assessment_version'],'date':e['score_date'],'scores':e['scores'],'overall':5,'source_clocks':e['source_clocks']},
            'delivery':{'source_interval_seconds':28800,'freshness_seconds':36000,'source_status':'within_policy','native_generation':m['generation'],'normalization':'BM consumes existing PegTracker normal native + Dex exact Coin quotes; no new collector','coverage_status':'staging_partial'}}}}
    body['contract'].update(as_of=e['source_clocks']['security_observed_at'],refresh_cadence='Dated bounded authority review')
    body['issuer'].update(as_of='2026-11-30',refresh_cadence='Dated exact DA component')
    registry=[{'slug':'swanusd','name':'swanUSD','chain':'Ethereum','published':False,'contract_address':COIN,'description':'Exact Ethereum Coin · authored overall5.0 ·8h accounting · staging partial','report_status':'staged'}]
    body['peg'].update(market_price=float(market['current_market_usd']) if market['current_market_usd'] else None,premium_discount_pct=market['current_premium_pct'],source='GeckoTerminal exact Coin/USDC pool hourly USD close;USDS reference separately aged',market_price_as_of=market['market_as_of'])
    component={**e['issuer_component'],'facts':e['issuer_selected_facts'],'status':'available_selected_fields','handback_checked':'2026-11-30'}
    outputs={'assets.json':registry,'swanusd_backing.json':body,'swanusd_native_history.json':{'schema':'swan-native-chart-history/1','points':points},'swanusd_axis_basis.json':e['basis'],
        'swanusd_issuer.json':e['issuer_overlay'],'swanusd_contract_overlay.json':e['contract_overlay'],'swanusd_backing_history.json':{'history':[]},'swanusd_peg_history.json':{'entries':[{'timestamp':p['market_bucket_end'],'peg_market_price':float(p['market_price_usd']),'peg_theoretical_price':float(p['reference_price_usd']) if p['reference_price_usd'] else None,'peg_premium_discount_pct':p['premium_discount_pct'],'market_clock_basis':p['market_clock_basis'],'reference_observed_at':p['reference_observed_at']} for p in market['points']]},
        'issuer_project_evidence.json':{'schema_version':'issuer-project-evidence/1','status':'available','component_profiles':{'swanusd':component},'asset_map':{'swanusd':{'project':'swan-dao','component':'swanusd'}}}}
    # Serialize and validate every output before replacing any member of the group.
    for obj in outputs.values():
        raw=json.dumps(obj)
        if any(s in raw for s in ['/home/','/tmp/','raw_input','artifact_sha256','input_sha256']):raise ValueError('Private source metadata')
    for name,obj in outputs.items():atomic(data/name,obj)
    return {'native_block':native['block_number'],'observed_at':native['observed_at'],'history_points':len(points),'network_calls':0,'production':False}


if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--target',type=Path,default=ROOT/'previews/swanusd');a=p.parse_args();print(json.dumps(build(a.target)))
