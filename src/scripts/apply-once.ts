/**
 * The prepare loop (MVP.md §5 Phase 3): fills one or more real postings using the actual
 * saved profile — no synthetic test values — and leaves each one open in a tab for the
 * user to finish and submit themselves. Per-job logic (`prepareOneJob`) fills identity
 * fields, resolves EEO/yes-no comboboxes against real answers, uploads the real resume,
 * and — just as importantly — correctly refuses to guess whatever the profile doesn't
 * cover yet. `main()` loops it over `--job`'s comma-separated list, sequentially, with a
 * courtesy delay between postings; one job's unexpected failure doesn't take the rest of
 * the batch down with it.
 *
 * **This code cannot submit an application.** There is no submit click anywhere in it, and
 * that is a design decision rather than a missing feature. Two things forced it:
 *
 *  1. *Auto-submit reports success it cannot verify.* Ashby gates submit behind invisible
 *     reCAPTCHA; 26 headless submits were silently rejected and recorded as sent. The
 *     click succeeding is not evidence the application exists.
 *  2. *An application is a one-way door, and a generic one is worse than none.* Each
 *     posting can only be applied to once. If the agent spends that shot on a
 *     required-fields-only application, the user can never go back and do the version
 *     they wanted — the tailored answer, the optional cover letter for the role they
 *     actually care about. Leaving the last click to them keeps that choice theirs.
 *
 * So the output of this module is a filled tab, not a submitted application. Optional
 * fields the profile can't answer are deliberately left blank and reported rather than
 * guessed at; the receipt's `fields` list doubles as the user's checklist of what is still
 * empty in each tab. Every tab lives in one shared, visible browser window
 * (src/apply/session.ts) that outlives the batch. Once the user submits a tab themselves,
 * a passive watcher (src/apply/confirm.ts) notices and promotes that receipt from
 * `prepared` to `submitted` — on page evidence only, never on assumption.
 *
 * Choice-field resolution (heuristics + a local model fallback for anything unrecognized) lives
 * in `src/apply/choice.ts`, and free-text resolution (factual-topic reuse, near-duplicate
 * embedding match, novel-question classify-and-compose) lives in `src/apply/freetext.ts`
 * — both shared, not specific to any one posting. See each file's header for its design.
 *
 * Output contains real PII (the profile's real name/email/EEO answers, rendered on
 * screen), so it's written under personal_data/, in a directory owned by the profile it
 * belongs to — see `paths.ts`.
 *
 * Spends local model time in a few bounded, cached places — a repeat run against the same
 * question costs nothing: one local model call per genuinely novel free-text question (per
 * explicit user instruction — most people mass-applying want the interview, not a
 * hand-written essay per posting, and would use AI for it anyway), one local model call to
 * classify that same novel question, and one local model call per choice field the heuristics
 * in `src/apply/choice.ts` don't recognize. See [[feedback-api-cost-caution]] in memory
 * before adding another kind of call without asking first.
 *
 *   npm run apply:once -- --job 8545663002              # fills one posting, leaves the tab open
 *   npm run apply:once -- --job 8545663002,5283063008   # a batch, one tab each
 */

