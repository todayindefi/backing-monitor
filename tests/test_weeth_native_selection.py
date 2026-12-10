import unittest,json,pathlib,importlib.util,copy,datetime
R=pathlib.Path(__file__).resolve().parents[1];sp=importlib.util.spec_from_file_location('selector',R/'tools/refresh_weeth_selected_native.py');m=importlib.util.module_from_spec(sp);sp.loader.exec_module(m)
class NativeSelection(unittest.TestCase):
 def setUp(self):
  self.old=json.loads((R/'data/weeth_backing.json').read_text());self.src={'asset_slug':'weeth','timestamp':self.old['timestamp'],'identity':copy.deepcopy(self.old['identity']),'backing':copy.deepcopy(self.old['backing']),'peg':copy.deepcopy(self.old['peg']),'liquidity':{'chains':{'ethereum':copy.deepcopy(self.old['liquidity']['ethereum_ladder'])}}}
 def test_preserves_nonfinancial_scope(self):
  d=m.refresh(self.old,self.src,'a'*64)
  for k in ['contract','issuer']:self.assertEqual(d.get(k),self.old.get(k))
  for k in ['assessment','control_review','venue_inventory']:self.assertEqual(d['asset_specific'][k],self.old['asset_specific'][k])
  self.assertEqual(d['transport']['refresh_mode'],'manual_snapshot');self.assertEqual(d['transport']['field_status']['history'],'last_good');self.assertFalse(d['peg']['is_executable_market_price'])
 def test_wrong_identity_units_chain_and_future_fail(self):
  variants=[]
  for path,value in [('identity','bad'),('unit','USD'),('chain','base'),('time','2099-01-01T00:00:00Z')]:
   d=copy.deepcopy(self.src)
   if path=='identity':d['identity']['canonical_contract']=value
   if path=='unit':d['backing']['nav_unit']=value
   if path=='chain':d['backing']['deployments'][0]['chain']=value
   if path=='time':d['backing']['deployments'][0]['measured_at']=d['peg']['nav_as_of']=value
   variants.append(d)
  for d in variants:
   with self.assertRaises(ValueError):m.refresh(self.old,d,'a'*64)
 def test_inconsistent_claim_fails(self):
  self.src['backing']['total_assets']+=1
  with self.assertRaises(ValueError):m.refresh(self.old,self.src,'a'*64)
if __name__=='__main__':unittest.main()
