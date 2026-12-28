/**
 * Phase 2 CLI: run conversational intake for one user.
 *
 * This is a terminal stand-in for what Phase 7's Expo chat screen will eventually
 * call — same `runIntake` engine, different front end. Building the CLI first (rather
 * than waiting for the app) is how Phase 2 gets tested by an actual user before there's
 * any UI to build it against.
 *
 *   npm run intake -- --resume ~/Downloads/resume.pdf
 *   npm run intake -- --user friend-1 --resume ./friend-resume.pdf
 *   npm run intake                      # resume run: only asks what's still missing
 */

import 'dotenv/config';
import { parseArgs } from 'node:util';
import { runIntake } from '../profile/intake.ts';
import { defaultStore } from '../profile/store.ts';
import { ensureModelsAvailable } from '../llm/ollama.ts';

function parseCliArgs(): { user: string; resume: string | null } {
  const { values } = parseArgs({
    options: {
      user: { type: 'string', default: 'default' },
      resume: { type: 'string' },
    },
  });
  return { user: values.user ?? 'default', resume: values.resume ?? null };
}

async function main(): Promise<void> {
  // Replaces the old ANTHROPIC_API_KEY check: intake now runs on the local model, so
  // the thing that has to be up is Ollama, not a billing account.
  await ensureModelsAvailable();

  const args = parseCliArgs();
  console.log(`Intake for user "${args.user}"\n`);

  const store = defaultStore();
  try {
    await runIntake({
      userId: args.user,
      store,
      ...(args.resume ? { resumePath: args.resume } : {}),
    });
  } finally {
    store.close();
  }
}

main().catch((error: unknown) => {
  console.error(`\nIntake failed: ${(error as Error).message}`);
  process.exitCode = 1;
});
