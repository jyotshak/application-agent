/**
 * Choice-field ("select" / react-select combobox) resolution: profile → the correct
 * option text on a real form.
 *
 * Two layers, cheapest first, per MVP.md §3.3's documented design ("Playwright fills
 * known fields; the model maps unrecognized form fields to profile keys"):
 *
 *   1. Label-pattern heuristics (`planForChoiceField`) for question shapes verified
 *      against real forms (Discord, Anthropic) — common phrasings ("are you legally
 *      authorized...", "sponsorship", EEO categories, relocation), not vendor-specific
 *      to either company.
 *   2. A Haiku fallback (`classifyUnmappedChoiceField`) for anything the heuristics
 *      don't recognize. Given the field's label, its actual rendered options, and a
 *      compact summary of the profile, the model either names the one option the known
 *      facts clearly support, or says it can't — the same "never guess a factual gate"
 *      rule as the heuristics, just enforced by the model instead of a regex.
 *
 * Layer 2 is skipped outright when Smart Autofill is off (`profile.freeTextTier !==
 * 'full_auto'`, Settings) — that's what "off" means: nothing unresolvable spends a model
 * call, an unmapped field is simply left for the user instead of classified by Haiku.
 *
 * Nothing here submits anything, same invariant as the rest of `src/apply/`.
 */

import type Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import type { Page } from 'playwright';
import {
  clickComboboxOption,
  readComboboxOptions,
  selectorFor,
  type FormField,
  type FormRoot,
} from './form.ts';
import { normalizeQuestion, type AnswerBankEntry, type Profile } from '../profile/schema.ts';
import { countryForPhone, resolveWildcardCountries } from '../relevance/countries.ts';

export interface ChoicePlan {
  desired: string;
  synonyms?: string[];
  /**
   * What gets typed into the search box, if different from `desired`. Needed for
   * geocode-backed fields whose lookup can choke on punctuation a person would
   * naturally type ("Springfield, IL" returns nothing; "Springfield" alone works).
   */
  queryHint?: string;
  /**
   * Retried against the same rendered options if `desired` matches ambiguously (more
   * than one option) or not at all. Built for race/ethnicity: some forms render only
   * the coarse EEO category ("Asian"), others split it into regions ("East Asian",
   * "South Asian", "Southeast Asian" ...) with no label wording to tell them apart in
   * advance — confirmed against a real Ashby (Benchling) posting labeled just
   * "Ethnicity" whose options were the granular list, where the coarse value "Asian"
   * matched three different options as a substring and correctly refused to guess among
   * them. `profile.eeo.raceDetail`, when the user gave one, resolves that ambiguity
   * without it needing to be the first thing tried — the coarse value is still right
   * for the (more common) coarse-only form.
   */
  fallbackDesired?: string;
}

/**
 * Geocode-backed location fields return full state names ("Springfield, Illinois, United
 * States"), not the two-letter abbreviation a person would naturally type. Only the
 * states actually reachable from this project's current registry are needed; add more
 * if a future posting's location comes from elsewhere.
 */
const US_STATE_ABBREVIATIONS: Record<string, string> = {
  nj: 'new jersey',
  ny: 'new york',
  ca: 'california',
  wa: 'washington',
  tx: 'texas',
  ma: 'massachusetts',
  il: 'illinois',
  ga: 'georgia',
  co: 'colorado',
};

/** Expands a trailing state abbreviation ("Springfield, IL" -> "Springfield, Illinois"), or null if there isn't one. */
export function expandStateAbbreviation(location: string): string | null {
  const match = location.match(/^(.*),\s*([a-z]{2})$/i);
  if (!match) return null;
  const [, city, abbr] = match;
  const full = abbr ? US_STATE_ABBREVIATIONS[abbr.toLowerCase()] : undefined;
  return full ? `${city}, ${full}` : null;
}

/**
 * Resolves a relocation-style or in-person-attendance question from the user's ordered
 * location preferences. A broad entry like "United States" or "India" is a country-level
 * wildcard: per explicit product decision, a question about any place it covers resolves
 * "yes" without being asked per application — this derives from an already-stated soft
 * preference, it does not guess a fact. Covers both "willing to relocate to X" and "open
 * to working in-person at [office] N% of the time" — being physically present at a
 * location the user already committed to is implied regardless of what percentage is
 * asked.
 *
 * Generalized (2026-07-28) from a hardcoded US-only wildcard to any country in
 * `countries.ts`'s table — this project now applies to postings from more than one
 * country's ATS, not just US-based ones, so "presumed domestic" can no longer mean
 * "presumed US": a user with an India wildcard gets the same "yes" for an unlabeled
 * office-attendance question, on the same reasoning, for an Indian posting.
 */
