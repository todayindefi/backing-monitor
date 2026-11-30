# Dashboard delivery contract

This is the implementation gate for the six-axis build spec. It applies equally
to the shared asset renderer, vault shell and any specifically requested prototype.
The user does not need to repeat the contents of each axis in a dashboard request.

## Required capabilities

`config/dashboard_content_requirements.json` is the machine-readable checklist.
The per-axis meaning is maintained in `skills/bm-six-axis-dashboard/SKILL.md` and
`specs/six-axis-dashboard-spec.md` §4. This checklist covers reader-facing output,
not just JSON schema or section/score presence.

For each capability, record `state`, `owner`, `source`, `selector` and `reason` in
a content receipt. States are:

- `implemented`: the supported content is actually visible in the served DOM.
- `not_applicable`: a source-qualified product reason makes it inapplicable.
  Record `applicability_evidence` and `alternative`; a lack of research is not a reason.
- `gap`: missing input or implementation. Record `next_action` and `completion_criterion`.

Every capability needs a real DOM selector. Browser QA must assert that supported
contents appear in that element, and that links work. The checker does not inspect
the browser itself. An accepted browser receipt must list every capability checked
against the current selected and served payload, plus four theme/viewport cases.

## Honest completion states

- `staging_partial`: a hosted evaluable dashboard with explicit missing capabilities.
- `complete`: every applicable capability is implemented, every exclusion justified,
  the selected/served data match, and content-specific served browser QA passes.

Missing price history, unrequested depth inputs, an unlinked dependency or hidden
issuer description cannot be converted into completion by adding a risk score.
A legitimate NAV-only product can instead satisfy stability with measured NAV
history and an explicit market applicability explanation. One-point charts say
one point. No implied historical trend, zero depth or assured cash.

Documented economic/legal uncertainty need not block a useful complete dashboard:
its accurate display may be the finished content. Missing obtainable measurements
and absent UI elements are a different category and remain gaps. A preview with
those gaps may be deployed to staging, clearly labelled partial; it cannot be
reported complete or promoted by this checker.

## Release checks

Run `tools/check_dashboard_content.py RECEIPT --require-complete` before describing
work as complete. Review missing-source dispositions with the designated producer,
reuse normal exports and existing collection first, and perform the source/DOM
diff. Feed conformance, rendering tests, shared-handoff validation and this gate
answer different questions; none substitutes for the others.

Cadence checks must name the actual scheduled checkout and show the entire
producer-to-hosted-payload path. A source job alone does not prove a hosted page
updates. Publication permissions remain separate from content readiness.
