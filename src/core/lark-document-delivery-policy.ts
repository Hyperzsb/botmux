import type { BotConfig } from '../bot-registry.js';
import { larkToolBindingEnabled } from '../services/trigger-user-auth.js';
import { larkUserNativeEffective, type LarkUserNativeDecisionContext } from '../services/tool-identity-config.js';
import { bytecloudBrokerEnabled } from './identity-policy.js';

/** The saved choice stays dormant when mode, capabilities, binding or the
 *  turn's effective per-tool identity decision changes. */
export function larkBotDocumentDeliveryEnabled(
  bot: Pick<BotConfig, 'larkBotDocumentDelivery' | 'triggerUserAuth' | 'larkToolBinding'>
    & Partial<Pick<BotConfig, 'toolIdentity' | 'toolIdentityInvalid'>>,
  context?: LarkUserNativeDecisionContext,
): boolean {
  return bot.larkBotDocumentDelivery === true
    && bytecloudBrokerEnabled(bot.triggerUserAuth)
    && larkUserNativeEffective({
      triggerUserAuth: bot.triggerUserAuth,
      toolIdentity: bot.toolIdentity,
      toolIdentityInvalid: bot.toolIdentityInvalid,
      ...context,
    })
    && larkToolBindingEnabled(bot);
}
