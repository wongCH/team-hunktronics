import { useEffect, useMemo, useState } from 'react';
import clsx from 'clsx';
import type {
  McpAuthType,
  McpServer,
  McpTestResult,
  McpToolCatalog,
  McpToolDescriptor,
  McpTransport
} from '@shared/types';
import { useAppStore } from '@/store/useAppStore';
import { api } from '@/lib/api';
import { PlusIcon, PlugIcon, TrashIcon } from '@/components/icons';

interface DraftServer {
  id: string | null;
  createdAt: number | null;
  label: string;
  transport: McpTransport;
  url: string;
  command: string;
  args: string;
  tools: string;
  env: string;
  authType: McpAuthType;
  authName: string;
  /** OAuth 2.1 (US-1401). All non-secret; the tokens themselves never reach this page. */
  authClientId: string;
  authScope: string;
  authIssuer: string;
  /** Epoch ms of the last successful sign-in, and when the access token lapses. */
  authorizedAt: number | null;
  authExpiresAt: number | null;
  /** True when the vault already holds a credential for this server. Never the value. */
  hasSecret: boolean;
  /** Newly typed credential, held only until save hands it to the main process. */
  secret: string;
  trustAnnotations: boolean;
  enabled: boolean;
}

const EMPTY_DRAFT: DraftServer = {
  id: null,
  createdAt: null,
  label: '',
  transport: 'http',
  url: '',
  command: '',
  args: '',
  tools: '*',
  env: '',
  authType: 'none',
  authName: '',
  authClientId: '',
  authScope: '',
  authIssuer: '',
  authorizedAt: null,
  authExpiresAt: null,
  hasSecret: false,
  secret: '',
  // Off by default, and never turned on by a preset: trusting a server's own read-only
  // claim is a decision only the person configuring it can make.
  trustAnnotations: false,
  enabled: true
};

interface Preset {
  id: string;
  name: string;
  hint: string;
  draft: Partial<DraftServer>;
}

/**
 * Verified connection recipes. Work IQ and Microsoft 365 use stdio because their remote
 * endpoints require an interactive Entra ID / OAuth 2.1 flow this app cannot perform yet.
 */
const PRESETS: Preset[] = [
  {
    id: 'msx',
    name: 'Microsoft MSX CRM (pipeline, accounts, ACR)',
    hint: 'Microsoft sales CRM server used by Scout. Requires Node.js 22+, Azure CLI, Microsoft corporate VPN, and access to the mcaps-microsoft repository. After connecting, run msx_auth_status or msx_login before querying CRM data.',
    draft: {
      label: 'Microsoft MSX CRM',
      transport: 'stdio',
      command: 'npx',
      args: '-y github:mcaps-microsoft/msx-mcp#v0.20.0',
      tools: '*',
      url: ''
    }
  },
  {
    id: 'workiq',
    name: 'Microsoft Work IQ (email, meetings, Teams)',
    hint: 'Official Work IQ MCP server (13 tools). The first Test opens a browser for Entra ID sign-in and can take a minute. Accept the EULA once with `npx -y @microsoft/workiq accept-eula`, or let an agent call the server\'s accept_eula tool. Mail lives behind fetch — e.g. entityUrls ["/me/messages"].',
    draft: {
      label: 'Microsoft Work IQ',
      transport: 'stdio',
      command: 'npx',
      args: '-y @microsoft/workiq mcp',
      tools: '*',
      url: ''
    }
  },
  {
    id: 'ms365',
    name: 'Microsoft 365 mail (community server)',
    hint: 'Community Microsoft Graph server. Add `--org-mode` for work or school accounts. Sign in with its `login` tool the first time.',
    draft: {
      label: 'Microsoft 365 Mail',
      transport: 'stdio',
      command: 'npx',
      args: '-y @softeria/ms-365-mcp-server',
      tools: '*',
      url: ''
    }
  },
  {
    id: 'learn',
    name: 'Microsoft Learn docs',
    hint: 'Public streamable-HTTP server. No sign-in, no API key — Test should connect immediately.',
    draft: {
      label: 'Microsoft Learn',
      transport: 'http',
      url: 'https://learn.microsoft.com/api/mcp',
      command: '',
      args: '',
      tools: '*'
    }
  }
];

/** Format a key/value record back into `KEY=value` lines for editing. */
function mapToLines(map?: Record<string, string>): string {
  if (!map) return '';
  return Object.entries(map)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
}

