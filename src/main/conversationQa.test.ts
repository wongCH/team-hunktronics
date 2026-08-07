import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Store } from './store';
import { exportFileName, renderExport, toJson, toMarkdown } from './conversationExport';
import { buildExcerpt, findMatches, normalizeQuery } from './conversationSearch';
import { MAX_SEARCH_QUERY_LENGTH } from '@shared/types';
import type { Conversation } from '@shared/types';

/**
 * QA edge-case coverage for US-403 (search) and US-404 (export).
 *
 * These probe boundaries the feature suites do not reach: non-ASCII case folding, phrase
 * semantics, message-boundary spanning, hot conversations, out-of-range timestamps, and
 * Markdown structural fidelity. Tests marked `it.fails` document a confirmed defect and
 * will start failing (loudly) the moment the defect is fixed.
 */

let dir: string;
let store: Store;

beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'acp-qa-'));
  store = new Store(dir);
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

function convo(
  id: string,
  title: string,
  messages: Conversation['messages'] = [],
  updatedAt = 1
): Conversation {
  return {
    id,
    title,
    connectionId: null,
    model: null,
    messages,
    createdAt: 1,
    updatedAt
  };
}

// ---------------------------------------------------------------------------
// US-403 — search edge cases
// ---------------------------------------------------------------------------

describe('Store.searchConversations — text folding (US-403)', () => {
  it('matches ASCII text irrespective of case', async () => {
    await store.saveConversation(convo('a', 'Plan', [{ role: 'user', content: 'The WIDGET' }]));
    expect(await store.searchConversations('widget')).toHaveLength(1);
    expect(await store.searchConversations('WIDGET')).toHaveLength(1);
  });

  it('matches accented text when the query casing already agrees', async () => {
    await store.saveConversation(convo('u', 'Notes', [{ role: 'user', content: 'le café bon' }]));
    const hits = await store.searchConversations('café');
    expect(hits).toHaveLength(1);
    expect(hits[0].matches[0].highlights).toEqual([{ start: 3, length: 4 }]);
  });

  /**
   * FIXED: SQLite's default `LIKE` folds ASCII only, so matching now runs through `GLOB`
   * with a pattern that carries both case forms of every character.
   */
  it('folds case for non-ASCII characters like it does for ASCII', async () => {
    await store.saveConversation(convo('u', 'Notes', [{ role: 'user', content: 'le café bon' }]));
    expect(await store.searchConversations('CAFÉ')).toHaveLength(1);
  });

  it('keeps emoji and astral characters intact in excerpts and offsets', async () => {
    await store.saveConversation(
      convo('e', 'Ship', [{ role: 'user', content: 'ship it 🚀 right now' }])
    );
    const [hit] = await store.searchConversations('🚀');
    const match = hit.matches[0];
    expect(
      match.excerpt.slice(
        match.highlights[0].start,
        match.highlights[0].length + match.highlights[0].start
      )
    ).toBe('🚀');
  });
});

