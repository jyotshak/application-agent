/**
 * Company → ATS registry.
 *
 * This is the asset worth building. Job boards spend their effort on autofill, auth,
 * and UI; we only need to know where each company's postings actually live. Once a
 * company is mapped here, its openings arrive as structured JSON with no scraping and
 * no bot detection.
 *
 * Curated, not crawled. Search APIs (Brave/Exa/Serper) are for FINDING candidates to
 * add to this file — they are never in the per-user request path. See docs/MVP.md.
 *
 * Slugs are unverified until `npm run probe:greenhouse` / `npm run probe:ashby` confirms
 * them; a 404 means the company renamed its board or moved ATS. Treat that output as the
 * source of truth, not this list.
 */

import type { RegistryEntry } from '../discovery/types.ts';

/**
 * Verified against live boards on 2026-07-26 via `npm run probe:greenhouse`.
 *
 * `bigCo` is a manual, subjective judgment call (MVP.md §6.5 explicitly chose this over
 * a computed metric) — "widely recognized enough that a free-text answer plausibly gets
 * real scrutiny," not a size or revenue threshold. Reasonable people would draw this
 * line differently; that's fine, it only affects the free-text hold-for-review tiering.
 */
export const SEED_REGISTRY: RegistryEntry[] = [
  { companyName: 'Anthropic', platform: 'greenhouse', slug: 'anthropic', tags: ['ai'], bigCo: true },
  { companyName: 'Figma', platform: 'greenhouse', slug: 'figma', tags: ['design'], bigCo: true },
  { companyName: 'Databricks', platform: 'greenhouse', slug: 'databricks', tags: ['data'], bigCo: true },
  { companyName: 'Discord', platform: 'greenhouse', slug: 'discord', tags: ['consumer'], bigCo: true },
  { companyName: 'Robinhood', platform: 'greenhouse', slug: 'robinhood', tags: ['fintech'], bigCo: true },
  { companyName: 'Airtable', platform: 'greenhouse', slug: 'airtable', tags: ['saas'], bigCo: false },
  { companyName: 'Reddit', platform: 'greenhouse', slug: 'reddit', tags: ['consumer'], bigCo: true },
  { companyName: 'Coinbase', platform: 'greenhouse', slug: 'coinbase', tags: ['fintech'], bigCo: true },
  { companyName: 'Instacart', platform: 'greenhouse', slug: 'instacart', tags: ['consumer'], bigCo: true },
  { companyName: 'Cloudflare', platform: 'greenhouse', slug: 'cloudflare', tags: ['infra'], bigCo: true },
  { companyName: 'Samsara', platform: 'greenhouse', slug: 'samsara', tags: ['iot'], bigCo: false },
  { companyName: 'Gusto', platform: 'greenhouse', slug: 'gusto', tags: ['hr-tech'], bigCo: false },
  { companyName: 'Stripe', platform: 'greenhouse', slug: 'stripe', tags: ['fintech'], bigCo: true },
  { companyName: 'Scale AI', platform: 'greenhouse', slug: 'scaleai', tags: ['ai'], bigCo: false },
  // Slug is not the company name — a reminder that slugs must be probed, not guessed.
  { companyName: 'DoorDash', platform: 'greenhouse', slug: 'doordashusa', tags: ['consumer'], bigCo: true },

  // --- Added 2026-07-28: registry expansion, user request ("increase our job list size
  // by as much as possible... smaller companies too"). Each slug below was verified live
  // (a real 200 response with jobs) via a batch probe against Greenhouse's public board
  // API before being added here — same "curated, not crawled" rule as the rest of this
  // file, just done in bulk rather than one at a time.
  { companyName: 'Affirm', platform: 'greenhouse', slug: 'affirm', tags: ['fintech'], bigCo: true },
  { companyName: 'Airbnb', platform: 'greenhouse', slug: 'airbnb', tags: ['consumer', 'travel'], bigCo: true },
  { companyName: 'Amplitude', platform: 'greenhouse', slug: 'amplitude', tags: ['analytics', 'saas'], bigCo: false },
  { companyName: 'Asana', platform: 'greenhouse', slug: 'asana', tags: ['saas', 'productivity'], bigCo: true },
  { companyName: 'Box', platform: 'greenhouse', slug: 'boxinc', tags: ['saas', 'storage'], bigCo: true },
  { companyName: 'Brex', platform: 'greenhouse', slug: 'brex', tags: ['fintech'], bigCo: true },
  { companyName: 'Calendly', platform: 'greenhouse', slug: 'calendly', tags: ['saas'], bigCo: false },
  { companyName: 'Carta', platform: 'greenhouse', slug: 'carta', tags: ['fintech'], bigCo: false },
  { companyName: 'Chime', platform: 'greenhouse', slug: 'chime', tags: ['fintech'], bigCo: true },
  { companyName: 'CircleCI', platform: 'greenhouse', slug: 'circleci', tags: ['dev-tools'], bigCo: false },
  { companyName: 'Datadog', platform: 'greenhouse', slug: 'datadog', tags: ['infra', 'observability'], bigCo: true },
  { companyName: 'Dropbox', platform: 'greenhouse', slug: 'dropbox', tags: ['saas', 'storage'], bigCo: true },
  { companyName: 'Duolingo', platform: 'greenhouse', slug: 'duolingo', tags: ['consumer', 'edtech'], bigCo: true },
  { companyName: 'Elastic', platform: 'greenhouse', slug: 'elastic', tags: ['infra', 'search'], bigCo: true },
  { companyName: 'Faire', platform: 'greenhouse', slug: 'faire', tags: ['marketplace'], bigCo: false },
  { companyName: 'Flexport', platform: 'greenhouse', slug: 'flexport', tags: ['logistics'], bigCo: false },
  { companyName: 'Glean', platform: 'greenhouse', slug: 'gleanwork', tags: ['ai', 'enterprise-search'], bigCo: false },
  { companyName: 'Grafana Labs', platform: 'greenhouse', slug: 'grafanalabs', tags: ['infra', 'observability'], bigCo: false },
  { companyName: 'Highnote', platform: 'greenhouse', slug: 'highnote', tags: ['fintech'], bigCo: false },
  { companyName: 'Hightouch', platform: 'greenhouse', slug: 'hightouch', tags: ['data', 'saas'], bigCo: false },
  { companyName: 'Honeycomb', platform: 'greenhouse', slug: 'honeycomb', tags: ['observability'], bigCo: false },
  { companyName: 'Intercom', platform: 'greenhouse', slug: 'intercom', tags: ['saas', 'support'], bigCo: true },
  { companyName: 'Justworks', platform: 'greenhouse', slug: 'justworks', tags: ['hr-tech'], bigCo: false },
  { companyName: 'LaunchDarkly', platform: 'greenhouse', slug: 'launchdarkly', tags: ['dev-tools'], bigCo: false },
  { companyName: 'Lyft', platform: 'greenhouse', slug: 'lyft', tags: ['consumer', 'rideshare'], bigCo: true },
  { companyName: 'Mercury', platform: 'greenhouse', slug: 'mercury', tags: ['fintech'], bigCo: false },
  { companyName: 'Mixpanel', platform: 'greenhouse', slug: 'mixpanel', tags: ['analytics'], bigCo: false },
  { companyName: 'MongoDB', platform: 'greenhouse', slug: 'mongodb', tags: ['infra', 'database'], bigCo: true },
  { companyName: 'Motive', platform: 'greenhouse', slug: 'motive', tags: ['fleet', 'iot'], bigCo: false },
  { companyName: 'Netlify', platform: 'greenhouse', slug: 'netlify', tags: ['dev-tools'], bigCo: false },
  { companyName: 'New Relic', platform: 'greenhouse', slug: 'newrelic', tags: ['observability'], bigCo: true },
  { companyName: 'Okta', platform: 'greenhouse', slug: 'okta', tags: ['security', 'identity'], bigCo: true },
  { companyName: 'PagerDuty', platform: 'greenhouse', slug: 'pagerduty', tags: ['devops', 'incident-management'], bigCo: true },
  { companyName: 'Peloton', platform: 'greenhouse', slug: 'peloton', tags: ['consumer', 'fitness'], bigCo: true },
  { companyName: 'Pinterest', platform: 'greenhouse', slug: 'pinterest', tags: ['consumer', 'social'], bigCo: true },
  { companyName: 'PlanetScale', platform: 'greenhouse', slug: 'planetscale', tags: ['infra', 'database'], bigCo: false },
  { companyName: 'Postman', platform: 'greenhouse', slug: 'postman', tags: ['dev-tools', 'api'], bigCo: true },
  { companyName: 'Remote', platform: 'greenhouse', slug: 'remotecom', tags: ['hr-tech'], bigCo: false },
  { companyName: 'Roblox', platform: 'greenhouse', slug: 'roblox', tags: ['consumer', 'gaming'], bigCo: true },
  { companyName: 'Smartsheet', platform: 'greenhouse', slug: 'smartsheet', tags: ['saas', 'productivity'], bigCo: false },
  { companyName: 'Squarespace', platform: 'greenhouse', slug: 'squarespace', tags: ['saas', 'website-builder'], bigCo: true },
  { companyName: 'Temporal', platform: 'greenhouse', slug: 'temporaltechnologies', tags: ['infra', 'dev-tools'], bigCo: false },
  { companyName: 'Toast', platform: 'greenhouse', slug: 'toast', tags: ['fintech', 'restaurant-tech'], bigCo: true },
  { companyName: 'Together AI', platform: 'greenhouse', slug: 'togetherai', tags: ['ai', 'infra'], bigCo: false },
  { companyName: 'Twilio', platform: 'greenhouse', slug: 'twilio', tags: ['infra', 'communications'], bigCo: true },
  { companyName: 'Vercel', platform: 'greenhouse', slug: 'vercel', tags: ['dev-tools'], bigCo: false },
  { companyName: 'Verkada', platform: 'greenhouse', slug: 'verkada', tags: ['security', 'hardware'], bigCo: false },
  { companyName: 'Warp', platform: 'greenhouse', slug: 'warp', tags: ['dev-tools'], bigCo: false },
  { companyName: 'Watershed', platform: 'greenhouse', slug: 'watershed', tags: ['climate', 'saas'], bigCo: false },
  { companyName: 'Webflow', platform: 'greenhouse', slug: 'webflow', tags: ['saas', 'website-builder'], bigCo: false },

  // --- Added 2026-07-31, found while investigating why no big-tech postings appear at all
  // (MVP.md §9.9). Both were simply never in the registry despite being on Greenhouse under
  // their obvious slug — verified live during that probe (LinkedIn 53, Block 214).
  { companyName: 'LinkedIn', platform: 'greenhouse', slug: 'linkedin', tags: ['consumer', 'social'], bigCo: true },
  { companyName: 'Block', platform: 'greenhouse', slug: 'block', tags: ['fintech'], bigCo: true },

  // --- Added 2026-08-01, user request ("i want to add top 100 tech companies"). Found by
  // `npm run find:ats` against tools/ats-discovery/candidates.txt, then hand-reviewed —
  // see §9.13 and the rejection list at the bottom of this file. Every slug here printed a
  // live posting count; the ones that printed zero, one, or somebody else's company are
  // recorded as rejected rather than added.
  { companyName: 'Abnormal Security', platform: 'greenhouse', slug: 'abnormalsecurity', tags: ['security'], bigCo: true },
  { companyName: 'Adyen', platform: 'greenhouse', slug: 'adyen', tags: ['fintech'], bigCo: true },
  { companyName: 'Betterment', platform: 'greenhouse', slug: 'betterment', tags: ['fintech'], bigCo: false },
  { companyName: 'Bungie', platform: 'greenhouse', slug: 'bungie', tags: ['gaming', 'consumer'], bigCo: true },
  { companyName: 'Canonical', platform: 'greenhouse', slug: 'canonical', tags: ['infra', 'open-source'], bigCo: true },
  { companyName: 'Druva', platform: 'greenhouse', slug: 'druva', tags: ['india', 'infra'], bigCo: false },
  { companyName: 'Epic Games', platform: 'greenhouse', slug: 'epicgames', tags: ['gaming', 'consumer'], bigCo: true },
  { companyName: 'Fastly', platform: 'greenhouse', slug: 'fastly', tags: ['infra', 'cdn'], bigCo: true },
  { companyName: 'Figure AI', platform: 'greenhouse', slug: 'figureai', tags: ['ai', 'robotics'], bigCo: false },
  { companyName: 'GitLab', platform: 'greenhouse', slug: 'gitlab', tags: ['dev-tools'], bigCo: true },
  { companyName: 'Groww', platform: 'greenhouse', slug: 'groww', tags: ['india', 'fintech'], bigCo: false },
  { companyName: 'InMobi', platform: 'greenhouse', slug: 'inmobi', tags: ['india', 'adtech'], bigCo: false },
  { companyName: 'Jane Street', platform: 'greenhouse', slug: 'janestreet', tags: ['quant', 'finance'], bigCo: true },
  { companyName: 'JFrog', platform: 'greenhouse', slug: 'jfrog', tags: ['dev-tools'], bigCo: false },
  { companyName: 'Jump Trading', platform: 'greenhouse', slug: 'jumptrading', tags: ['quant', 'finance'], bigCo: true },
  { companyName: 'Lightmatter', platform: 'greenhouse', slug: 'lightmatter', tags: ['ai', 'hardware'], bigCo: false },
  { companyName: 'Marqeta', platform: 'greenhouse', slug: 'marqeta', tags: ['fintech'], bigCo: false },
  { companyName: 'Netskope', platform: 'greenhouse', slug: 'netskope', tags: ['security'], bigCo: true },
  { companyName: 'Nuro', platform: 'greenhouse', slug: 'nuro', tags: ['ai', 'autonomous'], bigCo: false },
  { companyName: 'PhonePe', platform: 'greenhouse', slug: 'phonepe', tags: ['india', 'fintech'], bigCo: true },
  { companyName: 'Pure Storage', platform: 'greenhouse', slug: 'purestorage', tags: ['infra', 'storage'], bigCo: true },
  { companyName: 'Riot Games', platform: 'greenhouse', slug: 'riotgames', tags: ['gaming', 'consumer'], bigCo: true },
  { companyName: 'Rockstar Games', platform: 'greenhouse', slug: 'rockstargames', tags: ['gaming', 'consumer'], bigCo: true },
  { companyName: 'SambaNova Systems', platform: 'greenhouse', slug: 'sambanovasystems', tags: ['ai', 'hardware'], bigCo: false },
  { companyName: 'Skyscanner', platform: 'greenhouse', slug: 'skyscanner', tags: ['consumer', 'travel'], bigCo: true },
  { companyName: 'SoFi', platform: 'greenhouse', slug: 'sofi', tags: ['fintech'], bigCo: true },
  { companyName: 'SolarWinds', platform: 'greenhouse', slug: 'solarwinds', tags: ['infra', 'observability'], bigCo: true },
  { companyName: 'Squarepoint Capital', platform: 'greenhouse', slug: 'squarepointcapital', tags: ['quant', 'finance'], bigCo: false },
  { companyName: 'Stability AI', platform: 'greenhouse', slug: 'stabilityai', tags: ['ai'], bigCo: false },
  { companyName: 'Tenable', platform: 'greenhouse', slug: 'tenableinc', tags: ['security'], bigCo: true },
  { companyName: 'Thoughtworks', platform: 'greenhouse', slug: 'thoughtworks', tags: ['it-services'], bigCo: true },
  { companyName: 'TripAdvisor', platform: 'greenhouse', slug: 'tripadvisor', tags: ['consumer', 'travel'], bigCo: true },
  { companyName: 'Waymo', platform: 'greenhouse', slug: 'waymo', tags: ['ai', 'autonomous'], bigCo: true },
  // `wizinc`, not `wiz` — verified by reading the board (Tel Aviv, "AI Security Researcher").
  { companyName: 'Wiz', platform: 'greenhouse', slug: 'wizinc', tags: ['security'], bigCo: true },
  { companyName: 'xAI', platform: 'greenhouse', slug: 'xai', tags: ['ai'], bigCo: true },
  { companyName: 'Zscaler', platform: 'greenhouse', slug: 'zscaler', tags: ['security'], bigCo: true },
  { companyName: 'Zynga', platform: 'greenhouse', slug: 'zyngacareers', tags: ['gaming', 'consumer'], bigCo: true },

  // India discovery pass, 2026-12-28 — slugs confirmed live with a real job count.
  { companyName: 'Rubrik', platform: 'greenhouse', slug: 'rubrik', tags: ['india', 'infra', 'security'], bigCo: true },
  { companyName: 'Harness', platform: 'greenhouse', slug: 'harnessinc', tags: ['india', 'dev-tools'], bigCo: false },
  { companyName: 'Zenoti', platform: 'greenhouse', slug: 'zenoti', tags: ['india', 'saas'], bigCo: false },
  { companyName: 'HackerRank', platform: 'greenhouse', slug: 'hackerrank', tags: ['india', 'dev-tools'], bigCo: false },
  { companyName: 'Agoda', platform: 'greenhouse', slug: 'agoda', tags: ['india', 'consumer', 'travel'], bigCo: true },
  { companyName: 'Observe.AI', platform: 'greenhouse', slug: 'observeai', tags: ['india', 'ai'], bigCo: false },
  { companyName: 'Tower Research Capital', platform: 'greenhouse', slug: 'towerresearchcapital', tags: ['india', 'trading'], bigCo: false },
  { companyName: 'Graviton Research Capital', platform: 'greenhouse', slug: 'gravitonresearchcapital', tags: ['india', 'trading'], bigCo: false },
  { companyName: 'Da Vinci Derivatives', platform: 'greenhouse', slug: 'davinciderivatives', tags: ['trading'], bigCo: false },
];

