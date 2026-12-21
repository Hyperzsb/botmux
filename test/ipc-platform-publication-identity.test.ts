/**
 * R2 IPC coverage for fixed bot user publications.
 *
 * The wrapper route speaks for the turn caller A while the credential belongs
 * to the fixed bot user B. First read, expiry renewal and regional retry must
 * keep B's credentials and caller A, while an unauthorized live policy,
 * binding, execution or revocation change must be rejected before any new
 * grant is requested.
 */
import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as botRegistry from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { clearActiveIdentityTurns } from '../src/core/active-identity-turns.js';
import { forgetProvenIdentityContent, recallProvenIdentityContent } from '../src/core/cli-identity.js';
import * as attestation from '../src/core/current-actor-attestation.js';
import { setIpcAuthSecret, startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { __resetPlatformAuthorizationRequestForTest } from '../src/core/platform-authorization-request.js';
import { __setPlatformCredentialDepsForTest } from '../src/core/platform-credential-source.js';
import { publishTurnCliIdentity } from '../src/core/turn-cli-identity.js';
import type { DaemonSession } from '../src/core/types.js';
import * as workerPool from '../src/core/worker-pool.js';
import type { CredentialGrantRequest, CredentialGrantResult } from '../src/platform/credential-grant-client.js';
import { bumpCliAuthEpoch } from '../src/services/cli-auth-epoch.js';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';

const SESSION = 's-ipc-platform-publication';
const TURN = 'om_ipc_platform_publication';
const APP = 'cli_ipc_platform_fixture';
const ISSUER = 'cli_ipc_issuer_fixture';
const CALLER = 'ou_ipc_platform_caller';
const FIXED = 'ou_platform_fixed_b';
const FIXED_UNION = 'on_platform_fixed_b';
const OTHER_FIXED = 'ou_platform_other_fixed';
const OTHER_UNION = 'on_platform_other_fixed';
const BINDING = { platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-ipc-fixture' };
const ORIGINAL = 'opaque-original-token';
const RENEWED = 'opaque-renewed-token';

type PlatformTool = 'lark-cli' | 'bytedcli';

let ipc: IpcServerHandle;
let oldDataDir: string;
let dataDir: string;
let now: number;
let originalExpiry: number;
let binding: typeof BINDING;
let liveConfig: botRegistry.BotConfig;
let requestGrant: ReturnType<typeof vi.fn<(req: CredentialGrantRequest) => Promise<CredentialGrantResult>>>;

const ds = {
  session: { sessionId: SESSION, status: 'active', backendType: 'pty' },
  larkAppId: APP,
  chatId: 'oc_ipc_platform_fixture',
  chatType: 'p2p',
  worker: { pid: process.pid, killed: false },
  workerGeneration: 7,
  managedTurnOrigin: { turnId: TURN, callerOpenId: CALLER, capability: 'ab'.repeat(32), dispatchAttempt: 2 },
} as unknown as DaemonSession;

function jwt(region: string, expInSec: number, who: string): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'RS256' })}.${part({ region, who, exp: Math.floor(now / 1000) + expInSec })}.sig`;
}

function fixedConfig(tool: PlatformTool): botRegistry.BotConfig {
  return {
    larkAppId: APP,
    larkAppSecret: 'secret',
    brand: 'feishu',
    larkToolBinding: false,
    triggerUserAuth: parseTriggerUserAuthConfig({ enabled: false }),
    toolIdentity: {
      user: { larkAppId: APP, openId: FIXED, unionId: FIXED_UNION },
      tools: [tool],
      credentialSource: 'platform',
    },
  } as unknown as botRegistry.BotConfig;
}

function withFixedUser(
  base: botRegistry.BotConfig,
  tool: PlatformTool,
  overrides: {
    openId?: string;
    unionId?: string;
    credentialSource?: 'auto' | 'platform' | 'local';
    tools?: PlatformTool[];
    clear?: boolean;
  },
): botRegistry.BotConfig {
  const copy = { ...base } as botRegistry.BotConfig & { toolIdentity?: unknown };
  if (overrides.clear) {
    delete copy.toolIdentity;
    return copy;
  }
  copy.toolIdentity = (fixedConfig(tool) as botRegistry.BotConfig & { toolIdentity?: unknown }).toolIdentity;
  const current = copy.toolIdentity as {
    user: { larkAppId: string; openId: string; unionId: string };
    tools: PlatformTool[];
    credentialSource: string;
  };
  current.user = {
    ...current.user,
    openId: overrides.openId ?? current.user.openId,
    unionId: overrides.unionId ?? current.user.unionId,
  };
  current.tools = overrides.tools ?? current.tools;
  current.credentialSource = overrides.credentialSource ?? current.credentialSource;
  return copy;
}

function larkGrant(token: string, expiresAt: number): CredentialGrantResult {
  return {
    ok: true,
    value: {
      tool: 'lark-cli',
      unionId: FIXED_UNION,
      expiresAt,
      variables: { LARKSUITE_CLI_APP_ID: ISSUER, LARKSUITE_CLI_USER_ACCESS_TOKEN: token },
    },
  };
}

function bytedcliGrant(
  token: string,
  expiresAt: number,
  opts: { regions?: string[]; extraVariables?: Record<string, string> } = {},
): CredentialGrantResult {
  return {
    ok: true,
    value: {
      tool: 'bytedcli',
      unionId: FIXED_UNION,
      expiresAt,
      variables: { BYTEDCLI_USER_CLOUD_JWT: token, ...(opts.extraVariables ?? {}) },
      ...(opts.regions ? { cloudJwtRegions: opts.regions as Array<'cn' | 'i18n' | 'i18nbd' | 'tx'> } : {}),
    },
  };
}

const published = () => recallProvenIdentityContent(dataDir, SESSION, TURN, 'lark-cli');

async function publishFixed(tool: PlatformTool, grant: CredentialGrantResult): Promise<botRegistry.BotConfig> {
  liveConfig = fixedConfig(tool);
  requestGrant.mockResolvedValueOnce(grant);
  const outcomes = await publishTurnCliIdentity({
    botConfig: liveConfig,
    sessionDataDir: dataDir,
    sessionId: SESSION,
    senderOpenId: CALLER,
    turnId: TURN,
    storageModel: 'proven',
    tools: [tool],
  });
  expect(outcomes).toEqual([{ tool, state: 'user' }]);
  return liveConfig;
}

async function askIdentity(tool: PlatformTool, region?: string) {
  const response = await fetch(`http://127.0.0.1:${ipc.port}/api/current-execution-identity`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: SESSION, tool, ...(region ? { region } : {}) }),
  });
  return { status: response.status, body: await response.json() };
}

