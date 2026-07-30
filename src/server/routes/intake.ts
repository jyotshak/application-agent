/**
 * Conversational intake over HTTP — docs/APP.md §2: "this screen *is* `runIntake` with a
 * chat UI instead of a terminal... no new backend logic." The stateless
 * `getNextIntakeStep`/`submitIntakeAnswer`/`ingestResume` functions in
 * `src/profile/intake.ts` are exactly `runIntake`'s slot machinery, reused without the
 * readline loop.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import Anthropic from '@anthropic-ai/sdk';
import { getNextIntakeStep, ingestResume, submitIntakeAnswer } from '../../profile/intake.ts';
import { resumePath } from '../../profile/paths.ts';
import type { AppEnv } from '../types.ts';

const AnswerSchema = z.object({
  stepId: z.string().min(1),
  /** Empty/whitespace-only is an explicit skip — see `submitIntakeAnswer`'s doc comment. */
  reply: z.string(),
});

export const intakeRoutes = new Hono<AppEnv>()
  .get('/next', (c) => {
    const store = c.get('store');
    const user = c.get('user');
    return c.json(getNextIntakeStep(store, user.id));
  })
  .post('/answer', async (c) => {
    const store = c.get('store');
    const user = c.get('user');
    const parsed = AnswerSchema.safeParse(await c.req.json());
    if (!parsed.success) return c.json({ error: 'Invalid answer', details: parsed.error.issues }, 400);

    const result = await submitIntakeAnswer(new Anthropic(), store, user.id, parsed.data.stepId, parsed.data.reply);
    return c.json(result);
  })
  .post('/resume', async (c) => {
    const store = c.get('store');
    const user = c.get('user');

    const body = await c.req.parseBody();
    const file = body['resume'];
    if (!(file instanceof File)) return c.json({ error: 'Expected a "resume" file field (multipart/form-data).' }, 400);

    // Both halves of this path used to be interpolated raw: the user id (which comes from
    // `create-user --id`) and the extension (which comes from the uploaded filename, so from
    // the client). `resumePath` sanitizes both.
    const filePath = resumePath(user.id, extname(file.name));
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, Buffer.from(await file.arrayBuffer()));

    const { profile, extract } = await ingestResume(store, new Anthropic(), user.id, filePath);
    return c.json({ profile, extract });
  });
