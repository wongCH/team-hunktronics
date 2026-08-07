import { describe, expect, it, vi } from 'vitest';
import type { McpServer } from '@shared/types';
import {
  OAUTH_REFRESH_SKEW_MS,
  authorizationServerMetadataUrls,
  authorizeMcpServer,
  assertSecureEndpoint,
  buildAuthorizeUrl,
  canonicalResource,
  createPkce,
  createState,
  discoverIssuer,
  exchangeAuthorizationCode,
  freshAccessToken,
  parseTokens,
  refreshAccessToken,
  registerClient,
  resourceMetadataUrls,
  serializeTokens,
  startLoopbackListener,
  statesMatch,
  toTokens,
  tokensStale,
  type LoopbackListener,
  type OAuthTokens
} from './mcpOAuth';

/**
 * Backlog coverage: US-1401 interactive OAuth 2.1 for MCP HTTP servers.
 *
 * The whole point of this flow is that an authorization code, once intercepted, is useless
 * without the verifier that never left this process — so PKCE, the state echo and the
 * audience binding are the properties worth pinning, not the happy path.
 *
 * Nothing here opens a browser or reaches the network: every side effect is injected, and
 * the loopback tests bind a real ephemeral port on 127.0.0.1 and take it straight back down.
 */

function server(patch: Partial<McpServer> = {}): McpServer {
  return {
    id: 'server-1',
    label: 'Docs',
    transport: 'http',
    url: 'https://mcp.example.com/mcp',
    auth: { type: 'oauth', hasSecret: false },
    tools: ['*'],
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    ...patch
  };
}

/** A fetch that answers a fixed map of URLs and records everything it was asked. */
function fakeFetch(routes: Record<string, { status?: number; body: unknown }>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const impl = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const route = routes[url];
    if (!route) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(route.body), {
      status: route.status ?? 200,
      headers: { 'content-type': 'application/json' }
    });
  });
  return { impl: impl as unknown as typeof fetch, calls };
}

const ISSUER_ROUTES = {
  'https://mcp.example.com/.well-known/oauth-protected-resource/mcp': {
    body: { authorization_servers: ['https://auth.example.com'], scopes_supported: ['mcp:read'] }
  },
  'https://auth.example.com/.well-known/oauth-authorization-server': {
    body: {
      issuer: 'https://auth.example.com',
      authorization_endpoint: 'https://auth.example.com/authorize',
      token_endpoint: 'https://auth.example.com/token',
      registration_endpoint: 'https://auth.example.com/register',
      code_challenge_methods_supported: ['S256']
    }
  }
};

// ---------------------------------------------------------------------------
// PKCE and state
// ---------------------------------------------------------------------------

