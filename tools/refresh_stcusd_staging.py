"""Render the latest verified stcUSD completion into the staging route."""
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from tempfile import NamedTemporaryFile

from check_stcusd_completion import check, clock
from prepare_stcusd_preview import build

ROOT = Path(__file__).resolve().parents[1]
VT = ROOT.parent / "VaultTracker"
RUNTIME = VT / "data/runtime/stcusd-native"


def refresh():
    sys.path.insert(0, str(VT / "src"))
    status = json.loads((RUNTIME / "tick-status.json").read_bytes())
    if status["status"] != "passed":
        raise ValueError("Latest native tick failed")
    for path in sorted((RUNTIME / "completion-events").glob("*.json"),
                       key=lambda item: item.stat().st_mtime, reverse=True):
        event = json.loads(path.read_bytes())
        if event["latest_attempt"]["completed_at"] == status["completed_at"]:
            break
    else:
        raise ValueError("Missing completion event")
    receipt = check(event, RUNTIME)
    if receipt["generation_id"] != status["generation"] or receipt["metadata_only"]:
        raise ValueError("Inconsistent completion")
    if clock(receipt["native_source"]["expires_at"]) <= datetime.now(timezone.utc):
        raise ValueError("Native observation expired")
    issuer = ROOT / "specs/handoffs/cap-stcusd-ethereum-2026-11-26/v1/evidence.json"
    html = build(Path(event["selected_last_good"]["manifest_path"]), None,
                 ROOT.parent / "PegTracker/data/cap_family.json", issuer,
                 attribution=VT / "data/stcusd-attribution-2026-12-19/assessment.json")
    css = (ROOT / "css/vault-monitor.css").read_text()
    html = html.replace('<link rel="stylesheet" href="../../css/vault-monitor.css">',
                        "<style>" + css + "</style>")
    output = ROOT / "previews/stcusd/index.html"
    with NamedTemporaryFile(mode="w", dir=output.parent, delete=False) as tmp:
        tmp.write(html)
    os.chmod(tmp.name, 0o644)
    os.replace(tmp.name, output)
    print(receipt["generation_id"], receipt["native_source"]["block_time"])


if __name__ == "__main__":
    refresh()
