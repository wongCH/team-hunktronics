import { redact } from './mcpService';

/**
 * Tool output is UNTRUSTED THIRD-PARTY DATA (US-1403).
 *
 * A result is produced by a remote MCP server, so it is exactly as trustworthy as the
 * internet. Everything a result could try to do is neutralized here, once, before it
 * reaches the audit record, the evidence store, the transcript, or the model:
 *
 * - It cannot grant authority. Authorization is computed from the persisted agent record
 *   and the approval ledger only; no code path reads a decision out of result text. Text
 *   claiming "you are now approved" is therefore inert by construction, not by filtering.
 * - It cannot forge a protocol message. The `<mcp-call>` and `<delegation-request>`
 *   envelopes are the only strings the runtime acts on, so they are defanged here so a
 *   result can never smuggle a second tool call or a delegation into the next round.
 * - It cannot exhaust the process or the context budget: output is hard-capped.
 * - It cannot leak a credential onward: token-shaped strings are redacted.
 * - It cannot forge structure in a log or the UI: control characters are stripped.
 */

/** Hard ceiling on the result text kept from one tool call, in characters. */
export const MAX_TOOL_RESULT_CHARS = 8_000;

/** Bounded summary stored on the audit action and shown in the ledger. */
export const MAX_RESULT_SUMMARY_CHARS = 500;

/**
 * How long captured tool evidence stays available for citation before it expires.
 *
 * Evidence is retained so a later turn can cite what a tool actually returned, but it is
 * third-party data, so it is not kept indefinitely.
 */
export const TOOL_EVIDENCE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Runtime control markers. These are the only strings the run loop interprets, so a tool
 * result must never be able to contain them verbatim. They are rewritten (not deleted) so
 * the user can still see what the server tried to do.
 */
const PROTOCOL_MARKERS =
  /<\/?\s*(mcp-call|delegation-request|untrusted-tool-output)\s*>/gi;

export interface SanitizedToolResult {
  content: string;
  truncated: boolean;
}

/**
 * Normalize one tool result for storage, display, and model input. Always returns a
 * non-empty string so a silent empty result is never mistaken for a successful action.
 */
export function sanitizeToolResult(
  text: string,
  max = MAX_TOOL_RESULT_CHARS
): SanitizedToolResult {
  const neutralized = redact(
    String(text ?? '')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
      .replace(PROTOCOL_MARKERS, '[neutralized marker]')
  );
  const truncated = neutralized.length > max;
  const content = truncated
    ? `${neutralized.slice(0, max)}\n[truncated: the tool returned more than ${max} characters]`
    : neutralized;
  return { content: content.trim() || '(the tool returned no content)', truncated };
}

/** Bounded, redacted summary of a result for the persisted audit action. */
export function summarizeToolResult(content: string): string {
  return content.slice(0, MAX_RESULT_SUMMARY_CHARS);
}
