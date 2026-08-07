import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('@/lib/api', () => ({ api: {} }));

import { OAuthPanel } from './McpPage';

/**
 * Backlog coverage: US-1401 interactive OAuth 2.1, the renderer surface.
 *
 * The page's whole job here is to say truthfully whether this machine currently holds a
 * usable sign-in, and to offer the one action that changes that. It must never imply it can
 * see a token, and it must not offer a sign-in for a server that was never saved — the
 * tokens are bound to a persisted record and would have nowhere to land.
 */
type PanelProps = Parameters<typeof OAuthPanel>[0];

function panel(patch: Partial<PanelProps['draft']> = {}, rest: Partial<PanelProps> = {}): string {
  return renderToStaticMarkup(
    <OAuthPanel
      draft={{
        id: 'server-1',
        hasSecret: false,
        authClientId: '',
        authScope: '',
        authIssuer: '',
        authorizedAt: null,
        authExpiresAt: null,
        ...patch
      }}
      busy={false}
      onChange={() => undefined}
      onSignIn={() => undefined}
      onSignOut={() => undefined}
      {...rest}
    />
  );
}

describe('OAuth sign-in panel (US-1401)', () => {
  it('says plainly that an unsigned server will refuse tool calls', () => {
    const html = panel();

    expect(html).toContain('Not signed in');
    expect(html).toContain('refuse tool calls');
    expect(html).toContain('Sign in');
  });

  it('reports the issuer and the token lifetime once signed in', () => {
    const html = panel({
      hasSecret: true,
      authIssuer: 'https://auth.example.com',
      authExpiresAt: Date.now() + 3_600_000
    });

    expect(html).toContain('Signed in');
    expect(html).toContain('https://auth.example.com');
    expect(html).toContain('Access token valid until');
    expect(html).toContain('Sign out');
  });

  it('flags a lapsed token instead of claiming the sign-in still works', () => {
    const html = panel({ hasSecret: true, authExpiresAt: Date.now() - 1_000 });

    expect(html).toContain('lapsed');
    expect(html).toContain('refreshed automatically');
  });

  it('refuses to sign in before the server has been saved', () => {
    const html = panel({ id: null });

    expect(html).toContain('disabled');
    expect(html).toContain('Save the server first');
  });

  it('offers no sign-out for a server with no credential', () => {
    expect(panel()).not.toContain('Sign out');
  });

  it('says the sign-in is waiting on the browser while it runs', () => {
    expect(panel({}, { busy: true })).toContain('Waiting for your browser');
  });

  it('describes client id and scope as optional, because registration is usually dynamic', () => {
    const html = panel();

    expect(html).toContain('Client id (optional)');
    expect(html).toContain('Scope (optional)');
    expect(html).toContain('Registered automatically if left blank');
  });

  it('states where the tokens go, and that this page never sees them', () => {
    const html = panel();

    expect(html).toContain('encrypted vault');
    expect(html).toContain('never sees them');
    // The browser is the user's own, so they can check who is asking for consent.
    expect(html).toContain('your own browser');
    expect(html).toContain('loopback');
  });

  it('escapes an issuer that carries markup', () => {
    const html = panel({ hasSecret: true, authIssuer: '<img src=x onerror=alert(1)>' });

    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });
});
