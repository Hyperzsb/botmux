import { bytecloudExportBlocked, registerBytedcliSessionPolicyReader } from './bytedcli-strict-session.js';
/**
 * Per-turn publication of the acting CLI identity.
 *
 * This is where the three pieces meet: the bot's {@link TriggerUserAuthConfig}
 * policy, the per-person token store, and the per-turn identity snapshot a
 * wrapper sources when that turn executes.
 *
 * The single rule it enforces: **the credentials published for a turn belong to
 * the person who sent that turn, or nothing is published.** There is no path
 * here that reads another person's token — the sender's open_id is the only key
 * ever used. Missing credentials produce a denial in that turn's snapshot.
 */
import { logger } from '../utils/logger.js';
import { lookupAuthorizedUserName } from '../utils/user-token.js';
import { t } from '../i18n/index.js';
import type { Locale } from '../i18n/index.js';
import { normalizeBrand } from '../im/lark/lark-hosts.js';
import type { ByteCloudUserSite } from '../utils/bytecloud-sites.js';
import {
  mintBytedcliJwts,
  mintByteCloudUserJwts,
} from '../services/bytedcli-auth.js';
import {
  resolveLarkCliHomeForTurn,
  materializeLarkCliHomeForSession,
  beginLarkCliLogin,
  type LarkCliLoginChallenge,
} from '../services/lark-cli-auth.js';
import { readCliAuthEpoch } from '../services/cli-auth-epoch.js';
import { personOf } from '../services/person-directory.js';
import type { BotConfig } from '../bot-registry.js';
import { isLarkToolBound } from './lark-tool-binding.js';
import { rememberLarkToolDelegation, getLarkToolDelegation } from './lark-tool-delegation.js';
import { registerActiveIdentityTurn, releaseActiveIdentityTurn } from './active-identity-turns.js';
import {
  TRIGGER_USER_AUTH_TOOLS,
  delegatedLarkCliAllowed,
  type TriggerUserAuthConfig,
  type TriggerUserAuthCredentialSource,
  type TriggerUserAuthTool,
} from '../services/trigger-user-auth.js';
import {
  normalizeToolIdentityPolicy,
  type NormalizedToolIdentityPolicy,
} from '../services/tool-identity-config.js';
import { policyFromConfig, capabilityOfTool, type IdentityPolicy } from './identity-policy.js';
import {
  withDecisionBaseline,
  platformToolCredentialDecision,
  livePlatformPublicationConfig,
  platformCredentialDecisionStillAllowed,
  platformPublicationCaller,
  type PlatformPublicationAuthorization,
} from './platform-publication-auth.js';
import type { IdentityStorageModel } from './lark-tool-binding.js';
import type { ToolIdentityDecisionRecord } from './tool-identity-decision.js';
import {
  activePlatformCredentialBindingKey,
  platformBindingUrlForTransport,
  resolvePlatformIdentity,
  platformRefusalReason,
  platformAuthorizeUrl,
  reasonTag,
  type PlatformIdentityResolution,
} from './platform-credential-source.js';
import { hasReason } from './refusal-reasons.js';
import {
  CODEBASE_COMPANION_TOOL,
  codebaseCompanionOf,
  writeSessionIdentity,
  meegoStoreShape,
  clearSessionIdentity,
  clearSessionIdentityIfUnchanged,
  readSessionIdentityBodyForInvalidation,
  recallProvenIdentityContent,
  recallProvenIdentitySnapshot,
  type ProvenIdentitySnapshot,
  publishedIdentityShape,
  type BytedCliIdentity,
  type CliIdentity,
  type IdentityTool,
} from './cli-identity.js';
import { allowsPersonalIdentityForTurn, isUnattendedIdentityTurnId, isWebhookCredentialTurn } from './workflow-event-turn.js';

export { withDecisionBaseline };
import { trackBytedcliIdentityRenewal } from './bytedcli-identity-renewal.js';
import { writeProvenPlatformLarkIdentity } from './platform-lark-identity-renewal.js';
import { writeProvenPlatformLarkdevIdentity } from './platform-larkdev-identity-renewal.js';
import { GRANT_WAIT_CAP_MS } from '../platform/credential-grant-budget.js';
import { BYTEDCLI_OVERSEAS_REGIONS, type BytedcliGrantRegion, type BytedcliIdentityRegion, type BytedcliOverseasRegion } from '../platform/bytedcli-grant-regions.js';
import { jwtClaims } from '../utils/bytecloud-jwt-claims.js';

/** What was published for one tool this turn — drives the user-visible notice. */
export interface ToolIdentityOutcome {
  tool: TriggerUserAuthTool;
  /**
   * - `user`: the sender's own credentials are in force.
   * - `needs-authorization`: nothing published; the sender must authorize
   *   before the tool will work. Neither governed tool degrades to a machine
   *   identity anymore, so there is no other "allowed" outcome.
   * - `unavailable`: the provider failed; retain login state without requesting a new login.
   * - `off`: the policy does not govern this tool; nothing was touched.
   */
  state: 'user' | 'needs-authorization' | 'unavailable' | 'off';
}

/** Created only by the daemon after verifying the signed dispatch and resolving
 * its stable user identity in the receiving app. Never accepted from CLI input. */
export interface DelegatedCliIdentity {
  targetOpenId?: string;
  /** The requester as seen by the ISSUING app: the key of their local
   *  credential stores on this machine. Never valid inside the receiving app. */
  credentialOpenId: string;
  /** Tenant-stable id of the same human, from the verified dispatch record.
   *  The platform key: it needs no lookup in either app. */
  unionId: string;
  tools: TriggerUserAuthTool[];
  dispatchRoot: string;
  /** `delegation_inactive`: a workflow handoff's delegation whose run attempt
   *  ended, or whose handoff was withdrawn (design 2026-11-03 §10.3). */
  denialReason?: 'target_chat_membership_required' | 'target_identity_unresolved' | 'target_access_denied' | 'target_validation_unavailable' | 'delegation_inactive'
    /** A workflow delegation passed on from a node session into a session
     *  that keeps identities on disk: it could not be re-checked per use. */
    | 'passed_on_unsupported' | 'task_turn_isolation_required';
  /** A workflow handoff's delegation (design 2026-11-03 §10). */
  workflowHandoff?: true;
  /** Workflow handoff only: re-run its run / attempt / revocation checks
   *  (local reads) and say why it no longer holds. Consulted on every use,
   *  so a stop that never reached this daemon still ends it. Daemon memory
   *  only; never serialized. */
  recheck?: () => string | undefined;
  /** Recheck a cross-chat task's signed user decision before publishing or renewing. */
  taskAuthorized?: () => Promise<boolean>;
}

/** Replace one tool's published identity for `turnId` with the refusal for
 *  `delegated` (its `denialReason` explains it). Used when a workflow
 *  delegation stops holding while its turn is still running. */
export function publishDelegationRefusal(args: {
  sessionDataDir: string;
  sessionId: string;
  turnId: string;
  tool: TriggerUserAuthTool;
  delegated: DelegatedCliIdentity;
  storageModel: IdentityStorageModel;
}): void {
  denyDelegated(args.tool, {
    botConfig: {} as BotConfig,
    sessionDataDir: args.sessionDataDir,
    sessionId: args.sessionId,
    senderOpenId: undefined,
    turnId: args.turnId,
    storageModel: args.storageModel,
  }, args.delegated);
}

export interface PublishTurnIdentityArgs {
  /** Host-selected necessary tools; omitted preserves ordinary publication. */
  tools?: readonly TriggerUserAuthTool[];
  currentPolicy?: () => TriggerUserAuthConfig | undefined;
  botConfig: BotConfig;
  /** Sandbox mode frozen on the session at creation time. */
  sessionSandbox?: BotConfig['sandbox'];
  sessionDataDir: string;
  sessionId: string;
  /** The person who sent THIS turn. Absent for turns with no human sender. */
  senderOpenId: string | undefined;
  delegatedIdentity?: DelegatedCliIdentity;
  /** For the stderr text the wrapper prints when a command is refused. */
  locale?: Locale;
  /**
   * The turn these credentials are for. Stamped into the file so the wrapper can
   * refuse to use them during a different turn — the CLI runs its own queue, so
   * a newer message's credentials can land while an older turn is still going.
   */
  turnId?: string;
  /** Whether publication keeps the identity in daemon memory (proven) or in the
   *  legacy single-snapshot file (single). The caller derives this with the
   *  same predicate the worker uses to render the wrapper. */
  storageModel: IdentityStorageModel;
  /** The turn's chat is a 1:1 chat between the sender and the bot. Only then
   *  may a refusal carry an authorization link for the agent to relay: in a
   *  group, whoever opens the link authorizes as themselves. */
  privateChat?: boolean;
  /** Exact-turn assignment and independent policy baselines frozen at admission. */
  decision?: ToolIdentityDecisionRecord;
  /** Effective policy with frozen baselines overlaid on current capabilities. */
  policy?: NormalizedToolIdentityPolicy;
  /** Synchronous final fence for authority that can change while credentials
   *  resolve (owner replacement/revocation, opt-out, terminal or generation
   *  replacement). Checked before credential resolution and again immediately
   *  before each personal-identity write. If the publication becomes invalid,
   *  only snapshots still owned by this call are removed, never a newer write. */
  validateBeforeWrite?: () => boolean;
  /** Synchronous post-publication validation/persistence. `revoked=true` runs
   *  after this call's owner-scoped rollback and may report its own failure;
   *  otherwise a throw rolls back this call's snapshots and active-turn pin. */
  afterPublication?: (outcomes: ToolIdentityOutcome[], revoked: boolean) => void;
}

interface PublicationOwner {
  id: symbol;
  /** Exact bodies written by this call, captured synchronously at each write. */
  written: Map<TriggerUserAuthTool, string>;
}

type PublicationArgs = PublishTurnIdentityArgs & { publicationOwner: PublicationOwner };

function publicationValid(validate: (() => boolean) | undefined): boolean {
  try { return validate?.() !== false; } catch { return false; }
}

function isByteCloudTool(tool: TriggerUserAuthTool): boolean {
  return tool === 'bytedcli' || tool === 'larkdev';
}

/** Codebase/git is an optional companion. A second provider request failing
 * must not revoke the regional ByteCloud credentials already minted this turn. */
async function codebaseJwtFor(
  openId: string,
  cloudJwts: Partial<Record<ByteCloudUserSite, string>>,
): Promise<string | undefined> {
  const site = Object.keys(cloudJwts)[0] as ByteCloudUserSite | undefined;
  if (!site) return undefined;
  try { return (await mintBytedcliJwts(openId, site))?.codeJwt; }
  catch {
    logger.debug('[trigger-user-auth] Codebase companion unavailable; retaining regional ByteCloud identity');
    return undefined;
  }
}

async function larkCliHomeForExecution(
  sandbox: BotConfig['sandbox'],
  sessionDataDir: string,
  sessionId: string,
  openId: string,
): Promise<string | null> {
  const sandboxed = sandbox === true
    || sandbox === 'oncall'
    || sandbox === 'scratch';
  return sandboxed
    ? await materializeLarkCliHomeForSession(openId, sessionDataDir, sessionId)
    : await resolveLarkCliHomeForTurn(openId);
}

/**
 * Publish (or withhold) each governed tool's identity for the current turn.
 *
 * Never throws: a credential-publication failure must not take down the turn.
 * The worst case is a withheld identity, which the tool reports as an auth error
 * and the agent can act on.
 */
// ─── Publications in flight: a call that arrives mid-publication waits ───────
//
// A turn's identity is published asynchronously (a platform grant can take its
// whole budget). The opening turn of a new session is published again once the
// worker reports its identity model, and the CLI's first tool call can land in
// that window: it found nothing yet and was refused as if the person had no
// credentials, while the next message — published in time — worked.

/** Longest an identity fetch waits on a publication that is still running.
 *  Outlasts a whole platform grant: a shorter wait refused the tool call while
 *  the grant was still on its way. */
export const PUBLICATION_WAIT_CAP_MS = GRANT_WAIT_CAP_MS;
const publicationsInFlight = new Map<string, Set<Promise<unknown>>>();
const publicationKey = (sessionDataDir: string, sessionId: string) => JSON.stringify([sessionDataDir, sessionId]);

/** Latest writer of each tool snapshot and of each active-turn retention pin.
 *  A stale fence may clean up only its own still-current generation. */
const publicationSnapshotOwners = new Map<string, { id: symbol; body: string }>();
const activeTurnPublicationOwners = new Map<string, symbol>();
const snapshotOwnerKey = (args: Pick<PublicationArgs, 'sessionDataDir' | 'sessionId' | 'turnId' | 'storageModel'>, tool: TriggerUserAuthTool) =>
  JSON.stringify([args.sessionDataDir, args.sessionId, args.turnId, tool, args.storageModel]);
const activeTurnOwnerKey = (sessionDataDir: string, sessionId: string, turnId: string) =>
  JSON.stringify([sessionDataDir, sessionId, turnId]);

function recordPublicationWrite(
  args: PublishTurnIdentityArgs & { publicationOwner?: PublicationOwner }, tool: TriggerUserAuthTool,
): void {
  const owner = args.publicationOwner;
  if (!owner) return;
  const body = readSessionIdentityBodyForInvalidation(
    args.sessionDataDir, args.sessionId, tool, args.turnId, args.storageModel,
  );
  if (body === undefined) return;
  owner.written.set(tool, body);
  publicationSnapshotOwners.set(snapshotOwnerKey(args, tool), { id: owner.id, body });
}

function publicationCanWrite(
  args: PublishTurnIdentityArgs & { publicationOwner?: PublicationOwner },
): boolean {
  const owner = args.publicationOwner;
  if (!owner || !args.turnId) return true;
  return activeTurnPublicationOwners.get(activeTurnOwnerKey(args.sessionDataDir, args.sessionId, args.turnId)) === owner.id;
}

function writePublicationIdentity(
  args: PublishTurnIdentityArgs & { publicationOwner?: PublicationOwner }, tool: TriggerUserAuthTool, identity: CliIdentity,
): boolean {
  if (!publicationCanWrite(args)) return false;
  writeSessionIdentity(args.sessionDataDir, args.sessionId, identity, args.storageModel);
  recordPublicationWrite(args, tool);
  return true;
}

function restoreRememberedDelegation(
  args: PublicationArgs, delegation: DelegatedCliIdentity | undefined,
): void {
  const { sessionDataDir, sessionId, turnId } = args;
  if (!turnId) return;
  if (activeTurnPublicationOwners.get(activeTurnOwnerKey(sessionDataDir, sessionId, turnId)) !== args.publicationOwner.id) return;
  rememberLarkToolDelegation(sessionDataDir, sessionId, turnId, delegation);
}

