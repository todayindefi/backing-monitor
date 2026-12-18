#!/bin/bash
cd -- "$(dirname -- "${BASH_SOURCE[0]}")" || exit 1

# Guard: GitHub Pages deploys ONLY from `main`. If the working tree is ever left
# on another branch (e.g. a feature branch after its PR is merged), the hourly
# data commits land where Pages never sees them and every dashboard silently
# freezes — this stranded all dashboards for ~48h starting 2026-06-15 when the
# tree was left on the merged feat/syrup-loan-health branch. Refuse loudly
# rather than push fresh data to a non-deploy branch. The dashboard_freshness
# daily digest is the backstop that surfaces it if this ever trips.
BRANCH=$(git rev-parse --abbrev-ref HEAD)
if [ "$BRANCH" != "main" ]; then
    echo "$(date): ERROR working tree on '$BRANCH', not 'main' — refusing to commit backing data (Pages deploys from main only). Fix: cd /home/danger/backing-monitor && git checkout main" >&2
    exit 1
fi

# The publisher runs only in its dedicated checkout and holds the shared FX
# consumer lock from preflight through publication.
MODE=${BM_SYNC_MODE:-publish}
case "$MODE" in publish|preview) ;; *) exit 2 ;; esac
if [ "${BM_PUBLISHER_CHECKOUT:-}" != "$(pwd -P)" ]; then
    echo "ERROR isolated publisher checkout not configured" >&2
    exit 1
fi
exec 9>/tmp/bm-fx-consumer.lock
flock -x 9 || exit 1
if ! git diff --cached --quiet; then
    echo "ERROR existing staged changes; backing publisher paused before collection" >&2
    exit 1
fi

if [ "$MODE" = publish ]; then
    git fetch origin main || exit 1
    if ! git diff --quiet -- data/; then
        echo "ERROR isolated data checkout has unpublished changes; inspect before collection" >&2
        exit 1
    fi
    if ! git merge-base --is-ancestor HEAD origin/main; then
        # A concurrent reviewed release may win a push race. Archive only
        # machine-authored data history; never discard or merge old data over it.
        python3 tools/recover_publisher_parent.py --repository "$PWD" || exit 1
    fi
    git merge --ff-only origin/main || exit 1
    if [ "$(git rev-parse HEAD)" != "$(git rev-parse origin/main)" ]; then
        echo "ERROR isolated history differs from publication parent" >&2
        exit 1
    fi
fi

# Metronome msUSD is produced in this repository because its four-chain RPC
# snapshot, last-good preservation, history and dashboard are one atomic
# monitor. A failed attempt is loud but must not prevent the sync from serving
# the prior successful snapshot.
if [ "$MODE" = publish ]; then
if ! PYTHONPYCACHEPREFIX=/tmp/backing-monitor-pycache python3 frxusd_backing_verifier.py >/tmp/frxusd-backing-verifier.log; then
    echo "$(date): ERROR frxUSD independent backing verifier failed; see /tmp/frxusd-backing-verifier.log" >&2
fi

if ! PYTHONPYCACHEPREFIX=/tmp/backing-monitor-pycache python3 msusd_metronome_backing_analyzer.py; then
    echo "$(date): ERROR Metronome msUSD analyzer failed; retaining the last published snapshot" >&2
fi

# Keep the isolated FXSave review snapshot aligned with its producers. This
# emits the explicitly approved production group and its review preview.
# weETH remains a manual snapshot; this existing job must never collect it.
# Invalid input retains the prior snapshot; the renderer shows original clocks.
# If VaultTracker owns FX, never reopen the legacy producer path.
if [ -f .private-reviews/vaulttracker-fx-route/selector.json ]; then
    if [ -f tools/route_vaulttracker_fx.py ]; then
        PYTHONDONTWRITEBYTECODE=1 python3 tools/route_vaulttracker_fx.py tick --sync-lock-held ||           echo "ERROR FX intake rejected; retaining last good" >&2
    else
        echo "WARNING VaultTracker FX reader not installed; retaining last-good FX" >&2
    fi
elif [ -f tools/prepare_fxsave_preview.py ]; then
    if ! PYTHONDONTWRITEBYTECODE=1 python3 tools/prepare_fxsave_preview.py --from-sync >/tmp/fxsave-preview-sync.log 2>&1; then
        echo "$(date): ERROR FXSave preview refresh failed; last-good production/preview snapshots retained (see /tmp/fxsave-preview-sync.log)" >&2
    fi
