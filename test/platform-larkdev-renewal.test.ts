/**
 * Platform-granted larkdev identity: per-site JWT validation, earliest-expiry
 * renewal (site JWT or grant deadline), merge, refusals and publication fences.
 *
 * N11② acceptance: platform larkdev checks each site JWT and the grant deadline
 * per site; a changed binding, revoked auth epoch, delegation, policy change or
 * replaced publication supersedes the publication; an expired identity whose
 * renewal fails is refused (503) instead of being handed to the wrapper.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as botRegistry from '../src/bot-registry.js';
import { config } from '../src/config.js';
import {
  forgetProvenIdentityContent,
  recallProvenIdentityContent,
  writeSessionIdentity,
} from '../src/core/cli-identity.js';
import * as attestation from '../src/core/current-actor-attestation.js';
import { daemonIpcAuthHeaders } from '../src/core/daemon-ipc-auth.js';
import { setIpcAuthSecret, startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { clearLarkToolDelegations, rememberLarkToolDelegation } from '../src/core/lark-tool-delegation.js';
import { __resetPlatformAuthorizationRequestForTest } from '../src/core/platform-authorization-request.js';
import {
  __setPlatformCredentialDepsForTest,
  larkdevSiteJwtExpiry,
} from '../src/core/platform-credential-source.js';
import {
  larkdevEnvExpired,
  platformLarkdevAuthorization,
  refreshPlatformLarkdevGrant,
} from '../src/core/platform-larkdev-identity-renewal.js';
import { publishTurnCliIdentity } from '../src/core/turn-cli-identity.js';
import type { DaemonSession } from '../src/core/types.js';
import * as workerPool from '../src/core/worker-pool.js';
import type { CredentialGrantRequest, CredentialGrantResult } from '../src/platform/credential-grant-client.js';
import * as credentialRequestClient from '../src/platform/credential-request-client.js';
import { bumpCliAuthEpoch } from '../src/services/cli-auth-epoch.js';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import { BYTECLOUD_USER_JWT_ENV_BY_SITE, type ByteCloudUserSite } from '../src/utils/bytecloud-sites.js';

const APP = 'cli_bot_larkdev';
const SESSION = 's-larkdev-renewal';
const TURN = 'om_larkdev_renewal';
const SENDER = 'ou_larkdev_sender';
const UNION = 'on_larkdev_sender';
const BINDING = { platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-larkdev' };
const MINUTE = 60_000;

function siteJwt(region: string, expMs: number): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'RS256' })}.${part({ region, exp: Math.floor(expMs / 1000) })}.sig`;
}

function larkdevGrant(
  jwts: Partial<Record<ByteCloudUserSite, string>>,
  expiresAt: number,
  unionId = UNION,
): CredentialGrantResult {
  const variables: Record<string, string> = {};
  for (const [site, jwt] of Object.entries(jwts)) {
    if (jwt) variables[BYTECLOUD_USER_JWT_ENV_BY_SITE[site as ByteCloudUserSite]] = jwt;
  }
  return { ok: true, value: { tool: 'larkdev', unionId, expiresAt, variables } };
}

describe('larkdev site JWT validation', () => {
  const now = 1_800_000_000_000;
  const future = now + 60_000;

  it('accepts a well-formed, unexpired JWT claiming the site partition', () => {
    expect(larkdevSiteJwtExpiry('cn', siteJwt('cn', future), now)).toBe(Math.floor(future / 1000) * 1000);
    expect(larkdevSiteJwtExpiry('i18n-tt', siteJwt('i18n', future), now)).toBeDefined();
    expect(larkdevSiteJwtExpiry('i18n-bd', siteJwt('i18nbd', future), now)).toBeDefined();
    expect(larkdevSiteJwtExpiry('eu-ttp', siteJwt('i18n', future), now)).toBeDefined();
    expect(larkdevSiteJwtExpiry('us-ttp', siteJwt('tx', future), now)).toBeDefined();
  });

  it.each([
    ['malformed', 'not-a-jwt'],
    ['two parts', 'a.b'],
    ['non-base64url', 'a.b$c.d'],
    ['wrong region', siteJwt('tx', future)],
    ['expired', siteJwt('cn', now - 1_000)],
    ['missing exp', (() => {
      const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
      return `${part({ alg: 'RS256' })}.${part({ region: 'cn' })}.sig`;
    })()],
  ] as const)('rejects a %s JWT', (_label, jwt) => {
    expect(larkdevSiteJwtExpiry('cn', jwt, now)).toBeUndefined();
  });

  it('rejects a missing JWT', () => {
    expect(larkdevSiteJwtExpiry('cn', undefined, now)).toBeUndefined();
    expect(larkdevSiteJwtExpiry('cn', '', now)).toBeUndefined();
  });
});

describe('platform larkdev renewal', () => {
  let dir: string;
  let now: number;
  let binding: typeof BINDING | null;
  let botConfig: botRegistry.BotConfig;
  const requestGrant = vi.fn<(req: CredentialGrantRequest) => Promise<CredentialGrantResult>>();

  const policy = (overrides: Record<string, unknown> = {}) => parseTriggerUserAuthConfig({
    enabled: true, tools: ['larkdev'], credentialSource: 'platform', ...overrides,
  }) ?? undefined;
  const publish = async (grant: CredentialGrantResult, turnId = TURN, sender = SENDER) => {
    requestGrant.mockResolvedValueOnce(grant);
    return publishTurnCliIdentity({
      botConfig, sessionDataDir: dir, sessionId: SESSION, senderOpenId: sender, turnId,
      storageModel: 'proven', privateChat: true,
    });
  };
  const refresh = (overrides: Partial<Parameters<typeof refreshPlatformLarkdevGrant>[0]> = {}) =>
    refreshPlatformLarkdevGrant({
      sessionDataDir: dir, sessionId: SESSION, turnId: TURN, speakerOpenId: SENDER,
      currentPolicy: () => botConfig.triggerUserAuth,
      executionStillCurrent: () => true,
      waitMs: 1_000,
      ...overrides,
    });
  const published = (turnId = TURN) => recallProvenIdentityContent(dir, SESSION, turnId, 'larkdev');

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'platform-larkdev-renewal-'));
    now = 1_800_000_000_000;
    binding = { ...BINDING };
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    botConfig = {
      larkAppId: APP, larkAppSecret: 'secret', brand: 'feishu', larkToolBinding: false,
      triggerUserAuth: policy(),
    } as unknown as botRegistry.BotConfig;
    requestGrant.mockReset();
    __setPlatformCredentialDepsForTest({
      readBinding: () => binding,
      resolveUnionId: async () => UNION,
      requestGrant,
    });
  });

  afterEach(() => {
    __setPlatformCredentialDepsForTest(null);
    clearLarkToolDelegations(dir, SESSION);
    forgetProvenIdentityContent(dir, SESSION);
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('renews before the earliest site JWT expires and publishes the fresh per-site JWTs', async () => {
    const oldCn = siteJwt('cn', now + 30 * MINUTE);
    const oldBd = siteJwt('i18nbd', now + 4 * MINUTE);
    const out = await publish(larkdevGrant({ cn: oldCn, 'i18n-bd': oldBd }, now + 30 * MINUTE));
    expect(out.find(o => o.tool === 'larkdev')?.state).toBe('user');
    expect(published()).toContain(oldBd);

    const newCn = siteJwt('cn', now + 2 * 60 * MINUTE);
    const newBd = siteJwt('i18nbd', now + 2 * 60 * MINUTE);
    requestGrant.mockResolvedValueOnce(larkdevGrant({ cn: newCn, 'i18n-bd': newBd }, now + 2 * 60 * MINUTE));
    expect(await refresh()).toBe('ready');
    expect(requestGrant).toHaveBeenCalledTimes(2);
    expect(requestGrant).toHaveBeenLastCalledWith(
      { tool: 'larkdev', unionId: UNION, appId: APP, sessionId: SESSION, turnId: TURN },
      expect.anything(),
    );
    const body = published()!;
    expect(body).toContain(newCn);
    expect(body).toContain(newBd);
    expect(body).not.toContain(oldCn);
    expect(body).not.toContain(oldBd);
    expect(larkdevEnvExpired(body)).toBe(false);

    // Fresh again: another refresh reuses the publication without a grant call.
    expect(await refresh()).toBe('ready');
    expect(requestGrant).toHaveBeenCalledTimes(2);
  });

  it('caps a site by the grant deadline and renews when the grant expires first', async () => {
    const jwt = siteJwt('cn', now + 60 * MINUTE);
    await publish(larkdevGrant({ cn: jwt }, now + 4 * MINUTE));
    requestGrant.mockResolvedValueOnce(larkdevGrant({ cn: jwt }, now + 60 * MINUTE));
    expect(await refresh()).toBe('ready');
    expect(requestGrant).toHaveBeenCalledTimes(2);
    // Same JWT but a later grant deadline extends the effective expiry.
    expect(await refresh()).toBe('ready');
    expect(requestGrant).toHaveBeenCalledTimes(2);
    now += 40 * MINUTE;
    expect(await refresh()).toBe('ready');
    expect(requestGrant).toHaveBeenCalledTimes(2);
  });

  it('rejects a fresh JWT whose grant deadline is already past, even when the JWT is long-lived', async () => {
    const oldJwt = siteJwt('cn', now + 4 * MINUTE);
    await publish(larkdevGrant({ cn: oldJwt }, now + 30 * MINUTE));
    now += 5 * MINUTE;
    const freshJwt = siteJwt('cn', now + 60 * MINUTE);
    requestGrant.mockResolvedValueOnce(larkdevGrant({ cn: freshJwt }, now - 1_000));
    expect(await refresh()).toBe('unavailable');
    const retained = published()!;
    expect(retained).toContain(oldJwt);
    expect(retained).not.toContain(freshJwt);
    expect(larkdevEnvExpired(retained)).toBe(true);
  });

  it('retains a still-valid old site while adopting a newer fresh site and dropping dead ones', async () => {
    const oldCn = siteJwt('cn', now + 30 * MINUTE);
    const oldBd = siteJwt('i18nbd', now + 20 * MINUTE);
    await publish(larkdevGrant({ cn: oldCn, 'i18n-bd': oldBd }, now + 30 * MINUTE));
    now += 16 * MINUTE; // i18n-bd is within five minutes of expiry
    const newCn = siteJwt('cn', now + 2 * 60 * MINUTE);
    const deadBd = siteJwt('i18nbd', now - 1_000);
    requestGrant.mockResolvedValueOnce(larkdevGrant({
      cn: newCn, 'i18n-bd': deadBd, 'us-ttp': 'not-a-jwt',
    }, now + 2 * 60 * MINUTE));
    expect(await refresh()).toBe('ready');
    const body = published()!;
    expect(body).toContain(newCn);
    expect(body).toContain(oldBd);
    expect(body).not.toContain(oldCn);
    expect(body).not.toContain(deadBd);
    expect(body).not.toContain('not-a-jwt');
    expect(larkdevEnvExpired(body)).toBe(false);
  });

  it('caps a retained site by a shorter fresh grant deadline and renews again after it passes', async () => {
    const oldCn = siteJwt('cn', now + 60 * MINUTE);
    const oldBd = siteJwt('i18nbd', now + 4 * MINUTE);
    await publish(larkdevGrant({ cn: oldCn, 'i18n-bd': oldBd }, now + 60 * MINUTE));
    now += 5 * MINUTE;
    const freshCn = siteJwt('cn', now + 60 * MINUTE);
    requestGrant.mockResolvedValueOnce(larkdevGrant({ cn: freshCn }, now + 10 * MINUTE));
    expect(await refresh()).toBe('ready');
    expect(requestGrant).toHaveBeenCalledTimes(2);
    const body = published()!;
    // The fresh grant's deadline is earlier than the retained site's JWT, so
    // the old site is kept only until that deadline; the fresh JWT is not
    // adopted for a shorter term and the expired site is dropped.
    expect(body).toContain(oldCn);
    expect(body).not.toContain(freshCn);
    expect(body).not.toContain(oldBd);
    now += 11 * MINUTE;
    const nextCn = siteJwt('cn', now + 60 * MINUTE);
    requestGrant.mockResolvedValueOnce(larkdevGrant({ cn: nextCn }, now + 60 * MINUTE));
    expect(await refresh()).toBe('ready');
    expect(requestGrant).toHaveBeenCalledTimes(3);
    expect(published()).toContain(nextCn);
    expect(published()).not.toContain(oldCn);
  });

  it('keeps a still-valid identity during a transient outage and refuses once it expires', async () => {
    const oldJwt = siteJwt('cn', now + 8 * MINUTE);
    await publish(larkdevGrant({ cn: oldJwt }, now + 30 * MINUTE));
    now += 4 * MINUTE;
    requestGrant.mockResolvedValue({ ok: false, reason: 'network', error: 'fixture unavailable' });
    expect(await refresh()).toBe('ready');
    expect(published()).toContain(oldJwt);
    now += 4 * MINUTE; // JWT now expired
    expect(await refresh()).toBe('unavailable');
    expect(larkdevEnvExpired(published())).toBe(true);
  });

  it.each([
    ['forbidden', 'denied'],
    ['not_teammate', 'denied'],
    ['not_authorized', 'not_authorized'],
    ['consent_missing', 'consent_missing'],
  ] as const)('surfaces platform refusal %s as %s', async (reason, expected) => {
    const oldJwt = siteJwt('cn', now + 4 * MINUTE);
    await publish(larkdevGrant({ cn: oldJwt }, now + 30 * MINUTE));
    requestGrant.mockResolvedValueOnce({ ok: false, reason, error: 'fixture refusal' });
    expect(await refresh()).toBe(expected);
  });

  it('supersedes on binding change, revocation, delegation, policy change, execution end or speaker mismatch', async () => {
    const jwt = siteJwt('cn', now + 4 * MINUTE);
    const cases: Array<[string, () => void, () => Promise<string>]> = [
      ['binding changed', () => { binding = { ...BINDING, machineId: 'm-other' }; }, () => refresh()],
      ['policy changed', () => { botConfig = { ...botConfig, triggerUserAuth: policy({ tools: ['bytedcli'] }) } as botRegistry.BotConfig; }, () => refresh()],
      ['source became local', () => { botConfig = { ...botConfig, triggerUserAuth: policy({ credentialSource: 'local' }) } as botRegistry.BotConfig; }, () => refresh()],
      ['delegated turn', () => {
        rememberLarkToolDelegation(dir, SESSION, TURN, {
          credentialOpenId: SENDER, unionId: UNION, tools: ['larkdev'], dispatchRoot: 'dr-fixture',
        });
      }, () => refresh()],
      ['execution ended', () => {}, () => refresh({ executionStillCurrent: () => false })],
      ['speaker mismatch', () => {}, () => refresh({ speakerOpenId: 'ou_someone_else' })],
    ];
    for (const [label, mutate, run] of cases) {
      binding = { ...BINDING };
      botConfig = { ...botConfig, triggerUserAuth: policy() } as botRegistry.BotConfig;
      clearLarkToolDelegations(dir, SESSION);
      forgetProvenIdentityContent(dir, SESSION);
      requestGrant.mockReset();
      await publish(larkdevGrant({ cn: jwt }, now + 30 * MINUTE));
      const before = published();
      mutate();
      expect(await run(), label).toBe('superseded');
      expect(published(), label).toBe(before);
    }
  });

  it('discards an in-flight renewal when the publication is revoked meanwhile', async () => {
    const oldJwt = siteJwt('cn', now + 4 * MINUTE);
    await publish(larkdevGrant({ cn: oldJwt }, now + 30 * MINUTE));
    const before = published();
    let finish!: (result: CredentialGrantResult) => void;
    requestGrant.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = refresh();
    await vi.waitFor(() => expect(requestGrant).toHaveBeenCalledTimes(2));
    bumpCliAuthEpoch(SENDER);
    finish(larkdevGrant({ cn: siteJwt('cn', now + 60 * MINUTE) }, now + 60 * MINUTE));
    expect(await pending).toBe('superseded');
    expect(published()).toBe(undefined);
    expect(before).toContain(oldJwt);
  });

  it('replaces the publication on republish and leaves the old entry untracked', async () => {
    const oldJwt = siteJwt('cn', now + 4 * MINUTE);
    await publish(larkdevGrant({ cn: oldJwt }, now + 30 * MINUTE));
    const replacementJwt = siteJwt('cn', now + 60 * MINUTE);
    writeSessionIdentity(dir, SESSION, { tool: 'larkdev', cloudJwts: { cn: replacementJwt }, turnId: TURN, openId: SENDER }, 'proven');
    expect(await refresh()).toBe('untracked');
    expect(published()).toContain(replacementJwt);
  });

  it('exposes the original principal fence to provider authorization', async () => {
    await publish(larkdevGrant({ cn: siteJwt('cn', now + 30 * MINUTE) }, now + 30 * MINUTE));
    const args = {
      sessionDataDir: dir, sessionId: SESSION, turnId: TURN, speakerOpenId: SENDER,
      currentPolicy: () => botConfig.triggerUserAuth,
      executionStillCurrent: () => true,
    };
    const authorization = platformLarkdevAuthorization(args);
    expect(authorization).toBeDefined();
    expect(authorization!.unionId).toBe(UNION);
    expect(authorization!.stillAllowed()).toBe(true);
    expect(platformLarkdevAuthorization({ ...args, speakerOpenId: 'ou_other' })!.stillAllowed()).toBe(false);
    botConfig = { ...botConfig, triggerUserAuth: policy({ credentialSource: 'local' }) } as botRegistry.BotConfig;
    expect(authorization!.stillAllowed()).toBe(false);
  });
});

describe('platform larkdev over the daemon IPC', () => {
  let ipc: IpcServerHandle;
  let oldDataDir: string;
  let dataDir: string;
  let now: number;
  let binding: typeof BINDING | null;
  let botConfig: botRegistry.BotConfig;
  const secret = 'larkdev-renewal-ipc-fixture';
  const requestGrant = vi.fn<(req: CredentialGrantRequest) => Promise<CredentialGrantResult>>();
  const ds = {
    session: { sessionId: SESSION, status: 'active', backendType: 'pty' },
    larkAppId: APP, chatId: 'oc_larkdev_fixture', chatType: 'p2p',
    worker: { pid: process.pid, killed: false }, workerGeneration: 7,
    managedTurnOrigin: { turnId: TURN, callerOpenId: SENDER, capability: 'ba'.repeat(32), dispatchAttempt: 3 },
  } as unknown as DaemonSession;

  const policy = (tools: string[] = ['larkdev']) => parseTriggerUserAuthConfig({
    enabled: true, tools, credentialSource: 'platform',
  }) ?? undefined;
  const publish = async (grant: CredentialGrantResult, tool: 'bytedcli' | 'larkdev' = 'larkdev') => {
    requestGrant.mockResolvedValueOnce(grant);
    await publishTurnCliIdentity({
      botConfig, sessionDataDir: dataDir, sessionId: SESSION, senderOpenId: SENDER, turnId: TURN,
      storageModel: 'proven', privateChat: true, tools: [tool],
    });
  };
  const published = () => recallProvenIdentityContent(dataDir, SESSION, TURN, 'larkdev');
  const askIdentity = async () => {
    const response = await fetch(`http://127.0.0.1:${ipc.port}/api/current-execution-identity`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: SESSION, tool: 'larkdev' }),
    });
    return { status: response.status, body: await response.json() };
  };
  const askAuth = async (provider = 'bytedcli') => {
    const path = `/api/sessions/${SESSION}/auth-request`;
    const response = await fetch(`http://127.0.0.1:${ipc.port}${path}`, {
      method: 'POST',
      headers: daemonIpcAuthHeaders({ secret, port: ipc.port, method: 'POST', path, headers: { 'content-type': 'application/json' } }),
      body: JSON.stringify({ provider, originTurnId: TURN,
        originCapability: ds.managedTurnOrigin!.capability, originDispatchAttempt: ds.managedTurnOrigin!.dispatchAttempt }),
    });
    return { status: response.status, body: await response.json() };
  };

  beforeEach(async () => {
    oldDataDir = config.session.dataDir;
    dataDir = config.session.dataDir = mkdtempSync(join(tmpdir(), 'platform-larkdev-ipc-'));
    now = 1_800_000_000_000;
    binding = { ...BINDING };
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    botConfig = {
      larkAppId: APP, larkAppSecret: 'secret', brand: 'feishu', larkToolBinding: false,
      triggerUserAuth: policy(),
    } as unknown as botRegistry.BotConfig;
    vi.spyOn(botRegistry, 'getBot').mockImplementation(() => ({ config: botConfig }) as ReturnType<typeof botRegistry.getBot>);
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === SESSION ? ds : undefined);
    vi.spyOn(workerPool, 'identityModelRefusalReason').mockReturnValue(undefined);
    vi.spyOn(workerPool, 'identityStorageModelForDaemonSession').mockReturnValue('proven');
    vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockResolvedValue({ ok: true, peer: { pid: process.pid, procStart: '1' } });
    vi.spyOn(attestation, 'attestCurrentExecutionLoopbackPeer').mockImplementation(() => ({
      ds, turnId: TURN, generation: ds.workerGeneration, dispatchAttempt: ds.managedTurnOrigin!.dispatchAttempt,
      capability: ds.managedTurnOrigin!.capability, workerPid: process.pid, workerProcStart: '1', processIdentities: [],
    }));
    requestGrant.mockReset();
    __setPlatformCredentialDepsForTest({
      readBinding: () => binding,
      resolveUnionId: async () => UNION,
      requestGrant,
    });
    __resetPlatformAuthorizationRequestForTest();
    setIpcAuthSecret(secret);
    ipc = await startIpcServer({ host: '127.0.0.1', port: 0, authRequired: true });
  });

  afterEach(async () => {
    await ipc?.close();
    setIpcAuthSecret(null);
    __resetPlatformAuthorizationRequestForTest();
    __setPlatformCredentialDepsForTest(null);
    clearLarkToolDelegations(dataDir, SESSION);
    forgetProvenIdentityContent(dataDir, SESSION);
    vi.restoreAllMocks();
    config.session.dataDir = oldDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('renews a near-expiry larkdev identity in place before serving it', async () => {
    const oldJwt = siteJwt('cn', now + 4 * MINUTE);
    await publish(larkdevGrant({ cn: oldJwt }, now + 30 * MINUTE));
    const freshJwt = siteJwt('cn', now + 60 * MINUTE);
    requestGrant.mockResolvedValueOnce(larkdevGrant({ cn: freshJwt }, now + 60 * MINUTE));
    const answer = await askIdentity();
    expect(answer.status).toBe(200);
    expect(answer.body.env).toContain(freshJwt);
    expect(answer.body.env).not.toContain(oldJwt);
    expect(requestGrant).toHaveBeenCalledTimes(2);
    expect(requestGrant).toHaveBeenLastCalledWith(
      { tool: 'larkdev', unionId: UNION, appId: APP, sessionId: SESSION, turnId: TURN },
      expect.anything(),
    );
  });

  it('refuses with 503 when the larkdev JWT expired and renewal fails', async () => {
    const oldJwt = siteJwt('cn', now + 4 * MINUTE);
    await publish(larkdevGrant({ cn: oldJwt }, now + 30 * MINUTE));
    now += 5 * MINUTE;
    requestGrant.mockResolvedValue({ ok: false, reason: 'network', error: 'fixture unavailable' });
    const answer = await askIdentity();
    expect(answer).toMatchObject({ status: 503, body: { reason: 'bytecloud_grant_unavailable' } });
    expect(JSON.stringify(answer)).not.toContain(oldJwt);
  });

  it('refuses a delegated larkdev turn whose JWT expired instead of handing it to the wrapper', async () => {
    const oldJwt = siteJwt('cn', now + 4 * MINUTE);
    requestGrant.mockResolvedValueOnce(larkdevGrant({ cn: oldJwt }, now + 30 * MINUTE));
    const outcomes = await publishTurnCliIdentity({
      botConfig, sessionDataDir: dataDir, sessionId: SESSION, senderOpenId: SENDER, turnId: TURN,
      storageModel: 'proven', privateChat: true, tools: ['larkdev'],
      delegatedIdentity: {
        targetOpenId: SENDER, credentialOpenId: SENDER, unionId: UNION, tools: ['larkdev'], dispatchRoot: 'dr-fixture',
      },
    });
    expect(outcomes.find(o => o.tool === 'larkdev')?.state).toBe('user');
    expect(published()).toContain(oldJwt);
    now += 5 * MINUTE;
    const answer = await askIdentity();
    expect(answer).toMatchObject({ status: 503, body: { reason: 'bytecloud_grant_unavailable' } });
    expect(JSON.stringify(answer)).not.toContain(oldJwt);
    expect(requestGrant).toHaveBeenCalledTimes(1);
  });

  it('refuses with 403 when the platform denies larkdev renewal', async () => {
    const oldJwt = siteJwt('cn', now + 4 * MINUTE);
    await publish(larkdevGrant({ cn: oldJwt }, now + 30 * MINUTE));
    requestGrant.mockResolvedValueOnce({ ok: false, reason: 'forbidden', error: 'fixture denied' });
    expect(await askIdentity()).toMatchObject({ status: 403, body: { reason: 'bytecloud_grant_denied' } });
  });

  it('publishes a consent refusal when larkdev renewal lacks consent', async () => {
    const oldJwt = siteJwt('cn', now + 4 * MINUTE);
    await publish(larkdevGrant({ cn: oldJwt }, now + 30 * MINUTE));
    requestGrant.mockResolvedValueOnce({ ok: false, reason: 'consent_missing', error: 'fixture consent' });
    const answer = await askIdentity();
    expect(answer.status).toBe(200);
    expect(answer.body.env).toContain('[reason=platform_consent_missing]');
    expect(answer.body.env).not.toContain(oldJwt);
  });

  it('refuses a revoked larkdev publication as lineage_unproven', async () => {
    const oldJwt = siteJwt('cn', now + 4 * MINUTE);
    await publish(larkdevGrant({ cn: oldJwt }, now + 30 * MINUTE));
    let finish!: (result: CredentialGrantResult) => void;
    requestGrant.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = askIdentity();
    await vi.waitFor(() => expect(requestGrant).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    bumpCliAuthEpoch(SENDER);
    finish(larkdevGrant({ cn: siteJwt('cn', now + 60 * MINUTE) }, now + 60 * MINUTE));
    expect(await pending).toMatchObject({ status: 403, body: { reason: 'lineage_unproven' } });
  });

  it('renews governed larkdev alongside bytedcli for a provider authorization request', async () => {
    botConfig = { ...botConfig, triggerUserAuth: policy(['bytedcli', 'larkdev']) } as botRegistry.BotConfig;
    const bytedcliJwt = siteJwt('cn', now + 60 * MINUTE);
    await publish({ ok: true, value: {
      tool: 'bytedcli', unionId: UNION, expiresAt: now + 60 * MINUTE,
      variables: { BYTEDCLI_USER_CLOUD_JWT: bytedcliJwt },
    } }, 'bytedcli');
    const larkdevJwt = siteJwt('cn', now + 4 * MINUTE);
    await publish(larkdevGrant({ cn: larkdevJwt }, now + 30 * MINUTE), 'larkdev');
    const freshLarkdev = siteJwt('cn', now + 60 * MINUTE);
    requestGrant.mockResolvedValueOnce(larkdevGrant({ cn: freshLarkdev }, now + 60 * MINUTE));
    const platformRequest = vi.spyOn(credentialRequestClient, 'requestCredentialAuthorization');
    const answer = await askAuth('bytedcli');
    expect(answer.body).toMatchObject({ ok: true, provider: 'bytedcli', status: 'ready' });
    expect(platformRequest).not.toHaveBeenCalled();
    expect(requestGrant).toHaveBeenLastCalledWith(
      { tool: 'larkdev', unionId: UNION, appId: APP, sessionId: SESSION, turnId: TURN },
      expect.anything(),
    );
    expect(recallProvenIdentityContent(dataDir, SESSION, TURN, 'larkdev')).toContain(freshLarkdev);
  });

  it('asks the platform for both tools when a governed larkdev grant is missing', async () => {
    botConfig = { ...botConfig, triggerUserAuth: policy(['bytedcli', 'larkdev']) } as botRegistry.BotConfig;
    const bytedcliJwt = siteJwt('cn', now + 60 * MINUTE);
    await publish({ ok: true, value: {
      tool: 'bytedcli', unionId: UNION, expiresAt: now + 60 * MINUTE,
      variables: { BYTEDCLI_USER_CLOUD_JWT: bytedcliJwt },
    } }, 'bytedcli');
    // larkdev never authorized: a denial is published for it.
    await publish({ ok: false, reason: 'not_authorized', error: 'fixture' }, 'larkdev');
    const platformRequest = vi.spyOn(credentialRequestClient, 'requestCredentialAuthorization')
      .mockResolvedValue({ ok: true, status: 'ready' });
    const freshLarkdev = siteJwt('cn', now + 60 * MINUTE);
    requestGrant.mockResolvedValueOnce(larkdevGrant({ cn: freshLarkdev }, now + 60 * MINUTE));
    const answer = await askAuth('bytedcli');
    expect(answer.body).toMatchObject({ ok: true, provider: 'bytedcli', status: 'ready' });
    expect(platformRequest).toHaveBeenCalledExactlyOnceWith({
      unionId: UNION, appId: APP, tools: ['bytedcli', 'larkdev'], sessionId: SESSION, turnId: TURN,
      skipDm: true, replyAnchor: { replyToMessageId: TURN },
    });
    expect(recallProvenIdentityContent(dataDir, SESSION, TURN, 'larkdev')).toContain(freshLarkdev);
  });

  it('reports unavailable when the governed larkdev renewal cannot recover', async () => {
    botConfig = { ...botConfig, triggerUserAuth: policy(['bytedcli', 'larkdev']) } as botRegistry.BotConfig;
    const bytedcliJwt = siteJwt('cn', now + 60 * MINUTE);
    await publish({ ok: true, value: {
      tool: 'bytedcli', unionId: UNION, expiresAt: now + 60 * MINUTE,
      variables: { BYTEDCLI_USER_CLOUD_JWT: bytedcliJwt },
    } }, 'bytedcli');
    const larkdevJwt = siteJwt('cn', now + 4 * MINUTE);
    await publish(larkdevGrant({ cn: larkdevJwt }, now + 30 * MINUTE), 'larkdev');
    now += 5 * MINUTE;
    requestGrant.mockResolvedValue({ ok: false, reason: 'network', error: 'fixture unavailable' });
    const platformRequest = vi.spyOn(credentialRequestClient, 'requestCredentialAuthorization');
    const answer = await askAuth('bytedcli');
    expect(answer.body).toMatchObject({ ok: true, provider: 'bytedcli', status: 'unavailable' });
    expect(platformRequest).not.toHaveBeenCalled();
  });
});
