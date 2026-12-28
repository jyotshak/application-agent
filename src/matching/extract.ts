/**
 * Feature extraction — the step the user asked for by name (2026-12-28): "it would be
 * best to extract the features from the resume and create a what to match to and then
 * for job descriptions do a similar extraction and match against."
 *
 * Both sides produce the same shape (`ResumeFeatures` / `JobFeatures` in types.ts), so
 * the comparison in `score.ts` is a comparison and not an interpretation. The extraction
 * is the only part that costs a model call, and it is cached per posting: a posting's
 * features do not depend on which track is asking, so one extraction serves both tabs.
 *
 * Runs entirely on the local Qwen3-8B. There is no per-token cost any more, but a call
 * still costs about a second of GPU, which is why `prefilter.ts` runs first and why the
 * cache is not optional.
 */

import { chatJson, embedMany, GENERATION_MODEL } from '../llm/ollama.ts';
import type { Job } from '../discovery/types.ts';
import { JobFeaturesSchema, ResumeFeaturesSchema, type JobFeatures, type ResumeFeatures } from './types.ts';
import { normalizeSkills } from './taxonomy.ts';

/**
 * How much of a description the extractor sees. Long enough for responsibilities and
 * requirements, short enough to stay fast — the tail of a posting is almost always
 * benefits, EEO boilerplate and application instructions, none of which carries a signal
 * we score on.
 */
const DESCRIPTION_BUDGET = 6_000;

/**
 * Bump this whenever the extraction prompts or the feature schema change in a way that
 * would make a stored extraction wrong rather than merely older.
 *
 * It is folded into the `model` column that `job_features` already compares against, so a
 * bump invalidates every cached row with no migration. Without it a prompt fix is worse
 * than useless: the sweep keeps serving features produced by the old prompt, and the fix
 * appears not to work. Adding the `security` and `support_escalation` role families is the
 * case that prompted this: cached postings would have kept their old `backend` label.
 *
 * v2: added the security and support_escalation role families (2026-12-28).
 */
export const EXTRACTOR_VERSION = 2;

/** What the cache is keyed on: the model and the prompt generation together. */
export const EXTRACTOR_CACHE_KEY = `${GENERATION_MODEL}/v${EXTRACTOR_VERSION}`;

const JOB_SYSTEM_PROMPT = `You extract structured facts from a job posting. You are an extractor, not a recruiter: report only what the posting states.

Rules:
- mustHaveSkills: concrete technologies, languages, frameworks or techniques the posting states as required. Specific nouns only ("Kafka", "PyTorch", "distributed systems") — never soft skills, never "excellent communication", never years of experience.
- niceToHaveSkills: the same, but from preferred/bonus/nice-to-have sections.
- cities: real place names only. "Remote", "Hybrid", "On-site", "Multiple locations" and country names are NOT cities — set remote=true for remote/hybrid instead and leave them out of cities.
- yearsRequired: the minimum number the posting states. null if it does not state one. Never estimate.
- seniority: from the title and stated expectations. "unknown" if genuinely unclear. Use "manager" only when the role manages people rather than being a senior individual contributor.
- roleFamily: the single best fit. A role building model-training or inference systems is ml_engineering; one building LLM/agent/RAG products is ai_llm; one building services and APIs is backend. A role whose main job is resolving customer tickets, escalations or deployments of someone else software is support_escalation even when the title says "Engineer" — but a role that builds software for customers, such as a forward-deployed or solutions engineer who writes the integration, is not. A role whose main job is vulnerability management, appsec review or security operations is security, not backend.`;

const RESUME_SYSTEM_PROMPT = `You extract a candidate's demonstrated capabilities from their resume, to be matched against job postings.

Rules:
- coreSkills: technologies and techniques the resume shows real work with. A technology counts as core if it is named anywhere in a bullet point describing something they built, shipped, owned, led or measured — for example "added a Redis-backed cache" makes Redis core, and "streamed click events through Kafka" makes Kafka core. Include the concrete named technologies, not only the abstract concepts. A technology stays core even if it also appears in the skills list at the bottom.
- secondarySkills: things that appear ONLY in a skills list and are never named in any bullet describing actual work.
- domains: the problem spaces worked in, in a few words each ("distributed systems", "search ranking", "payments").
- targetTitles: the job titles this resume is positioning for, based on its summary and experience.
- roleFamilies: every family this resume could credibly apply to, strongest first.
- Report only what the resume supports. Do not inflate, and do not add skills because they commonly accompany the ones listed.`;

