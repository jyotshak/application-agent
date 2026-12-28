# Application Agent — MVP Plan

**Status:** Phases 0–8 exist; Phase 9 (self-hosted desktop tool — the client moves from
Expo to React+Vite, and the product framing is dropped entirely) is in progress. Phase 0's
VPS run is no longer on the critical path: since §2.1 nothing submits from a server at all,
so datacenter-IP reputation stops mattering for the main flow.
**Audience:** whoever picks this up next, human or model.
**Last updated:** 2026-07-29

This document is the source of truth for *why* the system is shaped the way it is. Several
obvious-looking designs were considered and rejected for concrete reasons. Read §2 and §3
before changing architecture — if you're about to reach for computer-use, Google search
scraping, on-device automation, or Claude subscription auth, those were all evaluated and
ruled out, and the reasons are recorded here.

---

## 1. Product thesis

One job: **make applying to jobs effortless.** Nothing else.

**This is not a product.** ✅ SETTLED 2026-07-29 — see Phase 9. It is a self-hosted tool,
intended for a public repo: clone it, add your own `ANTHROPIC_API_KEY`, add funds, run it.
That does roughly what a JobRight subscription does, at API cost. The earlier framing — free
tier, billing, hosted multi-tenancy, competitive differentiation — is dead, and the reasoning
is in Phase 9. Don't reintroduce it.

Every competitor (Simplify, Teal, JobRight, LazyApply, Sonara) is trying to become a career
platform — resume builders, trackers, CRMs, analytics. That bloat is precisely what makes
applying still *feel like a process*. This tool does one thing and disappears.

The intended user experience:

1. Clone, `npm install`, add an API key.
2. Upload resume. Answer a handful of questions **in conversation with an LLM**, not in a form.
3. Review a scored candidate list; pick the ones you want.
4. Get filled browser tabs. Review, add anything, submit them yourself (§2.1).
5. Give feedback ("not companies like A", "more like B") that nudges relevance scores.

Design rules that follow from this:

- **Minimal UI.** If a screen isn't onboarding / candidates / answer bank / results, it probably doesn't belong.
- **No open-ended chat.** Conversational intake is rail-guided (§6.2). We are not shipping a career-advice chatbot.
- **Feedback adjusts scores; it never hard-deletes options.** Soft signals only.
- **It should feel like magic** — which means failure handling and receipts matter more than usual (§6.4). Magic that silently fails destroys trust with no recovery path.

---

## 2. Non-negotiable constraints

These are hard rules. They are not preferences to optimize against, and they are not
reconsidered for convenience or velocity.

### 2.1 The agent does not submit — the user does ✅ SETTLED 2026-07-29

**The agent fills applications and stops.** Each posting is filled into a tab in one
visible browser window, which stays open when the batch ends. The user reviews it, adds
anything they want, and clicks submit themselves. There is no submit click anywhere in the
codebase, no flag that enables one, and no `SUBMIT_MODE` any more — the guarantee is
structural rather than a default someone could flip.

This replaced a doubly-gated auto-submit (`SUBMIT_MODE=live` **and** `--live`). Two
independent failures forced it, and either one alone would have been sufficient:

1. **Auto-submit reported successes it could not verify.** Ashby gates submit behind
   invisible reCAPTCHA v3. Twenty-six headless submits were silently rejected — form still
   on screen, no error, no confirmation email — and all twenty-six were recorded as
   `submitted` because the success check was "the click didn't throw." Discovered only
   because the user noticed no confirmation emails had arrived. See §2.3: satisfying that
   reCAPTCHA is not an option, and the check exists precisely to require a human.
2. **An application is a one-way door, and spending it generically is worse than not
   applying.** Each posting can be applied to once. If the agent submits a
   required-fields-only application, the user can never go back and do the version they
   wanted — the tailored answer, the optional cover letter for the role they actually care
   about. A *successful* auto-submit is still a loss in that case. Leaving the last click
   to them keeps that choice theirs.

Consequences that follow from this and should not be quietly reverted:

- Optional fields the profile can't answer are **left blank and reported**, never guessed.
  The receipt's field list doubles as the user's checklist of what is still empty.
- A field that fails to fill no longer aborts the job. That gate made sense when the next
  step was an irreversible submit; now the next step is a human looking at the form, so a
  partly-filled tab beats no tab.
- A receipt may only say `submitted` on **positive evidence** that the user submitted it
  (`src/apply/confirm.ts` watches the open tab). Absence of evidence leaves it `prepared`,
  which is true and visible, rather than promoting it to a claim nobody checked.

### 2.2 Truthfulness on factual gates

Some fields are factual claims about the applicant, not prose to compose:

- Years of experience
- Work authorization / visa status / sponsorship need
- Degrees and certifications
- Salary expectations
- Willingness to relocate
- Security clearance

These come **only** from what the user explicitly told us. If a form asks something the profile
doesn't cover, it goes to the escalation queue (§6.3). **Never infer, never estimate, never
optimistically round.** A fabricated answer here is a real problem for the user with real
consequences — it is not a UX papercut to be smoothed over.

### 2.3 Things the agent must not do

- **No CAPTCHA solving or bypass.** If a CAPTCHA appears, abandon the application and log it. Do not integrate a solving service.
- **No account creation, no password entry.** Workday-style flows requiring a per-company account are `applyMode: 'account_required'` and queue for the human (§5.4).
- **No fake identities or contact details.** Real name, real email, real phone.
- **No EEO/demographic guessing.** Default to *"decline to self-identify"* unless the user explicitly supplied a value. Correct and legally safest.

### 2.4 Data handling

Resumes, profiles, and answer banks are PII. Receipts contain submitted field values.

- All of it is gitignored (see `.gitignore`) — **verify before every commit**.
- Never log full resume text or answer-bank contents at info level.
- Never commit API keys. `.env` is ignored; `.env.example` is the template.

### 2.5 Discovery stays on the clean path

Use official public ATS APIs. Do **not** scrape LinkedIn or Indeed — their ToS prohibits
automated applying, they detect it, and the realistic downside is the *user's* account getting
banned. That's a bad outcome to ship regardless of what it does to us.

Do **not** scrape Google SERPs either (§3.2).

---

## 3. Architecture decisions already made

### 3.1 The phone is a control plane, not a worker

**Decision:** all automation runs server-side. The Expo app is a thin client.

