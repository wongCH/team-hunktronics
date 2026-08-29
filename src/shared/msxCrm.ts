// Built-in read-only allow-list for the official Microsoft MSX CRM MCP server.
//
// The same shape, and the same reasoning, as the Work IQ list in `jenniferHeartbeat.ts`:
// a tool name is chosen by the remote server, so it is never trusted on its own. The list
// only applies once the server has been recognised as the official one by its launch
// command, and it deliberately covers reads only — every mutation stays behind the
// approval gate, whatever an agent's autonomy is.
import type { McpServer } from './types';

/**
 * Tools that only read CRM data.
 *
 * Anything absent is gated on purpose, including tools that look harmless:
 * `dataverse_write` and `uat_request` change records, `msx_login` and `msx_config` change
 * authentication or configuration, `open_msx_record` drives the user's browser, and
 * `dataset_access` is ambiguous enough that the safe answer is to ask.
 */
export const MSX_READ_ONLY_TOOLS = [
  'msx_auth_status',
  'get_account_overview',
  'get_account_team',
  'get_activities',
  'get_azure_consumption',
  'get_deals',
  'get_milestones',
  'get_opportunity_details',
  'get_opportunity_distribution',
  'get_opportunity_solutions',
  'get_pipeline_summary',
  'get_territory_overview',
  'find_opportunities_by_product',
  'search_my_accounts_opportunities',
  'search_opportunities',
  'suggest_top_opportunities',
  'quota_consumption',
  'dataverse_query',
  'dataverse_fetchxml'
] as const;

/**
 * True only for the server launched from Microsoft's own msx-mcp package over stdio.
 * A look-alike label or an HTTP endpoint claiming to be MSX does not qualify, so the
 * allow-list cannot be borrowed by a server the user did not intend.
 */
export function isOfficialMsxServer(server: McpServer): boolean {
  return (
    server.transport === 'stdio' &&
    /(^|\/)npx(?:\.cmd)?$/i.test(server.command?.trim() ?? '') &&
    (server.args ?? []).some((argument) =>
      /^github:mcaps-microsoft\/msx-mcp(?:#|$)/i.test(argument.trim())
    )
  );
}

export function isMsxReadOnlyTool(toolName: string): boolean {
  return (MSX_READ_ONLY_TOOLS as readonly string[]).includes(toolName);
}