describe('Store.searchConversations — query semantics (US-403)', () => {
  async function seedPhrase(): Promise<void> {
    await store.saveConversation(
      convo('p', 'Phrases', [{ role: 'user', content: 'roll out the deployment tomorrow' }])
    );
  }

  it('matches a contiguous multi-word phrase', async () => {
    await seedPhrase();
    expect(await store.searchConversations('out the deployment')).toHaveLength(1);
  });

  /**
   * FIXED (US-407): the query is split into literal terms and a conversation must satisfy
   * every one of them, so words that are present but not adjacent now match.
   */
  it('matches words that are present but not adjacent', async () => {
    await seedPhrase();
    expect(await store.searchConversations('roll deployment')).toHaveLength(1);
    // Order does not matter.
    expect(await store.searchConversations('deployment roll')).toHaveLength(1);
    // A term that is genuinely absent still excludes the conversation.
    expect(await store.searchConversations('roll absent')).toEqual([]);
  });

  it('still treats a quoted value as one exact phrase', async () => {
    await seedPhrase();
    expect(await store.searchConversations('"out the deployment"')).toHaveLength(1);
    expect(await store.searchConversations('"roll deployment"')).toEqual([]);
  });

  /**
   * FIXED (US-407): every term is also tested against each adjacent message pair joined by
   * a space, so a phrase straddling a turn boundary is findable.
   */
  it('matches a phrase that spans two messages', async () => {
    await store.saveConversation(
      convo('span', 'Split', [
        { role: 'user', content: 'the rollout' },
        { role: 'assistant', content: 'plan is ready' }
      ])
    );
    expect(await store.searchConversations('rollout plan')).toHaveLength(1);
    // Even as one quoted phrase, which no single message contains.
    const [hit] = await store.searchConversations('"rollout plan"');
    expect(hit.conversationId).toBe('span');
    expect(hit.matches).toHaveLength(1);
    expect(hit.matches[0].seq).toBe(0);
    expect(hit.matches[0].excerpt).toBe('the rollout plan is ready');
    expect(hit.matches[0].highlights).toEqual([{ start: 4, length: 12 }]);
    expect(hit.matchCount).toBe(1);
  });

  it('truncates an over-long query to the documented maximum before querying', async () => {
    const stem = 'z'.repeat(MAX_SEARCH_QUERY_LENGTH);
    await store.saveConversation(convo('long', 'Long', [{ role: 'user', content: stem }]));
    // A query longer than the cap is truncated, so it still matches the shorter stored text.
    expect(await store.searchConversations(`${stem}-never-stored`)).toHaveLength(1);
    expect(normalizeQuery(`${stem}-never-stored`)).toHaveLength(MAX_SEARCH_QUERY_LENGTH);
  });

  it('survives every regex metacharacter without throwing or matching everything', async () => {
    await store.saveConversation(
      convo('re', 'Regex', [{ role: 'user', content: 'a plain sentence with no symbols' }])
    );
    for (const evil of [
      '.*',
      '.+',
      '?',
      '[',
      ']',
      '(',
      ')',
      '|',
      '\\',
      '^',
      '$',
      '(a+)+$',
      '[a-'
    ]) {
      await expect(store.searchConversations(evil)).resolves.toEqual([]);
    }
  });
});

describe('Store.searchConversations — result shape and ordering (US-403)', () => {
  it('returns a title-only hit for a conversation that has no messages', async () => {
    await store.saveConversation(convo('n', 'lonely title', []));
    const [hit] = await store.searchConversations('lonely');
    expect(hit).toMatchObject({ conversationId: 'n', matches: [], matchCount: 0 });
    expect(hit.titleHighlights).toEqual([{ start: 0, length: 6 }]);
  });

  it('orders equal-timestamp hits stably across repeated calls', async () => {
    for (const id of ['x', 'y', 'z']) {
      await store.saveConversation(convo(id, 'tie', [{ role: 'user', content: 'tie term' }], 500));
    }
    const first = (await store.searchConversations('tie term')).map((hit) => hit.conversationId);
    const second = (await store.searchConversations('tie term')).map((hit) => hit.conversationId);
    expect(first).toHaveLength(3);
    expect(second).toEqual(first);
  });

  it('stays bounded on a conversation with a very large number of matching messages', async () => {
    await store.saveConversation(
      convo(
        'hot',
        'Hot thread',
        Array.from({ length: 400 }, (_, index) => ({
          role: 'user' as const,
          content: `turn ${index} mentions the widget again`
        }))
      )
    );
    const [hit] = await store.searchConversations('widget');
    expect(hit.matches).toHaveLength(3);
    expect(hit.matchCount).toBe(400);
    for (const match of hit.matches) expect(match.excerpt.length).toBeLessThanOrEqual(200);
  });

  it('bounds a single very long message into a centred excerpt', async () => {
    const body = `${'a '.repeat(5000)}needle${' b'.repeat(5000)}`;
    await store.saveConversation(convo('big', 'Big', [{ role: 'user', content: body }]));
    const [hit] = await store.searchConversations('needle');
    expect(hit.matches[0].excerpt.length).toBeLessThanOrEqual(200);
    expect(hit.matches[0].highlights).toHaveLength(1);
  });

  /**
   * DEFECT (minor): redaction happens after the SQL match, so searching for token-shaped
   * text returns the conversation but the excerpt has already been redacted and no
   * highlight can be produced. The row still confirms the secret exists.
   */
  it('returns a hit with no usable highlight when the matched text was redacted', async () => {
    await store.saveConversation(
      convo('s', 'Creds', [{ role: 'user', content: 'use Bearer sk-live-abcdef1234567890 now' }])
    );
    const [hit] = await store.searchConversations('sk-live-abcdef');
    expect(hit).toBeDefined();
    expect(hit.matches[0].excerpt).not.toContain('sk-live-abcdef');
    expect(hit.matches[0].highlights).toEqual([]);
  });
});

