/**
 * Mid-turn renewal of platform-granted larkdev identities.
 *
 * larkdev receives one short-lived ByteCloud JWT per site. A platform grant
 * carries both each JWT's own expiry and the grant's deadline, so the
 * effective expiry of a site is the earlier of the two; the publication is
 * refreshed before the earliest site expires. Renewal keeps the same person,
 * publication and binding: a changed binding, revoked auth epoch, collected
 * turn or changed policy supersedes the publication instead of renewing it.
 */
import { withHardTimeout } from '../platform/credential-grant-client.js';
import { readCliAuthEpoch } from '../services/cli-auth-epoch.js';
import type { TriggerUserAuthConfig } from '../services/trigger-user-auth.js';
import type { BotConfig } from '../bot-registry.js';
import { BYTECLOUD_USER_JWT_ENV_BY_SITE, BYTECLOUD_USER_SITES, type ByteCloudUserSite } from '../utils/bytecloud-sites.js';
import {
  parseProvenIdentityEnv,
  recallProvenIdentitySnapshot,
  writeSessionIdentity,
  type LarkdevIdentity,
  type ProvenIdentitySnapshot,
} from './cli-identity.js';
import { bytecloudExportBlocked } from './bytedcli-strict-session.js';
import { getLarkToolDelegation } from './lark-tool-delegation.js';
import {
  livePlatformPublicationConfig,
  platformCredentialDecisionStillAllowed,
  platformPublicationCaller,
  type PlatformPublicationAuthorization,
} from './platform-publication-auth.js';
import {
  activePlatformCredentialBindingKey,
  larkdevSiteJwtExpiry,
  platformBindingUrlForTransport,
  resolvePlatformIdentity,
  type PlatformIdentityResolution,
} from './platform-credential-source.js';

type PlatformLarkdevAuthority = Pick<Extract<PlatformIdentityResolution, { state: 'granted' }>, 'bindingKey' | 'unionId' | 'expiresAt'>;

interface LarkdevPublicationContext {
  sessionDataDir: string;
  sessionId: string;
  turnId: string;
  /** Credential principal (fixed user / delegated target / sender). */
  senderOpenId: string;
  botConfig: BotConfig;
  validateBeforeWrite?: () => boolean;
  /** Frozen admission facts; caller identity can differ from senderOpenId. */
  authorization?: PlatformPublicationAuthorization;
}

type LarkdevRenewalFailure = 'unavailable' | 'denied' | 'not_authorized' | 'consent_missing';

interface LarkdevPublication extends LarkdevPublicationContext, PlatformLarkdevAuthority {
  identity: LarkdevIdentity;
  snapshot: ProvenIdentitySnapshot;
  authEpoch: number;
  /** Union-id revocation epoch captured with the publication. */
  unionIdEpoch?: number;
  /** Effective expiry (min of the site JWT and the grant deadline) per site. */
  siteExpiries: Map<ByteCloudUserSite, number>;
  retryAfter: number;
  failure?: LarkdevRenewalFailure;
  inFlight?: { forced: boolean; promise: Promise<void> };
}

interface LarkdevRenewalContext {
  sessionDataDir: string;
  sessionId: string;
  turnId: string;
  speakerOpenId?: string;
  currentPolicy: () => TriggerUserAuthConfig | undefined;
  /** Live bot config reader; when present it supersedes currentPolicy. */
  currentBotConfig?: () => BotConfig | undefined;
  executionStillCurrent: () => boolean;
}

// Using the snapshot as the key ties the credential context to the lifetime of
// the exact publication; turn collection and revocation drop it together.
const publications = new WeakMap<ProvenIdentitySnapshot, LarkdevPublication>();
const REFRESH_BEFORE_MS = 5 * 60_000;
const RETRY_INTERVAL_MS = 10_000;

function earliestSiteExpiry(entry: LarkdevPublication): number {
  let earliest = Number.POSITIVE_INFINITY;
  for (const expiry of entry.siteExpiries.values()) earliest = Math.min(earliest, expiry);
  return entry.siteExpiries.size ? earliest : 0;
}

