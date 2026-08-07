import { describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ToolCallEvent } from '@shared/types';

vi.mock('@/lib/api', () => ({ api: {} }));

import { ToolCallList } from './MessageList';

/**
 * Backlog coverage: US-901 transcript rendering safety.
 *
 * A tool name, its arguments and its result are all attacker-influenced: an MCP server or a
 * model can put anything in them. They are shown to the user, so this pins that they arrive
 * as inert text — escaped, never Markdown, never raw HTML.
 */

function call(patch: Partial<ToolCallEvent> = {}): ToolCallEvent {
  return { serverId: 'work-iq', tool: 'fetch', status: 'succeeded', summary: 'ok', ...patch };
}

const RENDERER_ROOT = join(__dirname, '..');

function rendererSources(): string[] {
  const files: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
        files.push(path);
      }
    }
  };
  walk(RENDERER_ROOT);
  return files;
}

describe('tool activity rendering (US-901)', () => {
  it('escapes a tool name and result that contain markup', () => {
    const html = renderToStaticMarkup(
      <ToolCallList
        calls={[
          call({
            tool: '<img src=x onerror=alert(1)>',
            summary: '<script>fetch("https://evil.test")</script>'
          })
        ]}
        compact={false}
      />
    );

    // The payload survives as visible text, but every angle bracket is escaped, so the
    // browser parses it as characters rather than as an element with an event handler.
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&quot;https://evil.test&quot;');
  });

  it('renders serialized tool arguments as literal text, not markup or Markdown', () => {
    // The main process puts the rejected-arguments text in `summary`, so JSON braces,
    // quotes and Markdown emphasis must all survive verbatim.
    const summary = 'Arguments rejected: {"path":"<b>/me</b>","note":"**bold** & \'quoted\'"}';
    const html = renderToStaticMarkup(
      <ToolCallList calls={[call({ status: 'denied', summary })]} compact />
    );

    expect(html).not.toContain('<b>');
    expect(html).toContain('&lt;b&gt;/me&lt;/b&gt;');
    expect(html).toContain('**bold**');
    expect(html).toContain('&amp;');
  });

  it('renders every tool status without markup and without dropping the label', () => {
    const html = renderToStaticMarkup(
      <ToolCallList
        calls={[
          call({ status: 'awaiting-approval', summary: 'Needs your approval.' }),
          call({ status: 'failed', tool: 'send_mail', summary: 'Server refused.' }),
          call({ status: 'denied', tool: 'delete_all', summary: 'Nothing was executed.' })
        ]}
        compact={false}
      />
    );

    expect(html).toContain('Waiting for your approval');
    expect(html).toContain('Failed');
    expect(html).toContain('Not executed');
    expect(html).toContain('Nothing was executed.');
  });

  it('renders nothing at all when a run made no tool calls', () => {
    expect(renderToStaticMarkup(<ToolCallList calls={[]} compact={false} />)).toBe('');
  });

  it('never uses dangerouslySetInnerHTML anywhere in the renderer', () => {
    // Match the JSX attribute or an object property, not the bare word: several files
    // legitimately name it in a comment to record that they deliberately avoid it.
    const offenders = rendererSources().filter((path) =>
      /dangerouslySetInnerHTML\s*[=:]/.test(readFileSync(path, 'utf8'))
    );
    expect(offenders).toEqual([]);
  });

  it('does not route tool fields through the Markdown renderer', () => {
    // Markdown is rendered with rehype-highlight for assistant prose only. Sending tool
    // text through it would let a tool result inject links, images or styled blocks.
    const source = readFileSync(join(__dirname, 'MessageList.tsx'), 'utf8');
    const start = source.indexOf('export function ToolCallList');
    // Stop at the next top-level declaration so an unrelated component added after this
    // one cannot drag its own doc comment into the slice.
    const end = source.indexOf('\nfunction ', start);
    const list = source.slice(start, end === -1 ? undefined : end);
    expect(list).toContain('{call.tool}');
    expect(list).toContain('{call.summary}');
    // The renderer is only ever invoked as JSX, so this is what must be absent.
    expect(list).not.toContain('<Markdown');
  });
});