function rollbackOwnedPublication(args: PublicationArgs): void {
  const { sessionDataDir, sessionId, turnId } = args;
  for (const [tool, body] of args.publicationOwner.written) {
    const key = snapshotOwnerKey(args, tool);
    if (publicationSnapshotOwners.get(key)?.id !== args.publicationOwner.id) continue;
    const cleared = clearSessionIdentityIfUnchanged(
      sessionDataDir, sessionId, tool, turnId, args.storageModel, body,
    );
    if (publicationSnapshotOwners.get(key)?.id === args.publicationOwner.id) publicationSnapshotOwners.delete(key);
    if (cleared && turnId) {
      transientRefusals.delete(transientKey(sessionDataDir, sessionId, turnId, tool));
      if (tool === 'bytedcli') transientRefusals.delete(transientKey(sessionDataDir, sessionId, turnId, CODEBASE_COMPANION_TOOL));
    }
  }
  if (turnId && activeTurnPublicationOwners.get(activeTurnOwnerKey(sessionDataDir, sessionId, turnId)) === args.publicationOwner.id) {
    activeTurnPublicationOwners.delete(activeTurnOwnerKey(sessionDataDir, sessionId, turnId));
    releaseActiveIdentityTurn(sessionDataDir, sessionId, turnId);
  }
}

function forgetPublicationOwner(args: PublicationArgs): void {
  for (const tool of args.publicationOwner.written.keys()) {
    const key = snapshotOwnerKey(args, tool);
    if (publicationSnapshotOwners.get(key)?.id === args.publicationOwner.id) publicationSnapshotOwners.delete(key);
  }
  if (args.turnId) {
    const key = activeTurnOwnerKey(args.sessionDataDir, args.sessionId, args.turnId);
    if (activeTurnPublicationOwners.get(key) === args.publicationOwner.id) activeTurnPublicationOwners.delete(key);
  }
}

/** Resolves when no publication for this session is running, or after `capMs`. Never throws. */
export async function awaitTurnIdentityPublication(
  sessionDataDir: string,
  sessionId: string,
  capMs = PUBLICATION_WAIT_CAP_MS,
): Promise<void> {
  const pending = publicationsInFlight.get(publicationKey(sessionDataDir, sessionId));
  if (!pending?.size) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled([...pending]),
    new Promise<void>(resolve => { timer = setTimeout(resolve, capMs); }),
  ]);
  clearTimeout(timer);
}

/** Mark `work` as a publication for this session until it settles. Callers
 *  whose publication starts after other async steps (the model-flip replay
 *  resolves the turn's sender first) register the whole chain up front. */
export function trackTurnIdentityPublication<T>(sessionDataDir: string, sessionId: string, work: Promise<T>): Promise<T> {
  const key = publicationKey(sessionDataDir, sessionId);
  let set = publicationsInFlight.get(key);
  if (!set) publicationsInFlight.set(key, set = new Set());
  set.add(work);
  const settle = () => {
    const current = publicationsInFlight.get(key);
    current?.delete(work);
    if (current && !current.size) publicationsInFlight.delete(key);
  };
  work.then(settle, settle);
  return work;
}

export function publishTurnCliIdentity(
  args: PublishTurnIdentityArgs,
): Promise<ToolIdentityOutcome[]> {
  // Capture revocation authority before the first provider wait. All initial
  // publications and the renewal/retry closures retain this same fence.
  const keys = new Set([args.senderOpenId, args.delegatedIdentity?.credentialOpenId,
    args.delegatedIdentity?.targetOpenId, args.delegatedIdentity?.unionId].filter((key): key is string => !!key));
  // A fixed bot user or bound-app selection publishes another person's
  // credentials; that principal's revocation must fence this turn too.
  const keysPolicy = withDecisionBaseline(
    args.policy ?? normalizeToolIdentityPolicy(args.botConfig),
    args.decision?.baseline,
  );
  const keysDelegated = args.delegatedIdentity ? {
    grantRef: args.turnId ?? args.sessionId,
    permitted: !args.delegatedIdentity.denialReason,
    tools: args.delegatedIdentity.tools,
  } : undefined;
  for (const tool of args.tools ?? TRIGGER_USER_AUTH_TOOLS) {
    const decision = platformToolCredentialDecision({
      larkAppId: args.botConfig.larkAppId,
      tool,
      policy: keysPolicy,
      ...(args.decision ? { decisionRecord: args.decision } : {}),
      ...(keysDelegated ? { delegated: keysDelegated } : {}),
      ...(args.senderOpenId ? { senderOpenId: args.senderOpenId } : {}),
      bindingInstalled: tool === 'lark-cli'
        && isLarkToolBound(args.botConfig, args.sessionDataDir, args.sessionId),
    });
    if (decision.mode === 'managed_user' || decision.mode === 'bound_app') {
      if (decision.user?.openId) keys.add(decision.user.openId);
      if (decision.user?.unionId) keys.add(decision.user.unionId);
    }
  }
  for (const key of [...keys]) { const person = personOf(key); if (person) keys.add(person.unionId); }
  const epochs = [...keys].map(key => [key, readCliAuthEpoch(key)] as const);
  const originalValidation = args.validateBeforeWrite;
  const internalArgs: PublicationArgs = {
    ...args,
    publicationOwner: { id: Symbol('turn-identity-publication'), written: new Map() },
    validateBeforeWrite: () => publicationValid(originalValidation)
      && epochs.every(([key, epoch]) => readCliAuthEpoch(key) === epoch),
  };
  registerBytedcliSessionPolicyReader(args.sessionDataDir, args.sessionId,
    args.currentPolicy ?? (() => args.botConfig.triggerUserAuth));
  return trackTurnIdentityPublication(
    args.sessionDataDir, args.sessionId, publishTurnCliIdentityNow(internalArgs),
  ).finally(() => forgetPublicationOwner(internalArgs));
}

async function publishTurnCliIdentityNow(
  args: PublicationArgs,
): Promise<ToolIdentityOutcome[]> {
  const personalIdentityAllowedAtStart = allowsPersonalIdentityForTurn(args.turnId, args.botConfig.triggerUserAuth);
  const admissionInvalidAtStart = !personalIdentityAllowedAtStart || !publicationValid(args.validateBeforeWrite);
  if (admissionInvalidAtStart) {
    args = { ...args, senderOpenId: undefined, delegatedIdentity: undefined };
  }
  const { botConfig, sessionDataDir, sessionId, turnId } = args;
  const privateChat = args.privateChat === true;
  const identityPolicy = withDecisionBaseline(
    args.policy ?? normalizeToolIdentityPolicy(botConfig),
    args.decision?.baseline,
  );
  const effectivePolicy: IdentityPolicy = {
    capabilities: identityPolicy.perTurnCapabilities,
    tools: new Set(identityPolicy.perTurnTools),
    credentialSources: identityPolicy.perTurnCredentialSources,
  };
  const outcomes: ToolIdentityOutcome[] = [];
  // Record before the new-entry shortcut (and before first worker spawn).
  // The daemon has already verified the signed dispatch and target access. The
  // receiver's per-turn governance is intersected NOW as an admission fact:
  // the managed Lark route must not re-read a Dashboard policy edit mid-turn
  // and thereby expand or revoke this already-frozen delegation.
  const priorDelegation = turnId ? getLarkToolDelegation(sessionDataDir, sessionId, turnId) : undefined;
  const rememberedDelegation = args.delegatedIdentity
    ? {
        ...args.delegatedIdentity,
        tools: args.delegatedIdentity.tools.filter(tool =>
          tool !== 'lark-cli'
          || identityPolicy.perTurnTools.includes('lark-cli')
          || delegatedLarkCliAllowed(botConfig)),
      }
    : undefined;
  rememberLarkToolDelegation(sessionDataDir, sessionId, turnId, rememberedDelegation);
  // Anchor the published turn in the terminal-GC retention ledger for the whole
  // accept→queue→execute window. The worker's own queue marker is CLI-writable
  // and cannot serve as that anchor.
  if (turnId) {
    registerActiveIdentityTurn(sessionDataDir, sessionId, turnId);
    activeTurnPublicationOwners.set(activeTurnOwnerKey(sessionDataDir, sessionId, turnId), args.publicationOwner.id);
  }

  const publicationTools = args.tools ?? TRIGGER_USER_AUTH_TOOLS;
  // The tools are prepared side by side: they share no credential state (each
  // has its own provider queue and its own identity file / proven entry), and a
  // bytedcli mint is several CLI runs that must not hold back lark-cli. The
  // outcomes keep the TRIGGER_USER_AUTH_TOOLS order, each tool still fails
  // closed on its own, and this settles only after every tool has settled, so
  // a turn is never released with one identity still being written.
  const settled = await Promise.allSettled(
    publicationTools.map(tool => publishToolIdentity(tool, args, privateChat, identityPolicy, effectivePolicy)),
  );
  // Only an initially eligible personal publication is revoked here. A turn
  // that started with owner credentials disabled keeps its ordinary denial.
  if (personalIdentityAllowedAtStart && args.validateBeforeWrite && !publicationValid(args.validateBeforeWrite)) {
    restoreRememberedDelegation(args, undefined);
    rollbackOwnedPublication(args);
    args.afterPublication?.([], true);
    return publicationTools.map(tool => ({ tool, state: 'off' as const }));
  }
  const rejected = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (rejected) {
    // A parallel tool's failure must not leave sibling writes or the active
    // turn pin behind: undo only this publication's own writes, run the
    // caller's failure hook, then surface the original error.
    restoreRememberedDelegation(args, admissionInvalidAtStart ? undefined : priorDelegation);
    rollbackOwnedPublication(args);
    args.afterPublication?.([], true);
    throw rejected.reason;
  }
  for (const result of settled) {
    if (result.status === 'fulfilled') outcomes.push(result.value);
  }
  try {
    args.afterPublication?.(outcomes, false);
  } catch (error) {
    restoreRememberedDelegation(args, admissionInvalidAtStart ? undefined : priorDelegation);
    rollbackOwnedPublication(args);
    throw error;
  }
  return outcomes;
}

async function publishToolIdentity(
  tool: TriggerUserAuthTool,
  args: PublicationArgs,
  privateChat: boolean,
  identityPolicy: NormalizedToolIdentityPolicy,
  effectivePolicy: IdentityPolicy,
): Promise<ToolIdentityOutcome> {
  const { botConfig, sessionDataDir, sessionId, senderOpenId, locale, turnId, storageModel } = args;
  const recordWrite = () => recordPublicationWrite(args, tool);
  const canWrite = () => publicationCanWrite(args);
  const liveConfig = (args.currentPolicy ?? (() => botConfig.triggerUserAuth))();
  if (isByteCloudTool(tool) && bytecloudExportBlocked(sessionDataDir, sessionId, liveConfig)) {
    return { tool, state: 'off' };
  }
  const bindingInstalled = tool === 'lark-cli'
    && isLarkToolBound(botConfig, sessionDataDir, sessionId);
  const delegatedGrant = args.delegatedIdentity ? {
    grantRef: turnId ?? sessionId,
    permitted: !args.delegatedIdentity.denialReason,
    tools: args.delegatedIdentity.tools,
  } : undefined;
  const decision = platformToolCredentialDecision({
    larkAppId: botConfig.larkAppId,
    tool,
    policy: identityPolicy,
    ...(args.decision ? { decisionRecord: args.decision } : {}),
    ...(delegatedGrant ? { delegated: delegatedGrant } : {}),
    ...(senderOpenId ? { senderOpenId } : {}),
    bindingInstalled,
  });
  const authorization: PlatformPublicationAuthorization = {
    ...(senderOpenId ? { callerOpenId: senderOpenId } : {}),
    decision,
    ...(args.decision ? { decisionRecord: args.decision } : {}),
    ...(delegatedGrant ? { delegated: { ...delegatedGrant, tools: [...delegatedGrant.tools] } } : {}),
  };
  if (decision.mode === 'bound_app') {
    return { tool, state: 'off' }; // the managed session entry resolves this itself
  }
  // Automatic turns carry a frozen tool scope. Tools added to the bot policy
  // after admission stay out through the frozen baseline. Clear the prior
  // assignment material, then publish the tool's independent decision.
  const assignmentScope = args.decision?.tools;
  if (assignmentScope && !assignmentScope.includes(tool) && canWrite()) {
    try { clearSessionIdentity(sessionDataDir, sessionId, tool, turnId, storageModel); }
    catch { /* absence is the fail-closed state */ }
  }
  // A managed decision whose principal is NOT the turn's sender (the fixed bot
  // user assignment) publishes THAT principal's credentials — never
  // accidentally the sender's, and never a mix of both.
  const managedPrincipal = decision.mode === 'managed_user'
    ? (decision.source === 'sender' ? senderOpenId : decision.user.openId)
    : senderOpenId;
  // Only the credential user's own 1:1 chat may carry a login link. A fixed
  // user's link is useless to whoever else is talking to the bot, and relaying
  // it into their conversation would expose another person's login flow.
  const linkAllowed = privateChat && !!senderOpenId && managedPrincipal === senderOpenId;
  if (decision.mode === 'host') {
    // A session can keep sender-auth wrappers while its automatic opening
    // explicitly runs natively. Publish a turn-bound host record so an
    // installed wrapper can distinguish that choice from missing authority.
    if (args.decision?.authority === 'automatic' && decision.mode === 'host'
      && (!assignmentScope || assignmentScope.includes(tool))) {
      try {
        if (canWrite()) {
          writeSessionIdentity(sessionDataDir, sessionId, { tool, mode: 'host', ...(turnId ? { turnId } : {}) }, storageModel);
          recordWrite();
        }
      } catch { /* absence denies */ }
    }
    return { tool, state: 'off' };
  }
  try {
    const governed = identityPolicy.perTurnTools.includes(tool);
    const routeGated = governed || decision.mode === 'delegated'
      || (decision.mode === 'managed_user' && decision.source === 'sender');
    const delegated = args.delegatedIdentity;
    const principal = delegated ? { openId: delegated.credentialOpenId } : senderOpenId ? { openId: senderOpenId } : null;
    if (routeGated && !effectivePolicy.capabilities.has(capabilityOfTool(tool))) {
      // ByteCloud native, Meego on: the person's Meego store only.
      return tool === 'bytedcli' && effectivePolicy.capabilities.has('meego')
        ? await publishMeegoOnly(args, principal, effectivePolicy)
        : { tool, state: 'off' };
    }
    if (decision.mode === 'denied') {
      return await withholdIdentity(
        tool, botConfig, sessionDataDir, sessionId, undefined, locale, turnId, storageModel, linkAllowed, recordWrite, canWrite,
      );
    }
    if (tool === 'bytedcli' && turnId && isWebhookCredentialTurn(turnId)) {
      if (storageModel === 'single') {
        if (!writePublicationIdentity(args, tool, {
          tool, mode: 'denied', turnId, openId: principal?.openId,
          message: 'botmux: 使用 Webhook JWT 需要支持按轮凭据隔离的会话。',
        })) return { tool, state: 'off' };
      }
      return { tool, state: 'off' };
    }
    if (decision.mode === 'delegated') {
      // publishDelegated owns the delegation-specific refusals (scope
      // exclusion, missing credentials) so the denial names the original
      // human and the dispatch root, not a generic login prompt.
      if (!args.delegatedIdentity) {
        return await withholdIdentity(
          tool, botConfig, sessionDataDir, sessionId, senderOpenId, locale, turnId, storageModel, linkAllowed, recordWrite, canWrite,
        );
      }
      return await publishDelegated(
        tool, args, args.delegatedIdentity, decision.credentialSource, effectivePolicy, authorization,
      );
    }
    return await publishOne(
      tool,
      botConfig,
      args.sessionSandbox ?? botConfig.sandbox,
      sessionDataDir,
      sessionId,
      managedPrincipal,
      locale,
      turnId,
      storageModel,
      decision.credentialSource,
      decision.user?.unionId,
      linkAllowed,
      effectivePolicy,
      args.validateBeforeWrite,
      recordWrite,
      canWrite,
      authorization,
    );
  } catch (e) {
    // Fail closed through the SAME policy as an ordinary missing token, so a
    // credential-store outage and "this person never authorized" cannot end
    // up with different identities in force.
    logger.warn(
      `[trigger-user-auth] withheld ${tool} identity for session ${sessionId}: `
      + `${e instanceof Error ? e.message : String(e)}`,
    );
    if (decision.mode === 'managed_user' && decision.credentialSource === 'platform' && !isByteCloudTool(tool)) {
      if (!canWrite()) return { tool, state: 'off' };
      writeDenial(sessionDataDir, sessionId, tool, decision.user.openId, botConfig, locale, turnId, storageModel,
        undefined, [t('trigger_user_auth.denied_platform_unavailable', { tool, provider: 'Lark' }, locale)],
        'provider_unavailable');
      recordWrite();
      return { tool, state: 'unavailable' };
    }
    if (isByteCloudTool(tool)) {
      try {
        if (!writePublicationIdentity(args, tool, {
          tool, mode: 'denied', ...(turnId ? { turnId } : {}),
          ...(!args.delegatedIdentity && managedPrincipal ? { openId: managedPrincipal } : {}),
          message: locale === 'en'
            ? `botmux: ${tool} ByteCloud authorization service is unavailable. Stop automatic retries and repeated login requests; retry after the service recovers. Existing authorization is retained.\n${reasonTag('provider_unavailable')}`
            : `botmux: ${tool} 的 ByteCloud 授权服务暂时不可用。请停止自动重试和重复要求用户登录；服务恢复后再重试，已有授权会保留。\n${reasonTag('provider_unavailable')}`,
        })) return { tool, state: 'off' };
      } catch { clearSessionIdentity(sessionDataDir, sessionId, tool, turnId, storageModel); }
      if (!args.delegatedIdentity && managedPrincipal && turnId && storageModel === 'proven'
        && effectivePolicy.capabilities.has('bytecloud')
        && localCredentialSourceAllowed(effectivePolicy, tool, platformBindingUrlForTransport(botConfig.larkTransport))) {
        rememberTransientRefusal({
          source: 'local', botConfig, tool, sessionDataDir, sessionId, locale, turnId,
          privateChat: linkAllowed,
          validateBeforeWrite: args.validateBeforeWrite, kind: 'unavailable',
          sessionSandbox: args.sessionSandbox,
          publishedTool: tool,
          principalOpenId: managedPrincipal, credentialOpenId: managedPrincipal,
          credentialSource: decision.mode === 'managed_user' ? decision.credentialSource : 'local',
          policy: effectivePolicy,
          authorization,
        });
      }
      return { tool, state: 'unavailable' };
    }
    return args.delegatedIdentity
      ? denyDelegated(tool, args, args.delegatedIdentity)
      : await withholdIdentity(
        tool, botConfig, sessionDataDir, sessionId, managedPrincipal, locale, turnId, storageModel, linkAllowed, recordWrite, canWrite,
      );
  }
}