beforeEach(async () => {
  oldDataDir = config.session.dataDir;
  dataDir = config.session.dataDir = mkdtempSync(join(tmpdir(), 'ipc-platform-publication-'));
  now = Date.now();
  originalExpiry = now + 600_000;
  binding = BINDING;
  liveConfig = fixedConfig('lark-cli');
  ds.workerGeneration = 7;
  ds.worker = { pid: process.pid, killed: false };
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.spyOn(botRegistry, 'getBot').mockImplementation(() => ({ config: liveConfig }) as ReturnType<typeof botRegistry.getBot>);
  vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === SESSION ? ds : undefined);
  vi.spyOn(workerPool, 'identityModelRefusalReason').mockReturnValue(undefined);
  vi.spyOn(workerPool, 'identityStorageModelForDaemonSession').mockReturnValue('proven');
  vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockResolvedValue({ ok: true, peer: { pid: process.pid, procStart: '1' } });
  vi.spyOn(attestation, 'attestCurrentExecutionLoopbackPeer').mockImplementation(() => ({
    ds,
    turnId: TURN,
    generation: ds.workerGeneration,
    dispatchAttempt: ds.managedTurnOrigin!.dispatchAttempt,
    capability: ds.managedTurnOrigin!.capability,
    workerPid: process.pid,
    workerProcStart: '1',
    processIdentities: [],
  }));
  requestGrant = vi.fn();
  __setPlatformCredentialDepsForTest({
    readBinding: () => binding,
    resolveUnionId: async () => FIXED_UNION,
    requestGrant,
  });
  setIpcAuthSecret('ipc-platform-publication-fixture');
  ipc = await startIpcServer({ host: '127.0.0.1', port: 0, authRequired: true });
});

