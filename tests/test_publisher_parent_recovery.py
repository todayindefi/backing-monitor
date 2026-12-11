import importlib.util
from pathlib import Path
import subprocess,tempfile,unittest
spec=importlib.util.spec_from_file_location('recover',Path(__file__).resolve().parents[1]/'tools/recover_publisher_parent.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
def git(p,*a):return subprocess.check_output(['git','-C',str(p),*a],stderr=subprocess.DEVNULL,text=True).strip()
class Recovery(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup);self.root=Path(self.tmp.name);self.p=self.root/'publisher';self.p.mkdir();git(self.p,'init','-b','main');git(self.p,'config','user.email','test@example.invalid');git(self.p,'config','user.name','test');(self.p/'data').mkdir();(self.p/'data/a.json').write_text('old');(self.p/'sync.log').write_text('log');(self.p/'README').write_text('base');git(self.p,'add','.');git(self.p,'commit','-m','baseline');self.base=git(self.p,'rev-parse','HEAD');git(self.root,'init','--bare','origin.git');git(self.p,'remote','add','origin',str(self.root/'origin.git'));git(self.p,'push','-u','origin','main')
 def commit(self,path,text,title):
  (self.p/path).write_text(text);git(self.p,'add',path);git(self.p,'commit','-m',title);return git(self.p,'rev-parse','HEAD')
 def advance_remote(self):
  git(self.p,'switch','-c','approved',self.base);head=self.commit('README','approved','Reviewed release');git(self.p,'push','origin','HEAD:main');git(self.p,'switch','main');git(self.p,'fetch','origin');return head
 def test_preserves_race_data_log_and_approved_code(self):
  old=self.commit('data/a.json','unpublished','Update backing 2026-12-11 01:10');remote=self.advance_remote();(self.p/'sync.log').write_text('retained runtime log');r=m.recover(self.p);self.assertEqual(git(self.p,'rev-parse','HEAD'),remote);self.assertEqual(git(self.p,'show',r['archived_branch']+':data/a.json'),'unpublished');self.assertEqual(git(self.p,'rev-parse',r['archived_branch']),old);self.assertEqual((self.p/'README').read_text(),'approved');self.assertEqual((self.p/'sync.log').read_text(),'retained runtime log');self.assertEqual((self.p/'data/a.json').read_text(),'old')
 def test_ahead_rejected_push_preserved(self):
  old=self.commit('data/a.json','unpublished','Update backing 2026-12-11');r=m.recover(self.p);self.assertEqual(git(self.p,'rev-parse',r['archived_branch']),old);self.assertEqual(git(self.p,'rev-parse','HEAD'),self.base)
 def test_blocks_nondata_even_machine_title(self):
  old=self.commit('README','private edit','Update backing 2026-12-11');self.assertRaises(ValueError,m.recover,self.p);self.assertEqual(git(self.p,'rev-parse','HEAD'),old)
 def test_blocks_nonmachine_commit(self):
  old=self.commit('data/a.json','manual','Manual research');self.assertRaises(ValueError,m.recover,self.p);self.assertEqual(git(self.p,'rev-parse','HEAD'),old)
 def test_blocks_dirty_data_and_index(self):
  old=self.commit('data/a.json','unpublished','Update backing 2026-12-11');(self.p/'data/a.json').write_text('uncommitted');self.assertRaises(ValueError,m.recover,self.p);git(self.p,'add','data/a.json');self.assertRaises(ValueError,m.recover,self.p);self.assertEqual(git(self.p,'rev-parse','HEAD'),old)
 def test_blocks_untracked(self):
  self.commit('data/a.json','unpublished','Update backing 2026-12-11');(self.p/'untracked').write_text('keep');self.assertRaises(ValueError,m.recover,self.p)
 def test_aligned_no_change(self):self.assertEqual(m.recover(self.p)['status'],'already_aligned')
if __name__=='__main__':unittest.main()