function denyDelegated(tool: TriggerUserAuthTool, args: PublishTurnIdentityArgs, user: DelegatedCliIdentity): ToolIdentityOutcome {
  const reasons = {
    target_validation_unavailable: 'Target user or group membership verification is unavailable. Restore verification before retrying.',
    target_access_denied: 'The target bot does not allow this requester to talk in the destination context.',
    target_identity_unresolved: 'The target bot could not resolve the requester in its own application.',
    target_chat_membership_required: 'The requester is outside the internal dispatch chat. Its membership rule blocked this task before credential issuance. Report to the original topic; another login will not change membership.',
    task_turn_isolation_required: 'This task requires a thread session with proven per-turn identity isolation.',
    delegation_inactive: 'This workflow handoff is no longer active (its run attempt ended or the handoff was withdrawn).',
    passed_on_unsupported: 'This workflow identity was passed on by another bot; it can only be used in a session that re-checks it on every call.',
  } satisfies Record<NonNullable<DelegatedCliIdentity['denialReason']>, string>;
  const reason = user.denialReason ? reasons[user.denialReason] : 'The source must ask the original human to authorize.';
  try {
    if (!writePublicationIdentity(args, tool, {
      tool, mode: 'denied', ...(args.turnId ? { turnId: args.turnId } : {}),
      ...(user.targetOpenId ? { openId: user.targetOpenId } : {}),
      message: `botmux: delegated ${tool} execution refused for the requesting user. `
        + `Report this blocker with botmux report --dispatch-root ${user.dispatchRoot}; `
        + reason + ' Do not ask a bot to log in or use another identity.',
    })) return { tool, state: 'off' };
  } catch {
    clearSessionIdentity(args.sessionDataDir, args.sessionId, tool, args.turnId, args.storageModel);
  }
  return { tool, state: 'needs-authorization' };
}

async function publishDelegated(tool: TriggerUserAuthTool, args: PublishTurnIdentityArgs, user: DelegatedCliIdentity, credentialSource: TriggerUserAuthCredentialSource, policy: IdentityPolicy, authorization?: PlatformPublicationAuthorization): Promise<ToolIdentityOutcome> {
  // The selector exposes `permitted`, but publication must enforce the grant
  // itself too: this is the last boundary before a credential is materialized.
  // A denied validation, inactive handoff, missing target principal or excluded
  // tool is never allowed to reach either platform or local credential stores.
  if (user.denialReason || !user.targetOpenId || !user.tools.includes(tool)) {
    return denyDelegated(tool, args, user);
  }
  const { sessionDataDir, sessionId, locale, turnId, storageModel } = args;
  const targetOpenId = user.targetOpenId;
  const previousBody = readSessionIdentityBodyForInvalidation(sessionDataDir, sessionId, tool, turnId, storageModel);
  const retireSuperseded = (): ToolIdentityOutcome => {
    clearSessionIdentityIfUnchanged(sessionDataDir, sessionId, tool, turnId, storageModel, previousBody);
    return { tool, state: 'off' };
  };
  const source = credentialSource;
  const strictFenceBlocked = (): boolean => {
    if (!isByteCloudTool(tool)) return false;
    try { return bytecloudExportBlocked(sessionDataDir, sessionId); } catch { return true; }
  };
  const remember = (retrySource: RetryableRefusalSource, kind: RetryableRefusalKind, consent?: boolean) => {
    if (!turnId || storageModel !== 'proven') return;
    rememberTransientRefusal({
      source: retrySource,
      botConfig: args.botConfig,
      sessionSandbox: args.sessionSandbox ?? args.botConfig.sandbox,
      tool,
      publishedTool: tool,
      sessionDataDir,
      sessionId,
      turnId,
      principalOpenId: targetOpenId,
      credentialOpenId: user.credentialOpenId,
      unionId: user.unionId,
      credentialSource: source,
      delegated: user,
      policy,
      locale,
      privateChat: args.privateChat === true,
      ...(args.validateBeforeWrite ? { validateBeforeWrite: args.validateBeforeWrite } : {}),
      ...(authorization ? { authorization } : {}),
      kind,
      ...(consent !== undefined ? { consent } : {}),
    });
  };
  if (strictFenceBlocked()) return retireSuperseded();
  let identity: CliIdentity | null = null;
  let platformRefusal: Exclude<PlatformIdentityResolution, { state: 'granted' }> | undefined;
  let platformGrant: Extract<PlatformIdentityResolution, { state: 'granted' }> | undefined;
  // Platform first, keyed by the union_id in the verified dispatch record. The
  // issuer-scoped credentialOpenId means nothing to this bot's app, and
  // re-deriving the union_id from targetOpenId would hang the grant on a
  // contact lookup that need not be reachable. On a bound host a non-grant is
  // final and local stores are never read; an unbound `auto` host still
  // honours an already-provisioned local HOME below.
  if (source !== 'local') {
    const platform = await resolvePlatformIdentity({
      botConfig: args.botConfig, tool, unionId: user.unionId,
      sessionId, ...(turnId ? { turnId } : {}),
    });
    if (strictFenceBlocked()) return retireSuperseded();
    if (platform.state === 'granted') {
      identity = platform.identity;
      platformGrant = platform;
    } else {
      platformRefusal = platform;
    }
  }
  const platformAuthoritative = !!platformRefusal
    && (source === 'platform' || platformRefusal.state !== 'unbound');
  let localMint = false;
  if (!identity && !platformAuthoritative && source !== 'platform') {
    try {
      identity = await resolveIdentityFor(
        tool, args.botConfig, args.sessionSandbox ?? args.botConfig.sandbox,
        sessionDataDir, sessionId, user.credentialOpenId,
      );
      localMint = !!identity;
    } catch (error) {
      logger.warn(`[trigger-user-auth] delegated local ${tool} provider unavailable for session ${sessionId}: ${
        error instanceof Error ? error.message : String(error)}`);
      if (!platformAuthoritative) {
        if (!user.targetOpenId) return denyDelegated(tool, args, user);
        if (!publicationCanWrite(args)) return { tool, state: 'off' };
        const outcome = refuseLocalProviderUnavailable(
          tool, args.botConfig, sessionDataDir, sessionId, user.targetOpenId,
          locale, turnId, storageModel,
        );
        recordPublicationWrite(args, tool);
        return outcome;
      }
    }
  }
  if (!identity) {
    if (platformRefusal && platformAuthoritative) {
      const retryable = (platformRefusal.state === 'unavailable'
          || (platformRefusal.state === 'not_authorized' && !isUnattendedIdentityTurnId(turnId)))
        && !!turnId && storageModel === 'proven';
      if (!publicationCanWrite(args)) return { tool, state: 'off' };
      const outcome = refuseViaPlatform(
        tool, args.botConfig, sessionDataDir, sessionId, targetOpenId,
        locale, turnId, storageModel, platformRefusal, retryable,
      );
      recordPublicationWrite(args, tool);
      if (retryable) {
        remember('platform',
          platformRefusal.state === 'not_authorized' ? 'not_authorized' : 'unavailable',
          platformRefusal.state === 'not_authorized' ? platformRefusal.consent : undefined);
      }
      return outcome;
    }
    const outcome = denyDelegated(tool, args, user);
    remember('local', 'not_authorized');
    return outcome;
  }
  let taskHolds = true;
  if (user.taskAuthorized) {
    try {
      taskHolds = await user.taskAuthorized();
    } catch {
      // Transient validation unavailability fails closed at publication; the
      // renewal sweep treats the same throw as retryable rather than dropping.
      taskHolds = false;
    }
  }
  if (!taskHolds) return denyDelegated(tool, args, user);
  if (!publicationValid(args.validateBeforeWrite) || strictFenceBlocked()) return retireSuperseded();
  const stamped = withMeegoStore({
    ...identity,
    ...(turnId ? { turnId } : {}),
    openId: targetOpenId,
  }, policy, args.botConfig);
  if (platformGrant && turnId && storageModel === 'proven') {
    if (!publicationCanWrite(args)) return { tool, state: 'off' };
    writeProvenPlatformIdentity({
      sessionDataDir, sessionId, botConfig: args.botConfig, turnId,
      senderOpenId: targetOpenId, validateBeforeWrite: args.validateBeforeWrite,
      ...(authorization ? { authorization } : {}),
    }, stamped, platformGrant);
    recordPublicationWrite(args, tool);
  } else {
    if (!writePublicationIdentity(args, tool, stamped)) return { tool, state: 'off' };
  }
  if (turnId && storageModel === 'proven') {
    rememberCodebaseCompanionRefusal({
      botConfig: args.botConfig,
      sessionSandbox: args.sessionSandbox ?? args.botConfig.sandbox,
      tool,
      principalOpenId: targetOpenId,
      credentialOpenId: user.credentialOpenId,
      unionId: user.unionId,
      credentialSource: platformGrant ? 'platform' : 'local',
      delegated: user,
      policy,
      sessionDataDir,
      sessionId,
      locale,
      privateChat: args.privateChat === true,
      turnId,
      ...(args.validateBeforeWrite ? { validateBeforeWrite: args.validateBeforeWrite } : {}),
      ...(authorization ? { authorization } : {}),
    }, stamped);
  }
  if (localMint && turnId && storageModel === 'proven'
    && (stamped.tool === 'bytedcli' || stamped.tool === 'larkdev') && !('mode' in stamped)) {
    trackBytedcliIdentityRenewal({
      sessionDataDir, sessionId,
      credentialOpenId: user.credentialOpenId, identity: { ...stamped, turnId },
      taskAuthorized: user.taskAuthorized,
      validateBeforeWrite: args.validateBeforeWrite,
    });
  }
  return { tool, state: 'user' };
}

/** The turn's Meego store for a bot whose ByteCloud is native: a bytedcli
 *  identity that carries no ByteCloud credential. */
