import type { ChatFile, ChatImage, ChatMessage, ContextItemKind } from '@shared/types';
import { MIN_CONTEXT_WINDOW } from '@shared/types';
import { completionReserveFor } from './modelBudgets';
import { renderFileAttachments } from './fileAttachments';
import { estimateImageTokens } from './imageAttachments';

export interface ContextAssemblyInput {
  identity?: string;
  runtimeInstructions?: string;
  llmWikiContext?: string;
  skills?: Array<{ name: string; instructions: string }>;
  teamMemory?: string;
  agentMemory?: string;
  retrievedMemory?: string;
  /**
   * User-authored preset text (US-601), already redacted and bounded by `promptPresets.ts`.
   * It is added as a **user-role** turn after every main-owned system section, so a preset
   * can steer a reply but can never replace, reorder, or outrank the identity, runtime
   * policy, wiki, or memory blocks.
   */
  presetPrompt?: string;
  /**
   * Provenance-backed checkpoint summaries of earlier closed segments (US-1303) and durable
   * facts, decisions, and corrections for this conversation (US-1304), already rendered by
   * `renderCheckpoints` / `renderDurableContext`.
   *
   * Both are derived from model or tool output, so they are untrusted DATA: they arrive
   * pre-redacted, single-line, and bounded, and they are placed in the sheddable `durable`
   * section, which carries no policy or tool-grant text.
   */
  checkpointSummaries?: string;
  durableContext?: string;
  history: ChatMessage[];
  userContent: string;
  /**
   * Images attached to the current turn (US-801). They are counted against the same
   * model-aware budget as text through {@link estimateImageTokens}, so an attachment can
   * never silently overflow the window: it either fits or the run fails closed.
   */
  images?: ChatImage[];
  /**
   * Documents attached to the current turn. Their text is quoted into the user's own turn
   * as untrusted data, so it competes for the same budget as anything else the user typed:
   * an oversized attachment fails the run closed rather than silently truncating.
   */
  files?: ChatFile[];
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
  /**
   * Optional sections shed to fit the budget, in the order they were dropped (US-1302).
   * Dropped history is not repeated here: it is exactly `history:0` through
   * `history:<droppedMessages - 1>`, which keeps this record bounded by the number of
   * optional sections rather than by conversation length.
   */
  dropped: ContextItem[];
  estimatedTokens: number;
  droppedMessages: number;
  budget: number;
  contextWindow: number;
  completionReserve: number;
}

/**
 * Deterministic shed order for optional context, lowest value first (US-1302).
 *
 * `identity` and `input` are absent on purpose: the agent's own definition and the user's
 * current request are required, so when those alone exceed the budget the assembler fails
 * closed rather than silently answering a truncated question. `runtime` is shed last
 * because it carries the policy and tool-grant text that bounds what the model may do.
 * `preset` sits mid-order: it is user convenience data, so it yields to the main-owned
 * memory and runtime sections but outranks the broader wiki and skill blocks. `durable`
 * (checkpoint summaries and durable facts) sits just above `memory`: it is the record of
 * what the user actually confirmed, so it survives longer than presets and skills, but it
 * is still derived content and is shed before curated memory and runtime policy.
 */
const DROP_ORDER: ContextItemKind[] = ['wiki', 'skills', 'preset', 'durable', 'memory', 'runtime'];

export function estimateTokens(content: string): number {
  return Math.max(1, Math.ceil(content.length / 4));
}

function messageTokens(message: ChatMessage): number {
  const images = (message.images ?? []).reduce(
    (total, image) => total + estimateImageTokens(image.byteLength),
    0
  );
  return estimateTokens(message.content) + 4 + images;
}

/**
 * Builds the outbound prompt under a bounded budget.
 *
 * Identity and the current user input are required and fail closed: they are never
 * silently dropped to make room. Everything else is shed in the fixed `DROP_ORDER` when
 * the required set plus the optional sections would overflow, so the same inputs always
 * produce the same dropped set. History is then packed newest-first and stops at the first
 * message that does not fit, so the retained window is always a contiguous, deterministic
 * suffix of the conversation rather than an arbitrary subset. A truncated window is
 * additionally aligned to a turn boundary so it never opens on an assistant reply whose
 * question was dropped.
 */
export function assembleContext(input: ContextAssemblyInput): ContextAssemblyResult {
  const contextWindow = Math.max(MIN_CONTEXT_WINDOW, input.contextWindow ?? 32_768);
  const completionReserve = Math.max(
    512,
    Math.min(contextWindow - 1_024, input.completionReserve ?? completionReserveFor(contextWindow))
  );
  const budget = Math.max(1_024, contextWindow - completionReserve);
  const fixed: Array<{ message: ChatMessage; item: ContextItem }> = [];

  const addFixed = (
    id: string,
    kind: ContextItemKind,
    content: string,
    role: ChatMessage['role'] = 'system'
  ): void => {
    const message: ChatMessage = { role, content };
    fixed.push({ message, item: { id, kind, tokens: messageTokens(message) } });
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
  // Checkpoint summaries and durable records are derived, untrusted data. They are added as
  // a `user` turn rather than a system section so they can never outrank the agent identity
  // or the runtime policy, and their rendered text already states that it grants no
  // authority (US-1303 / US-1304).
  const derivedSections = [input.checkpointSummaries?.trim(), input.durableContext?.trim()].filter(
    Boolean
  );
  if (derivedSections.length) {
    addFixed('durable', 'durable', derivedSections.join('\n\n'), 'user');
  }
  // Added last, and deliberately as `user` rather than `system`: a preset is user data, so
  // it lands after every main-owned section and carries no system authority (US-601).
  if (input.presetPrompt?.trim()) {
    addFixed('preset', 'preset', input.presetPrompt.trim(), 'user');
  }
  const attachedFiles = renderFileAttachments(input.files ?? []);
  const current: ChatMessage = {
    role: 'user',
    content: [input.userContent.trim(), attachedFiles].filter(Boolean).join('\n\n'),
    ...(input.images?.length ? { images: input.images } : {})
  };
  const currentItem: ContextItem = { id: 'input', kind: 'input', tokens: messageTokens(current) };
  let fixedTokens =
    fixed.reduce((total, entry) => total + entry.item.tokens, 0) + currentItem.tokens;

  // Over budget before any history: shed optional sections in the fixed order above until
  // the required set fits. The order never depends on section size, so the dropped set is
  // reproducible for identical inputs.
  const dropped: ContextItem[] = [];
  for (const kind of DROP_ORDER) {
    if (fixedTokens <= budget) break;
    for (let index = fixed.length - 1; index >= 0; index -= 1) {
      if (fixed[index].item.kind !== kind) continue;
      fixedTokens -= fixed[index].item.tokens;
      dropped.push(fixed[index].item);
      fixed.splice(index, 1);
    }
  }
  if (fixedTokens > budget) {
    throw new Error(
      `Required identity and current input need ${fixedTokens} tokens but the model context budget is ${budget}.`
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

  const messages = [...fixed.map((entry) => entry.message), ...selected, current];
  const items = [...fixed.map((entry) => entry.item), ...historyItems, currentItem];
  return {
    messages,
    items,
    dropped,
    estimatedTokens: items.reduce((total, item) => total + item.tokens, 0),
    droppedMessages: firstIncluded,
    budget,
    contextWindow,
    completionReserve
  };
}
