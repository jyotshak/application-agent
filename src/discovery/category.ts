/**
 * Role-category classification — user request (2026-07-28): split the corpus by
 * category into separate files, so software roles can be fetched/stored/scored without
 * the rest of a company's board (sales, marketing, finance, ...) in the way.
 *
 * Signal is `departments` (structured, straight from the ATS — Greenhouse/Ashby both
 * report a real department tree per posting) plus `title`, combined into one haystack.
 * Neither is an LLM call — this is a keyword classifier, same "cheap, deterministic,
 * lenient" philosophy as `src/relevance/prefilter.ts`: a coarse triage, not a precise
 * judgment, with `other` as the safe landing spot for anything ambiguous rather than a
 * wrong guess into `software_engineering`. Ordering matters — see `classifyCategory`.
 */

import type { Job } from './types.ts';

export type JobCategory =
  | 'software_engineering'
  | 'devops_sre'
  | 'qa_testing'
  | 'product'
  | 'marketing_sales'
  | 'business'
  | 'finance'
  | 'other';

/** Every category this classifier can produce — used to always write a stable set of files, even empty ones. */
export const ALL_CATEGORIES: JobCategory[] = [
  'software_engineering',
  'devops_sre',
  'qa_testing',
  'product',
  'marketing_sales',
  'business',
  'finance',
  'other',
];

/**
 * Categories the apply pipeline actually targets by default — per explicit instruction:
 * "I just am applying for software roles (no devops or testing roles)". `devops_sre` and
 * `qa_testing` are still fetched and stored (see `probe-greenhouse.ts`/`probe-ashby.ts`),
 * just excluded from `loadCorpus()`'s default unless a caller asks for them.
 */
export const DEFAULT_APPLY_CATEGORIES: JobCategory[] = ['software_engineering'];

/**
 * Classifies one posting from its department tree and title. Checked in this specific
 * order because several rules would otherwise misfire against the generic
 * `software_engineering` catch-all — "Sales Engineer", "Solutions Engineer", "Security
 * Engineer", and "QA/Test Engineer" all contain the literal word "engineer", so anything
 * that should route elsewhere must be checked *before* the broad engineering match, not
 * after. Business and product are intentionally narrow/late since "Product Marketing",
 * "Product Specialists", and "Business Development" all contain a category name that
 * belongs to a *different* bucket than the one their own word suggests.
 */