/**
 * Verified against live boards on 2026-07-27 via `npm run probe:ashby`.
 *
 * The original six were confirmed NOT to be on Greenhouse (see below) — Phase 5's whole
 * premise was that Greenhouse-only leaves real gaps, and all six landed on Ashby instead.
 * The 2026-07-28 expansion below wasn't screened against Greenhouse the same way — these
 * were found directly via a batch probe against Ashby's board API, verified live the same
 * "curated, not crawled" way, without first checking whether each also exists elsewhere.
 */
export const ASHBY_REGISTRY: RegistryEntry[] = [
  { companyName: 'Notion', platform: 'ashby', slug: 'notion', tags: ['saas'], bigCo: true },
  { companyName: 'Linear', platform: 'ashby', slug: 'linear', tags: ['dev-tools'], bigCo: true },
  { companyName: 'Ramp', platform: 'ashby', slug: 'ramp', tags: ['fintech'], bigCo: true },
  { companyName: 'OpenAI', platform: 'ashby', slug: 'openai', tags: ['ai'], bigCo: true },
  { companyName: 'Vanta', platform: 'ashby', slug: 'vanta', tags: ['security'], bigCo: false },
  { companyName: 'Benchling', platform: 'ashby', slug: 'benchling', tags: ['biotech'], bigCo: false },

  // --- Added 2026-07-28: registry expansion, same batch-probe process as the Greenhouse
  // additions above — see that comment.
  { companyName: '1Password', platform: 'ashby', slug: '1password', tags: ['security'], bigCo: true },
  { companyName: 'Anysphere', platform: 'ashby', slug: 'cursor', tags: ['ai', 'dev-tools'], bigCo: false },
  { companyName: 'Attio', platform: 'ashby', slug: 'attio', tags: ['saas', 'crm'], bigCo: false },
  { companyName: 'Baseten', platform: 'ashby', slug: 'baseten', tags: ['ai', 'infra'], bigCo: false },
  { companyName: 'Character.AI', platform: 'ashby', slug: 'character', tags: ['ai', 'consumer'], bigCo: false },
  { companyName: 'ClickUp', platform: 'ashby', slug: 'clickup', tags: ['saas', 'productivity'], bigCo: false },
  { companyName: 'Cognition', platform: 'ashby', slug: 'cognition', tags: ['ai'], bigCo: false },
  { companyName: 'Cohere', platform: 'ashby', slug: 'cohere', tags: ['ai'], bigCo: false },
  { companyName: 'Column', platform: 'ashby', slug: 'column', tags: ['fintech'], bigCo: false },
  { companyName: 'Common Room', platform: 'ashby', slug: 'commonroom', tags: ['saas'], bigCo: false },
  { companyName: 'Confluent', platform: 'ashby', slug: 'confluent', tags: ['infra', 'data'], bigCo: true },
  { companyName: 'Drata', platform: 'ashby', slug: 'drata', tags: ['security', 'compliance'], bigCo: false },
  { companyName: 'Harvey', platform: 'ashby', slug: 'harvey', tags: ['ai', 'legal'], bigCo: false },
  { companyName: 'Levels Health', platform: 'ashby', slug: 'levels', tags: ['health', 'consumer'], bigCo: false },
  { companyName: 'Middesk', platform: 'ashby', slug: 'middesk', tags: ['fintech'], bigCo: false },
  { companyName: 'Miro', platform: 'ashby', slug: 'miro', tags: ['saas', 'collaboration'], bigCo: true },
  { companyName: 'Modal', platform: 'ashby', slug: 'modal', tags: ['ai', 'infra'], bigCo: false },
  { companyName: 'n8n', platform: 'ashby', slug: 'n8n', tags: ['dev-tools', 'automation'], bigCo: false },
  { companyName: 'Neon', platform: 'ashby', slug: 'neon', tags: ['infra', 'database'], bigCo: false },
  { companyName: 'Perplexity', platform: 'ashby', slug: 'perplexity', tags: ['ai', 'consumer'], bigCo: true },
  { companyName: 'Plaid', platform: 'ashby', slug: 'plaid', tags: ['fintech'], bigCo: true },
  { companyName: 'Replit', platform: 'ashby', slug: 'replit', tags: ['dev-tools'], bigCo: false },
  { companyName: 'Runway', platform: 'ashby', slug: 'runway', tags: ['ai', 'creative'], bigCo: false },
  { companyName: 'Secureframe', platform: 'ashby', slug: 'secureframe', tags: ['security', 'compliance'], bigCo: false },
  { companyName: 'Sentry', platform: 'ashby', slug: 'sentry', tags: ['dev-tools'], bigCo: false },
  { companyName: 'Snowflake', platform: 'ashby', slug: 'snowflake', tags: ['infra', 'data'], bigCo: true },
  { companyName: 'Supabase', platform: 'ashby', slug: 'supabase', tags: ['infra', 'database'], bigCo: false },
  { companyName: 'Whoop', platform: 'ashby', slug: 'whoop', tags: ['consumer', 'health', 'hardware'], bigCo: true },
  { companyName: 'Zapier', platform: 'ashby', slug: 'zapier', tags: ['saas', 'automation'], bigCo: true },

  // --- Added 2026-08-01, same `find:ats` sweep as the Greenhouse block above.
  { companyName: 'Cerebras', platform: 'ashby', slug: 'cerebras', tags: ['ai', 'hardware'], bigCo: true },
  // Moved here from SEED_REGISTRY on 2026-08-01: `greenhouse:fireworksai` had been live on
  // 2026-07-28 and now 404s. The company changed ATS, which is the ordinary way a registry
  // entry dies — the only reason it was noticed is that every entry gets re-checked, not
  // just the new ones. 47 postings on Ashby.
  { companyName: 'Fireworks AI', platform: 'ashby', slug: 'fireworksai', tags: ['ai', 'infra'], bigCo: false },
  { companyName: 'Deliveroo', platform: 'ashby', slug: 'deliveroo', tags: ['consumer', 'delivery'], bigCo: true },
  { companyName: 'Docker', platform: 'ashby', slug: 'docker', tags: ['dev-tools'], bigCo: true },
  { companyName: 'Nubank', platform: 'ashby', slug: 'nubank', tags: ['fintech'], bigCo: true },
  { companyName: 'Strava', platform: 'ashby', slug: 'strava', tags: ['consumer', 'fitness'], bigCo: false },
  { companyName: 'Trainline', platform: 'ashby', slug: 'trainline', tags: ['consumer', 'travel'], bigCo: false },

  // India discovery pass, 2026-12-28 — slugs confirmed live with a real job count.
  { companyName: 'Tekion', platform: 'ashby', slug: 'tekion', tags: ['india', 'saas'], bigCo: false },
  { companyName: 'Atlan', platform: 'ashby', slug: 'atlan', tags: ['india', 'data'], bigCo: false },
];

