/**
 * Reads Greenhouse's emailed one-time verification code straight from Gmail, so a live
 * batch doesn't stall waiting for a human to relay each one.
 *
 * Confirmed against real submissions (2026-07-27): Greenhouse asks for a fresh emailed
 * code on *every* application, not once per session — two consecutive Anthropic postings
 * each demanded their own. That makes hand-relaying the blocker on any unattended run.
 *
 * **No model call.** The code is a fixed-shape token in a templated email, so a regex is
 * deterministic, instant, and free where an LLM would add latency, cost, and a novel
 * failure mode for no benefit. If Greenhouse ever varies the format, revisit — but only
 * then.
 *
 * Talks to the Gmail REST API over plain `fetch` rather than pulling in `googleapis`,
 * which is a large dependency for the three endpoints this needs (token refresh, list,
 * get). Read-only scope: this can never send, modify, or delete mail.
 *
 * Credentials come from the environment and are set up once by `npm run gmail-auth` —
 * see that script for how to obtain them. If they're absent this module reports itself
 * unconfigured and the caller falls back to the file-based hand-off, which still works.
 */

const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me';

/** Read-only. Deliberately the narrowest scope that can read a message body. */
export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

export interface GmailCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

/** Reads credentials from the environment, or null if Gmail hasn't been set up. */
export function gmailCredentialsFromEnv(): GmailCredentials | null {
  const clientId = process.env['GMAIL_CLIENT_ID'];
  const clientSecret = process.env['GMAIL_CLIENT_SECRET'];
  const refreshToken = process.env['GMAIL_REFRESH_TOKEN'];
  if (!clientId || !clientSecret || !refreshToken) return null;
  return { clientId, clientSecret, refreshToken };
}

/**
 * Exchanges the long-lived refresh token for a short-lived access token. Not cached
 * across calls: a batch makes at most one of these per application, minutes apart, and a
 * stale-token bug would be far more annoying than one extra round trip.
 */
export async function getAccessToken(creds: GmailCredentials): Promise<string> {
  const response = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      refresh_token: creds.refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  if (!response.ok) {
    throw new Error(`Gmail token refresh failed (${response.status}): ${(await response.text()).slice(0, 200)}`);
  }
  const body = (await response.json()) as { access_token?: string };
  if (!body.access_token) throw new Error('Gmail token refresh returned no access_token');
  return body.access_token;
}

