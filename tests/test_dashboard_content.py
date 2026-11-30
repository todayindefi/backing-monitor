import copy,json,sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'tools'))
from check_dashboard_content import check,ROOT
class ContentGate(unittest.TestCase):
 def setUp(self):
  names=json.loads((ROOT/'config/dashboard_content_requirements.json').read_text())['requirements']
  self.r={'data_url':'data/dashboard.json','data_assertions':[{'selector':'#nav','path':'financial.nav'}],'schema':'dashboard-content-receipt/1','declared_status':'complete','capabilities':{k:dict(state='implemented',owner='owner',source='source',selector='#'+k,reason='visible supported content') for k in names},'browser_qa':{'passed':True,'checked_capabilities':list(names),'cases':[dict(width=w,theme=t,passed=True) for w in [390,1440] for t in ['light','dark']]}}
 def test_full_coverage(self):self.assertEqual(check(self.r)['status'],'complete')
 def test_six_scores_do_not_prove_contents(self):
  self.r['capabilities']={'scores':{'state':'implemented'}}
  self.assertEqual(check(self.r)['status'],'invalid')
 def test_missing_depth_cannot_be_called_complete(self):
  self.r['capabilities']['secondary_depth'].update(state='gap',next_action='Owner measures configured routes',completion_criterion='Qualified quote ladder')
  self.assertEqual(check(self.r)['status'],'invalid')
  self.r['declared_status']='staging_partial'
  self.assertEqual(check(self.r)['status'],'staging_partial')
 def test_unknown_not_automatic_non_applicability(self):
  self.r['capabilities']['stability_history']['state']='not_applicable'
  self.assertEqual(check(self.r)['status'],'invalid')
 def test_justified_non_applicability(self):
  self.r['capabilities']['secondary_depth'].update(state='not_applicable',applicability_evidence='Source-qualified product restriction',alternative='Redemption depth measured separately')
  self.assertEqual(check(self.r)['status'],'complete')
 def test_browser_must_check_contents(self):
  self.r['browser_qa']['checked_capabilities']=[]
  self.assertEqual(check(self.r)['status'],'invalid')
 def test_claimed_rendering_needs_data_dom_assertions(self):
  self.r['data_assertions']=[]
  self.assertEqual(check(self.r)['status'],'invalid')
if __name__=='__main__':unittest.main()
