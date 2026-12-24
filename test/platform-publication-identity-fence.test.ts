/**
 * R2/R3 regression coverage for platform credential publications.
 *
 * R2: a fixed bot user B publishing for caller A must keep B's credentials
 * across first publication, expiry renewal and regional retry, while an
 * unauthorized principal/source/binding/revocation change is rejected.
 * R3: revocation while a grant is in flight must fence the old result so it
 * cannot overwrite or delete a newer publication, and revoking only the
 * associated union_id must fence both publication and renewal.
 */
import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BotConfig } from '../src/bot-registry.js';
import {
  activeIdentityTurns,
  clearActiveIdentityTurns,
} from '../src/core/active-identity-turns.js';
import {
  forgetProvenIdentityContent,
  recallProvenIdentityContent,
} from '../src/core/cli-identity.js';
import { __setPlatformCredentialDepsForTest } from '../src/core/platform-credential-source.js';
import {
  publishTurnCliIdentity,
  refreshExpiredPlatformBytedcli,
  retryMissingRegionalGrant,
} from '../src/core/turn-cli-identity.js';
import type { CredentialGrantRequest, CredentialGrantResult } from '../src/platform/credential-grant-client.js';
import { bumpCliAuthEpoch } from '../src/services/cli-auth-epoch.js';
import { recordPerson } from '../src/services/person-directory.js';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';