/** Gmail returns bodies base64url-encoded, sometimes split across MIME parts. */
function decodeBase64Url(data: string): string {
  return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

interface GmailPart {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailPart[];
}

/** Flattens a MIME tree to text, preferring text/plain but falling back to any part with data. */
function extractText(part: GmailPart | undefined): string {
  if (!part) return '';
  let out = '';
  if (part.body?.data) out += decodeBase64Url(part.body.data) + '\n';
  for (const child of part.parts ?? []) out += extractText(child);
  return out;
}

/**
 * Pulls the verification code out of a message body.
 *
 * Anchored on the words around it rather than matching a bare token, so it can't pick up
 * an unrelated string that happens to look code-shaped (a tracking id, a URL fragment).
 * Real observed codes were 8 mixed-case alphanumerics ("GpyjkmnI", "uaOoSNOT"); the
 * length range is widened a little either side rather than pinned exactly to 8, since one
 * sample of a format is not proof of its bounds.
 */
export function extractVerificationCode(body: string): string | null {
  const patterns = [
    // The real Greenhouse wording, verified against a live email: "Copy and paste this
    // code into the security code field on your application: GOm3Lf8V". Anchoring on the
    // colon matters — an earlier version allowed any run of non-alphanumerics between
    // "security code" and the capture, which happily matched the word "field" out of
    // "...security code field on your application..." and returned that as the code.
    /code[^:\n]{0,80}:\s*([A-Za-z0-9]{6,12})\b/i,
    /\bcode\s+is\s*:?\s*([A-Za-z0-9]{6,12})\b/i,
    /\b([A-Za-z0-9]{6,12})\b\s+is your (?:verification|security|confirmation) code/i,
  ];
  for (const re of patterns) {
    const candidate = body.match(re)?.[1];
    if (candidate && looksLikeCode(candidate)) return candidate;
  }
  return null;
}

/**
 * Rejects ordinary English words that a surrounding-text pattern can accidentally
 * capture. Every real code observed ("GpyjkmnI", "uaOoSNOT", "OO3ysdNM", "GOm3Lf8V") is
 * mixed-case and often carries digits, while the false positive that actually occurred
 * ("field") is plain lowercase — so requiring at least one uppercase letter or digit
 * separates them without needing a word list.
 */
function looksLikeCode(candidate: string): boolean {
  return /[A-Z0-9]/.test(candidate);
}

interface MessageListItem {
  id: string;
}

/**
 * Polls Gmail for a Greenhouse verification code that arrived *after* `sinceEpochMs`,
 * returning null if none shows up before `timeoutMs`.
 *
 * The `sinceEpochMs` cutoff is the important part: a code from a previous application is
 * still sitting in the inbox and is worse than useless — entering a stale code fails the
 * submission in a way that looks like a bug.
 *
 * Callers must anchor that cutoff at the moment they *click submit*, not at the moment
 * they notice the code prompt, and allow some slack. Greenhouse sends the email on the
 * click, but the prompt is only detected a few seconds later once the page settles, so a
 * cutoff taken at detection time is already *after* the email it wants. Gmail also stamps
 * `internalDate` to whole seconds (always `.000`), so a sub-second difference is enough to
 * discard the right message. Both together are what made a real run poll its full ten
 * minutes and find nothing while the correct email sat in the inbox the whole time.
 */
export async function findVerificationCodeOnce(
  creds: GmailCredentials,
  sinceEpochMs: number,
  log: (message: string) => void = () => undefined,
): Promise<string | null> {
  const accessToken = await getAccessToken(creds);
  const auth = { Authorization: `Bearer ${accessToken}` };
  const afterSeconds = Math.floor(sinceEpochMs / 1000);
  // Sender confirmed from a real code email: Greenhouse <no-reply@us.greenhouse-mail.io>,
  // subject "Security code for your application to <Company>". Kept as an OR with the
  // generic phrases rather than pinned to that one address, so a different ATS or a
  // changed sending domain still turns up rather than silently matching nothing.
  const query = `after:${afterSeconds} (from:greenhouse-mail.io OR "security code" OR "verification code")`;

  const listUrl = `${GMAIL_API}/messages?q=${encodeURIComponent(query)}&maxResults=10`;
  const listResponse = await fetch(listUrl, { headers: auth });
  if (!listResponse.ok) {
    log(`Gmail list failed (${listResponse.status})`);
    return null;
  }
  const list = (await listResponse.json()) as { messages?: MessageListItem[] };

  // Gmail returns newest first, so the first match is the most recent code.
  for (const message of list.messages ?? []) {
    const getResponse = await fetch(`${GMAIL_API}/messages/${message.id}?format=full`, { headers: auth });
    if (!getResponse.ok) continue;
    const full = (await getResponse.json()) as { internalDate?: string; payload?: GmailPart; snippet?: string };
    if (Number(full.internalDate ?? 0) < sinceEpochMs) continue;
    const code = extractVerificationCode(`${extractText(full.payload)}\n${full.snippet ?? ''}`);
    if (code) {
      log(`Found verification code in Gmail (sent ${new Date(Number(full.internalDate)).toISOString()}).`);
      return code;
    }
  }
  return null;
}

/**
 * Polls until a code arrives or `timeoutMs` elapses. Prefer `findVerificationCodeOnce`
 * when the caller wants to interleave other checks (as the apply loop does, so a
 * hand-relayed code can still override a stuck Gmail lookup).
 */
export async function waitForVerificationCode(
  creds: GmailCredentials,
  sinceEpochMs: number,
  timeoutMs: number,
  pollIntervalMs = 5_000,
  log: (message: string) => void = () => undefined,
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const code = await findVerificationCodeOnce(creds, sinceEpochMs, log).catch(() => null);
    if (code) return code;
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
  return null;
}

/**
 * Looks for an application-confirmation email from a company, as independent proof that a
 * submission actually landed.
 *
 * This exists because of a real, costly failure: 26 Ashby applications were recorded as
 * `submitted` purely because the submit button had been clicked without throwing. Ashby
 * gates submit behind invisible reCAPTCHA v3, which silently rejected the headless
 * sessions — no confirmation page, no error, no email, nothing on the page to distinguish
 * it from success. The inbox was the only source that knew the truth, and nothing was
 * consulting it.
 *
 * Deliberately generous in what it accepts: recent mail whose sender or subject mentions
 * the company AND reads like a confirmation. A missed confirmation costs a retry; a
 * falsely-claimed one costs an application — so the page-level checks stay strict and this
 * is the second chance, not the gate.
 */
export async function findApplicationConfirmation(
  creds: GmailCredentials,
  companyName: string,
  sinceEpochMs: number,
  log: (message: string) => void = () => undefined,
): Promise<{ from: string; subject: string } | null> {
  const accessToken = await getAccessToken(creds);
  const auth = { Authorization: `Bearer ${accessToken}` };
  const afterSeconds = Math.floor(sinceEpochMs / 1000);
  // First word only — "Common Room" mails as "Common Room Hiring Team" and Gmail's
  // exact-phrase matching on a full multi-word name misses more than it catches.
  const firstWord = companyName.split(/\s+/)[0] ?? companyName;
  const query = `after:${afterSeconds} (from:ashbyhq.com OR from:greenhouse-mail.io OR "${firstWord}")`;

  const listResponse = await fetch(`${GMAIL_API}/messages?q=${encodeURIComponent(query)}&maxResults=20`, { headers: auth });
  if (!listResponse.ok) {
    log(`Gmail confirmation lookup failed (${listResponse.status})`);
    return null;
  }
  const list = (await listResponse.json()) as { messages?: MessageListItem[] };

  const CONFIRMS = /thank you for applying|thanks for applying|application received|received your application|thank you for your interest|we've received/i;
  for (const message of list.messages ?? []) {
    const url = `${GMAIL_API}/messages/${message.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`;
    const getResponse = await fetch(url, { headers: auth });
    if (!getResponse.ok) continue;
    const full = (await getResponse.json()) as { internalDate?: string; payload?: { headers?: { name: string; value: string }[] } };
    if (Number(full.internalDate ?? 0) < sinceEpochMs) continue;
    const header = (name: string): string => full.payload?.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? '';
    const from = header('from');
    const subject = header('subject');
    if (new RegExp(escapeForRegExp(firstWord), 'i').test(`${from} ${subject}`) && CONFIRMS.test(subject)) {
      log(`Confirmation email found: "${subject}" — from ${from}`);
      return { from, subject };
    }
  }
  return null;
}

function escapeForRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