import 'dotenv/config';
import { mkdir, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import type { Page } from 'playwright';
import {
  classifyField,
  fillTextFields,
  introspectForm,
  resolveFormRoot,
  selectorFor,
  verifyFilledTextFields,
  type FieldKind,
  type FormField,
} from '../apply/form.ts';
import {
  applyCheckboxState,
  resolveChoiceField,
  resolveConsentCheckboxFromAnswers,
  resolveEeoCheckboxGroup,
  resolveReferralChannelLabel,
  resolveYesNoCheckbox,
  type CheckboxResolution,
} from '../apply/choice.ts';
import { resolveFreeTextField } from '../apply/freetext.ts';
import { openSession } from '../apply/session.ts';
import { captureBaseline, watchForSubmission } from '../apply/confirm.ts';
import type { Job } from '../discovery/types.ts';
import { loadCorpus } from '../discovery/corpus.ts';
import { ALL_REGISTRY } from '../registry/companies.ts';
import { defaultStore, type ProfileStore } from '../profile/store.ts';
import { applyOutputDir } from '../profile/paths.ts';
import type { AnswerBankEntry, Profile, ReceiptField } from '../profile/schema.ts';

interface FieldOutcome {
  label: string;
  /** Used only to disambiguate an escalation when `label` is empty — see below. */
  fieldId: string;
  kind: FieldKind;
  required: boolean;
  action: 'filled' | 'skipped' | 'failed' | 'held';
  detail: string;
}

/**
 * Reports one field's outcome the moment it's known, rather than in a batch once the
 * whole job is done. Choice-field resolution (a combobox click plus, sometimes, a local model
 * call) and free-text composition (a local model call) are the slow steps in a run — several
 * seconds each, ~30 fields per posting — and batching every field's console.log/SSE
 * event until after all of them finished left the entire middle of a live apply with no
 * observable progress at all, indistinguishable from a genuine hang. Called inline from
 * each attempt* function below as soon as that one field's result is known.
 */
type FieldEmitter = (outcome: FieldOutcome) => Promise<void>;

/**
 * `userId` matters here for the same reason it does in `loadCorpus`: the Workday, Lever
 * and SmartRecruiters corpora are country-filtered before they're fetched, so each profile
 * has its own. Looking a job up under the wrong user finds nothing, and the caller's
 * "no posting matches that id" would be misleading rather than true.
 */
export async function loadJob(jobId: string, userId?: string): Promise<Job> {
  const jobs = await loadCorpus(userId ? { userId } : {});
  const match = jobs.find((j) => j.id === jobId || j.id.endsWith(`:${jobId}`));
  if (!match) throw new Error(`No posting in the corpus matches --job "${jobId}"`);
  return match;
}

async function attemptChoiceFields(
  page: Page,
  root: Awaited<ReturnType<typeof resolveFormRoot>>['root'],
  choiceFields: FormField[],
  profile: Profile,
  emit: FieldEmitter,
  /** Read once per job, not per field — the same list is reused for every choice here. */
  answers: AnswerBankEntry[],
): Promise<FieldOutcome[]> {
  const outcomes: FieldOutcome[] = [];

  for (const field of choiceFields) {
    const result = await resolveChoiceField(page, root, field, profile, answers);
    const outcome: FieldOutcome = {
      label: field.label,
      fieldId: field.id,
      kind: 'choice',
      required: field.required,
      action: result.action,
      detail: result.detail,
    };
    outcomes.push(outcome);
    await emit(outcome);
  }

  return outcomes;
}

async function attemptYesNoCheckboxFields(
  root: Awaited<ReturnType<typeof resolveFormRoot>>['root'],
  checkboxFields: FormField[],
  profile: Profile,
  emit: FieldEmitter,
  answers: AnswerBankEntry[],
  companyName: string,
): Promise<FieldOutcome[]> {
  const outcomes: FieldOutcome[] = [];

  // "How did you hear about us?" often renders as a cluster of independently-named lone
  // checkboxes (LinkedIn, Glassdoor, a company blog, ...) rather than one dropdown — see
  // `resolveReferralChannelLabel`'s doc comment. Resolved once, ahead of the per-field
  // loop below, so the matched field isn't answered twice (once here, once by the loop's
  // own generic resolution).
  const referralLabel = resolveReferralChannelLabel(checkboxFields.map((f) => f.label), companyName);
  const referralField = referralLabel ? checkboxFields.find((f) => f.label === referralLabel) : undefined;

  for (const field of checkboxFields) {
    const result =
      field === referralField
        ? await applyCheckboxState(root, field, true, `referral channel — matched "${referralLabel}"`)
        : await resolveYesNoCheckbox(root, field, profile, answers, companyName);
    const outcome: FieldOutcome = {
      label: field.label,
      fieldId: field.id,
      kind: 'yes_no_checkbox',
      required: field.required,
      action: result.action,
      detail: result.detail,
    };
    outcomes.push(outcome);
    await emit(outcome);
  }

  return outcomes;
}

/**
 * Grouped consent/EEO checkboxes. Reconstructs each group by shared `name` (the same
 * attribute `groupSize` was itself computed from in form.ts) — a flat filter-by-kind list
 * loses the group boundary, which is exactly what's needed to recognize an EEO question
 * from its full option set rather than one option label in isolation. See
 * `resolveEeoCheckboxGroup`'s doc comment for why this exists: the same EEO facts
 * (gender, race, veteran/disability status) that dropdown-shaped fields already resolve
 * from `profile.eeo.*` were silently never consulted for this widget shape at all.
 * Anything not a recognized EEO group falls back to the exact-stored-answer match
 * (`resolveConsentCheckboxFromAnswers`) as before.
 */
async function attemptConsentFields(
  root: Awaited<ReturnType<typeof resolveFormRoot>>['root'],
  consentFields: FormField[],
  answers: AnswerBankEntry[],
  companyName: string,
  profile: Profile,
  emit: FieldEmitter,
): Promise<FieldOutcome[]> {
  const outcomes: FieldOutcome[] = [];

  const groups = new Map<string, FormField[]>();
  for (const field of consentFields) {
    const key = field.name || `__ungrouped_${field.stableIndex}`;
    const list = groups.get(key);
    if (list) list.push(field);
    else groups.set(key, [field]);
  }

  for (const group of groups.values()) {
    const eeoMatch = group.length > 1 ? resolveEeoCheckboxGroup(group.map((f) => f.label), profile) : null;

    for (const field of group) {
      let result: CheckboxResolution;
      if (eeoMatch) {
        result =
          field.label === eeoMatch
            ? await applyCheckboxState(root, field, true, `matches profile fact ("${eeoMatch}")`)
            : { action: 'skipped', detail: `sibling option "${eeoMatch}" matched the profile instead` };
      } else {
        result = await resolveConsentCheckboxFromAnswers(root, field, answers, companyName);
      }
      const outcome: FieldOutcome = {
        label: field.label,
        fieldId: field.id,
        kind: 'consent',
        required: field.required,
        action: result.action,
        detail: result.detail,
      };
      outcomes.push(outcome);
      await emit(outcome);
    }
  }

  return outcomes;
}

async function attemptFreeTextFields(
  root: Awaited<ReturnType<typeof resolveFormRoot>>['root'],
  freeTextFields: FormField[],
  profile: Profile,
  job: Job,
  store: ProfileStore,
  isBigCompany: boolean,
  emit: FieldEmitter,
): Promise<FieldOutcome[]> {
  const outcomes: FieldOutcome[] = [];
  for (const field of freeTextFields) {
    const result = await resolveFreeTextField(store, root, field, profile, job, isBigCompany);
    const outcome: FieldOutcome = { label: field.label, fieldId: field.id, kind: 'free_text', required: field.required, action: result.action, detail: result.detail };
    outcomes.push(outcome);
    await emit(outcome);
  }
  return outcomes;
}

export interface ApplyOneResult {
  jobId: string;
  /**
   * `prepared` is the success case: a filled tab is open and waiting for the user. There is
   * deliberately no `submitted` here — this code never submits, so it is never in a
   * position to report one. `skipped_duplicate` means we refused to re-open a posting the
   * user already has a tab for.
   */
  status: 'prepared' | 'failed' | 'skipped_duplicate';
  filled: number;
  skipped: number;
  failed: number;
  held: number;
  /** Fields left empty that the user may still want to fill in — required ones listed first. */
  gaps: { label: string; required: boolean; detail: string }[];
}

/**
 * Progress events for a single `prepareOneJob` run — the API server's live-progress SSE
 * (MVP.md §5 Phase 6, per §3.1's architecture diagram) is a consumer of these, streamed as
 * they occur; the CLI itself doesn't need them since it already has the `console.log`
 * calls this fires alongside, unchanged.
 */
export type ApplyEvent =
  | { type: 'started'; jobId: string; companyName: string; jobTitle: string; applyUrl: string; tabIndex: number }
  | { type: 'field'; jobId: string; label: string; kind: string; required: boolean; action: 'filled' | 'skipped' | 'failed' | 'held'; detail: string }
  | { type: 'summary'; jobId: string; filled: number; skipped: number; failed: number; held: number }
  | { type: 'result'; jobId: string; status: ApplyOneResult['status']; message: string; gaps: ApplyOneResult['gaps'] };

/**
 * Fills one posting and leaves it open in a tab for the user. Does not own a browser: it
 * borrows a tab from the shared session (src/apply/session.ts) and never closes it, since
 * the whole point is that the filled form is still there when the batch ends.
 *
 * `userId` defaults to `'default'` — the single-user CLI identity this script has always
 * used — so every existing call site (including `main()` below) keeps behaving exactly as
 * before without passing it. The API server (Phase 6) is the only caller that passes a
 * real provisioned user's id.
 */
export async function prepareOneJob(
  job: Job,
  store: ProfileStore,
  options: { userId?: string; tabIndex?: number; onEvent?: (event: ApplyEvent) => void | Promise<void> } = {},
): Promise<ApplyOneResult> {
  const { userId = 'default', tabIndex = 0, onEvent } = options;
  const profile = store.getProfile(userId);
  if (!profile) throw new Error(`No profile found for user "${userId}" — run intake first.`);

  // Idempotency per MVP.md §5 Phase 3. Unlike the old check this is unconditional: there
  // is no "dry run" mode to exempt any more, and re-preparing a posting would open a second
  // tab over a form the user may be part-way through filling by hand.
  if (store.hasApplied(profile.userId, job.id)) {
    console.log(`SKIP  ${job.companyName} — ${job.title}: already prepared once, not opening it again.`);
    await onEvent?.({ type: 'result', jobId: job.id, status: 'skipped_duplicate', message: 'already prepared once — not opening a second tab', gaps: [] });
    return { jobId: job.id, status: 'skipped_duplicate', filled: 0, skipped: 0, failed: 0, held: 0, gaps: [] };
  }

  console.log(`Preparing: ${job.companyName} — ${job.title}`);
  console.log(`${job.applyUrl}\n`);
  await onEvent?.({ type: 'started', jobId: job.id, companyName: job.companyName, jobTitle: job.title, applyUrl: job.applyUrl, tabIndex });

  // Both scoped to this profile (MVP.md §9.2): its own artifact directory, and — the one
  // that matters — its own browser window and cookie jar.
  const outputDir = applyOutputDir(profile.userId);
  await mkdir(outputDir, { recursive: true });
  const context = await openSession(profile.userId);
  const page: Page = await context.newPage();

  // Workday and the other big-company ATSes make applicants create a per-company account
  // and then walk a multi-page wizard — nothing like the single-page forms every code path
  // below assumes. Per explicit user instruction (2026-07-31): "most of the big companies
  // have their own flow, so we dont need auto input for them as it would add further
  // complications, maybe later we can add that, for now just showing them and apply to
  // open tab is enough."
  //
  // So this is a hard stop, not a degraded fill: open the tab, report honestly that
  // nothing was filled, and leave it. Attempting the normal path here would be worse than
  // useless — it would introspect a login screen, classify its username/password inputs as
  // profile fields, and start typing into them.
  if (job.applyMode === 'account_required') {
    await page.goto(job.applyUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => undefined);
    const message = `${job.companyName} needs an account on its own careers site — tab opened, nothing filled`;
    console.log(`\n${message}.`);
    console.log('Sign in (or sign up) there and complete it yourself; this agent does not fill multi-page account flows.');
    store.addReceipt({
      userId: profile.userId,
      jobId: job.id,
      companyName: job.companyName,
      jobTitle: job.title,
      applyUrl: job.applyUrl,
      status: 'prepared',
      fields: [],
      screenshotPath: null,
      failureReason: null,
    });
    const gaps = [{ label: 'Entire application', required: true, detail: `${job.platform} requires an account — this one is yours to fill` }];
    await onEvent?.({ type: 'result', jobId: job.id, status: 'prepared', message, gaps });
    return { jobId: job.id, status: 'prepared', filled: 0, skipped: 0, failed: 0, held: 0, gaps };
  }

  // No `finally { close }`. A tab that closes itself when this function returns would
  // defeat the entire design — see this file's header.
  try {
    await page.goto(job.applyUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page
      .locator('input, select, textarea')
      .first()
      .waitFor({ state: 'attached', timeout: 15_000 })
      .catch(() => undefined);
    await page.waitForTimeout(1_000);

    const { root } = resolveFormRoot(page);
    const snapshot = await introspectForm(root);
    // Hidden fields are system-managed (this form has a hidden g-recaptcha-response
    // textarea, Google's, not the applicant's) and are never actionable anyway — without
    // this filter, one such field got classified free_text and burned a live compose
    // call on an empty question before failing to fill it. Filter once, here, so every
    // downstream step (text/choice/resume/free-text) only ever sees real fields.
    snapshot.fields = snapshot.fields.filter((f) => f.visible);

    const textValues: Partial<Record<FieldKind, string>> = {};
    if (profile.firstName) textValues.first_name = profile.firstName;
    if (profile.lastName) textValues.last_name = profile.lastName;
    // Ashby's system name field is a single "Full Name" input, unlike Greenhouse's
    // separate first/last fields — without this, every Ashby posting's required name
    // field silently skips.
    if (profile.firstName || profile.lastName) {
      textValues.full_name = [profile.firstName, profile.lastName].filter(Boolean).join(' ');
    }
    if (profile.email) textValues.email = profile.email;
    if (profile.phone) textValues.phone = profile.phone;
    if (profile.currentLocation) textValues.location = profile.currentLocation;
    if (profile.links.linkedin) textValues.linkedin = profile.links.linkedin;
    if (profile.links.website) textValues.website = profile.links.website;

    // Defined once, threaded into every attempt* call below, so each field's outcome is
    // logged and (if `onEvent` was given) streamed to the client the moment it's known —
    // see `FieldEmitter`'s doc comment for why this can't wait until the whole job is done.
    const emit: FieldEmitter = async (outcome) => {
      const mark = outcome.action === 'filled' ? 'OK  ' : outcome.action === 'failed' ? 'FAIL' : outcome.action === 'held' ? 'HOLD' : 'SKIP';
      console.log(`  ${mark} [${outcome.kind}]${outcome.required ? '*' : ' '} ${outcome.label || '(no label)'} — ${outcome.detail}`);
      await onEvent?.({ type: 'field', jobId: job.id, label: outcome.label, kind: outcome.kind, required: outcome.required, action: outcome.action, detail: outcome.detail });
    };

    // Only the kinds `fillTextFields` actually writes — the others each have their own
    // code path below and would otherwise be reported twice.
    const isTextKind = (a: { kind: FieldKind }): boolean =>
      a.kind !== 'choice' && a.kind !== 'resume_file' && a.kind !== 'free_text' && a.kind !== 'yes_no_checkbox' && a.kind !== 'consent';
    const asOutcome = (a: { field: FormField; kind: FieldKind; action: 'filled' | 'skipped' | 'failed'; detail: string }): FieldOutcome => ({
      label: a.field.label,
      fieldId: a.field.id,
      kind: a.kind,
      required: a.field.required,
      action: a.action,
      detail: a.detail,
    });

    const textAttempts = await fillTextFields(root, snapshot.fields, textValues);
    // Text fields are plain `.fill()` calls, not comboboxes or LLM calls, so the whole
    // batch finishes in well under a second — reporting them together here (rather than
    // threading `emit` into `fillTextFields` itself) doesn't reintroduce the "looks
    // stuck" problem this is fixing.
    //
    // Reported now, but not final: `verifyFilledTextFields` looks again at the end of the
    // run and corrects any of these that the form silently cleared behind us.
    let textOutcomes: FieldOutcome[] = textAttempts.filter(isTextKind).map(asOutcome);
    for (const outcome of textOutcomes) await emit(outcome);

    const choiceFields = snapshot.fields.filter((f) => classifyField(f) === 'choice');
    const storedAnswers = store.listAnswers(profile.userId);
    const choiceOutcomes = await attemptChoiceFields(page, root, choiceFields, profile, emit, storedAnswers);

    const yesNoCheckboxFields = snapshot.fields.filter((f) => classifyField(f) === 'yes_no_checkbox');
    const yesNoOutcomes = await attemptYesNoCheckboxFields(root, yesNoCheckboxFields, profile, emit, storedAnswers, job.companyName);

    const consentFields = snapshot.fields.filter((f) => classifyField(f) === 'consent');
    const consentOutcomes = await attemptConsentFields(root, consentFields, storedAnswers, job.companyName, profile, emit);

    const isBigCompany = ALL_REGISTRY.some((e) => e.slug === job.companySlug && e.bigCo);
    const freeTextFields = snapshot.fields.filter((f) => classifyField(f) === 'free_text');
    const freeTextOutcomes = await attemptFreeTextFields(root, freeTextFields, profile, job, store, isBigCompany, emit);

    const resumeOutcomes: FieldOutcome[] = [];
    const resumeFields = snapshot.fields.filter((f) => classifyField(f) === 'resume_file');
    for (const field of resumeFields) {
      const isCoverLetter = /cover/i.test(field.label) || /cover/i.test(field.id);
      if (isCoverLetter) {
        // Left for the user on purpose, not for lack of capability. A cover letter is
        // exactly the field someone wants to write themselves for a role they care about,
        // and it is usually optional — so it is reported as an open gap in the tab rather
        // than auto-filled with something generic they can never take back.
        const outcome: FieldOutcome = { label: field.label, fieldId: field.id, kind: 'resume_file', required: field.required, action: 'skipped', detail: 'cover letter — yours to write, if you want one for this role' };
        resumeOutcomes.push(outcome);
        await emit(outcome);
        continue;
      }
      // A file input with no id, no name, AND no label isn't confidently "the resume
      // field" — `selectorFor`'s `data-aa-index` fallback can still target it, but
      // targetability isn't the same as knowing what it's for. Confirmed against a real
      // Ashby posting: an entirely unidentified file input sat alongside the real,
      // `id="_systemfield_resume"` one — uploading the resume into an unlabeled field of
      // unknown purpose risks it landing as, say, a mislabeled "portfolio" attachment.
      if (!field.id && !field.name && !field.label) {
        const outcome: FieldOutcome = { label: field.label, fieldId: field.id, kind: 'resume_file', required: field.required, action: 'skipped', detail: 'unidentified file field (no id, name, or label) — cannot confirm this is the resume upload' };
        resumeOutcomes.push(outcome);
        await emit(outcome);
        continue;
      }
      const selector = selectorFor(field);
      if (!selector || !profile.resume.filePath) {
        const outcome: FieldOutcome = { label: field.label, fieldId: field.id, kind: 'resume_file', required: field.required, action: 'skipped', detail: 'no resume file on profile' };
        resumeOutcomes.push(outcome);
        await emit(outcome);
        continue;
      }
      let outcome: FieldOutcome;
      try {
        await root.locator(selector).setInputFiles(profile.resume.filePath, { timeout: 10_000 });
        outcome = { label: field.label, fieldId: field.id, kind: 'resume_file', required: field.required, action: 'filled', detail: profile.resume.fileName ?? profile.resume.filePath };
      } catch (error) {
        outcome = { label: field.label, fieldId: field.id, kind: 'resume_file', required: field.required, action: 'failed', detail: (error as Error).message.split('\n')[0] ?? 'upload failed' };
      }
      resumeOutcomes.push(outcome);
      await emit(outcome);
    }

    await page.waitForTimeout(500); // let the last combobox re-render its display value before the screenshot

    // Second look at the plain text fields, now that the form has fully mounted and every
    // other widget has been touched. Reporting a field as filled when it is actually empty
    // is the same lie as reporting an unsent application as submitted — just quieter,
    // because the applicant assumes the robot at least got their name right. See
    // `verifyFilledTextFields` for what is and isn't established about when that happens.
    const verifiedAttempts = await verifyFilledTextFields(root, textAttempts, textValues);
    const verifiedOutcomes = verifiedAttempts.filter(isTextKind).map(asOutcome);
    for (const [index, after] of verifiedOutcomes.entries()) {
      const before = textOutcomes[index];
      if (!before || (before.action === after.action && before.detail === after.detail)) continue;
      await emit(after);
    }
    textOutcomes = verifiedOutcomes;
    const screenshotPath = `${outputDir}/${job.id.replace(/[^a-z0-9._-]/gi, '-')}.png`;
    await page.screenshot({ path: screenshotPath, fullPage: true });

    // textOutcomes already covers every kind fillTextFields classified (consent, unknown,
    // full_name included) apart from choice/resume_file/free_text/yes_no_checkbox, which
    // are handled by their own code paths above — do not also re-filter textAttempts into
    // a second list here, or every non-fillable field gets reported twice.
    const all = [...textOutcomes, ...choiceOutcomes, ...yesNoOutcomes, ...consentOutcomes, ...resumeOutcomes, ...freeTextOutcomes];
    const report = {
      ranAt: new Date().toISOString(),
      job: { company: job.companyName, title: job.title, applyUrl: job.applyUrl },
      fieldCount: snapshot.fields.length,
      filled: all.filter((o) => o.action === 'filled').length,
      skipped: all.filter((o) => o.action === 'skipped').length,
      failed: all.filter((o) => o.action === 'failed').length,
      held: all.filter((o) => o.action === 'held').length,
      fields: all,
    };
    const reportPath = `${outputDir}/${job.id.replace(/[^a-z0-9._-]/gi, '-')}-report.json`;
    await writeFile(reportPath, JSON.stringify(report, null, 2), 'utf8');

    // Per MVP.md §6.3: a skipped *required* field is exactly what the escalation queue
    // is for. Optional skips (a field with no `*`) aren't blocking anything, so they
    // don't need the user's attention the way a required gap does. A `held` free-text
    // field always escalates regardless of required-ness, though — per §6.5, holding it
    // back at all is itself the signal that the user asked to review it, not a gap that
    // only matters when required. Re-running against the same job (e.g. a dry-run
    // rehearsed twice) must not pile up duplicate entries for the same still-open
    // question — checked both against what's already stored and against this run's own
    // list, since several genuinely different fields can share the same generic fallback
    // text below (confirmed: Discord's form has several required fields with no
    // discoverable label — likely react-select's internal companion inputs rather than
    // real user-facing questions, an open question worth investigating in `form.ts`'s
    // label-resolution logic, not solved here).
    const alreadyOpen = new Set(
      store.listOpenEscalations(profile.userId).filter((e) => e.jobId === job.id).map((e) => e.question),
    );
    for (const outcome of all) {
      const needsEscalation = outcome.action === 'held' || (outcome.required && outcome.action !== 'filled');
      if (!needsEscalation) continue;
      // Disambiguate fields with no real label using their id — not human-friendly, but
      // distinct, which the bare "(unlabeled ...)" fallback text was not.
      const question = outcome.label || `(unlabeled field ${outcome.fieldId || outcome.kind})`;
      if (alreadyOpen.has(question)) continue;
      alreadyOpen.add(question);
      store.addEscalation({
        userId: profile.userId,
        jobId: job.id,
        companyName: job.companyName,
        jobTitle: job.title,
        question,
        reason: outcome.detail,
      });
    }

    // Each field was already logged and emitted in real time by `emit`, inline in the
    // attempt* calls above — this is just the trailing aggregate line, not a per-field replay.
    console.log(`\nFilled ${report.filled}, skipped ${report.skipped}, failed ${report.failed}, held ${report.held}, of ${report.fieldCount} fields.`);
    console.log(`\nScreenshot: ${screenshotPath}`);
    console.log(`Report:     ${reportPath}`);
    await onEvent?.({ type: 'summary', jobId: job.id, filled: report.filled, skipped: report.skipped, failed: report.failed, held: report.held });

    const receiptFields: ReceiptField[] = all.map((o) => ({ label: o.label, kind: o.kind, action: o.action, detail: o.detail }));
    const jobRef = { userId: profile.userId, jobId: job.id, companyName: job.companyName, jobTitle: job.title, applyUrl: job.applyUrl };

    // Everything the user might still want to touch in this tab, required first. Optional
    // blanks are listed too, deliberately: a field the *profile* couldn't answer is not
    // the same as a field the *user* wants left empty. Someone who cares about a
    // particular role will want to fill the optional cover letter, the "why us", the
    // portfolio link — and the only reason the last click is theirs is so they can.
    const gaps = all
      .filter((o) => o.action !== 'filled')
      .sort((a, b) => Number(b.required) - Number(a.required))
      .map((o) => ({ label: o.label || `(unlabeled ${o.kind})`, required: o.required, detail: o.detail }));
    const requiredGaps = gaps.filter((g) => g.required).length;

    // Recorded as `prepared` — the honest description of what happened. Note there is no
    // "refuse to proceed" branch here any more: a failed or unfillable field used to abort
    // the whole job, which made sense when the next step was an irreversible auto-submit.
    // Now the next step is a human looking at the form, so a partly-filled tab is strictly
    // better than no tab. The gaps below are what they need to know.
    const receipt = store.addReceipt({ ...jobRef, status: 'prepared', fields: receiptFields, screenshotPath, failureReason: null });

    const summary =
      requiredGaps > 0
        ? `filled ${report.filled} field(s) — ${requiredGaps} required field(s) still need you`
        : gaps.length > 0
          ? `filled ${report.filled} field(s) — ${gaps.length} optional field(s) left for you`
          : `filled all ${report.filled} field(s)`;

    console.log(`\nTab ${tabIndex + 1} is open and ${summary}.`);
    if (gaps.length > 0) {
      console.log('Still blank in that tab:');
      for (const gap of gaps) console.log(`  ${gap.required ? '*' : ' '} ${gap.label} — ${gap.detail}`);
    }
    console.log('Nothing was submitted. Review the tab, add anything you want, and click Submit yourself.');

    // Fire-and-forget. If and when the user submits this tab, the watcher notices and
    // promotes the receipt from `prepared` to `submitted`. Deliberately not awaited: the
    // batch must move straight on to the next posting, and the user may not get to this tab
    // for hours. If they never submit it, the receipt stays `prepared`, which is true.
    //
    // The baseline is taken here, now, while the filled form is provably on screen — see
    // confirm.ts's header for why a signal measured without one is worthless (it produced a
    // false "submitted" on the very first real run of this code).
    const baseline = await captureBaseline(page, root);
    void watchForSubmission(page, root, baseline)
      .then((evidence) => {
        if (!evidence) return;
        store.markReceiptSubmitted(receipt.id, null);
        console.log(`\nYou submitted ${job.companyName} — ${job.title} (${evidence.reason}).`);
      })
      .catch(() => undefined);

    await onEvent?.({ type: 'result', jobId: job.id, status: 'prepared', message: summary, gaps });
    return { jobId: job.id, status: 'prepared', filled: report.filled, skipped: report.skipped, failed: report.failed, held: report.held, gaps };
  } catch (error) {
    // The tab is left open even here, on purpose. A half-filled form the user can finish by
    // hand beats a tidy teardown, and a job that broke part-way through is exactly the one
    // they will want to look at.
    console.error(`\n${job.companyName} — ${job.title}: ${(error as Error).message}`);
    throw error;
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      job: { type: 'string' },
      // Which profile is applying. Decides the browser window (and therefore which ATS
      // sessions are already logged in), the artifact directory, and whose receipts these
      // become — so it cannot be inferred, and getting it wrong is not a cosmetic mistake.
      user: { type: 'string', default: 'default' },
    },
  });
  if (!values.job) throw new Error('Usage: npm run apply:once -- --job <id1,id2,...> [--user <id>]');

  const userId = values.user;
  const jobIds = values.job.split(',').map((id) => id.trim()).filter(Boolean);
  const store = defaultStore();
  const results: ApplyOneResult[] = [];

  for (const [index, jobId] of jobIds.entries()) {
    const job = await loadJob(jobId, userId);
    try {
      results.push(await prepareOneJob(job, store, { userId, tabIndex: index }));
    } catch (error) {
      // One job's unexpected failure (network error, a selector that never appears, etc.)
      // must not take the rest of the batch down with it — that's the whole point of a loop
      // over multiple postings instead of one script invocation each.
      console.error(`\n${job.companyName} — ${job.title} failed unexpectedly: ${(error as Error).message}`);
      results.push({ jobId: job.id, status: 'failed', filled: 0, skipped: 0, failed: 0, held: 0, gaps: [] });
    }
    // Courtesy delay between companies, same reasoning as the discovery probes — see
    // src/discovery/http.ts. Skip after the last one.
    if (index < jobIds.length - 1) await new Promise((resolve) => setTimeout(resolve, 2_000));
  }

  const prepared = results.filter((r) => r.status === 'prepared');
  console.log(`\n=== ${prepared.length} tab(s) open, none submitted ===`);
  for (const r of results) {
    const required = r.gaps.filter((g) => g.required).length;
    console.log(`  ${r.status.padEnd(17)} ${r.jobId} — filled ${r.filled}${required > 0 ? `, ${required} required gap(s)` : ''}`);
  }
  if (prepared.length > 0) console.log('\nGo through the open tabs, fill anything you want to add, and submit the ones you want.');

  // Deliberately no `store.close()` and no session teardown: the submission watchers
  // attached above need both the database and the browser to stay up for as long as the
  // user has tabs open. Closing this process (Ctrl-C, or closing the browser window) is
  // the intended way to end it.
}

// Guarded: the API server (Phase 6) imports `prepareOneJob`/`loadJob` from this same
// module for its `/apply` route — without this check, that import alone would also run
// the CLI's `main()` (and fail on a missing `--job` arg) as a side effect of loading it.
if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`\nFailed: ${(error as Error).message}`);
    process.exitCode = 1;
  });
}