async function publishMeegoOnly(
  args: PublishTurnIdentityArgs,
  principal: { openId: string } | null,
  policy: IdentityPolicy,
): Promise<ToolIdentityOutcome> {
  const { locale, turnId } = args;
  const delegated = args.delegatedIdentity;
  const openId = delegated ? delegated.targetOpenId : principal?.openId;
  if (delegated && (delegated.denialReason || !openId || !delegated.tools.includes('bytedcli'))) {
    return denyDelegated('bytedcli', args, delegated);
  }
  if (!openId) {
    // Only Meego is the person's here: the refusal must not mention ByteCloud.
    if (!writePublicationIdentity(args, 'bytedcli', {
      tool: 'bytedcli', mode: 'denied', ...(turnId ? { turnId } : {}),
      message: `${t('trigger_user_auth.meego_no_sender', undefined, locale)}\n${reasonTag('no_sender')}`,
    })) return { tool: 'bytedcli', state: 'off' };
    return { tool: 'bytedcli', state: 'needs-authorization' };
  }
  if (!publicationValid(args.validateBeforeWrite)) return { tool: 'bytedcli', state: 'off' };
  if (!writePublicationIdentity(args, 'bytedcli', withMeegoStore({
    tool: 'bytedcli', cloudJwt: '', meegoOnly: true, ...(turnId ? { turnId } : {}), openId,
  }, policy, args.botConfig))) return { tool: 'bytedcli', state: 'off' };
  return { tool: 'bytedcli', state: 'user' };
}

async function publishOne(
  tool: TriggerUserAuthTool,
  botConfig: BotConfig,
  sessionSandbox: BotConfig['sandbox'],
  sessionDataDir: string,
  sessionId: string,
  senderOpenId: string | undefined,
  locale: Locale | undefined,
  turnId: string | undefined,
  storageModel: IdentityStorageModel,
  source: TriggerUserAuthCredentialSource,
  unionId: string | undefined,
  linkAllowed: boolean,
  policy: IdentityPolicy,
  validateBeforeWrite: (() => boolean) | undefined,
  recordWrite?: () => void,
  canWrite?: () => boolean,
  authorization?: PlatformPublicationAuthorization,
): Promise<ToolIdentityOutcome> {
  const withheld = async () =>
    withholdIdentity(tool, botConfig, sessionDataDir, sessionId, senderOpenId, locale, turnId, storageModel, linkAllowed, recordWrite, canWrite);
  const previousBody = readSessionIdentityBodyForInvalidation(sessionDataDir, sessionId, tool, turnId, storageModel);
  const retireSuperseded = (): ToolIdentityOutcome => {
    clearSessionIdentityIfUnchanged(sessionDataDir, sessionId, tool, turnId, storageModel, previousBody);
    return { tool, state: 'off' };
  };
  const strictFenceBlocked = (): boolean => {
    if (!isByteCloudTool(tool)) return false;
    try { return bytecloudExportBlocked(sessionDataDir, sessionId); } catch { return true; }
  };

  // No human sender (scheduled run, hook, meeting event, bot-to-bot handoff):
  // there is no "trigger user" to act as. Withhold — never reach for the session
  // creator's or the owner's credentials to fill the gap.
  if (!senderOpenId) return await withheld();
  if (strictFenceBlocked()) return retireSuperseded();

  const remember = (retrySource: RetryableRefusalSource, kind: RetryableRefusalKind, consent?: boolean) => {
    if (!turnId || storageModel !== 'proven') return;
    rememberTransientRefusal({
      source: retrySource,
      botConfig, sessionSandbox, tool, publishedTool: tool,
      sessionDataDir, sessionId, turnId,
      principalOpenId: senderOpenId, credentialOpenId: senderOpenId,
      ...(unionId ? { unionId } : {}),
      credentialSource: source,
      policy,
      locale, privateChat: linkAllowed,
      ...(validateBeforeWrite ? { validateBeforeWrite } : {}),
      ...(authorization ? { authorization } : {}),
      kind,
      ...(consent !== undefined ? { consent } : {}),
    });
  };

  const publish = (identity: CliIdentity, localMint = false, platformGrant?: ProvenPlatformGrant): ToolIdentityOutcome => {
    if (canWrite?.() === false) return { tool, state: 'off' };
    if (!publicationValid(validateBeforeWrite) || strictFenceBlocked()) return retireSuperseded();
    const stamped = withMeegoStore({ ...identity, ...(turnId ? { turnId } : {}), openId: senderOpenId }, policy, botConfig);
    if (platformGrant && turnId && storageModel === 'proven') {
      writeProvenPlatformIdentity({
        sessionDataDir, sessionId, botConfig, turnId, senderOpenId, validateBeforeWrite,
        ...(authorization ? { authorization } : {}),
      }, stamped, platformGrant);
    } else {
      writeSessionIdentity(sessionDataDir, sessionId, stamped, storageModel);
    }
    recordWrite?.();
    if (turnId && storageModel === 'proven') {
      rememberCodebaseCompanionRefusal({
        botConfig, sessionSandbox, tool,
        principalOpenId: senderOpenId, credentialOpenId: senderOpenId,
        ...(unionId ? { unionId } : {}),
        credentialSource: platformGrant ? 'platform' : 'local',
        policy,
        sessionDataDir, sessionId, locale, privateChat: linkAllowed, turnId,
        ...(validateBeforeWrite ? { validateBeforeWrite } : {}),
        ...(authorization ? { authorization } : {}),
      }, stamped);
    }
    if (localMint && turnId && storageModel === 'proven'
      && (stamped.tool === 'bytedcli' || stamped.tool === 'larkdev') && !('mode' in stamped)) {
      trackBytedcliIdentityRenewal({
        sessionDataDir, sessionId, credentialOpenId: senderOpenId, identity: { ...stamped, turnId }, validateBeforeWrite,
      });
    }
    return { tool, state: 'user' };
  };

  // Credential source matrix (docs/lark-tool-identity.md, 凭据来源) — the facts
  // are gathered here, the decision is resolveIdentity's:
  //   local            → this machine's per-person HOME only.
  //   auto, unbound    → same as local, including auto-starting a local login.
  //   auto, bound      → platform grant or refusal.
  //   platform         → platform grant or refusal; local is never consulted.
  let platform: PlatformIdentityResolution | undefined;
  if (source !== 'local') {
    platform = await resolvePlatformIdentity({
      botConfig, tool, ...(unionId ? { unionId } : { openId: senderOpenId }), sessionId,
      ...(turnId ? { turnId } : {}),
    });
    if (strictFenceBlocked()) return retireSuperseded();
    if (platform.state === 'granted') return publish(platform.identity, false, platform);
  }
  const platformBound = !!platform && platform.state !== 'unbound';
  if (source === 'platform' || (source === 'auto' && platformBound)) {
    const refusal = platform as Exclude<PlatformIdentityResolution, { state: 'granted' }>;
    // Proven model only: the wrapper asks the daemon on every invocation, so
    // a refusal that can change during the turn (the platform was down, or
    // the person has not authorized yet) can be re-asked there (see
    // retryTransientTurnIdentity).
    const retryable = (refusal.state === 'unavailable'
        || (refusal.state === 'not_authorized' && !isUnattendedIdentityTurnId(turnId)))
      && !!turnId && storageModel === 'proven';
    if (canWrite?.() === false) return { tool, state: 'off' };
    const outcome = refuseViaPlatform(tool, botConfig, sessionDataDir, sessionId, senderOpenId, locale, turnId, storageModel, refusal, retryable);
    recordWrite?.();
    if (retryable) {
      remember('platform',
        refusal.state === 'not_authorized' ? 'not_authorized' : 'unavailable',
        refusal.state === 'not_authorized' ? refusal.consent : undefined);
    }
    return outcome;
  }

  let local: CliIdentity | null;
  try {
    local = await resolveIdentityFor(tool, botConfig, sessionSandbox, sessionDataDir, sessionId, senderOpenId);
  } catch (error) {
    logger.warn(`[trigger-user-auth] local ${tool} credential provider unavailable for session ${sessionId}: ${
      error instanceof Error ? error.message : String(error)}`);
    if (strictFenceBlocked()) return retireSuperseded();
    if (canWrite?.() === false) return { tool, state: 'off' };
    const outcome = refuseLocalProviderUnavailable(
      tool, botConfig, sessionDataDir, sessionId, senderOpenId, locale, turnId, storageModel,
    );
    recordWrite?.();
    remember('local', 'unavailable');
    return outcome;
  }
  if (strictFenceBlocked()) return retireSuperseded();
  if (local) return publish(local, true);
  const outcome = await withheld();
  remember('local', 'not_authorized');
  return outcome;
}

interface PlatformGrantContext {
  sessionDataDir: string;
  sessionId: string;
  turnId: string;
  botConfig: BotConfig;
  /** Credential principal (fixed user / delegated target / sender). */
  senderOpenId: string;
  validateBeforeWrite?: () => boolean;
  /** Frozen admission facts; caller identity can differ from senderOpenId. */
  authorization?: PlatformPublicationAuthorization;
}

interface RegionalGrantAttempt {
  count: number;
  retryAfter: number;
  inFlight?: Promise<void>;
}

type PlatformGrantAuthority = Pick<Extract<PlatformIdentityResolution, { state: 'granted' }>, 'unionId' | 'bindingKey'>;
type ProvenPlatformGrant = PlatformGrantAuthority & { expiresAt: number };

type PlatformBytedcliCredential = BytedcliIdentityRegion | 'codebase';
const PLATFORM_BYTEDCLI_CREDENTIALS = ['default', 'codebase', 'cn', ...BYTEDCLI_OVERSEAS_REGIONS] as const;
type PlatformGrantFailure = 'unavailable' | 'not_authorized' | 'consent_missing' | 'denied'
  | 'regional_authorization_required' | 'codebase_authorization_required';

interface PlatformGrantRenewal {
  retryAfter: number;
  inFlight?: Promise<void>;
  inFlightForced?: boolean;
  failure?: PlatformGrantFailure;
}

interface PlatformBytedcliPublication extends PlatformGrantContext, PlatformGrantAuthority {
  identity: BytedCliIdentity;
  snapshot: ProvenIdentitySnapshot;
  authEpoch: number;
  /** Union-id revocation epoch captured with the publication. */
  unionIdEpoch?: number;
  /** The platform's deadline for each credential. Renewing one slot must not
   *  extend any other slot merely because their responses shared a grant. */
  grantExpiries: Map<PlatformBytedcliCredential, number>;
  attempts: Map<BytedcliOverseasRegion, RegionalGrantAttempt>;
  renewals: Map<PlatformBytedcliCredential, PlatformGrantRenewal>;
  baseGrantInFlight?: Promise<PlatformIdentityResolution>;
}

// Once a publication is superseded, revoked or collected, its retry state
// follows it out of the proven store. Never retain a second cache of a turn's JWTs.
const platformBytedcliPublications = new WeakMap<ProvenIdentitySnapshot, PlatformBytedcliPublication>();
const PLATFORM_GRANT_RETRY_INTERVAL_MS = 10_000;
const REGIONAL_GRANT_MAX_ATTEMPTS = 2;

function writeProvenPlatformIdentity(
  context: PlatformGrantContext,
  identity: CliIdentity,
  grant: ProvenPlatformGrant,
): void {
  const { sessionDataDir, sessionId, turnId, senderOpenId } = context;
  if (identity.tool === 'lark-cli' && !('mode' in identity) && !isUnattendedIdentityTurnId(turnId)) {
    writeProvenPlatformLarkIdentity(context, identity, grant);
    return;
  }
  if (identity.tool === 'larkdev' && !('mode' in identity) && !isUnattendedIdentityTurnId(turnId)) {
    writeProvenPlatformLarkdevIdentity(context, identity, grant);
    return;
  }
  if (identity.tool !== 'bytedcli' || 'mode' in identity
    || isUnattendedIdentityTurnId(turnId)) {
    writeSessionIdentity(sessionDataDir, sessionId, identity, 'proven');
    return;
  }
  const retryRegionalCloudJwts = identity.regionalCloudJwtSource === 'platform'
    && BYTEDCLI_OVERSEAS_REGIONS.some(region => !identity.regionalCloudJwts?.[region]);
  const shaped = publishedIdentityShape(sessionDataDir, sessionId, {
    ...identity, ...(retryRegionalCloudJwts ? { retryRegionalCloudJwts: true } : {}),
  });
  writeSessionIdentity(sessionDataDir, sessionId, shaped, 'proven');
  const snapshot = recallProvenIdentitySnapshot(sessionDataDir, sessionId, turnId, 'bytedcli')!;
  platformBytedcliPublications.set(snapshot, {
    ...context, snapshot, identity: shaped, unionId: grant.unionId, bindingKey: grant.bindingKey,
    authEpoch: readCliAuthEpoch(senderOpenId), unionIdEpoch: readCliAuthEpoch(grant.unionId),
    grantExpiries: new Map(PLATFORM_BYTEDCLI_CREDENTIALS.map(credential => [credential, grant.expiresAt] as const)),
    attempts: new Map(), renewals: new Map(),
  });
}

interface RefreshPlatformGrantArgs {
  sessionDataDir: string;
  sessionId: string;
  turnId: string;
  speakerOpenId?: string;
  currentPolicy: () => TriggerUserAuthConfig | undefined;
  /** Live bot config reader; when present it supersedes currentPolicy. */
  currentBotConfig?: () => BotConfig | undefined;
  executionStillCurrent: () => boolean;
  waitMs: number;
}

function publishedPlatformBytedcli({ sessionDataDir, sessionId, turnId }: Pick<RefreshPlatformGrantArgs, 'sessionDataDir' | 'sessionId' | 'turnId'>) {
  const snapshot = recallProvenIdentitySnapshot(sessionDataDir, sessionId, turnId, 'bytedcli');
  return snapshot && platformBytedcliPublications.get(snapshot);
}

function platformPublicationStillAllowed(entry: PlatformBytedcliPublication, args: RefreshPlatformGrantArgs): boolean {
  const live = livePlatformPublicationConfig(entry.botConfig, {
    currentPolicy: args.currentPolicy, currentBotConfig: args.currentBotConfig,
  });
  if (!live) return false;
  if (bytecloudExportBlocked(entry.sessionDataDir, entry.sessionId, live.triggerUserAuth)) return false;
  const { sessionDataDir, sessionId, turnId } = entry;
  if (recallProvenIdentitySnapshot(sessionDataDir, sessionId, turnId, 'bytedcli') !== entry.snapshot
    || readCliAuthEpoch(entry.senderOpenId) !== entry.authEpoch
    || (entry.unionIdEpoch !== undefined && readCliAuthEpoch(entry.unionId) !== entry.unionIdEpoch)
    || activePlatformCredentialBindingKey(platformBindingUrlForTransport(live.botConfig.larkTransport)) !== entry.bindingKey
    || getLarkToolDelegation(sessionDataDir, sessionId, turnId)
    || !publicationValid(entry.validateBeforeWrite) || !args.executionStillCurrent()) return false;
  return platformCredentialDecisionStillAllowed({
    tool: 'bytedcli',
    ...(entry.authorization ? { authorization: entry.authorization } : {}),
    credentialOpenId: entry.senderOpenId,
    credentialUnionId: entry.unionId,
    botConfig: entry.botConfig,
    currentPolicy: args.currentPolicy,
    ...(args.currentBotConfig ? { currentBotConfig: args.currentBotConfig } : {}),
    liveConfig: live,
    sessionDataDir, sessionId, turnId,
  });
}