/** Parse `KEY=value` lines into a record, ignoring blanks and comments. */
function linesToMap(text: string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return Object.keys(out).length ? out : undefined;
}

function toDraft(server: McpServer): DraftServer {
  return {
    id: server.id,
    createdAt: server.createdAt,
    label: server.label,
    transport: server.transport,
    url: server.url ?? '',
    command: server.command ?? '',
    args: (server.args ?? []).join(' '),
    tools: (server.tools ?? ['*']).join(' '),
    env: mapToLines(server.env),
    authType: server.auth?.type ?? 'none',
    authName: server.auth?.name ?? '',
    authClientId: server.auth?.clientId ?? '',
    authScope: server.auth?.scope ?? '',
    authIssuer: server.auth?.issuer ?? '',
    authorizedAt: server.auth?.authorizedAt ?? null,
    authExpiresAt: server.auth?.expiresAt ?? null,
    hasSecret: server.auth?.hasSecret === true,
    secret: '',
    trustAnnotations: server.trustAnnotations === true,
    enabled: server.enabled
  };
}

/** The credential types each transport can carry. stdio has no request headers. */
function authOptions(transport: McpTransport): Array<{ value: McpAuthType; label: string }> {
  return transport === 'http'
    ? [
        { value: 'none', label: 'None' },
        { value: 'oauth', label: 'Sign in with OAuth 2.1 (interactive)' },
        { value: 'bearer', label: 'Bearer token (Authorization header)' },
        { value: 'header', label: 'API key in a custom header' }
      ]
    : [
        { value: 'none', label: 'None' },
        { value: 'env', label: 'Secret in an environment variable' }
      ];
}

/**
 * Assemble a persisted McpServer shape from the current draft. `auth.hasSecret` is only a
 * hint here — the main process overwrites it with the vault's real state — and the secret
 * value itself is never part of this record.
 */
function draftToServer(draft: DraftServer): McpServer {
  const authType: McpAuthType = authOptions(draft.transport).some(
    (option) => option.value === draft.authType
  )
    ? draft.authType
    : 'none';
  return {
    id: draft.id ?? crypto.randomUUID(),
    label: draft.label.trim(),
    transport: draft.transport,
    enabled: draft.enabled,
    env: linesToMap(draft.env),
    tools: draft.tools.trim() ? draft.tools.trim().split(/\s+/) : ['*'],
    trustAnnotations: draft.trustAnnotations,
    ...(authType === 'none'
      ? {}
      : {
          auth: {
            type: authType,
            ...(authType === 'bearer' || authType === 'oauth'
              ? {}
              : { name: draft.authName.trim() }),
            ...(authType === 'oauth'
              ? {
                  ...(draft.authClientId.trim() ? { clientId: draft.authClientId.trim() } : {}),
                  ...(draft.authScope.trim() ? { scope: draft.authScope.trim() } : {}),
                  ...(draft.authIssuer.trim() ? { issuer: draft.authIssuer.trim() } : {})
                }
              : {}),
            hasSecret: draft.hasSecret || Boolean(draft.secret.trim())
          }
        }),
    createdAt: draft.createdAt ?? Date.now(),
    updatedAt: Date.now(),
    ...(draft.transport === 'http'
      ? { url: draft.url.trim() }
      : {
          command: draft.command.trim(),
          args: draft.args.trim() ? draft.args.trim().split(/\s+/) : []
        })
  };
}

/**
 * Interactive OAuth 2.1 sign-in for one HTTP MCP server (US-1401).
 *
 * The whole exchange happens in the main process. Nothing here holds a code or a token, and
 * the only credential state this page can see is whether one exists and when it lapses —
 * which is exactly the same guarantee the other credential kinds already give.
 *
 * Client id and scope are optional because the common case needs neither: an issuer that
 * offers dynamic registration will hand out a client id during sign-in.
 *
 * Exported prop-driven so the tests can drive every state without the store.
 */
