/**
 * Local model access, replacing the Anthropic API across this project (user request,
 * 2026-12-28: "whatever llm calls were being made online i want them done locally").
 *
 * Everything runs through Ollama's HTTP API on localhost rather than an in-process
 * runtime. The alternative was `node-llama-cpp` (GGUF loaded inside this process) or a
 * Python sidecar via the machine's Anaconda install, and Ollama wins on the things that
 * actually matter here: the model stays resident between runs so a scoring sweep doesn't
 * pay a cold start per batch, the same server already hosts the embedding model, and
 * nothing has to be rebuilt when a native module and a Node version disagree. It is one
 * process to run, and it was already installed and serving on this machine.
 *
 * **No network egress.** Every call in this module goes to 127.0.0.1. That is the point
 * of the refactor: postings, the user's resume and their answers stay on the machine.
 *
 * Cost model inverts compared to the Anthropic path. There is no per-token charge, so
 * the elaborate call-avoidance in MVP.md §4 is no longer about money — it is purely
 * about wall-clock. A local 8B answers in roughly a second; 2,000 postings is still well
 * over an hour of GPU time, so the deterministic pre-filters stay exactly as load-bearing
 * as they were, for a different reason.
 */

import { z } from 'zod';

/** Ollama's default bind address. Override only if the user runs it elsewhere. */
const OLLAMA_HOST = process.env['OLLAMA_HOST'] ?? 'http://127.0.0.1:11434';

/**
 * Generation model. Qwen3-8B at Q4 sits in ~5.2GB, comfortably inside this machine's
 * 12GB of VRAM with room for the embedding model beside it, and measured ~100 tok/s
 * generating. It also supports Ollama's `format` grammar constraint, which is what makes
 * structured extraction reliable rather than a parse-and-pray.
 */
export const GENERATION_MODEL = process.env['LOCAL_LLM_MODEL'] ?? 'qwen3:8b';

/**
 * Embedding model. 768 dimensions, returned already L2-normalized (verified: norm
 * 1.0000), so cosine similarity stays a plain dot product exactly as it was with MiniLM.
 * Chosen over the incumbent `all-MiniLM-L6-v2` because job descriptions are long,
 * jargon-dense documents where MiniLM's 256-token window truncates badly — see
 * `matching/embed.ts` for why that mattered enough to switch.
 */
export const EMBEDDING_MODEL = process.env['LOCAL_EMBED_MODEL'] ?? 'embeddinggemma';

/**
 * How long Ollama keeps a model resident after a call. The measured cold start is ~5s
 * against ~0.5s of actual inference, so an expired model between postings would dominate
 * a sweep. Thirty minutes covers a full corpus run plus the user reading the results and
 * asking for another.
 */
const KEEP_ALIVE = '30m';

/** Long because a cold first call pays model load; later calls return in ~1s. */
const REQUEST_TIMEOUT_MS = 180_000;

export class LocalModelError extends Error {
  constructor(
    message: string,
    override readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'LocalModelError';
  }
}

interface ChatOptions {
  system: string;
  prompt: string;
  model?: string;
  /** Qwen3 is a hybrid reasoning model. Thinking improves hard judgments and costs seconds. */
  think?: boolean;
  temperature?: number;
  /** Context window. Job descriptions run long; the default 4k silently truncates them. */
  contextTokens?: number;
  maxTokens?: number;
}

interface OllamaChatResponse {
  message?: { content?: string };
  /** `'length'` when generation stopped at `num_predict` rather than finishing. */
  done_reason?: string;
  error?: string;
}

async function postOllama<T>(path: string, body: unknown): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${OLLAMA_HOST}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new LocalModelError(`Ollama ${path} returned ${response.status}: ${detail.slice(0, 300)}`);
    }
    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof LocalModelError) throw error;
    const hint =
      (error as Error).name === 'AbortError'
        ? `timed out after ${REQUEST_TIMEOUT_MS / 1000}s`
        : `could not reach Ollama at ${OLLAMA_HOST} — is it running? (\`ollama serve\`)`;
    throw new LocalModelError(`Ollama ${path} failed: ${hint}`, error);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Chat completion constrained to a Zod schema, the local counterpart of the Anthropic
 * SDK's `messages.parse` + `zodOutputFormat` that every call site in this project used.
 *
 * The constraint is real, not a prompt request: Ollama compiles the JSON Schema into a
 * GBNF grammar and the sampler can only emit tokens the grammar allows, so malformed
 * JSON is structurally impossible. What *is* still possible is well-formed JSON that
 * fails a Zod refinement the grammar can't express (a string that must parse as a date,
 * an enum narrowed after the fact), which is why the Zod parse still runs and retries.
 *
 * `io: 'input'` matters: Zod v4 emits a different schema for input vs output when a type
 * has defaults or transforms, and the model is producing the *input* to the parse.
 */
