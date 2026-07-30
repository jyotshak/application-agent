/**
 * Free-text screening question resolution — MVP.md §6.5.
 *
 * Five kinds of `free_text` question, each needing a different reuse strategy, checked
 * in this order (cheapest and safest first):
 *
 *   0. A structured fact this project already knows exactly — school, degree, field of
 *      study, current employer (`structuredFreeTextFact`). Filled straight from the
 *      profile, never composed or looked up in the answer bank — see that function's doc
 *      comment for the live bug this exists to prevent.
 *   1. Exact/near-exact question text already answered (`findSimilarAnswer`) — reuse
 *      verbatim regardless of category. Free, no model or embedding call.
 *   2. Factual prose (visa status, salary, notice period, security clearance) —
 *      detected by keyword, **never composed**. Reused verbatim by topic if already
 *      known; otherwise skipped for escalation. A factual claim in paragraph form is
 *      still a factual gate (§2.2) — the fact that it's a textarea instead of a dropdown
 *      changes nothing about who's allowed to answer it.
 *   3. Generic, company-agnostic questions ("tell us about a project you're proud of")
 *      — matched against previously-answered generic questions by embedding similarity
 *      (near-duplicate detection, not 3-way classification — see below for why that
 *      distinction matters), reused if a close-enough match exists and the user opted
 *      into reuse for it.
 *   4. Anything left is genuinely novel: one Haiku call decides generic vs.
 *      company-specific, one Sonnet call composes an answer either way, and the answer
 *      is saved — verbatim-reusable if generic, always-fresh if company-specific.
 *
 * **Why embeddings are used for near-duplicate detection, not for classifying a
 * question into one of the three buckets directly:** tested 2026-07-27 with real
 * questions from live postings, using `@huggingface/transformers` (the current,
 * actively maintained package — `@xenova/transformers` is the same project's
 * superseded predecessor, do not use it) running `onnx-community/all-MiniLM-L6-v2-ONNX`
 * locally. Two company-specific questions ("Why Discord?" / "Why Anthropic?") scored
 * *lower* against each other (0.185 cosine) than one of them scored against an
 * unrelated factual question ("...work authorization", 0.331) — nearly tied with the
 * true factual-factual pair (0.333). The model captures "this is a short, formal HR
 * question" more than the semantic distinction that actually matters here (whether the
 * answer must name the employer). A single similarity threshold cannot reliably sort
 * three overlapping clusters from this signal. Near-duplicate detection — "has almost
 * exactly this question been answered before" — only has to clear one bar, not separate
 * three, and is a much better match for what this kind of embedding is actually good at.
 */

import type Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { pipeline, type FeatureExtractionPipeline } from '@huggingface/transformers';
import { z } from 'zod';
import { selectorFor, type FormField, type FormRoot } from './form.ts';
import type { Job } from '../discovery/types.ts';
import type { ProfileStore } from '../profile/store.ts';
import type { Profile } from '../profile/schema.ts';

const EMBEDDING_MODEL = 'onnx-community/all-MiniLM-L6-v2-ONNX';
const COMPOSE_MODEL = 'claude-sonnet-5';
const CLASSIFY_MODEL = 'claude-haiku-4-5';

/**
 * Starting guess, not empirically tuned — the 2026-07-27 test above measured *cross-
 * bucket* separation (poor), not *within-question paraphrase* similarity (untested).
 * Set conservatively high because a false-positive reuse (answering the wrong question
 * with a stored answer) is worse than an unnecessary Haiku classification + compose.
 * Revisit once there's a real corpus of paraphrased duplicate questions to measure
 * against.
 */
const NEAR_DUPLICATE_THRESHOLD = 0.82;

let embedderPromise: Promise<FeatureExtractionPipeline> | null = null;

/** Loaded once per process and reused — the model download/init is the slow part, not inference. */
function getEmbedder(): Promise<FeatureExtractionPipeline> {
  embedderPromise ??= pipeline('feature-extraction', EMBEDDING_MODEL);
  return embedderPromise;
}

