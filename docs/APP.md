# Expo App Design — Phase 7 (drafted early, built last)

**Status:** draft, under active discussion. Nothing here is implemented — Phase 7 is still
last per `docs/MVP.md` §5. This doc exists because walking through screens and flows is an
effective way to find gaps in what intake asks *before* Phase 3 needs the answer, not because
the app is being built early. The salary/relocation/clearance/notice-period slots added to
`src/profile/intake.ts` came directly out of this exercise — see the note at the bottom.

Every screen below must justify itself against `MVP.md` §1's rule: if it isn't upload / go /
results / escalations, it probably doesn't belong. Feedback signals adjust relevance; they
never hard-delete an option.

---

## 1. Onboarding / sign-in

MVP reality: no real auth exists until Phase 6 (API server). For "me, then a couple of
friends," the honest options are an invite-code gate or a hardcoded email allowlist — both are
placeholders for real auth, not a design decision worth over-thinking yet.

**Data needed:** email (doubles as the default for `profile.email`), invite code if gated.

**Open question:** invite-code vs. allowlist for the pre-Phase-6 period — low stakes either
way since it's throwaway once Phase 6 lands.

## 2. Resume upload + conversational intake

This screen *is* `runIntake` (`src/profile/intake.ts`) with a chat UI instead of a terminal.
Same slots, same rails: the app renders each slot's static question as a chat bubble, the user
types a reply, the same Haiku extraction call turns it into a typed value. No new backend
logic — this screen is a rendering layer over what Phase 2 already built.

**Data needed:** the resume file, then whatever slots aren't already filled from it:
first/last name, email, phone, location, links, work authorization + sponsorship, years of
experience, salary expectation, relocation, security clearance, notice period, job
preferences, optional EEO — then the answer-bank seed questions (motivation, accomplishment,
constraints).

**UI note:** pre-filled-from-resume fields should be shown as a confirmation card ("Here's
what we found — anything wrong?") rather than asked again, matching what `intake.ts` already
does by skipping slots the resume filled.

## 3. Home / dashboard ("press go")

One dominant action. Below it: a quota indicator ("12 of 30 applications left this month")
and, once running, live progress via SSE ("Applied to 4 of ~15 candidates so far"). No
secondary navigation competing with the single action — this is the screen the whole product
thesis (§1) is optimizing for.

**Data needed:** none new. Reads profile completeness + quota from the API server (Phase 6).

## 4. Results list

Per application: company, title, status (`submitted` / `dry_run` / `escalated` / `failed` /
`skipped` — the exact enum from §6.4's receipts), timestamp, a link to the receipt/screenshot.

Feedback controls: thumbs down ("not like this") / thumbs up ("more like this"), scoped to
the company and to whatever tags Phase 4 attaches to a posting. Adjusts relevance weights.
**Never removes a company or role type outright** — §1 is explicit that this is a soft signal.

**Data needed:** feedback signal only. No new profile fields — this writes to relevance
weights (Phase 4), not to the profile.

## 5. Escalation queue

Batch, not a drip (§6.3) — "3 questions need your input before these can go out," not a modal
interrupting some other flow. Each item shows the literal ATS question, which company/posting
it came from, a free-text answer box, and a "save this as a standard answer" checkbox that
folds the answer into the answer bank keyed on the exact question text, so the same literal
question never escalates twice (`normalizeQuestion` in `schema.ts` is what makes that matching
work).

**Data needed:** whatever the specific unanswered question is. This is the in-app version of
"ask me here as things come up" — during MVP development, before this screen exists, that role
is played by this chat conversation instead (see §7 below).

## 6. Settings

Edit profile fields, re-run intake for something that changed, swap resume, manage individual
answer-bank entries (edit or delete one), quota/plan info, pause automation.

**Data needed:** none new — this is CRUD over Phase 2's existing store.

---

## Minimal-UI check

Six screens: sign-in, intake, dashboard, results, escalations, settings. Nothing else. No
resume builder, no analytics, no tracker-as-CRM — §6.4 already ruled a Teal-style tracker out
by name, and none of these screens reintroduce it.

## Open questions

- **Auth mechanism** for the pre-Phase-6 period (invite code vs. allowlist) — low stakes.
- **Visual style / branding** — not started.
- **Push notifications** for "results ready" / "escalations waiting" — plausible, not decided.
- **Offline / poor-connectivity behavior** for the dashboard's SSE progress feed — not
  addressed yet; probably degrades to polling, not blocking.

---

## Where this fed back into Phase 2

Walking through the intake screen against §2.2's full list of factual gates surfaced four
fields with no slot: **salary expectation, willingness to relocate, security clearance, and
notice period.** All four now exist in `ProfileSchema` and have dedicated slots in
`buildSlots()` (`src/profile/intake.ts`) — added as separate slots rather than folded into
one combined question, since mixing three unrelated facts into one freeform answer makes
structured extraction meaningfully less reliable than one fact per slot.

Not added: a dedicated `certifications` field. Certifications are currently folded into
`education`/`workHistory` free text — revisit only if Phase 3 shows ATS forms asking for them
as a distinct structured field often enough to matter.