/**
 * Companies confirmed NOT to be on Greenhouse (all 404 as of 2026-07-26): Notion,
 * Linear, Ramp, OpenAI, Vanta, Benchling. All six confirmed on Ashby instead — see
 * `ASHBY_REGISTRY` above and docs/MVP.md, Phase 5.
 */

/**
 * Workday boards — the big-company tier, verified live on 2026-07-31 via
 * `npm run probe:workday`. This is what closes the gap documented in MVP.md §9.9/§9.10:
 * none of these companies is on Greenhouse or Ashby under any slug.
 *
 * Every one of these is `account_required` — Workday makes applicants create a
 * per-company account — so these postings are surfaced and opened in a tab, never
 * auto-filled. See `src/discovery/workday.ts`.
 *
 * A Workday board needs all three of `{ tenant, datacenter, board }` and none of them is
 * derivable: the datacenter is an opaque `wd1`–`wd12` shard, and the site name is set by
 * whoever configured the tenant ("apply", "Ext", "external_experienced"). Guessing is how
 * you get a 404, a 422, or — worse, and confirmed during this probe — a 200 with zero
 * postings. Do not add an entry here that a probe run hasn't printed a job count for.
 *
 * Probed and rejected on 2026-07-31, recorded so the same guesses aren't retried:
 * Intuit (`intuit.wd1/IntuitCareers`, 401), Qualcomm (`qualcomm.wd5/External`, 422),
 * ServiceNow (`servicenow.wd1/ServiceNow`, 422), Sony (`sony.wd1/SonyGlobalCareers`, 422),
 * Zscaler (`zscaler.wd1/Zscaler`, 422), Nasdaq and Equinix (404), and Dell
 * (`dell.wd1/External` — answered 200 with a total of 0, which is the failure mode worth
 * watching for: a wrong site name that looks like an empty board).
 */