export async function embed(text: string): Promise<number[]> {
  const embedder = await getEmbedder();
  const output = await embedder(text, { pooling: 'mean', normalize: true });
  const vectors = output.tolist() as number[][];
  return vectors[0] ?? [];
}

/** Cosine similarity on already-normalized vectors is just the dot product. */
export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) dot += (a[i] ?? 0) * (b[i] ?? 0);
  return dot;
}

interface FactualTopic {
  topic: string;
  pattern: RegExp;
}

/**
 * Distinctive vocabulary that reliably signals a factual/legal claim regardless of
 * exact phrasing — deliberately does not need embeddings or a model call. Extend this
 * list as new topics show up in real postings; it's meant to grow slowly and stay small.
 */
const FACTUAL_TOPICS: FactualTopic[] = [
  { topic: 'visa_status', pattern: /visa|immigration status|work authorization|sponsorship|citizenship status/i },
  { topic: 'salary_expectation', pattern: /salary expectation|compensation expectation|desired salary|pay expectation|expected compensation/i },
  { topic: 'notice_period', pattern: /notice period|when.*(available|able) to start|earliest.*start/i },
  { topic: 'security_clearance', pattern: /security clearance|clearance level/i },
];

export function detectFactualTopic(label: string): string | null {
  for (const { topic, pattern } of FACTUAL_TOPICS) {
    if (pattern.test(label)) return topic;
  }
  return null;
}

const QuestionCategorySchema = z.object({
  category: z.enum(['generic', 'company_specific']),
  reason: z.string(),
});

const CLASSIFY_SYSTEM_PROMPT = `Classify a job application screening question as one of:
- "generic": the ideal answer is about the candidate only and would not change based on which company is asking (e.g. "tell us about a project you're proud of", "describe a challenge you solved", "what's an interesting fact about you").
- "company_specific": the ideal answer should reference the specific employer, role, or team (e.g. "why do you want to work here", "what interests you about this role", "why this company").

If genuinely ambiguous, prefer "company_specific" — it's the safer default: treating a company question as reusable risks visibly reusing an answer that should have named the employer, which is worse than composing one extra fresh answer for a question that turns out to be generic.`;

async function classifyFreeTextQuestion(client: Anthropic, question: string): Promise<'generic' | 'company_specific'> {
  const response = await client.messages.parse({
    model: CLASSIFY_MODEL,
    max_tokens: 200,
    system: CLASSIFY_SYSTEM_PROMPT,
    messages: [{ role: 'user', content: `Question: "${question}"` }],
    output_config: { format: zodOutputFormat(QuestionCategorySchema) },
  });
  return response.parsed_output?.category ?? 'company_specific';
}

const COMPOSE_SYSTEM_PROMPT = `You write short answers to job-application screening questions on behalf of a candidate who is applying broadly, not writing a bespoke cover letter for every posting. Blend two things: how the candidate's actual experience and tech stack (given below) fit this specific role, and one or two concrete, specific things about the company or team drawn from the posting itself — not generic enthusiasm. Write in first person as the candidate. 3-5 sentences. No filler like "I am excited to apply" or "I believe I would be a great fit" without a concrete reason attached. Never invent experience, employers, or skills not listed below.`;

/**
 * Composes an answer to a free-text screening question, per explicit user instruction:
 * most people mass-applying want to reach the interview stage, don't have time to
 * hand-write an answer per posting, and would use AI for it anyway.
 */
