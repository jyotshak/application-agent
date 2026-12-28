/**
 * Resume → structured profile fields.
 *
 * Runs on the local model (2026-12-28). This one call did not simply re-point: it used
 * to hand the PDF to Claude as a base64 `document` block and let a multimodal model read
 * the layout directly, and a locally-served Qwen3 is text-only. So the PDF now goes
 * through `matching/pdf.ts` first, which reconstructs lines from glyph positions. That is
 * a real capability loss on exotic layouts — a scanned resume now fails loudly instead of
 * being read — and the honest trade for keeping the user's resume on their own machine.
 *
 * The extraction schema deliberately excludes every field MVP.md §2.2 calls a factual
 * gate (years of experience, work authorization, sponsorship, salary, clearance). A
 * resume is the user's own document, so schooling and work history taken from it are
 * "what the user told us" — but a resume is not a reliable, current answer to "do you
 * need visa sponsorship today", so those stay unset here and are asked directly in
 * `intake.ts`. This is enforced by the schema shape, not a prompt instruction: the model
 * has no field to put a sponsorship guess into even if it wanted to.
 */

import { z } from 'zod';
import { chatJson } from '../llm/ollama.ts';
import { extractPdfText } from '../matching/pdf.ts';
import { EducationSchema, WorkHistoryEntrySchema } from './schema.ts';

const ResumeExtractSchema = z.object({
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  linkedin: z.string().nullable(),
  github: z.string().nullable(),
  website: z.string().nullable(),
  currentLocation: z.string().nullable(),
  education: z.array(EducationSchema).max(8),
  workHistory: z.array(WorkHistoryEntrySchema).max(12),
});
export type ResumeExtract = z.infer<typeof ResumeExtractSchema>;

const SYSTEM_PROMPT = `You extract contact info, education, and work history from a resume PDF.

Rules:
- Only extract what the document actually states. Leave a field null (or an empty array) rather than inferring, estimating, or guessing.
- Do not compute or infer years of experience, seniority, or anything not explicitly present as text.
- Preserve dates in whatever format the resume uses (e.g. "Jun 2021", "2021", "06/2021") — do not normalize or reformat them.
- "highlights" for a work history entry are the bullet points under that role, verbatim or lightly condensed — do not invent accomplishments not stated.`;

export async function parseResume(filePath: string): Promise<ResumeExtract> {
  return chatJson(ResumeExtractSchema, {
    system: SYSTEM_PROMPT,
    prompt: `Extract this resume into the requested structure.\n\n${(await extractPdfText(filePath)).slice(0, 14_000)}`,
    contextTokens: 8192,
    // Work-history highlights are quoted near-verbatim, so this is the longest output any
    // call in this project asks for. The bounded arrays in the schema stop it running away.
    maxTokens: 4_000,
  });
}