export function OAuthPanel({
  draft,
  busy,
  onChange,
  onSignIn,
  onSignOut
}: {
  draft: Pick<
    DraftServer,
    'id' | 'hasSecret' | 'authClientId' | 'authScope' | 'authIssuer' | 'authorizedAt' | 'authExpiresAt'
  >;
  busy: boolean;
  onChange: (patch: Partial<DraftServer>) => void;
  onSignIn: () => void;
  onSignOut: () => void;
}) {
  const lapsed = draft.authExpiresAt !== null && draft.authExpiresAt <= Date.now();
  return (
    <div className="space-y-3 rounded-lg border border-border bg-white/[0.02] p-3">
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="label" htmlFor="mcp-oauth-client">
            Client id (optional)
          </label>
          <input
            id="mcp-oauth-client"
            className="field font-mono text-xs"
            placeholder="Registered automatically if left blank"
            value={draft.authClientId}
            onChange={(e) => onChange({ authClientId: e.currentTarget.value })}
          />
        </div>
        <div>
          <label className="label" htmlFor="mcp-oauth-scope">
            Scope (optional)
          </label>
          <input
            id="mcp-oauth-scope"
            className="field font-mono text-xs"
            placeholder="Space-separated, e.g. mcp:read mcp:write"
            value={draft.authScope}
            onChange={(e) => onChange({ authScope: e.currentTarget.value })}
          />
        </div>
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        <button
          className="btn-primary"
          disabled={busy || !draft.id}
          title={draft.id ? undefined : 'Save the server first, then sign in.'}
          onClick={onSignIn}
        >
          {busy ? 'Waiting for your browser…' : draft.hasSecret ? 'Sign in again' : 'Sign in'}
        </button>
        {draft.hasSecret && draft.id && (
          <button className="btn-ghost" disabled={busy} onClick={onSignOut}>
            Sign out
          </button>
        )}
        <span
          className={clsx(
            'text-[11px]',
            !draft.hasSecret
              ? 'text-amber-300'
              : lapsed
                ? 'text-amber-300'
                : 'text-content-faint'
          )}
        >
          {!draft.hasSecret
            ? 'Not signed in. This server will refuse tool calls until you are.'
            : lapsed
              ? 'The access token has lapsed. It is refreshed automatically when a refresh token was issued; sign in again if calls keep failing.'
              : `Signed in${draft.authIssuer ? ` to ${draft.authIssuer}` : ''}.${
                  draft.authExpiresAt
                    ? ` Access token valid until ${new Date(draft.authExpiresAt).toLocaleString()}.`
                    : ''
                }`}
        </span>
      </div>
      <p className="text-[11px] text-content-faint">
        Sign-in opens your own browser so you can see who is asking, and the redirect is
        received on a one-shot loopback port. Tokens are written straight to the encrypted
        vault; this page never sees them.
      </p>
    </div>
  );
}