function replacePlatformBytedcliPublication(
  entry: PlatformBytedcliPublication,
  identity: BytedCliIdentity,
  renewed?: { credential: PlatformBytedcliCredential; expiresAt: number },
): void {
  const { sessionDataDir, sessionId, turnId } = entry;
  writeSessionIdentity(sessionDataDir, sessionId, identity, 'proven');
  const replacement = recallProvenIdentitySnapshot(sessionDataDir, sessionId, turnId, 'bytedcli')!;
  platformBytedcliPublications.delete(entry.snapshot);
  entry.snapshot = replacement;
  entry.identity = identity;
  if (renewed) entry.grantExpiries.set(renewed.credential, renewed.expiresAt);
  platformBytedcliPublications.set(replacement, entry);
}

async function waitForPlatformGrant(attempt: Promise<void> | undefined, waitMs: number): Promise<void> {
  if (!attempt || waitMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([attempt, new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); })]);
  clearTimeout(timer);
}

function jwtExpiry(jwt: string | undefined): number | undefined {
  if (!jwt) return undefined;
  const exp = jwtClaims(jwt)?.exp;
  return typeof exp === 'number' && Number.isFinite(exp * 1_000) ? exp * 1_000 : undefined;
}

function platformBytedcliJwt(identity: BytedCliIdentity, credential: PlatformBytedcliCredential): string | undefined {
  return credential === 'default' ? identity.cloudJwt
    : credential === 'codebase' ? identity.codeJwt : identity.regionalCloudJwts?.[credential];
}

/** A credential is bounded by both its own JWT and the grant that delivered it.
 *  An absent optional credential has nothing to expire; a present JWT without
 *  `exp` remains bounded by the grant instead of becoming valid forever. */
function platformBytedcliCredentialExpiry(
  entry: PlatformBytedcliPublication, credential: PlatformBytedcliCredential,
): number | undefined {
  const jwt = platformBytedcliJwt(entry.identity, credential);
  if (!jwt) return undefined;
  return Math.min(jwtExpiry(jwt) ?? Number.POSITIVE_INFINITY, entry.grantExpiries.get(credential) ?? 0);
}

/** Bits receives both credentials, so one can expire while the other renews. */
export function hasExpiredPlatformBitscliCredential(args: Pick<RefreshPlatformGrantArgs, 'sessionDataDir' | 'sessionId' | 'turnId'>): boolean {
  const entry = publishedPlatformBytedcli(args);
  if (!entry) return false;
  const now = Date.now();
  return (['default', 'codebase'] as const).some(credential => {
    const expiresAt = platformBytedcliCredentialExpiry(entry, credential);
    return expiresAt !== undefined && expiresAt <= now;
  });
}

function requestBytedcliRenewalGrant(entry: PlatformBytedcliPublication, region: BytedcliGrantRegion | undefined, force: boolean) {
  const request = () => resolvePlatformIdentity({
    botConfig: entry.botConfig, tool: 'bytedcli', unionId: entry.unionId,
    sessionId: entry.sessionId, turnId: entry.turnId, cloudJwtRegions: region ? [region] : [],
  });
  // The default and Codebase JWTs come from the same grant. An explicit
  // post-authorization re-ask must be allowed to bypass an older ordinary one.
  if (region || force) return request();
  if (!entry.baseGrantInFlight) {
    entry.baseGrantInFlight = request().finally(() => { entry.baseGrantInFlight = undefined; });
  }
  return entry.baseGrantInFlight;
}

/** Renew the credential this invocation uses, preserving concurrent writes
 * to other credentials in the same turn. CN can share the default ticket. */
export async function refreshExpiredPlatformBytedcli(
  args: RefreshPlatformGrantArgs & { credential?: PlatformBytedcliCredential; force?: boolean },
): Promise<'untracked' | 'ready' | 'superseded' | PlatformGrantFailure> {
  const entry = publishedPlatformBytedcli(args);
  if (!entry) return 'untracked';
  let credential = args.credential ?? 'default';
  if (credential !== 'default' && credential !== 'codebase' && !entry.identity.regionalCloudJwts?.[credential]) {
    if (credential !== 'cn' || !entry.identity.cloudJwt || jwtClaims(entry.identity.cloudJwt)?.region !== 'cn') return 'untracked';
    credential = 'default';
  }
  const stillAllowed = () => args.speakerOpenId === platformPublicationCaller(entry.authorization, entry.senderOpenId)
    && platformPublicationStillAllowed(entry, args);
  if (!publicationValid(stillAllowed)) return 'superseded';
  const jwt = platformBytedcliJwt(entry.identity, credential);
  const expiresAt = platformBytedcliCredentialExpiry(entry, credential);
  if (expiresAt === undefined || expiresAt > Date.now()) return 'ready';

  const originalRegion = jwt ? jwtClaims(jwt)?.region : undefined;
  let attempt = entry.renewals.get(credential);
  if (!attempt) {
    attempt = { retryAfter: 0 };
    entry.renewals.set(credential, attempt);
  }
  const active = attempt;
  const regional = credential === 'default' || credential === 'codebase' ? undefined : credential;
  const waitDeadline = Date.now() + args.waitMs;
  let startedAttempt = false;
  while (true) {
    const waitMs = waitDeadline - Date.now();
    if (!active.inFlight && waitMs > 0 && ((args.force && !startedAttempt) || Date.now() >= active.retryAfter)) {
      startedAttempt = true;
      active.failure = undefined;
      active.inFlightForced = args.force === true;
      active.inFlight = (async () => {
        const grant = await requestBytedcliRenewalGrant(entry, regional, args.force === true);
        if (!stillAllowed()) return;
        if (grant.state === 'not_authorized') {
          // The existing interactive auth check only verifies the default JWT.
          // A valid default must not turn a different credential's denial into ready.
          active.failure = regional ? 'regional_authorization_required'
            : credential === 'codebase' ? 'codebase_authorization_required'
              : grant.consent ? 'consent_missing' : 'not_authorized';
          return;
        }
        if (grant.state !== 'granted') {
          active.failure = grant.state === 'denied' ? grant.state : 'unavailable';
          return;
        }
        if (grant.bindingKey !== entry.bindingKey || grant.identity.tool !== 'bytedcli') return;
        const nextJwt = platformBytedcliJwt(grant.identity, credential);
        const regionState = regional && grant.identity.regionalCloudJwtStates?.[regional];
        if (!nextJwt && (regionState === 'not_authorized' || regionState === 'reauth_required')) {
          active.failure = 'regional_authorization_required';
          return;
        }
        if (!nextJwt || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(nextJwt)
          || (typeof originalRegion === 'string' && jwtClaims(nextJwt)?.region !== originalRegion)) return;
        const nextExpiry = Math.min(jwtExpiry(nextJwt) ?? Number.POSITIVE_INFINITY, grant.expiresAt);
        const now = Date.now();
        if (nextExpiry <= Math.max(now, expiresAt)) return;
        const identity = entry.identity;
        replacePlatformBytedcliPublication(entry, regional ? {
          ...identity,
          regionalCloudJwts: { ...identity.regionalCloudJwts, [regional]: nextJwt },
          regionalCloudJwtStates: { ...identity.regionalCloudJwtStates, [regional]: 'minted' },
        } : credential === 'codebase' ? { ...identity, codeJwt: nextJwt } : { ...identity, cloudJwt: nextJwt },
        { credential, expiresAt: grant.expiresAt });
      })().catch(() => {
        logger.warn(`[trigger-user-auth] could not renew the turn's ${credential} JWT`);
      }).finally(() => {
        active.retryAfter = Date.now() + PLATFORM_GRANT_RETRY_INTERVAL_MS;
        active.inFlight = undefined;
      });
    }
    const joinedAttempt = active.inFlight;
    const joinedForced = joinedAttempt ? active.inFlightForced : false;
    await waitForPlatformGrant(joinedAttempt, waitMs);
    if (!publicationValid(stillAllowed)) return 'superseded';
    const updatedExpiry = platformBytedcliCredentialExpiry(entry, credential);
    if (updatedExpiry !== undefined && updatedExpiry > Date.now()) return 'ready';
    // A ready-authorized caller that joined an older ordinary attempt gets one
    // forced attempt of its own after that stale refusal. Callers that joined
    // an already-forced attempt share its result instead of forcing in series.
    if (args.force && !startedAttempt && joinedAttempt && !joinedForced
      && !active.inFlight && waitDeadline - Date.now() > 0) continue;
    return active.failure ?? 'unavailable';
  }
}

/** Refresh one missing partition for the already-proven speaker. Concurrent
 * calls for a partition share a grant. Distinct partitions merge into the
 * same publication without replacing any of the original credentials. */
export async function retryMissingRegionalGrant(args: RefreshPlatformGrantArgs & { region: BytedcliOverseasRegion }): Promise<void> {
  const { sessionId, turnId, region } = args;
  const entry = publishedPlatformBytedcli(args);
  const expectedCaller = entry && platformPublicationCaller(entry.authorization, entry.senderOpenId);
  if (!entry || !entry.identity.retryRegionalCloudJwts || entry.identity.regionalCloudJwts?.[region]
    || (args.speakerOpenId !== undefined && args.speakerOpenId !== expectedCaller)) return;
  const state = entry.identity.regionalCloudJwtStates?.[region];
  if (state === 'not_authorized' || state === 'reauth_required' || state === 'retry_exhausted') return;

  const stillAllowed = () => platformPublicationStillAllowed(entry, args);
  if (!publicationValid(stillAllowed)) return;
  let attempt = entry.attempts.get(region);
  if (!attempt) {
    attempt = { count: 0, retryAfter: 0 };
    entry.attempts.set(region, attempt);
  }
  const active = attempt;
  const commit = (
    identity: BytedCliIdentity,
    renewed?: { credential: PlatformBytedcliCredential; expiresAt: number },
  ) => replacePlatformBytedcliPublication(entry, identity, renewed);
  const commitExhausted = () => {
    if (active.count < REGIONAL_GRANT_MAX_ATTEMPTS || entry.identity.regionalCloudJwts?.[region]) return;
    const state = entry.identity.regionalCloudJwtStates?.[region];
    if (state === 'retry_exhausted' || state === 'not_authorized' || state === 'reauth_required') return;
    if (!publicationValid(stillAllowed)) return;
    // The retry flag is shared by all regions. Keep it for their remaining
    // attempts and mark only this exhausted region terminal. This local cleanup
    // is retryable: a policy change may have suppressed the request's finally.
    try {
      commit({
        ...entry.identity,
        regionalCloudJwtStates: { ...entry.identity.regionalCloudJwtStates, [region]: 'retry_exhausted' },
      });
    } catch { /* keep the old identity; a later capped call can retry this cleanup */ }
  };
  if (!active.inFlight) {
    if (active.count >= REGIONAL_GRANT_MAX_ATTEMPTS) {
      commitExhausted();
      return;
    }
    if (Date.now() < active.retryAfter) return;
    active.count++;
    active.inFlight = (async () => {
      const grant = await resolvePlatformIdentity({
        botConfig: entry.botConfig, tool: 'bytedcli', unionId: entry.unionId,
        sessionId, turnId, cloudJwtRegions: [region],
      });
      if (grant.state !== 'granted' || grant.bindingKey !== entry.bindingKey || grant.identity.tool !== 'bytedcli' || !stillAllowed()) return;
      const jwt = grant.identity.regionalCloudJwts?.[region];
      const reportedState = grant.identity.regionalCloudJwtStates?.[region];
      const nextState = jwt ? 'minted'
        : reportedState === 'not_authorized' || reportedState === 'reauth_required' ? reportedState
          : active.count >= REGIONAL_GRANT_MAX_ATTEMPTS ? 'retry_exhausted'
            : reportedState === 'minted' ? 'failed' : reportedState;
      if (!jwt && !nextState) return;
      // Read the latest identity at commit: another partition may have
      // finished while this request was in flight.
      const merged: BytedCliIdentity = {
        ...entry.identity,
        ...(jwt ? { regionalCloudJwts: { ...entry.identity.regionalCloudJwts, [region]: jwt } } : {}),
        regionalCloudJwtStates: { ...entry.identity.regionalCloudJwtStates, [region]: nextState },
      };
      commit(merged, jwt ? { credential: region, expiresAt: grant.expiresAt } : undefined);
    })().catch(() => {
      logger.warn(`[trigger-user-auth] bytedcli regional grant retry failed for partition ${region}`);
    }).finally(() => {
      commitExhausted();
      active.retryAfter = Date.now() + PLATFORM_GRANT_RETRY_INTERVAL_MS;
      active.inFlight = undefined;
    });
  }
  await waitForPlatformGrant(active.inFlight, args.waitMs);
}

/** Gives a bytedcli identity the person's Meego store, only while Meego is a
 *  switched-on capability: with it off no store is created for the bot. */
function withMeegoStore<T extends CliIdentity>(identity: T, policy: IdentityPolicy, botConfig: BotConfig): T {
  return identity.tool === 'bytedcli' && !('mode' in identity) && policy.capabilities.has('meego')
    ? { ...identity, ...meegoStoreShape(identity.openId, botConfig.larkAppId) }
    : identity;
}

// ─── Transient platform refusals: give the turn's next call another chance ───
//
// A grant is fetched once when the turn is prepared. If the platform could not
// be reached at that moment, the refusal published for the turn used to stand
// for the whole turn, so one network blip spoiled every bytedcli / lark-cli
// call the turn made. For the proven model (the wrapper asks the daemon for
// each invocation) the daemon instead re-asks the platform when the wrapper
// next fetches that refusal — rate-limited, and only while the refusal it
// published is still what is in force (compare-and-set right before writing,
// so a newer publication or a revocation is never overwritten).
//
// Two refusals qualify, each on its own pace:
//  - `unavailable` (the platform could not be reached): first re-ask right
//    away, then at most once per TRANSIENT_REFUSAL_RETRY_INTERVAL_MS;
//  - `not_authorized` (incl. missing consent): the person can authorize on the
//    platform page while the turn runs, and the refusal tells them to then just
//    retry. Without a re-ask that retry could never succeed in the same turn:
//    the turn kept the refusal it began with, and a reply mid-turn is steered
//    into the running turn by Codex, so no new turn picks the grant up
//    (deepcoldy/botmux#3312). Re-asked at most once per
//    NOT_AUTHORIZED_RETRY_INTERVAL_MS, counted from the refusal itself.
// The other answers about the person (not a teammate, forbidden) are final for
// the turn.

/** Minimum spacing between re-asks for one turn/tool. The FIRST re-ask is not
 *  spaced: preparing the turn already waited out a full grant budget, and the
 *  agent's first tool call is usually the only one before it gives up. */
