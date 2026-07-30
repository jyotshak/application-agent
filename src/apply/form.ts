/**
 * Apply-form introspection, field classification, and safe filling.
 *
 * Shared by the Phase 0 probe and (later) the Phase 3 apply loop, which is why the
 * classification rules live here rather than in the probe script: the probe's whole
 * value is that it measures the same code path production will use.
 *
 * Nothing in this module submits anything. There is deliberately no function here — or
 * anywhere else in this project — that clicks a submit control. Not a flag-gated one
 * either: the human clicking submit is the design, not a safety mode to switch off.
 */

import type { Frame, Page } from 'playwright';

/**
 * Greenhouse usually serves the apply form inline, but some companies embed the board in
 * their own site via an iframe. Introspecting the wrong root finds zero fields and looks
 * exactly like a block, so resolve this explicitly rather than assuming `page`.
 */
export function resolveFormRoot(page: Page): { root: FormRoot; inIframe: boolean } {
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    if (/greenhouse\.io\/(embed|boards)/.test(frame.url())) return { root: frame, inIframe: true };
  }
  return { root: page, inIframe: false };
}

/** Either works for introspection: Greenhouse serves forms inline and, on some sites, in an iframe. */
export type FormRoot = Page | Frame;

/** One form control as the page reports it. Serializable — it crosses the browser boundary. */
export interface FormField {
  tag: 'input' | 'select' | 'textarea';
  /** Lowercased `input.type`, or the tag name for select/textarea. */
  type: string;
  name: string;
  id: string;
  /** ARIA role, e.g. `combobox`. React-select renders choice fields as `<input role="combobox">`, not `<select>` — see `classifyField`. */
  role: string;
  /** Resolved from `label[for]`, a wrapping label, aria-label, or aria-labelledby. */
  label: string;
  placeholder: string;
  required: boolean;
  /** `accept` attribute on file inputs — tells us what resume formats are allowed. */
  accept: string;
  /** Option labels for `<select>`, capped. Empty for everything else. */
  options: string[];
  /** Zero-size controls are usually decorative or stand behind a custom widget. */
  visible: boolean;
  /**
   * For checkbox/radio only: how many controls on the page share this `name`. A group
   * (>1, e.g. a pronoun radio set or an EEO checklist) is a self-ID or consent gate — see
   * `classifyField`. A lone checkbox/radio (1) is structurally a single Yes/No question
   * ("Will you require sponsorship?"), not a multi-choice self-ID field, even though it's
   * the same HTML input type. Always 0 for other tags.
   */
  groupSize: number;
  /**
   * A `data-aa-index` attribute stamped onto the live element at introspection time,
   * used by `selectorFor` only when the field has neither `id` nor `name` to target it
   * by. Confirmed necessary against a real Ashby posting: its location-autocomplete
   * `<input role="combobox">` has neither attribute at all.
   */
  stableIndex: number;
}

export interface FormSnapshot {
  fields: FormField[];
  /** `<form>` elements found. Zero means the apply form never rendered. */
  formCount: number;
  /**
   * ARIA widgets (combobox/listbox/radiogroup). Modern Greenhouse uses React comboboxes
   * backed by hidden inputs, so a high count here means Phase 3 cannot rely on
   * `select`/`fill` alone.
   */
  customControls: number;
}

/**
 * What a field is *for*. The apply loop maps these to profile fields and answer-bank
 * entries; the probe maps them to synthetic test values.
 */
export type FieldKind =
  | 'first_name'
  | 'last_name'
  | 'full_name'
  | 'email'
  | 'phone'
  | 'location'
  | 'linkedin'
  | 'website'
  | 'resume_file'
  | 'cover_letter'
  | 'free_text'
  | 'choice'
  | 'yes_no_checkbox'
  | 'consent'
  | 'unknown';

/** Kinds that may be filled from a plain string without judgement. */
const TEXT_KINDS = new Set<FieldKind>([
  'first_name',
  'last_name',
  'full_name',
  'email',
  'phone',
  'location',
  'linkedin',
  'website',
  'cover_letter',
]);