fi

fi

# Sync backing data from PegTracker
# ============================================================================
# ⚠️ WAS 76 HAND-TYPED cp LINES. A new analyzer output silently never reached the
# dashboard until someone appended a line — the symptom is always "the data is in
# PegTracker and nothing is on the page." It blocked Ethena until 4975b236, and
# cUSD's peg history broke today when its source was retired upstream and the
# line stayed behind.
#
# ⚠️ A bare glob is the WRONG fix: PegTracker's data dir holds 39 files matching
# registered slugs that must NOT be published — `_last_good` snapshots and
# `_oft_audit` diagnostics. So this enumerates BLOCK TYPES (short, stable, and
# the thing a new producer actually adds) crossed with REGISTERED SLUGS (read
# from assets.json, so registering an asset wires its whole file set at once).
#
# Adding an axis producer is now one word in SUFFIXES, not N lines.
# ============================================================================
# ⚠️ `_minters` and `_peg_backfill` ADDED 2026-09-25. Both were PUBLISHED by
# PegTracker for dusd-alto on 09-21/09-22 and neither had ever been copied: the
# minter enumeration (15 live minters, reconciled to totalSupply to the wei — the
# admin surface of an 822K-supply token) and the 283-sample lifetime peg archive.
# Registering a slug wires its whole file set ONLY for block types named here, so
# a new producer output is invisible until its suffix is added. This is the
# failure mode the SUFFIXES x SLUGS design was meant to make cheap to fix, not to
# prevent — the fix is one word, noticing is the hard part.
SUFFIXES="_backing _backing_history _peg_history _critical_events _flow \
          _nav_history _coverage_history _reserve_known_destinations _family \
          _treasury _treasury_history _backing_last_attempt \
          _liquidity _chain_liquidity _contract _dependencies _issuer _backing_overlay _contract_overlay \
          _axis_basis _minters _peg_backfill _exit_ladder \
          _backing_verification _backing_verification_history"

# A live ladder may be a standalone observation rather than part of the base
# backing document. frxUSD is the first producer to use this block: DexTracker
# owns venue inventory while PegTracker owns executable quotes, so folding the
# ladder into either producer's file would erase that ownership boundary.

SLUGS=$(python3 -c "import json;print(' '.join(a['slug'].replace('-','_') for a in json.load(open('data/assets.json'))))")

# ⚠️ ONE SOURCE ROOT WAS THE OTHER HALF OF THE SAME BUG. Declaring `_liquidity`,
# `_contract` and `_dependencies` in SUFFIXES made the sync READY for a new axis
# producer only in the sense that the NAME was expected — the loop still looked
# in PegTracker's data dir and nowhere else, while every other producer writes in
# its own repo. So "a new producer's file copies with no change here" was true of
# the suffix and false of the path.
#
# It bit immediately and silently: DexTracker shipped data/liquidity/syzusd_liquidity.json
# at 12:03 with a commit message asserting "backinmonitor's sync already lists
# {slug}_liquidity.json as a block type, so this copies without a change there."
# It does not. Wrong repo, and a subdirectory besides. The file reached nothing
# for hours and the assertion was never run. ⚠️ A claim about another repo's
# behaviour is the least-verified line in any commit message.
#
# Roots are searched in order and a later one WINS, so a collision is reported
# rather than resolved silently — two producers claiming one block is a pipeline
# question, not something a cp should decide at 3am.
SOURCE_ROOTS="/home/danger/PegTracker/data \
              /home/danger/DexTracker/data/liquidity \
              /home/danger/riskAnalyst/data/axes"