export function resolveRelocationAnswer(questionLabel: string, profile: Profile): 'Yes' | 'No' | null {
  const locations = profile.preferences.locations;
  if (locations.length === 0) return null;

  const label = questionLabel.toLowerCase();

  const namedMatch = locations.some((loc) => label.includes(loc.toLowerCase()));
  if (namedMatch) return 'Yes';

  if (resolveWildcardCountries(locations).length > 0) return 'Yes';

  return null;
}

/**
 * Heuristic layer. Returns null (not "unknown") when the profile doesn't cover the
 * question — that's the correct outcome for a factual gate with no answer, not a bug.
 */
export function planForChoiceField(field: FormField, profile: Profile): ChoicePlan | null {
  const l = field.label.toLowerCase();

  if (field.id === 'country' && /country/.test(l)) {
    // The phone-number country-code widget, not a nationality/work-location question —
    // deriving this from the phone number's own calling code is formatting, not a new
    // claim. Generalized from a hardcoded "+1 -> United States" check so a user with an
    // Indian (or other seeded-country) phone number gets this answered too.
    const country = profile.phone ? countryForPhone(profile.phone) : null;
    return country ? { desired: country } : null;
  }
  // Broadened from the literal "legally authorized to work" — confirmed against a real
  // Ashby (Ramp) posting phrased as "currently based in the U.S. ... and/or currently
  // authorized to work in one of these locations?", which the old, narrower regex missed
  // entirely. That's not a cosmetic miss: without this rule catching it first, the
  // question fell through to the `currently based|currently located` rule further below,
  // which answers from `currentLocation` being non-null — the wrong fact entirely for a
  // work-authorization question (being located somewhere says nothing about being legally
  // authorized to work there). This must be checked, and must match, before that rule.
  if (/authorized to work/.test(l)) {
    return profile.workAuthorization.authorized === null
      ? null
      : { desired: profile.workAuthorization.authorized ? 'Yes' : 'No' };
  }
  if (/sponsor/.test(l)) {
    return profile.workAuthorization.needsSponsorship === null
      ? null
      : { desired: profile.workAuthorization.needsSponsorship ? 'Yes' : 'No' };
  }
  // Ashby's own built-in candidate-location field is labeled just "Location" — no
  // "(city)" qualifier the way some Greenhouse forms phrase it. A bare `^location$` is
  // safe to treat the same way here: at this point `field` is already known to be a
  // combobox/select (see resolveChoiceField), so the worst case for a company-specific
  // small-list "preferred office location" field mislabeled the same way is a
  // non-matching `pickBestOption` (action: 'failed'), never a wrong click.
  if (/location.*\(city\)|location.*city|^location\s*\*?$/.test(l)) {
    if (!profile.currentLocation) return null;
    const expanded = expandStateAbbreviation(profile.currentLocation);
    return {
      desired: profile.currentLocation,
      synonyms: expanded ? [expanded] : [],
      queryHint: (profile.currentLocation.split(',')[0] ?? profile.currentLocation).trim(),
    };
  }
  if (/lgbtq/.test(l)) {
    if (!profile.eeo.sexualOrientation) return null;
    return { desired: /straight|hetero/i.test(profile.eeo.sexualOrientation) ? 'No' : 'Yes' };
  }
  if (/gender identity/.test(l)) {
    if (!profile.eeo.gender) return null;
    const g = profile.eeo.gender.toLowerCase();
    return { desired: profile.eeo.gender, synonyms: g === 'male' ? ['man'] : g === 'female' ? ['woman'] : [] };
  }
  if (/\bgender\b/.test(l)) {
    return profile.eeo.gender ? { desired: profile.eeo.gender } : null;
  }
  if (/race.*ethnicity.*\(optional\)/.test(l)) {
    // Some forms split race into regional sub-categories (East/South/Southeast Asian)
    // beyond the standard EEO block's single "Asian" — use the explicit regional answer
    // if given, never guess a region from the coarser `race` value.
    return profile.eeo.raceDetail ? { desired: profile.eeo.raceDetail } : null;
  }
  if (/race|ethnicity/.test(l)) {
    if (!profile.eeo.race) return null;
    return profile.eeo.raceDetail
      ? { desired: profile.eeo.race, fallbackDesired: profile.eeo.raceDetail }
      : { desired: profile.eeo.race };
  }
  if (/hispanic|latino/.test(l)) {
    // A separate axis from `race` on US EEO-style forms, but answerable from it: a
    // stated race category (e.g. "Asian") already implies "not Hispanic/Latino" in the
    // standard taxonomy, so this isn't a new guess, just the same fact's other question.
    return profile.eeo.race ? { desired: /hispanic|latino/i.test(profile.eeo.race) ? 'Yes' : 'No' } : null;
  }
  if (/veteran/.test(l)) {
    return profile.eeo.veteranStatus ? { desired: profile.eeo.veteranStatus } : null;
  }
  if (/disability/.test(l)) {
    return profile.eeo.disabilityStatus ? { desired: profile.eeo.disabilityStatus } : null;
  }
  if (
    /relocat/.test(l) ||
    /in-?person.*(\d+%|percent)|percent.*in-?person/.test(l) ||
    // Office-attendance commitment questions ("Anchor Days", "commit to working from
    // one of our offices...") are the same underlying question as the percent-in-person
    // one above, just phrased without a number — confirmed against a real Ashby
    // (Notion) posting.
    (/commit/.test(l) && /office|in-?person/.test(l))
  ) {
    const fromPreferences = resolveRelocationAnswer(field.label, profile);
    if (fromPreferences) return { desired: fromPreferences };
    return profile.willingToRelocate === null ? null : { desired: profile.willingToRelocate ? 'Yes' : 'No' };
  }
  if (/currently located|currently based|currently in the/.test(l)) {
    // Answered from the same `currentLocation` used for the city field above — not a
    // preference-derived answer, a location one, so it needs that fact to exist first.
    return profile.currentLocation ? { desired: 'Yes' } : null;
  }
  if (/school/.test(l)) {
    const edu = profile.education[0];
    return edu ? { desired: edu.school } : null;
  }
  if (/discipline|field of study/.test(l)) {
    const edu = profile.education[0];
    return edu?.field ? { desired: edu.field } : null;
  }
  if (/degree/.test(l)) {
    const edu = profile.education[0];
    if (!edu?.degree) return null;
    const synonyms = /master/i.test(edu.degree)
      ? ["master's", 'masters', 'master']
      : /bachelor/i.test(edu.degree)
        ? ["bachelor's", 'bachelors', 'bachelor']
        : [];
    return { desired: edu.degree, synonyms };
  }
  return null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Exact match first, then a unique whole-word match, then (for a "No" target only) an
 * option containing "not" — covers phrasing like "I am not a protected veteran" that
 * doesn't contain the literal word "no". Returns null rather than guessing among
 * multiple plausible options.
 */
export function pickBestOption(options: string[], plan: ChoicePlan): string | null {
  const candidates = [plan.desired, ...(plan.synonyms ?? [])].map((c) => c.trim().toLowerCase());

  for (const candidate of candidates) {
    const hit = options.find((o) => o.trim().toLowerCase() === candidate);
    if (hit) return hit;
  }
  for (const candidate of candidates) {
    const re = new RegExp(`\\b${escapeRegExp(candidate)}\\b`, 'i');
    const hits = options.filter((o) => re.test(o));
    if (hits.length === 1) return hits[0] ?? null;
  }
  if (candidates[0] === 'no') {
    const negated = options.filter((o) => /\bnot\b/i.test(o) && !/wish to answer|prefer not/i.test(o));
    if (negated.length === 1) return negated[0] ?? null;
  }
  return null;
}

export interface CheckboxResolution {
  action: 'filled' | 'skipped' | 'failed';
  detail: string;
}

/**
 * Resolves a lone checkbox/radio phrased as a Yes/No factual question (`groupSize <= 1`
 * in `classifyField` — see form.ts), e.g. Ashby's single "Will you require sponsorship?"
 * question. Mechanically different from `resolveChoiceField`: there's no dropdown option
 * list to read, just a Yes/No answer to give.
 *
 * Reuses `planForChoiceField`'s heuristics rather than duplicating them — the same
 * sponsorship/relocation/EEO label patterns apply whether the question renders as a
 * dropdown or a checkbox. No Haiku fallback: unlike a dropdown, where the model picks
 * from a list of real rendered options, a checkbox's own label is the only signal for
 * what "checked" means, and getting that backwards silently answers a factual question
 * wrong instead of skipping it — heuristic-or-escalate is the safer line here.
 *
 * Confirmed against a real Ashby (Notion) posting that the underlying `<input
 * type="checkbox">` is often a 0×0, `tabindex="-1"` bookkeeping element, not something a
 * user (or Playwright) actually clicks — the real UI is a "Yes"/"No" button pair as its
 * sibling. `.check()`/`.uncheck()` on the input itself throws ("Element is not visible")
 * for that pattern, so the sibling button is tried first and the direct checkbox
 * interaction is only a fallback for a plain, genuinely visible checkbox elsewhere.
 */
export async function resolveYesNoCheckbox(
  root: FormRoot,
  field: FormField,
  profile: Profile,
  /** Consulted only when no heuristic matches — see below. */
  answers: AnswerBankEntry[] = [],
  companyName = '',
): Promise<CheckboxResolution> {
  const plan = planForChoiceField(field, profile);
  if (!plan) {
    // Fall back to something the user explicitly stated about this exact question. The
    // motivating case is a required Robinhood checkbox consenting to demographic-data
    // processing: no profile field implies it, no heuristic should ever guess at a
    // consent, and being required it blocked the whole application — but it's perfectly
    // answerable once the user has actually answered it. Same matching rules as
    // `resolveConsentCheckboxFromAnswers`, including company-scoping for generic labels.
    return resolveConsentCheckboxFromAnswers(root, field, answers, companyName);
  }

  const selector = selectorFor(field);
  if (!selector) {
    return { action: 'failed', detail: 'field has neither id nor name — cannot target it' };
  }

  const shouldCheck = plan.desired.trim().toLowerCase() === 'yes';
  const wantedText = shouldCheck ? 'yes' : 'no';

  try {
    const control = root.locator(selector);
    const siblingButton = control.locator('xpath=parent::*').getByRole('button', { name: new RegExp(`^${wantedText}$`, 'i') });
    if ((await siblingButton.count()) > 0) {
      await siblingButton.first().click({ timeout: 5_000 });
      return { action: 'filled', detail: `clicked "${wantedText}"` };
    }

    const isChecked = await control.isChecked({ timeout: 5_000 });
    if (isChecked !== shouldCheck) {
      if (shouldCheck) await control.check({ timeout: 5_000 });
      else await control.uncheck({ timeout: 5_000 });
    }
    return { action: 'filled', detail: shouldCheck ? 'checked' : 'left unchecked' };
  } catch (error) {
    return { action: 'failed', detail: (error as Error).message.split('\n')[0] ?? 'checkbox interaction failed' };
  }
}

/**
 * Distinctive channel names that show up in a "how did you hear about us?" checklist —
 * used only to *detect* that a batch of lone checkboxes is this kind of question at all,
 * not to answer it (see `resolveReferralChannelLabel` for the actual answer).
 */
const REFERRAL_CHANNEL_LABEL =
  /^(linkedin|glassdoor|indeed|twitter|x|instagram|referral|employee referral|conference|conference or meetup|job (board|fair)|university|school|recruiter|hiring event|career fair)$/i;

/**
 * "How did you hear about us?" often renders as N independently-named lone checkboxes
 * (one per channel: LinkedIn, Glassdoor, a company blog, a company website, a job board,
 * ...) rather than one dropdown — confirmed on a real Notion posting, where each of
 * LinkedIn/Glassdoor/Notion Blog/Notion Employee/Notion Website/Billboard/Conference or
 * Meetup arrived as its own `yes_no_checkbox` field. Per explicit instruction: answer
 * "LinkedIn" when that's one of the options, otherwise the company's own site/careers-
 * page option when *that's* one of the options, and leave every other channel alone.
 *
 * Only fires when at least two of the batch's labels look like referral-channel names —
 * a single checkbox that happens to be named "LinkedIn" elsewhere on a form (there is no
 * such case seen yet, but the bar exists so an isolated coincidence can't misfire this)
 * isn't enough to conclude this is that kind of question.
 */
export function resolveReferralChannelLabel(labels: string[], companyName: string): string | null {
  // Company names can contain real regex metacharacters ("Character.AI", "1Password") —
  // escaped before ever reaching `new RegExp`.
  const escapedCompany = escapeRegExp(companyName);
  // Detection is broad (any "$Company $Suffix" option counts as evidence this is a
  // referral-channel list) but the *answerable* fallback is narrower: "Website"/"Site"/
  // "Careers"/"Homepage" are safely generic for anyone who found the posting through the
  // company's own job board, but "Blog" and "Employee" are specific claims ("I read the
  // company blog" / "a current employee told me") that could easily be false — those
  // count toward detecting the cluster, never toward answering it.
  const detectSuffix = /(website|site|careers?|blog|homepage|employee)/;
  const answerableSuffix = /(website|site|careers?|homepage)/;
  const ownSitePattern = (suffix: RegExp): RegExp => new RegExp(`^${escapedCompany}\\s+${suffix.source}$`, 'i');

  const channelLike = labels.filter((l) => REFERRAL_CHANNEL_LABEL.test(l.trim()) || ownSitePattern(detectSuffix).test(l.trim()));
  if (channelLike.length < 2) return null;

  const linkedIn = labels.find((l) => /^linkedin$/i.test(l.trim()));
  if (linkedIn) return linkedIn;

  return labels.find((l) => ownSitePattern(answerableSuffix).test(l.trim())) ?? null;
}

/**
 * Recognizes a checkbox/radio *group*'s option-label set as one of the standard EEO
 * self-ID questions (gender, race/ethnicity, veteran status, disability status, pronouns,
 * sexual orientation) purely from what the options themselves say — there is no separate
 * "question label" captured for a group the way a dropdown has one, so the option set is
 * the only signal available. Order matters: veteran/disability/race checks come first
 * because they contain distinctive phrasing; gender and pronouns are checked last since
 * "Male"/"Female" and "He/Him"/"She/Her" are the least distinctive strings here.
 *
 * Mirrors the exact same topics `planForChoiceField` already resolves for dropdown-shaped
 * EEO fields — this exists because Ashby (and presumably other ATSs) render the *same*
 * EEO questions as checkbox groups instead, and that widget-shape difference had silently
 * routed them to a completely different code path (`resolveConsentCheckboxFromAnswers`)
 * that only checks the answer bank for an exact label match, never `profile.eeo.*` at
 * all. Confirmed on a real Notion posting: "Male" was skipped even though
 * `profile.eeo.gender` was explicitly "Male" — the fact existed, the code path reading it
 * simply never ran for this widget shape.
 */
function classifyConsentGroupTopic(labels: string[]): 'pronouns' | 'gender' | 'race' | 'veteran' | 'disability' | 'sexual_orientation' | null {
  const set = labels.map((l) => l.trim().toLowerCase());
  if (set.some((l) => /protected veteran/.test(l))) return 'veteran';
  if (set.some((l) => /disability/.test(l))) return 'disability';
  if (set.some((l) => /hispanic or latino|african american|native hawaiian|american indian|two or more races|not hispanic or latino/.test(l))) return 'race';
  if (set.some((l) => /lgbtq/.test(l))) return 'sexual_orientation';
  if (set.includes('he/him') || set.includes('she/her') || set.includes('they/them')) return 'pronouns';
  if (set.includes('male') || set.includes('female')) return 'gender';
  return null;
}

/**
 * Resolves a recognized EEO checkbox group to the one option label that matches the
 * profile, or null if the topic isn't recognized or the profile has no stated fact for
 * it — same "never guess a fact you don't have" rule as everywhere else in this file,
 * just applied to a checkbox-group's option set instead of a dropdown's.
 */
export function resolveEeoCheckboxGroup(labels: string[], profile: Profile): string | null {
  const topic = classifyConsentGroupTopic(labels);
  if (!topic) return null;

  const plan: ChoicePlan | null = (() => {
    switch (topic) {
      case 'gender': {
        if (!profile.eeo.gender) return null;
        const g = profile.eeo.gender.toLowerCase();
        return { desired: profile.eeo.gender, synonyms: g === 'male' ? ['man'] : g === 'female' ? ['woman'] : [] };
      }
      case 'pronouns': {
        // Derived from the same stated gender fact, not a separate claim — "Male" ->
        // "He/Him" is formatting, the same reasoning `planForChoiceField` already uses
        // for the phone-country field derived from the phone number's calling code.
        const g = profile.eeo.gender?.toLowerCase();
        if (g === 'male') return { desired: 'He/Him', synonyms: ['he', 'him'] };
        if (g === 'female') return { desired: 'She/Her', synonyms: ['she', 'her'] };
        return null;
      }
      case 'race':
        if (!profile.eeo.race) return null;
        return profile.eeo.raceDetail
          ? { desired: profile.eeo.race, fallbackDesired: profile.eeo.raceDetail }
          : { desired: profile.eeo.race };
      case 'veteran':
        return profile.eeo.veteranStatus ? { desired: profile.eeo.veteranStatus } : null;
      case 'disability':
        return profile.eeo.disabilityStatus ? { desired: profile.eeo.disabilityStatus } : null;
      case 'sexual_orientation':
        return profile.eeo.sexualOrientation
          ? { desired: /straight|hetero/i.test(profile.eeo.sexualOrientation) ? 'No' : 'Yes' }
          : null;
    }
  })();
  if (!plan) return null;

  let best = pickBestOption(labels, plan);
  if (!best && plan.fallbackDesired) best = pickBestOption(labels, { desired: plan.fallbackDesired });
  return best;
}

/**
 * Ticks a checkbox/radio that belongs to a *group* (kind `consent`) only when its own
 * label is one the user has explicitly told us to select.
 *
 * Grouped checkboxes are otherwise never auto-answered, and that rule is right: they're
 * usually consent and EEO self-ID, where a wrong tick is a false statement rather than a
 * bad guess. But some are neither — a real Databricks posting gates submission on two
 * required groups of export-control and citizenship declarations ("Citizen or permanent
 * resident of Cuba, Iran, North Korea, or Syria", "None of the above", "Individual
 * granted citizenship in a country other than ...") which cannot be skipped and cannot be
 * inferred from any profile field.
 *
 * The narrow thing this does: match the checkbox's own label against the user's stored
 * answers and tick it only on an exact normalized match with an affirmative answer. It
 * never picks between options, never generalizes one group's answer to another, and does
 * nothing at all for any label the user hasn't spoken to — so an unanswered consent box
 * still escalates exactly as before. The user selecting "None of the above" once is the
 * whole decision; this just carries it out.
 */
export function resolveConsentCheckboxFromAnswers(
  root: FormRoot,
  field: FormField,
  answers: AnswerBankEntry[],
  companyName: string,
): Promise<CheckboxResolution> {
  const wanted = normalizeQuestion(field.label);
  if (!wanted) return Promise.resolve({ action: 'skipped', detail: 'unlabeled consent control — never auto-answered' });

  // Company-scoped first, and for a generic label that's the *only* thing accepted.
  // "None of the above" is meaningless without the question above it: as a bare label it
  // would match a disability self-ID list or a "which of these describe you" block just
  // as readily as the export-control block it was actually answered for, and ticking it
  // there would be a false statement rather than a mis-guess. An option label specific
  // enough to carry its own meaning ("Individual granted citizenship in a country other
  // than ...") is safe to reuse across companies; a generic one is not.
  const scoped = normalizeQuestion(`${companyName} ${field.label}`);
  const GENERIC_OPTION = /^(none of the above|none of these apply to me|not applicable|n a|other|yes|no|i agree|i consent|prefer not to say|decline to self identify)$/;

  const match =
    answers.find((a) => normalizeQuestion(a.question) === scoped) ??
    (GENERIC_OPTION.test(wanted) ? undefined : answers.find((a) => normalizeQuestion(a.question) === wanted));

  if (!match) {
    const why = GENERIC_OPTION.test(wanted)
      ? `checkbox/radio — "${field.label}" is too generic to reuse across companies; needs an answer stored for ${companyName}`
      : 'checkbox/radio — consent or EEO, never auto-answered';
    return Promise.resolve({ action: 'skipped', detail: why });
  }

  const affirmative = /^(yes|true|checked|check|select|selected)$/i.test(match.answer.trim());
  return applyCheckboxState(root, field, affirmative, `stored answer "${match.answer}"`);
}

/** Shared mechanics for setting one checkbox/radio — see `resolveYesNoCheckbox` for why the sibling-button path exists. */
export async function applyCheckboxState(
  root: FormRoot,
  field: FormField,
  shouldCheck: boolean,
  why: string,
): Promise<CheckboxResolution> {
  const selector = selectorFor(field);
  if (!selector) return { action: 'failed', detail: 'field has neither id nor name — cannot target it' };

  try {
    const control = root.locator(selector).first();
    if (!shouldCheck) {
      const already = await control.isChecked({ timeout: 5_000 }).catch(() => false);
      if (already) await control.uncheck({ timeout: 5_000, force: true });
      return { action: 'filled', detail: `left unchecked (${why})` };
    }
    // `force` because these render as a visually-hidden input behind a styled label; the
    // actionability check fails on the input's own zero-ish box even though clicking it
    // is exactly what the styled label does.
    await control.check({ timeout: 5_000, force: true });
    return { action: 'filled', detail: `checked (${why})` };
  } catch (error) {
    return { action: 'failed', detail: (error as Error).message.split('\n')[0] ?? 'checkbox interaction failed' };
  }
}

const FIELD_MAPPING_MODEL = 'claude-haiku-4-5';

const FieldMappingSchema = z.object({
  canAnswer: z.boolean(),
  /** Must be copied exactly from the provided options — never paraphrased. */
  selectedOption: z.string().nullable(),
  reason: z.string(),
});

const FIELD_MAPPING_SYSTEM_PROMPT = `You map a job application form's dropdown question to the correct answer, using only the candidate facts given below.

Rules:
- Only set canAnswer: true if the given facts clearly and unambiguously support exactly one of the listed options. If the facts don't cover this question, support more than one plausible option, or answering would require judgment rather than a direct fact lookup, set canAnswer: false.
- Never infer, estimate, or optimistically guess a factual claim (work authorization, visa/sponsorship, years of experience, salary, security clearance, degrees, notice period) beyond what's explicitly stated in the facts.
- selectedOption must be copied exactly, character-for-character, from the provided options list. Never invent or paraphrase an option.`;

/**
 * Compact, curated subset of the profile relevant to choice-field mapping — not the whole
 * record.
 *
 * `answers` folds in the user's own answer-bank entries, which is what lets a dropdown be
 * resolved from something they've explicitly told us rather than only from structured
 * profile fields. Two real required questions on an Anthropic posting motivated this and
 * could not be answered any other way: an "AI Policy for Application" attestation and
 * "Have you ever interviewed at Anthropic before?" — neither maps to any profile field,
 * both are things only the user can state, and both blocked submission while the model
 * (correctly) refused to guess. Stored once, they now resolve on every posting that asks.
 */
function summarizeProfileForFieldMapping(profile: Profile, answers: AnswerBankEntry[] = []): string {
  return JSON.stringify(
    {
      statedAnswers: answers.map((a) => ({ question: a.question, answer: a.answer })),
      workAuthorization: profile.workAuthorization,
      yearsOfExperience: profile.yearsOfExperience,
      eeo: profile.eeo,
      salaryExpectation: profile.salaryExpectation,
      willingToRelocate: profile.willingToRelocate,
      securityClearance: profile.securityClearance,
      noticePeriod: profile.noticePeriod,
      preferences: profile.preferences,
      currentLocation: profile.currentLocation,
      education: profile.education.map((e) => ({ school: e.school, degree: e.degree, field: e.field })),
    },
    null,
    2,
  );
}

async function classifyUnmappedChoiceField(
  client: Anthropic,
  field: FormField,
  options: string[],
  profile: Profile,
  answers: AnswerBankEntry[],
): Promise<{ canAnswer: boolean; selectedOption: string | null; reason: string }> {
  const response = await client.messages.parse({
    model: FIELD_MAPPING_MODEL,
    max_tokens: 500,
    system: FIELD_MAPPING_SYSTEM_PROMPT,
    messages: [
      {
        role: 'user',
        content: `Field label: "${field.label}"\nAvailable options: ${JSON.stringify(options)}\n\nCandidate's known facts:\n${summarizeProfileForFieldMapping(profile, answers)}`,
      },
    ],
    output_config: { format: zodOutputFormat(FieldMappingSchema) },
  });

  if (!response.parsed_output) return { canAnswer: false, selectedOption: null, reason: 'model response did not parse' };
  return response.parsed_output;
}

export interface ChoiceResolution {
  action: 'filled' | 'skipped' | 'failed';
  optionText: string | null;
  detail: string;
  /** True if a Haiku call was spent resolving this — for cost visibility upstream. */
  usedModel: boolean;
}

/**
 * Resolves and fills one choice field: heuristics first, then the Haiku fallback for
 * anything unrecognized. `page` is only used to press Escape and close a dropdown left
 * open by an unresolved match — keyboard input is page-level even when `field` lives in
 * an iframe (`root`).
 */
export async function resolveChoiceField(
  page: Page,
  root: FormRoot,
  field: FormField,
  profile: Profile,
  client: Anthropic,
  /** The user's own stated answers — see `summarizeProfileForFieldMapping`. */
  answers: AnswerBankEntry[] = [],
): Promise<ChoiceResolution> {
  const heuristicPlan = planForChoiceField(field, profile);

  if (heuristicPlan) {
    // Retried up to twice, catching a thrown error per attempt rather than just a "no
    // confident match" result — confirmed against two distinct real failure modes on
    // real postings: (1) reading the filtered option list mid-re-render can transiently
    // yield a stale/empty list, and (2) on a very long real Anthropic posting, the field
    // itself can take longer than the default click timeout to become actionable (the
    // page has to scroll a long way down first) and the click throws outright rather than
    // returning an empty list. Both reproduced as one-off failures where an immediate
    // retry of the identical interaction succeeded — a longer per-attempt timeout plus one
    // retry covers both without weakening the "never guess" match logic itself.
    let options: string[] = [];
    let best: string | null = null;
    let lastError: Error | null = null;
    for (let attempt = 0; attempt < 2 && !best; attempt++) {
      if (attempt > 0) await page.waitForTimeout(500);
      try {
        options = await readComboboxOptions(root, field, heuristicPlan.queryHint ?? heuristicPlan.desired, 10_000);
        best = pickBestOption(options, heuristicPlan);
        if (!best && heuristicPlan.fallbackDesired) {
          best = pickBestOption(options, { desired: heuristicPlan.fallbackDesired });
        }
        lastError = null;
      } catch (error) {
        lastError = error as Error;
      }
    }
    if (lastError) {
      // Escape on the way out, same as the no-match path below. Without it a field that
      // failed mid-interaction leaves its menu open, and every *later* field on the form
      // then reads those stale options alongside its own — the concrete case being the
      // country selector's 244 entries drowning out a later two-option question until it
      // became unanswerable. A failure here should cost one field, not the rest of the form.
      await page.keyboard.press('Escape').catch(() => undefined);
      return { action: 'failed', optionText: null, detail: lastError.message.split('\n')[0] ?? 'combobox interaction failed', usedModel: false };
    }
    if (!best) {
      await page.keyboard.press('Escape').catch(() => undefined);
      return {
        action: 'failed',
        optionText: null,
        detail: `wanted "${heuristicPlan.desired}", options were [${options.slice(0, 15).join(', ')}${options.length > 15 ? ', …' : ''}] — no confident match`,
        usedModel: false,
      };
    }
    // Same longer budget as the read above — this is the second of two separate clicks
    // against the same slow-to-settle page (open the dropdown, then pick the option in
    // it), and testing confirmed only raising the first click's timeout still left this
    // one failing at its own unrelated 5s default. Retried the same way for the same
    // reason: an occasional stall here needs a fresh click attempt, not just more time
    // within the same one.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await page.waitForTimeout(500);
      try {
        const clicked = await clickComboboxOption(root, field, best, 10_000);
        return {
          action: clicked ? 'filled' : 'failed',
          optionText: clicked ? best : null,
          detail: clicked ? best : `matched "${best}" but click failed`,
          usedModel: false,
        };
      } catch (error) {
        if (attempt === 1) {
          await page.keyboard.press('Escape').catch(() => undefined); // don't leak an open menu into later fields
          return { action: 'failed', optionText: null, detail: (error as Error).message.split('\n')[0] ?? 'combobox interaction failed', usedModel: false };
        }
      }
    }
    // Unreachable — the loop above always returns, but TypeScript can't see that from a for-loop alone.
    return { action: 'failed', optionText: null, detail: 'combobox interaction failed', usedModel: false };
  }

  // No heuristic match — fall back to the model. Reads whatever renders untyped, which
  // is the right assumption here: unmapped fields this reaches are typically small fixed
  // lists (a company-specific yes/no or category question), not large autocompletes —
  // those are already covered by the heuristic layer above.
  //
  // Smart Autofill off (`freeTextTier !== 'full_auto'`) skips this Haiku call outright —
  // the whole point of the setting is that *nothing* unresolvable spends a model call,
  // not just free-text composition. Reading the rendered options first would itself cost
  // nothing here, but skipping before that read too means a consistent "off means off"
  // rather than a partial one that still touches the page for a call it won't make.
  if (profile.freeTextTier !== 'full_auto') {
    return { action: 'skipped', optionText: null, detail: 'Smart Autofill is off — needs your answer', usedModel: false };
  }

  try {
    const options = await readComboboxOptions(root, field);
    if (options.length === 0) {
      return { action: 'skipped', optionText: null, detail: 'no options rendered — needs escalation', usedModel: false };
    }

    const result = await classifyUnmappedChoiceField(client, field, options, profile, answers);
    if (!result.canAnswer || !result.selectedOption) {
      await page.keyboard.press('Escape').catch(() => undefined);
      return { action: 'skipped', optionText: null, detail: `model could not answer: ${result.reason}`, usedModel: true };
    }

    const clicked = await clickComboboxOption(root, field, result.selectedOption);
    return {
      action: clicked ? 'filled' : 'failed',
      optionText: clicked ? result.selectedOption : null,
      detail: clicked ? `${result.selectedOption} (model: ${result.reason})` : `model chose "${result.selectedOption}" but click failed`,
      usedModel: true,
    };
  } catch (error) {
    await page.keyboard.press('Escape').catch(() => undefined); // don't leak an open menu into later fields
    return { action: 'failed', optionText: null, detail: (error as Error).message.split('\n')[0] ?? 'combobox interaction failed', usedModel: true };
  }
}
