import { scheduledTaskExecutionChatMatches } from './schedule-execution-target.js';
import { bytecloudExportBlocked } from './bytedcli-strict-session.js';
/** Registered scheduled jobs may outlive a turn; a Unix UID is never a job credential. */
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { sandboxBoolValue } from '../adapters/cli/sandbox-mode.js';
import {
  TRIGGER_USER_AUTH_TOOLS,
  type IdentityRouteTool,
} from '../services/trigger-user-auth.js';
import { getBot, getOwnerOpenId, type BotConfig } from '../bot-registry.js';
import { localeForBot } from '../i18n/index.js';
import { canOperate } from '../im/lark/event-dispatcher.js';
import type { ScheduleAuthorityRecord } from '../services/schedule-authority-store.js';
import { isAutoCompletedSchedule } from '../services/schedule-until-done.js';
import * as sessionStore from '../services/session-store.js';
import { readCliAuthEpoch } from '../services/cli-auth-epoch.js';
import {
  assertAutomationUserAllowed,
  type AutomationUser,
} from '../services/automation-identity.js';
import {
  normalizeToolIdentityPolicy,
  type NormalizedToolIdentityPolicy,
} from '../services/tool-identity-config.js';
import { readLinuxBootIdentity, readProcessStartIdentity } from '../utils/process-identity.js';
import { cleanupBackgroundJobHome } from '../services/bytedcli-home.js';
import { coordinationModeIsPrimary } from '../services/durable-coordination-runtime.js';
import type { ScheduledTask, Session } from '../types.js';
import {
  forgetProvenIdentityContent,
  isHostProvenIdentity,
  isKnownDeniedProvenIdentity,
  isUsableProvenIdentity,
  parseProvenIdentityEnv,
  readIdentityLayout,
  recallProvenIdentityContent,
} from './cli-identity.js';
import { attestCurrentExecutionLoopbackPeer, type ProcessIdentity } from './current-actor-attestation.js';
import { backgroundAuthorityKey, backgroundCredentialPolicyKey, backgroundPeerBelongsToJob, type BackgroundExecutionRegistration } from './background-execution-policy.js';
import { noteSenderUnionId } from './platform-credential-source.js';
import { resolveScheduledRunIdentity, scheduledTurnNeedsCreatorProvenance, type ScheduledRunIdentity } from './schedule-identity-claim.js';
import { isManualScheduledTurn, parseScheduledTurnId } from './scheduled-turn-provenance.js';
import { isTalkerScheduledTask } from './schedule-talker.js';
import { bytedcliSessionWasStrict } from './bytedcli-broker-containment.js';
import { isLarkToolBound } from './lark-tool-binding.js';
import {
  platformToolCredentialDecision,
  withDecisionBaseline,
} from './platform-publication-auth.js';
import {
  toolIdentityDecisionFromReplyTarget,
  type ToolIdentityDecisionRecord,
} from './tool-identity-decision.js';
import { selectToolCredential, type ToolCredentialDecision } from './tool-identity-policy.js';
import { jwtClaims } from '../utils/bytecloud-jwt-claims.js';
import { BYTECLOUD_USER_JWT_ENV_BY_SITE } from '../utils/bytecloud-sites.js';
import * as scheduler from './scheduler.js';
import { publishTurnCliIdentity } from './turn-cli-identity.js';
import { clearRestoredLapses } from './capability-authorization.js';
import { releaseActiveIdentityTurn } from './active-identity-turns.js';
import { untrackBytedcliIdentityRenewal } from './bytedcli-identity-renewal.js';
import { larkTransportEnabled, type DaemonSession } from './types.js';
import { findActiveBySessionId, identityStorageModelForDaemonSession } from './worker-pool.js';