export interface FillAttempt {
  field: FormField;
  kind: FieldKind;
  action: 'filled' | 'skipped' | 'failed';
  /** Value written, or the reason it wasn't. */
  detail: string;
}

/**
 * Collects every form control on the page.
 *
 * Runs **in the browser**: Playwright serializes this function's source, so it cannot
 * reference imports, module constants, or anything from an enclosing scope. Everything
 * it needs is declared inside.
 */
function collectFormInPage(): FormSnapshot {
  const IGNORED_TYPES = new Set(['hidden', 'submit', 'button', 'reset', 'image']);

  const labelFor = (el: Element): string => {
    const id = el.getAttribute('id');
    if (id) {
      const explicit = document.querySelector(`label[for="${id.replace(/["\\]/g, '\\$&')}"]`);
      const text = explicit?.textContent?.trim();
      if (text) return text;
    }

    const wrapping = el.closest('label')?.textContent?.trim();
    if (wrapping) return wrapping;

    const aria = el.getAttribute('aria-label')?.trim();
    if (aria) return aria;

    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const joined = labelledBy
        .split(/\s+/)
        .map((ref) => document.getElementById(ref)?.textContent?.trim() ?? '')
        .filter(Boolean)
        .join(' ');
      if (joined) return joined;
    }

    // Ashby's form (and likely other React-component forms) renders a <label> as a
    // sibling within a shared wrapper div rather than linking it via `for`/`id` or
    // wrapping the input directly — none of the rules above catch it. Confirmed against
    // a real Notion/Ashby posting: without this, a lone required checkbox asking "Will
    // you now or in the future require [Company] to sponsor an immigration case..."
    // resolved to an empty label and fell through to the generic unlabeled-consent
    // bucket, silently losing the one question the whole choice-resolution system exists
    // to answer correctly. Only trust the ancestor if it contains exactly one label and
    // one control — a wider container risks attributing a neighboring field's label.
    let ancestor = el.parentElement;
    for (let hop = 0; hop < 5 && ancestor; hop++, ancestor = ancestor.parentElement) {
      const labels = ancestor.querySelectorAll('label');
      const controls = ancestor.querySelectorAll('input, select, textarea, [role="combobox"]');
      if (labels.length === 1 && controls.length === 1) {
        const text = labels.item(0)?.textContent?.trim();
        if (text) return text;
      }
    }

    return '';
  };

  /**
   * React-select renders a hidden companion `<input>` next to each combobox purely so the
   * browser's native "please fill out this field" validation fires for the widget — it is
   * not a distinct question, it's the same question as the combobox beside it, and
   * react-select populates it itself once an option is chosen.
   *
   * Confirmed against a real Anthropic posting: six of these were being counted as
   * separate required-but-unfilled fields, and since submission is gated on every required
   * field being filled, they blocked *every* application permanently — including three
   * whose real combobox had been answered correctly. They're identifiable without relying
   * on Greenhouse's hashed class name (`remix-css-…-requiredInput`, which won't be stable):
   * `tabindex="-1"` means it's deliberately not keyboard-reachable, so it isn't a control a
   * human ever fills in, and its immediate wrapper also contains the real `role="combobox"`
   * it belongs to. Both conditions together, plus having no id/name/label of its own, is
   * specific enough that no genuine question matches.
   */
  const isComboboxRequiredProxy = (el: Element): boolean => {
    if (el.getAttribute('tabindex') !== '-1') return false;
    if (el.getAttribute('id') || el.getAttribute('name')) return false;
    if (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby')) return false;
    // Only the closest couple of wrappers — far enough to reach react-select's own
    // container, not so far it catches an unrelated combobox elsewhere in the form.
    let ancestor = el.parentElement;
    for (let hop = 0; hop < 2 && ancestor; hop++, ancestor = ancestor.parentElement) {
      if (ancestor.querySelector('[role="combobox"]')) return true;
    }
    return false;
  };

  /**
   * Ashby renders a second, hidden `<input type="file">` next to the real resume upload
   * purely to power a "drop your resume here to auto-fill the rest of the form" feature —
   * it is not a second question, and nothing about it should be interpreted as an
   * unidentifiable resume field. Confirmed against a real Notion posting: its parent div
   * is literally classed `ashby-application-form-autofill-input-root`, `tabindex="-1"`,
   * 1×1px, no id/name/label — the exact same "deliberately unreachable proxy control"
   * shape as react-select's required-input proxy above, just for a file input instead of
   * a combobox. The real resume field (`_systemfield_resume`) sits alongside it
   * unaffected; this only silences the confusing, harmless "SKIP — unidentified file
   * field" line for the decoy.
   */
  const isAshbyAutofillProxy = (el: Element): boolean => {
    if (el.tagName.toLowerCase() !== 'input' || (el as HTMLInputElement).type !== 'file') return false;
    if (el.getAttribute('tabindex') !== '-1') return false;
    if (el.getAttribute('id') || el.getAttribute('name')) return false;
    return Boolean(el.parentElement?.className && /autofill/i.test(String(el.parentElement.className)));
  };

  const allControls = Array.from(document.querySelectorAll('input, select, textarea')).filter(
    (el) => !isComboboxRequiredProxy(el) && !isAshbyAutofillProxy(el),
  );

  // Checkbox/radio group size, by name — needed to tell a multi-option self-ID group
  // (pronouns, EEO categories) from a lone Yes/No checkbox before classification, since
  // both use the exact same HTML input types.
  const groupCounts = new Map<string, number>();
  for (const el of allControls) {
    const type = el.tagName.toLowerCase() === 'input' ? ((el as HTMLInputElement).type || 'text').toLowerCase() : '';
    if (type !== 'checkbox' && type !== 'radio') continue;
    const name = el.getAttribute('name');
    // An empty/missing name can't be grouped by matching siblings — treat it as
    // ambiguous (>1) rather than lone, so it lands in the safe 'consent' bucket instead
    // of being auto-answered as a Yes/No question with no real grouping evidence.
    if (!name) continue;
    groupCounts.set(name, (groupCounts.get(name) ?? 0) + 1);
  }

  const fields: FormField[] = [];

  for (const el of allControls) {
    const tag = el.tagName.toLowerCase() as FormField['tag'];
    const type = tag === 'input' ? ((el as HTMLInputElement).type || 'text').toLowerCase() : tag;
    if (IGNORED_TYPES.has(type)) continue;

    // 480, not 160: confirmed against a real Ashby posting where a compound
    // accommodation-plus-commitment question ran ~270 chars before the actual keyword
    // ("commit") a heuristic needed to match on — a too-short cap silently truncates the
    // one word that would have let planForChoiceField (choice.ts) resolve it.
    const label = labelFor(el).replace(/\s+/g, ' ').slice(0, 480);
    const rect = el.getBoundingClientRect();
    const name = el.getAttribute('name') ?? '';
    const stableIndex = fields.length;
    el.setAttribute('data-aa-index', String(stableIndex));

    fields.push({
      tag,
      type,
      name,
      id: el.getAttribute('id') ?? '',
      role: el.getAttribute('role') ?? '',
      label,
      placeholder: el.getAttribute('placeholder') ?? '',
      // Greenhouse often marks required fields with a "*" in the label rather than the
      // `required` attribute, so the label is part of the signal.
      required:
        el.hasAttribute('required') ||
        el.getAttribute('aria-required') === 'true' ||
        /\*\s*$/.test(label),
      accept: el.getAttribute('accept') ?? '',
      options:
        tag === 'select'
          ? Array.from((el as HTMLSelectElement).options)
              .map((o) => (o.label || o.value).trim())
              .filter(Boolean)
              .slice(0, 40)
          : [],
      // Custom-styled checkbox/radio widgets commonly render the real input at 0×0
      // (visually hidden, e.g. `tabindex="-1"`) with a sibling element as the actual
      // clickable surface — Ashby's Yes/No button pair is exactly this. The input's own
      // rect would wrongly mark it invisible and drop it before it's ever classified, so
      // for checkbox/radio only, fall back to the immediate parent's rect: a genuinely
      // hidden field's parent collapses too (display:none propagates), but a visually-
      // hidden-input-with-visible-proxy pattern's parent does not.
      visible:
        rect.width > 0 && rect.height > 0
          ? true
          : type === 'checkbox' || type === 'radio'
            ? (() => {
                const parentRect = el.parentElement?.getBoundingClientRect();
                return Boolean(parentRect && parentRect.width > 0 && parentRect.height > 0);
              })()
            : false,
      groupSize: type === 'checkbox' || type === 'radio' ? (name ? (groupCounts.get(name) ?? 1) : 2) : 0,
      stableIndex,
    });
  }

  return {
    fields,
    formCount: document.querySelectorAll('form').length,
    customControls: document.querySelectorAll(
      '[role="combobox"], [role="listbox"], [role="radiogroup"]',
    ).length,
  };
}