export const WORKDAY_REGISTRY: RegistryEntry[] = [
  { companyName: 'NVIDIA', platform: 'workday', slug: 'nvidia', tags: ['ai', 'hardware'], bigCo: true, workday: { tenant: 'nvidia', datacenter: 'wd5', board: 'NVIDIAExternalCareerSite' } },
  { companyName: 'Salesforce', platform: 'workday', slug: 'salesforce', tags: ['saas', 'crm'], bigCo: true, workday: { tenant: 'salesforce', datacenter: 'wd12', board: 'External_Career_Site' } },
  { companyName: 'Adobe', platform: 'workday', slug: 'adobe', tags: ['saas', 'creative'], bigCo: true, workday: { tenant: 'adobe', datacenter: 'wd5', board: 'external_experienced' } },
  { companyName: 'HP', platform: 'workday', slug: 'hp', tags: ['hardware'], bigCo: true, workday: { tenant: 'hp', datacenter: 'wd5', board: 'ExternalCareerSite' } },
  { companyName: 'Autodesk', platform: 'workday', slug: 'autodesk', tags: ['saas', 'design'], bigCo: true, workday: { tenant: 'autodesk', datacenter: 'wd1', board: 'Ext' } },
  { companyName: 'eBay', platform: 'workday', slug: 'ebay', tags: ['consumer', 'marketplace'], bigCo: true, workday: { tenant: 'ebay', datacenter: 'wd5', board: 'apply' } },
  { companyName: 'PayPal', platform: 'workday', slug: 'paypal', tags: ['fintech'], bigCo: true, workday: { tenant: 'paypal', datacenter: 'wd1', board: 'jobs' } },
  { companyName: 'Workday', platform: 'workday', slug: 'workday', tags: ['saas', 'hr-tech'], bigCo: true, workday: { tenant: 'workday', datacenter: 'wd5', board: 'Workday' } },

  // --- Added 2026-08-01. Found by `npm run find:ats`, which exploits the fact that
  // Workday separates its two unknowns cleanly: a wrong tenant *or* datacenter answers
  // 422, but the right tenant with a wrong site name answers **404**. So the datacenter is
  // pinned first with one throwaway board name, then the site name is guessed against just
  // that shard. Roughly a third of these name the board after the company rather than
  // something generic, which is why the guess list is partly derived from the name.
  { companyName: 'Accenture', platform: 'workday', slug: 'accenture', tags: ['it-services'], bigCo: true, workday: { tenant: 'accenture', datacenter: 'wd103', board: 'AccentureCareers' } },
  { companyName: 'Analog Devices', platform: 'workday', slug: 'analogdevices', tags: ['hardware', 'semiconductors'], bigCo: true, workday: { tenant: 'analogdevices', datacenter: 'wd1', board: 'External' } },
  { companyName: 'Arctic Wolf', platform: 'workday', slug: 'arcticwolf', tags: ['security'], bigCo: false, workday: { tenant: 'arcticwolf', datacenter: 'wd1', board: 'External' } },
  { companyName: 'BrowserStack', platform: 'workday', slug: 'browserstack', tags: ['india', 'dev-tools'], bigCo: false, workday: { tenant: 'browserstack', datacenter: 'wd3', board: 'External' } },
  { companyName: 'Cisco', platform: 'workday', slug: 'cisco', tags: ['hardware', 'networking'], bigCo: true, workday: { tenant: 'cisco', datacenter: 'wd5', board: 'Cisco_Careers' } },
  { companyName: 'CrowdStrike', platform: 'workday', slug: 'crowdstrike', tags: ['security'], bigCo: true, workday: { tenant: 'crowdstrike', datacenter: 'wd5', board: 'CrowdStrikeCareers' } },
  { companyName: 'Etsy', platform: 'workday', slug: 'etsy', tags: ['consumer', 'marketplace'], bigCo: true, workday: { tenant: 'etsy', datacenter: 'wd5', board: 'Etsy_Careers' } },
  { companyName: 'Fiserv', platform: 'workday', slug: 'fiserv', tags: ['fintech'], bigCo: true, workday: { tenant: 'fiserv', datacenter: 'wd5', board: 'Ext' } },
  { companyName: 'Intel', platform: 'workday', slug: 'intel', tags: ['hardware', 'semiconductors'], bigCo: true, workday: { tenant: 'intel', datacenter: 'wd1', board: 'External' } },
  { companyName: 'KLA', platform: 'workday', slug: 'kla', tags: ['hardware', 'semiconductors'], bigCo: true, workday: { tenant: 'kla', datacenter: 'wd1', board: 'Search' } },
  { companyName: 'Marvell', platform: 'workday', slug: 'marvell', tags: ['hardware', 'semiconductors'], bigCo: true, workday: { tenant: 'marvell', datacenter: 'wd1', board: 'MarvellCareers' } },
  { companyName: 'Proofpoint', platform: 'workday', slug: 'proofpoint', tags: ['security'], bigCo: true, workday: { tenant: 'proofpoint', datacenter: 'wd5', board: 'ProofpointCareers' } },
  { companyName: 'Qualys', platform: 'workday', slug: 'qualys', tags: ['security'], bigCo: true, workday: { tenant: 'qualys', datacenter: 'wd5', board: 'Careers' } },
  { companyName: 'Red Hat', platform: 'workday', slug: 'redhat', tags: ['infra', 'open-source'], bigCo: true, workday: { tenant: 'redhat', datacenter: 'wd5', board: 'jobs' } },
  { companyName: 'SailPoint', platform: 'workday', slug: 'sailpoint', tags: ['security', 'identity'], bigCo: true, workday: { tenant: 'sailpoint', datacenter: 'wd1', board: 'SailPoint' } },
  { companyName: 'Snyk', platform: 'workday', slug: 'snyk', tags: ['security', 'dev-tools'], bigCo: false, workday: { tenant: 'snyk', datacenter: 'wd103', board: 'External' } },
  { companyName: 'Sprinklr', platform: 'workday', slug: 'sprinklr', tags: ['india', 'saas'], bigCo: true, workday: { tenant: 'sprinklr', datacenter: 'wd1', board: 'Careers' } },
  { companyName: 'Zoom', platform: 'workday', slug: 'zoom', tags: ['saas', 'communications'], bigCo: true, workday: { tenant: 'zoom', datacenter: 'wd5', board: 'Zoom' } },

  // India discovery pass, 2026-12-28 — slugs confirmed live with a real job count.
  { companyName: 'Target', platform: 'workday', slug: 'target', tags: ['india', 'retail'], bigCo: true, workday: { tenant: 'target', datacenter: 'wd5', board: 'TargetCareers' } },
  { companyName: 'Cohesity', platform: 'workday', slug: 'cohesity', tags: ['india', 'infra'], bigCo: false, workday: { tenant: 'cohesity', datacenter: 'wd5', board: 'Cohesity_Careers' } },
  { companyName: 'Zendesk', platform: 'workday', slug: 'zendesk', tags: ['india', 'saas'], bigCo: true, workday: { tenant: 'zendesk', datacenter: 'wd1', board: 'Zendesk' } },
];