describe('PKCE (US-1401)', () => {
  it('uses S256 and never offers the plain method', () => {
    expect(createPkce().method).toBe('S256');
  });

  it('derives the challenge from the verifier by SHA-256, base64url encoded', () => {
    // Fixed input so the pair is reproducible: a verifier of 32 zero bytes.
    const pkce = createPkce(() => Buffer.alloc(32, 0));

    expect(pkce.verifier).toBe('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    expect(pkce.challenge).toBe('DwBzhbb51LfusnSGBa_hqYSgo7-j8BTQnip4TOnlzRo');
    expect(pkce.challenge).not.toContain('=');
    expect(pkce.challenge).not.toMatch(/[+/]/);
  });

  it('produces a different verifier every time', () => {
    expect(createPkce().verifier).not.toBe(createPkce().verifier);
    expect(createState()).not.toBe(createState());
  });
});

describe('state echo (US-1401)', () => {
  it('accepts only an exact match', () => {
    expect(statesMatch('abc123', 'abc123')).toBe(true);
    expect(statesMatch('abc123', 'abc124')).toBe(false);
    expect(statesMatch('abc123', 'abc1234')).toBe(false);
  });

  it('never treats an empty state as a match', () => {
    // Otherwise a redirect with no state at all would be indistinguishable from a valid one.
    expect(statesMatch('', '')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// URLs
// ---------------------------------------------------------------------------

describe('metadata URLs (US-1401)', () => {
  it('tries the path-aware protected-resource document before the root one', () => {
    expect(resourceMetadataUrls('https://mcp.example.com/mcp')).toEqual([
      'https://mcp.example.com/.well-known/oauth-protected-resource/mcp',
      'https://mcp.example.com/.well-known/oauth-protected-resource'
    ]);
  });

  it('asks only for the root document when the endpoint has no path', () => {
    expect(resourceMetadataUrls('https://mcp.example.com/')).toEqual([
      'https://mcp.example.com/.well-known/oauth-protected-resource'
    ]);
  });

  it('falls back to OpenID discovery, which many enterprise issuers serve instead', () => {
    const urls = authorizationServerMetadataUrls('https://login.example.com/tenant');

    expect(urls[0]).toBe('https://login.example.com/.well-known/oauth-authorization-server/tenant');
    expect(urls).toContain('https://login.example.com/tenant/.well-known/openid-configuration');
  });

  it('binds the token to the MCP endpoint, dropping query and fragment', () => {
    expect(canonicalResource('https://mcp.example.com/mcp?tenant=a#frag')).toBe(
      'https://mcp.example.com/mcp'
    );
  });
});

describe('endpoint safety (US-1401)', () => {
  it('refuses to send credentials over plain HTTP', () => {
    expect(() => assertSecureEndpoint('http://auth.example.com/token', 'token endpoint')).toThrow(
      /must use HTTPS/
    );
  });

  it('allows a loopback issuer, so a local development server still works', () => {
    expect(() =>
      assertSecureEndpoint('http://127.0.0.1:8080/token', 'token endpoint')
    ).not.toThrow();
    expect(() =>
      assertSecureEndpoint('http://localhost:8080/token', 'token endpoint')
    ).not.toThrow();
  });

  it('refuses something that is not a URL at all', () => {
    expect(() => assertSecureEndpoint('not a url', 'token endpoint')).toThrow(/not a valid URL/);
  });
});

describe('authorize URL (US-1401)', () => {
  const url = () =>
    new URL(
      buildAuthorizeUrl({
        authorizationEndpoint: 'https://auth.example.com/authorize',
        clientId: 'client-1',
        redirectUri: 'http://127.0.0.1:5123/callback',
        state: 'state-1',
        challenge: 'challenge-1',
        resource: 'https://mcp.example.com/mcp',
        scope: 'mcp:read'
      })
    );

  it('carries the code challenge and never the verifier', () => {
    const params = url().searchParams;

    expect(params.get('code_challenge')).toBe('challenge-1');
    expect(params.get('code_challenge_method')).toBe('S256');
    expect(params.get('code_verifier')).toBeNull();
  });

  it('binds the request to one MCP server with the resource parameter', () => {
    // Without this an issuer may mint a token for a wider audience than the user approved.
    expect(url().searchParams.get('resource')).toBe('https://mcp.example.com/mcp');
  });

  it('asks for a code, not a token, and echoes the redirect and state', () => {
    const params = url().searchParams;

    expect(params.get('response_type')).toBe('code');
    expect(params.get('redirect_uri')).toBe('http://127.0.0.1:5123/callback');
    expect(params.get('state')).toBe('state-1');
    expect(params.get('scope')).toBe('mcp:read');
  });

  it('refuses to build one for an insecure authorization endpoint', () => {
    expect(() =>
      buildAuthorizeUrl({
        authorizationEndpoint: 'http://auth.example.com/authorize',
        clientId: 'c',
        redirectUri: 'http://127.0.0.1:1/callback',
        state: 's',
        challenge: 'c',
        resource: 'https://mcp.example.com/mcp'
      })
    ).toThrow(/HTTPS/);
  });
});

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

describe('token handling (US-1401)', () => {
  it('turns a token response into an absolute expiry', () => {
    const tokens = toTokens(
      { access_token: 'at', refresh_token: 'rt', expires_in: 3600, token_type: 'Bearer' },
      1_000
    );

    expect(tokens).toEqual({
      accessToken: 'at',
      refreshToken: 'rt',
      tokenType: 'Bearer',
      expiresAt: 1_000 + 3_600_000
    });
  });

  it('refuses a response with no access token rather than storing an empty credential', () => {
    expect(() => toTokens({ token_type: 'Bearer' })).toThrow(/no access token/);
  });

  it('treats a token with no stated expiry as usable', () => {
    expect(tokensStale({ accessToken: 'at', tokenType: 'Bearer' }, 10_000)).toBe(false);
  });

  it('refreshes ahead of expiry so a token cannot die mid-request', () => {
    const expiresAt = 100_000;
    const tokens: OAuthTokens = { accessToken: 'at', tokenType: 'Bearer', expiresAt };

    expect(tokensStale(tokens, expiresAt - OAUTH_REFRESH_SKEW_MS - 1)).toBe(false);
    expect(tokensStale(tokens, expiresAt - OAUTH_REFRESH_SKEW_MS)).toBe(true);
    expect(tokensStale(tokens, expiresAt + 1)).toBe(true);
  });

  it('treats a missing token set as stale', () => {
    expect(tokensStale(null)).toBe(true);
    expect(tokensStale({ accessToken: '', tokenType: 'Bearer' })).toBe(true);
  });

  it('round-trips through the vault slot', () => {
    const tokens: OAuthTokens = {
      accessToken: 'at',
      refreshToken: 'rt',
      tokenType: 'Bearer',
      expiresAt: 5,
      scope: 'mcp:read'
    };

    expect(parseTokens(serializeTokens(tokens))).toEqual(tokens);
  });

  it('reads a plain bearer token in the same slot as "not a token document"', () => {
    // The vault slot is shared with the other auth kinds, so this must not throw.
    expect(parseTokens('ghp_averyplainlookingtoken')).toBeNull();
    expect(parseTokens('')).toBeNull();
    expect(parseTokens(null)).toBeNull();
    expect(parseTokens('{"nope":1}')).toBeNull();
    expect(parseTokens('{ broken')).toBeNull();
  });
});

describe('token endpoint calls (US-1401)', () => {
  it('sends the verifier and the resource when redeeming a code', async () => {
    const { impl, calls } = fakeFetch({
      'https://auth.example.com/token': {
        body: { access_token: 'at', token_type: 'Bearer', expires_in: 60 }
      }
    });

    await exchangeAuthorizationCode({
      tokenEndpoint: 'https://auth.example.com/token',
      clientId: 'client-1',
      code: 'code-1',
      verifier: 'verifier-1',
      redirectUri: 'http://127.0.0.1:1/callback',
      resource: 'https://mcp.example.com/mcp',
      fetchImpl: impl,
      now: 0
    });

    const body = new URLSearchParams(calls[0].init?.body as string);
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code_verifier')).toBe('verifier-1');
    expect(body.get('resource')).toBe('https://mcp.example.com/mcp');
    expect(calls[0].init?.method).toBe('POST');
  });

  it('reports the authorization server\u2019s own error rather than a bare status', async () => {
    const { impl } = fakeFetch({
      'https://auth.example.com/token': {
        status: 400,
        body: { error: 'invalid_grant', error_description: 'The code has expired.' }
      }
    });

    await expect(
      exchangeAuthorizationCode({
        tokenEndpoint: 'https://auth.example.com/token',
        clientId: 'c',
        code: 'c',
        verifier: 'v',
        redirectUri: 'http://127.0.0.1:1/callback',
        resource: 'https://mcp.example.com/mcp',
        fetchImpl: impl
      })
    ).rejects.toThrow(/invalid_grant.*code has expired/);
  });

  it('keeps the old refresh token when the issuer does not rotate it', async () => {
    const { impl } = fakeFetch({
      'https://auth.example.com/token': { body: { access_token: 'new', token_type: 'Bearer' } }
    });

    const refreshed = await refreshAccessToken({
      tokenEndpoint: 'https://auth.example.com/token',
      clientId: 'c',
      refreshToken: 'original',
      resource: 'https://mcp.example.com/mcp',
      fetchImpl: impl
    });

    // Dropping it would force a fresh interactive sign-in on the very next refresh.
    expect(refreshed.refreshToken).toBe('original');
    expect(refreshed.accessToken).toBe('new');
  });

  it('takes a rotated refresh token when one is issued', async () => {
    const { impl } = fakeFetch({
      'https://auth.example.com/token': {
        body: { access_token: 'new', refresh_token: 'rotated', token_type: 'Bearer' }
      }
    });

    const refreshed = await refreshAccessToken({
      tokenEndpoint: 'https://auth.example.com/token',
      clientId: 'c',
      refreshToken: 'original',
      resource: 'https://mcp.example.com/mcp',
      fetchImpl: impl
    });

    expect(refreshed.refreshToken).toBe('rotated');
  });
});

describe('automatic refresh (US-1401)', () => {
  const authed = server({
    auth: {
      type: 'oauth',
      hasSecret: true,
      clientId: 'client-1',
      tokenEndpoint: 'https://auth.example.com/token'
    }
  });

  it('returns the current token untouched while it is fresh', async () => {
    const tokens: OAuthTokens = { accessToken: 'at', tokenType: 'Bearer', expiresAt: 10_000_000 };
    const { impl, calls } = fakeFetch({});

    await expect(
      freshAccessToken({ server: authed, tokens, fetchImpl: impl, now: 0 })
    ).resolves.toBe(tokens);
    expect(calls).toHaveLength(0);
  });

  it('refreshes a stale token and reports the new set for storage', async () => {
    const { impl } = fakeFetch({
      'https://auth.example.com/token': { body: { access_token: 'fresh', token_type: 'Bearer' } }
    });
    const stored: OAuthTokens[] = [];

    const result = await freshAccessToken({
      server: authed,
      tokens: { accessToken: 'old', refreshToken: 'rt', tokenType: 'Bearer', expiresAt: 1 },
      fetchImpl: impl,
      now: 10_000,
      onRefreshed: (tokens) => void stored.push(tokens)
    });

    expect(result?.accessToken).toBe('fresh');
    expect(stored).toHaveLength(1);
  });

  it('reports that a sign-in is needed when there is nothing to refresh with', async () => {
    const { impl } = fakeFetch({});

    await expect(
      freshAccessToken({
        server: authed,
        tokens: { accessToken: 'old', tokenType: 'Bearer', expiresAt: 1 },
        fetchImpl: impl,
        now: 10_000
      })
    ).resolves.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

describe('discovery (US-1401)', () => {
  it('follows the protected-resource document to the authorization server', async () => {
    const { impl } = fakeFetch(ISSUER_ROUTES);

    const issuer = await discoverIssuer({
      serverUrl: 'https://mcp.example.com/mcp',
      fetchImpl: impl
    });

    expect(issuer.issuer).toBe('https://auth.example.com');
    expect(issuer.authorizationEndpoint).toBe('https://auth.example.com/authorize');
    expect(issuer.tokenEndpoint).toBe('https://auth.example.com/token');
    expect(issuer.scopesSupported).toEqual(['mcp:read']);
  });

  it('prefers the pointer from the 401 challenge over the well-known guesses', async () => {
    const { impl, calls } = fakeFetch({
      'https://mcp.example.com/custom-metadata': {
        body: { authorization_servers: ['https://auth.example.com'] }
      },
      ...ISSUER_ROUTES
    });

    await discoverIssuer({
      serverUrl: 'https://mcp.example.com/mcp',
      resourceMetadata: 'https://mcp.example.com/custom-metadata',
      fetchImpl: impl
    });

    expect(calls[0].url).toBe('https://mcp.example.com/custom-metadata');
  });

  it('skips a candidate that answers with something that is not metadata', async () => {
    const { impl } = fakeFetch({
      ...ISSUER_ROUTES,
      // The path-aware document 404s, so the root one must be tried next.
      'https://mcp.example.com/.well-known/oauth-protected-resource/mcp': {
        status: 404,
        body: '<html>nope</html>'
      },
      'https://mcp.example.com/.well-known/oauth-protected-resource': {
        body: { authorization_servers: ['https://auth.example.com'] }
      }
    });

    await expect(
      discoverIssuer({ serverUrl: 'https://mcp.example.com/mcp', fetchImpl: impl })
    ).resolves.toMatchObject({ issuer: 'https://auth.example.com' });
  });

  it('says what to do when the server publishes no authorization server', async () => {
    const { impl } = fakeFetch({});

    await expect(
      discoverIssuer({ serverUrl: 'https://mcp.example.com/mcp', fetchImpl: impl })
    ).rejects.toThrow(/did not publish an authorization server/);
  });

  it('refuses an issuer that cannot do PKCE with S256', async () => {
    const { impl } = fakeFetch({
      ...ISSUER_ROUTES,
      'https://auth.example.com/.well-known/oauth-authorization-server': {
        body: {
          authorization_endpoint: 'https://auth.example.com/authorize',
          token_endpoint: 'https://auth.example.com/token',
          code_challenge_methods_supported: ['plain']
        }
      }
    });

    // Silently downgrading is exactly what PKCE exists to prevent.
    await expect(
      discoverIssuer({ serverUrl: 'https://mcp.example.com/mcp', fetchImpl: impl })
    ).rejects.toThrow(/S256/);
  });

  it('refuses an issuer whose token endpoint is plain HTTP', async () => {
    const { impl } = fakeFetch({
      ...ISSUER_ROUTES,
      'https://auth.example.com/.well-known/oauth-authorization-server': {
        body: {
          authorization_endpoint: 'https://auth.example.com/authorize',
          token_endpoint: 'http://auth.example.com/token'
        }
      }
    });

    await expect(
      discoverIssuer({ serverUrl: 'https://mcp.example.com/mcp', fetchImpl: impl })
    ).rejects.toThrow(/HTTPS/);
  });
});

describe('dynamic client registration (US-1401)', () => {
  it('registers as a public native client that relies on PKCE', async () => {
    const { impl, calls } = fakeFetch({
      'https://auth.example.com/register': { body: { client_id: 'issued-1' } }
    });

    const clientId = await registerClient({
      registrationEndpoint: 'https://auth.example.com/register',
      redirectUri: 'http://127.0.0.1:1/callback',
      clientName: 'Agent Control Panel',
      fetchImpl: impl
    });

    expect(clientId).toBe('issued-1');
    const body = JSON.parse(calls[0].init?.body as string);
    // A desktop app cannot keep a client secret, so it must not claim to have one.
    expect(body.token_endpoint_auth_method).toBe('none');
    expect(body.application_type).toBe('native');
    expect(body.redirect_uris).toEqual(['http://127.0.0.1:1/callback']);
  });

  it('says what to do when registration is refused', async () => {
    const { impl } = fakeFetch({
      'https://auth.example.com/register': { status: 403, body: {} }
    });

    await expect(
      registerClient({
        registrationEndpoint: 'https://auth.example.com/register',
        redirectUri: 'http://127.0.0.1:1/callback',
        clientName: 'x',
        fetchImpl: impl
      })
    ).rejects.toThrow(/Ask its operator for a client id/);
  });
});

// ---------------------------------------------------------------------------
// The loopback listener
// ---------------------------------------------------------------------------

describe('loopback redirect listener (US-1401)', () => {
  it('binds only to 127.0.0.1, so a code never crosses the local network', async () => {
    const listener = await startLoopbackListener(1_000);

    expect(listener.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);

    listener.close();
  });

  it('captures exactly one authorization response', async () => {
    const listener = await startLoopbackListener(2_000);
    const response = await fetch(`${listener.redirectUri}?code=abc&state=xyz`);

    await expect(listener.result).resolves.toEqual({ code: 'abc', state: 'xyz' });
    // The page is a fixed string; nothing from the query is echoed into it.
    const html = await response.text();
    expect(html).not.toContain('abc');
    expect(html).toContain('Signed in');
  });

  it('reports the authorization server refusing, rather than hanging', async () => {
    const listener = await startLoopbackListener(2_000);
    await fetch(`${listener.redirectUri}?error=access_denied`);

    await expect(listener.result).rejects.toThrow(/refused the request \(access_denied\)/);
  });

  it('ignores any path other than the callback', async () => {
    const listener = await startLoopbackListener(1_000);
    const url = new URL(listener.redirectUri);
    const response = await fetch(`${url.origin}/anything-else?code=abc&state=xyz`);

    expect(response.status).toBe(404);

    listener.close();
  });

  it('gives up rather than holding a port open forever', async () => {
    const listener = await startLoopbackListener(30);

    await expect(listener.result).rejects.toThrow(/timed out/);
  });
});

// ---------------------------------------------------------------------------
// The whole flow
// ---------------------------------------------------------------------------

describe('interactive sign-in (US-1401)', () => {
  /** A listener the test drives by hand, so no real socket or browser is involved. */
  function fakeListener(callback: { code: string; state?: string }) {
    let settle: (value: { code: string; state: string }) => void = () => {};
    const result = new Promise<{ code: string; state: string }>((resolve) => {
      settle = resolve;
    });
    const closed = { count: 0 };
    const listener: LoopbackListener = {
      redirectUri: 'http://127.0.0.1:4321/callback',
      result,
      close: () => {
        closed.count += 1;
      }
    };
    return { listener, closed, deliver: (state: string) => settle({ ...callback, state }) };
  }

  it('opens the user\u2019s own browser and redeems the code it receives', async () => {
    const { impl } = fakeFetch({
      ...ISSUER_ROUTES,
      'https://auth.example.com/register': { body: { client_id: 'issued-1' } },
      'https://auth.example.com/token': {
        body: { access_token: 'at', refresh_token: 'rt', token_type: 'Bearer', expires_in: 60 }
      }
    });
    const { listener, closed, deliver } = fakeListener({ code: 'code-1' });
    let opened = '';

    const result = await authorizeMcpServer(server(), {
      fetchImpl: impl,
      listen: async () => listener,
      openExternal: (url) => {
        opened = url;
        // The user consents: the browser sends the redirect back with our own state.
        deliver(new URL(url).searchParams.get('state') ?? '');
      },
      now: () => 0
    });

    expect(opened).toContain('https://auth.example.com/authorize');
    expect(result.tokens.accessToken).toBe('at');
    expect(result.issuer.issuer).toBe('https://auth.example.com');
    expect(result.resource).toBe('https://mcp.example.com/mcp');
    // The listener is always taken down, success or not.
    expect(closed.count).toBe(1);
  });

  it('registers a client when the server has none configured', async () => {
    const { impl, calls } = fakeFetch({
      ...ISSUER_ROUTES,
      'https://auth.example.com/register': { body: { client_id: 'issued-1' } },
      'https://auth.example.com/token': { body: { access_token: 'at', token_type: 'Bearer' } }
    });
    const { listener, deliver } = fakeListener({ code: 'code-1' });

    const result = await authorizeMcpServer(server(), {
      fetchImpl: impl,
      listen: async () => listener,
      openExternal: (url) => deliver(new URL(url).searchParams.get('state') ?? '')
    });

    expect(result.clientId).toBe('issued-1');
    expect(calls.some((call) => call.url.endsWith('/register'))).toBe(true);
  });

  it('uses a configured client id instead of registering', async () => {
    const { impl, calls } = fakeFetch({
      ...ISSUER_ROUTES,
      'https://auth.example.com/token': { body: { access_token: 'at', token_type: 'Bearer' } }
    });
    const { listener, deliver } = fakeListener({ code: 'code-1' });

    const result = await authorizeMcpServer(
      server({ auth: { type: 'oauth', hasSecret: false, clientId: 'configured-1' } }),
      {
        fetchImpl: impl,
        listen: async () => listener,
        openExternal: (url) => deliver(new URL(url).searchParams.get('state') ?? '')
      }
    );

    expect(result.clientId).toBe('configured-1');
    expect(calls.some((call) => call.url.endsWith('/register'))).toBe(false);
  });

  it('discards a redirect whose state does not match, before redeeming anything', async () => {
    const { impl, calls } = fakeFetch({
      ...ISSUER_ROUTES,
      'https://auth.example.com/register': { body: { client_id: 'issued-1' } },
      'https://auth.example.com/token': { body: { access_token: 'at', token_type: 'Bearer' } }
    });
    const { listener, closed, deliver } = fakeListener({ code: 'code-1' });

    await expect(
      authorizeMcpServer(server(), {
        fetchImpl: impl,
        listen: async () => listener,
        openExternal: () => deliver('a-state-we-never-issued')
      })
    ).rejects.toThrow(/did not match this request/);

    // The code is never sent to the token endpoint.
    expect(calls.some((call) => call.url.endsWith('/token'))).toBe(false);
    expect(closed.count).toBe(1);
  });

  it('refuses a server that needs a client id from an issuer that will not register one', async () => {
    const { impl } = fakeFetch({
      ...ISSUER_ROUTES,
      'https://auth.example.com/.well-known/oauth-authorization-server': {
        body: {
          authorization_endpoint: 'https://auth.example.com/authorize',
          token_endpoint: 'https://auth.example.com/token'
        }
      }
    });
    const { listener, closed } = fakeListener({ code: 'unused' });

    await expect(
      authorizeMcpServer(server(), {
        fetchImpl: impl,
        listen: async () => listener,
        openExternal: () => undefined
      })
    ).rejects.toThrow(/needs a client id/);
    expect(closed.count).toBe(1);
  });

  it('applies to HTTP servers only', async () => {
    await expect(
      authorizeMcpServer(server({ transport: 'stdio', url: undefined, command: 'npx' }), {
        openExternal: () => undefined
      })
    ).rejects.toThrow(/HTTP MCP servers only/);
  });
});