export function writeProvenPlatformLarkdevIdentity(
  context: LarkdevPublicationContext, identity: LarkdevIdentity, grant: PlatformLarkdevAuthority,
): void {
  const { sessionDataDir, sessionId, turnId, senderOpenId } = context;
  writeSessionIdentity(sessionDataDir, sessionId, identity, 'proven');
  const snapshot = recallProvenIdentitySnapshot(sessionDataDir, sessionId, turnId, 'larkdev')!;
  const now = Date.now();
  const siteExpiries = new Map<ByteCloudUserSite, number>();
  for (const site of BYTECLOUD_USER_SITES) {
    const expiresAt = larkdevSiteJwtExpiry(site, identity.cloudJwts[site], now);
    if (expiresAt !== undefined) siteExpiries.set(site, Math.min(expiresAt, grant.expiresAt));
  }
  publications.set(snapshot, {
    ...context, identity, snapshot, unionId: grant.unionId, bindingKey: grant.bindingKey, expiresAt: grant.expiresAt,
    siteExpiries, authEpoch: readCliAuthEpoch(senderOpenId), unionIdEpoch: readCliAuthEpoch(grant.unionId), retryAfter: 0,
  });
}

function currentPublication({ sessionDataDir, sessionId, turnId }: LarkdevRenewalContext): LarkdevPublication | undefined {
  const snapshot = recallProvenIdentitySnapshot(sessionDataDir, sessionId, turnId, 'larkdev');
  return snapshot && publications.get(snapshot);
}

function larkdevPublicationStillAllowed(entry: LarkdevPublication, args: LarkdevRenewalContext): boolean {
  try {
    const live = livePlatformPublicationConfig(entry.botConfig, {
      currentPolicy: args.currentPolicy, currentBotConfig: args.currentBotConfig,
    });
    if (!live) return false;
    if (bytecloudExportBlocked(entry.sessionDataDir, entry.sessionId, live.triggerUserAuth)) return false;
    const { sessionDataDir, sessionId, turnId } = entry;
    if (args.speakerOpenId !== platformPublicationCaller(entry.authorization, entry.senderOpenId)
      || currentPublication(args) !== entry
      || getLarkToolDelegation(sessionDataDir, sessionId, turnId)
      || readCliAuthEpoch(entry.senderOpenId) !== entry.authEpoch
      || (entry.unionIdEpoch !== undefined && readCliAuthEpoch(entry.unionId) !== entry.unionIdEpoch)
      || activePlatformCredentialBindingKey(platformBindingUrlForTransport(live.botConfig.larkTransport)) !== entry.bindingKey
      || entry.validateBeforeWrite?.() === false || !args.executionStillCurrent()) return false;
    return platformCredentialDecisionStillAllowed({
      tool: 'larkdev',
      ...(entry.authorization ? { authorization: entry.authorization } : {}),
      credentialOpenId: entry.senderOpenId,
      credentialUnionId: entry.unionId,
      botConfig: entry.botConfig,
      currentPolicy: args.currentPolicy,
      ...(args.currentBotConfig ? { currentBotConfig: args.currentBotConfig } : {}),
      liveConfig: live,
      sessionDataDir, sessionId, turnId,
    });
  } catch {
    return false;
  }
}

/** An automatic re-authorization belongs to the original principal and publication. */
export function platformLarkdevAuthorization(args: LarkdevRenewalContext) {
  const entry = currentPublication(args);
  return entry && { unionId: entry.unionId, stillAllowed: () => larkdevPublicationStillAllowed(entry, args) };
}

/** Whether any site JWT carried by a published larkdev body is expired or
 *  malformed. Denials and non-grant bodies are not credentials and return false. */
export function larkdevEnvExpired(body: string | undefined, now = Date.now()): boolean {
  if (!body) return false;
  const env = parseProvenIdentityEnv(body);
  if (!env || env.BOTMUX_IDENTITY_MODE !== 'larkdev-user') return false;
  let present = 0;
  for (const site of BYTECLOUD_USER_SITES) {
    const jwt = env[BYTECLOUD_USER_JWT_ENV_BY_SITE[site]];
    if (!jwt) continue;
    present += 1;
    if (larkdevSiteJwtExpiry(site, jwt, now) === undefined) return true;
  }
  return present === 0;
}

