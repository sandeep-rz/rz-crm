# WACRM upstream review — 6 December 2026

## Recommendation

There are **no new functional upstream changes to port since the November review**. The two newly reachable commits change only `README.md`. Keep the current RZ application implementation intact. Optional older features remain available for selective integration; Inbox sidebar tag editing is the most contained next addition.

## Verified baseline

- Local fork: `main`, `fb9ac59` (`fix migration`), clean at the start of this review.
- Upstream: `ArnasDon/wacrm` `main`, `97f74e0313d2ba6ec81d12f33058e614c6b11377`.
- Live GitHub comparisons verified both that upstream is two commits ahead of the previous reviewed tip `6dbeb5bf94d4cf01be351272d0d45b64b1a684d4` and that current `main` exactly matches `97f74e0`. The local upstream objects match that tip. The combined changed-file list contains only `README.md`.
- The earlier RZ integration is now committed as `6ed5df67` (`Integrate upstream security and reliability fixes`), an ancestor of current HEAD. This supersedes the historical uncommitted status in the November implementation report.
- Prior RZ commits `c0c98fa`, `6878c06`, `73a0ef9` and `a240e21` remain ancestors. Current source retains the notification query hook, named template parameters, atomic flow graph save, invitation request guards and audience-estimate sequence guard.
- Since that integration, RZ has substantial additional PMS/automation work, including guest recipient validation, contact recovery, execution history and durable reconciliation/checkpoint/fairness changes. The current migration chain extends through 97. Those changes are part of the baseline to preserve, not candidates for replacement with upstream files.

## New upstream commits

| Commit                                                                                                      | Change                                                                                          | Decision                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| [`c450fe80`](https://github.com/ArnasDon/wacrm/commit/c450fe80da6c1f26c589823bf03febf8f81d0c7c), 4 December | README positioning, public documentation links and clarification about similarly named products | No application benefit to port. Optionally update documentation links separately; do not treat marketing wording as a feature or security fix. |
| [`97f74e03`](https://github.com/ArnasDon/wacrm/commit/97f74e0313d2ba6ec81d12f33058e614c6b11377), 4 December | Merge of the README change                                                                      | No separate behavior to port.                                                                                                                  |

There are no new source-code, database migration, dependency or lockfile changes in this range. A wholesale upstream merge is unnecessary.

## Useful older features still absent

These are previously deferred features, not newly published commits. Their absence was checked against current RZ source.

### 1. Recommended optional addition: edit contact tags directly in Inbox

Source: [`0e335dab`](https://github.com/ArnasDon/wacrm/commit/0e335dab57818132cc8115418dabbd91a22c3a54).

The current Inbox contact sidebar displays assigned tags but has no add/remove handlers. Upstream adds a tag selector and removal controls. RZ already has `addContactTag` and `deleteContactTag` client adapters, so the feature can reuse the existing authorized tag endpoints and automation dispatch.

Port only the controls and necessary state. Filter the available tag catalog by the active workspace, use RZ role helpers, ignore late responses after contact/workspace switches and retain existing notes/deals/contact UI and theme. Preserve tag IDs and existing flow/automation references; do not mix in duplicate-tag deletion. This is a contained UI feature, not a prerequisite for correctness.

### 2. Useful larger addition: dashboard attention cards and reply queue

Sources: [`1ba12213`](https://github.com/ArnasDon/wacrm/commit/1ba12213d9d25ffad9a8fbb814fe164f85a970f3) and [`a20253a0`](https://github.com/ArnasDon/wacrm/commit/a20253a0653883b31ef5a7d3bfb618f7273f2e10).

Current RZ response metrics already use `dashboard_response_metrics`; do not re-port the old metric correction as missing work. The useful remaining additions are waiting/unassigned/failed-send attention views, a reply queue and configurable reply targets. The checked current dashboard source does not expose these queue/target features.

Add selected cards to the existing dashboard. Retain the RZ widgets and metrics, `account_members`, selected connection handling, workspace/property timezones and Coexistence history exclusions. Any new SQL must follow the current migration chain through 97. The previous compatibility review in `upstream-dashboard-reply-wait-review-2026-10-27.md` remains useful design context; its old source line references and baseline must not be treated as current implementation evidence.

### 3. Defer until separately designed: automation wait-for-reply

Sources: [`270a7de6`](https://github.com/ArnasDon/wacrm/commit/270a7de) and its follow-ups, including [`fe94ece`](https://github.com/ArnasDon/wacrm/commit/fe94ece).

No `wait_for_reply`, `awaiting_reply`, `parkForReply` or `resumeAwaitingReply` implementation was found in the checked RZ automation engine/builder/types. This feature could let a buttons/list action wait for a reply and continue the same automation.

It requires the largest adaptation. The current worker already claims contact-recovery-aware continuations and enforces completed-continuation/retry safety; the webhook processor already persists flow, automation and AI delivery stages. Integrate with those mechanisms rather than copying upstream's engine or adding an independent queue. Require conversation/connection-scoped matching, durable consume/replay behavior, atomic parking/claiming, expiry, current PMS guest/reservation eligibility and preserved semantic payloads/timezone policy. Existing timed waits, recovery continuations and automations must retain their behavior unless reply-wait is explicitly enabled.

## Deferred maintenance

Dependency bumps, broad localization, login layout and Docker/build tuning remain separate maintenance/product choices. There are no new dependency updates in the newly reviewed range, and this review does not establish a new dependency vulnerability finding. Do not replace RZ package files, translation catalogs, deployment configuration or migration history merely to match upstream.

## Local outcome and limits

This review added only this report. No application file, migration, Git ref, hosted database, provider or deployment was changed; no commit or push was performed. Tests were not rerun for this documentation-only review. Findings are based on current source inspection, local commit history and live upstream comparison; they do not establish hosted migration state or live end-to-end behavior.

Recommended order if more features are wanted: Inbox sidebar tag editing first, then additive dashboard attention features. Treat reply-wait as its own RZ-specific implementation project. No new functional upstream port is needed merely to catch up with December's commits.