export function McpPage() {
  const mcpServers = useAppStore((s) => s.mcpServers);
  const saveMcpServer = useAppStore((s) => s.saveMcpServer);
  const deleteMcpServer = useAppStore((s) => s.deleteMcpServer);

  const [draft, setDraft] = useState<DraftServer | null>(null);
  const [presetHint, setPresetHint] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [authorizing, setAuthorizing] = useState(false);
  const [results, setResults] = useState<Record<string, McpTestResult>>({});
  const [catalogs, setCatalogs] = useState<McpToolCatalog[]>([]);

  const editing = useMemo(() => Boolean(draft?.id), [draft]);

  // Persisted discovery snapshots. The main process withholds expired entries, so anything
  // shown here is still inside its recorded TTL.
  async function refreshCatalogs() {
    try {
      setCatalogs(await api.mcpServers.catalog());
    } catch {
      setCatalogs([]);
    }
  }

  useEffect(() => {
    void refreshCatalogs();
  }, []);

  function openNew(preset?: Partial<DraftServer>) {
    setError(null);
    setPresetHint(null);
    setDraft({ ...EMPTY_DRAFT, ...preset });
  }

  function applyPreset(preset: Preset) {
    setError(null);
    setPresetHint(preset.hint);
    setDraft((current) => ({ ...(current ?? EMPTY_DRAFT), ...preset.draft }));
  }

  async function runTest(server: McpServer, key: string) {
    setTesting(key);
    setResults((r) => {
      const next = { ...r };
      delete next[key];
      return next;
    });
    try {
      const result = await api.mcpServers.test(server);
      setResults((r) => ({ ...r, [key]: result }));
      await refreshCatalogs();
    } catch (err) {
      setResults((r) => ({ ...r, [key]: { ok: false, message: (err as Error).message } }));
    } finally {
      setTesting(null);
    }
  }

  async function save() {
    if (!draft) return;
    setError(null);
    setSaving(true);
    try {
      const server = draftToServer(draft);
      await saveMcpServer(server);
      // The credential is handed to the main process separately so it lands in the
      // encrypted vault; it is never part of the record written to mcp-servers.json.
      const secret = draft.secret.trim();
      if (secret && server.auth) await api.mcpServers.setSecret(server.id, secret);
      setDraft(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function clearSecret() {
    if (!draft?.id) return;
    setError(null);
    try {
      await api.mcpServers.clearSecret(draft.id);
      setDraft({ ...draft, hasSecret: false, secret: '', authorizedAt: null, authExpiresAt: null });
    } catch (err) {
      setError((err as Error).message);
    }
  }

  /**
   * Interactive OAuth 2.1 sign-in (US-1401).
   *
   * The server must already be saved: the flow binds tokens to a persisted record, and a
   * draft that was never written has nowhere for them to land. The main process reports
   * the outcome as a sentence rather than throwing, because an abandoned sign-in is an
   * ordinary thing for a person to do, not an error.
   */
  async function signIn() {
    if (!draft?.id) return;
    setError(null);
    setAuthorizing(true);
    try {
      const result = await api.mcpServers.authorize(draft.id);
      // The handler returns the authoritative list, including the endpoints discovery
      // resolved, so the page never has to re-derive them.
      useAppStore.setState({ mcpServers: result.servers });
      const saved = result.servers.find((server) => server.id === draft.id);
      if (saved) setDraft(toDraft(saved));
      if (!result.ok) setError(result.message);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setAuthorizing(false);
    }
  }

  return (
    <div className="flex-1 flex flex-col min-h-0">
      <div className="app-drag h-11 shrink-0" />
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-3xl mx-auto px-8 py-4 pb-12 space-y-8">
          <div className="flex items-start gap-3">
            <div className="flex-1">
              <h1 className="text-2xl font-semibold mb-1">MCP Servers</h1>
              <p className="text-content-muted text-sm">
                Connect Model Context Protocol servers — Microsoft MSX for CRM pipeline and account
                data, Work IQ for Microsoft 365, or Microsoft Learn for documentation. Grant an
                agent the <span className="font-mono text-xs">MCP server</span> tool and it can call
                these tools during a run. Calls a server does not declare read-only need approval in
                Operations unless the agent is set to autonomous.
              </p>
            </div>
            {!draft && (
              <button className="btn-primary" onClick={() => openNew()}>
                <PlusIcon className="w-4 h-4" /> Add server
              </button>
            )}
          </div>

          {draft && (
            <section className="panel bg-surface p-4 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold">{editing ? 'Edit server' : 'New server'}</h2>
              </div>

              {!editing && (
                <div className="space-y-2">
                  <span className="label">Start from a verified preset</span>
                  <div className="flex flex-wrap gap-2">
                    {PRESETS.map((preset) => (
                      <button
                        key={preset.id}
                        className="chip hover:border-neon/50 hover:text-neon transition-colors"
                        onClick={() => applyPreset(preset)}
                      >
                        <PlugIcon className="w-3.5 h-3.5" /> {preset.name}
                      </button>
                    ))}
                  </div>
                  {presetHint && <p className="text-[11px] text-content-faint">{presetHint}</p>}
                </div>
              )}

              <div>
                <label className="label" htmlFor="mcp-label">
                  Name
                </label>
                <input
                  id="mcp-label"
                  className="field"
                  placeholder="Microsoft Work IQ"
                  value={draft.label}
                  onChange={(e) => setDraft({ ...draft, label: e.currentTarget.value })}
                />
              </div>

              <div>
                <label className="label" htmlFor="mcp-transport">
                  Transport
                </label>
                <select
                  id="mcp-transport"
                  className="field cursor-pointer"
                  value={draft.transport}
                  onChange={(e) =>
                    setDraft({ ...draft, transport: e.currentTarget.value as McpTransport })
                  }
                >
                  <option value="http">HTTP / SSE (remote server)</option>
                  <option value="stdio">stdio (local command)</option>
                </select>
              </div>

              {draft.transport === 'http' ? (
                <div>
                  <label className="label" htmlFor="mcp-url">
                    Server URL
                  </label>
                  <input
                    id="mcp-url"
                    className="field"
                    placeholder="https://learn.microsoft.com/api/mcp"
                    value={draft.url}
                    onChange={(e) => setDraft({ ...draft, url: e.currentTarget.value })}
                  />
                </div>
              ) : (
                <>
                  <div>
                    <label className="label" htmlFor="mcp-command">
                      Command
                    </label>
                    <input
                      id="mcp-command"
                      className="field"
                      placeholder="npx"
                      value={draft.command}
                      onChange={(e) => setDraft({ ...draft, command: e.currentTarget.value })}
                    />
                  </div>
                  <div>
                    <label className="label" htmlFor="mcp-args">
                      Arguments
                    </label>
                    <input
                      id="mcp-args"
                      className="field"
                      placeholder="-y @modelcontextprotocol/server-name"
                      value={draft.args}
                      onChange={(e) => setDraft({ ...draft, args: e.currentTarget.value })}
                    />
                  </div>
                </>
              )}

              <div>
                <label className="label" htmlFor="mcp-env">
                  {draft.transport === 'http' ? 'Headers' : 'Environment'} (KEY=value per line)
                </label>
                <textarea
                  id="mcp-env"
                  className="field font-mono text-xs min-h-[76px]"
                  placeholder={
                    draft.transport === 'http' ? 'X-Client-Region=westus' : 'LOG_LEVEL=info'
                  }
                  value={draft.env}
                  onChange={(e) => setDraft({ ...draft, env: e.currentTarget.value })}
                />
                <p className="text-[11px] text-content-faint mt-1">
                  Non-secret values only — these are stored in plain text. Put tokens and API keys
                  under Authentication above.
                </p>
              </div>

              <div>
                <label className="label" htmlFor="mcp-tools">
                  Allowed tools (space-separated, * for all)
                </label>
                <input
                  id="mcp-tools"
                  className="field"
                  placeholder="*"
                  value={draft.tools}
                  onChange={(e) => setDraft({ ...draft, tools: e.currentTarget.value })}
                />
              </div>

              <div>
                <label className="label" htmlFor="mcp-auth-type">
                  Authentication
                </label>
                <select
                  id="mcp-auth-type"
                  className="field cursor-pointer"
                  value={draft.authType}
                  onChange={(e) =>
                    setDraft({ ...draft, authType: e.currentTarget.value as McpAuthType })
                  }
                >
                  {authOptions(draft.transport).map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
                <p className="text-[11px] text-content-faint mt-1">
                  The credential is stored in the OS-encrypted vault, never in
                  <span className="font-mono"> mcp-servers.json</span>. Choose
                  <b> Sign in with OAuth 2.1</b> for a server that asks for an interactive
                  consent: your own browser opens, and the tokens come back into the vault.
                </p>
              </div>

              {draft.authType === 'oauth' && (
                <OAuthPanel
                  draft={draft}
                  busy={authorizing}
                  onChange={(patch) => setDraft({ ...draft, ...patch })}
                  onSignIn={() => void signIn()}
                  onSignOut={() => void clearSecret()}
                />
              )}

              {draft.authType !== 'none' && draft.authType !== 'oauth' && (
                <>
                  {draft.authType !== 'bearer' && (
                    <div>
                      <label className="label" htmlFor="mcp-auth-name">
                        {draft.authType === 'header' ? 'Header name' : 'Variable name'}
                      </label>
                      <input
                        id="mcp-auth-name"
                        className="field font-mono text-xs"
                        placeholder={draft.authType === 'header' ? 'X-Api-Key' : 'API_KEY'}
                        value={draft.authName}
                        onChange={(e) => setDraft({ ...draft, authName: e.currentTarget.value })}
                      />
                    </div>
                  )}
                  <div>
                    <label className="label" htmlFor="mcp-secret">
                      {draft.hasSecret ? 'Replace stored credential' : 'Credential'}
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        id="mcp-secret"
                        type="password"
                        autoComplete="off"
                        className="field font-mono text-xs"
                        placeholder={draft.hasSecret ? '•••••••• stored' : 'Paste the token or key'}
                        value={draft.secret}
                        onChange={(e) => setDraft({ ...draft, secret: e.currentTarget.value })}
                      />
                      {draft.hasSecret && draft.id && (
                        <button className="btn-ghost shrink-0" onClick={() => void clearSecret()}>
                          Remove
                        </button>
                      )}
                    </div>
                    <p className="text-[11px] text-content-faint mt-1">
                      {draft.hasSecret
                        ? 'A credential is stored for this server. It is never displayed or sent back to this page.'
                        : 'Write-only: once saved, the value cannot be read back out of the app.'}
                    </p>
                  </div>
                </>
              )}

              <label className="flex items-start gap-2 text-sm text-content-muted cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-1 shrink-0"
                  checked={draft.trustAnnotations}
                  onChange={(e) =>
                    setDraft({ ...draft, trustAnnotations: e.currentTarget.checked })
                  }
                />
                <span>
                  Trust this server&apos;s read-only claims
                  <span className="block text-[11px] text-amber-300/90">
                    Risk: when this is on, any tool the server labels read-only skips the approval
                    gate and runs without asking you. The label is chosen by the server, not
                    verified by this app, so a compromised or careless server can run a destructive
                    tool unattended. Leave this off unless you operate the server.
                  </span>
                </span>
              </label>

              <label className="flex items-center gap-2 text-sm text-content-muted cursor-pointer">
                <input
                  type="checkbox"
                  checked={draft.enabled}
                  onChange={(e) => setDraft({ ...draft, enabled: e.currentTarget.checked })}
                />
                Enabled
              </label>

              {error && <p className="text-xs text-red-400">{error}</p>}

              <div className="flex items-center gap-2">
                <button className="btn-primary" onClick={() => void save()} disabled={saving}>
                  {saving ? 'Saving…' : editing ? 'Save changes' : 'Add server'}
                </button>
                <button
                  className="btn-outline"
                  onClick={() => void runTest(draftToServer(draft), 'draft')}
                  disabled={testing === 'draft'}
                >
                  {testing === 'draft' ? 'Testing…' : 'Test connection'}
                </button>
                <button className="btn-ghost" onClick={() => setDraft(null)} disabled={saving}>
                  Cancel
                </button>
              </div>

              {testing === 'draft' && (
                <p className="text-xs text-content-faint">
                  Launching the server and running the MCP handshake. A browser window may open for
                  sign-in — this can take up to 2 minutes on first run.
                </p>
              )}
              {results['draft'] && <TestResultCard result={results['draft']} />}
            </section>
          )}

          <section>
            <div className="panel bg-surface overflow-hidden">
              {mcpServers.map((server) => (
                <div
                  key={server.id}
                  className="px-4 py-3 border-b border-border last:border-0 space-y-2"
                >
                  <div className="flex items-center gap-3">
                    <span
                      className={clsx(
                        'block w-2 h-2 rounded-full shrink-0',
                        server.enabled ? 'bg-emerald-400 shadow-neon-sm' : 'bg-white/20'
                      )}
                      title={server.enabled ? 'Enabled' : 'Disabled'}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-medium truncate">{server.label}</div>
                      <div className="text-[11px] text-content-faint truncate">
                        {server.transport === 'http'
                          ? server.url
                          : [server.command, ...(server.args ?? [])].join(' ')}
                      </div>
                    </div>
                    <span className="chip">{server.transport}</span>
                    {server.auth && server.auth.type !== 'none' && (
                      <span
                        className="chip"
                        title={
                          server.auth.hasSecret
                            ? 'Credential stored in the encrypted vault'
                            : 'No credential stored yet'
                        }
                      >
                        {server.auth.hasSecret ? '🔒 vault' : '⚠ no key'}
                      </span>
                    )}
                    {server.trustAnnotations && (
                      <span
                        className="chip !border-amber-500/40 !text-amber-300"
                        title="This server's read-only claims are trusted, so those tools skip the approval gate."
                      >
                        trusts hints
                      </span>
                    )}
                    <button
                      className="btn-outline !py-1.5 !px-2.5"
                      title={`Test ${server.label}`}
                      onClick={() => void runTest(server, server.id)}
                      disabled={testing === server.id}
                    >
                      {testing === server.id ? 'Testing…' : 'Test'}
                    </button>
                    <button
                      className="btn-ghost !p-2"
                      title={`Edit ${server.label}`}
                      onClick={() => {
                        setError(null);
                        setDraft(toDraft(server));
                      }}
                    >
                      Edit
                    </button>
                    <button
                      className="btn-danger !p-2"
                      title={`Delete ${server.label}`}
                      onClick={() => void deleteMcpServer(server.id)}
                    >
                      <TrashIcon className="w-4 h-4" />
                    </button>
                  </div>
                  {testing === server.id && (
                    <p className="text-[11px] text-content-faint pl-5">
                      Running MCP handshake… a sign-in window may open (up to ~2 min on first run).
                    </p>
                  )}
                  {results[server.id] && (
                    <div className="pl-5">
                      <TestResultCard result={results[server.id]} />
                    </div>
                  )}
                  {!results[server.id] && (
                    <CatalogCard catalog={catalogs.find((entry) => entry.serverId === server.id)} />
                  )}
                </div>
              ))}
              {mcpServers.length === 0 && (
                <p className="px-4 py-5 text-xs text-content-faint">
                  No MCP servers yet. Add one to extend your agents with external tools — start with
                  Microsoft MSX CRM for sales data or Work IQ for mail and calendar.
                </p>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

function TestResultCard({ result }: { result: McpTestResult }) {
  return (
    <div
      className={clsx(
        'rounded-lg border p-3 text-xs space-y-1.5',
        result.ok ? 'border-emerald-500/40 bg-emerald-500/10' : 'border-red-500/40 bg-red-500/10'
      )}
    >
      <div className={clsx('font-medium', result.ok ? 'text-emerald-300' : 'text-red-300')}>
        {result.ok ? '✓ Connected' : '✕ Failed'}
        {typeof result.toolCount === 'number' && ` · ${result.toolCount} tool(s)`}
      </div>
      <p className="text-content-muted">{result.message}</p>
      {result.toolDetails && result.toolDetails.length > 0 ? (
        <ToolList tools={result.toolDetails} />
      ) : (
        result.tools &&
        result.tools.length > 0 && (
          <div className="flex flex-wrap gap-1 pt-0.5">
            {result.tools.slice(0, 24).map((tool) => (
              <span key={tool} className="chip !py-0.5 !text-[10px]">
                {tool}
              </span>
            ))}
          </div>
        )
      )}
      {result.logs && (
        <pre className="mt-1 max-h-40 overflow-auto rounded bg-black/30 p-2 text-[10px] leading-snug text-content-faint whitespace-pre-wrap">
          {result.logs}
        </pre>
      )}
    </div>
  );
}

/** A persisted discovery snapshot, shown when there is no fresher live test result. */
function CatalogCard({ catalog }: { catalog?: McpToolCatalog }) {
  const [open, setOpen] = useState(false);
  if (!catalog || catalog.tools.length === 0) return null;
  return (
    <div className="pl-5 space-y-1.5">
      <button
        className="text-[11px] text-content-faint hover:text-content-muted transition-colors"
        onClick={() => setOpen((value) => !value)}
      >
        {open ? '▾' : '▸'} {catalog.tools.length} tool(s) discovered{' '}
        {new Date(catalog.discoveredAt).toLocaleString()} · refreshes after{' '}
        {new Date(catalog.expiresAt).toLocaleString()}
      </button>
      {open && <ToolList tools={catalog.tools} />}
    </div>
  );
}

/**
 * Tool names, titles, descriptions, and schemas are supplied by the remote server. They are
 * bounded and sanitized in the main process and rendered here as plain text only — never as
 * markup, and never as instructions to an agent.
 */
function ToolList({ tools }: { tools: McpToolDescriptor[] }) {
  return (
    <ul className="space-y-1.5 pt-0.5">
      {tools.slice(0, 50).map((tool) => (
        <li key={`${tool.serverId}:${tool.name}`} className="rounded border border-border p-2">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="font-mono text-[11px]">{tool.name}</span>
            {tool.title && <span className="text-[11px] text-content-muted">{tool.title}</span>}
            {tool.readOnlyHint && (
              <span className="chip !py-0 !text-[10px]" title="Treated as side-effect free">
                read-only
              </span>
            )}
          </div>
          {tool.description && (
            <p className="text-[11px] text-content-faint mt-1 whitespace-pre-wrap">
              {tool.description}
            </p>
          )}
          {tool.inputSchema !== undefined && (
            <pre className="mt-1 max-h-32 overflow-auto rounded bg-black/30 p-2 text-[10px] leading-snug text-content-faint whitespace-pre-wrap">
              {JSON.stringify(tool.inputSchema, null, 2)}
            </pre>
          )}
        </li>
      ))}
    </ul>
  );
}
