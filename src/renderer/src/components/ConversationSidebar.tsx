import { useEffect, useState } from 'react';
import clsx from 'clsx';
import type { Conversation, ConversationSearchHit, SearchHighlight } from '@shared/types';
import { MAX_SEARCH_QUERY_LENGTH, isSearchQueryTruncated } from '@shared/types';
import { useAgentStore } from '@/store/useAgentStore';
import { findDirectAgentConversation, useChatStore } from '@/store/useChatStore';
import { api } from '@/lib/api';
import { splitHighlights } from '@/lib/highlight';
import { getAgentIcon } from './AgentIconPicker';
import { PlusIcon, TrashIcon, BotIcon } from './icons';

function preview(conversation: Conversation | undefined, fallback: string): string {
  const message = [...(conversation?.messages ?? [])].reverse().find((item) => item.content.trim());
  return message?.content.replace(/\s+/g, ' ').trim() || fallback;
}

/**
 * Explains a hit whose matched text was removed by redaction (US-405). The badge carries
 * no part of the secret — the main process only ever sends a boolean.
 */
function RedactedBadge({ label }: { label: string }) {
  return (
    <span
      className="mt-1 inline-block rounded border border-amber-500/40 px-1 py-px text-[9px] uppercase tracking-wide text-amber-300"
      title="This match is inside text that was redacted because it looked like a credential."
    >
      {label}
    </span>
  );
}

function Highlighted({ text, ranges }: { text: string; ranges: SearchHighlight[] }) {
  return (
    <>
      {splitHighlights(text, ranges).map((segment, index) =>
        segment.match ? (
          <mark key={index} className="rounded bg-neon/30 px-0.5 text-content">
            {segment.text}
          </mark>
        ) : (
          <span key={index}>{segment.text}</span>
        )
      )}
    </>
  );
}

