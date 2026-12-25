import { resolveAllowedUsersWithMap, resolveUnionIdFromOpenId } from '../im/lark/client.js';
import { canOperate } from '../im/lark/event-dispatcher.js';
import { RUN_AS_PATTERN } from '../services/trigger-types.js';

export type RunAsResolution =
  | { ok: true; openId: string; unionId: string }
  | { ok: false; reason: 'invalid' | 'unresolved' | 'not_allowed' };

export interface RunAsDeps {
  resolveAllowedUsersWithMap: (larkAppId: string, entries: string[]) => Promise<{ map: Map<string, string> }>;
  resolveUnionIdFromOpenId: (larkAppId: string, openId: string) => Promise<string | null>;
  canOperate: (larkAppId: string, chatId: string, openId: string, unionId: string) => boolean;
}

const liveDeps: RunAsDeps = {
  resolveAllowedUsersWithMap: (larkAppId, entries) => resolveAllowedUsersWithMap(larkAppId, entries),
  resolveUnionIdFromOpenId: (larkAppId, openId) => resolveUnionIdFromOpenId(larkAppId, openId),
  canOperate: (larkAppId, chatId, openId, unionId) => canOperate(larkAppId, chatId, openId, unionId),
};

/**
 * Resolve the person a host admin names with `--run-as` / trigger `runAs` and
 * check they may operate this bot in `chatId` right now. Shared by the schedule
 * host path and the trigger API so both apply one admission rule.
 */
export async function resolveRunAs(
  larkAppId: string, chatId: string, runAs: unknown, deps: RunAsDeps = liveDeps,
): Promise<RunAsResolution> {
  const person = await resolveWebhookUserIdentity(larkAppId, runAs, deps);
  if (!person.ok) return person;
  const { openId, unionId } = person;
  if (!deps.canOperate(larkAppId, chatId, openId, unionId)) return { ok: false, reason: 'not_allowed' };
  return { ok: true, openId, unionId };
}

/** Whether a trusted `runAs` names a different person than the connector's
 * forced execution user. A connector cannot silently replace its configured
 * user, nor may the request override it: the two explicit sources must agree
 * (same app-scoped open_id, and matching union_id when both carry one). */
export function runAsConflictsWithExecutionUser(
  admitted: { openId: string; unionId?: string },
  executionUser: { openId: string; unionId?: string },
): boolean {
  return admitted.openId !== executionUser.openId
    || (!!admitted.unionId && !!executionUser.unionId && admitted.unionId !== executionUser.unionId);
}

/** Resolve an already authenticated webhook caller without granting Bot operate rights.
 * The connector authorizes dispatch; this mapping only anchors their per-turn identity. */
export async function resolveWebhookUserIdentity(
  larkAppId: string, runAs: unknown, deps: RunAsDeps = liveDeps,
): Promise<RunAsResolution> {
  if (typeof runAs !== 'string' || !RUN_AS_PATTERN.test(runAs)) return { ok: false, reason: 'invalid' };
  const openId = runAs.startsWith('ou_')
    ? runAs
    : (await deps.resolveAllowedUsersWithMap(larkAppId, [runAs])).map.get(runAs);
  const unionId = openId ? await deps.resolveUnionIdFromOpenId(larkAppId, openId) : null;
  if (!openId || !unionId) return { ok: false, reason: 'unresolved' };
  return { ok: true, openId, unionId };
}