/**
 * Lever boards, verified live on 2026-07-31 via `npm run probe:lever`.
 *
 * `unattended`, unlike the Workday tier — Lever's hosted form is the same single-page,
 * account-free shape Greenhouse and Ashby use, so these go through the normal autofill
 * path.
 *
 * Probed and rejected the same day: `ramp`, `netflix`, `brex`, `attentive`, `match`,
 * `fetchrewards`, `gitlab`, `pinterest`, `sofi`, `chime`, `grammarly` and others all 404.
 * `kraken` is the one to be careful with — it answers 200 with an empty array, which is a
 * live board with no open roles and an invalid slug wearing the same disguise.
 */
export const LEVER_REGISTRY: RegistryEntry[] = [
  { companyName: 'Palantir', platform: 'lever', slug: 'palantir', tags: ['data', 'defense'], bigCo: true },
  { companyName: 'Binance', platform: 'lever', slug: 'binance', tags: ['crypto', 'fintech'], bigCo: true },
  { companyName: 'Spotify', platform: 'lever', slug: 'spotify', tags: ['consumer', 'audio'], bigCo: true },
  { companyName: 'Tala', platform: 'lever', slug: 'tala', tags: ['fintech'], bigCo: false },
  { companyName: 'Kavak', platform: 'lever', slug: 'kavak', tags: ['marketplace'], bigCo: false },

  // --- Added 2026-08-01, same `find:ats` sweep.
  { companyName: 'CRED', platform: 'lever', slug: 'cred', tags: ['india', 'fintech'], bigCo: true },
  { companyName: 'Match Group', platform: 'lever', slug: 'matchgroup', tags: ['consumer', 'social'], bigCo: true },
  { companyName: 'Meesho', platform: 'lever', slug: 'meesho', tags: ['india', 'marketplace'], bigCo: true },
  { companyName: 'Paytm', platform: 'lever', slug: 'paytm', tags: ['india', 'fintech'], bigCo: true },
  { companyName: 'Sophos', platform: 'lever', slug: 'sophos', tags: ['security'], bigCo: true },
  { companyName: 'Wealthfront', platform: 'lever', slug: 'wealthfront', tags: ['fintech'], bigCo: false },
  { companyName: 'Zoox', platform: 'lever', slug: 'zoox', tags: ['ai', 'autonomous'], bigCo: true },

  // India discovery pass, 2026-12-28 — slugs confirmed live with a real job count.
  { companyName: 'Zeta', platform: 'lever', slug: 'zeta', tags: ['india', 'fintech'], bigCo: false },
];

