"""Allowlisted DA editorial projection; selection is exact and display-scoped."""
import hashlib
import json
from pathlib import Path
from urllib.parse import urlsplit

SCHEMA = 'da-issuer-editorial/1'
STATES = {'available', 'checked_empty', 'incomplete', 'unavailable', 'stale',
          'public_review_pending'}
DATES = ('source_date', 'as_of', 'checked', 'retrieved_at', 'observed_at')
EVENT_DATES = ('event_date', 'effective_at', 'published_at', 'executed_at', 'checked')


def require(condition, message):
    if not condition:
        raise ValueError(message)


def links(values):
    require(isinstance(values, list) and bool(values), 'Missing public sources')
    for value in values:
        require(isinstance(value, str), 'Invalid public source')
        uri = urlsplit(value)
        require(uri.scheme == 'https' and uri.netloc and not uri.username,
                'Invalid public source')
    return values


def date_fields(row, names):
    require(all(row.get(k) is None or isinstance(row.get(k), str) for k in names),
            'Invalid source date')
    return {key: row.get(key) for key in names}


def public_editorial(document, selection, release_scope='production'):
    """Return only cleared reader copy, never the card's other internal fields."""
    require(release_scope in selection.get('release_scopes', []),
            'Selected release scope unavailable')
    scoped_release = document.get('schema_version') == 'da-issuer-editorial-release/1'
    if scoped_release:
        clearance = document.get('clearance', {})
        require(clearance.get('decision') == 'cleared'
                and clearance.get('publication_authorized') is True
                and 'issuer_editorial.summary' in clearance.get('authorized_fields', []),
                'Summary not cleared for display')
        surface = selection.get('release_surface_labels', {}).get(release_scope)
        require(surface and surface in clearance.get('authorized_surfaces', []),
                'Source not cleared for selected surface')
        events_cleared = (clearance.get('events_publication_authorized') is True
                          and 'issuer_editorial.events' in clearance.get('authorized_fields', []))
    else:
        require(document.get('reader_copy_public_safe') is True
                and document.get('publication_authorized') is True,
                'Source not authorized for display')
        events_cleared = True
    editorial = document.get('issuer_editorial')
    require(isinstance(editorial, dict) and editorial.get('schema_version') == SCHEMA
            and editorial.get('producer') == 'DeFiAnalyst', 'Invalid editorial source')
    expected = (selection['project'], selection['component'], selection['chain_id'],
                selection['address'].lower())
    actual = (editorial.get('project_slug'), editorial.get('component_slug'),
              editorial.get('chain'), str(editorial.get('exact_address', '')).lower())
    require(actual == expected, 'Editorial identity differs')
    outer = ((document.get('project_slug'), document.get('component_slug'),
              document.get('chain'), str(document.get('exact_address', '')).lower())
             if scoped_release else
             (document.get('canonical_project'), document.get('component'),
              document.get('chain_id'), str(document.get('address', '')).lower()))
    require(outer == expected,
            'Card identity differs')
    coverage = editorial.get('coverage')
    require(isinstance(coverage, dict), 'Coverage missing')
    clean_coverage = {}
    for key in ('summary', 'events'):
        row = coverage.get(key, {})
        require(row.get('state') in STATES and isinstance(row.get('reason'), str),
                'Invalid coverage')
        clean_coverage[key] = {'state': row['state'], 'reason': row['reason'],
                               **date_fields(row, ('checked', 'through_date'))}
    summary = editorial.get('summary')
    clean_summary = None
    if summary is not None:
        require(isinstance(summary, dict) and isinstance(summary.get('text'), str)
                and summary['text'].strip() and summary.get('status') in STATES,
                'Invalid summary')
        clean_summary = {'text': summary['text'], 'status': summary['status'],
                         'source_urls': links(summary.get('source_urls')),
                         **date_fields(summary, DATES)}
        checks=summary.get('source_checks')
        if checks is not None:
            require(isinstance(checks,list) and len(checks)<=32,'Invalid per-source checks')
            clean_summary['source_checks']=[]
            for row in checks:
                require(isinstance(row,dict) and isinstance(row.get('checked'),str),'Invalid per-source clock')
                links([row.get('url')])
                clean_summary['source_checks'].append({k:row[k] for k in ('url','checked','key') if isinstance(row.get(k),str)})
    require(clean_coverage['summary']['state'] != 'available' or clean_summary is not None,
            'Available summary missing')
    require(clean_coverage['summary']['state'] != 'checked_empty',
            'Issuer summary cannot be checked empty')
    events = editorial.get('events')
    require(isinstance(events, list) and len(events) <= 3, 'Invalid event count')
    require(events_cleared or not events, 'Uncleared events present')
    clean_events = []
    seen = set()
    for event in events:
        require(isinstance(event, dict), 'Invalid event')
        require(all(isinstance(event.get(k), str) and event[k].strip()
                    for k in ('id', 'title', 'text', 'status')), 'Event fields missing')
        require(event['id'] not in seen, 'Duplicate event')
        seen.add(event['id'])
        require(event.get('component_slug', selection['component']) == selection['component'],
                'Event component differs')
        attribution = event.get('specialist_attribution')
        require(attribution is None or isinstance(attribution, dict), 'Invalid attribution')
        attribution = ({k: attribution[k] for k in ('owner', 'label', 'url')
                        if isinstance(attribution.get(k), str)} if attribution else None)
        if attribution and attribution.get('url'):
            links([attribution['url']])
        clean_events.append({key: event[key] for key in ('id', 'title', 'text', 'status')}
                            | {'source_urls': links(event.get('source_urls')),
                               'specialist_attribution': attribution,
                               **date_fields(event, EVENT_DATES)})
    event_coverage = clean_coverage['events']
    require(events_cleared or event_coverage['state'] in
            {'incomplete', 'unavailable', 'stale', 'public_review_pending'},
            'Uncleared event coverage cannot imply checked completion')
    if event_coverage['state'] == 'checked_empty':
        require(not clean_events and event_coverage['checked'],
                'Checked-empty requires dated review and no events')
    require(event_coverage['state'] != 'available' or bool(clean_events),
            'Available event coverage is not checked-empty')
    return {'schema_version': SCHEMA, 'producer': 'DeFiAnalyst',
            'project_slug': expected[0], 'component_slug': expected[1],
            'chain': expected[2], 'exact_address': expected[3],
            'summary': clean_summary, 'events': clean_events, 'coverage': clean_coverage}