export type DetachedIdentityRouteTool = IdentityRouteTool;
export interface AuthorizedScheduledSessionContext {
  ds?: DaemonSession; session: Session; larkAppId: string; chatId: string; botConfig: BotConfig;
  scheduledTurnId: string; taskId: string; authority: ScheduleAuthorityRecord;
  task: ScheduledTask;
  publicationPolicy: NormalizedToolIdentityPolicy;
  frozenDecision?: ToolIdentityDecisionRecord;
  publicationSenderOpenId?: string;
  creatorProvenanceRequired: boolean;
  ownerFallback?: string;
  runIdentity: ScheduledRunIdentity | {
    ok: true;
    openId: string;
    unionId: string;
    source: 'frozen' | 'task';
  };
}
export interface RegisteredBackgroundContext extends AuthorizedScheduledSessionContext { job: BackgroundExecutionRegistration }
export const BACKGROUND_REGISTRATION_ROUTE = '/api/current-execution-background';
export const BACKGROUND_REVOKE_ROUTE = '/api/current-execution-background/revoke';
const inFlightPublishes = new Map<string, Promise<void>>();

/** The fire id comes only from live process attestation or a host registration. */
export function resolveAuthorizedScheduledSession(
  sessionDataDir: string, sessionId: string, scheduledTurnId: string, allowAutomaticCleanup = false,
): AuthorizedScheduledSessionContext | null {
  // This registration's authority and automatic-close protocol are local
  // SQLite state. Distributed primary close does not carry that protocol.
  if (coordinationModeIsPrimary()) return null;
  const ds = findActiveBySessionId(sessionId);
  const session = ds?.session ?? sessionStore.getOwnedSession(sessionId);
  const automaticallyClosed = session?.status === 'closed' && !!session.closedAt
    && session.backgroundExecutionCleanupClosedAt === session.closedAt;
  if (!session || (session.status !== 'active' && !(allowAutomaticCleanup && automaticallyClosed))
    || sandboxBoolValue(session.sandbox) || ds?.reportedIdentityModel?.sandboxEngaged
    || session.adoptedFrom || session.vcMeetingReceiver) return null;
  const larkAppId = ds?.larkAppId ?? session.larkAppId;
  const chatId = ds?.chatId ?? session.chatId;
  if (!larkAppId || !chatId) return null;
  let botConfig: BotConfig;
  try { botConfig = getBot(larkAppId).config; } catch { return null; }
  if (!larkTransportEnabled({ chatId, apiOnly: botConfig.apiOnly })) return null;
  const taskId = parseScheduledTurnId(scheduledTurnId);
  if (!taskId) return null;
  const authority = scheduler.getScheduleAuthorityRecord(taskId, larkAppId);
  if (!authority || authority.kind !== 'direct') return null;
  const replyTarget = session.replyTargets?.[scheduledTurnId];
  const frozenDecision = toolIdentityDecisionFromReplyTarget(replyTarget);
  const publicationPolicy = withDecisionBaseline(
    normalizeToolIdentityPolicy(botConfig), frozenDecision?.baseline,
  );
  try {
    for (const tool of TRIGGER_USER_AUTH_TOOLS) {
      const decision = selectToolCredential({
        larkAppId,
        tool,
        policy: publicationPolicy,
        bindingInstalled: tool === 'lark-cli'
          && isLarkToolBound(botConfig, sessionDataDir, sessionId),
        authority: frozenDecision?.authority ?? 'human',
        turn: frozenDecision ? {
          user: frozenDecision.user,
          source: frozenDecision.source === 'sender' ? 'provenance' : frozenDecision.source,
          tools: frozenDecision.tools,
          failure: frozenDecision.failure,
        } : undefined,
      });
      if (decision.mode === 'denied' && decision.reason !== 'missing_provenance') return null;
      if (decision.mode === 'managed_user' && decision.source !== 'sender') {
        assertAutomationUserAllowed(decision.user as AutomationUser, larkAppId, chatId);
        noteSenderUnionId(larkAppId, decision.user.openId, decision.user.unionId);
      }
    }
  } catch {
    return null;
  }
  const rawSnapshot = replyTarget?.automationUser;
  const configuredDefault = botConfig.automationIdentity?.user ?? botConfig.toolIdentity?.user;
  // A missing snapshot must stay fail-closed even after the live bot default
  // is cleared: the frozen decision still records that admission expected one.
  const frozenDefaultExpectation = frozenDecision?.source === 'bot_default'
    || frozenDecision?.source === 'automatic_default'
    || frozenDecision?.baseline?.fixedBotUser != null;
  if ((authority.task.runAsUser || configuredDefault || frozenDefaultExpectation) && rawSnapshot === undefined) return null;
  const task = rawSnapshot !== undefined
    ? { ...authority.task, runAsUser: rawSnapshot ?? undefined }
    : authority.task;
  const completedOnce = authority.state === 'completed' && isAutoCompletedSchedule(task);
  if (authority.state !== 'active' && !completedOnce
    && !(authority.state === 'paused' && isManualScheduledTurn(task, scheduledTurnId))) return null;
  if ((task.larkAppId && task.larkAppId !== larkAppId)
    || !scheduledTaskExecutionChatMatches(task, chatId, scheduledTurnId, session)) return null;
  if (ds?.reportedIdentityModel ? identityStorageModelForDaemonSession(ds) !== 'proven'
    : !automaticallyClosed && readIdentityLayout(sessionDataDir, sessionId) !== 'proven') return null;
  // Talker tasks need an async group-membership re-admission before their
  // creator's credentials can be published. A detached job cannot await that
  // boundary, so it fails closed instead of borrowing the session principal.
  if (isTalkerScheduledTask(task)) return null;
  const explicitIdentity = (
    user: AutomationUser,
    source: 'frozen' | 'task',
  ): AuthorizedScheduledSessionContext['runIdentity'] => {
    try {
      assertAutomationUserAllowed(user, larkAppId, chatId);
      return { ok: true, openId: user.openId, unionId: user.unionId, source };
    } catch {
      return { ok: false, reason: 'creator_revoked', lapsedOpenId: user.openId };
    }
  };
  const frozenUser = frozenDecision?.user;
  if (task.runAsUser) {
    try {
      assertAutomationUserAllowed(task.runAsUser, larkAppId, chatId);
    } catch {
      return null;
    }
    noteSenderUnionId(larkAppId, task.runAsUser.openId, task.runAsUser.unionId);
  } else if (frozenUser?.unionId) {
    noteSenderUnionId(larkAppId, frozenUser.openId, frozenUser.unionId);
  }
  const creatorProvenanceRequired = scheduledTurnNeedsCreatorProvenance({
    runAsUser: task.runAsUser,
    frozenUser,
    frozenSource: frozenDecision?.source,
    frozenTools: frozenDecision?.tools,
    perTurnTools: publicationPolicy.perTurnTools,
  });
  let publicationSenderOpenId: string | undefined;
  let ownerFallback: string | undefined;
  if (creatorProvenanceRequired) {
    // The selected execution user is scoped per tool by the frozen decision;
    // it is never the whole-turn sender for a governed tool outside that
    // scope. Resolve the independent creator/claimant from the durable task.
    const identity = resolveScheduledRunIdentity({ ...task, runAsUser: undefined }, larkAppId,
      (openId, unionId) => canOperate(larkAppId, chatId, openId, unionId));
    publicationSenderOpenId = identity.ok ? identity.openId : undefined;
    if (identity.ok) noteSenderUnionId(larkAppId, identity.openId, identity.unionId);
    const principalFallback = !identity.ok && identity.reason === 'no_creator';
    const ownerOpenId = principalFallback ? getOwnerOpenId(larkAppId) : undefined;
    ownerFallback = ownerOpenId && canOperate(larkAppId, chatId, ownerOpenId) ? ownerOpenId : undefined;
    if (!identity.ok && ownerFallback) publicationSenderOpenId = ownerFallback;
  } else if (!frozenDecision && task.runAsUser) {
    // Legacy reply targets recorded only the selected automation user; keep
    // that whole-turn sender when no frozen per-tool decision exists.
    publicationSenderOpenId = task.runAsUser.openId;
  }
  const runIdentity: AuthorizedScheduledSessionContext['runIdentity'] =
    rawSnapshot !== undefined
      ? (rawSnapshot
          ? explicitIdentity(rawSnapshot, 'frozen')
          : frozenDecision && !frozenDecision.failure && frozenDecision.source === 'none'
            ? resolveScheduledRunIdentity(task, larkAppId,
                (openId, unionId) => canOperate(larkAppId, chatId, openId, unionId))
            : { ok: false as const, reason: 'no_creator' as const })
      : task.runAsUser
        ? explicitIdentity(task.runAsUser, 'task')
        : frozenUser
          ? explicitIdentity(frozenUser as AutomationUser, 'frozen')
          : resolveScheduledRunIdentity(task, larkAppId,
              (openId, unionId) => canOperate(larkAppId, chatId, openId, unionId));
  return {
    ds, session, larkAppId, chatId, botConfig, scheduledTurnId, taskId, authority,
    task, publicationPolicy,
    ...(frozenDecision ? { frozenDecision } : {}),
    ...(publicationSenderOpenId ? { publicationSenderOpenId } : {}),
    creatorProvenanceRequired,
    ...(ownerFallback ? { ownerFallback } : {}),
    runIdentity,
  };
}