# ⚠️ COPYING IS PUBLISHING. Everything that lands in data/ is committed and
# pushed to a public site by this same script, minutes later. There is no review
# step between a producer writing a file and a reader seeing it.
#
# ⚠️ riskAnalyst asked us to hold four liquidity scores that were still with
# tidresearch's owner — "none is published, so don't sync them yet". They had
# already synced, because they had been written to data/axes/ and this loop runs
# hourly. They were reasoning as though a directory were a staging area. It is
# not: WRITING A FILE TO A SOURCE ROOT PUBLISHES IT.
#
# The primary fix is theirs and is structural: unapproved work goes to
# data/axes_pending/, which is not in SOURCE_ROOTS and therefore cannot be read.
# A path that is not listed fails safe with no agreement to maintain, which is
# why it beats a flag both sides must remember to set.
#
# ⚠️ This guard is the SECOND line, for the case the path discipline misses —
# a file written to the published directory by mistake. It refuses to copy
# anything that declares itself unpublished, and says so loudly rather than
# skipping quietly, because a silently absent feed is the failure this estate
# keeps rediscovering.
unpublished_marker() {
    # Reads a declared marker only. Never infers: a file with no marker is
    # published, which is the existing behaviour for every producer that has not
    # adopted one.
    python3 - "$1" <<'PYEOF' 2>/dev/null
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(1)                      # unreadable: not our call, let the copy proceed
if not isinstance(d, dict):
    sys.exit(1)
if d.get("published") is False or str(d.get("status", "")).lower() in ("draft", "pending", "unpublished"):
    print(d.get("status") or "published:false")
    sys.exit(0)
sys.exit(1)
PYEOF
}

for slug in $SLUGS; do
    # Approved grouped adapters own these files; generic copies would undo scope/grades.
    case "$slug" in fxsave|weeth|gho) continue ;; esac
    # Owner approved sfrxUSD production on 2026-10-16. Its producers still use
    # isolated candidate directories. Consume only this asset's reviewed file
    # set; never add a whole pending directory to fleet SOURCE_ROOTS. Editorial
    # copies are pinned to the approved commit by this transport adapter.
    if [ "$slug" = "sfrxusd" ]; then
        if ! PYTHONDONTWRITEBYTECODE=1 python3 tools/sync_sfrxusd_feeds.py; then
            echo "$(date): ERROR sfrxUSD transport failed; retaining prior serving snapshots" >&2
        fi
        continue
    fi
    if [ "$slug" = "scrvusd" ]; then
        if ! PYTHONDONTWRITEBYTECODE=1 python3 tools/sync_scrvusd_feeds.py; then
            echo "$(date): ERROR scrvUSD transport failed; retaining prior serving snapshots" >&2
        fi
        continue
    fi
    # fxSP has a typed consumer adapter; generic copies must not overwrite it.
    [ "$slug" = "fxsp" ] && continue
    for suf in $SUFFIXES; do
        found=""
        for root in $SOURCE_ROOTS; do
            src="$root/${slug}${suf}.json"
            [ -f "$src" ] || continue
            why=$(unpublished_marker "$src")
            if [ -n "$why" ]; then
                echo "$(date): ⚠️ NOT PUBLISHED — ${slug}${suf}.json in $root declares '$why', so it was NOT copied. Producers: unapproved work belongs in a directory this sync does not read (e.g. data/axes_pending/); this marker is a backstop, not the mechanism." >&2
                continue
            fi
            if [ -n "$found" ]; then
                echo "$(date): SYNC_COLLISION ${slug}${suf}.json in both $found and $root — using $root" >&2
            fi
            case "${slug}${suf}" in
                syrupusdc_backing|syrupusdt_backing)
                    if ! PYTHONDONTWRITEBYTECODE=1 python3 tools/copy_syrup_backing.py "$src" "data/${slug}${suf}.json"; then
                        echo "$(date): ERROR Syrup qualified transport failed; retaining prior consumer snapshot" >&2
                        continue
                    fi ;;
                usdai_issuer|susdai_issuer|usdai_axis_basis|susdai_axis_basis|usds_issuer|susds_issuer|usds_axis_basis|susds_axis_basis)
                    if ! PYTHONDONTWRITEBYTECODE=1 python3 tools/copy_public_axis_overlay.py "$src" "data/${slug}${suf}.json"; then
                        echo "ERROR public overlay transport failed: $src" >&2
                        continue
                    fi ;;
                *) cp "$src" data/ ;;
            esac
            found="$root"
        done
        # ⚠️ A SERVED FILE WITH NO SOURCE IS THE LOUDEST THING THIS LOOP CAN MISS, AND IT
        # MISSED IT FOR A WEEK. Seven riskanalyst contract overlays — hastra_prime, susds,
        # syrupusdc, syrupusdt, usdm, usds, usg — sat in data/, stamped with a producer,
        # serving on live pages, while no source existed in ANY root. They had been synced
        # once, committed here, and then ceased to exist upstream. The loop's only reaction
        # to a missing source was `continue`: no line, no log, no exit code.
        #
        # ⚠️ THIS SCRIPT ALREADY ARGUED FOR THE FIX, ONE FUNCTION BELOW, TWICE — "a missing
        # source must be LOUD. Silence here is what produced the original defect: data/$dest
        # keeps its last copy and the page goes on serving it, looking normal and being old."
        # That was written for BLOCK_ALIASES and never applied to the loop above it. The
        # finding is riskAnalyst's; the argument was already ours.
        #
        # ⚠️ AND A PUBLISHED FILE WITH NO SOURCE IS NOT MERELY UNREVIEWABLE — IT IS
        # UNCORRECTABLE BY THE DESK THAT OWNS IT. riskAnalyst could not have fixed any of
        # those seven scores without first reconstructing the file.
        #
        # ⚠️ TWO EXCLUSIONS, BOTH MEASURED RATHER THAN ASSUMED. Without them this fires on
        # 23 files of which 23 are false positives:
        #   _contract  — GENERATED here by tools/emit_axis5.py from security_analyst's
        #                topology walk. It is not copied from any root and never will be.
        #   bmnr_*     — BLOCK_ALIASES destinations, copied under a different source name
        #                by the aliases loop below, which has its own missing-source warning.
        # With them, it currently fires on nothing, which is the correct reading now that
        # the seven are restored.
        if [ -z "$found" ] && [ -f "data/${slug}${suf}.json" ]; then
            case "$suf" in
                _contract|_backing_verification|_backing_verification_history) ;;
                *)
                    case "${slug}${suf}.json" in
                        bmnr_backing.json|bmnr_backing_history.json|msusd_metronome_backing.json|msusd_metronome_backing_history.json) ;;
                        *)
                            echo "$(date): ⚠️ SERVED WITH NO ACCEPTED SOURCE — data/${slug}${suf}.json retains its last successful snapshot. A source may be absent or rejected by a transport guard; inspect the preceding error and producer status. Preserve last-good clocks; do not delete or restamp data solely from this warning." >&2
                            ;;
                    esac
                    ;;
            esac
        fi
    done