def add_editorials(feed, policy, release_scope='production'):
    """Do nothing for unmigrated components; a selected failure stays explicit."""
    for selection in policy.get('reviewed_issuer_editorials', []):
        asset = selection['asset_slug']
        profile = feed.get('component_profiles', {}).get(asset)
        if profile is None:
            if selection.get('editorial_only_profile') is not True:
                continue
            profile={'project_slug':selection['project'],'component_slug':selection['component'],
                     'name':selection.get('display_name',asset),'status':'unavailable_selected_source',
                     'entities':[],'facts':[],'coverage':{'documentary_scope':{'state':'selected_editorial_only','meaning':'Only the cleared summary, terms and selected dated events; no family facts or scores inherited.'}},
                     'editorial_only':True,'profile_checked':None,'handback_checked':selection.get('reviewed_at')}
            feed.setdefault('component_profiles',{})[asset]=profile
        profile.pop('issuer_editorial', None)
        marker = {'status': 'unavailable_selected_editorial', 'source_owner': 'DeFiAnalyst',
                  'project': selection['project'], 'component': selection['component'],
                  'chain_id': selection['chain_id'], 'address': selection['address'].lower()}
        profile['issuer_editorial_selection'] = marker
        try:
            require((profile['project_slug'], profile['component_slug']) ==
                    (selection['project'], selection['component']), 'Component projection differs')
            raw = Path(selection['source_path']).read_bytes()
            require(hashlib.sha256(raw).hexdigest() == selection['sha256'],
                    'Selected editorial changed')
            profile['issuer_editorial'] = public_editorial(json.loads(raw), selection,
                                                         release_scope)
            marker['status'] = 'available_selected_editorial'
            if profile.get('editorial_only'): profile['status']='available_selected_fields'
        except (OSError, ValueError, TypeError, KeyError):
            # No file paths, raw errors or private fallback in the public payload.
            marker['reason'] = 'Selected editorial unavailable, changed or uncleared for this view'
    return feed


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--feed', type=Path, required=True)
    parser.add_argument('--policy', type=Path, required=True)
    parser.add_argument('--release-scope', choices=('preview', 'staging', 'production'),
                        required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    if args.output.resolve() == args.feed.resolve():
        parser.error('Use a separate output; preserve the source feed')
    feed = json.loads(args.feed.read_text())
    result = add_editorials(feed, json.loads(args.policy.read_text()), args.release_scope)
    temporary = args.output.with_suffix(args.output.suffix + '.tmp')
    temporary.write_text(json.dumps(result, indent=2) + '\n')
    temporary.replace(args.output)
