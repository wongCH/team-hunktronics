// Interactive OAuth 2.1 for MCP HTTP servers (US-1401).
//
// This is the flow the MCP specification asks for: the server answers an unauthenticated
// request with a 401 and an RFC 9728 `resource_metadata` pointer; that document names the
// authorization server; that server's RFC 8414 metadata names the endpoints; the app then
// runs an authorization-code grant with PKCE and the RFC 8707 `resource` parameter so the
// issued token is bound to this MCP server and nothing else.
//
// Three deliberate constraints shape the code below:
//
//  1. Every network call and every side effect is INJECTED. The pure decisions — building
//     the authorize URL, choosing metadata URLs, deciding whether a token is stale — are
//     exported on their own so they can be tested without a browser, a socket or a server.
//  2. The redirect lands on a loopback listener bound to 127.0.0.1 on an ephemeral port,
//     which is the only redirect a native app can receive without a custom URL scheme. It
//     accepts exactly one request and then closes.
//  3. Tokens are opaque secrets. They are serialised into the same encrypted vault slot the
//     other MCP credentials use, never onto the server record, and never logged. Only
//     non-secret metadata — issuer, client id, endpoints, expiry — is persisted in the open.
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import type { McpServer } from '@shared/types';

/** Longest a user is given to finish signing in before the listener is torn down. */
export const OAUTH_TIMEOUT_MS = 5 * 60 * 1000;
/** Refresh this far ahead of expiry, so a token cannot die mid-request. */
export const OAUTH_REFRESH_SKEW_MS = 60_000;
/** Ceiling on any metadata or token document we will read. */
const MAX_METADATA_BYTES = 200_000;
/** Path the loopback listener answers on. Anything else is a 404. */
const CALLBACK_PATH = '/callback';

/** What the app ends up holding after a successful sign-in. Entirely secret. */
export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  /** Epoch ms. Absent when the server did not say, which is treated as "never stale". */
  expiresAt?: number;
  scope?: string;
  tokenType: string;
}

/** Non-secret description of where the tokens came from. Safe to persist in the open. */
export interface OAuthIssuer {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  scopesSupported?: string[];
}

export interface Pkce {
  verifier: string;
  challenge: string;
  method: 'S256';
}

/**
 * PKCE material for one authorization.
 *
 * S256 only. OAuth 2.1 removes the `plain` method, and a downgrade would let anyone who
 * intercepts the redirect replay the code — which on a loopback redirect means any local
 * process that beats us to the port.
 */
export function createPkce(random: (size: number) => Buffer = randomBytes): Pkce {
  const verifier = base64Url(random(32));
  return {
    verifier,
    challenge: base64Url(createHash('sha256').update(verifier).digest()),
    method: 'S256'
  };
}

/** Opaque, unguessable value tying the redirect back to the request that started it. */
export function createState(random: (size: number) => Buffer = randomBytes): string {
  return base64Url(random(32));
}