done

# ============================================================================
# BLOCK ALIASES — a producer whose MAIN block is not named `_backing`.
#
# ⚠️ THE SUFFIXES x SLUGS LOOP ABOVE CANNOT EXPRESS THIS, AND A PAGE SERVED A
# TWELVE-DAY-OLD SNAPSHOT FOR IT. BMNR's analyzer publishes `bmnr_treasury.json`;
# the dashboard's loader fetches `<slug>_backing.json` for EVERY asset (the
# `_backing` suffix is hardcoded in app.js, and `data_source` only rewrites the
# slug, never the suffix). A bespoke rename used to bridge the two and was lost
# when this script became the generic loop — js/renderers/bmnr.js still carries
# the header comment describing it: "renamed from PegTracker's bmnr_treasury.json
# via sync_and_push.sh".
#
# ⚠️ THE FAILURE WAS SILENT BECAUSE THE STALE COPY WAS COMMITTED. `_treasury` IS
# in SUFFIXES, so the fresh file kept arriving in data/ every hour under its own
# name with no reader, while the orphaned `bmnr_backing.json` sat beside it,
# unwritten since 2026-08-30, and the page rendered that. Nothing was missing;
# the wrong one was being read.
#
# ⚠️ An alias is a NAME mapping, not a second copy allowlist — the reason the
# loop above exists is to stop per-asset cp lines accumulating, and this must not
# become that. Add an entry only where a producer's main block genuinely has a
# different name, and say which producer and why.
#
# Format: <dashboard-name>:<producer-name>
BLOCK_ALIASES="bmnr_backing.json:bmnr_treasury.json \
               bmnr_backing_history.json:bmnr_treasury_history.json"

for pair in $BLOCK_ALIASES; do
    dest="${pair%%:*}"
    srcname="${pair##*:}"
    aliased=""
    for root in $SOURCE_ROOTS; do
        [ -f "$root/$srcname" ] || continue
        cp "$root/$srcname" "data/$dest"
        aliased="$root"
    done
    # ⚠️ A missing source must be LOUD. Silence here is what produced the
    # original defect: data/$dest keeps its last copy and the page goes on
    # serving it, looking normal and being old.
    if [ -z "$aliased" ]; then
        echo "$(date): ⚠️ BLOCK ALIAS UNRESOLVED — $srcname not found in any source root, so data/$dest was NOT refreshed. If it exists it is now stale and the page is serving it." >&2
    fi
