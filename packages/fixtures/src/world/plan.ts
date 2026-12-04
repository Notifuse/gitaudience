/**
 * The special cases of the plan (fiche 23, "États couverts" and "cas
 * limites"): given to the first people of the world, so that each state and
 * each edge case exists at least once whatever the seed. The other people
 * follow the distributions of the scenario.
 */
export const specialCases = [
  // Edge cases of the profile.
  'long_fields', // login of 39 characters, name and company of 120
  'empty_fields', // no name, bio, location nor company
  'script_latin_accented',
  'script_cyrillic',
  'script_arabic',
  'script_chinese',
  'script_japanese',
  'bio_emoji',
  'email_in_bio', // an email under @example.com in the bio
  'blog_javascript', // a `javascript:` blog, shown as text
  'company_equals', // a company starting with `=` (escaped in the export)
  // Audience.
  'suspect_auto_counts', // 0 public repository and 0 follower; the owner marks it not suspect
  'suspect_auto_new_account', // account younger than 30 days
  'suspect_marked_by_owner', // a normal profile the owner marks suspect
  'gone',
  'out_of_audience', // every star on the "own" repositories removed
  'excluded_1',
  'excluded_2',
  'excluded_3',
  // Agent and review (v16, #108): agent motives, server motives built by the answer itself.
  'review_low_confidence', // agent motive
  'review_flag', // agent motive
  'review_evidence_not_admissible', // server motive: a source cited without notes
  'review_company_without_employer', // server motive: a company fact asserted without an employer
  'review_insufficient_research', // server motive (#144): no page read although the profile names an employer
  'ok_empty_profile', // (#145) a profile without any lead: its low confidence and sparse_profile go to no review
  'review_company_account', // (#148) a company account whose website names its founder: company_account
  'review_validated',
  'review_hidden_no_current', // to_review then hidden: skipped (review_hidden)
  'review_hidden_with_current', // done, then a to_review hidden: stays done
  'review_relaunched', // to_review then relaunched: pending (relaunch)
  'skipped_no_public_info',
  'skipped_not_a_person',
  'skipped_unreachable',
  'error_refused', // three schema refusals
  // Emails (v16, #109).
  'agent_email', // an address found by the crawler only
  'email_both', // the public address of the profile, seen by the crawler too: one row, two provenances
  'email_many', // three addresses found by the crawler
  'email_truncated', // more than 10 addresses seen: 10 kept (emails_truncated)
  'email_removed', // an address removed by an owner (E21), then relaunched: never created again
  // Team.
  'override_role',
  'override_removed',
  'override_employer',
  'notes_labels',
  'requalified', // enriched with v1, requalified after v2: pending (requalify)
  'employer_change_confirm', // the employer corrected, then a decision confirm on the company facts
  'employer_change_clear', // the employer corrected, then a decision clear
  'employer_change_pending', // the employer corrected, no decision (company_facts_pending)
  // P4, created after the configuration v2: relaunched by the team, served again (second service, #107).
  'p4_high',
  'p4_medium',
  'p4_low',
  'p4_unknown',
  // Profile changes.
  'profile_changed_reenriched', // two enrichments (history)
  'profile_changed_pending', // pending (profile_changed)
  // Starred lists.
  'list_capped',
  'list_hidden',
  'list_pending',
  // The last star of the world dates from the day before `now`.
  'starred_yesterday',
] as const;

export type SpecialCase = (typeof specialCases)[number];

export function specialCaseOf(index: number, enabled: boolean, people: number): SpecialCase | null {
  if (!enabled || people < specialCases.length) return null;
  return specialCases[index] ?? null;
}