export async function chatJson<T>(schema: z.ZodType<T>, options: ChatOptions): Promise<T> {
  const jsonSchema = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });

  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await postOllama<OllamaChatResponse>('/api/chat', {
      model: options.model ?? GENERATION_MODEL,
      stream: false,
      think: options.think ?? false,
      format: jsonSchema,
      keep_alive: KEEP_ALIVE,
      options: {
        temperature: options.temperature ?? 0,
        num_ctx: options.contextTokens ?? 8192,
        ...(options.maxTokens ? { num_predict: options.maxTokens } : {}),
      },
      messages: [
        { role: 'system', content: options.system },
        {
          role: 'user',
          // On a retry, say what was wrong instead of resending the identical prompt and
          // hoping temperature 0 lands somewhere else — it won't.
          content:
            attempt === 0
              ? options.prompt
              : `${options.prompt}\n\nYour previous response did not satisfy the required schema (${String(lastError).slice(0, 200)}). Return only valid JSON matching it.`,
        },
      ],
    });

    const content = response.message?.content;
    if (!content) throw new LocalModelError('Ollama returned an empty message.');

    // A grammar-constrained response can still be cut off mid-string by `num_predict`,
    // which surfaces as a bare "Unterminated string in JSON" that says nothing about the
    // real cause. Retrying is pointless — at temperature 0 it truncates identically — so
    // name the actual problem and the knob that fixes it.
    if (response.done_reason === 'length') {
      throw new LocalModelError(
        `Local model hit its output limit (${options.maxTokens ?? 'default'} tokens) and returned truncated JSON. ` +
          `Raise \`maxTokens\` for this call or ask for fewer fields.`,
      );
    }

    try {
      return schema.parse(JSON.parse(content));
    } catch (error) {
      lastError = error;
    }
  }
  throw new LocalModelError(
    `Local model output did not match the expected schema after 2 attempts: ${String(lastError).slice(0, 400)}`,
  );
}

/** Unconstrained generation, for the one call that wants prose rather than a record. */
export async function chatText(options: ChatOptions): Promise<string> {
  const response = await postOllama<OllamaChatResponse>('/api/chat', {
    model: options.model ?? GENERATION_MODEL,
    stream: false,
    think: options.think ?? false,
    keep_alive: KEEP_ALIVE,
    options: {
      temperature: options.temperature ?? 0.3,
      num_ctx: options.contextTokens ?? 8192,
      ...(options.maxTokens ? { num_predict: options.maxTokens } : {}),
    },
    messages: [
      { role: 'system', content: options.system },
      { role: 'user', content: options.prompt },
    ],
  });
  const content = response.message?.content?.trim();
  if (!content) throw new LocalModelError('Ollama returned an empty message.');
  return content;
}

/**
 * Embeds a batch in one request. Ollama's `/api/embed` takes an array and runs it as a
 * batch on the GPU, which is several times faster than the same texts one at a time —
 * worth caring about when embedding a few thousand postings.
 */
export async function embedMany(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  const response = await postOllama<{ embeddings?: number[][] }>('/api/embed', {
    model: EMBEDDING_MODEL,
    input: texts,
    keep_alive: KEEP_ALIVE,
  });
  const embeddings = response.embeddings;
  if (!embeddings || embeddings.length !== texts.length) {
    throw new LocalModelError(`Expected ${texts.length} embeddings, got ${embeddings?.length ?? 0}.`);
  }
  return embeddings;
}

export async function embedOne(text: string): Promise<number[]> {
  const [vector] = await embedMany([text]);
  if (!vector) throw new LocalModelError('Embedding returned no vector.');
  return vector;
}

/** Dot product. Both models return unit vectors, so this *is* cosine similarity. */
export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) dot += (a[i] ?? 0) * (b[i] ?? 0);
  return dot;
}

/**
 * Fails fast with an actionable message rather than letting every call site discover
 * separately that a model was never pulled. Called once at the start of anything that
 * will make many calls — a sweep that dies on posting 400 of 2,000 because a model name
 * was wrong has wasted a lot of GPU time.
 */
export async function ensureModelsAvailable(models: string[] = [GENERATION_MODEL, EMBEDDING_MODEL]): Promise<void> {
  let tags: { models?: { name?: string }[] };
  try {
    const response = await fetch(`${OLLAMA_HOST}/api/tags`, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`status ${response.status}`);
    tags = (await response.json()) as typeof tags;
  } catch (error) {
    throw new LocalModelError(
      `Ollama is not reachable at ${OLLAMA_HOST}. Start it with \`ollama serve\` (or launch the Ollama app) and try again.`,
      error,
    );
  }

  // Ollama reports `qwen3:8b` but accepts a bare `qwen3` that resolves to :latest, so
  // compare on the base name too rather than demanding an exact tag match.
  const present = new Set((tags.models ?? []).flatMap((m) => (m.name ? [m.name, m.name.split(':')[0] ?? m.name] : [])));
  const missing = models.filter((m) => !present.has(m) && !present.has(m.split(':')[0] ?? m));
  if (missing.length > 0) {
    throw new LocalModelError(
      `Model${missing.length > 1 ? 's' : ''} not pulled: ${missing.join(', ')}.\n` +
        missing.map((m) => `  ollama pull ${m}`).join('\n'),
    );
  }
}

/**
 * Loads a model into VRAM without generating anything, so the first real call doesn't
 * pay the ~5s load. Worth calling before a sweep; pointless otherwise.
 */
export async function warmUp(model: string = GENERATION_MODEL): Promise<void> {
  await postOllama('/api/chat', { model, messages: [], keep_alive: KEEP_ALIVE });
}