/** The new supervisor registers itself before its verified launcher exits. */
export function registerScheduledBackgroundExecution(input: {
  sessionDataDir: string; sessionId: string; peer: ProcessIdentity; ttlSeconds?: number;
}): BackgroundExecutionRegistration | null {
  if (process.platform !== 'linux') return null;
  const proof = attestCurrentExecutionLoopbackPeer({ sessionId: input.sessionId,
    peer: input.peer, findSession: findActiveBySessionId });
  if (!proof) return null;
  const roots = proof.ds.localProcessAttestation;
  if ([proof.ds.worker?.pid, roots?.cliPid, roots?.enginePid].includes(input.peer.pid)
    || proof.ds.managedTurnOrigin?.preexistingProcessIdentities?.includes(`${input.peer.pid}:${input.peer.procStart}`)) return null;
  const turnId = proof.ds.managedTurnOrigin?.identityTurnId ?? proof.turnId;
  const ctx = resolveAuthorizedScheduledSession(input.sessionDataDir, input.sessionId, turnId);
  const ttl = input.ttlSeconds ?? 86_400;
  if (!ctx?.runIdentity.ok || proof.ds.managedTurnOrigin?.callerOpenId !== ctx.runIdentity.openId
    || !Number.isSafeInteger(ttl) || ttl < 1 || ttl > 7 * 86_400
    || readProcessStartIdentity(input.peer.pid) !== input.peer.procStart) return null;
  const bootId = readLinuxBootIdentity();
  if (!bootId || typeof process.getuid !== 'function'
    || statSync(`/proc/${input.peer.pid}`).uid !== process.getuid()) return null;
  const job: BackgroundExecutionRegistration = { id: randomUUID(), appId: ctx.larkAppId,
    sessionId: input.sessionId, taskId: ctx.taskId, turnId, root: { ...input.peer }, bootId,
    uid: process.getuid(), openId: ctx.runIdentity.openId, unionId: ctx.runIdentity.unionId,
    authEpoch: readCliAuthEpoch(ctx.runIdentity.openId), authorityKey: backgroundAuthorityKey(ctx.authority.task),
    sessionEpoch: ctx.session.backgroundExecutionEpoch ?? 0,
    credentialPolicyKey: backgroundCredentialPolicyKey(ctx.botConfig),
    expiresAt: Date.now() + ttl * 1000 };
  scheduler.registerBackgroundExecution(job);
  return job;
}

