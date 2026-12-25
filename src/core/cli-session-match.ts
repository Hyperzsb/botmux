import type { DaemonSession } from './types.js';

/**
 * Look up an active session by its exact `(cliId, cliSessionId)` pair.
 *
 * OpenCode V1→V2 migration keeps the same `ses_*` id in both V1 and V2, so
 * matching on `cliSessionId` alone would route a V2 hook to a V1 topic.
 */
export function matchCliSession(
  activeSessions: Iterable<DaemonSession>,
  cliId: string,
  cliSessionId: string,
): { kind: 'hit'; session: DaemonSession } | { kind: 'miss' } | { kind: 'conflict' } {
  const matches = [...activeSessions].filter(
    (ds) => ds.session.cliId === cliId && ds.session.cliSessionId === cliSessionId,
  );
  if (matches.length === 0) return { kind: 'miss' };
  if (matches.length > 1) return { kind: 'conflict' };
  return { kind: 'hit', session: matches[0] };
}
