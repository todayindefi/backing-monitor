"""Qualify/render stcUSD then invoke TIDR's staging-only draft transport.
No collection or schedule. Staging-only activation after qualified completion.
"""
import hashlib,json,os,subprocess,sys
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
def deliver():
    transport=ROOT.parent/'tidresearch/scripts/publish-stcusd-staging.mjs'
    cli=Path(os.environ.get('TIDR_NETLIFY_BASE_COMMAND',str(ROOT.parent/'tidresearch/.netlify/stcusd-cli/node_modules/netlify-cli/dist/commands/base-command.js')))
    node=Path('/home/danger/.nvm/versions/node/v22.22.3/bin/node')
    if not cli.is_file() or not transport.is_file():raise ValueError('Durable TIDR transport/CLI missing')
    subprocess.run([sys.executable,str(ROOT/'tools/refresh_stcusd_staging.py')],cwd=ROOT,check=True)
    artifact=ROOT/'previews/stcusd/index.html'
    digest=hashlib.sha256(artifact.read_bytes()).hexdigest()
    # User-approved staging activation; TIDR verifies pinned draft, unchanged baseline and inventory.
    result=subprocess.run([str(node),str(transport),'publish',str(artifact),digest,'--activate'],cwd=ROOT,check=True,capture_output=True,text=True,env=dict(os.environ,TIDR_NETLIFY_BASE_COMMAND=str(cli)))
    print(result.stdout,end='')
if __name__=='__main__':deliver()
