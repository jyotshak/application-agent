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
  { companyName: 'Fireworks AI', platform: 'greenhouse', slug: 'fireworksai', tags: ['ai', 'infra'], bigCo: false },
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
];

/**
 * Companies confirmed NOT to be on Greenhouse (all 404 as of 2026-07-26): Notion,
 * Linear, Ramp, OpenAI, Vanta, Benchling. All six confirmed on Ashby instead — see
 * `ASHBY_REGISTRY` above and docs/MVP.md, Phase 5.
 */

/** Every curated registry entry, across all ATS platforms. */
export const ALL_REGISTRY: RegistryEntry[] = [...SEED_REGISTRY, ...ASHBY_REGISTRY];

/** All registry entries for one platform. */
export function entriesFor(platform: RegistryEntry['platform']): RegistryEntry[] {
  return ALL_REGISTRY.filter((e) => e.platform === platform);
}