export function resolveRegisteredBackgroundContext(input: {
  sessionDataDir: string; sessionId: string; peer: ProcessIdentity; procRoot?: string;
}): RegisteredBackgroundContext | null {
  const ds = findActiveBySessionId(input.sessionId);
  const appId = ds?.larkAppId ?? sessionStore.getOwnedSession(input.sessionId)?.larkAppId;
  if (!appId) return null;
  const jobs = scheduler.backgroundExecutions(appId, input.sessionId)
    .filter(job => backgroundPeerBelongsToJob(job, input.peer, input.procRoot));
  if (jobs.length !== 1) return null;
  const job = jobs[0];
  const retire = () => {
    scheduler.revokeBackgroundExecution(job.id);
    forgetProvenIdentityContent(input.sessionDataDir, input.sessionId, `background:${job.id}`);
    releaseActiveIdentityTurn(input.sessionDataDir, input.sessionId, `background:${job.id}`);
    return null;
  };
  const ctx = resolveAuthorizedScheduledSession(input.sessionDataDir, input.sessionId, job.turnId, true);
  if (!ctx) return retire();
  if (!ctx.runIdentity.ok || ctx.larkAppId !== job.appId || ctx.taskId !== job.taskId
    || ctx.runIdentity.openId !== job.openId || ctx.runIdentity.unionId !== job.unionId
    || (ctx.session.backgroundExecutionEpoch ?? 0) !== (job.sessionEpoch ?? 0)
    || backgroundAuthorityKey(ctx.authority.task) !== job.authorityKey
    || backgroundCredentialPolicyKey(ctx.botConfig) !== job.credentialPolicyKey
    || readCliAuthEpoch(job.openId) !== job.authEpoch) {
    // Once an authority/policy withdrawal is observed, restoring configuration
    // cannot resurrect this already-retired process root.
    return retire();
  }
  return { ...ctx, job };
}