export const TRANSIENT_REFUSAL_RETRY_INTERVAL_MS = 10_000;
/** Longest a wrapper's identity fetch waits on a re-ask: long enough for the
 *  union_id lookup plus a whole grant, and inside the wrapper's own timeout
 *  (`GRANT_ROUTE_CLIENT_TIMEOUT_MS`). Past this the current refusal is served
 *  and the attempt finishes in the background for the next call. */
export const TRANSIENT_REFUSAL_WAIT_CAP_MS = GRANT_WAIT_CAP_MS;
/** Re-asks per turn/tool; an agent stuck in a retry loop cannot hammer the platform. */
export const TRANSIENT_REFUSAL_MAX_RETRIES = 5;
/** Spacing between re-asks of a "not authorized yet" refusal. Authorizing takes
 *  a person a while, and every re-ask is a grant request the platform records,
 *  so this is slower than the outage pace and the first one waits too. */
export const NOT_AUTHORIZED_RETRY_INTERVAL_MS = 30_000;
/** Re-asks per turn/tool of a "not authorized yet" refusal: with the spacing
 *  above, about ten minutes of a turn that keeps calling the tool. */
export const NOT_AUTHORIZED_MAX_RETRIES = 20;
/** Forget an entry after this long even if its turn's material is still held. */
export const TRANSIENT_REFUSAL_TTL_MS = 2 * 60 * 60 * 1000;
const TRANSIENT_REFUSAL_MAX_ENTRIES = 1000;

type RetryableRefusalSource = 'platform' | 'local';
type RetryableRefusalKind = 'unavailable' | 'not_authorized';

/** Refusal reasons that {@link adoptLocalBytedcliAuthorization} may replace
 *  with the turn sender's freshly minted local ByteCloud identity. Policy,
 *  membership, unattended, and delegation denials are deliberately excluded. */
const LOCAL_ADOPTABLE_BYTEDCLI_REASONS = ['not_authorized', 'provider_unavailable'] as const;

function localCredentialSourceAllowed(
  policy: IdentityPolicy, tool: TriggerUserAuthTool, platformUrl?: string,
): boolean {
  const source = policy.credentialSources[capabilityOfTool(tool)];
  // `auto` falls back to a local login only when the EXECUTING bot's selected
  // platform is unbound. A different (primary) binding must not count for a
  // hosted bot pointed at another platform.
  return source === 'local' || (source === 'auto' && !platformAuthorizeUrl(platformUrl));
}

function stampedOpenIdOf(body: string | undefined): string | undefined {
  if (!body) return undefined;
  const prefix = 'BOTMUX_IDENTITY_OPEN_ID=';
  for (const line of body.split('\n')) {
    if (!line.startsWith(prefix)) continue;
    const quoted = line.slice(prefix.length);
    if (quoted.length < 2 || !quoted.startsWith("'") || !quoted.endsWith("'")) return undefined;
    return quoted.slice(1, -1).replaceAll("'\\''", "'");
  }
  return undefined;
}

/** Local multi-site bytedcli identities are `bytedcli-user`; legacy single-JWT
 *  snapshots were `user`. Both are adoptable results of the local provider. */
function isLocalBytedcliIdentity(body: string | undefined): boolean {
  return !!body
    && (body.includes("BOTMUX_IDENTITY_MODE='bytedcli-user'") || body.includes("BOTMUX_IDENTITY_MODE='user'"));
}

interface TransientRefusal {
  source: RetryableRefusalSource;
  botConfig: BotConfig;
  sessionSandbox?: BotConfig['sandbox'];
  /** Credential family re-resolved by the broker. Codebase companion uses bytedcli. */
  tool: TriggerUserAuthTool;
  /** Exact wrapper identity body guarded and eventually replaced. */
  publishedTool: IdentityTool;
  /** Frozen execution principal stamped into every denial and grant. */
  principalOpenId: string;
  /** Key of this person's machine-local credential store. Usually the same as
   *  principalOpenId; delegated cross-app turns deliberately keep them apart. */
  credentialOpenId: string;
  unionId?: string;
  /** Union id whose revocation epoch fences this refusal (explicit or from
   *  the person directory), kept separate from the request's unionId. */
  unionIdKey?: string;
  unionIdEpoch?: number;
  credentialSource: TriggerUserAuthCredentialSource;
  delegated?: DelegatedCliIdentity;
  authorization?: PlatformPublicationAuthorization;
  /** Admission policy frozen when the refusal was published. Retries re-ask
   *  the same source/principal and never re-read a live Dashboard edit. */
  policy: IdentityPolicy;
  /** Which refusal was published; decides the pace and what a re-ask may keep. */
  kind: RetryableRefusalKind;
  /** For `not_authorized`: whether it was the missing-consent variant. A re-ask
   *  that gets the other variant republishes, so the person reads the right step. */
  consent?: boolean;
  sessionDataDir: string;
  sessionId: string;
  locale: Locale | undefined;
  privateChat: boolean;
  turnId: string;
  /** The write fence of the publication that left this refusal; checked again
   *  right before a retry writes a granted credential. */
  validateBeforeWrite?: () => boolean;
  /** The refusal body this module published; the CAS token. */
  body: string;
  /** The person's local credential epoch when the refusal was published; a
   *  revocation (`/logout`, Dashboard revoke) bumps it and ends the re-asks. */
  authEpoch: number;
  createdAt: number;
  lastAttemptAt: number;
  retries: number;
  inFlight?: Promise<void>;
}

const transientRefusals = new Map<string, TransientRefusal>();

function refusalKindOf(
  platform: Extract<PlatformIdentityResolution, { state: 'unavailable' | 'not_authorized' }>,
): Pick<TransientRefusal, 'kind' | 'consent'> {
  return platform.state === 'not_authorized' ? { kind: 'not_authorized', consent: platform.consent } : { kind: 'unavailable' };
}

const retryIntervalOf = (entry: TransientRefusal) =>
  entry.kind === 'not_authorized' ? NOT_AUTHORIZED_RETRY_INTERVAL_MS : TRANSIENT_REFUSAL_RETRY_INTERVAL_MS;
const maxRetriesOf = (entry: TransientRefusal) =>
  entry.kind === 'not_authorized' ? NOT_AUTHORIZED_MAX_RETRIES : TRANSIENT_REFUSAL_MAX_RETRIES;

function transientKey(sessionDataDir: string, sessionId: string, turnId: string, tool: IdentityTool): string {
  return JSON.stringify([sessionDataDir, sessionId, turnId, tool]);
}

type TransientRefusalContext = Pick<TransientRefusal,
  | 'botConfig' | 'sessionSandbox' | 'tool' | 'principalOpenId' | 'credentialOpenId'
  | 'unionId' | 'credentialSource' | 'delegated' | 'policy' | 'sessionDataDir' | 'sessionId'
  | 'locale' | 'privateChat' | 'turnId' | 'validateBeforeWrite' | 'authorization'>;

function rememberTransientRefusal(entry: Omit<TransientRefusal, 'body' | 'authEpoch' | 'createdAt' | 'lastAttemptAt' | 'retries'>): void {
  const body = recallProvenIdentityContent(entry.sessionDataDir, entry.sessionId, entry.turnId, entry.publishedTool);
  if (!body) return; // the refusal did not land; nothing to compare against
  const now = Date.now();
  const key = transientKey(entry.sessionDataDir, entry.sessionId, entry.turnId, entry.publishedTool);
  const unionIdKey = entry.unionId
    ?? (entry.authorization?.decision?.mode === 'managed_user' ? entry.authorization.decision.user.unionId : undefined)
    ?? personOf(entry.credentialOpenId)?.unionId;
  transientRefusals.delete(key);
  transientRefusals.set(key, {
    ...entry,
    // Keep the admission snapshot rather than a mutable object whose app,
    // brand or policy could drift underneath an in-flight provider request.
    botConfig: { ...entry.botConfig },
    ...(entry.delegated
      ? { delegated: { ...entry.delegated, tools: [...entry.delegated.tools] } }
      : {}),
    ...(entry.authorization ? {
      authorization: {
        ...entry.authorization,
        ...(entry.authorization.decision ? { decision: structuredClone(entry.authorization.decision) } : {}),
        ...(entry.authorization.decisionRecord ? { decisionRecord: structuredClone(entry.authorization.decisionRecord) } : {}),
        ...(entry.authorization.delegated
          ? { delegated: { ...entry.authorization.delegated, tools: [...entry.authorization.delegated.tools] } }
          : {}),
      },
    } : {}),
    policy: {
      capabilities: new Set(entry.policy.capabilities),
      tools: new Set(entry.policy.tools),
      credentialSources: { ...entry.policy.credentialSources },
    },
    body, authEpoch: readCliAuthEpoch(entry.credentialOpenId),
    ...(unionIdKey ? { unionIdKey, unionIdEpoch: readCliAuthEpoch(unionIdKey) } : {}),
    // A platform outage is re-asked on the turn's first call; "not authorized yet"
    // and a local bytedcli outage start their cooldown from the refusal itself so
    // a fresh 30s local CLI timeout is not repeated immediately on the next second.
    createdAt: now,
    lastAttemptAt: (entry.kind === 'not_authorized' || entry.source === 'local') ? now : Number.NEGATIVE_INFINITY,
    retries: 0,
  });
  while (transientRefusals.size > TRANSIENT_REFUSAL_MAX_ENTRIES) {
    const oldest = transientRefusals.keys().next().value;
    if (oldest === undefined) break;
    transientRefusals.delete(oldest);
  }
}

/** A successful ByteCloud grant may temporarily lack its optional Codebase JWT.
 * Keep bytedcli usable, but let the companion wrapper re-resolve the SAME
 * credential source/principal at call time instead of remaining denied for the
 * rest of a long turn. */
function rememberCodebaseCompanionRefusal(
  context: TransientRefusalContext,
  identity: CliIdentity,
): void {
  if (context.tool !== 'bytedcli' || identity.tool !== 'bytedcli'
    || 'mode' in identity || identity.codeJwt) return;
  rememberTransientRefusal({
    ...context,
    source: context.credentialSource === 'local' ? 'local' : 'platform',
    publishedTool: CODEBASE_COMPANION_TOOL,
    kind: 'unavailable',
  });
}

/**
 * Called by the proven identity route before it serves a turn's identity. When
 * what is in force is a transient refusal this module published (platform outage,
 * platform "not authorized yet", or local `bytedcli` provider outage), ask the
 * credential source again and publish the answer if the refusal is still the
 * one in force. Each refusal keeps its own pace: a platform `unavailable`
 * refusal is re-asked right away and then at most once per
 * {@link TRANSIENT_REFUSAL_RETRY_INTERVAL_MS}; a local `bytedcli` `unavailable`
 * refusal waits {@link TRANSIENT_REFUSAL_RETRY_INTERVAL_MS} from the refusal
 * itself; a `not_authorized` refusal waits
 * {@link NOT_AUTHORIZED_RETRY_INTERVAL_MS} from the refusal itself. Concurrent
 * callers share one attempt; no caller waits longer than
 * {@link TRANSIENT_REFUSAL_WAIT_CAP_MS}. Never throws.
 *
 * The deprecated policy arguments remain source-compatible for older callers,
 * but are deliberately not consulted: source, principal and tool scope are
 * admission facts frozen for the turn. A Dashboard edit applies to later turns;
 * changing an in-flight turn's provider would violate the same invariant this
 * broker exists to enforce. The strict ByteCloud session fence still applies.
 */
export async function retryTransientTurnIdentity(args: {
  sessionDataDir: string;
  sessionId: string;
  turnId: string;
  tool: IdentityTool;
  /** @deprecated Admission policy is frozen in the broker entry. */
  botConfig?: BotConfig;
  /** @deprecated Admission policy is frozen in the broker entry. */
  currentPolicy?: () => TriggerUserAuthConfig | undefined;
  /** Re-ask now even if the refusal's pacing interval has not passed (the platform just said the person lacks nothing). */
  force?: boolean;
}): Promise<void> {
  const key = transientKey(args.sessionDataDir, args.sessionId, args.turnId, args.tool);
  const entry = transientRefusals.get(key);
  if (!entry) return;
  if (!entry.inFlight) {
    const now = Date.now();
    if (!stillInForce(entry)
      || now - entry.createdAt > TRANSIENT_REFUSAL_TTL_MS
      || entry.retries >= maxRetriesOf(entry)
      || strictSessionBlocked(entry)) {
      transientRefusals.delete(key);
      return;
    }
    if (!args.force && now - entry.lastAttemptAt < retryIntervalOf(entry)) return;
    entry.lastAttemptAt = now;
    entry.retries++;
    entry.inFlight = runTransientRetry(key, entry)
      .finally(() => { entry.inFlight = undefined; });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    entry.inFlight,
    new Promise<void>(resolve => { timer = setTimeout(resolve, TRANSIENT_REFUSAL_WAIT_CAP_MS); }),
  ]);
  clearTimeout(timer);
}

/** The refusal this entry published is still what the turn has, and the
 *  person has not revoked their credentials since. */
function stillInForce(entry: TransientRefusal): boolean {
  return recallProvenIdentityContent(entry.sessionDataDir, entry.sessionId, entry.turnId, entry.publishedTool) === entry.body
    && readCliAuthEpoch(entry.credentialOpenId) === entry.authEpoch
    && (entry.unionIdKey === undefined || entry.unionIdEpoch === undefined
      || readCliAuthEpoch(entry.unionIdKey) === entry.unionIdEpoch);
}

/** Strict ByteCloud sessions refuse credential exports permanently; a retry
 *  must not write an identity the wrapper would then be denied from reading. */
function strictSessionBlocked(entry: TransientRefusal): boolean {
  if (!isByteCloudTool(entry.tool)) return false;
  try { return bytecloudExportBlocked(entry.sessionDataDir, entry.sessionId); } catch { return true; }
}

function localBytedcliPolicy(
  live: (() => TriggerUserAuthConfig | undefined) | undefined,
  fallbackConfig: BotConfig,
): IdentityPolicy | undefined {
  let policy: TriggerUserAuthConfig | undefined;
  if (live) {
    try { policy = live(); } catch { return undefined; }
  } else {
    policy = fallbackConfig.triggerUserAuth;
  }
  const current = policyFromConfig(policy);
  const platformUrl = platformBindingUrlForTransport(fallbackConfig.larkTransport);
  return current.capabilities.has('bytecloud') && localCredentialSourceAllowed(current, 'bytedcli', platformUrl) ? current : undefined;
}