async function composeFreeTextAnswer(client: Anthropic, question: string, profile: Profile, job: Job): Promise<string> {
  const workHistory = profile.workHistory
    .map((w) => `- ${w.title} at ${w.company} (${w.startDate ?? '?'}–${w.endDate ?? 'present'}): ${w.highlights.join(' ')}`)
    .join('\n');
  const education = profile.education.map((e) => `- ${e.degree ?? ''} ${e.field ?? ''}, ${e.school}`.trim()).join('\n');

  const prompt = `Question: "${question}"

Company: ${job.companyName}
Role: ${job.title}
Job posting:
${job.description.slice(0, 4_000)}

Candidate's work history:
${workHistory}

Candidate's education:
${education}`;

  const response = await client.messages.create({
    model: COMPOSE_MODEL,
    max_tokens: 500,
    system: COMPOSE_SYSTEM_PROMPT,
    messages: [{ role: 'user', content: prompt }],
  });

  const text = response.content.find((block) => block.type === 'text')?.text;
  if (!text) throw new Error('Composition failed: no text in model response.');
  return text.trim();
}

async function findNearDuplicateGenericAnswer(store: ProfileStore, userId: string, question: string) {
  const candidates = store.listReusableGenericAnswers(userId);
  if (candidates.length === 0) return null;

  const queryVector = await embed(question);
  let best: { entry: (typeof candidates)[number]; score: number } | null = null;
  for (const candidate of candidates) {
    if (!candidate.embedding) continue;
    const score = cosine(queryVector, candidate.embedding);
    if (!best || score > best.score) best = { entry: candidate, score };
  }
  return best && best.score >= NEAR_DUPLICATE_THRESHOLD ? best.entry : null;
}

export interface FreeTextResolution {
  /** `held` means: this would have been auto-composed, but the tier setting says stop and ask first. */
  action: 'filled' | 'skipped' | 'failed' | 'held';
  detail: string;
}

/**
 * Whether a genuinely novel free-text question should stop for review instead of being
 * auto-composed — MVP.md §6.5's three settings. Only ever consulted for step 4 (below):
 * a factual reuse, a near-duplicate reuse, or an exact-match reuse is already-established
 * and safe, so tiering never blocks those — it only gates *new* AI-generated narrative
 * content, which is the actual product concern this setting exists for.
 */
function shouldHoldFreeText(tier: Profile['freeTextTier'], isBigCompany: boolean): boolean {
  if (tier === 'hold_all') return true;
  if (tier === 'hold_big') return isBigCompany;
  return false;
}

/**
 * Structured facts this project already has an exact, correct, one-line value for —
 * school, degree, field of study, current/most recent employer. Mirrors
 * `planForChoiceField`'s school/degree/field heuristics (choice.ts) for the free-text-
 * rendered version of the same questions; unlike a genuine essay question there is no
 * judgment call here, just a lookup, so this is checked ahead of the answer bank entirely
 * — a stale answer-bank entry for one of these labels must not be able to win.
 *
 * Found live (2026-07-30): "Degree" and "Field of Study" on a real Plaid posting were
 * filled with run-on sentences describing *both* degrees ("M.S. in Computer Science from
 * Stevens Institute of Technology, and B.Tech in Chemical Engineering from IIT Kanpur.").
 * That answer had been composed once for some earlier posting's genuinely open-ended
 * education question, saved as `generic_reusable`, and then reused verbatim here — the
 * composition path has no way to know a field wants one line, not a paragraph. The fix
 * is to never let these particular fields reach either composition or reuse.
 */
function structuredFreeTextFact(label: string, profile: Profile): string | null {
  const l = label.toLowerCase();
  const edu = profile.education[0];

  if (/degree/.test(l)) return edu?.degree ?? null;
  if (/discipline|field of study/.test(l)) {
    // Strips a trailing GPA annotation the profile itself keeps ("Computer Science
    // (4.0/4.0)") — real for the profile's own record, not what this field is asking.
    return edu?.field ? edu.field.replace(/\s*\([^)]*\)\s*$/, '') : null;
  }
  if (/school|university|college/.test(l)) return edu?.school ?? null;

  if (/current(ly)?\s*(employer|company)|present (employer|company)|most recent (employer|company)|last (employer|company)/.test(l)) {
    const current = profile.workHistory.find((w) => w.endDate === null);
    if (current) return current.company;
    // Not currently employed — per explicit instruction, a short "N/A" beats composing or
    // reusing a paragraph for what's a one-line field.
    return profile.workHistory.length > 0 || edu ? 'N/A' : null;
  }
  return null;
}