export function backgroundContextStillValid(input: {
  sessionDataDir: string; sessionId: string; peer: ProcessIdentity; procRoot?: string;
}, ctx: RegisteredBackgroundContext): boolean {
  return resolveRegisteredBackgroundContext(input)?.job.id === ctx.job.id;
}

/** A job can revoke itself; a live original human in the same session can too. */
export function revokeScheduledBackgroundExecution(input: {
  sessionDataDir: string; sessionId: string; peer: ProcessIdentity; jobId: string;
}): boolean {
  const ds = findActiveBySessionId(input.sessionId);
  const appId = ds?.larkAppId ?? sessionStore.getOwnedSession(input.sessionId)?.larkAppId;
  if (!appId) return false;
  const job = scheduler.backgroundExecutions(appId, input.sessionId).find(j => j.id === input.jobId);
  if (!job) return false;
  const live = attestCurrentExecutionLoopbackPeer({ sessionId: input.sessionId, peer: input.peer,
    findSession: findActiveBySessionId });
  if (!backgroundPeerBelongsToJob(job, input.peer)
    && (!live || live.ds.managedTurnOrigin?.callerOpenId !== job.openId)) return false;
  scheduler.revokeBackgroundExecution(job.id);
  releaseActiveIdentityTurn(input.sessionDataDir, input.sessionId, `background:${job.id}`);
  forgetProvenIdentityContent(input.sessionDataDir, input.sessionId, `background:${job.id}`);
  return true;
}

function appIdForSession(sessionId: string): string | undefined {
  return findActiveBySessionId(sessionId)?.larkAppId
    ?? sessionStore.getOwnedSession(sessionId)?.larkAppId;
}

/** Whether `peer` is a live process rooted in a background job that was
 *  retired (revoked, expired, or whose job state no longer matches). The IPC
 *  route uses this to refuse falling back to the session principal. */
export function peerMatchesRetiredBackgroundExecution(input: {
  sessionId: string; peer: ProcessIdentity; procRoot?: string;
  sessionDataDir?: string;
}): boolean {
  const appId = appIdForSession(input.sessionId);
  if (!appId) return false;
  const matching = scheduler.backgroundExecutionsIncludingRetired(appId, input.sessionId)
    .filter(({ job }) => backgroundPeerBelongsToJob(
      { ...job, expiresAt: Number.POSITIVE_INFINITY }, input.peer, input.procRoot,
    ));
  if (matching.length === 0) return false;
  if (matching.some(row => row.retired)) return true;
  // A still-active row can still be invalid for the current bot policy, task
  // authority, or auth epoch. Resolve the full context so the same mismatch
  // retires it here before an IPC route can fall back to the session principal.
  if (!input.sessionDataDir) return false;
  return !resolveRegisteredBackgroundContext({
    sessionDataDir: input.sessionDataDir,
    sessionId: input.sessionId,
    peer: input.peer,
    ...(input.procRoot ? { procRoot: input.procRoot } : {}),
  });
}

/** Whether `peer` belongs to any registered background job for the session. */
export function peerMatchesBackgroundExecution(input: {
  sessionId: string; peer: ProcessIdentity; procRoot?: string;
}): boolean {
  const appId = appIdForSession(input.sessionId);
  if (!appId) return false;
  return scheduler.backgroundExecutionsIncludingRetired(appId, input.sessionId)
    .some(({ job }) =>
      backgroundPeerBelongsToJob({ ...job, expiresAt: Number.POSITIVE_INFINITY }, input.peer, input.procRoot));
}

/** A cached identity is stale unless it is a well-formed body for the same
 *  principal and every JWT it carries is still comfortably unexpired. */