async function renew(entry: LarkdevPublication, stillAllowed: () => boolean): Promise<void> {
  const { sessionDataDir, sessionId, turnId, botConfig, unionId } = entry;
  const grant = await resolvePlatformIdentity({ botConfig, tool: 'larkdev', unionId, sessionId, turnId });
  if (!stillAllowed()) return;
  if (grant.state === 'not_authorized') {
    entry.failure = grant.consent ? 'consent_missing' : 'not_authorized';
    return;
  }
  if (grant.state === 'denied') {
    entry.failure = 'denied';
    return;
  }
  if (grant.state !== 'granted' || grant.bindingKey !== entry.bindingKey || grant.identity.tool !== 'larkdev') return;

  const now = Date.now();
  const merged: LarkdevIdentity['cloudJwts'] = {};
  const mergedExpiries = new Map<ByteCloudUserSite, number>();
  for (const site of BYTECLOUD_USER_SITES) {
    const oldJwt = entry.identity.cloudJwts[site];
    const oldExpiry = entry.siteExpiries.get(site);
    const freshJwt = grant.identity.cloudJwts[site];
    const freshExpiry = larkdevSiteJwtExpiry(site, freshJwt, now);
    const cappedFresh = freshExpiry === undefined ? undefined : Math.min(freshExpiry, grant.expiresAt);
    if (freshJwt && cappedFresh !== undefined && cappedFresh > now
      && (!oldJwt || oldExpiry === undefined || cappedFresh > oldExpiry)) {
      merged[site] = freshJwt;
      mergedExpiries.set(site, cappedFresh);
    } else if (oldJwt && oldExpiry !== undefined && oldExpiry > now) {
      // The retained JWT is still bounded by the fresh grant's deadline; a
      // shorter grant must not keep an older site alive past its authority.
      const retainedExpiry = Math.min(oldExpiry, grant.expiresAt);
      if (retainedExpiry > now) {
        merged[site] = oldJwt;
        mergedExpiries.set(site, retainedExpiry);
      }
    }
  }
  if (Object.keys(merged).length === 0) {
    entry.failure = 'unavailable';
    return;
  }
  const unchanged = mergedExpiries.size === entry.siteExpiries.size
    && [...mergedExpiries].every(([site, expiresAt]) =>
      entry.siteExpiries.get(site) === expiresAt && entry.identity.cloudJwts[site] === merged[site]);
  if (unchanged) {
    entry.expiresAt = grant.expiresAt;
    entry.failure = undefined;
    return;
  }
  const identity: LarkdevIdentity = { ...entry.identity, cloudJwts: merged };
  writeSessionIdentity(sessionDataDir, sessionId, identity, 'proven');
  const snapshot = recallProvenIdentitySnapshot(sessionDataDir, sessionId, turnId, 'larkdev')!;
  publications.delete(entry.snapshot);
  entry.snapshot = snapshot;
  entry.identity = identity;
  entry.expiresAt = grant.expiresAt;
  entry.siteExpiries = mergedExpiries;
  entry.failure = undefined;
  publications.set(snapshot, entry);
}

export async function refreshPlatformLarkdevGrant(
  args: LarkdevRenewalContext & { waitMs: number; force?: boolean },
): Promise<'untracked' | 'ready' | 'superseded' | LarkdevRenewalFailure> {
  const entry = currentPublication(args);
  if (!entry) return 'untracked';
  const stillAllowed = () => larkdevPublicationStillAllowed(entry, args);
  if (!stillAllowed()) return 'superseded';
  if (!entry.failure && earliestSiteExpiry(entry) > Date.now() + REFRESH_BEFORE_MS) return 'ready';

  const deadline = Date.now() + args.waitMs;
  while (true) {
    if (!entry.inFlight && Date.now() < deadline && (args.force || Date.now() >= entry.retryAfter)) {
      entry.inFlight = {
        forced: !!args.force,
        promise: renew(entry, stillAllowed).catch(() => {
          // Network failure leaves the current expiry and any explicit refusal intact.
        }).finally(() => {
          entry.retryAfter = Date.now() + RETRY_INTERVAL_MS;
          entry.inFlight = undefined;
        }),
      };
    }
    const attempt = entry.inFlight;
    const remaining = deadline - Date.now();
    if (attempt && remaining > 0) {
      // Only stop this wait; the grant is shared by other callers.
      await withHardTimeout(() => attempt.promise, remaining).catch(() => {});
    }
    if (!stillAllowed()) return 'superseded';
    const result = entry.failure ?? (earliestSiteExpiry(entry) > Date.now() ? 'ready' : 'unavailable');
    if (args.force && result !== 'ready' && attempt && !attempt.forced && !entry.inFlight && Date.now() < deadline) continue;
    return result;
  }
}