/** Enumerate every control on an apply form. Read-only. */
export function introspectForm(root: FormRoot): Promise<FormSnapshot> {
  return root.evaluate(collectFormInPage);
}

/**
 * Best-effort guess at what a field wants, from its name, id, label, and placeholder.
 *
 * Order matters — "first name" must be tested before the generic name rule, and the
 * resume/cover-letter rules before the generic file rule.
 *
 * `role === 'combobox'` must be checked before the label-keyword rules below, not just
 * before them alongside `tag === 'select'`. Confirmed against a real Greenhouse form
 * (`job-boards.greenhouse.io`, the newer template — react-select renders every choice
 * field as `<input role="combobox">`, never a native `<select>`): a field labeled "Are
 * you currently based in or willing to relocate to the Bay Area?" is a Yes/No combobox,
 * but its label matches the `location` keyword rule below on the word "based". Checking
 * `role` first means it's classified `choice` before that false positive ever triggers.
 */
export function classifyField(field: FormField): FieldKind {
  if (field.type === 'file') return 'resume_file';
  if (field.type === 'checkbox' || field.type === 'radio') {
    // A group (pronouns, EEO checklist, "how did you hear about us") is self-ID or
    // consent — never auto-answered. A lone checkbox/radio (groupSize 1) is structurally
    // a single Yes/No factual question ("Will you require sponsorship?"), which the same
    // profile-derived heuristics used for dropdowns can answer — see choice.ts's
    // `resolveYesNoCheckbox`. Confirmed against a real Ashby posting (Notion): this
    // exact sponsorship question rendered as a lone checkbox, not a dropdown.
    return field.groupSize <= 1 ? 'yes_no_checkbox' : 'consent';
  }
  if (field.tag === 'select' || field.role === 'combobox') return 'choice';

  const haystack = `${field.name} ${field.id} ${field.label} ${field.placeholder}`.toLowerCase();

  if (/first[\s_-]*name|given[\s_-]*name|\bfname\b/.test(haystack)) return 'first_name';
  if (/last[\s_-]*name|family[\s_-]*name|surname|\blname\b/.test(haystack)) return 'last_name';
  if (/e[\s_-]*mail/.test(haystack)) return 'email';
  if (/phone|mobile|telephone/.test(haystack)) return 'phone';
  if (/linked[\s_-]*in/.test(haystack)) return 'linkedin';
  if (/cover[\s_-]*letter/.test(haystack)) return 'cover_letter';
  if (/github|portfolio|website|personal[\s_-]*site|\burl\b/.test(haystack)) return 'website';
  if (/location|\bcity\b|where are you|based/.test(haystack)) return 'location';
  if (/full[\s_-]*name|(^|[\s_-])name([\s_-]|$)/.test(haystack)) return 'full_name';

  // A textarea with no recognizable label is a real question — the answer bank's job.
  if (field.tag === 'textarea') return 'free_text';

  // So is a labeled *text input* the keyword rules above didn't recognize. Confirmed on a
  // real Anthropic posting, where "What is the address from which you plan on working?"
  // (required), "When is the earliest you would want to start working with us?", and "Do
  // you have any deadlines or timeline considerations we should be aware of?" all render
  // as `<input type="text">` rather than textareas, and so fell to `unknown` and were
  // skipped with the reason "answer-bank candidate" — while never actually reaching the
  // answer bank. The required one blocked submission outright. Whether a question renders
  // as an input or a textarea is a styling choice by the form author, not a signal about
  // what kind of answer it wants, so both route to the same place. Still requires a real
  // label: an unlabeled stray input is not a question anyone can answer.
  if (field.label.trim().length > 0) return 'free_text';

  return 'unknown';
}

