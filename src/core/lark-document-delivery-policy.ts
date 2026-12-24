import type { BotConfig } from '../bot-registry.js';
import { larkToolBindingEnabled } from '../services/trigger-user-auth.js';
import { larkUserNativeEffective, type LarkUserNativeDecisionContext } from '../services/tool-identity-config.js';
import { bytecloudBrokerEnabled } from './identity-policy.js';

/** The saved choice stays dormant when mode, capabilities, binding or the
 *  turn's effective per-tool identity decision changes.
 *
 *  T's documented delegated-human delivery must stay available: a live
 *  delegation (without a conflicting frozen decision) still permits bot
 *  document delivery even though the delegated turn owns lark-cli. V2's R1
 *  fence is preserved for static claims (fixed user / invalid assignment) and
 *  frozen non-host decisions that claim lark-cli: those turns must not fall
 *  back to host-side bot document delivery. */
export function larkBotDocumentDeliveryEnabled(
  bot: Pick<BotConfig, 'larkBotDocumentDelivery' | 'triggerUserAuth' | 'larkToolBinding'>
    & Partial<Pick<BotConfig, 'toolIdentity' | 'toolIdentityInvalid'>>,
  context?: LarkUserNativeDecisionContext,
): boolean {
  if (bot.larkBotDocumentDelivery !== true || !bytecloudBrokerEnabled(bot.triggerUserAuth)
    || !larkToolBindingEnabled(bot)) return false;
  const frozen = context?.frozenDecision;
  const frozenInScope = frozen !== undefined && frozen !== null
    && (frozen.tools === undefined || frozen.tools.includes('lark-cli'));
  if (frozenInScope) {
    const hostLike = (frozen.mode === undefined || frozen.mode === 'host')
      && frozen.failure === undefined && !frozen.user?.openId
      && (frozen.source === undefined || frozen.source === 'none');
    const delegatedLike = frozen.mode === 'delegated' && context?.delegated === true
      && frozen.failure === undefined && !frozen.user?.openId
      && (frozen.source === undefined || frozen.source === 'none');
    if (!hostLike && !delegatedLike) return false;
  }
  const frozenForNative = frozenInScope && frozen?.mode !== 'delegated' ? frozen : undefined;
  return larkUserNativeEffective({
    triggerUserAuth: bot.triggerUserAuth,
    toolIdentity: bot.toolIdentity,
    toolIdentityInvalid: bot.toolIdentityInvalid,
    delegated: false,
    ...(frozenForNative ? { frozenDecision: frozenForNative } : {}),
  });
}
