"""Manual exact-ETH consumer refresh from a hash-pinned public owner projection.
No network, source collection, grading, registration, history or schedule changes.
"""
import argparse,copy,datetime,hashlib,json,pathlib,math
ADDRESS='0xcd5fe23c85820f7b72d0926fc9b05b43e359b7ee'
def refresh(previous,source,digest):
    if source.get('asset_slug')!='weeth' or source.get('identity',{}).get('canonical_contract','').lower()!=ADDRESS:raise ValueError('Wrong exact weETH identity')
    b=source['backing'];p=source['peg'];deps=b.get('deployments',[])
    if len(deps)!=1 or deps[0].get('chain')!='ethereum' or deps[0].get('contract','').lower()!=ADDRESS or deps[0].get('decimals')!=18:raise ValueError('Not exact Ethereum projection')
    if b.get('nav_unit')!='eETH per weETH share' or b.get('total_assets_unit')!='eETH claim units' or b.get('supply_unit')!='weETH shares':raise ValueError('Wrong accounting units')
    for k in ['total_supply','total_assets','nav']:
        if not isinstance(b.get(k),(int,float)) or not math.isfinite(b[k]) or b[k]<=0:raise ValueError('Invalid native quantity')
    if abs(b['total_supply']*b['nav']-b['total_assets'])>1e-5:raise ValueError('Incoherent claim calculation')
    old=((previous.get('backing',{}).get('deployments')or[{}])[0]).get('measured_at');at=deps[0].get('measured_at')
    clock=lambda x:datetime.datetime.fromisoformat(x.replace('Z','+00:00'))
    if not at or at!=p.get('nav_as_of') or clock(at)>datetime.datetime.now(datetime.timezone.utc) or(old and clock(at)<clock(old)):raise ValueError('Accounting clock regression/future/mismatch')
    q=(source.get('liquidity',{}).get('chains')or{}).get('ethereum',{})
    if q.get('chain')!='ethereum' or q.get('denomination')!='ETH' or q.get('status')!='ok' or not q.get('rungs'):raise ValueError('Ethereum quote projection missing')
    d=copy.deepcopy(previous);d['timestamp']=source['timestamp'];d['backing'].update(copy.deepcopy(b));d['peg'].update(copy.deepcopy(p));d['peg'].update(price_kind='oracle_reference',is_executable_market_price=False)
    d['backing']['deployments'][0]['scope']='Canonical Ethereum totalSupply includes bridge-held shares; remote representations must not be added as unique claims.';d['summary']['total_supply']=b['total_supply'];d['liquidity']['ethereum_ladder']=copy.deepcopy(q);d['liquidity']['as_of']=q.get('measured_at');d['liquidity']['quote_qualification']='Dated indicative WETH output. Per-rung provider clocks/block absent; no execution or funded cash clearance.'
    d['transport'].update(assembled_at=datetime.datetime.now(datetime.timezone.utc).isoformat(),refresh_mode='manual_snapshot',measurement_sha256=digest,measurement_owner='PegTracker',selection_scope='Exact Ethereum native accounting/oracle/indicative ladder only; existing nonfinancial evidence retained.',field_status={'accounting':'selected','oracle':'selected','quotes':'selected','history':'last_good','venues':'last_good'})
    d['transport']['native_block_hash']=None;d['transport']['native_finality']='not_established_by_selected_projection';return d
if __name__=='__main__':
    ap=argparse.ArgumentParser();ap.add_argument('--source',type=pathlib.Path,required=True);ap.add_argument('--sha256',required=True);ap.add_argument('--target',type=pathlib.Path,required=True);a=ap.parse_args();raw=a.source.read_bytes();digest=hashlib.sha256(raw).hexdigest()
    if digest!=a.sha256:raise ValueError('Projection hash mismatch')
    result=refresh(json.loads(a.target.read_bytes()),json.loads(raw),digest);tmp=a.target.with_suffix('.tmp');tmp.write_text(json.dumps(result,indent=2)+'\n');tmp.replace(a.target)