/**
 * A CSS selector that re-finds this field. Falls back to the `data-aa-index` attribute
 * `collectFormInPage` stamps onto every element at introspection time — needed for
 * fields with neither `id` nor `name` at all, confirmed on a real Ashby posting's
 * location-autocomplete combobox.
 */
export function selectorFor(field: FormField): string | null {
  const escape = (value: string): string => value.replace(/["\\]/g, '\\$&');
  if (field.id) return `[id="${escape(field.id)}"]`;
  if (field.name) return `${field.tag}[name="${escape(field.name)}"]`;
  return `[data-aa-index="${field.stableIndex}"]`;
}

/**
 * Fills the text-shaped fields and refuses everything else, with a reason.
 *
 * The refusals are the point, not a limitation. Per docs/MVP.md §2.2–2.3: selects and
 * radios encode factual claims (work authorization, years of experience, sponsorship),
 * checkboxes are consent and EEO gates, and file inputs need a real resume. None of
 * those may be guessed — they come from the user or they escalate.
 */
export async function fillTextFields(
  root: FormRoot,
  fields: FormField[],
  values: Partial<Record<FieldKind, string>>,
  timeoutMs = 5_000,
): Promise<FillAttempt[]> {
  const attempts: FillAttempt[] = [];

  for (const field of fields) {
    const kind = classifyField(field);

    if (!TEXT_KINDS.has(kind)) {
      const reason =
        kind === 'resume_file'
          ? `file upload (accept="${field.accept || 'any'}") — needs a real resume`
          : kind === 'consent'
            ? 'checkbox/radio — consent or EEO, never auto-answered'
            : kind === 'choice'
              ? `enumerated choice (${field.options.length} options) — needs profile or answer bank`
              : kind === 'yes_no_checkbox'
                ? 'lone checkbox — Yes/No factual question, resolved separately'
                : kind === 'free_text'
                  ? 'free-text question — answer-bank candidate'
                  : 'unrecognized field — answer-bank candidate';
      attempts.push({ field, kind, action: 'skipped', detail: reason });
      continue;
    }

    const value = values[kind];
    if (value === undefined) {
      attempts.push({ field, kind, action: 'skipped', detail: 'no value supplied for this kind' });
      continue;
    }

    const selector = selectorFor(field);
    if (!selector) {
      attempts.push({ field, kind, action: 'skipped', detail: 'no id or name to target' });
      continue;
    }

    try {
      await root.locator(selector).first().fill(value, { timeout: timeoutMs });
      attempts.push({ field, kind, action: 'filled', detail: value });
    } catch (error) {
      attempts.push({
        field,
        kind,
        action: 'failed',
        detail: (error as Error).message.split('\n')[0] ?? 'fill failed',
      });
    }
  }

  return attempts;
}

/**
 * Looks again at every text field we just reported as filled, and re-fills any that has
 * gone empty. **A `.fill()` that succeeded is not the same as a value that stuck.**
 *
 * ## Status: defensive, not a proven fix — do not upgrade this comment without evidence
 *
 * Written after a real run against MongoDB's embedded Greenhouse board where the applicant
 * reported the identity fields (first name, last name, location) empty on screen, while the
 * run's own log said `filled` for all of them and every later-filled field was visibly
 * correct. The obvious explanation was that the embed finishes mounting after our first
 * pass and resets what it finds.
 *
 * **That explanation did not reproduce.** A headless probe against the same posting filled
 * those four fields, waited 25s, and read back all four intact. So the cause is still
 * unknown; the leading remaining suspect is the post-submit verification-code step
 * re-rendering the form, which is a different moment than this function runs at and would
 * not be caught here.
 *
 * This is kept anyway because it is cheap (four `inputValue()` reads), because it can only
 * ever make the report more accurate, and because "reported filled while actually empty" is
 * precisely the class of lie this project has already been burned by twice. But it is a net,
 * not a diagnosis — if the applicant sees empty identity fields again, this function
 * returning them as `filled` is evidence the reset happens somewhere else, not evidence it
 * isn't happening.
 *
 * Deliberately only re-fills fields that are **empty**. A form that reformats what it was
 * given (a phone input rewriting `+1 (201) 951-6630`) still holds the user's value, and
 * re-typing over it would be churn at best and a fight with the widget at worst.
 *
 * Returns corrected attempts: anything that cannot be made to hold its value is downgraded
 * to `failed`, so the receipt and the user's gap list describe what is actually on screen.
 */
export async function verifyFilledTextFields(
  root: FormRoot,
  attempts: FillAttempt[],
  values: Partial<Record<FieldKind, string>>,
  timeoutMs = 5_000,
): Promise<FillAttempt[]> {
  const corrected: FillAttempt[] = [];

  for (const attempt of attempts) {
    const expected = values[attempt.kind];
    const selector = attempt.action === 'filled' && expected !== undefined ? selectorFor(attempt.field) : null;
    if (!selector || expected === undefined) {
      corrected.push(attempt);
      continue;
    }

    const locator = root.locator(selector).first();
    const current = await locator.inputValue({ timeout: timeoutMs }).catch(() => null);
    // `null` means we could not read it back at all (detached, replaced, cross-origin) —
    // treated the same as empty, since we equally cannot claim the value is there.
    if (current !== null && current.trim() !== '') {
      corrected.push(attempt);
      continue;
    }

    const refilled = await locator
      .fill(expected, { timeout: timeoutMs })
      .then(() => true)
      .catch(() => false);
    const after = refilled ? await locator.inputValue({ timeout: timeoutMs }).catch(() => null) : null;

    if (after !== null && after.trim() !== '') {
      corrected.push({ ...attempt, detail: `${expected} (the form had cleared it — re-filled)` });
    } else {
      corrected.push({
        ...attempt,
        action: 'failed',
        detail: `"${expected}" would not stick — the form keeps clearing this field, so fill it yourself`,
      });
    }
  }

  return corrected;
}

/**
 * Reads the visible options of a react-select-style `choice` field, opening it first.
 *
 * **Scope, verified 2026-07-27 against one template only:** Greenhouse's newer
 * `job-boards.greenhouse.io` job board renders every choice field this way — an
 * `<input role="combobox">` with no backing native `<select>`, and its rendered options
 * get IDs of the form `react-select-{fieldId}-option-{n}`. That ID convention is an
 * implementation detail of the `react-select` library, not an ARIA standard, and it's
 * the only reliable way found to scope option-reading to *this* field when several
 * comboboxes are open/rendered on the page at once (`aria-controls` was empty on every
 * instance tested). **Unverified** against the older `boards.greenhouse.io` template
 * (used by Cloudflare/Anthropic in the Phase 0 probe) or any non-Greenhouse ATS — do not
 * assume this generalizes without checking first.
 *
 * Always reads the list that renders on open first. If that list is small (<=15 — a
 * fixed set like Yes/No or an EEO category list), it's returned as-is even if `query`
 * was passed: **do not click the field a second time to type a query into an
 * already-open menu** — confirmed empirically that a second `click()` toggles a
 * react-select control closed rather than leaving it open, which would silently discard
 * whatever had just rendered. `query` only gets typed (into the still-focused, already-
 * open input — no second click) when the open list is large enough to plausibly be
 * paginated or virtualized (a school-name field opens to hundreds of entries), since
 * that's the one case an unfiltered read isn't usable.
 *
 * One consequence worth knowing before relying on this: if `query`'s wording doesn't
 * share text with the real option labels (e.g. querying "Male" against options phrased
 * "Man"/"Woman"), typing it into a *large* list can filter it down to zero results where
 * reading the small untyped list would have found the match instantly. Prefer the
 * caller trying a plain read first for anything that might be a short fixed list.
 *
 * A field that opens to **zero** options untyped (e.g. a geocoded city-autocomplete —
 * `candidate-location` on the Discord posting this was tested against never shows
 * anything until you type) is not "a small usable list", it's "nothing has loaded yet".
 * Confirmed by testing: without this distinction, such a field always returned empty,
 * because zero passed the same `<= 15` size check a genuine small fixed list does. Empty
 * always falls through to typing the query if one was given.
 */
export async function readComboboxOptions(
  root: FormRoot,
  field: FormField,
  query?: string,
  timeoutMs = 5_000,
): Promise<string[]> {
  const selector = selectorFor(field);
  if (!selector) return [];

  const locator = root.locator(selector).first();
  // Scrolled as its own step, with its own budget, before the click — measured against the
  // real Anthropic posting that broke this: the scroll took 1544ms and the click that
  // followed took 73ms, i.e. ~95% of a combobox interaction is Playwright's auto-scroll on
  // a 7,600px page whose DOM already holds 244 hidden `role="option"` nodes. Folded into
  // one `click({timeout})` call the way this used to be, that scroll ate the entire budget
  // under load (API server + Expo dev server + Chromium competing for CPU) and every first
  // combobox on a long form failed with "locator.click: Timeout exceeded" — 14 of 15 live
  // applies in one batch, always on whichever field required the longest scroll, never on
  // the ones after it. Splitting the budgets means a slow scroll can no longer starve the
  // click. Non-fatal on its own: if scrolling fails, the click below still does its own.
  await locator.scrollIntoViewIfNeeded({ timeout: timeoutMs }).catch(() => undefined);
  await locator.click({ timeout: timeoutMs });

  // Waited for on the broad selector (something has to render before the scoped one can
  // be resolved), but read back through the scoped one — see `resolveOptionSelector`.
  await root
    .locator(comboboxOptionSelector(field))
    .first()
    .waitFor({ state: 'visible', timeout: timeoutMs })
    .catch(() => undefined);
  // `innerText`, not `textContent`: Ashby renders a rich option (school name, country,
  // domain) as sibling block elements with no space between them in the raw DOM text —
  // `allTextContents()` reads that as one smashed-together string ("Stevens Institute of
  // TechnologyUnited Statesstevens.edu"), which then fails `pickBestOption`'s exact match
  // (extra trailing text) *and* its `\b`-bounded regex (letters run straight into the next
  // segment with no boundary between them) even though the wanted option is right there
  // and literally the first one in the list. `innerText` respects rendered layout —
  // Playwright inserts a line break between visually-separated block children — so the
  // wanted phrase ends up followed by whitespace instead of another word character, which
  // is what a `\b` needs. Found live (2026-07-30) against a real Plaid posting's school
  // field: reported "no confident match" against 10 options that visibly included an exact
  // match, then pressed Escape on the way out — which is also why the field looked like it
  // "selected Stevens Institute, then reverted to empty": nothing was ever clicked.
  const optionSelector = await resolveOptionSelector(root, field);
  const initial = await root.locator(optionSelector).allInnerTexts();

  if (!query || (initial.length > 0 && initial.length <= 15)) return initial;

  await locator.pressSequentially(query, { delay: 20 });
  await root
    .locator(optionSelector)
    .first()
    .waitFor({ state: 'visible', timeout: timeoutMs })
    .catch(() => undefined);
  return root.locator(optionSelector).allInnerTexts();
}

/**
 * Clicks the option whose text exactly matches `optionText` (case-insensitive) on an
 * already-open combobox (call `readComboboxOptions` first to open it and see what's
 * there). Returns false rather than clicking a near-match — the caller decides what
 * counts as close enough before ever reaching this function.
 */
export async function clickComboboxOption(
  root: FormRoot,
  field: FormField,
  optionText: string,
  timeoutMs = 5_000,
): Promise<boolean> {
  const options = root.locator(await resolveOptionSelector(root, field));
  const count = await options.count();
  const target = optionText.trim().toLowerCase();

  for (let i = 0; i < count; i++) {
    // `innerText`, matching `readComboboxOptions` — `optionText` is one of that function's
    // own return values, so reading this option any other way (e.g. raw `textContent`,
    // which drops the line breaks `innerText` inserts between sibling blocks) would never
    // match it back, even for the exact same DOM element.
    const text = (await options.nth(i).innerText())?.trim().toLowerCase();
    if (text === target) {
      // Same split as `readComboboxOptions` above, for the same measured reason — an
      // option far down a 244-entry rendered list needs its own scroll budget rather than
      // sharing the click's.
      await options.nth(i).scrollIntoViewIfNeeded({ timeout: timeoutMs }).catch(() => undefined);
      await options.nth(i).click({ timeout: timeoutMs });
      return true;
    }
  }
  return false;
}

/**
 * Greenhouse (react-select) scopes rendered options to a field-specific ID
 * (`react-select-{fieldId}-option-{n}`) — see this module's other doc comments. Ashby
 * uses the plain ARIA pattern instead: a `role="listbox"` containing `role="option"`
 * children with no field-specific scoping at all (confirmed against a real Notion/Ashby
 * posting's location-autocomplete field, which also has neither `id` nor `name`, so the
 * react-select pattern couldn't apply even if Ashby used it).
 *
 * Combining both as a comma-OR is safe, not just convenient: only one combobox is open
 * at a time during this flow (`readComboboxOptions` opens one, reads or types into it,
 * and the caller moves on), so an unscoped `[role="option"]` match is unambiguous even
 * though it isn't field-specific — it never has another open combobox's options to
 * collide with. The scoped clause is kept rather than replaced so nothing changes for
 * the already-verified Greenhouse path.
 */
function comboboxOptionSelector(field: FormField): string {
  const escape = (value: string): string => value.replace(/["\\]/g, '\\$&');
  const reactSelectPattern = field.id ? `[id^="react-select-${escape(field.id)}-option-"], ` : '';
  return `${reactSelectPattern}[role="option"]`;
}

/**
 * Resolves which selector actually describes *this* field's options, preferring the
 * field-scoped react-select one and only falling back to the unscoped `[role="option"]`
 * when the scoped one matches nothing (Ashby, and any field with no id).
 *
 * The comma-OR in `comboboxOptionSelector` alone is not safe when another combobox's menu
 * is open: the unscoped half matches *that* menu's options too. Confirmed from a real
 * failed run — with the country selector's 244-entry menu left open, a two-option question
 * ("AI Policy for Application", "Have you ever interviewed at Anthropic before?") was
 * handed 246 options, and Haiku correctly refused to answer, reporting that its choices
 * were "a list of countries with phone codes plus 'Yes' and 'No'". Both fields are
 * required, so each refusal blocked the whole submission. Checking the scoped selector
 * first makes a field's own options win whenever it has them.
 */
async function resolveOptionSelector(root: FormRoot, field: FormField): Promise<string> {
  if (!field.id) return '[role="option"]';
  const escape = (value: string): string => value.replace(/["\\]/g, '\\$&');
  const scoped = `[id^="react-select-${escape(field.id)}-option-"]`;
  return (await root.locator(scoped).count()) > 0 ? scoped : '[role="option"]';
}
