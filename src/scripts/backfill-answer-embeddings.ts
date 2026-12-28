/**
 * Recomputes missing question vectors on `generic_reusable` answer-bank entries.
 *
 *   npm run backfill:embeddings              # every user
 *   npm run backfill:embeddings -- --user india
 *   npm run backfill:embeddings -- --dry-run
 *
 * Exists because of the invalidation bug fixed on 2026-08-14 (MVP.md §6.5): the stored
 * vector is of the *question*, but `updateAnswer` cleared it whenever the *answer* text
 * changed. Every entry whose answer was ever edited in the UI lost a perfectly valid
 * vector, and nothing recomputed it — `listReusableGenericAnswers` requires a non-null
 * embedding, so those entries silently stopped being candidates for near-duplicate reuse.
 * They'd never come back on their own: the PATCH route only re-embeds after a *question*
 * edit, which is the case that legitimately invalidates.
 *
 * Purely additive and idempotent — writes only where `embedding IS NULL`, never
 * overwrites an existing vector, never touches question/answer/category/`updatedAt`.
 * Safe to re-run. Local model only: no Anthropic API calls, no cost, works offline once
 * the model is cached.
 *
 * Deliberately skips `company_specific` and unclassified entries. Those are not supposed
 * to carry a vector — only `generic_reusable` is ever reused across questions (§6.5), and
 * giving the others one would quietly widen what can be auto-reused.
 *
 * Also refuses structured-fact labels ("Degree", "Field of Study", "Current Company",
 * "University or School Attended"), which the first dry run found sitting in the bank as
 * `generic_reusable` — the same misclassification behind the live Plaid incident in
 * `structuredFreeTextFact`'s doc comment. They are inert today precisely *because* they
 * have no vector; step 0 answers those labels straight from the profile before the answer
 * bank is consulted, so a vector could never produce a useful match, only a false one.
 * And they are the worst possible case for it: MiniLM encodes register more strongly than
 * meaning (§6.5), and these are short formal HR labels that look alike to it. Backfilling
 * them would arm a risk that is currently dormant. Reported, not embedded.
 */

import 'dotenv/config';
import { parseArgs } from 'node:util';
import { embed, isStructuredFactLabel } from '../apply/freetext.ts';
import { defaultStore } from '../profile/store.ts';

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      user: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
    },
  });

  const store = defaultStore();
  const missing = store.listAnswersMissingEmbedding(values.user);

  if (missing.length === 0) {
    console.log('Nothing to backfill — every generic_reusable entry already has a question vector.');
    store.close();
    return;
  }

  const structured = missing.filter((entry) => isStructuredFactLabel(entry.question));
  const embeddable = missing.filter((entry) => !isStructuredFactLabel(entry.question));

  const scope = values.user ? `user "${values.user}"` : 'all users';
  console.log(`${missing.length} generic_reusable ${missing.length === 1 ? 'entry' : 'entries'} in ${scope} missing a question vector.\n`);

  const preview = (text: string): string => (text.length > 55 ? `${text.slice(0, 55)}...` : text);

  let done = 0;
  for (const entry of embeddable) {
    // The question, not the answer — that's what both readers compare against.
    if (values['dry-run']) {
      console.log(`  would embed  ${entry.userId.padEnd(9)} "${preview(entry.question)}"`);
      continue;
    }
    store.setAnswerEmbedding(entry.id, entry.userId, await embed(entry.question));
    done++;
    console.log(`  embedded     ${entry.userId.padEnd(9)} "${preview(entry.question)}"`);
  }

  for (const entry of structured) {
    console.log(`  SKIPPED      ${entry.userId.padEnd(9)} "${preview(entry.question)}"  — structured fact, see below`);
  }

  if (values['dry-run']) {
    console.log(`\nDry run — nothing written. ${embeddable.length} would be embedded. Drop --dry-run to apply.`);
  } else if (done === 0) {
    console.log(`\nNothing to backfill — every entry missing a vector is one that shouldn't have had one.`);
  } else {
    console.log(`\nBackfilled ${done} ${done === 1 ? 'entry' : 'entries'}. They are candidates for near-duplicate reuse again.`);
  }

  if (structured.length > 0) {
    console.log(
      `\n${structured.length} ${structured.length === 1 ? 'entry is' : 'entries are'} classified generic_reusable but ask for a structured\n` +
        `profile fact. Step 0 (structuredFreeTextFact) answers those labels from the profile\n` +
        `before the answer bank is consulted, so a vector could only ever cause a false match.\n` +
        `Left inert on purpose. The real fix is reclassifying them in the answer-bank UI, or\n` +
        `deleting them — they are not doing any work where they are.`,
    );
  }
  store.close();
}

main().catch((error: unknown) => {
  console.error('\nBackfill failed:', error);
  process.exitCode = 1;
});
