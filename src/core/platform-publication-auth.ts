/**
 * Shared admission facts for platform credential publications.
 *
 * A platform publication belongs to the credential principal (the turn
 * sender, a fixed bot user, a delegated target or the bound application)
 * while the wrapper route speaks for the turn's caller. Keeping the caller,
 * the frozen per-tool decision and the credential principal separate lets
 * renewal and retry re-check the same authorization without conflating the
 * two identities.
 */
import type { BotConfig } from '../bot-registry.js';
import {
  triggerUserAuthApplies,
  type TriggerUserAuthConfig,
  type TriggerUserAuthTool,
} from '../services/trigger-user-auth.js';
import {
  normalizeToolIdentityPolicy,
  type NormalizedToolIdentityPolicy,
} from '../services/tool-identity-config.js';
import { policyFromConfig, capabilityOfTool } from './identity-policy.js';
import { isLarkToolBound } from './lark-tool-binding.js';
import { selectToolCredential, type ToolCredentialDecision } from './tool-identity-policy.js';
import type { ToolIdentityDecisionRecord } from './tool-identity-decision.js';
import { allowsPersonalIdentityForTurn } from './workflow-event-turn.js';

export interface PlatformDelegatedGrant {
  grantRef: string;
  permitted: boolean;
  tools: readonly TriggerUserAuthTool[];
}

/** Admission facts captured when a platform credential is published. */
export interface PlatformPublicationAuthorization {
  /** The principal the wrapper route speaks for. This differs from the
   *  credential principal when a fixed bot user is assigned. */
  callerOpenId?: string;
  /** The frozen per-tool decision that produced this publication. */
  decision?: ToolCredentialDecision;
  /** Admission record whose baseline and tool scope were frozen for the turn. */
  decisionRecord?: ToolIdentityDecisionRecord;
  delegated?: PlatformDelegatedGrant;
}

export function withDecisionBaseline(
  base: NormalizedToolIdentityPolicy,
  baseline: ToolIdentityDecisionRecord['baseline'],
): NormalizedToolIdentityPolicy {
  if (!baseline) return base;
  const capabilities = baseline.perTurnCapabilities
    ? new Set(baseline.perTurnCapabilities)
    : base.perTurnCapabilities;
  const scalarSource = baseline.perTurnCredentialSource ?? base.perTurnCredentialSource;
  const credentialSources = baseline.perTurnCredentialSources
    ? { ...baseline.perTurnCredentialSources }
    : baseline.perTurnCredentialSource !== undefined
      ? { 'lark-user': baseline.perTurnCredentialSource, bytecloud: baseline.perTurnCredentialSource }
      : base.perTurnCredentialSources;
  return {
    ...base,
    perTurnTools: baseline.perTurnTools ?? base.perTurnTools,
    perTurnCapabilities: capabilities,
    perTurnCredentialSource: scalarSource,
    perTurnCredentialSources: credentialSources,
    fixedBotUser: baseline.fixedBotUser !== undefined ? baseline.fixedBotUser : base.fixedBotUser,
  };
}

export interface PlatformToolCredentialInput {
  larkAppId: string;
  tool: TriggerUserAuthTool;
  policy: NormalizedToolIdentityPolicy;
  decisionRecord?: ToolIdentityDecisionRecord;
  delegated?: PlatformDelegatedGrant;
  senderOpenId?: string;
  bindingInstalled: boolean;
}

/** One constructor for the selector input used both at publication and when a
 *  live policy edit is re-checked against the frozen publication. */
export function platformToolCredentialDecision(input: PlatformToolCredentialInput): ToolCredentialDecision {
  const record = input.decisionRecord;
  return selectToolCredential({
    larkAppId: input.larkAppId,
    tool: input.tool,
    authority: input.delegated ? 'delegated' : record?.authority ?? 'human',
    policy: input.policy,
    ...(record ? {
      turn: {
        user: record.user,
        source: record.source === 'sender' ? 'provenance' : record.source,
        tools: record.tools,
        failure: record.failure,
      },
    } : {}),
    ...(input.senderOpenId ? { senderOpenId: input.senderOpenId } : {}),
    ...(input.delegated ? {
      delegatedGrant: {
        grantRef: input.delegated.grantRef,
        permitted: input.delegated.permitted,
        tools: input.delegated.tools,
      },
    } : {}),
    bindingInstalled: input.bindingInstalled,
  });
}

export interface LivePlatformPublicationConfig {
  botConfig: BotConfig;
  triggerUserAuth: TriggerUserAuthConfig | undefined;
}

/** Read the bot's current config safely. Production callers pass the live bot
 *  reader; older direct callers fall back to overlaying `currentPolicy` on the
 *  publication's captured bot config. A missing or throwing reader fails closed. */
