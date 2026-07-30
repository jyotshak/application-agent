# Application Agent

Job application agent. Discovers postings from public ATS APIs, scores them against a
profile, and **fills** each one into a tab in your browser — so that applying takes one
action instead of fifty forms.

It never clicks submit. You review each filled tab, add anything you want (the optional
cover letter for the role you actually care about), and send the ones you want to send.
That's a structural rule, not a default — see `docs/MVP.md` §2.1 for the two failures that
produced it.

**→ [`docs/MVP.md`](docs/MVP.md) is the source of truth.** Read it before changing anything.
It records which architectures were rejected and why, so they don't get re-litigated.

**→ [`docs/APP.md`](docs/APP.md)** is the original screen/flow draft for the Phase 7 app,
written early on purpose — designing the UI surfaces gaps in what intake asks before Phase 3
needs the answer. `docs/MVP.md` §5 Phase 7 has what actually got built and where it diverged
from this draft; §9.1 has why that app (`mobile/`) was later retired in favor of `web/`.

MIT licensed — see [`LICENSE`](LICENSE).

## Quick start

This runs on your own machine, applying with your own profile — there's no hosted version.

1. `npm install && npx playwright install chromium`
2. `cp .env.example .env` — add your `ANTHROPIC_API_KEY` ([console.anthropic.com](https://console.anthropic.com); a Claude Pro/Max subscription does **not** include API access)
3. `npm run probe:greenhouse && npm run probe:ashby` — fetches the current job corpus into `data/` (a few minutes; ~13,000 postings)
4. `npm run create-user -- --email you@example.com` — prints a bearer token **once**; save it, it can't be recovered
5. `npm run server` — starts the API on `:8787`; leave it running
6. In another terminal: `cd web && npm install && cp .env.example .env && npm run dev` — opens `:5173`
7. Open `http://localhost:5173`, paste your token, upload your resume, answer the onboarding questions
8. **Candidates** tab → "Fetch & score candidates" → pick some → **Apply** — each opens a filled-in tab in your browser. You review it and click Submit yourself; nothing here ever does that for you.

Running a second profile (e.g. applying from two countries) is another `create-user` call
with a different `--id`, and a different token pasted into the client — see `docs/MVP.md`
§9.2.

Everything below goes deeper into why it's built this way.

## Status

| Phase | State |
|---|---|
| 0 — Validate submission from a server IP | ⚠️ half done — residential 3/3 clear, **VPS run still blocking** |
| 1 — Greenhouse discovery | ✅ 2,741 live postings, 12 companies |
| 2 — Profile intake + answer bank | ✅ conversational CLI intake, resume parsing, SQLite store |
| 3 — Apply loop | ✅ two real live submissions, receipts + escalations + idempotency + free-text tiering |
| 4 — Relevance scoring | ✅ pre-filter + cached Haiku scoring + soft company feedback |
| 5 — Second ATS adapter | ✅ Ashby (Notion/Linear/Ramp/OpenAI/Vanta/Benchling), 1,167 postings |
| 6 — API server | ✅ REST + SSE (Hono), bearer-token auth |
| 7 — Expo app | ✅ built, verified on web — retired 2026-07-29 in favor of `web/` (§9.1) |

## Setup, in more depth

```bash
npm install
npx playwright install chromium
cp .env.example .env     # add ANTHROPIC_API_KEY
npx tsc --noEmit         # must pass before every commit
npm run probe:greenhouse # writes data/greenhouse/{category}.json
npm run probe:ashby      # writes data/ashby/{category}.json
```

**Running this on your own machine** (the Quick Start above, and the normal case): the
datacenter-IP concern below doesn't apply to you — your home connection isn't one.

**Only if you're deploying this to a rented server instead** (a VPS, a cloud box): ATS
platforms sit behind Cloudflare, and headless browsers from datacenter IP ranges get
challenged or silently dropped more often than residential ones. `npm run probe:submit
-- --label local` (dry run, never submits) followed by the same command with `--label vps`
run *on that server*, then diffing the two reports, tells you whether it's viable before you
build anything real on top — see `docs/MVP.md` Phase 0.

```bash
npm run intake -- --resume personal_data/your-resume.pdf   # build your profile + answer bank
npm run intake                                             # re-run; only asks what's missing
npm run score -- --limit 15                                # find candidates worth applying to
npm run apply:once -- --job <id>                           # fill one posting, leave the tab open
npm run apply:once -- --job <id1>,<id2>                    # a batch, one tab each
```

`score` pre-filters the corpus (free) then spends one Haiku call per new candidate
(cached forever after) — `--limit` caps how many new candidates get scored per run so a
first pass doesn't score a few hundred postings unprompted.

`apply:once` uses your real profile against real postings. It opens one visible browser
window, fills a tab per posting, and stops — nothing is submitted, and there's no flag that
changes that. Fields it can't answer truthfully are left blank and listed for you rather
than guessed at. Screenshot and report land in `personal_data/apply-once/` (gitignored —
real PII).

The window is your installed Edge, then Chrome, then Playwright's bundled Chromium as a
last resort — that last one can't start visibly on some Windows machines (`spawn UNKNOWN`,
a side-by-side manifest failure a forced reinstall doesn't fix).

```bash
npm run create-user -- --email you@example.com   # provision a user, prints a bearer token once
npm run server                                    # REST + SSE API server (PORT, default 8787)
```

The API server is the same Phase 1-5 logic behind HTTP — no self-serve signup, so
provision each user (yourself, then a friend) with `create-user` and save the printed
token; it's never shown again. `Authorization: Bearer <token>` on every request.

`POST /apply` fills tabs in a browser window on the **server's** desktop, so run the server
on the machine you're sitting at. No quota — Settings' Smart Autofill toggle is the actual
cost control: off, and anything that would need a model call is left for you instead.

```bash
cd web && npm install
cp .env.example .env   # VITE_API_URL — point at a running API server, default localhost:8787
npm run dev             # http://localhost:5173
```

`web/` is a separate Vite project (own `package.json`, not an npm workspace). Paste a token
from `create-user` into the token field; first-time sign-in lands on onboarding, everything
else is a plain tab bar. Replaced the Phase 7 Expo app (§9.1 of `docs/MVP.md`) — a phone was
always the wrong shape for a tool where you review filled tabs on the same machine as the
browser they open in.

## Two rules worth repeating here

**The agent never submits.** Applications are irreversible and each role can only be applied
to once. An auto-submitted application that merely clears the required fields permanently
spends the one shot at that role — so filling is automated and sending is yours. See
`docs/MVP.md` §2.1.

**Never invent a factual answer.** Years of experience, work authorization, sponsorship,
degrees, salary — these come from what the user actually said, or they go to the escalation
queue. See `docs/MVP.md` §2.2.

## Layout

```
src/discovery/   ATS adapters (Greenhouse, Ashby); everything normalizes to the `Job` type
src/apply/       form introspection + filling, choice-field and free-text resolution
src/profile/     profile/answer-bank/receipt/escalation/score schema, SQLite store, intake
src/relevance/   pre-filter + cached LLM scoring against the job corpus
src/registry/    company → ATS slug registry (curated, probed — never guessed)
src/server/      REST + SSE API (Hono) — auth, routes; a thin HTTP surface over the above
src/scripts/     probes, CLI tools, the API server entrypoint, user provisioning
web/             the active client (React + Vite) — separate project, own package.json
docs/MVP.md      architecture, cost model, phase plan, open questions
docs/APP.md      Phase 7 app screens/flows (original draft — see MVP.md §5 for as-built)
data/            gitignored: regenerable corpus (per-platform + merged), probe reports, receipts
personal_data/   gitignored: the real profile/answer-bank database (app.db), shared by all
                 profiles — every row carries a user_id
personal_data/profiles/<id>/   one directory per profile: its resume, its prepared-application
                 screenshots and reports, its last scoring run. See src/profile/paths.ts.
```

Nothing anywhere in this repo submits a form. There is deliberately no function that clicks a
submit control, so the guarantee holds by construction rather than by a flag someone could
flip. `src/apply/confirm.ts` only ever *watches* for a submission you performed.
