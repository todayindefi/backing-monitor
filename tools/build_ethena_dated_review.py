"""Project a cleared dated assessment; no source calls or clock renewal."""
import pathlib,json
ROOT=pathlib.Path(__file__).resolve().parents[1]
def build(root=ROOT):
    d=json.loads((root/'config/ethena_dated_review.json').read_text())
    if d.get('schema_version')!='ethena-dated-review/1' or d.get('chain_id')!=1 or d.get('tokens')!={'usde':'0x4c9edd5852cd905f086c759e8383e09bff1e68b3','susde':'0x9d39a5de30e57443bff2a8307a4256c8797a3497'}:
        raise ValueError('Wrong exact Ethereum scope')
    return d
if __name__=='__main__':
    try:d=build()
    except (OSError,ValueError,TypeError):d={'schema_version':'ethena-dated-review/1','status':'unavailable'}
    (ROOT/'data/ethena_dated_review.json').write_text(json.dumps(d,indent=2)+'\n')
