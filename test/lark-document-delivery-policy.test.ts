import { describe, expect, it } from 'vitest';
import { parseTriggerUserAuthConfig, type TriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import { larkBotDocumentDeliveryEnabled as enabled } from '../src/core/lark-document-delivery-policy.js';
const mixed = parseTriggerUserAuthConfig({ enabled: true, capabilities: ['bytecloud'], bytecloudExecution: 'read-machine-write-actor' })!;
const ineligiblePolicies: Array<TriggerUserAuthConfig | undefined> = [
  undefined,
  { ...mixed, enabled: false },
  { ...mixed, bytecloudExecution: 'trigger-user' },
  { ...mixed, capabilities: ['meego'] },
  { ...mixed, capabilities: ['bytecloud', 'lark-user'] },
  { ...mixed, capabilities: undefined, tools: ['bytedcli'] },
];

describe('Bot document delivery eligibility', () => {
  it('requires an explicit opt-in on an eligible mixed-mode Bot', () => {
    expect(enabled({ triggerUserAuth: mixed })).toBe(false);
    expect(enabled({ triggerUserAuth: mixed, larkBotDocumentDelivery: false })).toBe(false);
    expect(enabled({ triggerUserAuth: mixed, larkBotDocumentDelivery: 'true' as unknown as boolean })).toBe(false);
    expect(enabled({ triggerUserAuth: mixed, larkBotDocumentDelivery: true, larkToolBinding: true })).toBe(true);
  });

  it.each(ineligiblePolicies)('keeps the dormant opt-in ineffective for an ineligible policy %j', triggerUserAuth => {
    expect(enabled({ triggerUserAuth, larkBotDocumentDelivery: true, larkToolBinding: true })).toBe(false);
  });

  it('requires explicit application binding', () => {
    expect(enabled({ triggerUserAuth: mixed, larkBotDocumentDelivery: true })).toBe(false);
    expect(enabled({ triggerUserAuth: mixed, larkBotDocumentDelivery: true, larkToolBinding: false })).toBe(false);
    expect(enabled({ triggerUserAuth: mixed, larkBotDocumentDelivery: true, larkToolBinding: true })).toBe(true);
  });

  it('rejects static and frozen claims that own lark-cli (R1) while preserving delegated-human delivery', () => {
    const bot: any = { triggerUserAuth: mixed, larkBotDocumentDelivery: true, larkToolBinding: true };
    const fixed = { larkAppId: 'cli_bot', openId: 'ou_fixed', unionId: 'on_fixed' };
    // Static fixed user or invalid assignment claiming lark-cli must not fall
    // back to host-side bot document delivery; a fixed user scoped elsewhere is fine.
    expect(enabled({ ...bot, toolIdentity: { user: fixed, tools: ['lark-cli'], credentialSource: 'local' } })).toBe(false);
    expect(enabled({ ...bot, toolIdentity: { user: fixed, tools: ['bytedcli'], credentialSource: 'local' } })).toBe(true);
    expect(enabled({ ...bot, toolIdentityInvalid: 'foreign_app' })).toBe(false);
    // Frozen non-host decisions that claim lark-cli are rejected.
    expect(enabled(bot, {
      frozenDecision: { mode: 'managed_user', source: 'sender', tools: ['lark-cli'], user: { openId: 'ou_requester' } },
    })).toBe(false);
    // A frozen host choice for lark-cli keeps native delivery available.
    expect(enabled(bot, {
      frozenDecision: { mode: 'host', source: 'none', tools: ['lark-cli'] },
    })).toBe(true);
    // Delegated-human delivery stays available, and a frozen delegated record
    // is honoured only while the live delegation is present.
    expect(enabled(bot, { delegated: true })).toBe(true);
    const delegated = { mode: 'delegated', source: 'none', tools: ['lark-cli'] } as const;
    expect(enabled(bot, { delegated: true, frozenDecision: delegated })).toBe(true);
    expect(enabled(bot, { delegated: false, frozenDecision: delegated })).toBe(false);
    expect(enabled(bot, {
      delegated: true, frozenDecision: { mode: 'managed_user', source: 'sender', tools: ['lark-cli'], user: { openId: 'ou_x' } },
    })).toBe(false);
    expect(enabled({ ...bot, larkBotDocumentDelivery: false }, { delegated: true })).toBe(false);
  });
});