/**
 * SmartRecruiters boards, verified live on 2026-07-31 via `npm run probe:smartrecruiters`.
 *
 * The slugs here are the reason that probe prints a count for every board: this API
 * answers an unknown company with `200 {"totalFound": 0}` rather than a 404, so a wrong
 * guess is indistinguishable from a company with nothing open. Bosch is `BoschGroup`, not
 * `Bosch` (which returns zero), and Ubisoft is `Ubisoft2`. Neither is guessable, and both
 * would have looked like "no open roles" forever.
 */
export const SMARTRECRUITERS_REGISTRY: RegistryEntry[] = [
  { companyName: 'Bosch', platform: 'smartrecruiters', slug: 'BoschGroup', tags: ['hardware', 'industrial'], bigCo: true },
  { companyName: 'Avery Dennison', platform: 'smartrecruiters', slug: 'AveryDennison', tags: ['industrial'], bigCo: false },
  { companyName: 'Ubisoft', platform: 'smartrecruiters', slug: 'Ubisoft2', tags: ['gaming', 'consumer'], bigCo: true },

  // --- Added 2026-08-01, same `find:ats` sweep. Swiggy and Unacademy are deliberately in
  // despite single-digit counts: both boards were read by hand and hold real engineering
  // roles ("Software Dev Engineer III", "Software Engineer, Backend") in India. Compare the
  // rejections below, where reading the board is exactly what disqualified them.
  { companyName: 'Delivery Hero', platform: 'smartrecruiters', slug: 'DeliveryHero', tags: ['consumer', 'delivery'], bigCo: true },
  { companyName: 'Freshworks', platform: 'smartrecruiters', slug: 'Freshworks', tags: ['india', 'saas'], bigCo: true },
  { companyName: 'Grab', platform: 'smartrecruiters', slug: 'Grab', tags: ['consumer', 'marketplace'], bigCo: true },
  { companyName: 'ServiceNow', platform: 'smartrecruiters', slug: 'ServiceNow', tags: ['saas'], bigCo: true },
  { companyName: 'Swiggy', platform: 'smartrecruiters', slug: 'Swiggy', tags: ['india', 'delivery'], bigCo: true },
  { companyName: 'Unacademy', platform: 'smartrecruiters', slug: 'Unacademy', tags: ['india', 'edtech'], bigCo: false },
  { companyName: 'Western Digital', platform: 'smartrecruiters', slug: 'WesternDigital', tags: ['hardware', 'storage'], bigCo: true },
  { companyName: 'Wise', platform: 'smartrecruiters', slug: 'Wise', tags: ['fintech'], bigCo: true },

  // India discovery pass, 2026-12-28 — slugs confirmed live with a real job count.
  { companyName: 'Arista Networks', platform: 'smartrecruiters', slug: 'AristaNetworks', tags: ['india', 'networking'], bigCo: true },
];

