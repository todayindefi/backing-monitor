"""Validate a VaultTracker completion event and emit staging-safe lineage."""
import argparse
from datetime import datetime, timedelta
from hashlib import sha256
import json
from pathlib import Path

from prepare_stcusd_preview import VAULT, require


def clock(value):
    result = datetime.fromisoformat(value.replace("Z", "+00:00"))
    require(result.utcoffset() is not None, "Missing clock timezone")
    return result


def check(event, producer_root):
    from vaulttracker.client import VaultClient

    require(event["contract_version"] == 1 and event["kind"] == "stcusd_native_attempt"
            and event["vault_id"] == VAULT, "Wrong event identity")
    attempt = event["latest_attempt"]
    failed = event["metadata_only"]
    require(type(failed) is bool and (attempt["status"] == "failed" if failed
            else attempt["status"] == "passed"), "Inconsistent attempt state")
    completed = clock(attempt["completed_at"])
    require(clock(attempt["attempted_at"]) <= completed, "Inverted attempt clocks")
    last_good = event["selected_last_good"]
    path = Path(last_good["manifest_path"]).resolve()
    require(path.parent == (producer_root / "feed/generations").resolve()
            and path.name == last_good["generation_id"] + ".json",
            "Expected immutable producer manifest")
    digest = sha256(path.read_bytes()).hexdigest()
    require(digest == last_good["manifest_sha256"], "Manifest hash mismatch")
    client = VaultClient(path)
    require(client.generation_id == last_good["generation_id"], "Wrong generation")
    result = client.get_vault(VAULT, client.manifest["generated_at"])
    require(result["status"] == "within_policy", "Last-good generation did not qualify")
    pin, = [source for source in result["record"]["source_inputs"]
            if source["native_coherence_status"] == "native_pin"]
    for key in ("block_hash", "block_number", "block_time", "retrieved_at"):
        require(last_good[key] == pin[key], "Source mismatch: " + key)
    observed = clock(pin["block_time"])
    retrieved = clock(pin["retrieved_at"])
    require(observed <= retrieved <= completed, "Invalid native observation clocks")
    expires = observed + timedelta(seconds=pin["freshness_policy_seconds"])
    require(expires == clock(last_good["expires_at"]), "Expiry policy mismatch")
    return {
        "vault_id": VAULT,
        "generation_id": client.generation_id,
        "manifest_sha256": digest,
        "native_source": {key: last_good[key] for key in (
            "block_hash", "block_number", "block_time", "retrieved_at", "expires_at")},
        "latest_attempt": {
            **{key: attempt[key] for key in ("attempted_at", "completed_at", "status")},
            "reason": "Native writer reported failure" if failed else None,
        },
        "metadata_only": failed,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("event", type=Path)
    parser.add_argument("producer_root", type=Path)
    args = parser.parse_args()
    print(json.dumps(check(json.loads(args.event.read_bytes()), args.producer_root), indent=2))
