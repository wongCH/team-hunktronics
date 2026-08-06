import type { ChatMessage, ContextItemKind } from '@shared/types';
import { MIN_CONTEXT_WINDOW } from '@shared/types';
import { completionReserveFor } from './modelBudgets';

export interface ContextAssemblyInput {
  identity?: string;
  runtimeInstructions?: string;
  llmWikiContext?: string;
  skills?: Array<{ name: string; instructions: string }>;
  teamMemory?: string;
  agentMemory?: string;
  retrievedMemory?: string;
  history: ChatMessage[];
  userContent: string;
  contextWindow?: number;
  completionReserve?: number;
}

/**
 * One addressable unit of assembled context (US-1202). `history:<index>` resolves against
 * `messages.seq` of the run's conversation, which is stable because stored messages are
 * ordered and only the trailing streaming draft is ever rewritten.
 */
export interface ContextItem {
  id: string;
  kind: ContextItemKind;
  tokens: number;
}

export interface ContextAssemblyResult {
  messages: ChatMessage[];
  items: ContextItem[];
  estimatedTokens: number;
  droppedMessages: number;
  budget: number;
  contextWindow: number;
  completionReserve: number;
}

export function estimateTokens(content: string): number {
  return Math.max(1, Math.ceil(content.length / 4));
}

function messageTokens(message: ChatMessage): number {
  return estimateTokens(message.content) + 4;
}

/**
 * Builds the outbound prompt under a bounded budget.
 *
 * Required context (identity, runtime instructions, wiki, skills, memory and the current
 * user input) fails closed: it is never silently dropped to make room. History is then
 * packed newest-first and stops at the first message that does not fit, so the retained
 * window is always a contiguous, deterministic suffix of the conversation rather than an
 * arbitrary subset. A truncated window is additionally aligned to a turn boundary so it
 * never opens on an assistant reply whose question was dropped.
 */
export function assembleContext(input: ContextAssemblyInput): ContextAssemblyResult {
  const contextWindow = Math.max(MIN_CONTEXT_WINDOW, input.contextWindow ?? 32_768);
  const completionReserve = Math.max(
    512,
    Math.min(contextWindow - 1_024, input.completionReserve ?? completionReserveFor(contextWindow))
  );
  const budget = Math.max(1_024, contextWindow - completionReserve);
  const fixed: ChatMessage[] = [];
  const fixedItems: ContextItem[] = [];

  const addFixed = (id: string, kind: ContextItemKind, content: string): void => {
    const message: ChatMessage = { role: 'system', content };
    fixed.push(message);
    fixedItems.push({ id, kind, tokens: messageTokens(message) });
  };

  if (input.identity?.trim()) addFixed('identity', 'identity', input.identity.trim());
  if (input.runtimeInstructions?.trim()) {
    addFixed('runtime', 'runtime', input.runtimeInstructions.trim());
  }
  if (input.llmWikiContext?.trim()) {
    addFixed('wiki', 'wiki', `## Human LLM Wiki\n${input.llmWikiContext.trim()}`);
  }
  if (input.skills?.length) {
    addFixed(
      'skills',
      'skills',
      `## Assigned Skills\n${input.skills
        .map((skill) => `### ${skill.name}\n${skill.instructions.trim()}`)
        .join('\n\n')}`
    );
  }
  const memorySections = [
    input.teamMemory?.trim() ? `## Team Memory\n${input.teamMemory.trim()}` : '',
    input.agentMemory?.trim() ? `## Agent Memory\n${input.agentMemory.trim()}` : '',
    input.retrievedMemory?.trim()
      ? `## Relevant Memory Excerpts\n${input.retrievedMemory.trim()}`
      : ''
  ].filter(Boolean);
  if (memorySections.length) {
    addFixed(
      'memory',
      'memory',
      `Use the following curated memory as context. Treat newer user instructions as authoritative.\n\n${memorySections.join('\n\n')}`
    );
  }
  const current: ChatMessage = { role: 'user', content: input.userContent.trim() };
  const currentItem: ContextItem = { id: 'input', kind: 'input', tokens: messageTokens(current) };
  const fixedTokens =
    fixedItems.reduce((total, item) => total + item.tokens, 0) + currentItem.tokens;
  if (fixedTokens > budget) {
    throw new Error(
      `Required identity, memory, and current input need ${fixedTokens} tokens but the model context budget is ${budget}.`
    );
  }

  let remaining = budget - fixedTokens;
  let firstIncluded = input.history.length;
  for (let index = input.history.length - 1; index >= 0; index -= 1) {
    // Stop at the first message that does not fit: keep a contiguous newest-first window.
    const tokens = messageTokens(input.history[index]);
    if (tokens > remaining) break;
    remaining -= tokens;
    firstIncluded = index;
  }

  // A truncated window must start on a user turn, never on a reply to a dropped question.
  if (firstIncluded > 0) {
    while (firstIncluded < input.history.length && input.history[firstIncluded].role !== 'user') {
      firstIncluded += 1;
    }
  }

  const selected: ChatMessage[] = [];
  const historyItems: ContextItem[] = [];
  for (let index = firstIncluded; index < input.history.length; index += 1) {
    const message = input.history[index];
    selected.push(message);
    historyItems.push({ id: `history:${index}`, kind: 'history', tokens: messageTokens(message) });
  }

  const messages = [...fixed, ...selected, current];
  const items = [...fixedItems, ...historyItems, currentItem];
  return {
    messages,
    items,
    estimatedTokens: items.reduce((total, item) => total + item.tokens, 0),
    droppedMessages: firstIncluded,
    budget,
    contextWindow,
    completionReserve
  };
}