function denyDelegatedRetry(entry: TransientRefusal): void {
  if (!entry.delegated) return;
  denyDelegated(entry.tool, {
    botConfig: entry.botConfig,
    sessionSandbox: entry.sessionSandbox,
    sessionDataDir: entry.sessionDataDir,
    sessionId: entry.sessionId,
    senderOpenId: entry.principalOpenId,
    delegatedIdentity: entry.delegated,
    locale: entry.locale,
    turnId: entry.turnId,
    storageModel: 'proven',
    privateChat: entry.privateChat,
  }, entry.delegated);
}

async function runLocalTransientRetry(
  key: string,
  entry: TransientRefusal,
  drop: () => void,
): Promise<void> {
  try {
    const identity = await resolveIdentityFor(
      entry.tool, entry.botConfig, entry.sessionSandbox ?? entry.botConfig.sandbox,
      entry.sessionDataDir, entry.sessionId, entry.credentialOpenId,
    );
    // Compare-and-set: synchronous from here to the write.
    if (transientRefusals.get(key) !== entry || !stillInForce(entry)
      || strictSessionBlocked(entry) || !publicationValid(entry.validateBeforeWrite)) {
      drop();
      return;
    }
    if (identity) {
      if (entry.publishedTool === CODEBASE_COMPANION_TOOL
        && (identity.tool !== 'bytedcli' || 'mode' in identity || !identity.codeJwt)) {
        // ByteCloud is still usable but the companion credential is not ready.
        // Keep the denial and the rate-limited broker entry for a later call.
        return;
      }
      const stamped = withMeegoStore(
        { ...identity, turnId: entry.turnId, openId: entry.principalOpenId },
        entry.policy, entry.botConfig,
      );
      if (entry.publishedTool === CODEBASE_COMPANION_TOOL) {
        // This entry CAS-guards only the companion body. Never overwrite the
        // bytedcli identity that may have renewed or republished meanwhile.
        writeSessionIdentity(
          entry.sessionDataDir, entry.sessionId,
          codebaseCompanionOf(stamped as Extract<CliIdentity, { tool: 'bytedcli' }>), 'proven',
        );
        drop();
        logger.info(`[trigger-user-auth] ${entry.publishedTool} credential recovered for session ${entry.sessionId} on retry`);
        return;
      }
      writeSessionIdentity(entry.sessionDataDir, entry.sessionId, stamped, 'proven');
      rememberCodebaseCompanionRefusal({
        botConfig: entry.botConfig,
        sessionSandbox: entry.sessionSandbox,
        tool: entry.tool,
        principalOpenId: entry.principalOpenId,
        credentialOpenId: entry.credentialOpenId,
        ...(entry.unionId ? { unionId: entry.unionId } : {}),
        credentialSource: 'local',
        ...(entry.delegated ? { delegated: entry.delegated } : {}),
        policy: entry.policy,
        sessionDataDir: entry.sessionDataDir,
        sessionId: entry.sessionId,
        locale: entry.locale,
        privateChat: entry.privateChat,
        turnId: entry.turnId,
        ...(entry.validateBeforeWrite ? { validateBeforeWrite: entry.validateBeforeWrite } : {}),
        ...(entry.authorization ? { authorization: entry.authorization } : {}),
      }, stamped);
      if ((stamped.tool === 'bytedcli' || stamped.tool === 'larkdev') && !('mode' in stamped)) {
        trackBytedcliIdentityRenewal({
          sessionDataDir: entry.sessionDataDir, sessionId: entry.sessionId,
          credentialOpenId: entry.credentialOpenId, identity: { ...stamped, turnId: entry.turnId },
          ...(entry.delegated?.taskAuthorized ? { taskAuthorized: entry.delegated.taskAuthorized } : {}),
          validateBeforeWrite: entry.validateBeforeWrite,
        });
      }
      drop();
      logger.info(`[trigger-user-auth] local ${entry.tool} identity recovered for session ${entry.sessionId} on retry`);
      return;
    }
    // The local provider is reachable again and definitively reports that this
    // person has no active authorization: replace the outage refusal with the
    // ordinary refusal so the wrapper/user sees the right next step.
    if (entry.publishedTool === CODEBASE_COMPANION_TOOL) return;
    if (entry.delegated) {
      denyDelegatedRetry(entry);
    } else if (isUnattendedIdentityTurnId(entry.turnId)) {
      denyUnattended(entry.tool, entry.botConfig, entry.sessionDataDir, entry.sessionId,
        entry.principalOpenId, entry.locale, entry.turnId, 'proven');
    } else {
      writeDenial(entry.sessionDataDir, entry.sessionId, entry.tool, entry.principalOpenId,
        entry.botConfig, entry.locale, entry.turnId, 'proven', undefined, undefined, 'not_authorized');
    }
    drop();
  } catch (e) {
    // Anchor the next cooldown to when the failed CLI call finished, so a 30s
    // timeout cannot immediately trigger another 30s timeout on the next call.
    entry.lastAttemptAt = Date.now();
    logger.warn(`[trigger-user-auth] local retry of ${entry.tool} identity failed for session ${entry.sessionId}: `
      + `${e instanceof Error ? e.message : String(e)}`);
  }
}

