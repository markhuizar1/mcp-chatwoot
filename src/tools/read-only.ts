import { isWriteTool } from '../oauth/audit.js';

const READ_ONLY_DENIAL = 'Blocked by MCP_READ_ONLY: write tools are disabled.';

/**
 * Write tools named in MCP_WRITE_ALLOWLIST (comma-separated). Read on every call, so the value
 * is never cached. The list only has effect while MCP_READ_ONLY=true.
 */
function writeAllowlist(): Set<string> {
  return new Set(
    (process.env.MCP_WRITE_ALLOWLIST ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name.length > 0),
  );
}

/** True when MCP_READ_ONLY hides or blocks this tool: a write tool that the allowlist does not name. */
export function isBlockedByReadOnly(name: string): boolean {
  return process.env.MCP_READ_ONLY === 'true' && isWriteTool(name) && !writeAllowlist().has(name);
}

/**
 * The denial message for a call under MCP_READ_ONLY, or undefined when the call may proceed.
 * send_message in read-only mode may only send outgoing messages and private notes, so that
 * a client message is never recorded as if the user had written it.
 */
export function readOnlyDenial(name: string, args: Record<string, unknown>): string | undefined {
  if (isBlockedByReadOnly(name)) return READ_ONLY_DENIAL;
  if (
    process.env.MCP_READ_ONLY === 'true' &&
    name === 'send_message' &&
    args.message_type !== undefined &&
    args.message_type !== 'outgoing'
  ) {
    return 'Blocked by MCP_READ_ONLY: send_message only accepts message_type "outgoing".';
  }
  return undefined;
}

/** Fails at startup when the allowlist names a tool that is not enabled (unknown or in a disabled bucket). */
export function assertWriteAllowlist(names: ReadonlySet<string>): void {
  for (const name of writeAllowlist()) {
    if (!names.has(name)) {
      throw new Error(`MCP_WRITE_ALLOWLIST contains a tool that is not enabled: ${name.slice(0, 100)}`);
    }
  }
}
