"""Offline consumer projection of VT's hash-bound public native history."""
import json,hashlib,sys
from pathlib import Path
from decimal import Decimal
IDS={'eip155:1:0xfaa9a0e1db9e22ae3a20b2b58a68dc24d053d066':'USDat per srUSDat','eip155:1:0xd166337499e176bbc38a1fbd113ab144e5bd2df7':'USDat per sUSDat'}
def project(root):
 def read(ref):
  path=(root/ref['path']).resolve()
  if not path.is_relative_to(root.resolve()):raise ValueError('path escape')
  raw=path.read_bytes()
  if hashlib.sha256(raw).hexdigest()!=ref['sha256']:raise ValueError('hash mismatch')
  return json.loads(raw)
 manifest=json.loads((root/'current.json').read_bytes());rows=read(manifest['artifacts']['history']);seen={};gaps=0
 for row in rows:
  if row['vault_id'] not in IDS:continue
  record=read(row['record_ref']);nav=record.get('accounting',{}).get('native_nav_per_share') or {}
  if not row.get('observed_at') or nav.get('value_status')!='observed' or nav.get('decimal') is None:gaps+=1;continue
  if nav['unit']!=IDS[row['vault_id']] or record['vault_id']!=row['vault_id']:raise ValueError('identity/unit')
  value=Decimal(nav['decimal'])
  if not value.is_finite() or value<=0:raise ValueError('value')
  sources=[s for s in record['source_inputs'] if s['id'] in nav['source_refs'] and s.get('block_time')==row['observed_at'] and s.get('data_classification')=='public']
  if len(sources)!=1:raise ValueError('source clock binding')
  src=sources[0]
  point=dict(vault_id=row['vault_id'],observed_at=row['observed_at'],block_number=src['block_number'],block_hash=src['block_hash'],retrieved_at=src['retrieved_at'],nav_per_share_decimal=nav['decimal'],unit=nav['unit'],source_schema=src['schema_version'],normalization_version=record['normalization_version'],usd_nav=None,funded_exit=None)
  key=(row['vault_id'],src['block_hash'])
  if key in seen and seen[key]['nav_per_share_decimal']!=nav['decimal']:raise ValueError('conflict')
  seen.setdefault(key,point)
 return dict(schema_version='bm-saturn-native-nav-history/1',basis='Native USDat per exact share; no USD, net redemption or funded settlement inference',excluded_null_states=gaps,points=sorted(seen.values(),key=lambda p:(p['observed_at'],p['vault_id'])))
if __name__=='__main__':
 result=project(Path(sys.argv[1]));Path(sys.argv[2]).write_text(json.dumps(result,indent=2)+'\n');print(len(result['points']),result['excluded_null_states'])