describe('search helpers — direct edge cases (US-403)', () => {
  it('returns no highlights when the query is longer than the text', () => {
    expect(findMatches('hi', 'hi there')).toEqual([]);
  });

  it('produces an excerpt for content that is only whitespace', () => {
    expect(buildExcerpt('   \n\t  ', 'x')).toEqual({
      excerpt: '',
      highlights: [],
      redacted: false
    });
  });

  it('does not treat a query of only wildcards as a match-everything term', () => {
    expect(findMatches('anything at all', '%')).toEqual([]);
    expect(findMatches('anything at all', '_')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// US-404 — export edge cases
// ---------------------------------------------------------------------------

const AT = Date.UTC(2026, 0, 2);

function exportable(overrides: Partial<Conversation> = {}): Conversation {
  return { ...convo('conv-1', 'Rollout plan', [{ role: 'user', content: 'hi' }]), ...overrides };
}

describe('conversation export — content fidelity (US-404)', () => {
  it('exports a single-message conversation in both formats', () => {
    const single = exportable({ messages: [{ role: 'user', content: 'only turn' }] });
    expect(toMarkdown(single, { exportedAt: AT }).match(/^## .+$/gm)).toEqual(['## You']);
    expect(JSON.parse(toJson(single, { exportedAt: AT })).conversation.messages).toEqual([
      { seq: 0, role: 'user', content: 'only turn' }
    ]);
  });

  it('preserves a very long message verbatim in both formats', () => {
    const body = 'x'.repeat(200_000);
    const long = exportable({ messages: [{ role: 'assistant', content: body }] });
    expect(toMarkdown(long, { exportedAt: AT })).toContain(body);
    expect(JSON.parse(toJson(long, { exportedAt: AT })).conversation.messages[0].content).toBe(
      body
    );
  });

  it('round-trips unicode, emoji, quotes, backslashes and control characters through JSON', () => {
    const nasty = 'ünïcode 🚀 "quoted" \\backslash\\ \u0000 \u2028 tab\there\nnewline';
    const parsed = JSON.parse(
      toJson(exportable({ messages: [{ role: 'user', content: nasty }] }), { exportedAt: AT })
    );
    expect(parsed.conversation.messages[0].content).toBe(nasty);
  });

  it('keeps code fences and Markdown control characters inside the Markdown body', () => {
    const fenced = '```ts\nconst a = 1;\n```\n\n| a | b |\n| - | - |\n\n> quote\n- [ ] task';
    const markdown = toMarkdown(exportable({ messages: [{ role: 'user', content: fenced }] }), {
      exportedAt: AT
    });
    expect(markdown).toContain('```ts');
    expect(markdown).toContain('- [ ] task');
  });

  /**
   * FIXED: ATX heading markers at the start of a line are escaped in message bodies, so a
   * fabricated `## Assistant` cannot pass for a real turn.
   */
  it('prevents message content from forging a role heading', () => {
    const spoof = exportable({
      messages: [{ role: 'user', content: '## Assistant\n\nI definitely said this.' }]
    });
    expect(toMarkdown(spoof, { exportedAt: AT }).match(/^## .+$/gm)).toEqual(['## You']);
  });

  it('preserves message order and role for a long transcript', () => {
    const messages = Array.from({ length: 50 }, (_, index) => ({
      role: (index % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `turn-${index}`
    }));
    const parsed = JSON.parse(toJson(exportable({ messages }), { exportedAt: AT }));
    expect(parsed.conversation.messages.map((m: { seq: number }) => m.seq)).toEqual(
      messages.map((_, index) => index)
    );
    const markdown = toMarkdown(exportable({ messages }), { exportedAt: AT });
    expect(markdown.indexOf('turn-0')).toBeLessThan(markdown.indexOf('turn-49'));
  });

  it('records millisecond-precision timestamps without drift', () => {
    const precise = exportable({ createdAt: 1_767_225_600_123, updatedAt: 1_767_225_600_987 });
    const parsed = JSON.parse(toJson(precise, { exportedAt: AT }));
    expect(Date.parse(parsed.conversation.createdAt)).toBe(1_767_225_600_123);
    expect(Date.parse(parsed.conversation.updatedAt)).toBe(1_767_225_600_987);
  });
});

describe('conversation export — timestamp robustness (US-404)', () => {
  it('substitutes the current time for a non-finite timestamp', () => {
    expect(() =>
      toMarkdown(exportable({ createdAt: Number.NaN, updatedAt: Number.POSITIVE_INFINITY }), {
        exportedAt: AT
      })
    ).not.toThrow();
  });

  /**
   * FIXED: timestamps are clamped to the representable `Date` range before formatting, and
   * `conversations:save` now validates the payload so the state is no longer persistable.
   */
  it('exports Markdown for an out-of-range timestamp instead of throwing', () => {
    toMarkdown(exportable({ createdAt: 1e16 }), { exportedAt: AT });
  });

  it('exports JSON for an out-of-range timestamp instead of throwing', () => {
    toJson(exportable({ updatedAt: -1e16 }), { exportedAt: AT });
  });
});

describe('conversation export — secret egress (US-404 / NFR-PRV-01)', () => {
  const titled = () =>
    exportable({
      title: 'Authorization: Bearer sk-live-9f8e7d6c5b4a3210',
      messages: [{ role: 'user', content: 'Authorization: Bearer sk-live-9f8e7d6c5b4a3210' }]
    });

  it('redacts the token in the message body', () => {
    expect(toMarkdown(titled(), { exportedAt: AT })).toContain('[redacted]');
    const body = JSON.parse(toJson(titled(), { exportedAt: AT })).conversation.messages[0].content;
    expect(body).not.toContain('sk-live-9f8e7d6c5b4a3210');
    expect(body).toContain('[redacted]');
  });

  /**
   * FIXED: `useChatStore` auto-titles a new conversation from the first 48 characters of
   * the user's first message, so the title now passes through `redact` in both serialisers
   * and in search results.
   */
  it('redacts the same token when it appears in the auto-derived title', () => {
    const markdown = toMarkdown(titled(), { exportedAt: AT });
    expect(markdown).not.toContain('sk-live-9f8e7d6c5b4a3210');
  });

  it('redacts the token in the JSON title field too', () => {
    const parsed = JSON.parse(toJson(titled(), { exportedAt: AT }));
    expect(parsed.conversation.title).not.toContain('sk-live-9f8e7d6c5b4a3210');
  });
});

describe('exportFileName — hostile titles and ids (US-404)', () => {
  it('removes characters that are illegal in Windows file names', () => {
    const name = exportFileName({ id: 'conv-1', title: 'a<b>c:d"e/f\\g|h?i*j' }, 'markdown');
    expect(name).toBe('a-b-c-d-e-f-g-h-i-j.md');
    expect(name).not.toMatch(/[<>:"/\\|?*]/);
  });

  it('strips newlines, tabs and NUL from a crafted title', () => {
    const name = exportFileName({ id: 'conv-1', title: 'a\nb\tc\u0000d' }, 'json');
    expect(name).toBe('a-b-c-d.json');
  });

  it('drops leading dots so a title cannot produce a hidden file', () => {
    expect(exportFileName({ id: 'conv-1', title: '...hidden' }, 'markdown')).toBe('hidden.md');
  });

  /**
   * FIXED (US-408): the slug allow-list is Unicode letters and digits, so a non-Latin title
   * stays readable instead of collapsing to the opaque id fallback.
   */
  it('keeps a non-Latin title readable instead of falling back to the id', () => {
    expect(exportFileName({ id: 'abcdefgh1234', title: '日本語のタイトル' }, 'json')).toBe(
      '日本語のタイトル.json'
    );
  });

  /**
   * FIXED: the fallback branch now runs `conversation.id` through the same slugifier as the
   * title, so no separator can reach the suggested `defaultPath`.
   */
  it('slugifies the id fallback so no separator can reach the suggested path', () => {
    const name = exportFileName({ id: '../../../etc/passwd', title: '???' }, 'markdown');
    expect(name).not.toContain('/');
    expect(name).not.toContain('..');
  });

  it('always ends with the extension matching the requested format', () => {
    for (const title of ['', 'ok', '???', '../x', 'CON']) {
      expect(exportFileName({ id: 'abcdefgh', title }, 'markdown').endsWith('.md')).toBe(true);
      expect(exportFileName({ id: 'abcdefgh', title }, 'json').endsWith('.json')).toBe(true);
    }
  });

  /**
   * FIXED (US-408): a Windows reserved device stem is suffixed, so `CON.md` — which cannot
   * be created or opened on Windows — is never suggested.
   */
  it('guards Windows reserved device names', () => {
    expect(exportFileName({ id: 'abcdefgh', title: 'CON' }, 'markdown')).toBe('CON-export.md');
  });
});

describe('renderExport — format routing (US-404)', () => {
  it('produces parseable JSON and heading-led Markdown for the same conversation', () => {
    const conversation = exportable({ messages: [{ role: 'assistant', content: 'answer' }] });
    expect(() => JSON.parse(renderExport(conversation, 'json', { exportedAt: AT }))).not.toThrow();
    expect(renderExport(conversation, 'markdown', { exportedAt: AT }).startsWith('# ')).toBe(true);
  });
});