async function runTransientRetry(
  key: string,
  entry: TransientRefusal,
): Promise<void> {
  // Only ever drop THIS entry: a republication of the same turn registers a
  // fresh one under the same key, which an older attempt must not erase.
  const drop = () => { if (transientRefusals.get(key) === entry) transientRefusals.delete(key); };
  if (entry.source === 'local') {
    await runLocalTransientRetry(key, entry, drop);
    return;
  }
  try {
    const platform = await resolvePlatformIdentity({
      botConfig: entry.botConfig, tool: entry.tool,
      ...(entry.unionId ? { unionId: entry.unionId } : { openId: entry.credentialOpenId }),
      sessionId: entry.sessionId, turnId: entry.turnId,
    });
    // Compare-and-set: synchronous from here to the write. Source, principal
    // and tool scope are the admission facts frozen on this entry; the strict
    // ByteCloud session fence is the only live policy input that still applies.
    if (transientRefusals.get(key) !== entry || !stillInForce(entry) || strictSessionBlocked(entry)) {
      drop();
      return;
    }
    if (platform.state === 'granted') {
      // The publication fence of the original publication decides again: a person
      // turn whose person lost access meanwhile gets no credential, only the refusal.
      if (!publicationValid(entry.validateBeforeWrite)) {
        drop();
        return;
      }
      if (entry.publishedTool === CODEBASE_COMPANION_TOOL
        && (platform.identity.tool !== 'bytedcli'
          || 'mode' in platform.identity
          || !platform.identity.codeJwt)) {
        return; // keep the companion denial and ask again later
      }
      const stamped = withMeegoStore(
        { ...platform.identity, turnId: entry.turnId, openId: entry.principalOpenId },
        entry.policy, entry.botConfig,
      );
      if (entry.publishedTool === CODEBASE_COMPANION_TOOL) {
        writeSessionIdentity(
          entry.sessionDataDir, entry.sessionId,
          codebaseCompanionOf(stamped as Extract<CliIdentity, { tool: 'bytedcli' }>), 'proven',
        );
        drop();
        logger.info(`[trigger-user-auth] ${entry.publishedTool} grant recovered for session ${entry.sessionId} on retry`);
        return;
      }
      writeProvenPlatformIdentity({
        sessionDataDir: entry.sessionDataDir,
        sessionId: entry.sessionId,
        turnId: entry.turnId,
        botConfig: entry.botConfig,
        senderOpenId: entry.principalOpenId,
        ...(entry.validateBeforeWrite ? { validateBeforeWrite: entry.validateBeforeWrite } : {}),
        ...(entry.authorization ? { authorization: entry.authorization } : {}),
      }, stamped, platform);
      rememberCodebaseCompanionRefusal({
        botConfig: entry.botConfig,
        sessionSandbox: entry.sessionSandbox,
        tool: entry.tool,
        principalOpenId: entry.principalOpenId,
        credentialOpenId: entry.credentialOpenId,
        ...(entry.unionId ? { unionId: entry.unionId } : {}),
        credentialSource: 'platform',
        ...(entry.delegated ? { delegated: entry.delegated } : {}),
        policy: entry.policy,
        sessionDataDir: entry.sessionDataDir,
        sessionId: entry.sessionId,
        locale: entry.locale,
        privateChat: entry.privateChat,
        turnId: entry.turnId,
        ...(entry.validateBeforeWrite ? { validateBeforeWrite: entry.validateBeforeWrite } : {}),
        ...(entry.authorization ? { authorization: entry.authorization } : {}),
      }, stamped);
      drop();
      logger.info(`[trigger-user-auth] platform ${entry.tool} grant recovered for session ${entry.sessionId} on retry`);
      return;
    }
    if (platform.state === 'unavailable') return; // keep the refusal; retry later
    if (platform.state === 'not_authorized' && entry.kind === 'not_authorized' && platform.consent === entry.consent) {
      return; // still the same refusal: they have not authorized yet; ask again later
    }
    if (platform.state === 'unbound') {
      // Unbound mid-turn: what applies now depends on the source (auto falls
      // back to local logins) and is the next turn's decision. Keep the
      // refusal the turn has; stop asking a platform that is gone.
      drop();
      return;
    }
    // The platform now answered about the person: publish that answer. A "not
    // authorized yet" answer stays re-askable (now on its own pace); the other
    // answers about the person are final for the turn.
    if (entry.publishedTool === CODEBASE_COMPANION_TOOL) {
      // Preserve the current, principal-stamped companion denial; the
      // bytedcli identity it accompanies is still usable.
      return;
    }
    refuseViaPlatform(entry.tool, entry.botConfig, entry.sessionDataDir, entry.sessionId, entry.principalOpenId,
      entry.locale, entry.turnId, 'proven', platform);
    drop();
    if (platform.state === 'not_authorized' && !isUnattendedIdentityTurnId(entry.turnId)) {
      rememberTransientRefusal({
        source: 'platform',
        botConfig: entry.botConfig,
        sessionSandbox: entry.sessionSandbox,
        tool: entry.tool,
        publishedTool: entry.publishedTool,
        sessionDataDir: entry.sessionDataDir,
        sessionId: entry.sessionId,
        turnId: entry.turnId,
        principalOpenId: entry.principalOpenId,
        credentialOpenId: entry.credentialOpenId,
        ...(entry.unionId ? { unionId: entry.unionId } : {}),
        credentialSource: entry.credentialSource,
        ...(entry.delegated ? { delegated: entry.delegated } : {}),
        policy: entry.policy,
        locale: entry.locale,
        privateChat: entry.privateChat,
        ...(entry.validateBeforeWrite ? { validateBeforeWrite: entry.validateBeforeWrite } : {}),
        ...(entry.authorization ? { authorization: entry.authorization } : {}),
        ...refusalKindOf(platform),
      });
    }
  } catch (e) {
    logger.warn(`[trigger-user-auth] retry of ${entry.tool} identity failed for session ${entry.sessionId}: `
      + `${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * The person finished a local ByteCloud login (or the local bytedcli provider
 * recovered from a transient outage) while this turn runs: replace the turn's
 * adoptable refusal (`not_authorized` or `provider_unavailable`) with their
 * identity so the retry of the refused command succeeds in this turn.
 *
 * Returns `'none'` (leaving the turn as is) when the turn does not hold an
 * adoptable refusal, belongs to another principal/delegation/unattended run,
 * or the person definitely has no local login; returns `'superseded'` when a
 * live policy, delegation, credential epoch, or published snapshot changed
 * around the mint; returns `'unavailable'` when minting fails transiently so
 * the caller does not report ready or throw HTTP 500.
 */
export async function adoptLocalBytedcliAuthorization(args: {
  sessionDataDir: string;
  sessionId: string;
  turnId: string;
  botConfig: BotConfig;
  senderOpenId: string;
  currentPolicy?: () => TriggerUserAuthConfig | undefined;
}): Promise<AdoptResult> {
  const { sessionDataDir, sessionId, turnId, botConfig, senderOpenId, currentPolicy } = args;
  if (isUnattendedIdentityTurnId(turnId) || getLarkToolDelegation(sessionDataDir, sessionId, turnId)) {
    return 'none';
  }
  if (bytecloudExportBlocked(sessionDataDir, sessionId, currentPolicy?.() ?? botConfig.triggerUserAuth)) return 'none';
  const initialPolicy = localBytedcliPolicy(currentPolicy, botConfig);
  // With no live reader this is simply a caller whose static policy is not
  // locally adoptable. A live reader, however, means the request's config was
  // already superseded (or can no longer be read): never promise next-turn use.
  if (!initialPolicy) return currentPolicy ? 'superseded' : 'none';
  const before = recallProvenIdentityContent(sessionDataDir, sessionId, turnId, 'bytedcli');
  const stampedOwner = stampedOpenIdOf(before);
  if (stampedOwner && stampedOwner !== senderOpenId) return 'none';
  if (isLocalBytedcliIdentity(before)) return 'already';
  if (!hasReason(before, LOCAL_ADOPTABLE_BYTEDCLI_REASONS)) return 'none';
  const epochBefore = readCliAuthEpoch(senderOpenId);
  let identity: CliIdentity | null;
  try {
    identity = await resolveIdentityFor('bytedcli', botConfig, botConfig.sandbox, sessionDataDir, sessionId, senderOpenId);
  } catch (e) {
    logger.warn(
      `[trigger-user-auth] could not adopt local bytedcli identity for session ${sessionId}: `
      + `${e instanceof Error ? e.message : String(e)}`,
    );
    return 'unavailable';
  }
  const after = recallProvenIdentityContent(sessionDataDir, sessionId, turnId, 'bytedcli');
  if (bytecloudExportBlocked(sessionDataDir, sessionId, currentPolicy?.() ?? botConfig.triggerUserAuth)) return 'superseded';
  const livePolicy = localBytedcliPolicy(currentPolicy, botConfig);
  if (!livePolicy || getLarkToolDelegation(sessionDataDir, sessionId, turnId)) return 'superseded';
  if (readCliAuthEpoch(senderOpenId) !== epochBefore) return 'superseded';
  if (after !== before) {
    // Another concurrent adoption or local transient retry already installed
    // this same person's identity for this turn.
    if (isLocalBytedcliIdentity(after) && stampedOpenIdOf(after) === senderOpenId) {
      return 'already';
    }
    return 'superseded';
  }
  if (!identity) return 'none';
  const stamped = withMeegoStore({ ...identity, turnId, openId: senderOpenId }, livePolicy, botConfig);
  writeSessionIdentity(sessionDataDir, sessionId, stamped, 'proven');
  transientRefusals.delete(transientKey(sessionDataDir, sessionId, turnId, 'bytedcli'));
  transientRefusals.delete(transientKey(sessionDataDir, sessionId, turnId, CODEBASE_COMPANION_TOOL));
  if (stamped.tool === 'bytedcli' && !('mode' in stamped)) {
    trackBytedcliIdentityRenewal({ sessionDataDir, sessionId, credentialOpenId: senderOpenId, identity: stamped });
  }
  return 'adopted';
}

/**
 * - `adopted`: the turn's refusal was replaced with the person's identity.
 * - `already`: the turn already holds the person's identity, so there is nothing to take up.
 * - `unavailable`: minting the turn's personal JWT failed transiently; do not report ready.
 * - `superseded`: policy, delegation, credential epoch, or the published snapshot changed around the mint.
 * - `none`: the turn does not hold an adoptable refusal, or the person definitely has no local login.
 */
export type AdoptResult = 'adopted' | 'already' | 'none' | 'unavailable' | 'superseded';

/** @internal test-only */
export function __resetTransientRefusalsForTest(): void {
  transientRefusals.clear();
}

/**
 * The refusal a bound machine publishes: it names the platform, not a local
 * device login, as the way to authorize. `unavailable` is reported as such so
 * the agent stops retrying instead of asking the person to authorize again.
 */
function refuseViaPlatform(
  tool: TriggerUserAuthTool,
  botConfig: BotConfig,
  sessionDataDir: string,
  sessionId: string,
  senderOpenId: string,
  locale: Locale | undefined,
  turnId: string | undefined,
  storageModel: IdentityStorageModel,
  platform: Exclude<PlatformIdentityResolution, { state: 'granted' }>,
  /** The daemon will re-ask on the turn's next call (proven model). */
  retryable = false,
): ToolIdentityOutcome {
  if (platform.state === 'not_authorized' && isUnattendedIdentityTurnId(turnId)) {
    return denyUnattended(tool, botConfig, sessionDataDir, sessionId, senderOpenId, locale, turnId, storageModel);
  }
  const provider = isByteCloudTool(tool) ? 'ByteCloud' : t('trigger_user_auth.provider_lark', undefined, locale);
  const vars = { tool, provider };
  let tail: string[];
  let state: ToolIdentityOutcome['state'] = 'needs-authorization';
  switch (platform.state) {
    case 'unbound':
      tail = [t('trigger_user_auth.denied_platform_unbound', vars, locale)];
      break;
    case 'not_authorized':
      tail = [t(platform.consent ? 'trigger_user_auth.denied_platform_consent' : 'trigger_user_auth.denied_platform_login', vars, locale)];
      break;
    case 'denied':
      tail = [platform.reason === 'not_teammate'
        ? t('trigger_user_auth.denied_platform_not_teammate', vars, locale)
        : t('trigger_user_auth.denied_platform_forbidden', { ...vars, detail: platform.detail }, locale)];
      break;
    case 'unavailable':
      tail = [t(retryable
        ? 'trigger_user_auth.denied_platform_unavailable_retryable'
        : 'trigger_user_auth.denied_platform_unavailable', vars, locale)];
      state = 'unavailable';
      break;
  }
  writeDenial(sessionDataDir, sessionId, tool, senderOpenId, botConfig, locale, turnId, storageModel, undefined, tail,
    platformRefusalReason(platform));
  return { tool, state };
}

/** Local personal credential store/provider could not be inspected. This is
 * categorically different from "the person has not authorized": retry later,
 * do not generate another login challenge or fall back to host credentials. */
function refuseLocalProviderUnavailable(
  tool: TriggerUserAuthTool,
  botConfig: BotConfig,
  sessionDataDir: string,
  sessionId: string,
  principalOpenId: string,
  locale: Locale | undefined,
  turnId: string | undefined,
  storageModel: IdentityStorageModel,
): ToolIdentityOutcome {
  const provider = isByteCloudTool(tool)
    ? 'ByteCloud'
    : t('trigger_user_auth.provider_lark', undefined, locale);
  writeDenial(
    sessionDataDir, sessionId, tool, principalOpenId, botConfig, locale,
    turnId, storageModel, undefined,
    [t('trigger_user_auth.denied_platform_unavailable_retryable', { tool, provider }, locale)],
    'provider_unavailable',
  );
  return { tool, state: 'unavailable' };
}

/** The refusal of an unattended turn whose person lacks credentials: it carries no link, because the wrapper asks the daemon for the private notice. */
function denyUnattended(
  tool: TriggerUserAuthTool, botConfig: BotConfig, sessionDataDir: string, sessionId: string,
  senderOpenId: string | undefined, locale: Locale | undefined, turnId: string | undefined, storageModel: IdentityStorageModel,
): ToolIdentityOutcome {
  writeDenial(sessionDataDir, sessionId, tool, senderOpenId, botConfig, locale, turnId, storageModel,
    undefined, undefined, 'unattended');
  return { tool, state: 'needs-authorization' };
}

/**
 * What "no usable credentials for this turn's sender" resolves to.
 *
 * The one place that decision is made, so every route into it — no sender, no
 * token, a store outage — lands on the same identity.
 *
 * Neither outcome can be expressed by deleting the file. The wrapper reads an
 * absent file as a refusal, so running as the bot has to be published
 * explicitly (with app id + secret; lark-cli given nothing picks up the
 * operator's on-disk login instead). And a refusal is published too, because it
 * carries the text the refused person reads.
 */
async function withholdIdentity(
  tool: TriggerUserAuthTool,
  botConfig: BotConfig,
  sessionDataDir: string,
  sessionId: string,
  senderOpenId: string | undefined,
  locale: Locale | undefined,
  turnId: string | undefined,
  storageModel: IdentityStorageModel,
  privateChat: boolean,
  recordWrite?: () => void,
  canWrite?: () => boolean,
): Promise<ToolIdentityOutcome> {
  if (isUnattendedIdentityTurnId(turnId)) {
    if (canWrite?.() === false) return { tool, state: 'off' };
    const outcome = denyUnattended(tool, botConfig, sessionDataDir, sessionId, senderOpenId, locale, turnId, storageModel);
    recordWrite?.();
    return outcome;
  }
  // Outside a 1:1 chat no link is minted for the agent: it would relay it into
  // the group. The refusal points at /login instead, whose reply goes to the
  // sender privately.
  if (!privateChat) {
    if (canWrite?.() === false) return { tool, state: 'off' };
    writeDenial(sessionDataDir, sessionId, tool, senderOpenId, botConfig, locale, turnId, storageModel,
      undefined, undefined, senderOpenId ? 'not_authorized' : 'no_sender');
    recordWrite?.();
    return { tool, state: 'needs-authorization' };
  }
  // Pre-fetch a ready lark-cli authorization link so the moment that tool is
  // refused, the agent has a link to relay instead of asking the person to type
  // a command. ByteCloud cannot do this safely: the turn has not selected a
  // site yet, so its refusal names the explicit site-bearing login command.
  let login: LarkCliLoginChallenge | undefined;
  if (senderOpenId) {
    try {
      if (!isByteCloudTool(tool)) {
        const brand = normalizeBrand(botConfig.brand);
        login = await (brand === 'lark'
          ? beginLarkCliLogin(senderOpenId, [], brand)
          : beginLarkCliLogin(senderOpenId)) ?? undefined;
      }
    } catch (e) {
      if (isByteCloudTool(tool)) throw e;
      logger.warn(
        `[trigger-user-auth] could not pre-fetch ${tool} auth link for session ${sessionId}: `
        + `${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  if (canWrite?.() === false) return { tool, state: 'off' };
  writeDenial(sessionDataDir, sessionId, tool, senderOpenId, botConfig, locale, turnId, storageModel, login,
    undefined, senderOpenId ? 'not_authorized' : 'no_sender');
  recordWrite?.();
  return { tool, state: 'needs-authorization' };
}

/**
 * Publish a refusal the wrapper prints verbatim on stderr.
 *
 * Names the person whose authorization is missing when we know it, and always
 * says how to supply it. Without the "how", someone whose command just failed
 * has no way to discover that /login is the answer — they retry, fail again,
 * and conclude the bot is broken.
 *
 * Best-effort by construction: if this write fails the file stays absent, which
 * the wrapper also reads as a denial. Safety does not depend on it landing —
 * only the quality of the message does.
 */
function writeDenial(
  sessionDataDir: string,
  sessionId: string,
  tool: TriggerUserAuthTool,
  senderOpenId: string | undefined,
  botConfig: BotConfig,
  locale: Locale | undefined,
  turnId: string | undefined,
  storageModel: IdentityStorageModel,
  login?: LarkCliLoginChallenge,
  /** Replaces the local-login tail (auto-link or /login how-to) when the
   *  authorization lives elsewhere — e.g. on the central platform. */
  tailOverride?: string[],
  /** Machine-readable cause, printed as the last line (`[reason=…]`). */
  reason?: string,
): void {
  if (reason === 'unattended') {
    // Nobody is here to authorize: no link, no how-to, just the state and what ends it.
    try {
      writeSessionIdentity(sessionDataDir, sessionId, {
        tool, mode: 'denied', ...(turnId ? { turnId } : {}), ...(senderOpenId ? { openId: senderOpenId } : {}),
        message: `${t('trigger_user_auth.denied_unattended', { capability: capabilityOfTool(tool) }, locale)}\n${reasonTag('unattended')}`,
      }, storageModel);
    } catch { clearSessionIdentity(sessionDataDir, sessionId, tool, turnId, storageModel); }
    return;
  }
  try {
    const name = senderOpenId && botConfig.larkAppId
      // Brand matters: the lookup checks it, so a Lark-brand bot with the
      // default 'feishu' finds nothing and the refusal loses the person's name.
      ? lookupAuthorizedUserName(botConfig.larkAppId, senderOpenId, normalizeBrand(botConfig.brand))
      : undefined;
    // Name the right provider. bytedcli authenticates against ByteCloud, so
    // saying "Feishu authorization" would send the reader to authorize the
    // wrong thing — the same mistake as naming the wrong /login command.
    const provider = isByteCloudTool(tool)
      ? 'ByteCloud'
      : t('trigger_user_auth.provider_lark', undefined, locale);
    // With no name, address the reader directly rather than printing a raw
    // open_id at them. The name comes from a stored Lark token, which someone
    // being refused for lack of authorization usually does not have — so the
    // nameless case is the COMMON one here, not an edge case, and `「ou_5f3a…」
    // 本人` reads as a machine talking to itself.
    const head = !senderOpenId
      ? t('trigger_user_auth.denied_anonymous', { tool, provider }, locale)
      : name
        ? t('trigger_user_auth.denied_known_user', { name, tool, provider }, locale)
        : t('trigger_user_auth.denied_you', { tool, provider }, locale);
    writeSessionIdentity(sessionDataDir, sessionId, {
      tool,
      mode: 'denied',
      ...(turnId ? { turnId } : {}),
      ...(senderOpenId ? { openId: senderOpenId } : {}),
      message: [
        head,
        // A ready device-code link for either tool: lead with the self-serve,
        // one-tap instruction and a clear "authorize once" framing so it reads
        // as "one step left", not as a broken bot. Without a link (fetch failed
        // or no human sender), fall back to the /login instructions.
        ...(tailOverride ? tailOverride : login
          ? [
              t(
                login.stage === 'app-setup'
                  ? 'trigger_user_auth.denied_personal_app_setup'
                  : 'trigger_user_auth.denied_auto_login',
                { tool, provider },
                locale,
              ),
              login.authUrl,
              t(
                login.stage === 'app-setup'
                  ? 'trigger_user_auth.denied_personal_app_retry'
                  : 'trigger_user_auth.denied_auto_retry',
                undefined,
                locale,
              ),
            ]
          : [t(
              'trigger_user_auth.denied_howto',
              { command: isByteCloudTool(tool) ? '/login bytedcli <site>' : '/login' },
              locale,
            ),
            t(
              isByteCloudTool(tool)
                ? 'trigger_user_auth.denied_howto_status_bytedcli'
                : 'trigger_user_auth.denied_howto_status',
              undefined,
              locale,
            )]),
        ...(reason ? [reasonTag(reason)] : []),
      ].join('\n'),
    }, storageModel);
  } catch (e) {
    clearSessionIdentity(sessionDataDir, sessionId, tool, turnId, storageModel);
    logger.debug(
      `[trigger-user-auth] could not publish the ${tool} denial (absent file denies too): `
      + `${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

async function resolveIdentityFor(
  tool: TriggerUserAuthTool,
  botConfig: BotConfig,
  sessionSandbox: BotConfig['sandbox'],
  sessionDataDir: string,
  sessionId: string,
  senderOpenId: string,
): Promise<CliIdentity | null> {
  if (tool === 'lark-cli') {
    // Preferred path: the per-person HOME created by the lark-cli device-code
    // flow. lark-cli then acts as that person using the provisioned app bound
    // inside that HOME — no token is injected into the environment, and the
    // acting identity is a directory isolated per sender (mirrors bytedcli).
    // No appId is passed: the HOME's own lark-cli config already names the app.
    //
    // The resolver polls a pending device login once before deciding: a browser
    // approval writes nothing locally, so without that poll "tap the link, then
    // retry" could never succeed on the turn path.
    const home = await larkCliHomeForExecution(
      sessionSandbox,
      sessionDataDir,
      sessionId,
      senderOpenId,
    );
    if (home) {
      return { tool: 'lark-cli', mode: 'user-home', home };
    }
    // Strict boundary: trigger-user lark-cli accepts only the sender's personal
    // app + login HOME. A bot-app token is per-user but still shares one OAuth
    // application, which is the identity escape this mode must prevent.
    return null;
  }

  if (tool === 'larkdev') {
    // larkdev uses the same ByteCloud person as bytedcli, but receives
    // site-specific short-lived JWTs. Its wrapper points LARKDEV_AUTH_DIR at a
    // fresh directory, so an unavailable region cannot fall back to the
    // operator's ~/.larkdev/auth state.
    const cloudJwts = await mintByteCloudUserJwts(senderOpenId);
    return cloudJwts ? { tool: 'larkdev', cloudJwts } : null;
  }

  // bytedcli authenticates against ByteCloud SSO, a different provider from
  // Lark OAuth — a Lark user token is not convertible into a ByteCloud JWT. Mint
  // this person's real ByteCloud SDK JWT inputs for every supported site. The
  // wrapper runs the real bytedcli in an empty HOME, so a missing regional JWT
  // fails closed instead of falling back to the operator's persistent login.
  //
  // Null when they have not authorized (or their login has ended), which the
  // caller turns into the ordinary "authorize, then retry" refusal rather than
  // falling back to the machine's own SSO session.
  const cloudJwts = await mintByteCloudUserJwts(senderOpenId);
  if (!cloudJwts) return null;
  const codeJwt = await codebaseJwtFor(senderOpenId, cloudJwts);
  return { tool: 'bytedcli', cloudJwts, ...(codeJwt ? { codeJwt } : {}) };
}