/** "Hybrid" is not a city — the model offered one on the first live test. Belt and braces with the prompt. */
const NON_CITIES = /^(remote|hybrid|on-?site|in-?office|flexible|anywhere|multiple locations|various|india|united states|usa|us|work from home|wfh|n\/?a)$/i;

function cleanCities(cities: string[]): string[] {
  const seen = new Set<string>();
  return cities
    .map((c) => c.trim())
    .filter((c) => c.length > 1 && !NON_CITIES.test(c))
    .filter((c) => {
      const key = c.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/**
 * Extracts one posting's features. Skills are normalized through the taxonomy here
 * rather than at scoring time so the cached record is already in canonical form — a
 * posting re-scored for the second track must not re-do this work, and a taxonomy fix
 * should not silently change the meaning of records already on disk.
 *
 * Unknown skills are kept in `niceToHaveSkills` only if the taxonomy recognizes them;
 * see `normalizeSkills` for why an unrecognized string must not become a scoring token.
 */
export async function extractJobFeatures(job: Job): Promise<JobFeatures> {
  const raw = await chatJson(JobFeaturesSchema, {
    system: JOB_SYSTEM_PROMPT,
    prompt: `Title: ${job.title}
Company: ${job.companyName}
Location as posted: ${job.locationRaw || '(not stated)'}

Description:
${job.description.slice(0, DESCRIPTION_BUDGET)}`,
    contextTokens: 8192,
    maxTokens: 1_500,
  });

  return {
    ...raw,
    normalizedTitle: raw.normalizedTitle.trim() || job.title,
    mustHaveSkills: normalizeSkills(raw.mustHaveSkills),
    niceToHaveSkills: normalizeSkills(raw.niceToHaveSkills),
    cities: cleanCities(raw.cities),
    // A posting whose text says remote but which the extractor marked false still counts.
    remote: raw.remote || /\bremote\b|\bwork from home\b/i.test(job.locationRaw),
  };
}

export async function extractResumeFeatures(resumeText: string): Promise<ResumeFeatures> {
  const raw = await chatJson(ResumeFeaturesSchema, {
    system: RESUME_SYSTEM_PROMPT,
    prompt: `Resume:\n\n${resumeText.slice(0, 12_000)}`,
    contextTokens: 8192,
    maxTokens: 3_000,
  });
  return {
    ...raw,
    coreSkills: normalizeSkills(raw.coreSkills),
    secondarySkills: normalizeSkills(raw.secondarySkills),
  };
}

/**
 * EmbeddingGemma is trained with task-specific prompt prefixes and degrades noticeably
 * without them. Measured on this project's own data (2026-12-28), separating a matching
 * backend posting from an unrelated design posting against the dev resume:
 *
 *   no prefix                     spread 0.314
 *   search (query/document)       spread 0.395   <- used here
 *   sentence-similarity (both)    spread 0.247
 *
 * Asymmetric search wins because that is what this actually is: the profile is a standing
 * query and each posting is a document being retrieved against it. Using the symmetric
 * similarity prompt — the intuitive choice, since both sides are "a description of work" —
 * measured worst of the three.
 */
export function profileQueryText(summary: string): string {
  return `task: search result | query: ${summary}`;
}

export function jobDocumentText(features: JobFeatures, job: Job): string {
  const skills = [...features.mustHaveSkills, ...features.niceToHaveSkills].join(', ');
  return `title: ${features.normalizedTitle} | text: ${job.companyName}. ${features.domains.join('. ')}. Required: ${skills}. ${job.description.slice(0, 2_000)}`;
}

/** Batches through Ollama in one request — several times faster than one call per posting. */
export async function embedJobs(items: { features: JobFeatures; job: Job }[]): Promise<number[][]> {
  return embedMany(items.map((i) => jobDocumentText(i.features, i.job)));
}
