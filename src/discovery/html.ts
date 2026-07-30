/**
 * HTML → plain text, for turning ATS job descriptions into something worth sending
 * to a model. Deliberately dependency-free and lossy: we want readable prose, not
 * a faithful DOM.
 *
 * Greenhouse returns `content` as HTML-entity-ESCAPED HTML (`&lt;p&gt;`), so entities
 * must be decoded before tags can be stripped. Decoding twice is intentional and
 * required — see `htmlToText`.
 */

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  hellip: '…',
  bull: '•',
  middot: '·',
  trade: '™',
  reg: '®',
  copy: '©',
  eacute: 'é',
};

/** Decode HTML entities: named (`&amp;`), decimal (`&#39;`), and hex (`&#x27;`). */
export function decodeEntities(input: string): string {
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, body: string) => {
    if (body.startsWith('#')) {
      const isHex = body[1] === 'x' || body[1] === 'X';
      const code = Number.parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
      if (Number.isNaN(code) || code < 0 || code > 0x10ffff) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

/**
 * Convert (possibly entity-escaped) HTML into plain text with paragraph breaks preserved.
 *
 * Runs `decodeEntities` twice by design. Greenhouse double-encodes: the JSON string
 * holds `&lt;p&gt;Hello &amp;amp; goodbye&lt;/p&gt;`. Pass one decodes to real tags
 * plus `&amp;`; the tag strip then runs against actual markup; pass two resolves the
 * inner entities into text. A single pass leaves literal `&amp;` in the output.
 */
export function htmlToText(html: string): string {
  let text = decodeEntities(html);

  // Drop non-content elements entirely, including their inner text.
  text = text.replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');

  // Structural tags become newlines so list items and paragraphs stay separated.
  text = text.replace(/<\s*(br|hr)\s*\/?\s*>/gi, '\n');
  text = text.replace(/<\s*\/?\s*(p|div|section|article|header|footer|ul|ol|table|tr|h[1-6]|blockquote)\b[^>]*>/gi, '\n');
  text = text.replace(/<\s*li\b[^>]*>/gi, '\n• ');
  text = text.replace(/<\s*\/\s*li\s*>/gi, '');
  text = text.replace(/<\s*(td|th)\b[^>]*>/gi, '\t');

  // Everything else goes away.
  text = text.replace(/<[^>]*>/g, '');

  text = decodeEntities(text);

  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Clamp text to a character budget on a word boundary. Keeps prompt sizes predictable. */
export function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > maxChars * 0.8 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}
