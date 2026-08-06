import { useMemo, useState } from 'react';
import clsx from 'clsx';
import type { McpServer, McpTestResult, McpTransport } from '@shared/types';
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
    enabled: server.enabled
  };
}

/** Assemble a persisted McpServer shape from the current draft. */
function draftToServer(draft: DraftServer): McpServer {
  return {
    id: draft.id ?? crypto.randomUUID(),
    label: draft.label.trim(),
    transport: draft.transport,
    enabled: draft.enabled,
    env: linesToMap(draft.env),
    tools: draft.tools.trim() ? draft.tools.trim().split(/\s+/) : ['*'],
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

export function McpPage() {
  const mcpServers = useAppStore((s) => s.mcpServers);
  const saveMcpServer = useAppStore((s) => s.saveMcpServer);
  const deleteMcpServer = useAppStore((s) => s.deleteMcpServer);

  const [draft, setDraft] = useState<DraftServer | null>(null);
  const [presetHint, setPresetHint] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, McpTestResult>>({});

  const editing = useMemo(() => Boolean(draft?.id), [draft]);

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
      await saveMcpServer(draftToServer(draft));
      setDraft(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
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
                these tools during a run. Calls a server does not declare read-only need approval
                in Operations unless the agent is set to autonomous.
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
                    draft.transport === 'http' ? 'Authorization=Bearer <token>' : 'API_KEY=your-key'
                  }
                  value={draft.env}
                  onChange={(e) => setDraft({ ...draft, env: e.currentTarget.value })}
                />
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
      {result.tools && result.tools.length > 0 && (
        <div className="flex flex-wrap gap-1 pt-0.5">
          {result.tools.slice(0, 24).map((tool) => (
            <span key={tool} className="chip !py-0.5 !text-[10px]">
              {tool}
            </span>
          ))}
        </div>
      )}
      {result.logs && (
        <pre className="mt-1 max-h-40 overflow-auto rounded bg-black/30 p-2 text-[10px] leading-snug text-content-faint whitespace-pre-wrap">
          {result.logs}
        </pre>
      )}
    </div>
  );
}