done

# Files whose names are not <registered-slug><suffix> — family rollups shared by
# several assets, and the Strategy event log. These stay explicit because there
# is no slug to derive them from.
for f in apyx_family.json cap_family.json ethena_family.json ethena_measurements_daily.json frax_backing.json frax_backing_history.json saturn_family.json strategy_events.json syrup_family.json; do
    [ -f "/home/danger/PegTracker/data/$f" ] || continue
    if [ "$f" = "syrup_family.json" ]; then
        if ! PYTHONDONTWRITEBYTECODE=1 python3 tools/copy_syrup_backing.py --family "/home/danger/PegTracker/data/$f" "data/$f"; then
            echo "$(date): ERROR Syrup family transport failed; retaining prior corrected snapshot" >&2
        fi
    else
        cp "/home/danger/PegTracker/data/$f" data/
    fi
done

if [ "$MODE" = preview ]; then
    echo "Publisher preview complete (producer file intake only; no collection, commit or push)."
    exit 0
fi

# ⚠️ AXIS 5 IS GENERATED, NOT COPIED. security_analyst's README invariant 1 is
# "no stored copies of derivable state — read fresh, cache nothing", written
# after a hand-maintained position table overstated exposure ~11x for eleven days
# because its largest row was an EXITED position. Their topology YAML is subject
# to the same rule, so this regenerates the axis-5 payload from their file on
# every sync instead of them committing a JSON that can drift from the walk.
#
# ⚠️ The emitted `as_of` is the WALK's observed_at, never this run's clock — a
# three-week-old walk must not render as fresh because the sync ran. Their own
# header states it: a laundered date is worse than a stale one.
#
# ⚠️ It emits NOTHING and does not fail the sync if their file is missing. A
# missing walk must leave axis 5 reading "Not assessed", which is honest; the
# failure mode to avoid is serving a stale copy of a walk that has been retracted.
if [ -f tools/emit_axis5.py ]; then
    # ⚠️ WAS `for slug in reusd_re`. A hand-typed loop naming ONE asset, in a
    # different language from the emitter's hand-typed dict — so fixing the
    # Python alone changed nothing, because the visible error came from the
    # Python and this loop never ran for anything else. Two hardcoded lists,
    # one symptom.
    #
    # Now every registered slug is offered; the emitter refuses the ones that
    # are not publishable (no walk on disk, or generator output rather than a
    # hand-walk) and emits nothing for them, which leaves axis 5 at
    # "Not assessed" exactly as before.
    # ⚠️ A REFUSAL DOES NOT REMOVE AN ALREADY-EMITTED FILE, and the comment above
    # ("leaves axis 5 at Not assessed") is only true for a slug that never had
    # one. Where a file exists and the source has since become unpublishable, the
    # page keeps serving it and it is never refreshed again — the exact "stale
    # copy of a retracted walk" this block says it avoids.
    #
    # Not auto-deleted: removing live content on a source-side gate change is a
    # bigger decision than a sync should make silently. Named loudly instead, so
    # it is a decision someone takes rather than a file nobody notices.
    for slug in $SLUGS; do
    # Approved grouped adapters own these files; generic copies would undo scope/grades.
    case "$slug" in fxsave|weeth|gho) continue ;; esac
        python3 tools/emit_axis5.py "$slug" --out data/ 2>&1 || {
            echo "$(date): axis5 emit skipped for $slug (source walk unavailable)" >&2
            if [ -f "data/${slug}_contract.json" ]; then
                echo "$(date): ⚠️ STALE AXIS 5 — data/${slug}_contract.json EXISTS but its source is no longer publishable. The page is serving a copy that will never refresh. Fix the source or delete the file." >&2
            fi
        }
    done
fi

# fxSP is produced by PegTracker on an eight-hour gate. This only transports
# and validates its files; no RPC or extra recurring job is installed here.
if [ "$MODE" = publish ] && [ ! -f .private-reviews/vaulttracker-fx-route/selector.json ] && [ -f tools/sync_fxsp_vault.py ] && python3 -c 'import json,sys;sys.exit(not any(a.get("slug")=="fxsp" and a.get("published") is True and a.get("dashboard_kind")=="vault" for a in json.load(open("data/assets.json"))))'; then
    if ! PYTHONDONTWRITEBYTECODE=1 python3 tools/sync_fxsp_vault.py --from-sync >/tmp/fxsp-consumer-sync.log 2>&1; then
        echo "$(date): ERROR fxSP consumer intake failed; original last-good observation retained (see /tmp/fxsp-consumer-sync.log)" >&2
    fi