function base64Url(value: Buffer): string {
  return value.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Constant-time comparison for the `state` echo.
 *
 * A length-leaking early return would be a small thing here, but state is the only defence
 * against a redirect being fed to us by something other than the flow we started.
 */
export function statesMatch(expected: string, received: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

/**
 * Candidate RFC 9728 protected-resource metadata URLs for an MCP endpoint.
 *
 * The path-aware form comes first because a host can serve several protected resources;
 * the root form is the fallback for servers that only publish one.
 */
export function resourceMetadataUrls(serverUrl: string): string[] {
  const url = new URL(serverUrl);
  const path = url.pathname.replace(/\/+$/, '');
  const root = `${url.origin}/.well-known/oauth-protected-resource`;
  return path && path !== '/' ? [`${root}${path}`, root] : [root];
}

/**
 * Candidate RFC 8414 / OpenID authorization-server metadata URLs for an issuer.
 *
 * Ordered as the MCP specification requires: the path-aware OAuth form, then the root OAuth
 * form, then OpenID discovery, which many enterprise issuers serve instead.
 */
export function authorizationServerMetadataUrls(issuer: string): string[] {
  const url = new URL(issuer);
  const path = url.pathname.replace(/\/+$/, '');
  const urls = [`${url.origin}/.well-known/oauth-authorization-server${path}`];
  if (path && path !== '') urls.push(`${url.origin}/.well-known/oauth-authorization-server`);
  urls.push(`${url.origin}${path}/.well-known/openid-configuration`);
  return Array.from(new Set(urls));
}

/**
 * The canonical resource identifier sent as RFC 8707 `resource`.
 *
 * Query and fragment are dropped: the token is bound to the MCP endpoint, and leaving a
 * query string in would make an otherwise identical server look like a different audience.
 */
export function canonicalResource(serverUrl: string): string {
  const url = new URL(serverUrl);
  url.search = '';
  url.hash = '';
  return url.toString().replace(/\/$/, '');
}

/**
 * Refuse an endpoint that is neither HTTPS nor loopback.
 *
 * A plaintext authorization or token endpoint would put the code, and then the token, on
 * the wire in the clear. Loopback is allowed so a local development issuer still works.
 */
export function assertSecureEndpoint(endpoint: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(`The ${label} is not a valid URL.`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (url.protocol !== 'https:' && !loopback) {
    throw new Error(`The ${label} must use HTTPS. Refusing to send credentials to ${url.origin}.`);
  }
  return url;
}

/** True when the access token is missing, expired, or about to expire. */
export function tokensStale(
  tokens: OAuthTokens | null | undefined,
  now = Date.now(),
  skewMs = OAUTH_REFRESH_SKEW_MS
): boolean {
  if (!tokens?.accessToken) return true;
  if (!tokens.expiresAt) return false;
  return tokens.expiresAt - skewMs <= now;
}

/** Serialise the token set for the vault. The result is a secret in its entirety. */
export function serializeTokens(tokens: OAuthTokens): string {
  return JSON.stringify(tokens);
}

/**
 * Read a token set back out of the vault.
 *
 * Returns null rather than throwing for anything that is not a token document, because the
 * same vault slot also holds plain bearer tokens and API keys from the other auth kinds.
 */
export function parseTokens(secret: string | null | undefined): OAuthTokens | null {
  const raw = (secret ?? '').trim();
  if (!raw.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<OAuthTokens>;
    if (typeof parsed.accessToken !== 'string' || !parsed.accessToken) return null;
    return {
      accessToken: parsed.accessToken,
      tokenType: typeof parsed.tokenType === 'string' ? parsed.tokenType : 'Bearer',
      ...(typeof parsed.refreshToken === 'string' ? { refreshToken: parsed.refreshToken } : {}),
      ...(typeof parsed.expiresAt === 'number' ? { expiresAt: parsed.expiresAt } : {}),
      ...(typeof parsed.scope === 'string' ? { scope: parsed.scope } : {})
    };
  } catch {
    return null;
  }
}

/** Turn a token endpoint response body into a token set, or explain why it is not one. */
export function toTokens(body: Record<string, unknown>, now = Date.now()): OAuthTokens {
  const accessToken = typeof body.access_token === 'string' ? body.access_token.trim() : '';
  if (!accessToken) throw new Error('The authorization server returned no access token.');
  const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : null;
  return {
    accessToken,
    tokenType: typeof body.token_type === 'string' ? body.token_type : 'Bearer',
    ...(typeof body.refresh_token === 'string' && body.refresh_token
      ? { refreshToken: body.refresh_token }
      : {}),
    ...(expiresIn && expiresIn > 0 ? { expiresAt: now + expiresIn * 1000 } : {}),
    ...(typeof body.scope === 'string' ? { scope: body.scope } : {})
  };
}

/**
 * The authorization URL the user is sent to.
 *
 * `resource` is included because the MCP specification requires it: without it an issuer
 * may mint a token for a wider audience than the one MCP server the user just approved.
 */
export function buildAuthorizeUrl(input: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  state: string;
  challenge: string;
  resource: string;
  scope?: string;
}): string {
  const url = assertSecureEndpoint(input.authorizationEndpoint, 'authorization endpoint');
  const params = url.searchParams;
  params.set('response_type', 'code');
  params.set('client_id', input.clientId);
  params.set('redirect_uri', input.redirectUri);
  params.set('state', input.state);
  params.set('code_challenge', input.challenge);
  params.set('code_challenge_method', 'S256');
  params.set('resource', input.resource);
  if (input.scope) params.set('scope', input.scope);
  return url.toString();
}

/** What the loopback listener captured, once. */
export interface CallbackResult {
  code: string;
  state: string;
}

export interface LoopbackListener {
  redirectUri: string;
  /** Resolves with the single authorization response, or rejects with the reason. */
  result: Promise<CallbackResult>;
  close(): void;
}

/**
 * A one-shot loopback redirect listener on 127.0.0.1.
 *
 * Bound to the loopback interface explicitly — binding to every interface would put an
 * authorization code on the local network. The port is ephemeral because a fixed one could
 * already be taken, or squatted, by something else.
 */
export async function startLoopbackListener(
  timeoutMs = OAUTH_TIMEOUT_MS
): Promise<LoopbackListener> {
  let settle: (value: CallbackResult) => void = () => {};
  let fail: (reason: Error) => void = () => {};
  const result = new Promise<CallbackResult>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });

  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== CALLBACK_PATH) {
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('Not found');
      return;
    }
    const error = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    // The page is a fixed string: nothing from the query ever reaches it, so a crafted
    // redirect cannot render anything in the user's browser.
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(
      error || !code || !state
        ? '<!doctype html><meta charset="utf-8"><title>Sign-in failed</title><body style="font:15px system-ui;padding:40px">Sign-in did not complete. Return to Agent Control Panel for the reason.</body>'
        : '<!doctype html><meta charset="utf-8"><title>Signed in</title><body style="font:15px system-ui;padding:40px">Signed in. You can close this tab and return to Agent Control Panel.</body>'
    );
    if (error) fail(new Error(`The authorization server refused the request (${error}).`));
    else if (!code || !state) fail(new Error('The authorization response was incomplete.'));
    else settle({ code, state });
  });

  const timer = setTimeout(
    () => fail(new Error('Sign-in timed out. Nothing was changed; start it again when ready.')),
    timeoutMs
  );
  timer.unref?.();

  const close = (): void => {
    clearTimeout(timer);
    server.close();
  };
  void result.then(close, close);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    close();
    throw new Error('Could not open a local port to receive the sign-in redirect.');
  }
  return { redirectUri: `http://127.0.0.1:${address.port}${CALLBACK_PATH}`, result, close };
}