export function classifyCategory(job: Pick<Job, 'departments' | 'title'>): JobCategory {
  const departmentText = (job.departments ?? []).join(' ').toLowerCase();
  const titleText = job.title.toLowerCase();
  const haystack = `${departmentText} ${titleText}`;
  const has = (re: RegExp): boolean => re.test(haystack);

  if (has(/\bfinance\b|\baccounting\b|\btreasury\b|\bfp&?a\b|\bcontroller\b/)) return 'finance';

  // Must precede software_engineering: "QA Engineer", "Test Engineer", "SDET" all
  // contain "engineer" and would otherwise land in the wrong bucket.
  //
  // Department (structured) is checked against the broad pattern, but title (free text)
  // only against the narrow one — confirmed against a real false positive: "Principal
  // Software Engineer: Distributed Systems (Config, Test, & Deployment)" is a genuine
  // senior engineering role whose title happens to contain the bare word "Test" as one
  // item in a list of pipeline stages, not as a role. The broad pattern misfired on that
  // single word; the narrow one requires "test"/"testing" to sit next to a role noun
  // ("Test Engineer", "QA Analyst"), which incidental mentions like that one don't do.
  // Losing a real engineering role to a miscategorization is worse than the reverse (an
  // ops-flavored title slipping into software_engineering just scores low downstream).
  const QA_BROAD = /\bqa\b|quality assurance|\bsdet\b|\btest(er|ing)?\b/;
  const QA_NARROW = /\bqa\b|\bsdet\b|quality assurance|\btest(ing)?\s+(engineer|analyst|lead|manager|specialist)\b|\b(engineer|analyst|lead|manager|specialist)\s+test(ing)?\b/;
  if (QA_BROAD.test(departmentText) || QA_NARROW.test(titleText)) return 'qa_testing';

  // Must precede software_engineering: SRE/platform/security roles are frequently
  // titled "... Engineer" too.
  //
  // Department alone is a much weaker signal than title here, and is deliberately kept
  // narrow — confirmed against real postings: Anthropic files a "Business Systems
  // Analyst" and an "Engineering Manager, GRC Platform" under a department literally
  // just called "Security" alongside genuine "IT Support Engineer" roles, and files
  // core "Senior Software Engineer, Inference" / "Kubernetes Platform" roles under
  // "Software Engineering - Infrastructure". Neither department name reliably predicts
  // an ops-flavored role, so a bare "infrastructure"/"security"/"platform" department
  // qualifier must not override an explicit "Software Engineer" title. Title only counts
  // when it names an ops-flavored role outright, not merely a project/system it touches.
  const DEVOPS_TITLE =
    /\bdevops\b|\bsre\b|site reliability|infrastructure engineer|platform engineer|network engineer|cloud engineer|security engineer|security analyst|it support|corporate it|\bhelpdesk\b|hardware engineer/;
  const DEVOPS_DEPT = /\bdevops\b|\bsre\b|site reliability|\bhelpdesk\b|corporate it|it support/;
  if (DEVOPS_TITLE.test(titleText) || DEVOPS_DEPT.test(departmentText)) return 'devops_sre';

  // Must precede both product and software_engineering: "Sales Engineer", "Solutions
  // Engineer", "Field Engineering", and "Product Marketing" all contain a word that
  // would otherwise misroute them.
  if (
    has(
      /\bsales\b|\bmarketing\b|business development|account executive|solutions? engineer|field engineering|customer success|customer experience|technical success|go[\s-]?to[\s-]?market|demand generation|revenue operations|\bbdr\b|\bsdr\b|delivery solutions?/,
    )
  ) {
    return 'marketing_sales';
  }

  // Must precede software_engineering, for the same reason marketing_sales does: a
  // "Technical Recruiter" or an "Engineering Program Coordinator" contains the very word
  // the catch-all matches on. Added 2026-07-31 — until then there was no bucket for these
  // at all, so they fell through to `other`, which the pre-fetch exclusion in
  // prefilter.ts treats as "ambiguous, keep it". HR is not ambiguous; the user named it
  // outright as something to drop. Filed under `business` rather than a new category so
  // the on-disk corpus layout (one file per category) doesn't change.
  //
  // Kept narrow and role-naming: no real software title contains "recruiter", "human
  // resources", or "paralegal", and matching on those words specifically avoids the trap
  // that a bare "people"/"legal" qualifier would fall into (a "People Research Scientist"
  // and a "Legal Tech Engineer" are both genuine technical roles).
  //
  // The second group is the industrial/operations vocabulary that broad manufacturing
  // boards are full of — Bosch alone posts thousands. Added once those boards were
  // actually fetched and 21 of 26 postings landed in `other`, which the pre-fetch filter
  // reads as "ambiguous, keep it": roles like "Plant HSE Lead" are not ambiguous, they
  // simply had no bucket. Every term here names a function outright; none is a qualifier
  // that could sit in front of a software title. Notable omissions, on purpose:
  // "production" (Meta-style "Production Engineer" is an SRE role), "communications"
  // (a Communications Engineer is RF hardware), and "support" (Support Engineer is
  // already devops_sre's).
  //
  // Bare `legal`/`human resources` are matched against the *department* only, never the
  // title — the same department-vs-title split the QA and devops rules above use, and for
  // the same reason. A department named "Legal" is structured data from the ATS and means
  // exactly what it says (it is how three "Patent Agent" postings were filed); the word
  // sitting in a free-text title does not ("Legal Tech Engineer" is a software role).
  const NON_TECHNICAL_FUNCTION =
    /human resources|\bhris\b|recruit(er|ing|ment)|talent acquisition|people operations|\bpeople ops\b|compensation and benefits|\bparalegal\b|legal counsel|general counsel|\battorney\b|executive assistant|administrative assistant|office manager|\bfacilities\b|\behs\b|\bhse\b|health(,| and|&) safety|environmental health|\bmanufacturing\b|\blogistics\b|supply chain|\bprocurement\b|purchasing|\bwarehouse\b|real estate|corporate communications|public relations|customer service/;
  const NON_TECHNICAL_DEPARTMENT = /\blegal\b|\bhuman resources\b|\bcompliance\b/;
  if (has(NON_TECHNICAL_FUNCTION) || NON_TECHNICAL_DEPARTMENT.test(departmentText)) return 'business';

  // Narrow on purpose: bare "Product" department, or an explicit PM/owner title. Kept
  // strict because "Product Specialists" (customer-facing) and "Product Design" are not
  // product-management roles, and the broader marketing_sales check above already took
  // "Product Marketing".
  if (has(/\bproduct manager\b|\bproduct owner\b|\btpm\b|technical program manager/)) return 'product';
  if (has(/(^|\s)product(\s|$)/) && !has(/\bproduct specialist/)) return 'product';

  // The broad catch-all — only reached once every narrower, more specific bucket above
  // has already had first refusal. Excludes a few confirmed non-engineering titles that
  // otherwise slipped through on an incidental word or a noisy department: "Senior GRC
  // Analyst, HIPAA" (department "315 Security Engineering" — "Engineering" is a false
  // signal there) and "Principal Strategy Manager, Developer Acquisitions" (title
  // contains "Developer" describing the audience being marketed *to*, not the role
  // itself) both landed in software_engineering before this.
  // `advoca(cy|te)` and `engagement`, not the bare `advocacy` this had until 2026-08-01:
  // the actual job title is "Senior Developer Advocate", which the noun form never
  // matched, so four of them were sitting in software_engineering. Same for Roblox's
  // "Developer Engagement Representative". Every alternative here still requires the
  // literal word "developer" in front, so "Software Engineer, Developer Experience" — a
  // real engineering discipline, and a title this must not touch — is unaffected.
  const NON_ENGINEERING_TITLE =
    /\bgrc\b|compliance analyst|operations manager|operations lead|premier support|strategy manager|developer (acquisition|relations|marketing|advoca(cy|te)|engagement|evangelis)/;
  if (!NON_ENGINEERING_TITLE.test(titleText) && has(/\bengineer(ing)?\b|\bdeveloper\b|\bsoftware\b|applied ai|machine learning|\bml\b|research engineer/)) {
    return 'software_engineering';
  }

  if (has(/operations|\bstrategy\b|program manager|project manager|corporate development|hq management|professional services/)) {
    return 'business';
  }

  return 'other';
}