export function cachedIdentityNeedsRefresh(env: string | undefined, openId: string): boolean {
  if (!env) return true;
  const parsed = parseProvenIdentityEnv(env);
  if (!parsed) return true;
  const mode = parsed.BOTMUX_IDENTITY_MODE;
  // `local` is the legacy/cached publisher marker kept for bodies written
  // before the host/user modes became explicit; it still must name the exact
  // principal and carry unexpired tokens.
  if (mode !== 'host' && mode !== 'user' && mode !== 'bytedcli-user'
    && mode !== 'larkdev-user' && mode !== 'user-home' && mode !== 'local') return true;
  if (mode === 'host') {
    if (parsed.BOTMUX_IDENTITY_OPEN_ID !== undefined) return true;
  } else if (parsed.BOTMUX_IDENTITY_OPEN_ID !== openId) {
    return true;
  }
  const jwtKeys = new Set<string>([
    'BYTEDCLI_USER_CLOUD_JWT',
    'BYTEDCLI_USER_CODE_JWT',
    'CODEBASE_CLI_USER_JWT',
    'AIME_USER_CLOUD_JWT',
    'CLOUD_JWT',
    ...Object.values(BYTECLOUD_USER_JWT_ENV_BY_SITE),
  ]);
  for (const key of Object.keys(parsed)) {
    if (key.startsWith('BOTMUX_IDENTITY_CLOUD_JWT_')) jwtKeys.add(key);
  }
  const now = Date.now();
  for (const key of jwtKeys) {
    const jwt = parsed[key];
    if (jwt === undefined) continue;
    const exp = jwtClaims(jwt)?.exp;
    if (typeof exp !== 'number' || !Number.isFinite(exp) || exp * 1000 - now <= 40 * 60_000) return true;
  }
  return false;
}

