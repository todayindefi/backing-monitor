#!/usr/bin/env python3
"""Check dashboard content readiness. This is not a substitute for browser/source review."""
import argparse
import json
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]


def check(receipt, requirements=None):
    required=(requirements or json.loads((ROOT/'config/dashboard_content_requirements.json').read_text()))['requirements']
    errors=[];gaps=[]
    if receipt.get('schema')!='dashboard-content-receipt/1':errors.append('Unsupported content receipt')
    caps=receipt.get('capabilities',{})
    for name in required:
        r=caps.get(name)
        if not isinstance(r,dict):errors.append(name+': missing capability');continue
        for key in ['state','owner','source','selector','reason']:
            if not r.get(key):errors.append(name+': missing '+key)
        state=r.get('state')
        if state=='gap':
            gaps.append(name)
            for k in ['next_action','completion_criterion']:
                if not r.get(k):errors.append(name+': gap missing '+k)
        elif state=='not_applicable':
            for k in ['applicability_evidence','alternative']:
                if not r.get(k):errors.append(name+': non-applicability missing '+k)
        elif state!='implemented':errors.append(name+': invalid state')
    if not receipt.get('data_url') or not receipt.get('data_assertions'):
        errors.append('Missing selected-data/DOM assertions')
    for a in receipt.get('data_assertions',[]):
        if not a.get('selector') or not a.get('path'):errors.append('Invalid selected-data/DOM assertion')
    qa=receipt.get('browser_qa',{})
    checked=set(qa.get('checked_capabilities',[]))
    if not qa.get('passed') or set(required)-checked:errors.append('Browser QA did not check every required content capability')
    expected={(390,'light'),(390,'dark'),(1440,'light'),(1440,'dark')}
    actual={(r.get('width'),r.get('theme')) for r in qa.get('cases',[]) if r.get('passed')}
    if not expected.issubset(actual):errors.append('Missing desktop/mobile light/dark QA')
    status='invalid' if errors else 'staging_partial' if gaps else 'complete'
    if receipt.get('declared_status')=='complete' and status!='complete':errors.append('False completion claim');status='invalid'
    return {'status':status,'errors':errors,'gaps':gaps,'required_capabilities':len(required)}


if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('receipt',type=Path);p.add_argument('--require-complete',action='store_true');a=p.parse_args()
    result=check(json.loads(a.receipt.read_text()));print(json.dumps(result,indent=2))
    raise SystemExit(1 if result['errors'] or (a.require_complete and result['status']!='complete') else 0)
