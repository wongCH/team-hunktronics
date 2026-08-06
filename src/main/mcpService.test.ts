import { describe, expect, it, vi, afterEach } from 'vitest';
import type { McpServer } from '@shared/types';
import {
  McpHub,
  flattenToolContent,
  isToolAllowed,
  mcpToolReadOnly,
  parseResourceMetadata,
  parseRpcBody,
  redact,
  testMcpServer
} from './mcpService';

function httpServer(overrides: Partial<McpServer> = {}): McpServer {
  return {
    id: 'server-1',
    label: 'Microsoft Learn',
    transport: 'http',
    url: 'https://learn.microsoft.com/api/mcp',
    tools: ['*'],
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  };
}

function sse(payload: unknown): string {
  return `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
}

function response(body: string, init: { status?: number; headers?: Record<string, string> } = {}) {
  return new Response(body, {
    status: init.status ?? 200,
    headers: { 'content-type': 'text/event-stream', ...(init.headers ?? {}) }
  });
}

const INITIALIZE_RESULT = {
  jsonrpc: '2.0',
  id: 1,
  result: {
    protocolVersion: '2025-06-18',
    serverInfo: { name: 'Microsoft Learn MCP Server' },
    capabilities: {}
  }
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('parseRpcBody', () => {
  it('parses a plain JSON body', () => {
    expect(parseRpcBody('{"id":1,"result":{"ok":true}}')).toEqual([
      { id: 1, result: { ok: true } }
    ]);
  });

  it('parses JSON-RPC messages out of an SSE stream', () => {
    const body = `event: message\ndata: {"id":2,"result":{"tools":[]}}\n\n`;
    expect(parseRpcBody(body)).toEqual([{ id: 2, result: { tools: [] } }]);
  });

  it('ignores non-JSON frames instead of throwing', () => {
    expect(parseRpcBody(': keep-alive\ndata: not-json\n')).toEqual([]);
  });
});

describe('parseResourceMetadata', () => {
  it('extracts the RFC 9728 resource metadata URL', () => {
    expect(
      parseResourceMetadata(
        'Bearer resource_metadata="https://example.com/.well-known/oauth-protected-resource"'
      )
    ).toBe('https://example.com/.well-known/oauth-protected-resource');
  });

  it('returns undefined without a challenge', () => {
    expect(parseResourceMetadata(null)).toBeUndefined();
  });
});

describe('redact', () => {
  it('removes JWT-shaped strings', () => {
    expect(redact('token eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9abc')).toContain('[jwt redacted]');
  });

  it.each([
    ['Authorization: Bearer ghp_ABCDEFG1234567890', 'ghp_ABCDEFG1234567890'],
    ['authorization=sk-live-9f8e7d6c5b4a', 'sk-live-9f8e7d6c5b4a'],
    ['{"access_token":"opaque-token-value"}', 'opaque-token-value'],
    ['x-api-key: A1B2C3D4E5', 'A1B2C3D4E5']
  ])('removes opaque credentials from %s', (input, secret) => {
    expect(redact(input)).not.toContain(secret);
  });

  it('leaves ordinary text alone', () => {
    expect(redact('inbox: 2 messages from Sarah')).toBe('inbox: 2 messages from Sarah');
  });
});

describe('isToolAllowed', () => {
  it('treats a wildcard or empty allow-list as "everything"', () => {
    expect(isToolAllowed(httpServer({ tools: ['*'] }), 'anything')).toBe(true);
    expect(isToolAllowed(httpServer({ tools: [] }), 'anything')).toBe(true);
  });

  it('enforces an explicit allow-list', () => {
    const server = httpServer({ tools: ['microsoft_docs_search'] });
    expect(isToolAllowed(server, 'microsoft_docs_search')).toBe(true);
    expect(isToolAllowed(server, 'microsoft_docs_fetch')).toBe(false);
  });
});

describe('mcpToolReadOnly', () => {
  const workIq = httpServer({
    transport: 'stdio',
    url: undefined,
    command: 'npx',
    args: ['-y', '@microsoft/workiq', 'mcp']
  });

  it('trusts explicit annotations and otherwise recognizes only official Work IQ reads', () => {
    expect(mcpToolReadOnly(httpServer(), 'custom-read', true)).toBe(true);
    expect(mcpToolReadOnly(workIq, 'fetch')).toBe(true);
    expect(mcpToolReadOnly(workIq, 'ask_work_iq')).toBe(true);
    expect(mcpToolReadOnly(workIq, 'create_entity_work_iq')).toBe(false);
    expect(mcpToolReadOnly(workIq, 'fetch', false)).toBe(false);
    expect(
      mcpToolReadOnly({ ...workIq, command: 'custom-workiq', label: 'Microsoft Work IQ' }, 'fetch')
    ).toBe(false);
  });
});

describe('flattenToolContent', () => {
  it('joins text content blocks', () => {
    expect(
      flattenToolContent({
        content: [
          { type: 'text', text: 'a' },
          { type: 'text', text: 'b' }
        ]
      })
    ).toBe('a\n\nb');
  });

  it('falls back to structured content', () => {
    expect(flattenToolContent({ content: [], structuredContent: { count: 2 } })).toBe(
      '{"count":2}'
    );
  });
});

describe('testMcpServer over streamable HTTP', () => {
  it('completes the handshake, carries the session id, and lists tools', async () => {
    const calls: Array<{ headers: Headers; body: string }> = [];
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const headers = new Headers(init.headers as HeadersInit);
      const body = String(init.body ?? '');
      calls.push({ headers, body });
      if (body.includes('"initialize"')) {
        return response(sse(INITIALIZE_RESULT), { headers: { 'mcp-session-id': 'session-abc' } });
      }
      if (body.includes('notifications/initialized')) return new Response(null, { status: 202 });
      return response(
        sse({
          jsonrpc: '2.0',
          id: 2,
          result: { tools: [{ name: 'microsoft_docs_search' }, { name: 'microsoft_docs_fetch' }] }
        })
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await testMcpServer(httpServer());

    expect(result.ok).toBe(true);
    expect(result.serverName).toBe('Microsoft Learn MCP Server');
    expect(result.toolCount).toBe(2);
    expect(result.tools).toEqual(['microsoft_docs_search', 'microsoft_docs_fetch']);
    expect(calls[0].headers.get('accept')).toBe('application/json, text/event-stream');
    const toolsCall = calls.find((call) => call.body.includes('tools/list'))!;
    expect(toolsCall.headers.get('mcp-session-id')).toBe('session-abc');
    expect(toolsCall.headers.get('mcp-protocol-version')).toBe('2025-06-18');
  });

  it('falls back to an older protocol revision when the server returns 400', async () => {
    const versions: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = String(init.body ?? '');
        if (body.includes('"initialize"')) {
          const version = JSON.parse(body).params.protocolVersion as string;
          versions.push(version);
          if (version !== '2024-11-05') return new Response('unsupported', { status: 400 });
          return response(
            sse({
              jsonrpc: '2.0',
              id: 1,
              result: { protocolVersion: '2024-11-05', serverInfo: { name: 'Legacy' } }
            })
          );
        }
        if (body.includes('notifications/initialized')) return new Response(null, { status: 202 });
        return response(sse({ jsonrpc: '2.0', id: 2, result: { tools: [] } }));
      })
    );

    const result = await testMcpServer(httpServer());

    expect(versions).toEqual(['2025-06-18', '2025-03-26', '2024-11-05']);
    expect(result.ok).toBe(true);
    expect(result.message).toContain('2024-11-05');
  });

  it('explains an OAuth-gated endpoint instead of failing opaquely', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('unauthorized', {
            status: 401,
            headers: {
              'www-authenticate':
                'Bearer resource_metadata="https://agent365.svc.cloud.microsoft/.well-known/oauth-protected-resource"'
            }
          })
      )
    );

    const result = await testMcpServer(httpServer({ label: 'Work IQ Mail' }));

    expect(result.ok).toBe(false);
    expect(result.message).toContain('Authentication required (HTTP 401)');
    expect(result.message).toContain('oauth-protected-resource');
    expect(result.message).toContain('stdio');
  });

  it('reports an unreachable endpoint', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('getaddrinfo ENOTFOUND');
      })
    );

    const result = await testMcpServer(httpServer());

    expect(result.ok).toBe(false);
    expect(result.message).toContain('Could not reach');
  });

  it('rejects an http server without a URL', async () => {
    const result = await testMcpServer(httpServer({ url: '' }));
    expect(result).toEqual({ ok: false, message: 'No URL configured for this HTTP server.' });
  });

  it('closes the child when a stdio handshake fails', async () => {
    const result = await testMcpServer(
      httpServer({
        transport: 'stdio',
        url: undefined,
        command: process.execPath,
        args: ['-e', 'process.exit(3)']
      })
    );
    expect(result.ok).toBe(false);
    expect(result.message).toContain('exited (code 3)');
  });

  it('rejects a stdio server without a command', async () => {
    const result = await testMcpServer(
      httpServer({ transport: 'stdio', url: undefined, command: '' })
    );
    expect(result).toEqual({
      ok: false,
      message: 'No launch command configured for this stdio server.'
    });
  });
});

describe('McpHub', () => {
  function stubLearnServer(toolNames: string[], onCall?: (name: string) => unknown) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = String(init.body ?? '');
        if (body.includes('"initialize"')) {
          return response(sse(INITIALIZE_RESULT), { headers: { 'mcp-session-id': 'session-abc' } });
        }
        if (body.includes('notifications/initialized')) return new Response(null, { status: 202 });
        if (body.includes('tools/list')) {
          return response(
            sse({ jsonrpc: '2.0', id: 2, result: { tools: toolNames.map((name) => ({ name })) } })
          );
        }
        const name = JSON.parse(body).params.name as string;
        return response(
          sse({
            jsonrpc: '2.0',
            id: 3,
            result: onCall?.(name) ?? { content: [{ type: 'text', text: `ran ${name}` }] }
          })
        );
      })
    );
  }

  it('lists tools from enabled servers only and applies the allow-list', async () => {
    stubLearnServer(['microsoft_docs_search', 'microsoft_docs_fetch']);
    const hub = new McpHub(async () => [
      httpServer({ tools: ['microsoft_docs_search'] }),
      httpServer({ id: 'server-2', label: 'Disabled', enabled: false })
    ]);

    const { tools, errors } = await hub.listTools();

    expect(errors).toEqual([]);
    expect(tools.map((tool) => tool.name)).toEqual(['microsoft_docs_search']);
    expect(tools[0].serverId).toBe('server-1');
    hub.disposeAll();
  });

  it('reports unreachable servers instead of throwing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('boom');
      })
    );
    const hub = new McpHub(async () => [httpServer()]);

    const { tools, errors } = await hub.listTools();

    expect(tools).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0].serverLabel).toBe('Microsoft Learn');
    hub.disposeAll();
  });

  it('reuses one session across calls and calls tools', async () => {
    stubLearnServer(['microsoft_docs_search']);
    const hub = new McpHub(async () => [httpServer()]);

    await hub.listTools();
    const initializeCalls = () =>
      (fetch as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls.filter(
        ([, init]) => String(init.body ?? '').includes('"initialize"')
      ).length;
    expect(initializeCalls()).toBe(1);

    const result = await hub.callTool('server-1', 'microsoft_docs_search', { query: 'entra' });

    expect(result).toEqual({ ok: true, content: 'ran microsoft_docs_search' });
    expect(initializeCalls()).toBe(1);
    hub.disposeAll();
  });

  it('surfaces a tool-reported error as a failed call', async () => {
    stubLearnServer(['microsoft_docs_search'], () => ({
      isError: true,
      content: [{ type: 'text', text: 'query is required' }]
    }));
    const hub = new McpHub(async () => [httpServer()]);

    expect(await hub.callTool('server-1', 'microsoft_docs_search', {})).toEqual({
      ok: false,
      content: 'query is required'
    });
    hub.disposeAll();
  });

  it('shares one session between concurrent callers', async () => {
    stubLearnServer(['microsoft_docs_search']);
    const hub = new McpHub(async () => [httpServer()]);

    await Promise.all([
      hub.listTools(),
      hub.listTools(),
      hub.callTool('server-1', 'microsoft_docs_search', {})
    ]);

    const initializes = (
      fetch as unknown as { mock: { calls: Array<[string, RequestInit]> } }
    ).mock.calls.filter(([, init]) => String(init.body ?? '').includes('"initialize"')).length;
    expect(initializes).toBe(1);
    hub.disposeAll();
  });

  it('reopens after the remote session expires instead of reusing a dead one', async () => {
    let expire = false;
    let initializes = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = String(init.body ?? '');
        if (body.includes('"initialize"')) {
          initializes += 1;
          return response(sse(INITIALIZE_RESULT), { headers: { 'mcp-session-id': 'session-abc' } });
        }
        if (body.includes('notifications/initialized')) return new Response(null, { status: 202 });
        if (body.includes('tools/list')) {
          return response(sse({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'search' }] } }));
        }
        if (expire) return new Response('gone', { status: 404 });
        return response(
          sse({ jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text: 'ok' }] } })
        );
      })
    );
    const hub = new McpHub(async () => [httpServer()]);

    await hub.listTools();
    expect(initializes).toBe(1);

    expire = true;
    const failed = await hub.callTool('server-1', 'search', {});
    expect(failed.ok).toBe(false);
    expect(failed.content).toContain('session expired');

    expire = false;
    const retried = await hub.callTool('server-1', 'search', {});
    expect(retried).toEqual({ ok: true, content: 'ok' });
    expect(initializes).toBe(2);
    hub.disposeAll();
  });

  it('reports a read-only hint only when the server declares one', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = String(init.body ?? '');
        if (body.includes('"initialize"')) return response(sse(INITIALIZE_RESULT));
        if (body.includes('notifications/initialized')) return new Response(null, { status: 202 });
        return response(
          sse({
            jsonrpc: '2.0',
            id: 2,
            result: {
              tools: [
                { name: 'search', annotations: { readOnlyHint: true } },
                { name: 'get_but_writes' }
              ]
            }
          })
        );
      })
    );
    const hub = new McpHub(async () => [httpServer()]);

    await hub.listTools();

    expect(hub.readOnlyHint('server-1', 'search')).toBe(true);
    expect(hub.readOnlyHint('server-1', 'get_but_writes')).toBe(false);
    expect(hub.readOnlyHint('server-1', 'never_discovered')).toBeUndefined();
    hub.disposeAll();
  });

  it('refuses unknown and disabled servers', async () => {
    const hub = new McpHub(async () => [httpServer({ enabled: false })]);

    expect((await hub.callTool('missing', 'x', {})).content).toContain('Unknown MCP server');
    expect((await hub.callTool('server-1', 'x', {})).content).toContain('is disabled');
  });
});