fi

# thUSD native financial fields and histories are VT-owned. Specialist copies
# above remain intact; unavailable native data is product-local, never a Peg fallback.
if [ "$MODE" = publish ] && [ -f tools/sync_thusd_native.py ]; then
    if ! PYTHONDONTWRITEBYTECODE=1 python3 tools/sync_thusd_native.py; then
        echo "ERROR thUSD native consumer integrity/write failure; refusing mixed-source publication" >&2
        exit 1
    fi
fi

# USDS/sUSDS are measured by PegTracker, but the dashboard owns several
# cross-file semantics: retained pre/post executive observations, distinct
# fixed-rate capacity and quote-ladder meanings, and sUSDS's two-leg exit.  Run
# this only after every producer copy so an hourly refresh cannot erase them.
if [ -f tools/enrich_usds_feeds.py ]; then
    PYTHONPYCACHEPREFIX=/tmp/backing-monitor-pycache python3 tools/enrich_usds_feeds.py
fi

# Preserve separately qualified native diagnostic windows after normal copies.
python3 tools/project_native_window.py

# Spark's BlockAnalitica `backed` basis omits its direct sUSDS treasury balance,
# so comparing it alone with allocator debt creates a false shortfall.  Add the
# independent balanceOf read after enrichment has established the two explicit
# denominators.  Failure is loud and preserves the prior published observation.
if [ -f tools/reconcile_spark_star.py ]; then
    if ! PYTHONPYCACHEPREFIX=/tmp/backing-monitor-pycache python3 tools/reconcile_spark_star.py; then
        echo "$(date): ERROR Spark Star reconciliation failed; retaining the last published observation" >&2
    fi
fi

# Independent Syrup pool-cash / queued-share reads after all producer copies.
# Write unavailable status on failure so a prior success cannot look current.
if [ -f tools/refresh_syrup_redemptions.py ]; then
    if ! PYTHONPYCACHEPREFIX=/tmp/backing-monitor-pycache timeout 150 python3 tools/refresh_syrup_redemptions.py; then
        echo "$(date): WARNING Syrup redemption refresh incomplete; inspect observation status" >&2
    fi
fi

# Frontend changes are easy to leave unpublished: local JS/index.html edits can
# pass verification while Pages still serves the previous commit. Surface them
# at every sync so the operator can publish them deliberately; do not commit
# or discard them here.
DIRTY_FRONTEND=$(git status --porcelain -- js/ index.html)
if [ -n "$DIRTY_FRONTEND" ]; then
    FRONTEND_WARNING="$(date): WARNING frontend files are dirty at sync time (js/ or index.html) — publish intentionally; sync will not auto-commit them:"
    echo "$FRONTEND_WARNING" >&2
    echo "$FRONTEND_WARNING" >> sync.log
    echo "$DIRTY_FRONTEND" >&2
    echo "$DIRTY_FRONTEND" >> sync.log
fi