afterEach(async () => {
  await ipc?.close();
  setIpcAuthSecret(null);
  __resetPlatformAuthorizationRequestForTest();
  __setPlatformCredentialDepsForTest(null);
  vi.restoreAllMocks();
  forgetProvenIdentityContent(dataDir, SESSION);
  clearActiveIdentityTurns(dataDir, SESSION);
  config.session.dataDir = oldDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

describe('R2: IPC fixed bot user identity publication', () => {
  it('keeps fixed user B across first read and expiry renewal for lark-cli', async () => {
    await publishFixed('lark-cli', larkGrant(ORIGINAL, originalExpiry));
    expect(requestGrant).toHaveBeenCalledTimes(1);
    expect(requestGrant.mock.calls[0][0]).toEqual({
      tool: 'lark-cli', unionId: FIXED_UNION, appId: APP, sessionId: SESSION, turnId: TURN,
    });

    const first = await askIdentity('lark-cli');
    expect(first).toMatchObject({ status: 200, body: { status: 'verified', tool: 'lark-cli' } });
    expect(first.body.env).toContain(ORIGINAL);
    expect(first.body.env).toContain("BOTMUX_IDENTITY_OPEN_ID='ou_platform_fixed_b'");
    expect(first.body.env).not.toContain(CALLER);
    expect(requestGrant).toHaveBeenCalledTimes(1);

    now = originalExpiry - 120_000;
    requestGrant.mockResolvedValueOnce(larkGrant(RENEWED, now + 3_600_000));
    const second = await askIdentity('lark-cli');
    expect(second).toMatchObject({ status: 200, body: { status: 'verified', tool: 'lark-cli' } });
    expect(second.body.env).toContain(RENEWED);
    expect(second.body.env).not.toContain(ORIGINAL);
    expect(second.body.env).toContain("BOTMUX_IDENTITY_OPEN_ID='ou_platform_fixed_b'");
    expect(second.body.env).not.toContain(CALLER);
    expect(requestGrant).toHaveBeenCalledTimes(2);
    expect(requestGrant.mock.calls[1][0]).toEqual({
      tool: 'lark-cli', unionId: FIXED_UNION, appId: APP, sessionId: SESSION, turnId: TURN,
    });
  });

  interface LiveChange {
    liveConfig?: botRegistry.BotConfig;
    binding?: typeof BINDING;
    revoke?: () => void;
    expectedReason: string;
  }

  const liveChanges: Array<[string, (config: botRegistry.BotConfig) => LiveChange]> = [
    ['a switched fixed user', config => ({
      liveConfig: withFixedUser(config, 'lark-cli', { openId: OTHER_FIXED, unionId: OTHER_UNION }),
      expectedReason: 'lineage_unproven',
    })],
    ['a cleared fixed user', config => ({
      liveConfig: withFixedUser(config, 'lark-cli', { clear: true }),
      expectedReason: 'lineage_unproven',
    })],
    ['a local credential source', config => ({
      liveConfig: withFixedUser(config, 'lark-cli', { credentialSource: 'local' }),
      expectedReason: 'lineage_unproven',
    })],
    ['a fixed user without lark-cli', config => ({
      liveConfig: withFixedUser(config, 'lark-cli', { tools: ['bytedcli'] }),
      expectedReason: 'lineage_unproven',
    })],
    ['a replaced machine binding', () => ({
      binding: { ...BINDING, machineId: 'm-replaced' },
      expectedReason: 'lineage_unproven',
    })],
    ['a revoked fixed user', () => ({
      revoke: () => { bumpCliAuthEpoch(FIXED); },
      expectedReason: 'identity_material_unavailable',
    })],
    ['a revoked associated union id', () => ({
      revoke: () => { bumpCliAuthEpoch(FIXED_UNION); },
      expectedReason: 'lineage_unproven',
    })],
  ];

  it.each(liveChanges)('refuses the first read after %s', async (_label, arrange) => {
    const config = await publishFixed('lark-cli', larkGrant(ORIGINAL, originalExpiry));
    const change = arrange(config);
    if (change.liveConfig) liveConfig = change.liveConfig;
    if (change.binding) binding = change.binding;
    change.revoke?.();
    const callsBefore = requestGrant.mock.calls.length;

    const response = await askIdentity('lark-cli');
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ status: 'blocked', reason: change.expectedReason });
    expect(JSON.stringify(response)).not.toContain(ORIGINAL);
    expect(requestGrant).toHaveBeenCalledTimes(callsBefore);
  });

  const inFlightChanges: Array<[string, (config: botRegistry.BotConfig) => {
    mutate: () => void;
    expectedPublished: 'unchanged' | 'cleared';
  }]> = [
    ['switching the fixed user', config => ({
      mutate: () => { liveConfig = withFixedUser(config, 'lark-cli', { openId: OTHER_FIXED, unionId: OTHER_UNION }); },
      expectedPublished: 'unchanged',
    })],
    ['clearing the fixed user', config => ({
      mutate: () => { liveConfig = withFixedUser(config, 'lark-cli', { clear: true }); },
      expectedPublished: 'unchanged',
    })],
    ['replacing the machine binding', () => ({
      mutate: () => { binding = { ...BINDING, machineId: 'm-in-flight' }; },
      expectedPublished: 'unchanged',
    })],
    ['revoking the fixed user', () => ({
      mutate: () => { bumpCliAuthEpoch(FIXED); },
      expectedPublished: 'cleared',
    })],
    ['revoking the associated union id', () => ({
      mutate: () => { bumpCliAuthEpoch(FIXED_UNION); },
      expectedPublished: 'unchanged',
    })],
    ['ending the execution', () => ({
      mutate: () => { ds.workerGeneration += 1; },
      expectedPublished: 'unchanged',
    })],
  ];

  it.each(inFlightChanges)('discards an in-flight renewal after %s', async (_label, arrange) => {
    const config = await publishFixed('lark-cli', larkGrant(ORIGINAL, originalExpiry));
    const before = published();
    expect(before).toContain(ORIGINAL);
    now = originalExpiry - 120_000;
    let finish!: (result: CredentialGrantResult) => void;
    requestGrant.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = askIdentity('lark-cli');
    await vi.waitFor(() => expect(requestGrant).toHaveBeenCalledTimes(2));
    const change = arrange(config);
    change.mutate();

    finish(larkGrant(RENEWED, now + 3_600_000));
    const response = await pending;
    expect(response).toMatchObject({ status: 403, body: { status: 'blocked', reason: 'lineage_unproven' } });
    expect(JSON.stringify(response)).not.toContain(RENEWED);
    expect(requestGrant).toHaveBeenCalledTimes(2);
    if (change.expectedPublished === 'cleared') {
      expect(published()).toBeUndefined();
    } else {
      expect(published()).toBe(before);
      expect(published()).not.toContain(RENEWED);
    }
  });

  it('keeps fixed user B across bytedcli renewal and regional retry', async () => {
    const initialJwt = jwt('cn', 7200, 'initial');
    await publishFixed('bytedcli', bytedcliGrant(initialJwt, now + 3_600_000, { regions: ['cn', 'i18n'] }));
    expect(requestGrant).toHaveBeenCalledTimes(1);
    expect(requestGrant.mock.calls[0][0]).toEqual({
      tool: 'bytedcli', unionId: FIXED_UNION, appId: APP, sessionId: SESSION, turnId: TURN,
    });

    const first = await askIdentity('bytedcli');
    expect(first).toMatchObject({ status: 200, body: { status: 'verified', tool: 'bytedcli' } });
    expect(first.body.env).toContain(initialJwt);
    expect(first.body.env).toContain("BOTMUX_IDENTITY_OPEN_ID='ou_platform_fixed_b'");
    expect(first.body.env).not.toContain(CALLER);
    expect(requestGrant).toHaveBeenCalledTimes(1);

    now += 3_600_001;
    const renewedJwt = jwt('cn', 7200, 'renewed');
    requestGrant.mockResolvedValueOnce(bytedcliGrant(renewedJwt, now + 3_600_000, { regions: ['cn', 'i18n'] }));
    const second = await askIdentity('bytedcli', 'cn');
    expect(second).toMatchObject({ status: 200, body: { status: 'verified', tool: 'bytedcli' } });
    expect(second.body.env).toContain(renewedJwt);
    expect(second.body.env).not.toContain(initialJwt);
    expect(second.body.env).toContain("BOTMUX_IDENTITY_OPEN_ID='ou_platform_fixed_b'");
    expect(requestGrant).toHaveBeenCalledTimes(2);
    expect(requestGrant.mock.calls[1][0]).toEqual({
      tool: 'bytedcli', unionId: FIXED_UNION, appId: APP, sessionId: SESSION, turnId: TURN, cloudJwtRegions: [],
    });

    const regionalJwt = jwt('i18n', 7200, 'regional');
    requestGrant.mockResolvedValueOnce(bytedcliGrant(renewedJwt, now + 3_600_000, {
      regions: ['i18n'],
      extraVariables: { BYTEDCLI_USER_CLOUD_JWT_I18N: regionalJwt },
    }));
    const regional = await askIdentity('bytedcli', 'i18n');
    expect(regional).toMatchObject({ status: 200, body: { status: 'verified', tool: 'bytedcli' } });
    expect(regional.body.env).toContain(`BOTMUX_IDENTITY_CLOUD_JWT_I18N='${regionalJwt}'`);
    expect(regional.body.env).toContain(renewedJwt);
    expect(regional.body.env).toContain("BOTMUX_IDENTITY_OPEN_ID='ou_platform_fixed_b'");
    expect(regional.body.env).not.toContain(CALLER);
    expect(requestGrant).toHaveBeenCalledTimes(3);
    expect(requestGrant.mock.calls[2][0]).toEqual({
      tool: 'bytedcli', unionId: FIXED_UNION, appId: APP, sessionId: SESSION, turnId: TURN, cloudJwtRegions: ['i18n'],
    });
  });
});
