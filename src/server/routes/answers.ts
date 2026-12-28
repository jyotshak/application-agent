/**
 * Answer-bank CRUD — docs/APP.md §6 (Settings: "manage individual answer-bank entries,
 * edit or delete one").
 */

import { Hono } from 'hono';
import { z } from 'zod';
import { embed } from '../../apply/freetext.ts';
import type { AnswerBankEntry } from '../../profile/schema.ts';
import type { AppEnv } from '../types.ts';

/**
 * `answer` is deliberately **not** `.min(1)`: an entry with an empty answer is a
 * *bucket* — a question the system has seen and knows it needs an answer for, which the
 * user hasn't written yet (MVP.md §9.6). That state is the whole point of the "needs
 * your answer" tab, so it has to survive a round-trip through the API. `question` stays
 * `.min(1)` because an entry with no question text isn't a bucket, it's a broken row.
 */
const AnswerPatchSchema = z
  .object({
    question: z.string().min(1),
    answer: z.string(),
    tags: z.array(z.string()),
  })
  .partial();

/**
 * Creating an entry by hand — either the user adding a question they know gets asked, or
 * onboarding seeding the starter buckets. `answer` defaults to empty (see above), which
 * is what "created empty, always" means: MVP.md §9.6 forbids a model-populated bucket,
 * because a plausible-sounding generated answer to "What's your preferred name?" is
 * exactly how the fabricated `"Alex"` entry got into a real application.
 *
 * `category`/`topic`/`autoReuse` aren't accepted here. Classification is `freetext.ts`'s
 * job and happens when the question is actually encountered on a form; a hand-created
 * entry starts unclassified, which `store.addAnswer` treats as `company_specific` — the
 * safe default, never auto-reused.
 */
const AnswerCreateSchema = z.object({
  question: z.string().min(1),
  answer: z.string().default(''),
  tags: z.array(z.string()).default([]),
});

/**
 * Drops `embedding` — a few hundred floats per entry that no client can do anything with,
 * and which dominate the response body once the bank has any size. Everything else is kept,
 * including `category` and `autoReuse`: those decide whether an entry gets reused for
 * *other* questions later, which is what makes a wrong answer spread rather than sit still,
 * so the UI needs to show them.
 */
function forClient(entry: AnswerBankEntry) {
  const { embedding: _embedding, ...rest } = entry;
  return rest;
}

export const answerRoutes = new Hono<AppEnv>()
  .get('/', (c) => {
    const store = c.get('store');
    const user = c.get('user');
    return c.json(store.listAnswers(user.id).map(forClient));
  })
  .post('/', async (c) => {
    const store = c.get('store');
    const user = c.get('user');
    const parsed = AnswerCreateSchema.safeParse(await c.req.json());
    if (!parsed.success) return c.json({ error: 'Invalid answer', details: parsed.error.issues }, 400);

    // Same question twice would give the apply loop two competing answers with no rule
    // for picking one, so an existing entry wins and is returned as-is rather than being
    // overwritten — the caller asked for this question to exist, and it does.
    const existing = store.findSimilarAnswer(user.id, parsed.data.question);
    if (existing) return c.json(forClient(existing), 200);

    const created = store.addAnswer({
      userId: user.id,
      question: parsed.data.question,
      answer: parsed.data.answer,
      tags: parsed.data.tags,
      source: 'intake',
    });
    return c.json(forClient(created), 201);
  })
  .patch('/:id', async (c) => {
    const store = c.get('store');
    const user = c.get('user');
    const parsed = AnswerPatchSchema.safeParse(await c.req.json());
    if (!parsed.success) return c.json({ error: 'Invalid answer patch', details: parsed.error.issues }, 400);

    const updated = store.updateAnswer(c.req.param('id'), user.id, parsed.data);
    if (!updated) return c.json({ error: 'No such answer-bank entry.' }, 404);

    // Rewording the question invalidates its vector, and `store.updateAnswer` clears it.
    // Recompute here — a `generic_reusable` entry with a null embedding is invisible to
    // `listReusableGenericAnswers`, so leaving it cleared would silently retire the entry
    // from near-duplicate matching the moment its wording was touched. Local model, no
    // API cost. Failure is non-fatal on purpose: the edit itself is already committed and
    // correct, and an entry with no vector still works everywhere except near-duplicate
    // matching — 500ing here would tell the user their save failed when it didn't.
    if (updated.category === 'generic_reusable' && !updated.embedding) {
      try {
        store.setAnswerEmbedding(updated.id, user.id, await embed(updated.question));
      } catch (error) {
        console.error(`[answers] re-embed failed for ${updated.id}, entry saved without one:`, error);
      }
    }
    return c.json(forClient(updated));
  })
  .delete('/:id', (c) => {
    const store = c.get('store');
    const user = c.get('user');
    const deleted = store.deleteAnswer(c.req.param('id'), user.id);
    if (!deleted) return c.json({ error: 'No such answer-bank entry.' }, 404);
    return c.body(null, 204);
  });
