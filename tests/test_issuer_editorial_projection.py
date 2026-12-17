import copy
import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
from issuer_editorial_projection import add_editorials, public_editorial


class IssuerEditorialProjection(unittest.TestCase):
    """Synthetic documents test disclosure/identity boundaries, not issuer facts."""
    def setUp(self):
        self.selection = dict(asset_slug='example', project='example', component='receipt',
                              chain_id='eip155:1', address='0x'+'1'*40,
                              release_scopes=['staging'],
                              release_surface_labels={'staging': 'approved example staging'})
        self.editorial = dict(schema_version='da-issuer-editorial/1', producer='DeFiAnalyst',
                              project_slug='example', component_slug='receipt', chain='eip155:1',
                              exact_address='0x'+'1'*40,
                              summary=dict(text='Synthetic DA summary.', status='available',
                                           checked='2026-12-01', source_urls=['https://example.org/terms']),
                              events=[], coverage={
                                  'summary': dict(state='available', reason='Reviewed fixture'),
                                  'events': dict(state='incomplete', reason='No event review')})
        self.document = dict(schema_version='da-issuer-editorial-release/1',
                             project_slug='example', component_slug='receipt', chain='eip155:1',
                             exact_address='0x'+'1'*40, issuer_editorial=self.editorial,
                             clearance=dict(decision='cleared', publication_authorized=True,
                                            authorized_fields=['issuer_editorial.summary'],
                                            authorized_surfaces=['approved example staging'],
                                            events_publication_authorized=False))

    def test_summary_only_clearance_preserves_unknown_event_review(self):
        clean = public_editorial(self.document, self.selection, 'staging')
        self.assertEqual(clean['summary']['text'], 'Synthetic DA summary.')
        self.assertIsNone(clean['summary']['source_date'])
        self.assertEqual(clean['coverage']['events']['state'], 'incomplete')
        self.assertNotIn('clearance', clean)

    def test_staging_clearance_cannot_be_used_in_production(self):
        self.selection['release_scopes'].append('production')
        with self.assertRaises(ValueError):
            public_editorial(self.document, self.selection, 'production')

    def test_outer_and_inner_identities_are_both_required(self):
        for where in (self.document, self.editorial):
            previous = where['exact_address']
            where['exact_address'] = '0x'+'2'*40
            with self.assertRaises(ValueError):
                public_editorial(self.document, self.selection, 'staging')
            where['exact_address'] = previous

    def test_assessment_only_document_is_not_display_clearance(self):
        self.document['clearance']['publication_authorized'] = False
        with self.assertRaises(ValueError):
            public_editorial(self.document, self.selection, 'staging')

    def test_uncleared_events_do_not_leak_through_summary_clearance(self):
        self.editorial['events'] = [dict(id='private-event')]
        with self.assertRaises(ValueError):
            public_editorial(self.document, self.selection, 'staging')

    def test_empty_array_is_not_accepted_as_reviewed_empty(self):
        self.editorial['coverage']['events'] = dict(state='checked_empty', reason='No proof')
        with self.assertRaises(ValueError):
            public_editorial(self.document, self.selection, 'staging')

    def test_hash_failure_preserves_legacy_fields_without_fallback(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / 'source.json'
            source.write_text(json.dumps(self.document))
            selection = dict(self.selection, source_path=str(source),
                             sha256=hashlib.sha256(source.read_bytes()).hexdigest())
            profile = dict(project_slug='example', component_slug='receipt',
                           facts=[{'key': 'legacy', 'value': 'Keep'}])
            feed = {'component_profiles': {'example': copy.deepcopy(profile)}}
            add_editorials(feed, {'reviewed_issuer_editorials': [selection]}, 'staging')
            self.assertIn('issuer_editorial', feed['component_profiles']['example'])
            source.write_text(source.read_text()+' ')
            add_editorials(feed, {'reviewed_issuer_editorials': [selection]}, 'staging')
            actual = feed['component_profiles']['example']
            self.assertNotIn('issuer_editorial', actual)
            self.assertEqual(actual['facts'], profile['facts'])
            self.assertEqual(actual['issuer_editorial_selection']['status'],
                             'unavailable_selected_editorial')
            self.assertNotIn(folder, json.dumps(feed))

    def test_explicit_editorial_only_profile_and_hash_failure(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / 'source.json'
            source.write_text(json.dumps(self.document))
            selected = dict(self.selection, source_path=str(source), sha256=hashlib.sha256(source.read_bytes()).hexdigest())
            feed = {'component_profiles': {}}
            add_editorials(feed, {'reviewed_issuer_editorials': [selected]}, 'staging')
            self.assertNotIn('example', feed['component_profiles'])
            selected['editorial_only_profile'] = True
            add_editorials(feed, {'reviewed_issuer_editorials': [selected]}, 'staging')
            profile = feed['component_profiles']['example']
            self.assertEqual(profile['facts'], [])
            self.assertEqual(profile['entities'], [])
            self.assertNotIn('score', profile)
            self.assertEqual(profile['issuer_editorial']['summary']['text'], self.editorial['summary']['text'])
            source.write_text(source.read_text() + ' ')
            add_editorials(feed, {'reviewed_issuer_editorials': [selected]}, 'staging')
            self.assertNotIn('issuer_editorial', profile)

    def test_individual_document_checks_are_preserved(self):
        self.editorial['summary']['source_checks'] = [dict(url='https://example.org/terms', checked='2026-11-02', key='terms')]
        result = public_editorial(self.document, self.selection, 'staging')
        self.assertEqual(result['summary']['source_checks'], self.editorial['summary']['source_checks'])
        self.editorial['summary']['source_checks'][0]['url'] = 'file:///private'
        with self.assertRaises(ValueError):
            public_editorial(self.document, self.selection, 'staging')

    def test_unselected_assets_are_unchanged(self):
        feed = {'component_profiles': {'other': {'facts': [], 'score': 5.5}}}
        original = copy.deepcopy(feed)
        self.assertEqual(add_editorials(feed, {}), original)

    def test_specialist_links_require_public_https(self):
        self.document['clearance']['events_publication_authorized'] = True
        self.document['clearance']['authorized_fields'].append('issuer_editorial.events')
        self.editorial['events'] = [dict(id='one', title='Synthetic event',
            text='Synthetic documentary fixture.', status='announced',
            source_urls=['https://example.org/event'],
            specialist_attribution={'owner': 'Example', 'url': 'javascript:alert(1)'})]
        with self.assertRaises(ValueError):
            public_editorial(self.document, self.selection, 'staging')


if __name__ == '__main__':
    unittest.main()