// ---------------------------------------------------------------------------
// Discovery and token calls
// ---------------------------------------------------------------------------

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const text = (await response.text()).slice(0, MAX_METADATA_BYTES);
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new Error('The server returned something that is not a JSON metadata document.');
  }
}

/**
 * Find the authorization server for an MCP endpoint.
 *
 * `resourceMetadata` is the pointer from the 401 challenge when the server gave one; the
 * well-known paths are tried in order otherwise. Every candidate that is not valid metadata
 * is skipped rather than fatal, because a host may answer 404 with an HTML page.
 */
export async function discoverIssuer(input: {
  serverUrl: string;
  resourceMetadata?: string;
  fetchImpl: FetchLike;
}): Promise<OAuthIssuer> {
  const candidates = [
    ...(input.resourceMetadata ? [input.resourceMetadata] : []),
    ...resourceMetadataUrls(input.serverUrl)
  ];
  let issuer: string | undefined;
  let scopes: string[] | undefined;
  for (const candidate of candidates) {
    try {
      const response = await input.fetchImpl(candidate, {
        headers: { accept: 'application/json' }
      });
      if (!response.ok) continue;
      const body = await readJson(response);
      const servers = Array.isArray(body.authorization_servers) ? body.authorization_servers : [];
      const first = servers.find((value) => typeof value === 'string' && value);
      if (typeof first === 'string') {
        issuer = first;
        if (Array.isArray(body.scopes_supported)) {
          scopes = body.scopes_supported.filter((s): s is string => typeof s === 'string');
        }
        break;
      }
    } catch {
      /* try the next candidate */
    }
  }
  if (!issuer) {
    throw new Error(
      'This server did not publish an authorization server. Ask its operator for the OAuth issuer, or use a bearer token instead.'
    );
  }

  for (const candidate of authorizationServerMetadataUrls(issuer)) {
    try {
      const response = await input.fetchImpl(candidate, {
        headers: { accept: 'application/json' }
      });
      if (!response.ok) continue;
      const body = await readJson(response);
      const authorizationEndpoint =
        typeof body.authorization_endpoint === 'string' ? body.authorization_endpoint : '';
      const tokenEndpoint = typeof body.token_endpoint === 'string' ? body.token_endpoint : '';
      if (!authorizationEndpoint || !tokenEndpoint) continue;
      const methods = Array.isArray(body.code_challenge_methods_supported)
        ? body.code_challenge_methods_supported
        : null;
      // OAuth 2.1 mandates S256. An issuer that advertises methods without it cannot be
      // used safely, and silently downgrading is exactly what PKCE exists to prevent.
      if (methods && !methods.includes('S256')) {
        throw new Error(
          'The authorization server does not support PKCE with S256, which this app requires.'
        );
      }
      assertSecureEndpoint(authorizationEndpoint, 'authorization endpoint');
      assertSecureEndpoint(tokenEndpoint, 'token endpoint');
      return {
        issuer,
        authorizationEndpoint,
        tokenEndpoint,
        ...(typeof body.registration_endpoint === 'string'
          ? { registrationEndpoint: body.registration_endpoint }
          : {}),
        ...(scopes?.length ? { scopesSupported: scopes } : {})
      };
    } catch (error) {
      // A refusal we raised ourselves is the answer, not a reason to try the next URL.
      if ((error as Error).message.includes('S256') || (error as Error).message.includes('HTTPS')) {
        throw error;
      }
    }
  }
  throw new Error(
    `Could not read the authorization server metadata for ${issuer}. Check the issuer with the server's operator.`
  );
}

