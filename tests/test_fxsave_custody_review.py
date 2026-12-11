import sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'tools'))
from read_vaulttracker_fx import validate_custody_review
class Review(unittest.TestCase):
 def row(self,difference,status,severity):
  return {'total_assets_fxsp_raw':'1000000','custody_receipt_balance_raw':str(1000000+difference),'accounting_difference_raw':str(difference),'custody_review':{'status':status,'severity':severity,'tolerance_bps':'1','denominator':'reported_total_assets_fxsp','residual_raw':str(difference)}}
 def test_boundary_and_sign(self):
  for delta in [-100,100]:validate_custody_review(self.row(delta,'within_tolerance','minor_warning'))
  for delta in [-101,101]:validate_custody_review(self.row(delta,'review_required','warning'))
  validate_custody_review(self.row(0,'exact','none'))
 def test_bad_classification(self):
  with self.assertRaises(ValueError):validate_custody_review(self.row(101,'within_tolerance','minor_warning'))
 def test_bad_denominator(self):
  row=self.row(100,'within_tolerance','minor_warning');row['custody_review']['denominator']='share_supply'
  with self.assertRaises(ValueError):validate_custody_review(row)
 def test_bad_residual(self):
  row=self.row(-100,'within_tolerance','minor_warning');row['custody_review']['residual_raw']='100'
  with self.assertRaises(ValueError):validate_custody_review(row)
 def test_no_historical_reclassification(self):validate_custody_review({})
if __name__=='__main__':unittest.main()