export async function resolveDetachedScheduledExecutionIdentity(input: {
  sessionDataDir: string; sessionId: string; tool: DetachedIdentityRouteTool;
  peer: ProcessIdentity; procRoot?: string;
}): Promise<{ larkAppId: string; identityTurnId: string; env: string } | null> {
  const ctx = resolveRegisteredBackgroundContext(input);
  if (!ctx) return null;
  const strict = () => {
    const ds = findActiveBySessionId(input.sessionId);
    const row = ds?.session ?? sessionStore.getOwnedSession(input.sessionId);
    let live: BotConfig | undefined;
    try { live = getBot(ctx.larkAppId).config; } catch { return true; }
    return bytecloudExportBlocked(input.sessionDataDir, input.sessionId, live.triggerUserAuth)
      || !!row?.bytecloudBrokerStrict
      || !!(ds && bytedcliSessionWasStrict(ds));
  };
  if (input.tool !== 'lark-cli' && strict()) return null;
  const turnId = `background:${ctx.job.id}`;
  // The scoped publication sender is the whole-turn principal only when the
  // creator/provenance lane actually owns that scope. Host-mode and legacy
  // records keep the historical job principal fallback; a scoped assignment
  // with no creator must not silently borrow the job's execution user.
  const nonStrictSenderOpenId = ctx.publicationSenderOpenId
    ?? (ctx.creatorProvenanceRequired ? undefined : ctx.job.openId);
  // Strict mode serves only lark-cli. A frozen scope that excludes lark-cli
  // must not borrow the job's execution user (the scoped default); fall back
  // to the independent provenance sender, or fail closed when there is none.
  // Legacy/unscoped records keep the historical whole-turn principal.
  const strictSenderOpenId = (): string | undefined => {
    const scope = ctx.frozenDecision?.tools;
    if (scope !== undefined && !scope.includes('lark-cli')) return ctx.publicationSenderOpenId;
    return nonStrictSenderOpenId;
  };
  const routeSenderOpenId = (): string | undefined =>
    strict() ? strictSenderOpenId() : nonStrictSenderOpenId;
  const referenceTool = input.tool === 'codebase' || input.tool === 'bitscli' ? 'bytedcli' : input.tool;
  const current = (tool: DetachedIdentityRouteTool = input.tool) =>
    recallProvenIdentityContent(input.sessionDataDir, input.sessionId, turnId, tool);
  const safeConfig = (): BotConfig => strict()
    ? {
        ...ctx.botConfig,
        triggerUserAuth: {
          ...ctx.botConfig.triggerUserAuth,
          enabled: true,
          tools: ['lark-cli' as const],
          capabilities: ['lark-user' as const],
        },
      }
    : ctx.botConfig;
  const routePolicy = (config: BotConfig): NormalizedToolIdentityPolicy => {
    if (!strict()) return ctx.publicationPolicy;
    const policy = withDecisionBaseline(normalizeToolIdentityPolicy(config), ctx.frozenDecision?.baseline);
    // Strict mode serves only lark-cli. Its forced per-turn governance must
    // survive an admission baseline frozen before lark-cli was enabled;
    // otherwise the route decides host while publication refuses to write a
    // host record outside the frozen scope and fails closed.
    const forced = normalizeToolIdentityPolicy(config);
    return {
      ...policy,
      perTurnTools: [...new Set([...policy.perTurnTools, ...forced.perTurnTools])],
      perTurnCapabilities: new Set([...policy.perTurnCapabilities, ...forced.perTurnCapabilities]),
    };
  };
  // publishTurnCliIdentity re-applies the decision baseline on top of the
  // supplied policy. Carry the strict-mode union on the decision record too,
  // otherwise that second overlay drops forced lark-cli governance again.
  const effectiveDecision = ((): ToolIdentityDecisionRecord | undefined => {
    const decision = ctx.frozenDecision;
    if (!decision || !strict() || !decision.baseline) return decision;
    const merged = routePolicy(safeConfig());
    return {
      ...decision,
      baseline: {
        ...decision.baseline,
        perTurnTools: merged.perTurnTools,
        perTurnCapabilities: [...merged.perTurnCapabilities],
        perTurnCredentialSource: merged.perTurnCredentialSource,
        perTurnCredentialSources: merged.perTurnCredentialSources,
      },
    };
  })();
  const expectedFor = (tool: DetachedIdentityRouteTool): ToolCredentialDecision => {
    const config = safeConfig();
    const policy = routePolicy(config);
    const decision = effectiveDecision;
    const senderOpenId = routeSenderOpenId();
    return platformToolCredentialDecision({
      larkAppId: ctx.larkAppId,
      tool: tool === 'codebase' || tool === 'bitscli' ? 'bytedcli' : tool,
      policy,
      ...(decision ? { decisionRecord: decision } : {}),
      ...(senderOpenId ? { senderOpenId } : {}),
      bindingInstalled: tool === 'lark-cli'
        && isLarkToolBound(config, input.sessionDataDir, input.sessionId),
    });
  };
  const expectedReference = expectedFor(referenceTool);
  const expectedRequested = input.tool === referenceTool ? expectedReference : expectedFor(input.tool);
  for (const expected of [expectedReference, expectedRequested]) {
    if (expected.mode === 'bound_app' || expected.mode === 'delegated') return null;
  }
  const expectedPrincipalOpenId = routeSenderOpenId();
  const bodyMatches = (
    body: string | undefined,
    requestedTool: DetachedIdentityRouteTool,
    expected: ToolCredentialDecision,
  ): boolean => {
    if (expected.mode === 'host') {
      if (isHostProvenIdentity(body, { turnId })) return true;
      // Legacy/cached local bodies carry the principal but not the explicit
      // host mode; accept them only for the exact principal and turn.
      const env = body ? parseProvenIdentityEnv(body) : undefined;
      if (!env || env.BOTMUX_IDENTITY_MODE !== 'local') return false;
      if (env.BOTMUX_IDENTITY_OPEN_ID !== expectedPrincipalOpenId) return false;
      return env.BOTMUX_IDENTITY_TURN === undefined || env.BOTMUX_IDENTITY_TURN === turnId;
    }
    if (expected.mode === 'managed_user') {
      return isUsableProvenIdentity(body, { tool: requestedTool, openId: expected.user.openId, turnId })
        || isKnownDeniedProvenIdentity(body, { openId: expected.user.openId, turnId })
        || isKnownDeniedProvenIdentity(body, { turnId, allowAnonymous: true });
    }
    if (expected.mode === 'denied') return isKnownDeniedProvenIdentity(body, { turnId, allowAnonymous: true });
    return false;
  };
  const usable = (
    body: string | undefined,
    requestedTool: DetachedIdentityRouteTool,
    expected: ToolCredentialDecision,
  ): boolean => bodyMatches(body, requestedTool, expected)
    && !cachedIdentityNeedsRefresh(
      body,
      expected.mode === 'managed_user' ? expected.user.openId : (expectedPrincipalOpenId ?? ''),
    );
  // Legacy Lark UATs are opaque (no exp claim); ask the provider each time.
  if (referenceTool === 'lark-cli'
    || !usable(current(input.tool), input.tool, expectedRequested)
    || !usable(current(referenceTool), referenceTool, expectedReference)) {
    const flightKey = JSON.stringify([input.sessionDataDir, ctx.job.id]);
    let pending = inFlightPublishes.get(flightKey);
    if (!pending) {
      pending = (async () => {
        if (!backgroundContextStillValid(input, ctx)) return;
        const senderOpenId = routeSenderOpenId();
        if (senderOpenId === ctx.job.openId) {
          noteSenderUnionId(ctx.larkAppId, ctx.job.openId, ctx.job.unionId);
        }
        try {
          const config = safeConfig();
          if (input.tool !== 'lark-cli' && strict()) return;
          const policy = routePolicy(config);
          const decision = effectiveDecision;
          const outcomes = await publishTurnCliIdentity({
            currentPolicy: () => getBot(ctx.larkAppId).config.triggerUserAuth,
            botConfig: config,
            policy,
            ...(decision ? { decision } : {}),
            sessionSandbox: ctx.session.sandbox,
            sessionDataDir: input.sessionDataDir,
            sessionId: input.sessionId,
            senderOpenId,
            locale: localeForBot(ctx.larkAppId),
            turnId,
            storageModel: 'proven',
            privateChat: ctx.ds?.chatType === 'p2p',
            ...(ctx.ownerFallback ? {
              validateBeforeWrite: () =>
                getOwnerOpenId(ctx.larkAppId) === ctx.ownerFallback
                && canOperate(ctx.larkAppId, ctx.chatId, ctx.ownerFallback!)
                && backgroundContextStillValid(input, ctx),
            } : {}),
          });
          // Clear each restored tool's lapse under the principal that actually
          // published it, not the job's whole-turn execution user.
          const restored = new Map<string, typeof outcomes>();
          for (const outcome of outcomes) {
            if (outcome.state !== 'user') continue;
            const expected = expectedFor(outcome.tool);
            const openId = expected.mode === 'managed_user'
              ? expected.user.openId
              : (routeSenderOpenId() ?? ctx.job.openId);
            const list = restored.get(openId) ?? [];
            list.push(outcome);
            restored.set(openId, list);
          }
          for (const [openId, toolOutcomes] of restored) {
            clearRestoredLapses({
              appId: ctx.larkAppId, taskId: ctx.taskId, openId, outcomes: toolOutcomes,
            });
          }
        } finally {
          // This cache is disposable, never an admitted ordinary message turn.
          releaseActiveIdentityTurn(input.sessionDataDir, input.sessionId, turnId);
          untrackBytedcliIdentityRenewal(input.sessionDataDir, input.sessionId, turnId);
          // A dead-root row may already have been collected while the provider
          // awaited. Its late publication must not recreate orphan job state.
          let stable = false;
          try { stable = backgroundContextStillValid(input, ctx); }
          finally {
            if (!stable) {
              forgetProvenIdentityContent(input.sessionDataDir, input.sessionId, turnId);
              cleanupBackgroundJobHome(ctx.job.id);
            }
          }
        }
      })().finally(() => {
        if (inFlightPublishes.get(flightKey) === pending) inFlightPublishes.delete(flightKey);
      });
      inFlightPublishes.set(flightKey, pending);
    }
    await pending;
  }
  if (!backgroundContextStillValid(input, ctx)) {
    forgetProvenIdentityContent(input.sessionDataDir, input.sessionId, turnId);
    cleanupBackgroundJobHome(ctx.job.id);
    return null;
  }
  if (input.tool !== 'lark-cli' && strict()) return null;
  const env = current(input.tool);
  if (!env
    || !usable(current(input.tool), input.tool, expectedRequested)
    || !usable(current(referenceTool), referenceTool, expectedReference)) return null;
  return { larkAppId: ctx.larkAppId, identityTurnId: ctx.job.turnId, env };
}
