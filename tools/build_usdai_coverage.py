"""Project the cleared dated coverage review; never renew its observation clocks."""
import json,pathlib
ROOT=pathlib.Path(__file__).resolve().parents[1]
def build(root=ROOT):
    d=json.loads((root/'config/usdai_coverage_release.json').read_text())
    if d.get('schema_version')!='usdai-coverage-review/1' or d.get('chain_ids') != [42161,9745]:
        raise ValueError('Unsupported coverage scope')
    if not d.get('release_sha256') or not d.get('assessment_version'):
        raise ValueError('Cleared assessment identity missing')
    return d
if __name__=='__main__':
    try: d=build()
    except (OSError,ValueError,TypeError):
        d={'schema_version':'usdai-coverage-review/1','status':'unavailable','reason':'Cleared coverage review unavailable; financial freshness does not establish credit health.'}
    (ROOT/'data/usdai_coverage_review.json').write_text(json.dumps(d,indent=2)+'\n')