/**
 * Probed live on 2026-08-01 and **rejected**, with the reason. Recorded so the same
 * candidates aren't re-added by the next person reading a "top tech companies" list and
 * assuming an obvious slug must work. Two distinct failure modes, and the second is the
 * one worth internalizing:
 *
 * *Board resolves, but it isn't the company you meant.* A slug is a string, not an
 * identity. `greenhouse:slice` is a US pizza-logistics company hiring account managers in
 * Skopje and Pristina — not the Indian fintech slice. `ashby:navi` is a San Francisco
 * startup posting "Founding Hardware Engineer" — not Sachin Bansal's Navi. Both would have
 * sat in the registry indefinitely, quietly feeding the wrong company's postings into
 * candidate lists, because the fetch succeeds and the count looks healthy. Reading the
 * board is the only thing that catches this.
 * Added 2026-12-28: `ashby:scaler` is a New York energy company, not the Indian edtech.
 * That sweep also re-added `greenhouse:slice` on its job count alone, despite this note.
 *
 * *Board resolves and is empty, or nearly.* `smartrecruiters:Whatfix` has one posting, titled
 * "test"; `smartrecruiters:Cars24` has one retail associate (both 2026-12-28). `smartrecruiters:Uber` has exactly one
 * posting, titled "Test UAT". `smartrecruiters:Wayfair` has one, a bilingual service
 * consultant. `smartrecruiters:Visa` has two, "Sr. Manager" and "Director" with no
 * description — which is why the earlier note in this file that Visa was "verified"
 * doesn't hold up. `greenhouse:hubspot` and `greenhouse:optiver` return zero. All five are
 * abandoned or vestigial tenants; the real careers site is elsewhere.
 *
 * **Not on any of these five platforms at all** (as of this sweep — they run proprietary
 * career sites, or Eightfold/Phenom/SuccessFactors, none of which has an adapter here):
 * Apple, Microsoft, Google, Amazon, Meta, Netflix, Tesla, Oracle, IBM, SAP, Broadcom, AMD,
 * Qualcomm, Texas Instruments, Micron, Applied Materials, Lam Research, Arm, Seagate, Dell,
 * HPE, Lenovo, Samsung, Siemens, Ericsson, Nokia, Philips, Honeywell, Intuit, Atlassian,
 * Splunk, VMware, DocuSign, Shopify, HashiCorp, Nutanix, NetApp, Akamai, DigitalOcean,
 * Unity, Palo Alto Networks, Fortinet, Snap, Zillow, Yelp, Expedia, Booking, Rakuten,
 * Mercado Libre, Mastercard, American Express, Klarna, Revolut, EA, Take-Two, Hugging Face,
 * Mistral, Groq, Bloomberg, Nasdaq, Two Sigma, Citadel, HRT — plus nearly the whole Indian
 * IT and consumer tier: TCS, Infosys, Wipro, HCLTech, Tech Mahindra, LTIMindtree, Mphasis,
 * Persistent, Cognizant, Capgemini, EPAM, Zoho, Zomato, Flipkart, Razorpay, Ola, Nykaa,
 * Zerodha, Lenskart, MakeMyTrip, Delhivery. Reaching any of these needs a new adapter, not
 * a better slug guess.
 *
 * Workday tenants that exist but whose site name none of the guesses matched — a shorter
 * path than a full search if someone wants them: `qualcomm` (wd12), `dell` (wd1),
 * `paloaltonetworks` (wd5). The tenant and datacenter are confirmed; only the
 * `Job_Posting_Site_ID` is missing.
 */

/** Every curated registry entry, across all ATS platforms. */
export const ALL_REGISTRY: RegistryEntry[] = [
  ...SEED_REGISTRY,
  ...ASHBY_REGISTRY,
  ...WORKDAY_REGISTRY,
  ...LEVER_REGISTRY,
  ...SMARTRECRUITERS_REGISTRY,
];

/** All registry entries for one platform. */
export function entriesFor(platform: RegistryEntry['platform']): RegistryEntry[] {
  return ALL_REGISTRY.filter((e) => e.platform === platform);
}
