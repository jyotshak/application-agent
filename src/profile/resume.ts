/**
 * Resume → structured profile fields.
 *
 * Sends the PDF straight to Claude as an inline base64 `document` content block rather
 * than a local PDF-text-extraction library or the Files API. Resumes are small (well
 * under the ~32MB base64 request-body practical limit) and are parsed once per user, so
 * the Files API's upload-then-reference indirection buys nothing here — and skipping a
 * parsing library avoids a whole class of "which layout does this library mishandle"
 * bugs. Claude reads the PDF directly, layout and all.
 *
 * The extraction schema deliberately excludes every field MVP.md §2.2 calls a factual
 * gate (years of experience, work authorization, sponsorship, salary, clearance). A
 * resume is the user's own document, so schooling and work history taken from it are
 * "what the user told us" — but a resume is not a reliable, current answer to "do you
 * need visa sponsorship today", so those stay unset here and are asked directly in
 * `intake.ts`. This is enforced by the schema shape, not a prompt instruction: the model
 * has no field to put a sponsorship guess into even if it wanted to.
 */

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import { EducationSchema, WorkHistoryEntrySchema } from './schema.ts';

/** One-time, high-value extraction from an arbitrary resume layout — worth Sonnet's cost. */
const RESUME_MODEL = 'claude-sonnet-5';

const ResumeExtractSchema = z.object({
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  linkedin: z.string().nullable(),
  github: z.string().nullable(),
  website: z.string().nullable(),
  currentLocation: z.string().nullable(),
  education: z.array(EducationSchema),
  workHistory: z.array(WorkHistoryEntrySchema),
});
export type ResumeExtract = z.infer<typeof ResumeExtractSchema>;

const SYSTEM_PROMPT = `You extract contact info, education, and work history from a resume PDF.

Rules:
- Only extract what the document actually states. Leave a field null (or an empty array) rather than inferring, estimating, or guessing.
- Do not compute or infer years of experience, seniority, or anything not explicitly present as text.
- Preserve dates in whatever format the resume uses (e.g. "Jun 2021", "2021", "06/2021") — do not normalize or reformat them.
- "highlights" for a work history entry are the bullet points under that role, verbatim or lightly condensed — do not invent accomplishments not stated.`;

export async function parseResume(filePath: string, client = new Anthropic()): Promise<ResumeExtract> {
  const fileBytes = await readFile(filePath);

  const response = await client.messages.parse({
    model: RESUME_MODEL,
    max_tokens: 8_000,
    system: SYSTEM_PROMPT,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'document',
            source: {
              type: 'base64',
              media_type: 'application/pdf',
              data: fileBytes.toString('base64'),
            },
            title: basename(filePath),
          },
          {
            type: 'text',
            text: 'Extract this resume into the requested structure.',
          },
        ],
      },
    ],
    output_config: {
      format: zodOutputFormat(ResumeExtractSchema),
    },
  });

  if (!response.parsed_output) {
    throw new Error('Resume parsing failed: model response did not match the expected schema.');
  }
  return response.parsed_output;
}