/**
 * RFC 7591 dynamic client registration.
 *
 * Used only when the issuer offers it and the user has not supplied a client id, which is
 * the normal case for MCP: there is no opportunity to pre-register a desktop app with every
 * server someone might add.
 */
export async function registerClient(input: {
  registrationEndpoint: string;
  redirectUri: string;
  clientName: string;
  fetchImpl: FetchLike;
}): Promise<string> {
  assertSecureEndpoint(input.registrationEndpoint, 'registration endpoint');
  const response = await input.fetchImpl(input.registrationEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: input.clientName,
      redirect_uris: [input.redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      // A desktop app cannot keep a secret, so it registers as public and relies on PKCE.
      token_endpoint_auth_method: 'none',
      application_type: 'native'
    })
  });
  if (!response.ok) {
    throw new Error(
      `The authorization server refused to register this app (HTTP ${response.status}). Ask its operator for a client id and set it on the server.`
    );
  }
  const body = await readJson(response);
  const clientId = typeof body.client_id === 'string' ? body.client_id.trim() : '';
  if (!clientId) throw new Error('The authorization server registered no client id.');
  return clientId;
}

/** POST to the token endpoint and turn the answer into tokens or an actionable error. */
async function postToken(
  tokenEndpoint: string,
  form: Record<string, string>,
  fetchImpl: FetchLike,
  now: number
): Promise<OAuthTokens> {
  assertSecureEndpoint(tokenEndpoint, 'token endpoint');
  const response = await fetchImpl(tokenEndpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json'
    },
    body: new URLSearchParams(form).toString()
  });
  let body: Record<string, unknown> = {};
  try {
    body = await readJson(response);
  } catch {
    /* fall through to the status-based message */
  }
  if (!response.ok) {
    const code = typeof body.error === 'string' ? body.error : `HTTP ${response.status}`;
    const detail =
      typeof body.error_description === 'string' ? `: ${body.error_description.slice(0, 200)}` : '';
    throw new Error(`The authorization server rejected the request (${code})${detail}.`);
  }
  return toTokens(body, now);
}

export function exchangeAuthorizationCode(input: {
  tokenEndpoint: string;
  clientId: string;
  code: string;
  verifier: string;
  redirectUri: string;
  resource: string;
  fetchImpl: FetchLike;
  now?: number;
}): Promise<OAuthTokens> {
  return postToken(
    input.tokenEndpoint,
    {
      grant_type: 'authorization_code',
      code: input.code,
      code_verifier: input.verifier,
      client_id: input.clientId,
      redirect_uri: input.redirectUri,
      resource: input.resource
    },
    input.fetchImpl,
    input.now ?? Date.now()
  );
}

export async function refreshAccessToken(input: {
  tokenEndpoint: string;
  clientId: string;
  refreshToken: string;
  resource: string;
  fetchImpl: FetchLike;
  now?: number;
}): Promise<OAuthTokens> {
  const now = input.now ?? Date.now();
  const refreshed = await postToken(
    input.tokenEndpoint,
    {
      grant_type: 'refresh_token',
      refresh_token: input.refreshToken,
      client_id: input.clientId,
      resource: input.resource
    },
    input.fetchImpl,
    now
  );
  // Rotation is optional: an issuer that returns no new refresh token expects the old one
  // to keep working, and dropping it here would force a fresh sign-in on the next refresh.
  return refreshed.refreshToken ? refreshed : { ...refreshed, refreshToken: input.refreshToken };
}