# A committed renderer can still be invisible to returning browsers when its
# script URL token in index.html predates the renderer. Compare the token's
# date with the renderer's latest commit date and surface stale tokens; this
# is advisory so sync never rewrites cache-bust tokens or commits frontend
# work automatically.
TOKEN_WARNINGS=""
for RENDERER in js/renderers/*.js; do
    RENDERER_NAME=$(basename "$RENDERER")
    TOKEN=$(sed -n "s#.*js/renderers/$RENDERER_NAME?v=\([^\"']*\).*#\1#p" index.html | head -1)
    if [ -z "$TOKEN" ]; then
        continue
    fi
    TOKEN_DATE=${TOKEN%%[!0-9]*}
    COMMIT_DATE=$(git log -1 --format='%cs' -- "$RENDERER")
    TOKEN_ISO=${TOKEN_DATE:0:4}-${TOKEN_DATE:4:2}-${TOKEN_DATE:6:2}
    if [ -n "$COMMIT_DATE" ] && [ "$COMMIT_DATE" \> "$TOKEN_ISO" ]; then
        TOKEN_WARNINGS="${TOKEN_WARNINGS}$(printf '%s\n' "js/renderers/$RENDERER_NAME: latest commit $COMMIT_DATE is newer than cache token $TOKEN")"
    fi
done
if [ -n "$TOKEN_WARNINGS" ]; then
    TOKEN_WARNING_HEADER="$(date): WARNING renderer cache tokens are stale (index.html may serve cached code):"
    echo "$TOKEN_WARNING_HEADER" >&2
    echo "$TOKEN_WARNING_HEADER" >> sync.log
    printf '%s' "$TOKEN_WARNINGS" >&2
    printf '%s' "$TOKEN_WARNINGS" >> sync.log
fi

# Public-safe read-only project evidence, through the existing sync only.
# Publication fingerprints do not auto-approve new or changed private rows.
if [ -f config/issuer_project_publication.json ]; then
    PYTHONDONTWRITEBYTECODE=1 python3 tools/build_issuer_project_evidence.py
    if [ -f /home/danger/VaultTracker/data/public/current.json ]; then
        PYTHONDONTWRITEBYTECODE=1 python3 tools/project_saturn_native_history.py /home/danger/VaultTracker/data/public data/saturn_native_nav_history.json || echo "ERROR Saturn native history rejected; retaining last good" >&2
    fi
fi

# Dated owner judgment; public allowlist, no score changes.
PYTHONDONTWRITEBYTECODE=1 python3 tools/build_strategy_filing_context.py
PYTHONDONTWRITEBYTECODE=1 python3 tools/build_ethena_dated_review.py
PYTHONDONTWRITEBYTECODE=1 python3 tools/build_usdai_coverage.py

# One shared third-party adapter; reads the existing issuer/verifier artifacts.
# Failure preserves immutable last-good evidence with original clocks and health.
if ! PYTHONDONTWRITEBYTECODE=1 python3 frxusd_defillama_evidence.py >/tmp/frxusd-shared-evidence.log; then
    echo "$(date): ERROR frxUSD shared evidence degraded; see /tmp/frxusd-shared-evidence.log" >&2
fi

# sSwanUSD staging consumes the existing VT generation, with original clocks.
# Pure local projection; stale/hash failure leaves the last-good payload intact.
if [ -f tools/build_sswanusd_staging.py ]; then
    if ! PYTHONDONTWRITEBYTECODE=1 python3 tools/build_sswanusd_staging.py; then
        echo "$(date): ERROR sSwanUSD staging projection failed; retaining last-good" >&2
    fi
fi

# Swan Coin staging consumes the already approved8h owner exports only.
if [ -f tools/build_swanusd_staging.py ]; then
    if ! PYTHONDONTWRITEBYTECODE=1 python3 tools/build_swanusd_staging.py; then
        echo "$(date): ERROR Swan Coin staging intake failed; retaining last good" >&2
    fi
fi

# Commit and push if changed
git add data/ previews/sswanusd/data/dashboard.json previews/swanusd/data/
if ! git diff --cached --quiet; then
    git commit -m "Update backing $(date +'%Y-%m-%d %H:%M')"
    if git push; then
        echo "$(date): Pushed updated backing data"
    else
        echo "$(date): ERROR git push failed — backing data NOT published; preserved local commit will be reviewed/archived by next preflight" >&2
        exit 1
    fi
else
    echo "$(date): No changes to push"
fi

# ⚠️ Run the conformance suite ON THE SYNC, because the sync is when feed SHAPE
# changes. check_feeds.py has twelve checks, each proven by seeding a failure,
# and until now it ran when I remembered to run it — which caught the cUSD
# peg-history source vanishing only because that happened mid-task.
#
# security_analyst named the shape: "a guard nobody runs is not a guard." Their
# join hard-errors correctly on a malformed observation file and stayed broken
# for two days because nothing ran it, while three batches were filed in the
# window reasoning from hand-assembled lists.
#
# ⚠️ It REPORTS, it does not block. The data is already committed and pushed
# above by design: a shape regression must not withhold fresh figures, and a
# suite that can stop publication is a suite someone eventually disables.
if [ -f check_feeds.py ]; then
    CHECK_OUT="$(python3 check_feeds.py 2>&1)"
    echo "$CHECK_OUT" | tail -1
    if echo "$CHECK_OUT" | grep -qE '^[1-9][0-9]* failures'; then
        # Distinct marker so a scan of the log finds it without reading every run.
        echo "$(date): FEED_CHECK_FAILURE" >&2
        echo "$CHECK_OUT" | grep -E '^\s+FAIL' >&2
    fi
fi