const APP = 'cli_platform_fence';
const CALLER = 'ou_platform_caller';
const FIXED = 'ou_platform_fixed_b';
const FIXED_UNION = 'on_platform_fixed_b';
const OTHER_FIXED = 'ou_platform_other_fixed';
const OTHER_UNION = 'on_platform_other_fixed';
const SENDER = 'ou_platform_sender';
const SENDER_UNION = 'on_platform_sender';
const SESSION = 's-platform-fence';
const TURN = 'om_platform_fence';
const BINDING = { platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-fence' };

let dir: string;
let now: number;
let binding: typeof BINDING | null;
let requestGrant: ReturnType<typeof vi.fn<(req: CredentialGrantRequest) => Promise<CredentialGrantResult>>>;

function jwt(region: string, expInSec: number, who: string): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'RS256' })}.${part({ region, who, exp: Math.floor(now / 1000) + expInSec })}.sig`;
}

function fixedConfig(
  tool: 'bytedcli' | 'lark-cli',
  overrides: {
    openId?: string;
    unionId?: string;
    credentialSource?: 'auto' | 'platform' | 'local';
    tools?: Array<'bytedcli' | 'lark-cli' | 'larkdev'>;
  } = {},
): BotConfig {
  return {
    larkAppId: APP,
    larkAppSecret: 'secret',
    brand: 'feishu',
    larkToolBinding: false,
    triggerUserAuth: parseTriggerUserAuthConfig({ enabled: false }),
    toolIdentity: {
      user: {
        larkAppId: APP,
        openId: overrides.openId ?? FIXED,
        unionId: overrides.unionId ?? FIXED_UNION,
      },
      tools: overrides.tools ?? [tool],
      credentialSource: overrides.credentialSource ?? 'platform',
    },
  } as unknown as BotConfig;
}

function withFixedUser(
  base: BotConfig,
  tool: 'bytedcli' | 'lark-cli',
  overrides: {
    openId?: string;
    unionId?: string;
    credentialSource?: 'auto' | 'platform' | 'local';
    tools?: Array<'bytedcli' | 'lark-cli' | 'larkdev'>;
    clear?: boolean;
  },
): BotConfig {
  const copy = { ...base } as BotConfig & { toolIdentity?: unknown };
  if (overrides.clear) {
    delete copy.toolIdentity;
    return copy;
  }
  copy.toolIdentity = (fixedConfig(tool, overrides) as BotConfig & { toolIdentity?: unknown }).toolIdentity;
  return copy;
}

function senderConfig(tool: 'bytedcli' | 'lark-cli'): BotConfig {
  return {
    larkAppId: APP,
    larkAppSecret: 'secret',
    brand: 'feishu',
    larkToolBinding: false,
    triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, tools: [tool], credentialSource: 'platform' }),
  } as unknown as BotConfig;
}

function bytedcliGrant(
  token: string,
  expiresAt: number,
  opts: { unionId?: string; regions?: string[]; extraVariables?: Record<string, string> } = {},
): CredentialGrantResult {
  return {
    ok: true,
    value: {
      tool: 'bytedcli',
      unionId: opts.unionId ?? FIXED_UNION,
      expiresAt,
      variables: {
        BYTEDCLI_USER_CLOUD_JWT: token,
        ...(opts.extraVariables ?? {}),
      },
      ...(opts.regions ? { cloudJwtRegions: opts.regions as Array<'cn' | 'i18n' | 'i18nbd' | 'tx'> } : {}),
    },
  };
}

async function publishFixedBytecldi(): Promise<BotConfig> {
  const config = fixedConfig('bytedcli');
  const outcomes = await publishTurnCliIdentity({
    botConfig: config,
    sessionDataDir: dir,
    sessionId: SESSION,
    senderOpenId: CALLER,
    turnId: TURN,
    storageModel: 'proven',
    tools: ['bytedcli'],
  });
  expect(outcomes).toEqual([{ tool: 'bytedcli', state: 'user' }]);
  return config;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'platform-publication-fence-'));
  now = Date.now();
  binding = BINDING;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  requestGrant = vi.fn(async () => bytedcliGrant(jwt('cn', 7200, 'initial'), now + 3_600_000, { regions: ['cn'] }));
  __setPlatformCredentialDepsForTest({
    readBinding: () => binding,
    resolveUnionId: async () => FIXED_UNION,
    requestGrant,
  });
});

afterEach(() => {
  __setPlatformCredentialDepsForTest(null);
  vi.restoreAllMocks();
  forgetProvenIdentityContent(dir, SESSION);
  clearActiveIdentityTurns(dir, SESSION);
  rmSync(dir, { recursive: true, force: true });
});

describe('R2: fixed bot user credentials keep their principal', () => {
  it('keeps fixed user B for bytedcli across first publication, renewal and regional retry', async () => {
    const grants: CredentialGrantRequest[] = [];
    const initialJwt = jwt('cn', 7200, 'initial');
    const renewedJwt = jwt('cn', 7200, 'renewed');
    const regionalJwt = jwt('i18n', 7200, 'regional');
    requestGrant.mockImplementation(async (req) => {
      grants.push(req);
      if (req.cloudJwtRegions?.includes('i18n')) {
        return bytedcliGrant(renewedJwt, now + 3_600_000, {
          regions: ['i18n'],
          extraVariables: { BYTEDCLI_USER_CLOUD_JWT_I18N: regionalJwt },
        });
      }
      if (grants.length === 1) {
        return bytedcliGrant(initialJwt, now + 3_600_000, { regions: ['cn', 'i18n'] });
      }
      return bytedcliGrant(renewedJwt, now + 3_600_000, { regions: ['cn', 'i18n'] });
    });
    const config = fixedConfig('bytedcli');

    const outcomes = await publishTurnCliIdentity({
      botConfig: config,
      sessionDataDir: dir,
      sessionId: SESSION,
      senderOpenId: CALLER,
      turnId: TURN,
      storageModel: 'proven',
      tools: ['bytedcli'],
    });
    expect(outcomes).toEqual([{ tool: 'bytedcli', state: 'user' }]);
    expect(grants[0]).toMatchObject({
      tool: 'bytedcli', unionId: FIXED_UNION, appId: APP, sessionId: SESSION, turnId: TURN,
    });
    const firstBody = recallProvenIdentityContent(dir, SESSION, TURN, 'bytedcli');
    expect(firstBody).toContain("BOTMUX_IDENTITY_OPEN_ID='ou_platform_fixed_b'");
    expect(firstBody).toContain(initialJwt);
    expect(firstBody).not.toContain(CALLER);

    now += 3_600_000 + 1_000;
    const refreshed = await refreshExpiredPlatformBytedcli({
      sessionDataDir: dir,
      sessionId: SESSION,
      turnId: TURN,
      speakerOpenId: CALLER,
      currentPolicy: () => config.triggerUserAuth,
      currentBotConfig: () => config,
      executionStillCurrent: () => true,
      waitMs: 5_000,
    });
    expect(refreshed).toBe('ready');
    expect(grants[1]).toMatchObject({ tool: 'bytedcli', unionId: FIXED_UNION });
    const renewedBody = recallProvenIdentityContent(dir, SESSION, TURN, 'bytedcli');
    expect(renewedBody).toContain(renewedJwt);
    expect(renewedBody).not.toContain(initialJwt);
    expect(renewedBody).toContain("BOTMUX_IDENTITY_OPEN_ID='ou_platform_fixed_b'");

    await retryMissingRegionalGrant({
      sessionDataDir: dir,
      sessionId: SESSION,
      turnId: TURN,
      speakerOpenId: CALLER,
      currentPolicy: () => config.triggerUserAuth,
      currentBotConfig: () => config,
      executionStillCurrent: () => true,
      waitMs: 5_000,
      region: 'i18n',
    });
    expect(grants[2]).toMatchObject({
      tool: 'bytedcli', unionId: FIXED_UNION, cloudJwtRegions: ['i18n'],
    });
    const finalBody = recallProvenIdentityContent(dir, SESSION, TURN, 'bytedcli');
    expect(finalBody).toContain(`BOTMUX_IDENTITY_CLOUD_JWT_I18N='${regionalJwt}'`);
    expect(finalBody).toContain(renewedJwt);
    expect(finalBody).not.toContain(initialJwt);
    expect(finalBody).not.toContain(CALLER);
  });

  interface RejectionArrangement {
    speakerOpenId?: string;
    liveConfig?: BotConfig;
    binding?: typeof BINDING;
    executionStillCurrent?: () => boolean;
    revoke?: () => void;
    expected: 'superseded' | 'untracked';
  }

  const rejectionCases: Array<[string, (config: BotConfig) => RejectionArrangement]> = [
    ['a different caller', () => ({ speakerOpenId: 'ou_platform_other_caller', expected: 'superseded' })],
    ['a switched fixed user', config => ({
      liveConfig: withFixedUser(config, 'bytedcli', { openId: OTHER_FIXED, unionId: OTHER_UNION }),
      expected: 'superseded',
    })],
    ['a cleared fixed user', config => ({
      liveConfig: withFixedUser(config, 'bytedcli', { clear: true }),
      expected: 'superseded',
    })],
    ['a local credential source', config => ({
      liveConfig: withFixedUser(config, 'bytedcli', { credentialSource: 'local' }),
      expected: 'superseded',
    })],
    ['a fixed user without this tool', config => ({
      liveConfig: withFixedUser(config, 'bytedcli', { tools: ['lark-cli'] }),
      expected: 'superseded',
    })],
    ['a replaced machine binding', () => ({
      binding: { ...BINDING, machineId: 'm-replaced' },
      expected: 'superseded',
    })],
    ['a revoked fixed user', () => ({
      revoke: () => { bumpCliAuthEpoch(FIXED); },
      expected: 'untracked',
    })],
    ['a revoked associated union id', () => ({
      revoke: () => { bumpCliAuthEpoch(FIXED_UNION); },
      expected: 'superseded',
    })],
    ['a finished execution', () => ({
      executionStillCurrent: () => false,
      expected: 'superseded',
    })],
  ];

  it.each(rejectionCases)('rejects renewal after %s', async (_label, arrange) => {
    const config = await publishFixedBytecldi();
    const setup = arrange(config);
    const callsBefore = requestGrant.mock.calls.length;
    now += 3_600_000 + 1_000;
    if (setup.binding) binding = setup.binding;
    setup.revoke?.();

    const result = await refreshExpiredPlatformBytedcli({
      sessionDataDir: dir,
      sessionId: SESSION,
      turnId: TURN,
      speakerOpenId: setup.speakerOpenId ?? CALLER,
      currentPolicy: () => (setup.liveConfig ?? config).triggerUserAuth,
      currentBotConfig: () => setup.liveConfig ?? config,
      executionStillCurrent: setup.executionStillCurrent ?? (() => true),
      waitMs: 5_000,
    });

    expect(result).toBe(setup.expected);
    expect(requestGrant).toHaveBeenCalledTimes(callsBefore);
  });
});

describe('R3: revocation fences in-flight publication and renewal', () => {
  it('never lets a paused old grant overwrite a newer turn publication after revocation', async () => {
    const oldToken = jwt('cn', 7200, 'old');
    const newToken = jwt('cn', 7200, 'new');
    let releaseOld!: (result: CredentialGrantResult) => void;
    requestGrant.mockImplementationOnce(() => new Promise<CredentialGrantResult>(resolve => { releaseOld = resolve; }));
    requestGrant.mockResolvedValue(bytedcliGrant(newToken, now + 3_600_000, { regions: ['cn'] }));
    const config = fixedConfig('bytedcli');

    const oldPublication = publishTurnCliIdentity({
      botConfig: config,
      sessionDataDir: dir,
      sessionId: SESSION,
      senderOpenId: CALLER,
      turnId: TURN,
      storageModel: 'proven',
      tools: ['bytedcli'],
    });
    await vi.waitFor(() => expect(requestGrant).toHaveBeenCalledTimes(1));

    // The fixed credential principal B is revoked while the grant is paused.
    bumpCliAuthEpoch(FIXED);
    const freshPublication = await publishTurnCliIdentity({
      botConfig: config,
      sessionDataDir: dir,
      sessionId: SESSION,
      senderOpenId: CALLER,
      turnId: TURN,
      storageModel: 'proven',
      tools: ['bytedcli'],
    });
    expect(freshPublication).toEqual([{ tool: 'bytedcli', state: 'user' }]);
    expect(requestGrant).toHaveBeenCalledTimes(2);
    expect(recallProvenIdentityContent(dir, SESSION, TURN, 'bytedcli')).toContain(newToken);
    expect(activeIdentityTurns(dir, SESSION)).toContain(TURN);

    releaseOld(bytedcliGrant(oldToken, now + 3_600_000, { regions: ['cn'] }));
    expect(await oldPublication).toEqual([{ tool: 'bytedcli', state: 'off' }]);

    const afterOldSettled = recallProvenIdentityContent(dir, SESSION, TURN, 'bytedcli');
    expect(afterOldSettled).toContain(newToken);
    expect(afterOldSettled).not.toContain(oldToken);
    expect(activeIdentityTurns(dir, SESSION)).toContain(TURN);
  });

  it('fences a fixed user publication when only the associated union id is revoked', async () => {
    const oldToken = jwt('cn', 7200, 'old-union');
    const newToken = jwt('cn', 7200, 'new-union');
    let releaseOld!: (result: CredentialGrantResult) => void;
    requestGrant.mockImplementationOnce(() => new Promise<CredentialGrantResult>(resolve => { releaseOld = resolve; }));
    requestGrant.mockResolvedValue(bytedcliGrant(newToken, now + 3_600_000, { regions: ['cn'] }));
    const config = fixedConfig('bytedcli');

    const publication = publishTurnCliIdentity({
      botConfig: config,
      sessionDataDir: dir,
      sessionId: SESSION,
      senderOpenId: CALLER,
      turnId: TURN,
      storageModel: 'proven',
      tools: ['bytedcli'],
    });
    await vi.waitFor(() => expect(requestGrant).toHaveBeenCalledTimes(1));
    bumpCliAuthEpoch(FIXED_UNION);
    releaseOld(bytedcliGrant(oldToken, now + 3_600_000, { regions: ['cn'] }));

    expect(await publication).toEqual([{ tool: 'bytedcli', state: 'off' }]);
    expect(recallProvenIdentityContent(dir, SESSION, TURN, 'bytedcli')).toBeUndefined();

    const fresh = await publishTurnCliIdentity({
      botConfig: config,
      sessionDataDir: dir,
      sessionId: SESSION,
      senderOpenId: CALLER,
      turnId: TURN,
      storageModel: 'proven',
      tools: ['bytedcli'],
    });
    expect(fresh).toEqual([{ tool: 'bytedcli', state: 'user' }]);
    const body = recallProvenIdentityContent(dir, SESSION, TURN, 'bytedcli');
    expect(body).toContain(newToken);
    expect(body).not.toContain(oldToken);
  });

  it('rejects renewal after only the associated union id is revoked', async () => {
    requestGrant.mockResolvedValueOnce(bytedcliGrant(jwt('cn', 7200, 'initial'), now + 3_600_000, { regions: ['cn'] }));
    const config = await publishFixedBytecldi();
    const publishedBefore = recallProvenIdentityContent(dir, SESSION, TURN, 'bytedcli');
    expect(publishedBefore).toBeDefined();

    now += 3_600_000 + 1_000;
    bumpCliAuthEpoch(FIXED_UNION);
    const result = await refreshExpiredPlatformBytedcli({
      sessionDataDir: dir,
      sessionId: SESSION,
      turnId: TURN,
      speakerOpenId: CALLER,
      currentPolicy: () => config.triggerUserAuth,
      currentBotConfig: () => config,
      executionStillCurrent: () => true,
      waitMs: 5_000,
    });

    expect(result).toBe('superseded');
    expect(requestGrant).toHaveBeenCalledTimes(1);
    expect(recallProvenIdentityContent(dir, SESSION, TURN, 'bytedcli')).toBe(publishedBefore);
  });

  it('fences a sender-mode publication when only the person union id is revoked', async () => {
    recordPerson(APP, SENDER, SENDER_UNION);
    let release!: (result: CredentialGrantResult) => void;
    requestGrant.mockImplementationOnce(() => new Promise<CredentialGrantResult>(resolve => { release = resolve; }));
    const config = senderConfig('bytedcli');
    const publication = publishTurnCliIdentity({
      botConfig: config,
      sessionDataDir: dir,
      sessionId: SESSION,
      senderOpenId: SENDER,
      turnId: TURN,
      storageModel: 'proven',
      tools: ['bytedcli'],
    });
    await vi.waitFor(() => expect(requestGrant).toHaveBeenCalledTimes(1));
    bumpCliAuthEpoch(SENDER_UNION);
    release(bytedcliGrant(jwt('cn', 7200, 'sender'), now + 3_600_000, {
      unionId: SENDER_UNION, regions: ['cn'],
    }));

    expect(await publication).toEqual([{ tool: 'bytedcli', state: 'off' }]);
    expect(recallProvenIdentityContent(dir, SESSION, TURN, 'bytedcli')).toBeUndefined();
  });
});