// ---------------------------------------------------------------------------
// The whole flow
// ---------------------------------------------------------------------------

export interface AuthorizeResult {
  tokens: OAuthTokens;
  issuer: OAuthIssuer;
  /** The client id used, which may have come from dynamic registration. */
  clientId: string;
  resource: string;
}

export interface AuthorizeDeps {
  fetchImpl?: FetchLike;
  /** Opens the authorization URL in the user's own browser, never in an app window. */
  openExternal: (url: string) => Promise<void> | void;
  listen?: (timeoutMs?: number) => Promise<LoopbackListener>;
  random?: (size: number) => Buffer;
  now?: () => number;
  clientName?: string;
  timeoutMs?: number;
}

/**
 * Run the interactive sign-in for one MCP server.
 *
 * The authorization page is opened in the user's real browser rather than an embedded view:
 * an embedded window would ask people to type credentials into a surface this app controls,
 * and would hide the address bar that lets them check who is asking.
 */
export async function authorizeMcpServer(
  server: McpServer,
  deps: AuthorizeDeps
): Promise<AuthorizeResult> {
  if (server.transport !== 'http' || !server.url) {
    throw new Error('Interactive sign-in applies to HTTP MCP servers only.');
  }
  const fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const listen = deps.listen ?? startLoopbackListener;
  const now = deps.now ?? Date.now;
  const resource = canonicalResource(server.url);

  const issuer = await discoverIssuer({
    serverUrl: server.url,
    resourceMetadata: server.auth?.resourceMetadata,
    fetchImpl
  });

  const listener = await listen(deps.timeoutMs ?? OAUTH_TIMEOUT_MS);
  try {
    let clientId = (server.auth?.clientId ?? '').trim();
    if (!clientId) {
      if (!issuer.registrationEndpoint) {
        throw new Error(
          'This authorization server needs a client id and does not offer registration. Ask its operator for one and set it on the server.'
        );
      }
      clientId = await registerClient({
        registrationEndpoint: issuer.registrationEndpoint,
        redirectUri: listener.redirectUri,
        clientName: deps.clientName ?? 'Agent Control Panel',
        fetchImpl
      });
    }

    const pkce = createPkce(deps.random);
    const state = createState(deps.random);
    const scope = server.auth?.scope?.trim() || issuer.scopesSupported?.join(' ') || undefined;
    await deps.openExternal(
      buildAuthorizeUrl({
        authorizationEndpoint: issuer.authorizationEndpoint,
        clientId,
        redirectUri: listener.redirectUri,
        state,
        challenge: pkce.challenge,
        resource,
        ...(scope ? { scope } : {})
      })
    );

    const callback = await listener.result;
    if (!statesMatch(state, callback.state)) {
      throw new Error('The sign-in response did not match this request and was discarded.');
    }
    const tokens = await exchangeAuthorizationCode({
      tokenEndpoint: issuer.tokenEndpoint,
      clientId,
      code: callback.code,
      verifier: pkce.verifier,
      redirectUri: listener.redirectUri,
      resource,
      fetchImpl,
      now: now()
    });
    return { tokens, issuer, clientId, resource };
  } finally {
    listener.close();
  }
}

/**
 * Return a usable access token, refreshing first when the stored one is stale.
 *
 * Returns null when there is nothing to refresh with, so the caller can report that a
 * sign-in is needed rather than retrying a request that will certainly 401.
 */
export async function freshAccessToken(input: {
  server: McpServer;
  tokens: OAuthTokens;
  fetchImpl?: FetchLike;
  now?: number;
  onRefreshed?: (tokens: OAuthTokens) => Promise<void> | void;
}): Promise<OAuthTokens | null> {
  const now = input.now ?? Date.now();
  if (!tokensStale(input.tokens, now)) return input.tokens;
  const auth = input.server.auth;
  if (!input.tokens.refreshToken || !auth?.tokenEndpoint || !auth.clientId || !input.server.url) {
    return null;
  }
  const refreshed = await refreshAccessToken({
    tokenEndpoint: auth.tokenEndpoint,
    clientId: auth.clientId,
    refreshToken: input.tokens.refreshToken,
    resource: canonicalResource(input.server.url),
    fetchImpl: input.fetchImpl ?? ((url, init) => fetch(url, init)),
    now
  });
  await input.onRefreshed?.(refreshed);
  return refreshed;
}