/**
 * Resolves and fills one free-text field, per the five-step order in the module header.
 * Never guesses a factual answer (step 2 only reuses or escalates, never composes).
 */
export async function resolveFreeTextField(
  client: Anthropic,
  store: ProfileStore,
  root: FormRoot,
  field: FormField,
  profile: Profile,
  job: Job,
  isBigCompany: boolean,
): Promise<FreeTextResolution> {
  const selector = selectorFor(field);
  if (!selector) return { action: 'skipped', detail: 'no id or name to target' };

  try {
    // 0. A structured fact this project already knows exactly — checked first so it can
    // never be shadowed by a stale or otherwise-mismatched answer-bank entry.
    const structured = structuredFreeTextFact(field.label, profile);
    if (structured !== null) {
      await root.locator(selector).fill(structured, { timeout: 5_000 });
      return { action: 'filled', detail: `profile fact: "${structured}"` };
    }

    // 1. Exact/near-exact question already answered — reuse verbatim regardless of category.
    const exact = store.findSimilarAnswer(profile.userId, field.label);
    if (exact) {
      await root.locator(selector).fill(exact.answer, { timeout: 5_000 });
      return { action: 'filled', detail: `reused (exact match): "${exact.answer}"` };
    }

    // 2. Factual prose — never composed. Reuse verbatim by topic, or escalate.
    const topic = detectFactualTopic(field.label);
    if (topic) {
      const known = store.findAnswerByTopic(profile.userId, topic);
      if (known) {
        await root.locator(selector).fill(known.answer, { timeout: 5_000 });
        return { action: 'filled', detail: `reused (topic: ${topic}): "${known.answer}"` };
      }
      return { action: 'skipped', detail: `factual question (topic: ${topic}), no stored answer — needs escalation, never composed` };
    }

    // 3. Near-duplicate of a previously-answered generic (company-agnostic) question.
    const nearDup = await findNearDuplicateGenericAnswer(store, profile.userId, field.label);
    if (nearDup) {
      await root.locator(selector).fill(nearDup.answer, { timeout: 5_000 });
      return { action: 'filled', detail: `reused (near-duplicate, generic): "${nearDup.answer}"` };
    }

    // 4. Genuinely novel. Per the user's tier setting, this may need to stop here rather
    // than auto-compose — checked before spending anything on classification or composition.
    if (shouldHoldFreeText(profile.freeTextTier, isBigCompany)) {
      return {
        action: 'held',
        detail: `held for review (freeTextTier=${profile.freeTextTier}${isBigCompany ? ', bigCo' : ''}) — not auto-composed`,
      };
    }

    const category = await classifyFreeTextQuestion(client, field.label);
    const answer = await composeFreeTextAnswer(client, field.label, profile, job);
    await root.locator(selector).fill(answer, { timeout: 5_000 });

    if (category === 'generic') {
      const embedding = await embed(field.label);
      // autoReuse: true by default here because there's no app UI yet to ask "use this
      // for future questions like this?" (§6.5) — Phase 7 should surface that toggle
      // for real instead of assuming yes.
      store.addAnswer({
        userId: profile.userId,
        question: field.label,
        answer,
        tags: ['generic'],
        source: 'escalation',
        category: 'generic_reusable',
        embedding,
        autoReuse: true,
      });
      return { action: 'filled', detail: `composed (generic, saved for reuse): "${answer}"` };
    }

    store.addAnswer({
      userId: profile.userId,
      question: field.label,
      answer,
      tags: ['company_specific'],
      source: 'escalation',
      category: 'company_specific',
    });
    return { action: 'filled', detail: `composed (company-specific): "${answer}"` };
  } catch (error) {
    return { action: 'failed', detail: (error as Error).message.split('\n')[0] ?? 'compose/fill failed' };
  }
}