export function livePlatformPublicationConfig(
  fallback: BotConfig,
  args: {
    currentPolicy: () => TriggerUserAuthConfig | undefined;
    currentBotConfig?: () => BotConfig | undefined;
  },
): LivePlatformPublicationConfig | undefined {
  try {
    if (args.currentBotConfig) {
      const botConfig = args.currentBotConfig();
      if (!botConfig) return undefined;
      return { botConfig, triggerUserAuth: botConfig.triggerUserAuth };
    }
    const triggerUserAuth = args.currentPolicy();
    return { botConfig: { ...fallback, triggerUserAuth }, triggerUserAuth };
  } catch {
    return undefined;
  }
}

/** The caller identity the wrapper route must present for this publication. */
export function platformPublicationCaller(
  authorization: PlatformPublicationAuthorization | undefined,
  fallbackOpenId: string,
): string {
  return authorization?.callerOpenId ?? fallbackOpenId;
}

export interface PlatformCredentialStillAllowedInput {
  tool: TriggerUserAuthTool;
  authorization?: PlatformPublicationAuthorization;
  credentialOpenId: string;
  credentialUnionId?: string;
  botConfig: BotConfig;
  currentPolicy: () => TriggerUserAuthConfig | undefined;
  currentBotConfig?: () => BotConfig | undefined;
  liveConfig?: LivePlatformPublicationConfig;
  sessionDataDir: string;
  sessionId: string;
  turnId: string;
}

/** Re-check that the live bot policy still selects the same principal and
 *  credential source for this published tool. */
export function platformCredentialDecisionStillAllowed(input: PlatformCredentialStillAllowedInput): boolean {
  const live = input.liveConfig ?? livePlatformPublicationConfig(input.botConfig, {
    currentPolicy: input.currentPolicy,
    currentBotConfig: input.currentBotConfig,
  });
  if (!live) return false;
  if (!allowsPersonalIdentityForTurn(input.turnId, live.triggerUserAuth)) return false;
  const authorization = input.authorization;
  if (!authorization?.decision) {
    const effective = policyFromConfig(live.triggerUserAuth);
    if (input.tool === 'lark-cli') {
      return effective.capabilities.has('lark-user') && effective.credentialSources['lark-user'] !== 'local';
    }
    if (input.tool === 'larkdev') {
      return triggerUserAuthApplies(live.triggerUserAuth, 'larkdev')
        && effective.capabilities.has('bytecloud')
        && effective.credentialSources.bytecloud !== 'local';
    }
    return triggerUserAuthApplies(live.triggerUserAuth, 'bytedcli')
      && effective.capabilities.has('bytecloud')
      && effective.credentialSources.bytecloud !== 'local';
  }
  const frozen = authorization.decision;
  const livePolicy = withDecisionBaseline(
    normalizeToolIdentityPolicy(live.botConfig),
    authorization.decisionRecord?.baseline,
  );
  const liveDecision = platformToolCredentialDecision({
    larkAppId: live.botConfig.larkAppId,
    tool: input.tool,
    policy: livePolicy,
    ...(authorization.decisionRecord ? { decisionRecord: authorization.decisionRecord } : {}),
    ...(authorization.delegated ? { delegated: authorization.delegated } : {}),
    ...(authorization.callerOpenId ? { senderOpenId: authorization.callerOpenId } : {}),
    bindingInstalled: input.tool === 'lark-cli'
      && isLarkToolBound(live.botConfig, input.sessionDataDir, input.sessionId),
  });
  if (frozen.mode === 'managed_user') {
    if (liveDecision.mode !== 'managed_user') return false;
    if (liveDecision.source !== frozen.source) return false;
    if (liveDecision.user.openId !== input.credentialOpenId) return false;
    if (liveDecision.credentialSource !== frozen.credentialSource
      || liveDecision.credentialSource === 'local') return false;
    if (frozen.user.unionId && liveDecision.user.unionId !== frozen.user.unionId) return false;
    if (frozen.user.larkAppId && liveDecision.user.larkAppId !== frozen.user.larkAppId) return false;
    if (input.credentialUnionId && liveDecision.user.unionId
      && liveDecision.user.unionId !== input.credentialUnionId) return false;
    const governed = livePolicy.perTurnTools.includes(input.tool);
    const routeGated = governed
      || (liveDecision.mode === 'managed_user' && liveDecision.source === 'sender');
    return !routeGated || livePolicy.perTurnCapabilities.has(capabilityOfTool(input.tool));
  }
  if (frozen.mode === 'delegated') {
    if (liveDecision.mode !== 'delegated') return false;
    if (!liveDecision.permitted) return false;
    if (!liveDecision.tools.includes(input.tool) || !frozen.tools.includes(input.tool)) return false;
    if (liveDecision.credentialSource !== frozen.credentialSource
      || liveDecision.credentialSource === 'local') return false;
    return liveDecision.grantRef === frozen.grantRef;
  }
  return false;
}
