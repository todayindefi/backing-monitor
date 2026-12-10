import copy,sys,pathlib,unittest
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/'tools'))
from read_vaulttracker_fx import validate_fxsp_history_policy,SP
class FxHistoryPolicy(unittest.TestCase):
 def policy(self):return {'path':None,'coverage':'pinned_USD_NAV_performance_separate_from_income','native_usd_nav_history':{'schema_version':'fxsp-native-usd-nav-history/1','vault_id':'eip155:1:'+SP,'units':'USD/fxSP','continuous_income_coverage':False,'total_income_apr':None,'forward_income_apr':None,'source_release_sha256':'a'*64,'observations':[{'chain_id':1,'token':SP,'units':'USD/fxSP','scale_raw':str(10**18),'nav_raw':str(10**18),'block_number':1,'block_hash':'0x'+'b'*64,'source_at':'2026-12-10T00:00:00Z','retrieved_at':'2026-12-10T00:00:01Z'}]}}
 def test_explicit_variants(self):
  validate_fxsp_history_policy({'path':None,'coverage':'snapshot_only_keep_consumer_history'});validate_fxsp_history_policy(self.policy())
 def test_unknown_policy_or_replacement_rejected(self):
  for update in [{'coverage':'new_unknown_policy'},{'path':'replace-consumer-history.json'}]:
   d=self.policy();d.update(update)
   with self.assertRaises(ValueError):validate_fxsp_history_policy(d)
 def test_identity_units_pins_clocks_rejected(self):
  for update in [{'chain_id':9745},{'token':'0x'+'1'*40},{'units':'USD/share'},{'scale_raw':'1000000'},{'nav_raw':'0'},{'block_hash':'unknown'},{'source_at':'2026-12-10T00:00:02Z'}]:
   d=self.policy();d['native_usd_nav_history']['observations'][0].update(update)
   with self.assertRaises(ValueError):validate_fxsp_history_policy(d)
 def test_income_or_wrong_history_scope_rejected(self):
  for update in [{'vault_id':'eip155:9745:'+SP},{'units':'apy'},{'total_income_apr':'0.1'},{'forward_income_apr':'0.1'},{'continuous_income_coverage':True},{'source_release_sha256':'unknown'}]:
   d=self.policy();d['native_usd_nav_history'].update(update)
   with self.assertRaises(ValueError):validate_fxsp_history_policy(d)
 def test_conflicting_pin_rejected(self):
  d=self.policy();r=copy.deepcopy(d['native_usd_nav_history']['observations'][0]);r['nav_raw']='2000000000000000000';d['native_usd_nav_history']['observations'].append(r)
  with self.assertRaises(ValueError):validate_fxsp_history_policy(d)
if __name__=='__main__':unittest.main()