**Why:** browser automation means driving a Chromium binary. iOS prohibits executing
downloaded code and JIT engines — it does not ship, at all. Android technically could, but
means bundling ~150MB of browser engine and running a battery-destroying loop that Doze and
App Standby kill the moment the screen sleeps. The core UX ("press go, keeps applying for
hours, resumes after limits reset") needs sustained background execution that mobile OSes do
not provide.

**Consequence:** this also makes Expo → web trivial, since both targets are just clients of
the same API.

```
Expo app (iOS / Android / web)
        │  REST + SSE
        ▼
   API server ──── Postgres (profile, answer bank, jobs, receipts)
        │
        ▼
  Worker pool ──── Playwright (headless Chromium)
        │
        ▼
   ATS forms (Greenhouse, Lever, Ashby, ...)
```

### 3.2 Discovery = ATS APIs, not search

**Decision:** enumerate public ATS JSON APIs. A curated company→ATS registry is the asset.

**Why not Google:** automated SERP scraping violates Google's ToS and hits aggressive bot
detection. If search is needed, use a real API (Brave Search, Exa, Serper) — but **only to
find companies to add to the registry**, never in the per-user request path.

**Verified working:**

```
https://boards-api.greenhouse.io/v1/boards/{slug}/jobs?content=true       (2026-07-26)
https://api.ashbyhq.com/posting-api/job-board/{slug}                      (2026-07-27, Phase 5)
```

`https://api.lever.co/v0/postings/{slug}?mode=json` was tried for Phase 5 but returned an
empty array for the one slug sampled — not pursued further once Ashby confirmed covering
the actual gap list (see Phase 5, §5). Workable and SmartRecruiters have equivalents, not
yet implemented. No auth, no scraping, no bot detection, full job descriptions inline —
Ashby's `descriptionPlain` is plain text already, no `htmlToText` needed unlike Greenhouse's
escaped-HTML `content`.

**Slugs must be probed, not guessed.** DoorDash is `doordashusa`, not `doordash`. Notion,
Linear, Ramp, OpenAI, Vanta, and Benchling all 404 on Greenhouse — all six confirmed on
Ashby instead.

### 3.3 Playwright does the work; the model only judges

**Decision:** DOM-based automation for all mechanical steps. Model calls only for judgment.

**Why not computer-use:** a screenshot costs ~1,600–4,800 input tokens, and one application is
30–60 turns with growing history — hundreds of thousands of tokens per application. That's
10–100× the cost of the DOM approach, slower, and *less* reliable than selector-based filling.

| Playwright does | The model does |
|---|---|
| Navigate, click, upload resume | Score job relevance against profile |
| Fill known fields by selector | Map unrecognized form fields to profile keys |
| Detect form structure | Compose answers to free-text screening questions |
| Screenshot, capture receipt | Tailor a cover-letter paragraph |

Trade-off accepted: this is more DOM-coupled. That's fine — DOM coupling isn't what makes
competitors bad. Accept/continue prompting and paywalls are.

### 3.4 API keys, not Claude subscription auth

**Decision:** the server calls the Anthropic API with an API key.

**Why:** a Pro/Max subscription authenticates you to claude.ai and Claude Code. **It does not
provide an API key.** Subscription auth via Claude Code/Agent SDK requires running locally as
that user, which is incompatible with server-side workers (§3.1). Free-tier accounts have no
programmatic access at all.

This was explored as a "free for users with a subscription" angle and abandoned: it forces a
desktop app, kills the mobile differentiation, and puts you in an undocumented gray area on
redistributing consumer-subscription access. §4 shows the cost saved was negligible.

**Models:** `claude-haiku-4-5` for cheap classification (relevance, field mapping),
`claude-sonnet-5` for composition (screening answers, cover letters). Do not use computer-use models.

---

## 4. Cost model

**Measured** (Phase 1, 2,741 real postings across 12 companies):

| Metric | Value |
|---|---|
| Avg description length | 6,883 chars |
| Avg tokens per description | ~1,721 |
| Full registry sweep (2,741 jobs) | ~4.7M input tokens |

**Critical implication — do not LLM-score every job.** A naive full sweep on Haiku is ~$4.70,
and it scales with registry × users. **Pre-filter cheaply first:** location match, title
keyword/embedding match, seniority band. Cut thousands of postings to ~50–100 candidates, then
LLM-score only those. That's a 30–50× reduction and the single most important cost decision in
the system. Scoring results are cached server-side and shared across users.

**Estimated per-application variable cost:**

| Component | Cost |
|---|---|
| Tokens (judgment only) | 1.5–4.5¢ |
| Residential proxy bandwidth | 2.5–10¢ |
| Worker compute | 1–2¢ |
| **Total** | **~5–15¢** |

Proxy cost is the least certain figure and could come in higher. It is also the reason token
cost is *not* the thing to optimize.

**Pricing guidance (superseded — §9 pivoted this to a self-hosted repo, not a paid product;
kept for the cost-per-application figures above, which are still real):** ~~$12–15/month with
a monthly application quota~~. The underlying cost-per-application reasoning still holds —
that's why Smart Autofill (§9) is the actual lever now, not a quota: it caps *spend per
application* by skipping model calls outright when off, rather than capping *how many
applications* run this month.

---

## 5. Build phases

### Phase 0 — Validate submission from a server IP ⚠️ HALF DONE — VPS RUN STILL REQUIRED

**This is the product-killing unknown.** ATS platforms sit behind Cloudflare and similar.
Headless-browser fingerprints from datacenter IP ranges get blocked. If Greenhouse silently
rejects server-side submissions, the entire product doesn't work — and you must not discover
that after building an app on top of it.

Deliverable: `src/scripts/probe-submit.ts`, built and since **removed (2026-12-28)** along with
its output: the app runs on the user's own machine, so the server question is moot. Recover it
from git history if hosting ever comes back.

```bash
npx playwright install chromium        # once
npm run probe:submit -- --label local  # then the same command on a VPS with --label vps
```

**Local result (residential IP, 2026-07-26): 3/3 boards clear.** Airtable, Anthropic, Cloudflare
— HTTP 200 in 320–443ms, no interstitial, no CAPTCHA, no challenge iframe, forms fully rendered
and text fields filled. Screenshots in `data/probe-submit/`.

**The VPS half is not done, and it is the half that matters.** A residential IP passing tells
you almost nothing about a datacenter IP; that comparison is the entire point of the phase.

| Local | VPS | Meaning |
|---|---|---|
| ✅ | ✅ | Best case. No proxy needed for MVP. |
| ✅ | ❌ | Residential proxies required. Price them in before going further. ← current risk |
| ❌ | ❌ | Investigate Playwright fingerprinting before concluding anything. |

One caveat that will matter if the VPS run fails: the UA advertises `HeadlessChrome/151`.
Rule that out before concluding the *IP* was the problem — the probe prints the UA for exactly
this reason.

#### What the local run revealed about form structure

These findings are Phase 3's actual work, discovered early because the probe reports field
classifications rather than just pass/fail:

- **Custom questions are named `question_<numeric_id>`.** Not stable across postings, so field
  mapping must key on the *label*, not the name.
- **Single-select questions are not `<select>` elements.** Greenhouse renders them as ARIA
  comboboxes: a visible text input for search, a paired nameless input, and 6–8 `role=combobox`
  widgets per form. `classifyField` currently labels these `unknown` because it checks
  `tag === 'select'`. **Fix that in Phase 3** — they are `choice` fields, and they include the
  factual gates (work authorization, visa sponsorship, years of experience) that §2.2 forbids
  guessing. Filling them needs `click` + option selection, not `fill`.
- **Resume upload is a real `<input type="file" name="resume">`** with
  `accept=".pdf,.doc,.docx,.txt,.rtf"`, sitting behind an Attach/Dropbox/Google Drive button
  group. `setInputFiles` on the hidden input should work without touching the buttons — no S3
  pre-sign step visible. Partially answers §8 item 3.
- **~1.2 MB per form load** across 14–23 requests (undercounted — Content-Length headers only,
  so chunked responses read as zero). First real number for §8 item 2.
- **Roughly 20–26 fields per form, of which 6–9 are auto-fillable.** The rest are the product:
  free-text questions, factual gates, and consent. An agent that only fills name and email has
  not solved anything.

Only after the VPS run: one **live** submission, to one posting, with the repo owner explicitly
flipping `SUBMIT_MODE=live` and watching. Confirm the confirmation email arrives.

### Phase 1 — Greenhouse discovery ✅ DONE

- `src/discovery/` — normalized `Job` type, HTML→text, polite HTTP, Greenhouse adapter
- `src/registry/companies.ts` — 15 verified company slugs
- `src/scripts/probe-greenhouse.ts` — 2,741 jobs fetched, 0 HTML leaks

Note: Greenhouse returns `content` as **double-entity-escaped** HTML. `htmlToText` decodes
twice by design — removing either pass leaves literal `&amp;` in output. Don't "simplify" it.

### Phase 2 — Profile intake + answer bank ✅ DONE

The core IP. See §6.1–6.3 for the design.

- `src/profile/schema.ts` — `Profile` and `AnswerBankEntry` zod schemas. Factual gates
  (§2.2) are `null` until an explicit user statement sets them; EEO fields are `null`
  ("not asked") until resolved to `EEO_DECLINE` or an explicit value ("asked").
- `src/profile/resume.ts` — resume → structured fields. Sends the PDF **inline as a
  base64 `document` content block**, not through the Files API and not through a
  local PDF-parsing library — see the file's header comment for why. The extraction
  schema structurally excludes every factual gate; the model has no field to put a
  sponsorship guess into even if it wanted to.
- `src/profile/intake.ts` — the rails-based conversation. **Deviates from the original
  sketch in one deliberate way:** the question text for every slot is a static template
  chosen by code, never generated by the model. Only extraction (turning a freeform
  reply into a typed value) is a model call. This is more on-rails than having the model
  phrase questions live, and it halves the per-slot cost — see the file's header comment.
- `src/profile/store.ts` — **SQLite (`node:sqlite`), not Postgres.** Stable in Node 24,
  zero native dependencies, nothing to stand up for "first user is me, then a couple of
  friends." Every row carries `user_id` already, so this is a `pg_dump`-shaped migration
  later, not a schema rewrite. Revisit when Phase 6 needs concurrent writers.
- `src/scripts/intake.ts` — CLI front end (`npm run intake -- --resume <path>`). Stands
  in for the Phase 7 chat screen, which will call the same `runIntake` engine.

**Model split, per §3.4:** resume parsing uses `claude-sonnet-5` (unstructured, high-value,
once per user). Slot extraction uses `claude-haiku-4-5` (repeated ~10–15×, closer to
classification than composition).

Storage lives at `personal_data/app.db`, not `data/app.db` — `personal_data/` is a
second gitignored-blanket directory (`personal_data/*` + `!personal_data/.gitkeep`,
same pattern as `data/`) reserved for the *actual* PII of whoever runs this: the real
resume and the real profile/answer-bank database, as opposed to `data/`'s regenerable
corpus and probe output. Verify with `git check-ignore -v` before committing, as always.

### Phase 3 — Apply loop (Greenhouse only) ✅ DONE

- Form introspection → field classification (known selector, else model-mapped) ✅
- Field fill from profile + answer bank ✅
- Escalation queue for anything unanswerable (§6.3) ✅
- Receipt capture (§6.4) ✅
- Idempotency: never apply to the same `job.id` twice for the same user ✅
- Free-text tiering (§6.5) ✅

**What exists, as real modules, not one script:**
- `src/apply/choice.ts` — choice/combobox field resolution. Label-pattern heuristics
  first (work authorization, sponsorship, EEO categories, relocation, education), a
  Haiku fallback for anything unrecognized (field label + real rendered options + a
  curated profile summary), per MVP.md §3.3's original design.
- `src/apply/freetext.ts` — free-text resolution per §6.5: exact match → factual-topic
  reuse → near-duplicate embedding match → novel-question classify-and-compose, with the
  tier/hold check gating the last step.
- `src/scripts/apply-once.ts` — the loop itself. `applyToOneJob` runs the full
  fill/resolve/screenshot/(optionally submit) flow for one posting; `main()` loops it
  over `--job`'s comma-separated list sequentially, with a courtesy delay between
  companies and per-job error isolation (one posting's unexpected failure doesn't kill
  the rest of the batch). Verified 2026-07-27 with a real two-job batch
  (`--job 8545663002,5283063008`) — both processed correctly in one invocation, zero new
  API spend (both hit cached answers).
- `src/profile/store.ts` — `receipts` and `escalations` tables, both round-trip tested
  against a database with the pre-migration schema (not just a fresh one). Idempotency
  (`hasSubmitted`) only blocks on a genuinely `submitted` receipt — a prior `failed` or
  `escalated` attempt never blocks a retry, which is the whole point of the escalation
  queue existing.

**Two real, live submissions completed** (2026-07-27, `job-boards.greenhouse.io`,
Discord — Software Engineer, Distributed Systems): the first hit an emailed
one-time-code verification step neither this doc nor the Phase 0 probe had anticipated
(clicking "Submit" sends a code instead of submitting); the second, after building a
file-based code hand-off (`CODE_FILE` — headed browser mode doesn't work in this
environment, `browserType.launch({headless:false})` fails with `spawn UNKNOWN`, no
display to attach to), went through to a page showing a "there was an error processing
your application" message on the *third* attempt in quick succession — plausibly
rate-limiting from repeated attempts against the same real endpoint while debugging, not
a data problem (the form was, by that point, filling with zero failed fields). Not
re-attempted further to avoid hammering a real company's real form.

**Real findings from live testing, all fixed in the code, not just noted:**
- Real resume upload via `setInputFiles` on `input[type=file]#resume` works — no S3
  pre-sign step, exactly as Phase 0 suspected.
- `classifyField`'s `role === 'combobox'` check (added this session) is required — a
  react-select field with no native `<select>` was falling through to a false-positive
  text-field match before this fix (a "based in the Bay Area" question matched the
  `location` keyword rule).
- Combobox interaction has two sharp edges, both fixed in `readComboboxOptions` /
  `clickComboboxOption` (`src/apply/form.ts`): **a second `click()` on an already-open
  react-select control closes it** rather than letting you type into it (read whatever
  renders on the *first* open; only type into it, without re-clicking, when that list is
  large enough to be paginated), and **a field that opens to zero options untyped**
  (a geocoded autocomplete needs a keystroke before it shows anything) must not be
  treated as "a small usable list" just because zero passes the same size check a
  genuine small fixed list does.
- Matching a known fact to a form's exact option wording is genuinely messy per-form:
  one Discord posting alone had a standard Greenhouse EEO block *and* a second,
  differently-worded diversity block layered on top (`Man`/`Woman` vs `Male`/`Female`,
  a granular `East/South/Southeast Asian` split vs a single `Asian`, an extra LGBTQ+
  question). `choice.ts`'s heuristics handle the common phrasings; anything they don't
  falls to the Haiku fallback rather than escalating immediately.
- **Two Greenhouse frontend templates exist** — `boards.greenhouse.io` (older; Cloudflare
  and Anthropic in the Phase 0 probe) and `job-boards.greenhouse.io` (newer; used for all
  live-submission testing here). Everything above is verified against the newer template.
  The older one hasn't been exercised through the real apply loop yet — don't assume it
  behaves identically without checking.
- **A hidden `g-recaptcha-response` field is present** on these forms despite no visible
  challenge — likely invisible reCAPTCHA v3 (score-based, no widget). Directly relevant
  to Phase 0's still-open datacenter-IP question: a live submission from a datacenter IP
  could be silently scored and rejected with nothing to react to. Also: this field is a
  hidden `<textarea>`, which the apply loop must filter out by `visible` *before*
  classification runs, or it gets treated as a real `free_text` question and burns a
  compose call on an empty label — fixed, but a real cost bug the first time through.
- Resume-extraction concatenated a GPA into the education "field" string ("Computer
  Science (3.8/4.0)"), which broke a combobox search query downstream — correctly left
  blank rather than filled wrong, but worth fixing in `resume.ts`'s extraction schema
  eventually (not done — low priority given it fails safe).

### Phase 4 — Relevance scoring ✅ DONE

Deliberately after the apply loop. It's the most tempting thing to over-engineer and the least
likely failure point.

- Cheap pre-filter (location, title, seniority) → candidate set ✅ `src/relevance/prefilter.ts`
- Single LLM call per candidate: score 0–100 + one-line rationale, structured output ✅ `src/relevance/score.ts`
- Threshold, default high — bias toward fewer, better-tailored applications ✅ `--threshold 70` default
- Feedback adjusts weights; never hard-removes ✅ `company_feedback` table, folded into the scoring prompt as a soft nudge

**Real numbers** (2026-07-27, real corpus, real profile): pre-filter cuts 2,741 postings to
410 — higher than the doc's illustrative "~50–100," but still a 6.7x reduction, and the
samples are genuinely on-topic (research/ML/backend engineering) rather than the "engineer"
false positives an earlier, looser version of the title filter let through (Finance Engineer,
IT Support Engineer, People Research Scientist — a single generic keyword match was too
weak a signal; fixed by requiring at least two matching keywords). A 5-candidate real scoring
run produced specific, ungenerous rationale (correctly flagging missing React/frontend
experience, missing ML research tooling) and conservative scores (72s, not inflated) —
re-running the identical command afterward hit the cache for all 5, zero new spend, confirming
`saveJobScore`'s upsert-by-(user, job) actually prevents re-scoring.

**`npm run score`** (`src/scripts/score-candidates.ts`; **removed 2026-12-28**, replaced by
`npm run match`, §10) — `--limit` caps how many *new*
(uncached) candidates get scored in one run, since a first pass across an entire pre-filtered
list is a real, non-trivial spend (410 candidates ≈ tens of cents on Haiku, not free) —
default 15, deliberately conservative rather than scoring a few hundred candidates unprompted.
Prints ranked results above `--threshold` (default 70) and the exact `apply:once` command to
apply to them.

**Not built:** an app-side UI for giving feedback (`addCompanyFeedback` exists and is wired
into scoring, but nothing calls it yet outside a manual script — same "no UI yet" gap as the
free-text tier's hold-for-review resolution in §6.5).

### Phase 5 — Second ATS adapter ✅ DONE

Chose Ashby over Lever: Lever's public postings API (`api.lever.co/v0/postings/{slug}`)
returned an empty array for the one slug sampled, while Ashby's public Job Board API
(`api.ashbyhq.com/posting-api/job-board/{slug}`) confirmed all six companies Phase 1 found
missing from Greenhouse — Notion, Linear, Ramp, OpenAI, Vanta, Benchling — with real,
current postings (1,167 total). `src/discovery/ashby.ts` normalizes to the same `Job` type
as Greenhouse; nothing downstream needed to change, confirming the abstraction held.
`descriptionPlain` comes back as actual plain text (no `htmlToText` needed, unlike
Greenhouse's escaped-HTML `content`). `src/discovery/corpus.ts` merges every
`data/jobs-{platform}.json` file so `score-candidates.ts`/`apply-once.ts` never special-case
which ATS a posting came from; `entriesFor`/`ALL_REGISTRY` in `src/registry/companies.ts`
do the same for the company registry. `npm run probe:ashby` resolved 6/6 boards.

**Real gaps found and fixed** by dry-running `apply:once` against real Notion, Ramp, and
Benchling postings (never live-submitted — see the cost/safety note in Phase 3 for why
this project doesn't repeat live-submission tests casually):

- **Single-field name.** Ashby's system field is one "Full Name" input, not Greenhouse's
  separate first/last fields — the `full_name` `FieldKind` was already classified but no
  code ever supplied a value for it, so every Ashby posting's required name field silently
  skipped. Fixed in `apply-once.ts` by deriving `full_name` from `firstName`/`lastName`.
- **Submission gate had a real hole.** The live-submission block only checked
  `report.failed > 0` or a `held` free-text field — a required field that was merely
  *skipped* (like the full-name bug above, before it was fixed) didn't block a live
  submission, even though it was already being written to the escalation queue. Tightened
  to block on any required field that isn't `filled`, not just `held`/`failed`.
- **Label resolution missed a whole DOM pattern.** Ashby (and likely other React-component
  forms) renders a `<label>` as a sibling within a shared wrapper div, not linked via
  `for`/`id` or wrapping the input. Without a fallback, this resolved to an empty label —
  which silently lost the one field the whole point of `choice.ts` is to answer correctly:
  a required "Will you now or in the future require [Company] to sponsor an immigration
  case..." checkbox, indistinguishable at that point from an unlabeled EEO/consent
  field. Fixed with an ancestor-walk fallback in `form.ts`'s `labelFor`, gated to only
  trust an ancestor containing exactly one label and one control (avoids attributing a
  neighboring field's label in a denser container).
- **Checkbox/radio grouping.** `classifyField` treated every checkbox/radio as EEO/consent
  (never auto-answered) regardless of whether it was one of a real self-ID group (pronouns,
  "how did you hear about us") or a lone Yes/No factual question ("Will you require
  sponsorship?") using the same HTML input type. Added `FormField.groupSize` (controls
  sharing a `name`) so `classifyField` can tell them apart, and a new `yes_no_checkbox`
  kind + `resolveYesNoCheckbox` (`choice.ts`) that reuses `planForChoiceField`'s existing
  heuristics rather than duplicating them.
- **The checkbox itself often isn't the real control.** Ashby's Yes/No questions render as
  a button pair ("Yes"/"No") with a 0×0, `tabindex="-1"` checkbox as a bookkeeping shadow
  input — Playwright's `.check()` throws "Element is not visible" on it. Fixed by clicking
  the sibling button with matching text first, falling back to direct check/uncheck only
  for a genuinely plain checkbox. The same 0×0 pattern was also making `collectFormInPage`
  drop these fields entirely (its `visible` check only looked at the input's own rect) —
  fixed by falling back to the immediate parent's rect for checkbox/radio only.
- **Label truncation cut off the matching keyword.** A compound accommodation-plus-commit
  question ran ~270 characters before reaching "commit" — past the 160-char label cap,
  so the heuristic regex never saw the word it needed. Raised to 480.
- **Sponsorship regex too narrow.** `/sponsorship/` missed "...sponsor an immigration
  case..." (no "-ship" suffix). Broadened to `/sponsor/`.
- **Work-authorization regex too narrow, and the fallback reasoning was wrong.** Ramp
  phrases the question "currently based in the U.S. ... and/or currently authorized to
  work..." — `/legally authorized to work/` missed it, so it fell through to the
  `currently based|currently located` rule, which answers "Yes" purely from
  `currentLocation` being set. That's the wrong fact for a work-authorization question:
  being located somewhere says nothing about being legally authorized to work there.
  Broadened the primary regex to `/authorized to work/` so it's caught (and answered from
  the real `workAuthorization.authorized` fact) before the location rule ever sees it.
- **No selector for a field with neither `id` nor `name`.** Ashby's location-autocomplete
  combobox has neither attribute at all — `selectorFor` returned `null`, and the field was
  silently unfillable. Added `FormField.stableIndex` (stamped as a `data-aa-index`
  attribute at introspection time) as a last-resort selector.
- **Option-list selector was Greenhouse-only.** `comboboxOptionSelector` hardcoded
  react-select's `react-select-{id}-option-N` ID convention. Ashby uses the plain ARIA
  `role="option"` pattern instead. Combined both as a comma-OR selector — safe because
  only one combobox is open at a time during this flow, so an unscoped match is
  unambiguous.
- **An unidentified file input sat next to the real resume field.** Uploading into a file
  input with no `id`, `name`, or label risks attaching the resume to something else
  entirely (e.g. a mislabeled "portfolio" slot). `stableIndex` makes it targetable, but
  targetability isn't identification — added a guard so resume upload only proceeds when
  the field has *some* real signal of what it's for.
- **Race/ethnicity granularity varies per form with no label tell.** Some forms render the
  coarse EEO category ("Asian"); Benchling's Ashby form renders regional splits ("East
  Asian", "South Asian", "Southeast Asian", ...) under a plain "Ethnicity" label — nothing
  in the label distinguishes which one to expect. The coarse value matched three regional
  options ambiguously and correctly refused to guess. Added `ChoicePlan.fallbackDesired`:
  on an ambiguous/no match, retry once against `profile.eeo.raceDetail` if the user gave
  one, against the same already-rendered options.

Verified end-to-end (dry-run only) against real postings at three different companies
(Notion, Ramp, Benchling) after these fixes: 0 failed fields across all three, with the
name, email, phone, LinkedIn, location, resume, work-authorization, sponsorship, and
office-commitment questions all filled from the real profile, and every EEO/self-ID/
unrecognized field correctly left for the user or the escalation queue.

### Phase 6 — API server ✅ DONE

REST + SSE over the existing Phase 1-5 logic — `src/server/`. Deliberately a thin HTTP
surface, not a rewrite: every route reuses the same store/scoring/apply-loop/intake code
the CLI scripts already exercised, so nothing about the underlying automation was
re-validated here, only the new plumbing around it.

**Framework: Hono + `@hono/node-server`.** No web framework existed in the project before
this; chosen over Express for being TypeScript-first, small, and having built-in SSE
support (`hono/streaming`'s `streamSSE`) rather than needing a separate library for it.

**Auth: bearer tokens, no self-serve signup.** Matches "me, then a couple of friends"
(docs/APP.md §1) — `npm run create-user -- --email you@example.com` provisions a user and
prints a raw token exactly once; only its SHA-256 hash is ever persisted (`users` table,
`ProfileStore.createUser`/`getUserByToken`), same pattern as a GitHub PAT. `id` doubles as
the existing `Profile.userId`, so every already-`userId`-scoped table needed no changes.

**Quota: a monthly cap on real (live) submissions, enforced server-side.** Per MVP.md §1/
§4, applications are genuinely not free even for a trusted early user. `users.quota_used`
increments only after a receipt actually lands as `submitted` (never for a dry run);
`ProfileStore.getUser`/`getUserByToken` roll the counter over to 0 on read whenever the
stored period has crossed into a new UTC calendar month — self-healing, no cron job. The
`POST /apply` route checks remaining quota against the batch size before doing anything
when `live: true`; SUBMIT_MODE=live must still also be set in the server's own environment,
same double gate as the CLI (§2.1) — a client asking for `live: true` alone is never enough.

**❌ REMOVED 2026-07-29.** For one person running their own US and India profiles side by
side, a volume control has no one to protect against — it was friction, not safety. Dropped
`users.quota_monthly`/`quota_used`/`quota_period_start` via a one-time table rebuild
(`migrateUsersTable` in `store.ts` — SQLite can't `ALTER` away a `NOT NULL` column or a
column-level `UNIQUE` in place, so this is the new-table/copy/drop/rename pattern, guarded
to run once). The same rebuild also dropped `email`'s `UNIQUE` constraint: it was never
load-bearing for auth (that's `token_hash`), and it actively broke the real case of one
person using their one real email for both profiles. `POST /apply` no longer checks
anything before preparing a batch. The real cost lever is Smart Autofill (below), which
gates *whether a model call happens at all*, not how many applications ran this month.

**SSE, not a GET+EventSource pair.** `POST /apply` and `POST /candidates/refresh` stream
their own response body as `text/event-stream` rather than exposing a separate `GET
.../events` endpoint keyed by a run id — simpler (no in-memory run registry needed) and
works fine for a client reading a streamed `fetch` response body, which is what Phase 7
will be rather than a browser `EventSource` (which is GET-only and can't send the auth
header this API requires).

**What changed in Phases 1-5's own code to make this possible** (all confirmed
backward-compatible — CLI scripts still work exactly as before):
- `applyToOneJob` (`src/scripts/apply-once.ts`) is now exported, takes an optional
  `userId` (defaults to `'default'`, the CLI's identity) and an optional `onEvent` callback
  fired at the same points its existing `console.log` calls already were — the API's
  `/apply` SSE stream is one consumer of these events, the CLI itself doesn't need them.
  `onEvent` is `async`-aware (`await onEvent?.(...)` at every call site) specifically so
  concurrent SSE writes can't interleave out of order.
  **Real bug found in the process**: importing `applyToOneJob` from this module was also
  running the CLI's unconditional `main()` as an import side effect, which then failed
  immediately (no `--job` arg) every time the server started. Fixed with an
  `if (import.meta.main)` guard — Node 24 supports this directly, no `process.argv[1]`
  comparison needed.
- `scoreCandidates`/a new `refreshCandidates` (`src/relevance/score.ts`) take an optional
  `onScored` callback and bundle the corpus-load → pre-filter → score → rank pipeline into
  one importable call — `score-candidates.ts` (the CLI) was refactored to call this same
  function instead of duplicating the orchestration, so the two paths can't drift apart.
- `src/profile/intake.ts` gained a parallel, stateless API to `runIntake`'s readline loop:
  `getNextIntakeStep`/`submitIntakeAnswer`/`ingestResume`, reusing the same
  `buildSlots`/`extractSlotValue`/`ANSWER_BANK_SEEDS` machinery without a terminal.
  Slots gained stable `id`s (`"first_name"`, `"work_authorization"`, ...) so a step survives
  across the two-request turn (`GET /intake/next` then `POST /intake/answer`). An empty
  reply is an explicit skip. "Resume where you left off" only means what it says when
  `getNextIntakeStep` is called fresh (no `afterId`) — mid-session progression after a skip
  uses `afterId` to advance without re-asking the same question twice in one sitting,
  while a genuinely fresh session still correctly re-surfaces anything left unanswered.
  `intakeCompletedAt` is only ever set from a from-the-top scan, never a partial one, so a
  skipped answer-bank seed can't be silently mistaken for "done."
- `ProfileStore` gained `updateAnswer`/`deleteAnswer` (docs/APP.md §6 settings screen:
  "edit or delete one" answer-bank entry) and `listJobScores` (for `GET /candidates`,
  which only reads what's already cached — free, unlike `POST /candidates/refresh`).

**Found, not yet fixed — a pre-existing Phase 2 quirk, not something Phase 6 introduced**:
the LinkedIn/website intake slots use `null` for both "not asked yet" and "asked, user
declined" (`apply()` sets `null` either way), so a declined slot is silently re-asked on a
later intake run. EEO fields avoid exactly this by using an explicit `EEO_DECLINE`
sentinel instead of `null` for "asked and declined" — LinkedIn/website never got the same
treatment. Low-stakes (worst case: asked once more than necessary), not fixed here to
avoid scope creep into an unrelated file.

**Verified end-to-end** against a real running server (scratch database, deleted after):
health check, auth (401 without a token, 200 with one), `/me` quota reporting, profile
GET/PATCH, intake next/answer (including one real Haiku extraction call and one real
multipart resume upload + Sonnet parse — the two genuinely new mechanisms this phase
added), candidates GET/refresh (SSE), escalations GET/resolve, feedback GET/POST, answers
GET/PATCH/DELETE, and `apply` (SSE) end-to-end against a real Ashby posting — confirmed
correct escalation creation for required-and-unfilled fields only, a written receipt, and
quota left untouched by a dry run. The quota-exceeded 429 and the batch per-job error
isolation (an invalid job id doesn't take the rest of a batch down) were also exercised
directly.

**Not built:** rate limiting beyond the quota check, request logging/observability, and
anything resembling the Postgres/worker-pool architecture sketched in §3.1's diagram —
that diagram is the eventual-scale picture, not what "me, then a couple of friends"
self-hosted behind a tunnel needs today. SQLite stays exactly as `store.ts`'s original
header comment said it should until Phase 6 needed concurrent writers — a handful of
users occasionally hitting one API server doesn't create that pressure.

### Phase 7 — Expo app ✅ BUILT (mobile/) — verified on web, not yet on a native device/simulator

Retired at §9.1 and **deleted 2026-12-28** (source remains in git history) — this section is
historical record of what was built, not a pointer to a live directory.

All six screens from `docs/APP.md` exist against the real Phase 6 API: sign-in, intake,
dashboard, results, escalations, settings. `mobile/` is a separate Expo project (its own
`package.json`, not an npm workspace) — scaffolded with `create-expo-app@latest` on SDK 57,
which defaults to Expo Router + TypeScript already, so no navigation library decision was
needed. `Tabs` (the long-stable `expo-router` export) replaced the scaffold's default
`unstable_native-tabs` — the template's own `AGENTS.md` explicitly warns SDK 57 changed
recently enough that even Expo's own bleeding-edge nav primitive is marked unstable, and
this project has no way to test on a real device/simulator to de-risk it, so the boring,
well-documented option won.

**No new UI framework dependency.** Plain `StyleSheet` plus the scaffold's own
`ThemedText`/`ThemedView`/`Colors`/`Spacing` primitives (kept, not reinvented) — matches
the project's existing minimal-dependency pattern (`node:sqlite` over `better-sqlite3`,
Hono over Express) and "if it isn't upload/go/results/escalations, it probably doesn't
belong" (§1) applies to visual polish too, not just screen count.

**Auth: paste the token, `expo-secure-store` (native) or `localStorage` (web).** Sign-in has
no form beyond a single token field — matches Phase 6, which has no self-serve signup
either. **Real gap found and fixed:** `expo-secure-store` has zero web support (confirmed
against the SDK 57 docs — Android/iOS/tvOS only) and throws a runtime error rather than
failing gracefully; `src/lib/tokenStorage.ts` branches on `Platform.OS` so the same auth
context code works on both, since this project's own architecture (§3.1) explicitly
targets web as a client, not just native.

**SSE consumption: `expo/fetch`, not the platform global.** React Native's built-in
`fetch` doesn't expose a real `ReadableStream` on `response.body` on native; `expo/fetch`
(SDK 57) does, and is WinterCG-compliant so it's a safe drop-in for every other request
too. `src/lib/sse.ts` is a small hand-rolled `event:`/`data:` frame parser reading that
stream — verified end-to-end against a live `POST /candidates/refresh`.

**Real bug found and fixed: CORS.** The API server (Phase 6) had no CORS headers at all —
the web target's preflight `OPTIONS` request hit the bearer-auth middleware (no
`Authorization` header on a preflight) and got a 401 instead of a CORS response, so the
browser blocked every real request before it was ever sent. Added `hono/cors` as the very
first middleware in `src/server/app.ts`, permissive (`origin: '*'`) since this is
self-hosted for a handful of known clients, not a public API with third parties to guard
against.

**Real bug found and fixed: an intake-completion redirect loop.** The first version
redirected to `/intake` on every entry into the tab group whenever the *server's* strict
definition of "done" (`Profile.intakeCompletedAt` — only set when literally every slot has
a non-null value) wasn't met. Skipping a question is a supported, expected action
(`intake.tsx`'s "Skip for now"), and a skipped field never becomes non-null — so anyone who
ever skipped even one question got trapped in a permanent redirect-to-intake loop on every
app launch, reproduced directly in testing. Fixed by decoupling two different questions
that had been conflated: "has this device been through onboarding once" (a local flag,
`tokenStorage.ts`'s `hasSeenOnboarding`/`markOnboardingSeen`, set the first time intake
reaches its end regardless of how much was actually filled in) now controls navigation;
the server's stricter definition remains exactly what it was, for the backend's own
purposes, and is no longer read for routing decisions.

**Verified** (`expo start --web`, driven through the Claude Browser tool, against a real
running API server on a scratch database): sign-in (401 rejection and successful auth),
the full intake flow including one real Haiku extraction call and one real multipart
resume upload (Sonnet parse) through the actual UI, the onboarding-redirect fix (dashboard
now survives a page reload instead of bouncing back to intake), all four tabs rendering
against live data, a real settings change (free-text tier) confirmed persisted server-side,
and the full candidates-refresh SSE stream end-to-end (3 real Haiku calls, correctly
reported "no candidates cleared the relevance bar" for a near-empty test profile).

**Not verified — no device/simulator available in this environment:** anything native-only.
`expo-document-picker`'s native file-picker UI, `expo-secure-store`'s actual native
keychain/keystore behavior, the app on an iOS/Android simulator or a physical device via
Expo Go, and push notifications (not built at all — docs/APP.md listed it as an open
question, still open). Before relying on this for real device use, run it once on an
actual device/simulator and watch for anything that only breaks outside a browser.

**Not built:** the "3 questions need your input" batch framing docs/APP.md describes for
escalations (current version lists them individually, functionally equivalent but not
literally that copy); push notifications; offline/poor-connectivity handling for the SSE
progress feed (docs/APP.md flagged this as an open question — it isn't addressed, a lost
connection mid-stream just ends the log where it stopped).

---

### Phase 8 — Corpus scale-up, categorization, multi-country ✅ DONE

Four user-driven changes to the discovery layer, done together on 2026-07-28 since they
all touch the same files (`src/discovery/`, `src/relevance/prefilter.ts`).

**Corpus split by role category.** The corpus was one flat file per platform
(`data/jobs-{platform}.json`), all departments mixed together. Now `data/{platform}/
{category}.json` — `classifyCategory` (new `src/discovery/category.ts`) buckets each
posting from its department tree + title into `software_engineering`, `devops_sre`,
`qa_testing`, `product`, `marketing_sales`, `business`, `finance`, or `other`, computed
once at fetch time by each adapter and persisted on the `Job`. `loadCorpus()` defaults to
`software_engineering` only — per explicit instruction ("I just am applying for software
roles, no devops or testing roles") — while `devops_sre`/`qa_testing` are still fetched
and stored (a byproduct of pulling a company's whole board, essentially free), just
excluded from the default apply pipeline unless a caller asks for them.

Iterated against the real corpus rather than shipped on the first pass — three real
false positives found and fixed by reading actual postings, not assumed: a Principal
Software Engineer excluded into `qa_testing` because the title said "(Config, Test, &
Deployment)"; ~200 genuine "Software Engineer, Infrastructure/Platform" roles excluded
into `devops_sre` because their *department* said "Infrastructure" or "Security" even
though the *title* said Software Engineer outright (Anthropic's own department taxonomy
bundles IT support, GRC, and core platform engineering under one "Security" department —
not a reliable per-role signal); and a GRC Analyst plus a Strategy Manager landing in
`software_engineering` via a noisy department or an incidental word ("Developer
Acquisitions" matching a bare `developer` check). The general lesson that stuck: title is
a far more reliable classification signal than a company's internal department naming,
which varies wildly and is sometimes a genuine catch-all.

**Country-level location filtering, generalized.** Was hardcoded to "United States" in
three separate places (`prefilter.ts`'s location filter, `choice.ts`'s relocation-question
heuristic, `choice.ts`'s phone-country combobox heuristic — the last literally
`phone.startsWith('+1') ? 'United States' : null`). Per explicit request ("someone is
using this for US and someone... for India"), all three now read from one shared table,
`src/relevance/countries.ts` (seeded with United States and India — add a country there,
not in three places, next time one's needed). Each country entry carries a **positive**
location indicator (its own name plus major states/cities) rather than a blocklist of
other countries' names — the same lesson from the Argentina incident earlier this session
(§ commit history), generalized: absence of a *different* named place is not evidence of
being in the country you want.

**Periodic background refresh, no API cost.** `src/discovery/refresh.ts`'s
`scheduleCorpusRefresh`, wired into `server.ts`, re-fetches every registered company on a
timer (default 72h, `CORPUS_REFRESH_INTERVAL_HOURS` to override) and overwrites the
category files — a posting no longer returned by the ATS is simply absent from the fresh
write (pruned), a new one is included (added), one pass handles both. Same public,
unauthenticated ATS endpoints discovery already uses — no LLM calls. Does not run at
server startup (avoids competing with whatever else is happening the moment the process
comes up); a failed refresh logs and leaves the existing files serving, rather than
crashing the server.

**Registry expanded 21 → 101 companies** (51 new Greenhouse, 29 new Ashby), each verified
live via a batch probe against the real board API before being added — same rule the
registry file already documented, just run in bulk. Corpus: ~5,100 → 13,033 total
postings, ~1,484 → 3,605 in `software_engineering` specifically.

**Not done, and worth knowing about:** the categorizer is a keyword classifier, not
perfect — treat it the same "coarse triage, real judgment happens at scoring" way as
`prefilter.ts` always has been. `countries.ts` only has two countries seeded; adding a
third when needed is one table entry, not a redesign. The registry expansion used
company-name-to-slug guessing (e.g. "Airbnb" → `airbnb`), so some real ATS users were
missed where the slug isn't the obvious guess (this project's own registry already notes
DoorDash's real slug is `doordashusa`, not `doordash` — the same class of miss likely cost
a few more here).

---

### Phase 9 — Self-hosted desktop tool ⏳ IN PROGRESS (started 2026-07-29)

**The decision that frames everything below: this stops being a product.** ✅ SETTLED 2026-07-29

Phase 8 ended with §2.1's no-submit pivot, and the honest consequence was that the flow now
looks almost exactly like JobRight's Chrome extension — fill the form, human clicks submit.
The user's read, verbatim: *"I dont want to worry about making it a product, especially if
its gonna be like jobright. I can definitely make it better than jobright in some ways but
making it a product and using it for myself are contrasting goals."*

So the end goal is now a **public repo you clone and run yourself**. Setup is: install, add
your own `ANTHROPIC_API_KEY`, add funds, upload a resume. That does what JobRight's
subscription does, at API cost. Consequences that actually change the build:

- **No hosted multi-tenancy, no billing, no signup.** The quota system was later removed
  entirely (2026-07-29, §5 Phase 6) — for a single person running their own profiles, it
  was friction with no one to protect against; Smart Autofill is the actual cost lever now.
- **The competitive question is dead.** Don't optimize for differentiation; optimize for
  "does this work well for one person." The differentiators worth keeping are the ones that
  were already invariants: never fabricate a factual answer (§2.2), never claim a submission
  we can't prove (§6.4), and an answer bank that accumulates *the user's own vetted prose*
  rather than regenerating from scratch each time (§6.1).
- **`personal_data/` and `.env` become a release blocker.** Both hold real secrets and real
  personal data today. Auditing them is the last step of this phase, not the first.

#### 9.1 Mobile is dropped; the client becomes a local web app

`mobile/` (Phase 7) is retired. The tabs open in a browser on the same machine as the
server, so a phone was always the wrong shape for this — and the "confirm when you've
submitted" affordance (§9.4) only makes sense on the same screen as the tabs.

**Deleted 2026-12-28**, after a spell renamed to `mobile.retired-2026-07-29/`. The user confirmed
a browser is enough. Source up to the retirement commit is in git history; nothing in `src/` or
`web/src/` referenced it.

**React + Vite, not an Expo web build.** The new UI is table-and-form dense (candidate
lists, editable answer-bank rows, a needs-your-answer queue) and React Native Web has no
real table primitives and only a CSS subset — every screen would be a fight. `mobile/src/
lib/api.ts` is plain `fetch` + a hand-rolled SSE parser with no React Native dependency, so
the typed event unions and the client port over unchanged; only the screen components are
lost, and they were being replaced anyway.

#### 9.2 Multi-profile was already built — it just needs documenting

Discovered while planning, not built here: `src/server/auth.ts` + `npm run create-user`
already implement exactly the model the user described. A raw bearer token is printed once,
only its SHA-256 hash is persisted, and `getUserByToken` resolves it to a `user_id` that
every table already carries. A second profile (the user's stated case: applying in India as
well as the US) is `npm run create-user` and a different token — **no login/logout UI, per
explicit instruction**, just a token field somewhere in the UI and instructions in the
README.

**Two things were not per-user yet and would cross-contaminate two profiles** — ✅ **BOTH
FIXED 2026-07-29**, before a second token exists:

1. `PROFILE_DIR` in `src/apply/session.ts` was a single fixed path, so both profiles shared
   one Edge browser profile — cookies, autofill, and any remembered ATS session. Greenhouse
   does remember you between applications.
2. `personal_data/` paths (resume, screenshots, reports) were flat and unnamespaced.

**What landed.** A new `src/profile/paths.ts` owns every filesystem path a profile has, so
"what does one profile own?" has one answer — which is what deleting a profile needs to mean
something. `session.ts`'s single `BrowserContext` became a `Map<userId, BrowserContext>`:
**one window per profile, not one window total**, since both things that window carries (the
tabs a specific person is about to submit, and the cookie jar behind them) are per-identity.

Verified with two real browsers, not by inspection: a cookie set in A's window is invisible
in B's while both are open, stays invisible after B writes its own, and **survives A's
relaunch** — the isolation is real and the persistence it would have been easy to break is
intact. 7/7. Path derivation is separately covered 17/17, including that a `--id ../../etc`
cannot escape its parent, and that two ids which sanitize to the same string still get
different directories (a slug collision here *is* the shared-profile bug, silently).

**Two path-injection holes closed on the way.** The resume upload route interpolated both the
user id *and* `extname(uploaded filename)` — client-controlled — straight into a path.
`userSlug` and a clamped extension fix both. Ids come from `create-user --id` rather than a
signup form, which made this low-risk, not acceptable.

**`--user` added to `score-candidates` and `apply:once`.** Both hardcoded `'default'`, so a
second profile was unusable from the CLI regardless of the paths. Scoring reads a profile's
country, roles, and feedback; applying decides which browser window opens and whose receipts
these become. `score-candidates` now carries the flag into the `apply:once` line it prints.

**Not migrated, deliberately.** Existing artifacts stay where they are:
- The 133 existing receipts each store their own `screenshot_path` and nothing reads the
  directory, so old paths stay valid while new ones land under `profiles/<id>/`. Rewriting a
  real application history to tidy a layout is a bad trade.
- The legacy 64MB `%LOCALAPPDATA%/application-agent/browser-profile` is **held open by a
  running Edge** (the submission watcher for already-prepared tabs). `default` therefore
  starts from a fresh profile. Renaming a locked directory out from under a browser holding
  the user's un-submitted tabs is not a migration, it's data loss. Move it by hand once
  nothing is using it, or let it go — ATS sites mostly don't require a login.

#### 9.3 Country of work, and the remote toggle ✅ BUILT 2026-07-29

The user's framing: *"ask which country are you going to be working from... The source
location doesnt matter because you could have a canada company but with remote work for
people in US."*

**What landed.** The lumped `job_preferences` intake slot (*"Where would you like to work,
and what kind of roles are you targeting?"*) was split into three — `work_country`,
`remote_ok`, `target_roles`. The reason is that its three outputs are consumed by three
different mechanisms with three different tolerances for imprecision, and asking for them in
one breath meant the least tolerant one got whatever the extractor happened to write:
`preferences.locations` only filters if it matches `countries.ts` **exactly**, and a value
that doesn't match doesn't error — it silently means *no location filtering at all*. So
`work_country` is now a fixed choice list (`Slot.options`, plumbed through `IntakeStep` so
the web client renders buttons) drawn from the country table itself, and the extraction
prompt is told to refuse rather than substitute a near-miss.

**A picked option never reaches the model** (`decodeChosenOptions`). This was a gap found
while testing the built flow: the client sends the chosen labels as a comma-joined string,
so Haiku was re-deriving the value *from text this code had just written* — free to answer
"USA" for a click on "United States" and silently break location filtering. The list was
only half a guarantee until the decode existed. Falling through to the model is now reserved
for replies that aren't pure option picks: unlisted values (`"Canada"` — refused rather than
mapped to a neighbour), prose that merely contains an option name (`"India, but only if
remote"`), and contradictions (`Yes` *and* `No`, where a clarification beats a coin flip).
Measured in the browser: a clicked option round-trips in ~220ms against ~3.7s for a typed
one. Typing a listed name verbatim short-circuits too, and normalizes — `"india"` stores as
`"India"`.

`remoteOk` **now actually filters.** Before this it was written by intake, accepted by
`PATCH /profile`, and read by nothing — the toggle described below had no backing behaviour.
Its semantics are deliberately narrow: `false` drops only postings that say remote and name
*no place at all*, which is the ambiguous case the toggle exists for. It does not drop
"Remote — New York" (a wanted place, just remote), and it is **not** an override in the
other direction: `true` still doesn't re-admit "Remote (Buenos Aires, Argentina)", because
that names a country the user didn't ask for. `null` — never asked — keeps the old lenient
behaviour, so this cannot quietly start filtering an existing profile.

**The filtering for this already exists** — Phase 8's `countries.ts` + `passesLocationFilter`
read only the *posting's* stated location and never the company's HQ, which is exactly the
model described. India is already in the table. What's new is only the **onboarding question**
that writes `profile.preferences.locations`.

**Known limitation, and the toggle that answers it.** `prefilter.ts` deliberately lets a
bare "Remote" through, because it cannot distinguish "Remote (global)" from "Remote (US,
unstated)" and an absence-based blocklist can never be complete. For a US profile that's a
good default. For an India profile it leaks US-company remote roles that in practice require
US work authorization. Rather than guess, the UI gets a **show-remote toggle** (user's
suggestion) — off means "only postings that name a place I actually want," on means "include
the ambiguous ones." A user-level setting, since it's a property of the user's situation and
not of any one batch.

**Onboarding should seed buckets, not just preferences.** The country answer and a
"do you need sponsorship there" follow-up should write directly into the answer bank.
Work-authorization and sponsorship are among the most frequently asked ATS questions, and
the current bank's `Will you now or in the future require employment sponsorship? → Yes` is
correct for the US and wrong for India. Per-`user_id` storage means the two profiles won't
collide; seeding just saves rediscovering it via escalation. *(Partly done: a **skipped**
seed question is now recorded as an empty bucket rather than vanishing — see 9.6. Deriving
a sponsorship bucket from the country answer is still open.)*

**One thing found only by walking the built flow.** Reaching the end of the question run is
not the same as intake being complete: the backend stamps `intakeCompletedAt` only on a scan
that starts from the top and finds nothing left, so a run with skips ends with the profile
still formally incomplete. Since the client gates entry on that timestamp, the obvious
implementation sends the user from "setup done" straight back to question one — skipping
stops being a real choice. The final step therefore requests a from-the-top scan (which is
also what performs the stamp), says plainly which question is still open, and offers both
"finish the rest" and "later". "Later" is session-scoped and resets when the token changes,
so the *other* profile's setup is never suppressed by a dismissal this one earned.

#### 9.4 The UI stops being a log

Today the client streams per-field fill logs. That was a debugging view. It's replaced by:

- **A candidates list** with Apply / Dismiss / Applied. Backed by receipts: no receipt →
  candidate, `prepared` → in flight, `submitted` → Applied. **Dismiss needs a new state**
  so `hasApplied` keeps it out of future scoring runs.
  **✅ BUILT 2026-07-29.** `dismissed_candidates(user_id, job_id, dismissed_at)` is that new
  state — `ProfileStore.dismissCandidate`/`restoreCandidate`/`listDismissedJobIds`, checked
  everywhere a candidate pool is built: `GET /candidates` filters dismissed jobs out of the
  list, and `refreshCandidates` filters them out of future scoring alongside `hasApplied`
  (same reasoning — re-scoring something the user already said no to just spends Haiku
  budget on a result nobody acts on). `RefreshCandidatesResult.alreadySubmittedCount` split
  into `alreadyAppliedCount`/`dismissedCount` so the two reasons a posting got dropped stay
  distinguishable, not conflated into one misleading number.

  `CandidatesTab.tsx`: checkboxes + a bulk "Apply selected" bar (capped at
  `MAX_APPLY_BATCH`, already defined client-side, previously unused) drives `POST /apply`'s
  existing SSE stream, updating each row's status live (preparing → prepared/failed/skipped)
  without a full reload. Dismiss removes a row immediately and adds it to a small "recently
  dismissed" panel with Undo — dismissal is a durable server-side state either way, the
  panel is just so a stray click isn't silently permanent-feeling. Row state derives from
  `GET /receipts`: `submitted` → "Applied" badge, `prepared` → "Tab open" badge, neither →
  checkbox + Dismiss.

  Verified against the real corpus and real server (not a scratch copy): dismiss removed a
  candidate from `GET /candidates` (375→374) and undo brought it back (374→375, confirmed
  both via direct API calls and via the browser's Undo button); `dismissed_candidates` had
  zero leftover rows after. Checkbox selection and the "Apply selected (N)" bar were
  confirmed to render and toggle correctly. **Not exercised**: an actual `POST /apply` from
  this UI — deliberately not triggered during verification, since it opens a real browser
  tab on the user's desktop and creates a real receipt, not something to do unprompted.

  **The user then did use it for real** and hit exactly the gap `confirm.ts`'s own header
  warns about: two Ashby postings got prepared and submitted by hand, and one (Perplexity)
  was correctly detected (`watchForSubmission` logged "You submitted...", receipt promoted
  automatically); the other (Baseten) stayed `prepared` — the dashboard kept showing "Tab
  open" after the user had actually submitted it. The button's own DOM checked out fine
  (`<button>Submit Application</button>`, exactly what the watcher looks for), and this
  same posting has a stale `looksConfirmed: false` artifact from a *different* attempt the
  day before — two independent misses on the same company's confirmation screen, which
  points at something about Baseten's specific post-submit page (a URL that doesn't change,
  a submit control that doesn't disappear, or confirmation wording `CONFIRMED_RE` doesn't
  match) rather than a fluke. Not fully root-caused — confirming which would mean either the
  user describing exactly what the page showed, or actually submitting a second real
  application to Baseten to observe it, and neither happened.

  **Fix: `markJobApplied` (store) / `POST /candidates/:jobId/mark-applied`.** A manual
  override at the same trust level as the watcher's own signal — the user telling us
  directly, not us inferring it — promoting the most recent `prepared` receipt for a job to
  `submitted`. Surfaced as a "Mark as applied" button next to the "Tab open" badge. Used for
  real against the two stuck receipts (both from the user's real apply run) — both now
  correctly read `submitted` and show "Applied" on the dashboard.
- **A confirm affordance.** An in-page component (not a popup window) saying "confirm when
  you've submitted." This **supplements and does not replace** `src/apply/confirm.ts`'s
  passive watcher: the watcher is strictly better where it works, because it cannot be wrong
  about whether a submission happened, but it has a known blind spot (MongoDB's iframe form,
  where the submit control was never visible at baseline, so only confirmation *text* can
  confirm — see that file's header). The button covers the blind spot. It should auto-resolve
  when the watcher fires, so it only ever needs clicking when the watcher couldn't tell.
- **An answer-bank tab** with direct editing. Worth building early: it's how the fabricated
  `Preferred Name → "Alex"` row would have been fixed by the user in ten seconds instead of
  by hand-written SQL.
- **A "needs your answer" tab** — see §9.6.
- **A refresh button** that checks existing postings are still live and fetches new ones.
  Do liveness via the platform's own board listing (a posting absent from the company's
  live list is closed), not by re-fetching each posting URL — one API call per company
  instead of one HTTP request per posting, and authoritative rather than inferred from a
  404 vs. a redirect.

#### 9.5 Concurrency: 4 tabs at once, in one process

User's request: select up to 4 candidates, fill them simultaneously. **Implemented as
concurrent async tasks in the existing server process, not as separate processes** — this
was a deliberate correction to the original "4 filling microservices" framing.
`launchPersistentContext` is owned by a single process, so four processes cannot share the
one visible window and would each need their own, defeating §2.1's single-window design.
Filling is almost entirely I/O wait (browser RPC and Claude API calls), not CPU, so
`Promise.all` over a semaphore gets real parallelism with a concurrency constant as the only
new machinery. The practical ceiling is Anthropic rate limits, not the CPU.

#### 9.6 New questions become buckets automatically

A question we've never seen creates an answer-bank entry, which surfaces in a "needs your
answer" tab for the user to fill for future use. The flywheel: the system gets better at the
next posting even when it fails on this one.

**Two rules this must not violate:**

1. **A discovered bucket is created empty. Always.** The model never populates a factual
   bucket on discovery. That is precisely the mechanism that produced `Preferred Name →
   "Alex"` — a fabricated identity, with `source: escalation`, that sat in the bank until
   the user spotted it in a real application. See §2.2.
2. **Deduplicate at creation time** using the existing embedding matcher (`findSimilarAnswer`
   / `listReusableGenericAnswers`). Without it the bank accumulates "First Name*", "First
   name", "Legal First Name", and "Given name" as four sibling buckets within a week.

**The API can now represent a bucket** (2026-07-29). It previously could not: `/answers` had
no `POST` at all, and `AnswerPatchSchema` required `answer` to be at least one character, so
an empty entry could be created only by the store layer directly. Both are fixed — `POST
/answers` defaults `answer` to `''` and returns the existing entry rather than a duplicate
when the question is already known, and `PATCH` accepts an empty answer, which *clears an
entry back to a bucket*. That last one is a real action rather than a mistake to block: for
an answer that's wrong but whose question will keep being asked, clearing is right and
deleting only means rediscovering the question on the next application.

The first user of this is intake itself: a **skipped** seed question is now written with an
empty answer instead of leaving no trace, so it lands in "needs your answer" rather than
being offered exactly once, mid-setup, and then forgotten. It also keeps intake terminating,
since an empty row counts as answered for `isStepAnswered` and so a skip doesn't come back
around next session.

#### 9.7 Generated free-text answers

Company-specific open questions ("why this company") get generated rather than left blank.
This is a real loosening of the previous posture and needs guardrails, because unlike a
`skipped` field, a generated paragraph goes to a human recruiter with the user's name on it.

**Model: Opus 4.8, not Sonnet.** At ~2k in / ~400 out per answer this is roughly two cents
versus one. It is the single output a human actually reads and judges the user on — the
wrong place to save a penny. Decided against the reflexive "use the cheap model for text"
instinct on exactly that basis.

**The model is not the main lever on "sounds human."** Both tiers share the same tics by
default. What actually moves it, in order of effect:

1. **Few-shot on the user's own existing bank answers.** This is the biggest one and the
   corpus already exists — real, considered prose the user wrote. "Write like these" beats
   any volume of "don't write like an AI," and it's the thing a competitor regenerating from
   scratch structurally cannot do.
2. **A post-generation lint**: em dash, "not just… but", "isn't just", "it's not X, it's Y",
   "delve", "underscore", "testament to", "in today's". One regeneration on a trip, then
   surface it to the user rather than shipping it silently.
3. Negative instructions in the prompt — real but brittle alone.

**The constraint that matters more than tone: a generated answer may not assert a fact that
isn't in the bank or the resume.** It can express interest and reasoning; it cannot claim
the user has used the product, followed the company's work since 2021, or met someone there.
That is §2.2 fabrication wearing better prose — harder to catch precisely *because* it reads
well.

**Storage: company-scoped, never `generic_reusable`.** A "why MongoDB" answer reused at Brex
reads as a form letter, which is worse than not answering.

#### 9.8 Two real bugs found by actually applying (2026-07-30)

The user ran real batches through the built Candidates tab (Perplexity, Baseten, Harvey,
Plaid) and hit two distinct bugs live.

**Bug 1 — a combobox match failed even though the right option was visibly first in the
list.** On a real Plaid posting, the "School" field typed a school name (say, "State
University") into the search box (visibly correct), but then behaved as if nothing was
ever selected — reverting to empty. The report for that run showed the real cause:
`readComboboxOptions` reads option text with Playwright's `allTextContents()`, which is raw
DOM `textContent` — it does not insert a separator between sibling block elements the way
rendered layout does. Ashby's school options render name/country/domain as separate lines
("State University" / "United States" / "stateuniversity.edu"), so `textContent` returned
`"State UniversityUnited Statesstateuniversity.edu"` — one smashed string.
`pickBestOption`'s exact match then failed (extra trailing text) and its `\b`-bounded regex
also failed (no boundary between "...University" and "United..." — both are word
characters, so there's nothing for `\b` to anchor on). With the wanted option unmatchable
among ten rendered options, `resolveChoiceField` correctly reported "no confident match"
and pressed Escape on the way out — which is also what cleared the typed search text back
to empty. **Fix:** switched to `allInnerTexts()`/`innerText()` in both
`readComboboxOptions` and `clickComboboxOption` (`form.ts`) — `innerText` respects rendered
layout, so the same option reads as `"State University\nUnited Statesstateuniversity.edu"`,
which both matching layers handle correctly. Verified with the exact real option strings
from the failed report, before/after.

**Bug 2 — short factual fields got filled with paragraph-length answers.** "Degree" and
"Field of Study" on the same Plaid posting were filled with a run-on sentence describing
*both* of the user's degrees at once (e.g. "M.S. in Computer Science from State
University, and B.Tech in Mechanical Engineering from another school."); "Current
Company" on a Baseten posting was filled with a multi-sentence narrative that was clearly
composed for a "why this role" question, not a one-line company name. Root cause: these
fields are short, structured facts with an exact known value in the profile
(`education[0].degree`/`.field`/`.school`, current entry in `workHistory`) —
`planForChoiceField` (choice.ts) already resolves them correctly when an ATS renders them
as a dropdown, but there was no equivalent for the same questions rendered as plain text
inputs. On a form where they're `free_text`, they fell through to `resolveFreeTextField`'s
general pipeline, which has no concept of "this is a short fact" — a bad answer got
composed once for a differently-shaped question, saved as `generic_reusable`, and then
reused verbatim by exact-match on every later posting whose field happened to be labeled
the same way. **Fix:** `structuredFreeTextFact` (`freetext.ts`) — checked first, ahead of
the answer bank entirely, so it wins even against an already-poisoned stored entry.
Resolves degree/field of study/school directly from `profile.education[0]` (stripping a
trailing GPA annotation the profile itself keeps, e.g. "Computer Science (3.8/4.0)" →
"Computer Science"), and current company from the first `workHistory` entry with a null
`endDate` — falling back to `"N/A"` when nothing is currently ongoing, per explicit
instruction, rather than composing or reusing a paragraph. The four already-poisoned
answer-bank rows were corrected directly (`updateAnswer`) to match what the new code now
produces, so the answer bank itself stays accurate regardless of which future field label
reaches it.

**Not retroactive.** Both fixes apply to future fills only. One of the two Plaid postings
from this session (`Software Engineer, Full Stack`) was already `submitted` before the fix
landed — if the bad Degree/Field of Study text was still in the form at submit time, that
went out as-is; there's no way to un-submit it. The other (`Software Engineer, Backend`)
was still `prepared` (tab open, not yet submitted) at the time of the fix.

#### 9.9 Why no big-tech postings, and what to do about it (2026-07-31)

User question: why does the corpus contain nothing from Microsoft/Google/Netflix/etc.?

**Measured, not assumed.** The corpus holds 13,033 postings across 101 companies and
literally zero from any of: Microsoft, Google, Netflix, Amazon, Apple, Meta, NVIDIA,
Salesforce, Adobe, Uber, Tesla, Oracle, IBM, Intel, Cisco, PayPal, eBay, Spotify, Palantir,
Snap, Shopify, Atlassian, ServiceNow, Qualcomm. Probing each of those slugs directly against
both board APIs confirmed the cause: they genuinely 404 on Greenhouse *and* Ashby. This is a
coverage gap, not a bug in the adapters or the pre-filter.

**Two were free wins**, and are now in the registry: LinkedIn (53 jobs) and Block (214) *are*
on Greenhouse under their obvious slug and had simply never been added.

**The rest are on other multi-tenant ATSes — not on bespoke pages needing a scraper.** This
matters, because the original instinct ("fetch from company pages directly") would mean
abandoning the architecture's whole premise (structured JSON, no scraping, no bot detection)
for the exact companies most likely to have bot detection. Probed live:

| Platform | Verified | Notes |
|---|---|---|
| **Workday** | NVIDIA 2,000 · Salesforce 1,481 · Adobe 834 | Public unauthenticated `POST /wday/cxs/{tenant}/{board}/jobs`. The single biggest unlock by far — 4,315 postings from three companies, and Workday hosts a large share of big enterprise. |
| **Lever** | Palantir | `GET /v0/postings/{slug}?mode=json`. A major ATS this project doesn't support yet. |
| **SmartRecruiters** | Visa, Bosch | `GET /v1/companies/{slug}/postings`. |
| **Eightfold** | Netflix 483 | `explore.jobs.netflix.net/api/apply/v2/jobs` — also multi-tenant. |
| **Amazon** | ✅ | Bespoke but clean: `amazon.jobs/en/search.json`. |
| Google / Apple / Microsoft | ✗ | Old endpoint shapes 404 / fail. Genuinely bespoke; per-company work, lowest priority. |

So the fix is **more ATS adapters, not a scraper** — each one unlocks many companies at once,
exactly as Greenhouse and Ashby already do. `AtsPlatform` already reserves `lever`,
`workable`, and `smartrecruiters`, so this was the anticipated growth path.

**Apply behavior for these is explicitly discovery-only** (user decision, 2026-07-31):
Workday and most big-company flows are multi-page and account-gated, so auto-filling them
"would add further complications." They get `applyMode: 'account_required'` — surfaced and
scored like anything else, and Apply just opens the tab for the user to complete by hand,
with no field-filling attempted. This is what `ApplyMode` was already designed for; no new
concept needed. Revisit auto-fill for them later, if ever.

**Known cost to design around:** Workday's list endpoint returns only title, a location
*summary* ("4 Locations"), and a path — not the description or a usable location string.
Both need a second per-posting fetch. At NVIDIA's 2,000 postings that is 2,000 extra
requests, which collides with §7's "be a good citizen." Mitigation: the list response's
`externalPath` encodes a primary location (`/job/US-CA-Remote/...`), so title+path can drive
the existing pre-filter, and the detail fetch happens only for postings that survive it.

#### 9.10 Pre-fetch filtering, and three new adapters ✅ BUILT 2026-07-31

Built §9.9's plan. Three adapters — `workday.ts`, `lever.ts`, `smartrecruiters.ts` — plus
the thing that had to exist first: a filter that runs **before** the fetch.

User requirement, verbatim: *"we dont need to fetch 1000s of postings from a single company
because obviously most of them will not be in the selected country in the first place ... we
should atleast have the country filter before fetching and storing and if possible atleast
exclude completely unrelated roles (this should be done without api calls) like for example
exclude stuff like marketing, hr, product manager."* Plus: *"make sure these are usable for
the india one as well, as in they are generic in their implementation."*

**Where the filter runs now.** Until this, filtering happened once, at scoring time, over
the whole stored corpus (`preFilter`). That was fine while every adapter fetched a complete
board in one request. It is not fine for Workday or SmartRecruiters, where the description
costs one request *per posting*. So `prefilter.ts` grew a `JobStub` shape — title, location,
optional departments: exactly what a list endpoint gives up before the detail fetch — and
`passesStubFilter` runs the same country and category checks against it. Same functions,
same leniency, same country table. `Job` satisfies `JobStub` structurally, so nothing that
already called these changed.

**Push it to the ATS where the ATS will take it.** Not storing the data and not
*transferring* it are different things, and all three platforms will do the work if asked:

| Platform | Server-side narrowing | Measured |
|---|---|---|
| Workday | `appliedFacets` on the country + job-family facets | NVIDIA 2,000 → 188 (India) / 1,040 (US) |
| SmartRecruiters | `?country=` (ISO-2) | Bosch 4,719 → 556 (India) / 273 (US) |
| Lever | none available — whole board arrives in one request anyway | filter applies to what's *stored* |

Workday's country facet has **no standard parameter name**: it was `locationHierarchy1`,
`locationCountry`, `Location_Country`, and at Salesforce a bespoke reporting field named
`CF_-_REC_-_LRV_-_Job_Posting_Anchor_-_Country_from_Job_Posting_Location_Extended`. Matching
on the name would have worked for exactly one company, so the adapter finds the facet whose
*values* are country names, by exact match against `COUNTRY_PROFILES`. That is also what
makes it generic: India and the US go down one code path, and a new country is one entry in
`countries.ts`.

**Excluding unrelated roles costs nothing.** `classifyCategory` already existed; it now also
judges Workday job-family facet names and SmartRecruiters `function` labels, so "Marketing",
"Sales", "Customer Success" and "Human Resources" are excluded *server-side*, before
transfer. It gained a people-ops/legal/industrial rule ahead of the `software_engineering`
catch-all — HR, recruiting, legal, facilities, EHS, logistics, supply chain, procurement —
because those previously had no bucket at all, fell to `other`, and `other` is deliberately
kept (see below). Placed before the catch-all for the same reason marketing already was:
"Technical Recruiter" contains the word "engineer"'s neighbour, not its opposite.

**`other` is still kept, on purpose.** Requiring a posting to classify *into*
`software_engineering` would drop "Member of Technical Staff" and NVIDIA's 44-posting
Research family. Exclusion is only ever on a *confident* classification into an unwanted
bucket. The cost is visible: a Bosch sweep still fetches "Hardware Architect" and "AI
Technology Architect", which are genuinely arguable, and they land in `other.json` where
`loadCorpus` never loads them.

**Two bugs this surfaced, both fixed:**

1. *Multi-office postings were about to be silently lost.* HP's "ITC Data and Reporting
   Expert" is returned by the India country facet, is genuinely open in Bengaluru, and
   reports `location: "Tlaquepaque, Jalisco, Mexico"` — the primary office. Storing only
   that would have had the scoring-time `preFilter` throw away the very posting the ATS had
   just confirmed was in the right country: fetched, stored, then dropped. Fixed by joining
   `additionalLocations` into `locationRaw`, which is what `Job.locationRaw` documented all
   along.
2. *`applyMode` was set by every adapter and read by nothing.* A Workday posting would have
   gone straight into the autofill path and started typing profile fields into a login
   screen. `prepareOneJob` now hard-stops on `account_required`: opens the tab, fills
   nothing, records the receipt honestly.

**Unknown slugs answer 200, not 404.** SmartRecruiters returns `{"totalFound": 0}` and Lever
returns `[]` for a company that doesn't exist; Dell's guessed Workday board did the same.
Six of ten guessed SmartRecruiters slugs failed this way — Bosch is `BoschGroup`, Ubisoft is
`Ubisoft2`, and both would have looked like "no open roles" forever. Nothing enters the
registry without a probe printing a real count for it.

**The corpus is now partly profile-shaped.** Greenhouse and Ashby still write a corpus
identical for every user. The three new ones can't: narrowing before the fetch means the
result depends on whose country it was narrowed to. Accepted deliberately — the alternative
is thousands of requests per company for postings on the wrong continent. *(Superseded
2026-08-01: those three are now stored per user — see §9.14.)*

Measured end to end, against the stored (US) profile: 268 postings added to
`software_engineering` across the three, of which **190 survive the scoring-time pre-filter
— a 71% retention rate, against 45% for Greenhouse and 42% for Ashby**, which is exactly the
expected consequence of having filtered on country before fetching rather than after.

Probes: `npm run probe:workday`, `npm run probe:lever`, `npm run probe:smartrecruiters` —
one generic script (`probe-ats.ts --platform …`), since every adapter is an `AtsAdapter`
taking the same `FetchOptions`. `--country India` overrides the stored profile, which is how
the country-agnosticism claim above is actually checked rather than asserted.

#### 9.11 "Software engineer" vs "AI engineer" — what the filters actually do (2026-08-01)

User question: *"the role i had added in the ui was software engineer, Ai engineer, ML
engineer, I would assume software engineer wouldnt exclude the other two."*

**It doesn't, and that's checked rather than assumed.** `AI Engineer`, `ML Engineer`,
`Machine Learning Engineer`, `Applied AI Engineer`, `Deep Learning Engineer`, `LLM
Engineer`, `MLOps Engineer` and `Generative AI Engineer` all classify as
`software_engineering` — `classifyCategory`'s catch-all matches `machine learning`,
`applied ai` and `\bml\b` explicitly, alongside `engineer`. Nothing in the pre-fetch
exclusion path touches them.

**But measuring it turned up a real gap one layer down.** The *scoring-time*
`passesTitleFilter` matches literal words from `preferences.targetRoles`, and against the
live corpus it was dropping 438 postings, 99 of them AI/ML. The reason is that nobody
writes "ML" in a job title: Anthropic files its ML roles as `Research Scientist,
Interpretability`, Figma's is `AI Applied Scientist`, Roblox's is `Machine Learning
Scientist`. A user typing "ML engineer" is naming a field, not a string to grep for.

Fixed with a small `ROLE_SYNONYMS` table in `prefilter.ts` mapping what users type to how
boards spell it (`ai`/`ml` → `machine learning`, `deep learning`, `llm`, …; `engineer` →
`developer`, `scientist`). `scientist` and `developer` are synonyms *of a keyword* rather
than keywords in their own right, so they only ever supply one of the two matches the
check requires — `Research Scientist, Life Sciences` still lacks a second signal, while
`Machine Learning Scientist` has one. Net effect on the real corpus: **1,787 → 1,906
postings** past the title filter.

Two rules were trialled against the corpus and **rejected** on the evidence, recorded here
so they aren't re-proposed:

- *Excluding manager titles for a low-experience profile.* `\b(manager|management)\b`
  reads as a seniority signal and is not one: it matched `Identity & Access Management`,
  `Vulnerability Management`, `Compute Fleet Management` and `Software Engineer - Mission
  Manager`. 30 of its 36 exclusions were genuine senior IC roles.
- *Excluding developer-relations titles.* `developer (advocacy|engagement|experience)`
  also matched `Software Engineer, Developer Experience` — DevEx is an engineering
  discipline, not marketing.

One genuine classifier bug did come out of it: `NON_ENGINEERING_TITLE` had `advocacy`,
which never matches the actual title `Developer Advocate`, so four of them were sitting in
`software_engineering`. Now `advoca(cy|te)`, plus `engagement` for Roblox's `Developer
Engagement Representative`. Every alternative still requires the literal word "developer"
in front, which is what keeps it off `Software Engineer, Developer Experience`.

**Residual, not fixed:** the title filter still admits `Engineering Manager, …` roles for a
4-year-experience profile. That's a seniority question, not a vocabulary one, and the
trial above shows the naive fix is worse than the problem. Left to the scoring step.

#### 9.12 Fetching was never wired to the UI ✅ FIXED 2026-08-01

The Candidates tab's only button was labelled **"Fetch & score candidates"** and never
fetched anything — `POST /candidates/refresh` scores whatever `loadCorpus()` finds on disk
and nothing more. The corpus only ever got filled by running a probe script from a
terminal, or by `scheduleCorpusRefresh`, which covered Greenhouse and Ashby only. So
adding a company to the registry had no observable effect in the product at all.

Three changes:

1. `refresh.ts` now drives **all five** adapters, not two, and takes a `Profile` — which
   the three profile-aware platforms need, since they filter by country *before* fetching
   (§9.10). Without a profile those three are **skipped**, not swept unfiltered; guessing
   a country would mean tens of thousands of requests for postings on the wrong continent.
   `ALL_REFRESHABLE_PLATFORMS` is derived from the adapter map's keys, so `workable` —
   declared in `AtsPlatform` with no adapter behind it — can't be swept by accident.
2. `POST /corpus/refresh` streams per-company and per-platform progress over SSE, naming
   any board that failed to resolve. A silently-dead slug is the main thing a refresh
   exists to surface.
3. Two buttons in the Candidates tab, not one: **Fetch postings** (no API spend, minutes)
   and **Score candidates** (seconds, one Haiku call per new posting). Their costs point
   in opposite directions and neither should be reachable by clicking the other.

`scheduleCorpusRefresh` takes a `() => Profile | null` callback rather than a `Profile`, so
a server running for days picks up a changed country on the next run instead of holding
whatever was true at startup.

#### 9.13 Registry expansion toward the top 100 ✅ BUILT 2026-08-01

User request: *"i want to add top 100 tech companies."* The registry went from **112 to 195
companies** — Greenhouse 68→105, Ashby 35→41, Workday 8→26, Lever 5→12, SmartRecruiters
3→11.

**A slug can never be guessed, so a tool finds them instead.** `npm run find:ats` takes a
list of company names (`tools/ats-discovery/candidates.txt`, 212 of them), generates slug
variants, and probes all five public board APIs. It *finds* candidates; a human still
decides what to keep — the same "curated, not crawled" rule the registry always had, just
mechanized. Section headings in the candidate file become `tags` on the emitted entry, so
the grouping done while writing the list isn't discarded and retyped 200 times.

**How Workday is found, which needed a trick.** A Workday board is
`{ tenant, datacenter, board }` and only the tenant resembles the company name. The API's
error codes happen to separate the two unknowns cleanly:

```
wrong tenant OR wrong datacenter    -> 422
right tenant + dc, wrong site name  -> 404 "not found: Job_Posting_Site_ID=X"
all three right                     -> 200
```

So a 404 is the *useful* signal, not the failure it looks like. Sweep `wd1`..`wd12` with
one throwaway board name to pin the datacenter (all twelve in parallel — twelve different
hostnames, so no single server sees more than one), then guess site names against that one
shard. Roughly a third of tenants name the board after themselves rather than something
generic — `cisco.wd5/Cisco_Careers`, `crowdstrike.wd5/CrowdStrikeCareers`,
`sailpoint.wd1/SailPoint` — which is why the guess list is partly derived from the company
name. Adding that alone recovered 8 companies the first pass had given up on.

**The failure mode that matters: a board that resolves but isn't the company you meant.**
`greenhouse:slice` is a US pizza-logistics company hiring account managers in Skopje and
Pristina, not the Indian fintech. `ashby:navi` is a San Francisco startup posting "Founding
Hardware Engineer", not Sachin Bansal's Navi. Both fetch cleanly, both report healthy
counts, and both would have fed the wrong company's postings into candidate lists forever.
**Reading the board is the only thing that catches this** — no status code will. Eight
candidates were rejected on inspection: those two, plus `smartrecruiters:Uber` (one
posting, titled "Test UAT"), `smartrecruiters:Wayfair` (one), `smartrecruiters:Visa` (two,
which is why this file's earlier "Visa verified" note didn't hold up), `ashby:bumble`,
`greenhouse:hubspot` and `greenhouse:optiver` (all zero). Every rejection is recorded in
`companies.ts` so the same guesses aren't retried.

**What is structurally out of reach.** 126 of the 212 candidates are on none of these five
platforms: Apple, Microsoft, Google, Amazon, Meta, Netflix, Oracle, IBM, SAP, Tesla, Snap,
Atlassian, Shopify, Palo Alto Networks, Bloomberg — plus nearly the whole Indian IT and
consumer tier (TCS, Infosys, Wipro, HCLTech, Zomato, Flipkart, Razorpay, Zerodha, Ola).
They run proprietary career sites, or Eightfold/Phenom/SuccessFactors. Reaching them is a
new adapter per platform, not a better slug guess. Three Workday tenants are confirmed to
exist with only the site name missing — `qualcomm` (wd12), `dell` (wd1),
`paloaltonetworks` (wd5) — which is a much shorter path than a search if they're wanted.

**India coverage specifically**, since §9.10's genericity claim is worthless without it:
PhonePe, Paytm, Swiggy, Meesho, CRED, Groww, InMobi, Freshworks, BrowserStack, Sprinklr,
Druva and Unacademy are now in, alongside Accenture (2,000 postings) and Cisco (1,028),
both of which hire heavily in India.

**Every entry re-checked, not just the new ones** — `npm run verify:registry`, one cheap
list request per company, no corpus written. Result: **195/195 boards live, 42,059 postings
advertised.** It immediately earned its keep by finding a rot case nothing else would have:
`greenhouse:fireworksai` had been live on 2026-07-28 and now 404s — Fireworks AI changed
ATS, and the entry has been silently dead ever since, because `refreshPlatform` catches
per-company errors and carries on. Moved to `ashby:fireworksai` (47 postings). This is the
liveness half of task #46.

**Genericity, demonstrated on the real registry** rather than asserted. The same adapters
over the same entries, with only `preferences.locations` changed:

| Company | fetched (US) | fetched (India) |
|---|---|---|
| Zoox | 103 | 0 |
| Paytm | 0 | 85 |
| Meesho | 0 | 26 |
| Swiggy | 0 | 3 |
| CrowdStrike (advertised after server facet) | 189 | 48 |
| Accenture (advertised after server facet) | 486 | 2,000 |

That inversion is the whole point: the India entries look like dead weight from a US
profile and carry the corpus from an Indian one. Two of the new Workday tenants (Cisco,
Intel) publish no country facet at all and fall back to local stub filtering, which the
adapter warns about by name rather than silently.

#### 9.14 Profile-shaped corpora are stored per user ✅ FIXED 2026-08-01

Found by the user within minutes of §9.12 shipping: switched to their `india` profile, saw
an empty candidate list, clicked **Fetch postings**, got a 404.

**The 404 was mundane** — `POST /corpus/refresh` didn't exist in the *running* server
process, which had been started before the route was written, and `tsx` doesn't hot-reload.
Diagnosed rather than guessed: an unauthenticated request returned `{"error":"Not found"}`
from `app.notFound`, where a registered route behind `requireAuth` would have returned 401.
A restart fixes it. Worth knowing that adding a route means restarting the server.

**The empty list was the real bug, and it was about to get worse.** §9.10 wrote that the
Workday/Lever/SmartRecruiters corpora are profile-shaped and called sharing one on-disk copy
an accepted trade-off. That was written when one profile existed. With a `default` (US) and
an `india` profile switching back and forth, the trade-off isn't a trade-off, it's data
loss: both read and write `data/{platform}/{category}.json`, so **whichever profile fetched
last replaced the other's postings.** And the damage is silent — `GET /candidates` joins a
user's cached scores against the corpus and drops anything it can't find, so the other
user's candidate list just empties, with no error raised anywhere.

Fixed by scoping those three by user:

```
data/greenhouse/{category}.json              shared — identical for everyone
data/ashby/{category}.json                   shared
data/workday/users/{userId}/{category}.json  per user — country-filtered before fetch
data/lever/users/{userId}/{category}.json
data/smartrecruiters/users/{userId}/{category}.json
```

`loadCorpus({ userId })` reads the user's own file and falls back to the shared one when
they haven't fetched yet — so an existing corpus keeps serving instead of showing a new
profile nothing. `writeCorpusByCategory` takes the same optional `userId`; `refreshPlatform`
passes `profile?.userId`, so the scoping follows automatically from whether a profile was
supplied. Every reader was threaded through: `refreshCandidates`, `GET /candidates`,
`loadJob` (both the CLI and `POST /apply`). `probe-ats.ts` scopes its write too, except
under `--country` or `--no-filter` — those are comparison runs, and writing an
India-narrowed corpus into the stored profile's own directory would quietly replace the
real one.

Verified against both live profiles. Before any scoped write all three reads agree at 3,873
(the fallback). After fetching Lever as `india`: shared and `default` unchanged at 3,873,
`india` at 3,823 — reading its own 19 Bangalore postings (Meesho) where `default` still
reads 69 US ones (Palantir).

#### 9.15 A maintenance window, and two things it exposed ✅ FIXED 2026-08-01

Fetching Workday for the `india` profile: 23 of 26 boards failed with
`Unexpected token '<', "<!DOCTYPE "... is not valid JSON`.

Not rate limiting, which is what it looks like. Workday was in its **weekly maintenance
window** and every tenant answered `303 → community.workday.com/maintenance-page`. Since
`http.ts` follows redirects, that arrives as a perfectly successful HTML page, and
`response.json()` reports it as a syntax error naming neither the site nor the cause.

**Fix 1 — a 2xx is not a promise of JSON.** `requestJson` now checks the content type
before parsing and reports what actually happened, including the URL it was redirected to
and, when that URL says `maintenance`, that the ATS is down for scheduled work:

```
POST https://cisco.wd5.myworkdayjobs.com/wday/cxs/cisco/Cisco_Careers/jobs
returned text/html; charset=UTF-8, not JSON
(redirected to https://community.workday.com/maintenance-page)
— the ATS is in a scheduled maintenance window
```

**Fix 2 — the worse one. The refresh wrote the corpus anyway.** `refreshPlatform`
overwrites on purpose; that's how postings that no longer exist get pruned. But it
overwrote with the output of the three boards that happened to answer, replacing the
corpus with 10% of itself. Nothing errored and nothing was corrupt — the corpus just
silently shrank, and the next scoring run would have had almost nothing to work with. A
platform-wide outage is not evidence that companies stopped hiring, so when **half or more
of a platform's boards fail, the existing corpus is kept** and the run reports why. The
same guard protects against a transient network problem mid-sweep.

The India numbers that did land, from the same run: SmartRecruiters went from **0 usable
India postings to 187 fetched / 130 `software_engineering`** — which is the point §9.14
was making, that the profile-shaped platforms contribute nothing until they're fetched for
that profile.

---

## 6. Key subsystem designs

### 6.1 Why the answer bank is the whole product

Free-text screening questions ("Why this company?", "Describe a time you led a project") appear
on a large share of ATS applications. They are the fork in the road:

- Agent answers autonomously → quality tanks, and it puts words in the user's mouth
- Agent asks every time → not magic, just a form with extra steps

**Resolution:** build a reusable answer bank during intake. Extract the user's actual stories,
motivations, and constraints once, in conversation. Per application, compose from the bank.
Escalate only genuinely novel questions. The bank grows with each answer, so escalations trend
toward zero.

This is the difference between the product working and not working. Treat it as core, not as a
cache.

### 6.2 Intake: conversational but on rails

Full conversational intake costs about **two cents** (~15 turns × 1K tokens on Haiku). Cost is
**not** a reason to constrain it — an earlier assumption that it was is wrong. The real reasons
are scope creep and latency.

Implementation: define the profile as a zod schema, use **structured outputs** so the model
drives a natural conversation that provably fills known fields and terminates. Feels like chat,
populates real data, can't wander into career coaching.

**As built (`src/profile/intake.ts`):** the question text itself is a fixed template per
slot, not model-generated — only the extraction step (freeform reply → typed value) calls
the model. This is a stricter reading of "on rails" than the original sketch implied, and
it's cheaper (one model call per slot instead of two). If a future pass wants the model to
phrase questions dynamically (e.g. acknowledging resume context mid-conversation), that's an
addition to make deliberately, not a bug to fix.

### 6.3 Escalation queue

Anything the agent cannot answer truthfully goes here rather than being guessed:

- Factual gates not covered by the profile (§2.2)
- Genuinely novel free-text questions
- Unmapped required fields
- CAPTCHA or bot-check encountered (log and abandon)
- `applyMode: 'account_required'` postings

UX: **one batch, not a drip.** The user clears several at once; answers fold back into the
answer bank so the same question never escalates twice.

### 6.4 Receipts, not a tracker

Magic fails badly — silent failure with no visibility destroys trust irrecoverably. Per
application, store:

- Every field filled and its value
- Confirmation screenshot
- Timestamp, final status (`prepared` / `submitted` / `dry_run` / `escalated` / `failed` / `skipped`)
- Failure reason where applicable

`prepared` is the normal terminal status: a filled tab was opened and left for the user.
`submitted` is **only** ever reached later, by the passive watcher in `src/apply/confirm.ts`
seeing the user's own submission land — never by this system claiming credit for a click it
made. Both block a re-apply (`hasApplied`); `dry_run` / `failed` / `escalated` do not.

This is a **receipt**, not a CRM. It's what makes the automation debuggable during MVP and what
lets the user verify what was sent in their name. It does not violate the minimal-UI promise;
building Teal's tracker would.

### 6.5 Free-text tiers, hold-for-review, and bucket classification ✅ DONE

Designed and built 2026-07-27, from the real "Why do you want to work at Discord?" and
Anthropic's "AI Policy for Application" fields hit during live testing (§5 Phase 3).

#### Three user-level settings (per user, not per posting)

`Profile.freeTextTier` (`src/profile/schema.ts`), default `full_auto`:

1. **`full_auto`** — today's original behavior. Every `free_text` field gets composed and
   filled regardless of company.
2. **`hold_big`** — postings from `bigCo`-tagged companies get a genuinely novel question held
   for review instead of auto-composed. Small companies still get full auto.
3. **`hold_all`** — identical mechanism to (2), company-size filter removed. Not a stricter
   flow, the same one applied to everyone.

`bigCo: boolean` is a required field on `RegistryEntry` (`src/discovery/types.ts`,
`src/registry/companies.ts`) — a manual, subjective tag ("widely recognized enough that an
answer plausibly gets real scrutiny"), not a computed metric, exactly as planned. Currently
true for Anthropic, Figma, Databricks, Discord, Robinhood, Reddit, Coinbase, Instacart,
Cloudflare, Stripe, DoorDash; false for Airtable, Samsara, Gusto, Scale AI. Reasonable people
would draw this line differently — it only affects the tiering.

**Settings UI collapsed to one on/off toggle, "Smart Autofill" (2026-07-29).** In practice
this was always used as a binary decision — `hold_big`'s company-size split never got
exercised as its own choice. The Settings screen now offers only on (`full_auto`) and off
(`hold_all`); `hold_big` is still a valid stored value and freetext.ts still honors it
exactly as before, it just isn't offered as a radio option any more. The toggle's "off" was
also extended to mean more than the name `hold_all` implies on its own: `choice.ts`'s Haiku
fallback for an unmapped dropdown (§3.3) is now gated on the same `freeTextTier ===
'full_auto'` check, so off means *no model call anywhere in apply*, not just no free-text
composition. Verified against the real running server: toggling in Settings persisted
`freeTextTier` correctly in both directions, restored to its prior value afterward.

**Simplification from the original spec:** holding does *not* have a separate pre-apply queue
table. A held question surfaces as a normal escalation (§6.3, `store.addEscalation`) with a
`held`-specific reason string, regardless of whether the field was marked required on the
form — holding it back at all is the signal that it needs attention. This reuses working,
tested infrastructure instead of a parallel table with no UI yet to justify the extra
complexity. The "mark auto anyway" / "answer it yourself, with AI reframing of bullet points"
resolution UI described in the original design is still real Phase 7 work, not built — for
now, resolving a hold means adding the right kind of answer-bank entry directly (by topic for
factual, with an embedding for generic, plain for company-specific) so the next apply pass
picks it up automatically.

#### Three kinds of `free_text` question, not one

`src/apply/freetext.ts`. The gap this closes: `findSimilarAnswer` only ever reused an answer
when the literal question text recurred (near-exact match after normalization) — wrong for:

1. **Factual prose** (`category: 'factual'`, keyed by `topic`) — "What's your visa status?"
   asked as an open text field instead of a dropdown. Detected by keyword
   (`detectFactualTopic`: visa/sponsorship/salary/notice-period/clearance vocabulary), reused
   **verbatim, always**, never re-composed — the textarea-vs-dropdown distinction changes
   nothing about who's allowed to answer it (§2.2). No stored answer for the topic yet →
   skipped for escalation, never guessed.
2. **Generic, company-agnostic** (`category: 'generic_reusable'`) — "tell us about a project
   you're proud of." Matched against previously-answered generic questions by **near-duplicate
   embedding similarity**, reused if a close match exists and `autoReuse` is true.
3. **Company-specific** (`category: 'company_specific'`) — "why do you want to work at X."
   Always composed fresh; never reused across questions.

Resolution order in `resolveFreeTextField`, cheapest and safest first: (1) exact/near-exact
text match (any category) → (2) factual topic → (3) near-duplicate generic match → (4)
genuinely novel: check the tier/hold setting first, then one Haiku call to classify
generic-vs-company-specific, one Sonnet call to compose, saved under the resulting policy.

**Classification mechanism — real finding changed the plan.** The original spec called for
embedding-based classification across all three buckets. Tested 2026-07-27 with
`@huggingface/transformers` (the current, actively maintained package — `@xenova/transformers`
is the same project's superseded predecessor, don't use it) running
`onnx-community/all-MiniLM-L6-v2-ONNX` locally: two company-specific questions ("Why Discord?"
/ "Why Anthropic?") scored *lower* against each other (0.185 cosine) than one of them scored
against an unrelated factual question (0.331) — nearly tied with the true factual-factual pair
(0.333). A single similarity threshold cannot sort three overlapping clusters from this signal;
the model captures "this is a short HR question" more than the distinction that matters.

Revised, implemented design:
- **Factual bucket: keyword detection, no embeddings, no model call, ever.** Distinctive
  vocabulary doesn't need semantic similarity.
- **Embeddings, repurposed for near-duplicate detection**, not 3-way classification — "has
  almost exactly this question been answered before" only has to clear one bar, not separate
  three. Verified: a true paraphrase ("project you're proud of" vs. "project you feel proud
  of") scores 0.915; a related-but-distinct question ("an accomplishment you're proud of")
  scores 0.667 and correctly falls through to fresh classification instead of a risky reuse;
  an unrelated question scores 0.219. The chosen threshold (`NEAR_DUPLICATE_THRESHOLD = 0.82`
  in `freetext.ts`) sits cleanly between those — real numbers, not a guess, though still only
  one data point per case and worth widening the test corpus over time.
- **Haiku, only for genuinely novel phrasing** that keyword detection and near-duplicate
  matching both miss — deciding generic vs. company-specific for that one question.
- Cost is bounded the same way originally intended: a repeat run against the same or a
  near-duplicate question spends nothing.

#### Retrieval-augmented composition (2026-07-30)

Added mainly as exposure to the RAG pattern (explicit ask, not a bug fix): step 4's Sonnet
compose call previously got the candidate's *entire* work history and education dumped into
every prompt, regardless of what the question actually asked. Replaced with real retrieval:

- `buildProfileChunks` splits the profile into one retrievable unit per work-history
  highlight and per education entry (each self-contained: title/company/dates inline).
- Chunks are embedded with the same local model already used for near-duplicate
  detection and cached in a new `profile_chunks` table (`ProfileStore`), keyed by a hash of
  just `workHistory`/`education` — a profile edit elsewhere (salary, location, ...) doesn't
  invalidate the cache, and an unchanged profile re-embeds nothing on repeat runs.
- `retrieveRelevantChunks` embeds the question and ranks cached chunks by cosine
  similarity (brute-force — a few dozen rows doesn't warrant a real vector index),
  returning the top 5. `composeFreeTextAnswer` grounds its prompt in only these instead of
  the full dump.
- Verified with a smoke test (two fabricated work-history entries, one backend-heavy and
  one design-heavy): a systems question correctly retrieved the Kafka/pipeline highlight
  first, a UX question correctly retrieved the onboarding-redesign highlight first, and
  re-running retrieval against an unchanged profile hit the cache instead of re-embedding.
  No live Anthropic API calls needed for this — the whole retrieval half of RAG is local.

#### What is embedded, and what invalidates it (2026-08-14)

Worth stating outright, because the codebase got this wrong for two weeks: **the stored vector
on an `answer_bank` row is of the question, not the answer.** `freetext.ts` writes
`embed(field.label)`, and both readers compare it against an incoming *question* —
`findNearDuplicateGenericAnswer` ("have I been asked almost exactly this before?") and
`retrieveRelevantChunks` ("which of my highlights is this question about?"). The answer text is
never embedded by anything.

`ProfileStore.updateAnswer` nonetheless invalidated on `answerChanged`. Both halves were wrong:
editing an answer discarded a still-valid question vector, and editing a question kept one
describing wording the entry no longer uses — so a reworded entry went on matching the question
it had stopped asking, which is precisely the false-positive reuse `NEAR_DUPLICATE_THRESHOLD` is
set conservatively high to avoid. Now keyed on `questionChanged`.

Clearing alone would have been a one-way door: `listReusableGenericAnswers` requires a non-null
embedding, so a cleared entry silently leaves the near-duplicate pool forever. The PATCH route
re-embeds after a question edit (`store.setAnswerEmbedding`), and treats a failure there as
non-fatal — the edit is already committed and correct, and an entry without a vector still works
everywhere except near-duplicate matching. Embedding stays out of `ProfileStore` itself because
that store is synchronous throughout (`node:sqlite` is a sync API) and embedding is not; the
caller embeds and hands the finished vector over.

Existing damage doesn't self-heal — the route only re-embeds on a question edit, which is the
case that legitimately invalidates. `npm run backfill:embeddings` repairs it: idempotent, writes
only where `embedding IS NULL`, never overwrites, `--dry-run` to preview. Six rows in the live
bank had been stripped this way.

**And the backfill's dry run found a second problem, which is why it refuses some rows.** Four of
those six were `Degree`, `Field of Study`, `Current Company` and `University or School Attended`
— structured profile facts misclassified as `generic_reusable`, the same misclassification behind
the live Plaid incident recorded in `structuredFreeTextFact`. Step 0 answers those labels from
the profile before the answer bank is consulted, so a vector on them could never produce a useful
match — only a false one, and against exactly the input MiniLM is weakest on (short formal HR
labels, where it encodes register over meaning). They are inert today *because* they have no
vector; backfilling would have armed a dormant risk while appearing to fix something. The script
skips anything `isStructuredFactLabel` claims and reports it instead. That predicate and
`structuredFreeTextFact` now share one `STRUCTURED_FACTS` table so they cannot drift.

Worth generalising: a naive "restore what was lost" repair would have made things worse here.
The rows that lost their vectors and the rows that should never have had them looked identical
in the database.

#### Why `all-MiniLM-L6-v2` and not something else (recorded 2026-08-14)

The constraint that picked it is §7's "minimize live API spend": an embedding call per screening
question, per posting, is exactly the kind of work that must not be metered. That rules out
hosted embedding APIs (OpenAI `text-embedding-3-*`, Voyage, Cohere) on cost and on shipping every
screening question off-machine, and it rules out anything needing a separate server process
(sentence-transformers wants Python; this machine has none, and adding a Python service to a Node
app for one function is not worth it). What's left is an ONNX model run in-process by
`@huggingface/transformers` (v4.2.0), and in that class MiniLM-L6-v2 is the default for good
reasons: 6 layers, ~23M params, symmetric (no query/document prefixes to get wrong), and the
most-used sentence-embedding model on the Hub, so its failure modes are well documented.

Measured on this machine, 2026-08-14 — 384 dims; L2 norm exactly 1.000000, which is what lets
`cosine()` skip the division and be a plain dot product; 86 MB cached under
`node_modules/@huggingface/transformers/.cache` (full fp32, `model.onnx` plus external
`model.onnx_data` — not the quantized build); 368 ms cold start including model load, 4.5 ms per
warm call. Re-measured the threshold's headroom at the same time: a paraphrase of the same
question scored 0.912 and an unrelated factual question 0.168, against
`NEAR_DUPLICATE_THRESHOLD = 0.82`.

Its known weakness is the one measured above: it encodes register and form ("this is a short,
formal HR question") more strongly than fine-grained semantic intent, which is why it failed at
3-way bucket classification and is used only for near-duplicate detection and chunk ranking —
both jobs it does well. Its 256-token window is not a constraint here; questions and profile
chunks are both far shorter.

If the near-duplicate threshold ever proves too blunt on a real corpus of paraphrases, the
upgrade path within the same runtime and API is a larger local model — `bge-small-en-v1.5`
(same 384 dims, stronger on MTEB retrieval, but asymmetric: it wants a query prefix) or
`all-mpnet-base-v2` (768 dims, ~420 MB, several times slower). Neither is worth taking on
before there is a measured failure to fix.

---

## 7. Conventions

- **Node 24 + TypeScript, ESM.** Imports use `.ts` extensions; `rewriteRelativeImportExtensions` emits `.js`.
- **`npx tsc --noEmit` must pass** before every commit. Strict mode, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` all on.
- **Adapters normalize to `Job`.** Nothing downstream reads `job.raw`.
- **Be a good citizen on ATS endpoints.** Keep the `User-Agent`, keep the inter-request delay, keep the backoff. These are free endpoints run by companies that owe us nothing; abusing them ends the discovery layer.
- **Errors are typed.** `AtsFetchError`, `HttpError`. Don't string-match error messages.
- **`page.evaluate` bodies need `installEvaluateShim`.** Call it on every browser context. `tsx` compiles with esbuild's `keepNames`, which wraps named functions in a `__name` helper that doesn't exist inside the browser, so every `evaluate` throws `ReferenceError: __name is not defined`. See `src/apply/browser.ts` for the full explanation.
- **`lib` includes `DOM` for `page.evaluate` only.** Node-side code must not use browser globals just because they typecheck.
- **Functions passed to `page.evaluate` must be self-contained.** Playwright serializes their source; imports, module constants, and closure variables are all unavailable at runtime.
- **Storage is `node:sqlite`, not Postgres, for now.** See Phase 2 in §5 for why and when to revisit.
- **Nullable, not optional, for domain fields that are legitimately unset.** This project runs with `exactOptionalPropertyTypes`; `T | null` sidesteps the friction `x?: T` creates when you need to explicitly write `undefined`.
- **This doc gets updated as decisions are made, not only when explicitly told to.** Per the repo owner: the goal is that the full picture survives a context compaction even if they forgot to say "yes, write that down." If a design conversation reaches a real conclusion, it belongs in here before or alongside implementation, not only in chat history.
- **Minimize live API spend while self-hosted.** Local deploy + a free tunnel (ngrok/Cloudflare Tunnel) means API calls are the only real running cost right now — server/infra cost isn't yet in the picture the way it will be post-launch. Prefer local/free computation (regex, local embeddings, cached answers) over a model call wherever it reliably can substitute for one; see §6.5 for the concrete example (bucket classification via local embeddings, one Haiku call only per genuinely new bucket).

---

## 8. Open questions

1. **Do datacenter IPs work?** Still open, and everything else is downstream of it. Residential
   passes 3/3 (Phase 0); the VPS run is unstarted. Run it before building Phase 3 out further.
   Sharper now than when this was first written: the real Discord posting used for Phase 3's
   first test has a hidden `g-recaptcha-response` field with no visible challenge — likely
   invisible reCAPTCHA v3, which scores the session rather than showing a checkbox. A
   datacenter IP could get silently scored down and rejected with nothing to react to.
2. **Proxy cost at real volume.** Now partially measured: ~1.2 MB per form *load*, undercounted.
   A full application adds the resume upload and the submit POST, so budget 2–3 MB and price
   residential bandwidth against that — it is still the largest uncertainty in §4.
3. **Resume upload mechanics.** ✅ Answered by the real Phase 3 test: `setInputFiles` on
   `input[type=file]#resume` uploaded the actual resume with no S3 pre-sign step and no
   errors. Still unconfirmed: whether Greenhouse's parse-then-correct flow fires afterward
   and rewrites fields already filled — check field values *after* upload, not before, the
   first time a real submission (not dry-run) is attempted.
4. **Confirmation detection.** How reliably can success be distinguished from silent failure? Confirmation email may be the only trustworthy signal — which means inbox access.
5. **Email strategy.** User's real address (deliverable, but noisy) vs. a subaddress like `user+company@gmail.com` (traceable, occasionally rejected by validators).
6. **Idempotency across re-runs.** Postings get edited and re-listed; `job.id` may not be stable enough alone. May need a content hash.
7. **Resume-extraction fields aren't always clean values.** The real test's education
   `field` came back as `"Computer Science (3.8/4.0)"` — the GPA got concatenated in by
   `resume.ts`'s extraction rather than captured separately, which broke a combobox search
   query downstream (the query string didn't match any real option, so Discipline was
   correctly left blank rather than filled wrong — not a safety problem, but a real
   annoyance). Consider adding a distinct GPA field to `EducationSchema` so `field` stays
   exactly what a "field of study" combobox expects.

---

## 8b. Planned next (not built)

1. **Queue-and-resume applications in the UI.** *(user's idea, 2026-07-28 — ⚠️ largely
   SUPERSEDED by §2.1 and Phase 9; the `blocked` state it proposes no longer exists, since
   an unanswerable field now just leaves a gap in an open tab. The surviving half — surfacing
   unanswered questions in the UI so answering one unblocks every future posting — is Phase
   9.6's "needs your answer" tab. Kept for the reasoning.)* Today a blocked
   application is simply refused: a required field the profile can't answer means the whole
   submission is abandoned, an escalation row is written, and the posting is only retried if
   it happens to resurface in a later batch — which is how the same four Anthropic postings
   got attempted repeatedly across nights while never being submittable. Instead the
   dashboard should treat the batch as a **queue**: an application blocked on unanswerable
   fields parks in a `blocked` state, the specific questions surface in the app for the user
   to answer inline, and answering them re-attempts the parked applications automatically.
   That closes the loop that currently requires reading server logs and relaying answers
   through chat, and it turns each answer into permanent leverage — the same question
   answered once unblocks every future posting that asks it (which is already true of the
   answer bank, just not reachable from the UI). Depends on: the escalation queue (built,
   §6.3), the answer bank (built), and a `blocked` receipt status distinct from `failed`.

2. **Per-company caps on a single batch.** Score-ranked candidates cluster hard by company —
   14 of 15 in one real batch were Anthropic — so one employer can consume an entire batch's
   worth of tabs before any other gets a turn. Shuffling the *scoring* pool (done) fixes which
   jobs get scored, not which of the already-cached high scorers get applied to first.

3. **Retry accounting.** `hasApplied` excludes only *prepared* and *submitted* jobs from
   future batches, so a job that fails is retried indefinitely at full cost. Failed attempts
   need either a retry cap or a backoff, and ideally a reason-aware one — a transient
   timeout deserves a retry, an unreachable page does not. Much less pressing since §2.1:
   an unanswerable required field no longer fails a job, it just leaves a gap in an open tab.

4. **Un-preparing a tab.** `prepared` blocks a re-apply, which is right while the tab is
   open, but there is no way to tell the system "I closed that one without submitting, put
   it back in the pool." Today it stays out. The watcher knows when a tab was submitted, so
   the raw material for a smarter rule exists.

---

## 9. Quick reference

```bash
npm install
npx playwright install chromium   # once, for the probes (headless only)
# Filling runs in a *visible* browser (§2.1). It prefers your installed Edge, then Chrome,
# and only falls back to Playwright's bundled Chromium — which on this machine cannot start
# headed at all (`spawn UNKNOWN`; a side-by-side manifest failure that survives a forced
# reinstall). Install Edge or Chrome if neither is present.
cp .env.example .env              # no API key needed; models run locally
npx tsc --noEmit                  # must pass
npm run probe:greenhouse          # refresh data/greenhouse/{category}.json
npm run probe:ashby               # refresh data/ashby/{category}.json
npm run intake -- --resume personal_data/your-resume.pdf   # Phase 2 — build your profile
npm run intake                                             # re-run: only asks what's missing
npm run match -- --top 15                  # §10 — rank both tracks with the local model
npm run apply:once -- --job <posting id>   # Phase 3 — fills one posting, leaves the tab open
npm run apply:once -- --job <id1>,<id2>    # a batch, one tab each. Never submits (§2.1)
npm run create-user -- --email you@example.com   # Phase 6 — provision a user, print a token once
npm run server                                   # start the API server (PORT, default 8787)
```

Corpus for development: `data/{greenhouse,ashby}/{category}.json` — one file per platform
per role category (Phase 8), ~13,000 jobs total across 101 companies, all gitignored.
Regenerate rather than commit them; `src/discovery/corpus.ts` merges whichever of these
exist for scoring/applying (defaulting to the `software_engineering` category only), so
neither probe is required for the other to work.

---

## 10. The local refactor and the two-track board (2026-12-28)

User request, in full: *"whatever llm calls were being made online i want them done locally
instead, you can download whichever local model you think best suits the task at hand. The
key goal is to find relevant roles. The autofill quality is second priority"*, two UI tabs
(dev vs ML/AI) fed by different resumes, India postings rather than US, and a location
preference expressed as tiers rather than a filter.

### 10.1 Why Ollama, and why not the alternatives

The machine: RTX 3080 Ti (12GB VRAM), Ryzen 5 5600X, 64GB RAM, Ollama already installed and
serving, `qwen3:8b` and `embeddinggemma` already pulled. Python exists only under Anaconda,
not on PATH.

- **Ollama (chosen).** The model stays resident between calls, so a sweep pays one cold
  start rather than one per batch — measured ~5s to load against ~0.5s to answer, which
  would otherwise dominate everything. The same server hosts the embedding model. One
  process, no native module to rebuild against a Node version.
- **`node-llama-cpp` in-process.** Rejected: a native module that needs rebuilding, and it
  would put model lifetime inside a CLI process that exits after every run.
- **Python sidecar (`sentence-transformers`, `vllm`).** Rejected: a second runtime and a
  second process to supervise for a project that is otherwise entirely TypeScript.

Both models fit together — `ollama ps` reports 100% GPU at 11.0GB of 12.3GB with qwen3 at
16k context and embeddinggemma at 2k.

### 10.2 Why the matcher does not just ask the model for a score

The Haiku path asked one model call to read both documents and return a number. Re-pointing
that at a local 8B would have been a straight quality regression: a small model is worse at
holistic judgment than a frontier model, and that call *was* the judgment.

So the judgment moved into code. Both sides — resume and posting — are extracted into the
**same feature shape** (`ResumeFeatures` / `JobFeatures`), and the comparison is arithmetic
over those records. This plays to the thing a small local model is reliably good at (pulling
stated facts out of text) and away from the thing it is not. It also makes every score
explainable without a second call asking the model why it said what it said, and makes
re-ranking free: retuning the weights re-scores the whole corpus with no GPU at all, because
only extraction ever touches the model.

Weights: `skillFit 0.40`, `roleFamilyFit 0.25`, `semanticFit 0.20`, `seniorityFit 0.15`.

### 10.3 Two measurements that set the design

**EmbeddingGemma needs its task prefixes.** Separating a matching backend posting from an
unrelated design posting against the dev resume:

| prompting | spread (best − worst) |
|---|---|
| asymmetric search (`task: search result \| query:` / `title: … \| text:`) | **0.395** |
| no prefix | 0.314 |
| symmetric `task: sentence similarity` | 0.247 |

Asymmetric search wins, and is what the code uses. The symmetric prompt — the intuitive
choice, since both sides are descriptions of work — measured *worst* of the three.

**Embeddings alone cannot do this job.** Against the dev resume, a frontend posting scored
0.444 and an ML posting 0.427. A near-tie between the two things the two tracks most need to
keep apart. That is why skill overlap carries twice the weight of the embedding, and why
`taxonomy.ts` exists at all: "React" and "PyTorch" are different strings and always will be,
which is a property the encoder does not have.

### 10.4 Location as a multiplier, never a filter

Tier 1 (Bangalore, Hyderabad) ×1.0; tier 2 (Pune, Gurgaon, Mumbai, Noida) ×0.92; remote
×0.90; unstated ×0.85; anywhere else ×0.70.

The floor is deliberately high: a 95-fit role in an unlisted city must still outrank a 65-fit
role in a first-choice one. A filter could not express "prefer, but do not exclude". Unstated location scores *above* the floor on purpose: a posting that omitted
a city is not evidence of a bad city, and the country filter has already run.

### 10.5 Bugs this refactor produced, and what they teach

- **Unbounded arrays in a JSON-Schema grammar make a model loop.** Every extraction ran to
  its token cap and died on `Unterminated string in JSON`. The grammar always permits one
  more array element, so an uncertain model keeps emitting them. Every extraction array is
  now bounded with `.max()`, which reaches llama.cpp as `maxItems`. Truncation is now also
  reported *as* truncation — the raw JSON error named neither the cause nor the fix.
- **"Core vs secondary skill" is a prompt-sensitive judgment with real scoring weight.** The
  first split put several technologies in *secondary* — each scoring at 0.6 instead of
  1.0 — despite each appearing in a work bullet, because they also appear in the skills
  list at the bottom. Fixed by saying so explicitly in the prompt.
- **A hand-written taxonomy can be confidently wrong.** `transformers` listed `lstm` and
  `rnn` as aliases, so a resume whose only sequence work is an LSTM canonicalised to "transformers"
  and would have matched against attention-architecture roles.
  Split into `transformers` and `sequence models`. This is the exact failure the taxonomy's
  own doc comment warns about, found in the first live run.

### 10.6 What the local swap cost

One capability, honestly: `parseResume` used to hand the PDF to Claude as a base64
`document` block and let a multimodal model read the layout. Qwen3 is text-only, so PDFs now
go through `matching/pdf.ts` (pdfjs, line reconstruction from glyph positions). Exotic
layouts will read worse, and a scanned resume now fails loudly rather than silently yielding
an empty profile — which is the right failure, but it is a new one.

Autofill composition drops from Sonnet to an 8B. That is accepted: the user ranked autofill
second explicitly, and every composed answer is reviewed before submission, because nothing
in this project ever clicks submit (§2.1).

Every failure path kept the side it already took — an unresolved choice field abstains
rather than guessing (§2.2), an unclassifiable question defaults to `company_specific` so it
is never wrongly reused, an unparseable intake reply re-asks.

### 10.7 India supply is the real constraint

Of a 5,990-posting corpus, **178** passed the India location and role pre-filters. The
ceiling here is not the matcher, it is how many India postings the registry can reach.

A discovery pass over 137 India-focused companies found 22 live boards. 20 were
added on job counts alone; 4 came back out once their postings were read (`slice` and
`scaler` were different companies, Whatfix and Cars24 vestigial), leaving 16. The other 115 answered on none of the five supported ATSes under the slugs tried.
Which ATS they do use was **not checked**; Darwinbox, Keka and Zoho Recruit are plausible
guesses, not findings. Identify the actual ATS behind the largest misses before building
any new adapter.

### 10.8 What the first full sweep got wrong (2026-12-28)

The first sweep over the enlarged corpus ranked a **Technical Services Engineer at 86** and
a **Senior Security Vulnerability Engineer at 88** on the dev board. Both are wrong, and
the three causes are worth keeping on record because none was visible from the code alone.

**1. Coverage of a thin posting is not evidence.** Both earned `skills 100` by matching a
*single* extracted requirement — "sql"; "python, rest api". Skill fit is coverage of what
the posting asks for, so one-for-one is 1.0. The posting simply stated almost nothing
checkable, and the component carrying the heaviest weight (0.40) read that as a perfect
match. The embedding, which reads the whole description, scored them 38–52 and lost 0.20
to 0.40.

Coverage is now shrunk toward the 0.5 abstain value by how much there is to measure,
reaching face value at five stated requirements. A real engineering posting names at least
five technologies, so genuine postings are untouched; only uninformative ones move, and
"we cannot tell" now lands mid-board instead of at the top.

**2. A missing category becomes a wrong category.** `ROLE_FAMILIES` had no `security` and
no `support_escalation`, so the extractor filed both postings under `backend` — which has
a 1.0 affinity for the dev track. The single largest contributor to both scores was a
taxonomy gap, not a judgment. A constrained enum does not let the model answer "none of
these"; it forces a wrong answer, and the wrong answer is confident. **Any constrained
classification needs an escape hatch or the full set of real categories.**

Security now sits at 0.45 for dev (adjacent work, not target work) and support at 0.2. The
prompt also now separates a role that resolves tickets from a forward-deployed engineer who
writes the integration — the latter is real engineering and must not be demoted with it.

**3. A prompt fix must invalidate its own cache.** Caught by reading the code before the
re-sweep, not by a failed run: `job_features` was keyed on the model alone, so cached rows
would have kept the `backend` label from the old prompt and cause 2 would have looked
unfixed. (Cause 1 is scoring-only and never depended on the cache.) Cached features are now
keyed on `EXTRACTOR_VERSION` alongside the model, folded into the existing column so no
migration was needed. **Bump it with any prompt or schema change.**

Result, same corpus, same weights: the dev board is now Okta fullstack, Squarepoint data
pipelines, MongoDB, HackerRank backend, Rubrik systems; the ML/AI board is MongoDB FDE,
Rubrik agentic systems, Twilio ML. No support or security role survives in either top ten.

### 10.9 Curation is not ranking

Two problems that correct ranking cannot fix, both handled in the UI so the stored scores
stay honest and the user can switch either off:

- **One employer owning the board.** An early sweep returned 24 rows of which 20 were one
  company. True ranking, useless board — the user cannot spread their applications by
  scrolling past twenty rows of one employer. Display is capped at three per company.
- **Repeat requisitions.** Rubrik had eight live reqs with one title, seven in Bangalore.
  Eight real reqs, one opportunity. Collapsed on company plus normalised title (never
  description text, so distinct roles are never merged), keeping the best-scoring req and
  counting the rest.

Supply after the India pass: corpus 5,990 → **7,901**, postings past the India pre-filters
178 → **449**. Enabling `remoteOk` for the India profile took it from 178 to 262 on an unchanged corpus
(the user said remote was negotiable). Re-fetching Greenhouse and Ashby with the newly
discovered companies added took it from 262 to 449; the share due to new companies versus
fresher listings on existing boards was not separated. The Workday, Lever and
SmartRecruiters re-fetch had **not** landed when these numbers were taken.