export function ConversationSidebar() {
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<ConversationSearchHit[]>([]);
  const [searchError, setSearchError] = useState<string | null>(null);
  const agents = useAgentStore((state) => state.agents);
  const initAgents = useAgentStore((state) => state.init);
  const {
    conversations,
    activeId,
    isStreaming,
    newConversation,
    openAgentConversation,
    selectConversation,
    deleteConversation
  } = useChatStore();

  useEffect(() => {
    void initAgents();
  }, [initAgents]);

  const normalizedQuery = query.trim().toLowerCase();
  // The main process caps the query length, so say so rather than silently searching a
  // different string than the one on screen (US-406).
  const truncated = isSearchQueryTruncated(query);

  // Content search runs in the main process against the local database only (US-403).
  useEffect(() => {
    const term = query.trim();
    if (!term) {
      setHits([]);
      setSearchError(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      api.conversations
        .search(term)
        .then((results) => {
          if (cancelled) return;
          setHits(results);
          setSearchError(null);
        })
        .catch((reason: Error) => {
          if (!cancelled) setSearchError(reason.message);
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, conversations]);

  // Conversations whose title or message bodies matched, used to narrow the lists below.
  const hitIds = new Set(hits.map((hit) => hit.conversationId));
  const visibleAgents = agents.filter((agent) => {
    if (agent.archived) return false;
    if (!normalizedQuery) return true;
    if (`${agent.name} ${agent.title}`.toLowerCase().includes(normalizedQuery)) return true;
    const conversation = findDirectAgentConversation(conversations, agent.id);
    return Boolean(conversation && hitIds.has(conversation.id));
  });
  const directConversations = conversations.filter(
    (conversation) =>
      !conversation.agentId &&
      // Heartbeat sweeps write to their own thread and stay out of the message list.
      conversation.threadType !== 'heartbeat' &&
      (!normalizedQuery ||
        hitIds.has(conversation.id) ||
        (conversation.title || '').toLowerCase().includes(normalizedQuery))
  );

  return (
    <aside className="w-72 shrink-0 flex flex-col bg-overlay border-r border-border">
      <div className="app-drag h-11 shrink-0" />
      <div className="px-3 pb-3 app-no-drag">
        <div className="mb-2 flex items-center justify-between">
          <div>
            <h2 className="text-base font-semibold">Messages</h2>
            <p className="text-[10px] text-content-faint">Talk directly to your agents</p>
          </div>
          <button
            className="btn-ghost !p-1.5"
            title="New session"
            aria-label="New session"
            disabled={isStreaming}
            onClick={() => void newConversation()}
          >
            <PlusIcon className="h-4 w-4" />
          </button>
        </div>
        <input
          className="field !py-1.5 text-xs"
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
          placeholder="Search agents and messages..."
          aria-label="Search agents and messages"
          aria-describedby={truncated ? 'acp-search-truncated' : undefined}
        />
        {truncated && (
          <p id="acp-search-truncated" role="status" className="mt-1 text-[10px] text-amber-300">
            Only the first {MAX_SEARCH_QUERY_LENGTH} characters are searched; the rest of your query
            was ignored.
          </p>
        )}
      </div>

      <nav className="flex-1 overflow-y-auto px-2 pb-3">
        {query.trim() && (
          <div className="mb-4">
            <div className="px-2 pb-1 text-[10px] uppercase tracking-wider text-content-faint">
              Message matches
            </div>
            {searchError && <p className="px-2 text-[11px] text-red-300">{searchError}</p>}
            {!searchError && hits.length === 0 && (
              <p className="px-2 py-2 text-[11px] text-content-faint">
                No conversations contain that text.
              </p>
            )}
            <div className="space-y-1">
              {hits.map((hit) => (
                <button
                  key={hit.conversationId}
                  className={clsx(
                    'w-full rounded-lg border px-2.5 py-2 text-left transition-colors',
                    hit.conversationId === activeId
                      ? 'border-neon/30 bg-neon/10'
                      : 'border-transparent hover:bg-white/5'
                  )}
                  onClick={() => selectConversation(hit.conversationId)}
                >
                  <div className="truncate text-xs font-semibold text-content">
                    <Highlighted text={hit.title || 'Untitled'} ranges={hit.titleHighlights} />
                  </div>
                  {hit.titleRedacted && <RedactedBadge label="title match redacted" />}
                  {hit.matches.map((match) => (
                    <div
                      key={match.seq}
                      className="mt-1 line-clamp-2 text-[10px] leading-snug text-content-faint"
                    >
                      <Highlighted text={match.excerpt} ranges={match.highlights} />
                      {match.redacted && (
                        <RedactedBadge
                          label={
                            match.highlights.length
                              ? 'more matches redacted'
                              : 'match inside redacted text'
                          }
                        />
                      )}
                    </div>
                  ))}
                  {hit.matchCount > hit.matches.length && (
                    <div className="mt-1 text-[10px] text-content-faint">
                      +{hit.matchCount - hit.matches.length} more message(s)
                    </div>
                  )}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="px-2 pb-1 text-[10px] uppercase tracking-wider text-content-faint">
          Agents
        </div>
        <div className="space-y-0.5">
          {visibleAgents.map((agent) => {
            const conversation = findDirectAgentConversation(conversations, agent.id);
            const active = conversation?.id === activeId;
            const configured = Boolean(agent.connectionId && agent.model);
            return (
              <div
                key={agent.id}
                className={clsx(
                  'group flex cursor-pointer items-center gap-2.5 rounded-lg border px-2.5 py-2 transition-colors',
                  active
                    ? 'border-neon/30 bg-neon/10 text-content'
                    : 'border-transparent text-content-muted hover:bg-white/5'
                )}
                onClick={() => void openAgentConversation(agent.id)}
              >
                <div className="relative grid h-9 w-9 shrink-0 place-items-center rounded-full border border-borderStrong bg-white/5 text-base">
                  {getAgentIcon(agent.icon, agent.role)}
                  <span
                    className={clsx(
                      'absolute bottom-0 right-0 h-2.5 w-2.5 rounded-full border-2 border-overlay',
                      configured ? 'bg-emerald-400' : 'bg-amber-400'
                    )}
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-semibold text-content">{agent.name}</div>
                  <div className="truncate text-[10px] text-content-faint">
                    {preview(conversation, agent.title)}
                  </div>
                </div>
                {conversation && (
                  <button
                    className="opacity-0 group-hover:opacity-100 text-content-faint hover:text-red-300 transition-opacity"
                    onClick={(event) => {
                      event.stopPropagation();
                      void deleteConversation(conversation.id);
                    }}
                    aria-label={`Delete conversation with ${agent.name}`}
                    title="Clear conversation"
                  >
                    <TrashIcon className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            );
          })}
          {visibleAgents.length === 0 && (
            <div className="px-3 py-6 text-center text-xs text-content-faint">
              No agents match this search.
            </div>
          )}
        </div>

        {directConversations.length > 0 && (
          <div className="mt-5">
            <div className="px-2 pb-1 text-[10px] uppercase tracking-wider text-content-faint">
              Direct chats
            </div>
            <div className="space-y-0.5">
              {directConversations.map((conversation) => (
                <div
                  key={conversation.id}
                  className={clsx(
                    'group flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 transition-colors',
                    conversation.id === activeId
                      ? 'border-neon/30 bg-neon/10 text-content'
                      : 'border-transparent text-content-muted hover:bg-white/5'
                  )}
                  onClick={() => selectConversation(conversation.id)}
                >
                  <BotIcon className="w-4 h-4 shrink-0 opacity-70" />
                  <span className="flex-1 truncate text-xs">
                    {conversation.title || 'Untitled'}
                  </span>
                  <button
                    className="opacity-0 group-hover:opacity-100 text-content-faint hover:text-red-300 transition-opacity"
                    onClick={(event) => {
                      event.stopPropagation();
                      void deleteConversation(conversation.id);
                    }}
                    aria-label="Delete conversation"
                  >
                    <TrashIcon className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </nav>
    </aside>
  );
}
