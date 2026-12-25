/**
 * Per-turn identity publication — the decision layer.
 *
 * The property that matters most is negative: **no turn ever runs with the
 * previous sender's credentials still in force.** So the tests below are mostly
 * about what happens when a token is *not* available — a new sender who has not
 * authorized, a turn with no human sender at all, a bot whose policy is off.
 *
 * Note "not in force" is not the same as "file deleted". The wrapper refuses to
 * run when the file is missing, so the bot identity has to be written out
 * explicitly (lark-cli handed no env picks up the operator's on-disk login, not
 * the bot's). What every case below asserts is therefore the *content*: the
 * previous person's token must be gone from it.
 *
 * Run:  npx vitest run --project unit test/turn-cli-identity.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tokens = new Map<string, string>();
vi.mock('../src/utils/user-token.js', () => ({
  // im/lark/client.ts imports this (attachment download); bun rejects a mock
  // missing an imported export at link time.
  resolveUserTokenWithScopes: vi.fn(async (appId: string, _secret: string, _brand: string, openId?: string) => {
    const accessToken = tokens.get(`${appId}|${openId ?? ''}`) ?? null;
    return accessToken ? { accessToken } : null;
  }),
  resolveUserToken: vi.fn(async (appId: string, _secret: string, _brand: string, openId?: string) =>
    tokens.get(`${appId}|${openId ?? ''}`) ?? null),
  lookupAuthorizedUserName: vi.fn(() => undefined),
  // cli-identity.ts imports this. vitest tolerates a missing mock export; bun
  // rejects the module at link time. Any new user-token import from
  // cli-identity has to be added here too.
  isUsableOpenId: (openId: unknown) => typeof openId === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(openId),
  // capability-authorization 的 lark 本地登录态检查拉入此命名导出；vitest 容忍缺导出、bun link 期拒绝，本测试不走该路径。
  userTokenAuthState: vi.fn(() => ({ state: 'unknown' })),
  // PR #5337 起 capability-authorization 还从 user-token 导入 generateAuthUrl；bun link 期同样要求桩提供该导出。
  generateAuthUrl: vi.fn(() => ({ authUrl: 'https://local.example.test/auth', state: 'stub-state', expiresAt: Date.now() + 5 * 60_000 })),
}));

// bytedcli shells out to the real CLI; here we control who is authorized.
const byteCloudJwts = new Map<string, Record<string, string>>();
vi.mock('../src/services/bytedcli-auth.js', () => ({
  renewBytedcliJwts: vi.fn(async () => null),
  mintBytedcliJwts: vi.fn(async () => ({ codeJwt: 'code-alice' })),
  mintByteCloudUserJwts: vi.fn(async (openId: string) => byteCloudJwts.get(openId) ?? null),
  beginBytedcliLogin: vi.fn(async () => ({
    authUrl: 'https://cloud.example.com/auth?state=auto',
    completeToken: 'tok-auto',
  })),
  // capability-authorization 经 describeBytedcliAuth、meego-auth 经 parseEnvelope/runBytedcliInHome 拉入这些命名导出；
  // vitest 容忍 mock 缺导出、bun 在 link 期拒绝（同上方 user-token 的处理），本测试不走这些路径。
  describeBytedcliAuth: vi.fn(async () => ({ state: 'unknown' })),
  parseEnvelope: vi.fn(() => null),
  runBytedcliInHome: vi.fn(async () => ({ ok: false, stdout: '', stderr: 'runBytedcliInHome is not mocked in this test' })),
}));

// lark-cli per-person HOME (device-code). The turn resolver is scripted per
// test; auto-begin is scripted so withholding never touches the real FS.
const larkHomes = new Map<string, string>();
const pendingChallenges = new Set<string>();
const resolveLarkCliHomeForTurn = vi.fn(async (openId: string) => larkHomes.get(openId) ?? null);
const materializeLarkCliHomeForSession = vi.fn(
  async (openId: string, _sessionDataDir: string, _sessionId: string) =>
    resolveLarkCliHomeForTurn(openId),
);
vi.mock('../src/services/lark-cli-auth.js', () => ({
  resolveLarkCliHomeForTurn: (openId: string) => resolveLarkCliHomeForTurn(openId),
  materializeLarkCliHomeForSession: (openId: string, sessionDataDir: string, sessionId: string) =>
    materializeLarkCliHomeForSession(openId, sessionDataDir, sessionId),
  pendingLarkCliChallenge: vi.fn((openId: string) => pendingChallenges.has(openId) ? { deviceCode: 'dc' } : null),
  beginLarkCliLogin: vi.fn(async () => ({
    authUrl: 'https://example.com/lark-device', stage: 'user-login' as const,
  })),
  // capability-authorization 的本地登录态检查拉入此命名导出；vitest 容忍缺导出、bun link 期拒绝，本测试不走该路径。
  describeLarkCliAuth: vi.fn(() => ({ state: 'unknown' })),
}));

const { publishTurnCliIdentity, trackTurnIdentityPublication, withDecisionBaseline } = await import('../src/core/turn-cli-identity.js');
const { clearRestoredLapses, unattendedTask, deliverUnattendedLapse, missingAuthorizationEntries, __resetUnattendedNoticesForTest } = await import('../src/core/capability-authorization.js');
const { allowsPersonalIdentityForTurn, isPersonActorTurnId, isRunAsTurnId, isUnattendedIdentityTurnId } = await import('../src/core/workflow-event-turn.js');
const { writeSessionIdentity, recallProvenIdentityContent, rememberProvenIdentityContent, renderIdentityWrapper, sessionIdentityPath } = await import('../src/core/cli-identity.js');
const { renewExpiringBytedcliIdentities, trackedBytedcliRenewalCount, forgetBytedcliIdentityRenewals } = await import('../src/core/bytedcli-identity-renewal.js');
const { renewBytedcliJwts } = await import('../src/services/bytedcli-auth.js');
const { capabilityOn, parseTriggerUserAuthConfig } = await import('../src/services/trigger-user-auth.js');
const { __setPlatformCredentialDepsForTest, noteSenderUnionId } = await import('../src/core/platform-credential-source.js');
const { noteSessionPrincipal: recordSessionPrincipal } = await import('../src/core/session-principal-write.js');
const { beginLarkCliLogin } = await import('../src/services/lark-cli-auth.js');
const { prepareScheduledRecoveryRun, assertScheduledReplayAuthority, assertScheduledReplayPrincipal } = await import('../src/core/scheduled-send.js');
const { assertScheduledAuthorityCurrent, isManualScheduleRun, isManualScheduledTurn, scheduledAuthorityAdmissionKey } = await import('../src/core/scheduled-turn-provenance.js');
const { dispatchDeferredTopicSend } = await import('../src/cli/deferred-topic-send.js');
const { advanceDeferredScheduleReplay } = await import('../src/core/deferred-schedule-replay.js');
const { getLarkToolDelegation, rememberLarkToolDelegation } = await import('../src/core/lark-tool-delegation.js');
const { activeIdentityTurns } = await import('../src/core/active-identity-turns.js');
const { beginReplyTargetTurn } = await import('../src/core/reply-target.js');
import * as scheduler from '../src/core/scheduler.js';
import { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import { executeScheduledTaskForTargets, ScheduleTargetExecutionError } from '../src/services/schedule-target-executor.js';
import * as scheduleStore from '../src/services/schedule-store.js';
import { safeCollectScheduleRunSessions } from '../src/services/schedule-run-sessions.js';
import { dashboardEventBus } from '../src/core/dashboard-events.js';
import { config } from '../src/config.js';
import { isCodexAppCliId } from '../src/adapters/cli/types.js';

const APP = 'cli_bot';
const ALICE = 'ou_alice';
const BOB = 'ou_bob';
const SESSION = 'sess-1';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-turn-identity-'));
  tokens.clear();
  forgetBytedcliIdentityRenewals();
  byteCloudJwts.clear();
  larkHomes.clear();
  pendingChallenges.clear();
  resolveLarkCliHomeForTurn.mockClear();
  materializeLarkCliHomeForSession.mockClear();
  forgetBytedcliIdentityRenewals();
  vi.mocked(renewBytedcliJwts).mockReset().mockResolvedValue(null);
});
afterEach(() => {
  scheduler.stopScheduler();
  scheduler.setScheduleAuthorityStore(null);
  scheduler.setParkedRunCancellationHandler(null);
  forgetBytedcliIdentityRenewals();
  rmSync(dir, { recursive: true, force: true });
});

function botConfig(triggerUserAuth: unknown = { enabled: true, tools: ['lark-cli'] }) {
  return {
    larkAppId: APP,
    larkAppSecret: 'secret',
    brand: 'feishu' as const,
    triggerUserAuth: parseTriggerUserAuthConfig(triggerUserAuth) ?? undefined,
  } as any;
}

// Default: a 1:1 chat, the only place a refusal may carry an auth link.
function publish(config: any, senderOpenId: string | undefined, turnId = 'turn-default', privateChat = true) {
  return publishTurnCliIdentity({
    botConfig: config,
    turnId,
    storageModel: 'proven',
    sessionDataDir: dir,
    sessionId: SESSION,
    senderOpenId,
    privateChat,
  });
}

// Proven identities live in daemon memory; these read them back the way the
// current-execution route would, keyed by turn exactly as published.
function identityBody(tool: 'lark-cli' | 'bytedcli' | 'larkdev', turnId = 'turn-default'): string {
  const value = recallProvenIdentityContent(dir, SESSION, turnId, tool);
  if (value === undefined) throw new Error(`no proven ${tool} identity for ${turnId}`);
  return value;
}
function published(tool: 'lark-cli' | 'bytedcli' | 'larkdev', turnId = 'turn-default'): boolean {
  return recallProvenIdentityContent(dir, SESSION, turnId, tool) !== undefined;
}


describe('publishTurnCliIdentity — lark-cli per-person HOME (device flow)', () => {
  it.each([false, true])('publishes the owner actor personal credential only with opt-in=%s', async (allowOwnerActor) => {
    const owner = 'ou_fixture_owner';
    const turnId = 'trg_owner_fixture';
    const ownerHome = '/homes/fixture-owner';
    larkHomes.set(owner, ownerHome);
    const outcomes = await publish(botConfig({ enabled: true, tools: ['lark-cli'], allowOwnerActor }), owner, turnId);
    const body = identityBody('lark-cli', turnId);
    if (allowOwnerActor) {
      expect(outcomes.find(outcome => outcome.tool === 'lark-cli')?.state).toBe('user');
      expect(body).toContain(ownerHome);
    } else {
      expect(body).not.toContain(ownerHome);
      expect(resolveLarkCliHomeForTurn).not.toHaveBeenCalled();
    }
  });

  it('publishes the per-person HOME as a user-home identity (no token injected)', async () => {
    larkHomes.set(ALICE, '/homes/alice');
    const outcomes = await publish(botConfig(), ALICE);
    expect(outcomes.find(o => o.tool === 'lark-cli')?.state).toBe('user');
    const body = identityBody('lark-cli');
    expect(body).toContain("BOTMUX_IDENTITY_MODE='user-home'");
    expect(body).toContain("BOTMUX_IDENTITY_HOME='/homes/alice'");
    expect(body).not.toContain('LARKSUITE_CLI_USER_ACCESS_TOKEN');
  });

  it('uses the session-frozen sandbox mode when selecting the executable HOME', async () => {
    larkHomes.set(ALICE, '/homes/alice');
    await publishTurnCliIdentity({
      botConfig: { ...botConfig(), sandbox: false },
      sessionSandbox: 'oncall',
      sessionDataDir: dir,
      sessionId: SESSION,
      senderOpenId: ALICE,
    });
    expect(materializeLarkCliHomeForSession).toHaveBeenCalledWith(ALICE, dir, SESSION);

    materializeLarkCliHomeForSession.mockClear();
    resolveLarkCliHomeForTurn.mockClear();
    await publishTurnCliIdentity({
      botConfig: { ...botConfig(), sandbox: 'oncall' },
      sessionSandbox: 'off',
      sessionDataDir: dir,
      sessionId: SESSION,
      senderOpenId: ALICE,
    });
    expect(materializeLarkCliHomeForSession).not.toHaveBeenCalled();
    expect(resolveLarkCliHomeForTurn).toHaveBeenCalledWith(ALICE);
  });

  // F-A end to end at the decision layer: refusal while the link is pending,
  // then the very next turn — after the person tapped — the resolver's poll
  // lands the HOME and the identical retry runs as that person.
  it('the retry after a tap runs as the person without /login done', async () => {
    pendingChallenges.add(BOB);
    const t1 = await publish(botConfig(), BOB);
    expect(t1.find(o => o.tool === 'lark-cli')?.state).toBe('needs-authorization');
    expect(identityBody('lark-cli')).toContain('https://example.com/lark-device');

    // Approval landed between turns; the resolver poll now returns the HOME.
    pendingChallenges.delete(BOB);
    larkHomes.set(BOB, '/homes/bob');
    const t2 = await publish(botConfig(), BOB);
    expect(t2.find(o => o.tool === 'lark-cli')?.state).toBe('user');
    expect(identityBody('lark-cli')).toContain("BOTMUX_IDENTITY_MODE='user-home'");
  });

  it('keeps refusing while a challenge remains unresolved', async () => {
    pendingChallenges.add(BOB);
    const outcomes = await publish(botConfig(), BOB);
    expect(outcomes.find(o => o.tool === 'lark-cli')?.state).toBe('needs-authorization');
    expect(resolveLarkCliHomeForTurn).toHaveBeenCalledWith(BOB);
  });

  it('automatically embeds the first-use personal-app link without requiring /login', async () => {
    vi.mocked(beginLarkCliLogin).mockResolvedValueOnce({
      authUrl: 'https://open.feishu.cn/page/cli?user_code=PERSONAL',
      stage: 'app-setup',
    });
    const outcomes = await publish(botConfig(), ALICE);
    expect(outcomes.find(o => o.tool === 'lark-cli')?.state).toBe('needs-authorization');
    const body = identityBody('lark-cli');
    expect(body).toContain('https://open.feishu.cn/page/cli?user_code=PERSONAL');
    expect(body).toContain('选择之前已经创建的应用');
    expect(body).not.toContain('发一条 /login');
  });

});

it('builds separate platform and local entries when an unattended run needs both credentials', async () => {
  __setPlatformCredentialDepsForTest({ readBinding: () => ({
    platformUrl: 'https://platform.example.test', machineToken: 'fixture-token', machineId: 'fixture-machine',
  }) });
  try {
    const cfg = {
      ...botConfig({ enabled: true, capabilities: ['lark-user', 'bytecloud'],
        credentialSource: { 'lark-user': 'local', bytecloud: 'platform' } }),
      larkToolBinding: false,
    };
    const startBytedcli = (await import('../src/services/bytedcli-auth.js')).beginBytedcliLogin;
    vi.mocked(startBytedcli).mockClear();
    const entries = await missingAuthorizationEntries(cfg, ALICE, {
      known: { provider: 'bytedcli' }, published: () => '[reason=not_authorized]',
    });
    expect(entries).toEqual([
      { provider: 'lark-cli', url: 'https://example.com/lark-device' },
      { provider: 'bytedcli', platform: true },
    ]);
    expect(startBytedcli).not.toHaveBeenCalled();
  } finally {
    __setPlatformCredentialDepsForTest(null);
  }
});

describe('publishTurnCliIdentity — the sender acts as themselves', () => {
  it('publishes only the sender\'s own personal HOME', async () => {
    larkHomes.set(ALICE, '/homes/alice-personal-app');
    const outcomes = await publish(botConfig(), ALICE);
    expect(outcomes.find(o => o.tool === 'lark-cli')?.state).toBe('user');
    const body = identityBody('lark-cli');
    expect(body).toContain("BOTMUX_IDENTITY_HOME='/homes/alice-personal-app'");
    expect(body).not.toContain('LARKSUITE_CLI_USER_ACCESS_TOKEN');
    expect(body).not.toContain(APP);
  });

  it.each(['lark-cli', 'bytedcli'] as const)('keeps %s on the selected user and denies missing credentials under legacy bot-identity fallback', async tool => {
    const config = botConfig({ enabled: true, tools: [tool], fallback: 'bot-identity' });
    const home = join(dir, 'selected-home');
    mkdirSync(home);
    larkHomes.set(ALICE, '/homes/machine-owner');
    larkHomes.set(BOB, home);
    byteCloudJwts.set(ALICE, { cn: 'owner-cloud' });
    byteCloudJwts.set(BOB, { cn: 'selected-cloud' });
    const runner = join(dir, `selected-runner-${tool}`);
    const proof = join(dir, `selected-proof-${tool}`);
    writeFileSync(runner, '#!/bin/sh\ncat "$BOTMUX_TEST_PROOF_FILE"\n', { mode: 0o755 });
    const wrapper = join(dir, `selected-wrapper-${tool}`);
    writeFileSync(wrapper, renderIdentityWrapper(tool, '/usr/bin/printenv', 'proven', [runner]));
    const env = { PATH: '/usr/bin:/bin', SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION, BOTMUX_TEST_PROOF_FILE: proof };
    const execute = () => spawnSync('/bin/sh', [wrapper, tool === 'bytedcli' ? 'BYTECLOUD_CLI_API_JWT_TOKEN_CN' : 'HOME'], { env, encoding: 'utf8' });
    await publish(config, BOB);
    const { publishActiveTurn } = await import('../src/core/cli-identity.js');
    publishActiveTurn(dir, SESSION, 'turn-default');
    writeFileSync(proof, identityBody(tool));
    const selected = execute();
    expect(selected.status, selected.stderr).toBe(0);
    expect(selected.stdout.trim()).toBe(tool === 'bytedcli' ? 'selected-cloud' : home);
    larkHomes.delete(BOB);
    byteCloudJwts.delete(BOB);
    await publish(config, BOB);
    writeFileSync(proof, identityBody(tool));
    const refused = execute();
    expect(refused.status).toBe(77);
    expect(refused.stdout).not.toContain('owner-cloud');
    expect(refused.stdout).not.toContain('/homes/machine-owner');
  });

  it('swaps the acting identity when a different person speaks next', async () => {
    larkHomes.set(ALICE, '/homes/alice-personal-app');
    larkHomes.set(BOB, '/homes/bob-personal-app');
    await publish(botConfig(), ALICE);
    await publish(botConfig(), BOB);
    const body = identityBody('lark-cli');
    expect(body).toContain('/homes/bob-personal-app');
    expect(body).not.toContain('/homes/alice-personal-app');
  });
});

// These are the ones that matter. Each scenario must DELETE the file, because a
// leftover would make the next command run as the previous person — silently,
// and with the wrong name in the audit trail.
describe('publishTurnCliIdentity — withholding removes, never inherits', () => {
  it('denies with a device link when the new sender has not authorized', async () => {
    larkHomes.set(ALICE, '/homes/alice-personal-app');
    await publish(botConfig(), ALICE);
    expect(published('lark-cli')).toBe(true);

    // Bob has no identity: lark-cli (whose docs/drive/wiki surface is user-only)
    // must not silently run as the bot or inherit Alice. It is refused with a
    // ready device-code link, exactly like bytedcli.
    const outcomes = await publish(botConfig(), BOB);
    expect(outcomes.find(o => o.tool === 'lark-cli')?.state).toBe('needs-authorization');
    const body = identityBody('lark-cli');
    expect(body).not.toContain('/homes/alice-personal-app');
    expect(body).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(body).toContain('https://example.com/lark-device');
    expect(body).toContain('[reason=not_authorized]');
  });

  it('platform-bound refusals lead with the auto-continuing card while local refusals keep /login', async () => {
    __setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }),
      resolveUnionId: async () => 'on_bob_platform',
      requestGrant: async () => ({ ok: false, reason: 'not_authorized', error: 'authorization required' }),
    });
    try {
      const platformConfig = botConfig({ enabled: true, capabilities: ['lark-user'], credentialSource: 'platform' });
      const person = 'ou_bob_platform';
      await publish(platformConfig, person, 'turn-platform-card', false);
      const platformBody = identityBody('lark-cli', 'turn-platform-card');
      expect(platformBody).toContain('[reason=platform_not_authorized]');
      expect(platformBody).toContain('一键前往平台授权');
      expect(platformBody).toContain('授权后自动继续');
      expect(platformBody.indexOf('一键前往平台授权')).toBeLessThan(platformBody.indexOf('/login'));

      // Default source is auto: remove the binding to exercise the genuinely
      // local deployment rather than another platform-bound refusal.
      __setPlatformCredentialDepsForTest(null);
      await publish(botConfig(), BOB, 'turn-local-login', false);
      const localBody = identityBody('lark-cli', 'turn-local-login');
      expect(localBody).toContain('/login');
      expect(localBody).not.toContain('一键前往平台授权');
      expect(localBody).not.toContain('授权后自动继续');
    } finally { __setPlatformCredentialDepsForTest(null); }
  });

  // A group member opening someone else's device link authorizes as
  // THEMSELVES; the agent relays whatever the refusal carries into the chat.
  it('in a group: denies without any link and never starts a device login', async () => {
    const begins = vi.mocked(beginLarkCliLogin).mock.calls.length;
    const outcomes = await publish(botConfig(), BOB, 'turn-group', false);
    expect(outcomes.find(o => o.tool === 'lark-cli')?.state).toBe('needs-authorization');
    const body = identityBody('lark-cli', 'turn-group');
    expect(body).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(body).not.toContain('https://example.com/lark-device');
    expect(body).not.toMatch(/https?:\/\//);
    expect(body).toContain('/login');
    // The cause is still named in a group, just without a link.
    expect(body).toContain('[reason=not_authorized]');
    expect(vi.mocked(beginLarkCliLogin).mock.calls.length).toBe(begins);
  });

  // A group turn with no human sender takes the same linkless group branch and
  // must still name no_sender; the p2p no-sender case cannot see this branch.
  it('in a group with no sender: denies linkless with [reason=no_sender]', async () => {
    const begins = vi.mocked(beginLarkCliLogin).mock.calls.length;
    const outcomes = await publish(botConfig(), undefined, 'turn-group-no-sender', false);
    expect(outcomes.find(o => o.tool === 'lark-cli')?.state).toBe('needs-authorization');
    const body = identityBody('lark-cli', 'turn-group-no-sender');
    expect(body).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(body).not.toMatch(/https?:\/\//);
    expect(body).toContain('[reason=no_sender]');
    expect(body).not.toContain('[reason=not_authorized]');
    expect(vi.mocked(beginLarkCliLogin).mock.calls.length).toBe(begins);
  });

  // Scheduled runs, hooks, meeting events and bot-to-bot handoffs have no
  // trigger user. Reaching for the session creator's or owner's credentials to
  // fill that gap is exactly the borrowing this feature removes.
  it('denies (no link) when the turn has no human sender', async () => {
    larkHomes.set(ALICE, '/homes/alice-personal-app');
    await publish(botConfig(), ALICE);
    const outcomes = await publish(botConfig(), undefined);
    expect(outcomes.find(o => o.tool === 'lark-cli')?.state).toBe('needs-authorization');
    expect(identityBody('lark-cli')).not.toContain('/homes/alice-personal-app');
    expect(identityBody('lark-cli')).toContain('[reason=no_sender]');
  });

  it.each(['none', 'bot-identity'] as const)('reports needs-authorization instead of degrading under fallback: %s', async fallback => {
    const config = botConfig({ enabled: true, tools: ['lark-cli'], fallback });
    const outcomes = await publish(config, BOB);
    expect(identityBody('lark-cli')).toContain('飞书');
    expect(outcomes.find(o => o.tool === 'lark-cli')?.state).toBe('needs-authorization');
    // A refusal is published, not an empty file: it carries the text the person
    // whose command just failed reads, including how to authorize.
    const body = identityBody('lark-cli');
    expect(body).toContain('BOTMUX_IDENTITY_MODE=\'denied\'');
    // A ready device-code link is embedded directly (no typed /login needed).
    expect(body).toContain('https://example.com/lark-device');
    expect(body).not.toContain('LARKSUITE_CLI_USER_ACCESS_TOKEN');
  });

  // bytedcli authenticates against ByteCloud SSO, a different provider from Lark
  // OAuth — a Lark token cannot become a ByteCloud JWT. It must report "not
  // authorized" rather than quietly using the machine's own SSO session.
  it('never fabricates a bytedcli identity from a personal Lark HOME', async () => {
    // Authorized for Feishu, NOT for ByteCloud — a real and common state, since
    // they are different identity providers with no conversion between them.
    larkHomes.set(ALICE, '/homes/alice-personal-app');
    const config = botConfig({ enabled: true, tools: ['lark-cli', 'bytedcli'] });
    const outcomes = await publish(config, ALICE);
    expect(outcomes.find(o => o.tool === 'lark-cli')?.state).toBe('user');
    expect(outcomes.find(o => o.tool === 'bytedcli')?.state).toBe('needs-authorization');
    // bytedcli has no bot identity to fall back to, so it is refused outright
    // even though the same turn's lark-cli runs as Alice.
    const body = identityBody('bytedcli');
    expect(body).toContain('BOTMUX_IDENTITY_MODE=\'denied\'');
    expect(body).not.toContain('BYTEDCLI_USER_CLOUD_JWT');
    // And it names ByteCloud, not Feishu — both in the provider it asks them to
    // authorize with and in the command. Getting either wrong sends them off to
    // authorize the other provider and hit this same refusal again.
    expect(body).toContain('ByteCloud');
    expect(body).not.toContain('飞书');
    // ByteCloud login cannot be started safely until the caller supplies the
    // concrete credential site; the refusal therefore gives the site-aware
    // command instead of minting a default-CN link.
    expect(body).not.toContain('https://cloud.example.com/auth?state=auto');
    expect(body).toContain('bytedcli');
    expect(body).toContain('/login bytedcli <site>');
    expect(body).toContain('/login status <site>');
    // Someone refused for lack of authorization usually has no stored name, so
    // The refusal carries an internal principal stamp for exact-turn CAS, but
    // the user-visible message must still read as a sentence rather than print
    // a raw open_id back at the person.
    expect(body).toContain(`BOTMUX_IDENTITY_OPEN_ID='${ALICE}'`);
    expect(body).not.toContain(`「${ALICE}」`);
    expect(body).toContain('你自己');
  });

  it('uses the stored name when we actually know it', async () => {
    const { lookupAuthorizedUserName } = await import('../src/utils/user-token.js');
    vi.mocked(lookupAuthorizedUserName).mockReturnValueOnce('孙晓雪');
    const config = botConfig({ enabled: true, tools: ['lark-cli'] });
    await publish(config, ALICE);
    expect(identityBody('lark-cli')).toContain('孙晓雪');
  });

  it('publishes this person\'s own ByteCloud JWTs once they have authorized', async () => {
    byteCloudJwts.set(ALICE, { cn: 'cloud-alice', 'i18n-bd': 'bd-alice' });
    const config = botConfig({ enabled: true, tools: ['bytedcli'] });
    const outcomes = await publish(config, ALICE);

    expect(outcomes.find(o => o.tool === 'bytedcli')?.state).toBe('user');
    const body = identityBody('bytedcli');
    expect(body).toContain("BOTMUX_IDENTITY_MODE='bytedcli-user'");
    expect(body).toContain("BYTECLOUD_CLI_API_JWT_TOKEN_CN='cloud-alice'");
    expect(body).toContain("BYTECLOUD_CLI_API_JWT_TOKEN_I18N_BD='bd-alice'");
    expect(body).not.toContain('BYTEDCLI_USER_CLOUD_JWT');
  });

  // Alice authorized, Bob did not. Bob's turn must not inherit her JWT.
  it('never hands one person\'s ByteCloud JWT to another', async () => {
    byteCloudJwts.set(ALICE, { cn: 'cloud-alice' });
    const config = botConfig({ enabled: true, tools: ['bytedcli'] });
    await publish(config, ALICE);
    const outcomes = await publish(config, BOB);

    expect(outcomes.find(o => o.tool === 'bytedcli')?.state).toBe('needs-authorization');
    expect(identityBody('bytedcli'))
      .not.toContain('cloud-alice');
  });

  it('publishes larkdev site JWTs for this sender and clears them for the next', async () => {
    byteCloudJwts.set(ALICE, {
      cn: 'alice-cn', 'i18n-tt': 'alice-tt', 'us-ttp': 'alice-us',
    });
    const config = botConfig({ enabled: true, tools: ['larkdev'] });
    const first = await publish(config, ALICE, 'turn-alice');
    expect(first.find(o => o.tool === 'larkdev')?.state).toBe('user');
    expect(trackedBytedcliRenewalCount()).toBe(1);
    expect(identityBody('larkdev', 'turn-alice')).toContain("BYTECLOUD_CLI_API_JWT_TOKEN_CN='alice-cn'");
    expect(identityBody('larkdev', 'turn-alice')).toContain("BYTECLOUD_CLI_API_JWT_TOKEN_US_TTP='alice-us'");

    const second = await publish(config, BOB, 'turn-bob');
    expect(second.find(o => o.tool === 'larkdev')?.state).toBe('needs-authorization');
    const denied = identityBody('larkdev', 'turn-bob');
    expect(denied).not.toContain('alice-cn');
    expect(denied).toContain('ByteCloud');
    expect(denied).toContain('/login bytedcli <site>');
  });
});

// The identity has to say which turn it is for, or the wrapper cannot tell a
// stale one from the current one — see the turn-binding tests in
// cli-identity.test.ts for what it does with this.
describe('publishTurnCliIdentity — turn stamping', () => {
  it('stamps the turn on published credentials', async () => {
    larkHomes.set(ALICE, '/homes/alice-personal-app');
    await publish(botConfig(), ALICE, 'turn-A');
    expect(identityBody('lark-cli', 'turn-A')).toContain("BOTMUX_IDENTITY_TURN='turn-A'");
  });

  it('stamps the turn on a refusal too', async () => {
    const config = botConfig({ enabled: true, tools: ['lark-cli'] });
    await publish(config, BOB, 'turn-B');
    const body = identityBody('lark-cli', 'turn-B');
    expect(body).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(body).toContain("BOTMUX_IDENTITY_TURN='turn-B'");
  });
});

describe('publishTurnCliIdentity — an off policy touches nothing', () => {
  it('reports off and leaves files alone when disabled', async () => {
    // A pre-existing file (e.g. written while the policy was on) is left as-is:
    // this function reports "not my business", and teardown/close is what clears
    // it. Touching files for an ungoverned tool would be surprising.
    writeSessionIdentity(dir, SESSION, { tool: 'lark-cli', appId: APP, userAccessToken: 'stale', turnId: 'turn-stale' }, 'proven');
    const outcomes = await publish(botConfig({ enabled: false }), ALICE);
    expect(outcomes.every(o => o.state === 'off')).toBe(true);
    expect(recallProvenIdentityContent(dir, SESSION, 'turn-stale', 'lark-cli')).toContain('stale');
  });

  it('reports off for a tool outside the selected set', async () => {
    larkHomes.set(ALICE, '/homes/alice-personal-app');
    const outcomes = await publish(botConfig({ enabled: true, tools: ['lark-cli'] }), ALICE);
    expect(outcomes.find(o => o.tool === 'bytedcli')?.state).toBe('off');
  });

  it('clears stale assignment credentials and publishes the excluded tool’s independent sender', async () => {
    larkHomes.set(ALICE, '/homes/alice');
    byteCloudJwts.set(ALICE, { cn: 'jwt-alice' });
    const { buildAutomaticTurnDecision } = await import('../src/core/tool-identity-decision.js');
    const { normalizeToolIdentityPolicy } = await import('../src/services/tool-identity-config.js');
    const config = botConfig({ enabled: true, tools: ['lark-cli', 'bytedcli'], fallback: 'none' });
    const args = {
      botConfig: config,
      turnId: 'turn-scope',
      storageModel: 'proven' as const,
      sessionDataDir: dir,
      sessionId: SESSION,
      senderOpenId: ALICE,
    };
    await publishTurnCliIdentity({ ...args, tools: ['lark-cli', 'bytedcli'] });
    expect(published('bytedcli', 'turn-scope')).toBe(true);
    // A conflicting narrower scope for the SAME turn must not leave the older
    // bytedcli credential readable.
    byteCloudJwts.set(BOB, { cn: 'jwt-bob' });
    const decision = buildAutomaticTurnDecision({
      user: { openId: BOB }, source: 'task', tools: ['lark-cli'], policy: normalizeToolIdentityPolicy(config),
    });
    await publishTurnCliIdentity({ ...args, tools: ['lark-cli', 'bytedcli'], senderOpenId: BOB, decision });
    expect(identityBody('bytedcli', 'turn-scope')).toContain('jwt-bob');
    expect(identityBody('bytedcli', 'turn-scope')).not.toContain('jwt-alice');
  });

  it('reports off when the field is absent entirely', async () => {
    const outcomes = await publish({ larkAppId: APP, larkAppSecret: 's', brand: 'feishu' } as any, ALICE);
    expect(outcomes.every(o => o.state === 'off')).toBe(true);
  });
});

describe('publishTurnCliIdentity — failures fail closed', () => {
  it('withholds rather than propagating when the personal HOME resolver throws', async () => {
    larkHomes.set(ALICE, '/homes/alice-personal-app');
    await publish(botConfig(), ALICE);
    expect(published('lark-cli')).toBe(true);

    resolveLarkCliHomeForTurn.mockRejectedValueOnce(new Error('personal credential store unavailable'));
    const outcomes = await publish(botConfig(), ALICE);
    // The turn survives, and the stale identity is gone. A store outage is
    // distinct from "never authorized": retry later without asking the person
    // to start another login, and never use a borrowed or machine identity.
    expect(outcomes.find(o => o.tool === 'lark-cli')?.state).toBe('unavailable');
    expect(identityBody('lark-cli')).not.toContain('/homes/alice-personal-app');
    expect(identityBody('lark-cli')).toContain('[reason=provider_unavailable]');
  });

  // Missing Bot app credentials must not resurrect the legacy Bot-app token
  // fallback. With no personal HOME, lark-cli stays denied.
  it('refuses when the bot has no app credentials and no personal HOME', async () => {
    const outcomes = await publish(
      { larkAppId: '', larkAppSecret: '', brand: 'feishu', triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, tools: ['lark-cli'] }) } as any,
      ALICE,
    );
    expect(outcomes.find(o => o.tool === 'lark-cli')?.state).toBe('needs-authorization');
    expect(identityBody('lark-cli')).toContain('BOTMUX_IDENTITY_MODE=\'denied\'');
  });
});

describe('verified cross-bot delegation', () => {
  const delegatedIdentity = {
    targetOpenId: 'ou_alice_target', credentialOpenId: ALICE,
    tools: ['lark-cli', 'bytedcli'] as ('lark-cli' | 'bytedcli')[], dispatchRoot: 'om_dispatch',
  };
  const delegated = (turnId = 'om_delegated', tools = delegatedIdentity.tools) => publishTurnCliIdentity({
    botConfig: botConfig({ enabled: true, tools: ['lark-cli', 'bytedcli'] }), sessionDataDir: dir,
    sessionId: SESSION, senderOpenId: 'ou_source_bot', turnId, storageModel: 'proven',
    delegatedIdentity: { ...delegatedIdentity, tools },
  });
  it('uses original user login for CLI identities and stamps the target turn', async () => {
    byteCloudJwts.set(ALICE, { cn: 'alice-cloud' });
    byteCloudJwts.set('ou_source_bot', { cn: 'wrong-bot' });
    larkHomes.set(ALICE, '/isolated/alice');
    expect(await delegated()).toEqual([
      { tool: 'lark-cli', state: 'user' },
      { tool: 'bytedcli', state: 'user' },
      { tool: 'larkdev', state: 'needs-authorization' },
    ]);
    expect(identityBody('lark-cli', 'om_delegated')).toContain('/isolated/alice');
    const env = identityBody('bytedcli', 'om_delegated');
    expect(env).toContain('alice-cloud');
    expect(env).toContain('om_delegated');
    expect(env).not.toContain('wrong-bot');
  });
  it('rechecks authorization on retry and clears revoked credentials', async () => {
    byteCloudJwts.set(ALICE, { cn: 'revocable' });
    await delegated();
    byteCloudJwts.delete(ALICE);
    await delegated();
    const env = identityBody('bytedcli', 'om_delegated');
    expect(env).not.toContain('revocable');
    expect(env).toContain('report --dispatch-root om_dispatch');
    expect(env).toContain('Do not ask a bot to log in');
  });
  it('accepts only the original user\'s personal HOME across apps', async () => {
    await delegated();
    expect(identityBody('lark-cli', 'om_delegated')).toContain("BOTMUX_IDENTITY_MODE='denied'");
    larkHomes.set(ALICE, '/isolated/alice-personal-app');
    await delegated();
    const body = identityBody('lark-cli', 'om_delegated');
    expect(body).toContain('/isolated/alice-personal-app');
    expect(body).not.toContain(APP);
  });
  it('refuses legacy target-app OAuth for a hosted receiver without a personal HOME', async () => {
    tokens.set(`${APP}|ou_alice_target`, 'hosted-target-oauth');
    const out = await publishTurnCliIdentity({
      botConfig: {
        ...botConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'local' }),
        larkAppSecret: '',
        larkTransport: { mode: 'hosted', platformUrl: 'https://platform.example.test', credentialRef: '/private/hosted.json' },
      },
      sessionDataDir: dir, sessionId: SESSION, senderOpenId: 'ou_source_bot', turnId: 'om_hosted_delegated', storageModel: 'proven',
      delegatedIdentity: { ...delegatedIdentity, tools: ['lark-cli'] },
    });
    expect(out.find(outcome => outcome.tool === 'lark-cli')?.state).toBe('needs-authorization');
    const body = identityBody('lark-cli', 'om_hosted_delegated');
    expect(body).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(body).not.toContain('hosted-target-oauth');
  });

  it('target cannot widen delegated tool permissions', async () => {
    byteCloudJwts.set(ALICE, { cn: 'alice-cloud' });
    larkHomes.set(ALICE, '/isolated/alice');
    expect(await delegated('om_narrow', ['bytedcli'])).toEqual([
      { tool: 'lark-cli', state: 'needs-authorization' },
      { tool: 'bytedcli', state: 'user' },
      { tool: 'larkdev', state: 'needs-authorization' },
    ]);
    expect(identityBody('lark-cli', 'om_narrow')).not.toContain('/isolated/alice');
  });
  it('a later direct human turn uses that human and never inherits delegation', async () => {
    byteCloudJwts.set(ALICE, { cn: 'alice-cloud' });
    byteCloudJwts.set(BOB, { cn: 'bob-cloud' });
    await delegated();
    await publish(botConfig({ enabled: true, tools: ['bytedcli'] }), BOB, 'om_bob');
    const env = identityBody('bytedcli', 'om_bob');
    expect(env).toContain('bob-cloud');
    expect(env).not.toContain('alice-cloud');
  });
});

describe('queued identities stay separate from the executing task', () => {
  // The proven runner returns the env ASSIGNMENTS for the execution it proved;
  // here a stub stands in for that daemon channel and cats the body the test
  // published for the currently executing turn. Nothing in the session
  // directory participates in the selection.
  function installProvenWrapper(tool: 'lark-cli' | 'bytedcli' | 'larkdev'): { wrapper: string; proofFile: string } {
    const proofFile = join(dir, `proof-current-${tool}`);
    const runner = join(dir, `fake-runner-${tool}`);
    writeFileSync(runner, '#!/bin/sh\ncat "$BOTMUX_TEST_PROOF_FILE"\n', { mode: 0o755 });
    const wrapper = join(dir, `identity-wrapper-${tool}`);
    writeFileSync(wrapper, renderIdentityWrapper(tool, '/usr/bin/printenv', 'proven', [runner]));
    return { wrapper, proofFile };
  }

  it.each([
    ['direct', 'lark-cli'], ['direct', 'bytedcli'],
    ['delegated', 'lark-cli'], ['delegated', 'bytedcli'],
  ] as const)('selects %s %s credentials only when their turn starts', async (route, tool) => {
    const { publishActiveTurn } = await import('../src/core/cli-identity.js');
    const { wrapper, proofFile } = installProvenWrapper(tool);
    const config = botConfig({ enabled: true, tools: [tool] });
    const users = [ALICE, BOB, 'ou_charlie'];
    const targetId = (user: string) => route === 'delegated' ? `${user}_target` : user;
    const prepare = async (user: string) => publishTurnCliIdentity({
      botConfig: config, sessionDataDir: dir, sessionId: SESSION,
      senderOpenId: route === 'delegated' ? 'ou_peer_bot' : user,
      turnId: `turn-${user}`, storageModel: 'proven',
      ...(route === 'delegated' ? { delegatedIdentity: {
        targetOpenId: targetId(user), credentialOpenId: user,
        tools: [tool], dispatchRoot: `dispatch-${user}`,
      } } : {}),
    });
    const run = () => spawnSync('/bin/sh', [wrapper,
      tool === 'bytedcli' ? 'BYTECLOUD_CLI_API_JWT_TOKEN_CN' : 'HOME'], {
      env: { PATH: '/usr/bin:/bin', SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION, BOTMUX_TEST_PROOF_FILE: proofFile },
      encoding: 'utf8',
    });
    // Simulate the daemon serving the proven content of the turn that just
    // became the current execution.
    const beginExecuting = (user: string) => {
      publishActiveTurn(dir, SESSION, `turn-${user}`, undefined, targetId(user));
      writeFileSync(proofFile, recallProvenIdentityContent(dir, SESSION, `turn-${user}`, tool)!);
    };
    for (const user of users) {
      const home = join(dir, `credential-${user}`);
      mkdirSync(home);
      larkHomes.set(user, home);
      byteCloudJwts.set(user, { cn: `credential-${user}` });
    }
    await prepare(ALICE);
    beginExecuting(ALICE);
    await prepare(BOB);
    await prepare('ou_charlie');
    expect(run().stdout.trim()).toBe(tool === 'lark-cli' ? join(dir, `credential-${ALICE}`) : `credential-${ALICE}`);
    for (const user of users.slice(1)) {
      beginExecuting(user);
      const result = run();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe(tool === 'lark-cli' ? join(dir, `credential-${user}`) : `credential-${user}`);
    }
    byteCloudJwts.delete(BOB);
    larkHomes.delete(BOB);
    await prepare(BOB);
    expect(run().stdout.trim()).toBe(tool === 'lark-cli' ? join(dir, 'credential-ou_charlie') : 'credential-ou_charlie');
    beginExecuting(BOB);
    expect(run().status).toBe(77);
  });

  it('cannot be redirected by rewriting the active-turn marker (proven content)', async () => {
    const tool = 'bytedcli' as const;
    const { publishActiveTurn } = await import('../src/core/cli-identity.js');
    const { wrapper, proofFile } = installProvenWrapper(tool);
    const config = botConfig({ enabled: true, tools: [tool] });
    byteCloudJwts.set(ALICE, { cn: 'cloud-alice' });
    byteCloudJwts.set(BOB, { cn: 'cloud-bob' });
    await publishTurnCliIdentity({ botConfig: config, sessionDataDir: dir, sessionId: SESSION,
      senderOpenId: ALICE, turnId: 'turn-a', storageModel: 'proven' });
    await publishTurnCliIdentity({ botConfig: config, sessionDataDir: dir, sessionId: SESSION,
      senderOpenId: BOB, turnId: 'turn-b', storageModel: 'proven' });
    publishActiveTurn(dir, SESSION, 'turn-a');
    writeFileSync(proofFile, recallProvenIdentityContent(dir, SESSION, 'turn-a', tool)!);
    const env = { PATH: '/usr/bin:/bin', SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION, BOTMUX_TEST_PROOF_FILE: proofFile };
    const run = () => spawnSync('/bin/sh', [wrapper, 'BYTECLOUD_CLI_API_JWT_TOKEN_CN'], { env, encoding: 'utf8' });
    expect(run().stdout.trim()).toBe('cloud-alice');
    // The attack from the review: enumerate the turn dirs and repoint the
    // marker at Bob's prepared snapshot. The proven wrapper never reads the
    // marker, so the execution keeps using Alice.
    const marker = join(dir, 'cli-identity', SESSION + '.bin', '.data', 'turn');
    const current = readFileSync(marker, 'utf8');
    const rewritten = current.split('\n').map((line, i) => i === 2
      ? createHash('sha256').update('turn-b').digest('hex')
      : i === 3 ? 'turn-b' : line).join('\n');
    writeFileSync(marker, rewritten);
    expect(run().stdout.trim()).toBe('cloud-alice');
  });
});

describe('target daemon consumes signed message authority', () => {
  // Parsing daemon.ts yields a large TypeScript AST (~50-60 MB). Extract the
  // production snippets once per test file and let the AST go, instead of
  // rebuilding and retaining it for every targetHarness() call.
  let daemonSnippets: Promise<{ handlerCode: string; schedulerCallbackCode: string }> | undefined;
  function loadDaemonSnippets(): Promise<{ handlerCode: string; schedulerCallbackCode: string }> {
    daemonSnippets ??= (async () => {
      const ts = (await import('typescript')).default;
      const source = ts.createSourceFile('daemon.ts', readFileSync('src/daemon.ts', 'utf8'), ts.ScriptTarget.Latest, true);
      const handlerCode = ['triggerUserAuthEnabledFor', 'prepareTurnCliIdentity', 'prepareNativeScheduledControlIdentity',
        'dispatchUserForTurn', 'targetUserForDelegation', 'checkDelegationRecipient', 'delegatedScheduleRuntimeDeps',
        'talkerScheduleRuntimeDeps', 'talkerSchedulePolicyFor',
        'delegatedScheduleCliIdentity', 'prepareScheduledTurnCliIdentity', 'prepareDelegatedScheduledTurnIdentity',
        'refreshTurnCliIdentity', 'assertTurnIdentitySession', 'identityPublicationConflicted', 'identityModelForPublication',
        'handleIdentityDecisionFlip', 'observeAdmittedSubstituteTurn', 'noteTurnReceived'].map(name => {
        const fn = source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name);
        if (!fn) throw new Error('Missing production handler');
        return ts.transpileModule(fn.getText(source).replace(/^export\s+/, ''), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
      }).join('\n');
      let registration: import('typescript').CallExpression | undefined;
      const find = (node: import('typescript').Node) => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
          && node.expression.expression.getText(source) === 'scheduler'
          && node.expression.name.text === 'setExecuteCallback') registration = node;
        ts.forEachChild(node, find);
      };
      find(source);
      if (!registration) throw new Error('Missing production scheduler callback');
      const schedulerCallbackCode = ts.transpileModule(registration.getText(source), {
        compilerOptions: { target: ts.ScriptTarget.ES2022 },
      }).outputText;
      return { handlerCode, schedulerCallbackCode };
    })().catch(error => {
      daemonSnippets = undefined;
      throw error;
    });
    return daemonSnippets;
  }

  async function targetHarness(options: { taskConsent?: boolean; botAccess?: boolean; mapping?: 'resolved' | 'transient' | 'definitive'; member?: boolean; memberError?: boolean; talk?: boolean; scope?: 'chat' | 'thread' } = {}) {
    const { configuredCliExecutionMode } = await import('../src/core/cli-execution-mode.js');
    const { resolveNativeScheduledControlActor } = await import('../src/core/scheduled-control-actor.js');
    const { deliverDispatchWithUser, resolveDispatchUser, dispatchCallerFromReply } = await import('../src/core/dispatch-user-delegation.js');
    const { pickTurnReplyTarget, registryTurnMayAuthenticateHuman } = await import('../src/core/reply-target.js');
    const { resolveScheduledRunIdentity, scheduledTurnNeedsCreatorProvenance } = await import('../src/core/schedule-identity-claim.js');
    const { scheduledTaskRunAs } = await import('../src/core/schedule-run-as.js');
    const { isTalkerScheduledTask, authorizeTalkerScheduleRun, talkerSchedulePolicy, talkerScheduleChatType, effectiveTalkerSchedulePolicy } = await import('../src/core/schedule-talker.js');
    const { buildUntilDoneRunPrompt, isAutoCompletedSchedule } = await import('../src/services/schedule-until-done.js');
    const { scheduleTimeZone } = await import('../src/utils/timezone.js');
    const { admitSubstituteRoute } = await import('../src/services/substitute-route-audit.js');
    const { handlerCode: code, schedulerCallbackCode } = await loadDaemonSnippets();
    const { clearSessionIdentity, clearSingleIdentityArtifacts, forgetProvenIdentityContent, removeUngovernedIdentityWrappers } = await import('../src/core/cli-identity.js');
    const { rememberLarkToolDelegation, getLarkToolDelegation } = await import('../src/core/lark-tool-delegation.js');
    const { releaseActiveIdentityTurn } = await import('../src/core/active-identity-turns.js');
    const { TRIGGER_USER_AUTH_TOOLS } = await import('../src/services/trigger-user-auth.js');
    const { resolveConfiguredBotOwnerActor, botActorOwnerAuditLine, sameVerifiedBotActorOwner, hasConfiguredBotOwnerAttestation } = await import('../src/core/bot-actor-owner-actor.js');
    const { toolIdentityDecisionFromReplyTarget } = await import('../src/core/tool-identity-decision.js');
    const { normalizeToolIdentityPolicy, toolIdentityPublicationEnabled, assertToolIdentitySession, isInvalidToolIdentity } = await import('../src/services/tool-identity-config.js');
    const { selectToolCredential } = await import('../src/core/tool-identity-policy.js');
    const { isLarkToolBound } = await import('../src/core/lark-tool-binding.js');
    const secret = 'target-test-secret';
    await deliverDispatchWithUser({ dataDir: dir, secret, payload: {
      sourceAppId: 'cli_source', sourceSessionId: 'source', sourceTurnId: 'om_human',
      rootId: 'om_root', chatId: 'oc_chat', targetAppIds: [APP],
      ...(options.taskConsent ? { taskConsent: { sourceChatId: 'oc_source', cardId: 'om_consent' } } : {}),
      authority: { appId: 'cli_source', openId: ALICE, unionId: 'on_alice', tools: ['bytedcli'] },
    }, send: async () => 'om_kickoff' });
    const { readTaskBinding } = await import('../src/im/lark/dispatch-task-consent.js');
    if (options.taskConsent) {
      const { createDispatchReportBinding } = await import('../src/core/dispatch-report-binding.js');
      const reportBinding = createDispatchReportBinding(secret, { dispatchRoot: 'om_root', targetSessionId: 'source',
        targetLarkAppId: 'cli_source', targetChatId: 'oc_source', targetScope: 'thread', sourceName: 'test',
        issuedAt: new Date().toISOString(), taskOwner: { openId: ALICE, receivingAppId: APP,
          receivingChatId: 'oc_chat', consentMessageId: 'om_consent' } });
      writeFileSync(join(dir, 'orchestrate-dispatch.json'), JSON.stringify({ om_root: { reportBinding } }));
      const { answerDispatchTaskConsent, TASK_CONSENT_ACTION } = await import('../src/im/lark/dispatch-task-consent.js');
      await answerDispatchTaskConsent(dir, secret, 'cli_source', { action: { value: {
        action: TASK_CONSENT_ACTION, root: 'om_root', choice: 'approve' } }, operator: { open_id: ALICE },
        context: { open_message_id: 'om_consent', open_chat_id: 'oc_source' } });

    }
    const scope = options.scope ?? 'thread';
    const ds: any = { larkAppId: APP, chatId: 'oc_chat', chatType: 'group', scope,
      initConfig: { identityTools: ['lark-cli', 'bytedcli'] },
      session: { sessionId: SESSION, rootMessageId: scope === 'thread' ? 'om_root' : 'om_shared',
        replyTargets: { om_kickoff: { senderOpenId: 'ou_peer', rootMessageId: 'om_root', updatedAt: new Date().toISOString() } },
      },
    };
    const resolveTargetAppOpenId = vi.fn(async () => options.mapping && options.mapping !== 'resolved'
      ? { status: options.mapping } : { status: 'resolved', openId: 'ou_alice_target' });
    const scopeValues = {
      config: { session: { dataDir: dir } }, pickTurnReplyTarget, registryTurnMayAuthenticateHuman, resolveDispatchUser, dispatchCallerFromReply,
      readGlobalConfig: () => ({ scheduleDelegation: { runEnabled: true, runScopes: [] } }),
      readTaskBinding, capabilityOn, configuredCliExecutionMode, resolveNativeScheduledControlActor,
      isLarkToolBound, selectToolCredential, toolIdentityDecisionFromReplyTarget, normalizeToolIdentityPolicy, toolIdentityPublicationEnabled, assertToolIdentitySession, isInvalidToolIdentity,
      withDecisionBaseline,
      assertAutomationUserAllowed: vi.fn(), assertAutomationSession: vi.fn(),
      getBot: () => ({ config: botConfig({ enabled: true, tools: ['bytedcli'] }) }),
      dispatchConsentCardAvailable: async () => true,
      loadOrCreateDispatchReportBindingSecret: () => secret,
      personOf: () => undefined,
      resolveTargetAppOpenId, evaluateTalk: (_app: string, chat?: string, _user?: string, botUnion?: string, humanUnion?: string) => ({
        allowed: options.talk !== false && (!!chat || options.botAccess !== false)
          && (!options.taskConsent || (!botUnion && humanUnion === 'on_alice')),
      }),
      listChatMemberOpenIds: async () => options.member === false ? [] : ['ou_alice_target'],
      findCurrentChatUserMembers: async () => {
        if (options.memberError) throw new Error('member list exceeds 2000 members');
        return new Set(options.member === false ? [] : ['ou_alice_target']);
      },
      publishTurnCliIdentity, trackTurnIdentityPublication, noteSenderUnionId, localeForBot: () => 'en',
      clearRestoredLapses, unattendedTask, isUnattendedIdentityTurnId, allowsPersonalIdentityForTurn, isPersonActorTurnId, isRunAsTurnId,
      // Non-owner turns do not evaluate the owner-only fence. Ownerless
      // schedule tests opt into a current bot owner explicitly below.
      getStrictOwnerOpenId: () => undefined,
      getOwnerOpenId: vi.fn((): string | undefined => undefined),
      logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
      // A session whose worker has not reported yet publishes under the
      // fail-closed single default; tests set ds.reportedModel to stage that.
      identityStorageModelForDaemonSession: (session: any) => session.reportedModel ?? 'proven',
      clearSessionIdentity, clearSingleIdentityArtifacts, forgetProvenIdentityContent, removeUngovernedIdentityWrappers,
      rememberLarkToolDelegation, getLarkToolDelegation, releaseActiveIdentityTurn, TRIGGER_USER_AUTH_TOOLS,
      // worker-pool's liveness rule (importing worker-pool here would pull in
      // the full IM stack against this file's narrow user-token mock).
      identityDecisionTurnIsLive: (session: any, turnId: string) => session.session.status === 'active'
        && !!session.worker && !session.worker.killed && !session.terminalIdentityTurnIds?.has(turnId),
      identityDecisionConflict: () => undefined,
      parseScheduledTurnId: (turnId: string) => {
        const match = /^schedule:([0-9a-z_]{1,50}):[0-9a-f-]{36}$/.exec(turnId);
        return match?.[1] ?? null;
      },
      // prepareTurnCliIdentity / the extracted scheduler callback took new
      // schedule-authority dependencies; bind the real ones (recovery is inert
      // here because these sessions carry no ordinaryTurnRecovery).
      prepareScheduledRecoveryRun,
      advanceDeferredScheduleReplay,
      assertScheduledReplayAuthority, assertScheduledReplayPrincipal,
      assertScheduledAuthorityCurrent, isManualScheduleRun, isManualScheduledTurn,
      resolveScheduledRunIdentity, scheduledTurnNeedsCreatorProvenance, scheduledTaskRunAs,
      // prepareScheduledTurnCliIdentity / the extracted scheduler callback gained
      // the talker-task branch (core/schedule-talker); bind the real symbols.
      // The production runtime-deps helper is extracted above and assigned back
      // below, so neither entry point can fall back to a test-side mirror.
      isTalkerScheduledTask, authorizeTalkerScheduleRun, talkerScheduleChatType, talkerSchedulePolicy,
      effectiveTalkerSchedulePolicy,
      // Personal-assistant ownership of a chat: nobody owns one unless a test says so.
      isAssistantOwnerOfChat: vi.fn((_app: string, _chat: string, _type: string, _openId?: string): boolean => false),
      talkerScheduleRuntimeDeps: undefined as any,
      noteScheduledIdentityRestored: vi.fn(),
      // Session fallback for non-scheduled turns. Ownerless schedules use only
      // getOwnerOpenId + canOperate and must never consult this function.
      sessionPrincipalOpenId: (session: { identityPrincipalOpenId?: string }, appId: string, chatId: string) => {
        const openId = session.identityPrincipalOpenId;
        return openId && scopeValues.canOperate(appId, chatId, openId) ? openId : undefined;
      },
      noteSessionPrincipal: vi.fn(),
      isAutoCompletedSchedule, buildUntilDoneRunPrompt, scheduleTimeZone, admitSubstituteRoute,
      scheduleStore: { effectiveScheduleChatIds: (task: any) => task.chatIds ?? [task.chatId] },
      // The PR routed prepareScheduledTurnCliIdentity through the execution
      // matcher; this harness keeps its group-task effective-chat seam.
      scheduledTaskExecutionChatMatches: (task: any, chatId: string) =>
        (task?.chatIds ?? [task?.chatId]).includes(chatId),
      randomUUID,
      getDashboardAdminOpenIds: () => [ALICE],
      canOperate: vi.fn((_appId: string, _chatId: string, openId?: string) => openId === ALICE),
      scheduleAuthorityStore: undefined as any,
      // The extracted scheduler callback collects execution-session locations;
      // bind the real best-effort helper and an empty session read so the
      // location metadata path cannot swallow the injected run-log mock.
      safeCollectScheduleRunSessions,
      sessionStore: { updateSession: vi.fn(), listSessions: () => [] },
      // noteTurnReceived's reaction bookkeeping: a card-on session stops there.
      streamingCardDisabledFor: () => false,
      // This harness isolates identity; Oncall acceptance has no configured source.
      registerOncallTurn: () => {},
      // noteTurnReceived records admission time for the Codex family; bind the
      // real predicate the extracted function references.
      isCodexAppCliId,
      // refreshTurnCliIdentity's bot-actor owner promotion binds the real helpers.
      resolveConfiguredBotOwnerActor,
      botActorOwnerAuditLine,
      sameVerifiedBotActorOwner,
      hasConfiguredBotOwnerAttestation,
      // Direct-mode identity fixtures have no hosted turn source to bind.
      bindHostedTurnSource: () => {},
    };
    const handlers = new Function('scope', 'with (scope) { ' + code
      + '; return { refreshTurnCliIdentity, prepareTurnCliIdentity, handleIdentityDecisionFlip, noteTurnReceived, talkerScheduleRuntimeDeps }; }')(scopeValues);
    // Both the already-extracted prepare function and the separately extracted
    // scheduler callback resolve this same live scope property.
    scopeValues.talkerScheduleRuntimeDeps = handlers.talkerScheduleRuntimeDeps;
    return {
      ds,
      scopeValues,
      prepare: (turnId: string) => handlers.prepareTurnCliIdentity(ds, turnId),
      /** The inbound-message acceptance point (human turns). */
      accept: (messageId: string) => handlers.noteTurnReceived(ds, messageId),
      flip: (context: { model: 'single' | 'proven'; flipped: boolean; turnId?: string }) =>
        handlers.handleIdentityDecisionFlip(ds, context),
      run: (turnId = 'om_kickoff') => turnId.startsWith('schedule:')
        ? handlers.prepareTurnCliIdentity(ds, turnId)
        : handlers.refreshTurnCliIdentity(ds, turnId),
      resolveTargetAppOpenId,
      installSchedulerCallback: (scope: Record<string, unknown>) => {
        new Function('scope', 'with (scope) { ' + schedulerCallbackCode + ' }')({
          getAllBots: () => [],
          ...scopeValues, prepareTurnCliIdentity: handlers.prepareTurnCliIdentity, ...scope,
        });
      },
    };
  }
  it.each(['human', 'schedule', 'lifecycle', 'webhook'] as const)('enforces the fixed user on fresh and existing %s turns', async entry => {
    const h = await targetHarness();
    const cfg = { ...botConfig({ enabled: false, tools: [] }), toolIdentity: {
      user: { larkAppId: APP, openId: ALICE, unionId: 'on_alice' }, tools: ['bytedcli'], credentialSource: 'local',
    } };
    h.scopeValues.getBot = () => ({ config: cfg });
    byteCloudJwts.set(ALICE, { cn: 'fixed-execution' });
    byteCloudJwts.set(BOB, { cn: 'sender-execution' });
    const turnId = entry === 'schedule' ? firstScheduledTurn : `om_fixed_${entry}`;
    if (entry === 'schedule') directSchedule(h);
    h.ds.session.replyTargets[turnId] = { senderOpenId: BOB, updatedAt: new Date().toISOString(),
      ...(entry === 'schedule' ? { automationUser: cfg.toolIdentity.user, automationIdentitySource: 'automatic_default', automationIdentityTools: ['bytedcli'] } : {}),
    };
    for (const live of [false, true]) {
      h.ds.worker = live ? { killed: false } : undefined;
      h.ds.initConfig = { identityTools: ['bytedcli'] };
      await h.prepare(turnId);
      expect(identityBody('bytedcli', turnId)).toContain('fixed-execution');
      expect(identityBody('bytedcli', turnId)).not.toContain('sender-execution');
    }
    if (entry === 'schedule') {
      expect(h.scopeValues.noteScheduledIdentityRestored).not.toHaveBeenCalled();
    }
    h.ds.initConfig = { identityTools: [] };
    const publisher = vi.fn();
    h.scopeValues.publishTurnCliIdentity = publisher;
    await expect(h.prepare(turnId)).rejects.toThrow('run_as_requires_managed_per_user_session');
    expect(publisher).not.toHaveBeenCalled();
  });

  it('does not validate a shadowed fixed Lark user when the installed application binding owns the tool', async () => {
    const h = await targetHarness();
    h.scopeValues.getBot = () => ({ config: { ...botConfig({ enabled: false }), larkToolBinding: true, toolIdentity: {
      user: { larkAppId: APP, openId: ALICE, unionId: 'on_alice' }, tools: ['lark-cli'], credentialSource: 'local',
    } } });
    h.scopeValues.isLarkToolBound = () => true;
    h.scopeValues.assertAutomationUserAllowed.mockImplementation(() => { throw new Error('revoked fixed user'); });
    h.scopeValues.publishTurnCliIdentity = vi.fn(async () => []);
    await h.prepare('om_bound');
    expect(h.scopeValues.assertAutomationUserAllowed).not.toHaveBeenCalled();
    expect(h.scopeValues.publishTurnCliIdentity).toHaveBeenCalledOnce();
  });

  function directSchedule(h: Awaited<ReturnType<typeof targetHarness>>, patch: Record<string, unknown> = {}) {
    const task = {
      id: 'a1b2c3d4', chatId: 'oc_chat', larkAppId: APP, creatorLarkAppId: APP,
      ownerOpenId: ALICE, ownerUnionId: 'on_alice',
      parsed: { kind: 'interval', minutes: 30 }, ...patch,
    };
    const authority = { kind: 'direct', state: 'active', task };
    h.scopeValues.scheduleAuthorityStore = { getRecord: () => authority };
    return { task, authority };
  }
  const firstScheduledTurn = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
  const nextScheduledTurn = 'schedule:a1b2c3d4:23456789-1234-1234-1234-123456789abc';
  const continuationScheduledTurn = 'schedule:a1b2c3d4:34567890-1234-1234-1234-123456789abc';

  it.each(['first replay', 'provider continuation'] as const)('hands an unmaterialized deferred run to a %s through the real daemon preparation', async stage => {
    const h = await targetHarness();
    const { authority } = directSchedule(h, {
      ownerOpenId: undefined, ownerUnionId: undefined, creatorLarkAppId: undefined,
      enabled: true, lastRunId: 'run-original',
    });
    const targetTurn = stage === 'first replay' ? nextScheduledTurn : continuationScheduledTurn;
    const currentTurn = stage === 'first replay' ? firstScheduledTurn : nextScheduledTurn;
    const originalRun = {
      taskId: 'a1b2c3d4', runId: 'run-original', turnId: firstScheduledTurn, silent: true,
      replayAuthorityKey: scheduledAuthorityAdmissionKey(authority as any),
    };
    const replayRun = { ...originalRun, turnId: nextScheduledTurn, recoveryOfTurnId: firstScheduledTurn };
    Object.assign(h.ds.session, {
      larkAppId: APP, chatId: 'oc_chat', status: 'active', scope: 'chat',
      rootMessageId: 'schedule-task:a1b2c3d4',
      scheduledRun: currentTurn === firstScheduledTurn ? originalRun : replayRun,
      scheduledRuns: stage === 'first replay'
        ? { [firstScheduledTurn]: originalRun }
        : { [firstScheduledTurn]: originalRun, [nextScheduledTurn]: replayRun },
      scheduledRunOutstanding: stage === 'first replay'
        ? { [firstScheduledTurn]: true }
        : { [firstScheduledTurn]: true, [nextScheduledTurn]: true },
      deferredScheduleRun: {
        taskId: 'a1b2c3d4', turnId: currentTurn, routingAnchor: 'schedule-task:a1b2c3d4',
        createdAt: '2026-10-16T00:00:00.000Z', runId: 'run-original',
      },
      failedTurnRecovery: {
        originalTurnId: firstScheduledTurn, turnId: nextScheduledTurn,
        recoveryLogicalTurnId: nextScheduledTurn, scheduleReplay: true, resultId: 'replay-result',
        caller: { requestLarkAppId: APP, source: 'failed_turn_recovery' },
      },
      lastFailedTurn: {
        turnId: firstScheduledTurn, originalTurnId: firstScheduledTurn, failedAt: '2026-10-16T00:00:00.000Z',
        status: 'failed', errorCode: 'codex_rate_limited', silent: true, retryCount: 0,
        recovery: {
          requestId: 'replay', mode: 'retry', turnId: nextScheduledTurn,
          sessionId: SESSION, state: 'accepted', resultId: 'replay-result',
        },
      },
    });
    if (stage === 'provider continuation') {
      h.ds.session.ordinaryTurnRecovery = {
        logicalTurnId: nextScheduledTurn, currentTurnId: continuationScheduledTurn,
        status: 'dispatching', continuationsStarted: 1,
      };
    }
    h.ds.deferredScheduleUnconfirmedTurnId = currentTurn;

    await h.prepare(targetTurn);
    expect(h.ds.session.deferredScheduleRun?.turnId).toBe(targetTurn);
    expect(h.ds.deferredScheduleUnconfirmedTurnId).toBe(targetTurn);
    await expect(dispatchDeferredTopicSend({
      dataDir: dir, session: h.ds.session, currentTurnId: targetTurn, explicitTopLevel: false,
      content: 'recovered', msgType: 'text',
      sendRoot: vi.fn(async () => 'om_recovered_root'),
      sendTitleSeed: vi.fn(async () => 'om_unused'),
      replyRoot: vi.fn(async () => 'om_recovered_reply'),
    })).resolves.toMatchObject({ materializedNow: true, rootMessageId: 'om_recovered_root' });
  });

  it('an unattended external turn whose person has credentials again ends its lapse: the next lapse is a new notice', async () => {
    __resetUnattendedNoticesForTest();
    const h = await targetHarness();
    h.scopeValues.getBot = () => ({ config: botConfig({ enabled: true, tools: ['bytedcli'] }) });
    h.ds.session.replyTargets.trg_x1 = { senderOpenId: ALICE, rootMessageId: 'om_root', updatedAt: new Date().toISOString() };
    const send = vi.fn(async () => undefined);
    const lapse = () => deliverUnattendedLapse({
      appId: APP, taskId: SESSION, taskName: 'x', openId: ALICE, locale: 'zh', sendDirect: send,
      entries: [{ provider: 'bytedcli', url: 'https://cloud.example.test/auth' }],
    });
    await lapse(); await lapse();
    expect(send).toHaveBeenCalledTimes(1);
    byteCloudJwts.set(ALICE, { cn: 'alice-cloud' });
    await h.prepare('trg_x1');
    await lapse();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each(['bytedcli', 'lark-cli'] as const)('publishes creator credentials and executes the %s wrapper on every scheduled turn', async tool => {
    const h = await targetHarness();
    directSchedule(h);
    h.scopeValues.getBot = () => ({ config: botConfig({ enabled: true, tools: [tool] }) });
    const home = join(dir, 'alice-home');
    mkdirSync(home);
    larkHomes.set(ALICE, home);
    byteCloudJwts.set(ALICE, { cn: 'scheduled-alice' });
    const { publishActiveTurn, renderIdentityWrapper } = await import('../src/core/cli-identity.js');
    const proofFile = join(dir, `proof-scheduled-${tool}`);
    const runner = join(dir, `fake-scheduled-runner-${tool}`);
    writeFileSync(runner, '#!/bin/sh\ncat "$BOTMUX_TEST_PROOF_FILE"\n', { mode: 0o755 });
    const wrapper = join(dir, `${tool}-wrapper`);
    writeFileSync(wrapper, renderIdentityWrapper(tool, '/usr/bin/printenv', 'proven', [runner]));
    const wrapperEnv = { PATH: '/usr/bin:/bin', SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION, BOTMUX_TEST_PROOF_FILE: proofFile };
    for (const turnId of [firstScheduledTurn, nextScheduledTurn]) {
      await h.run(turnId);
      publishActiveTurn(dir, SESSION, turnId);
      writeFileSync(proofFile, recallProvenIdentityContent(dir, SESSION, turnId, tool)!);
      const result = spawnSync('/bin/sh', [wrapper, tool === 'bytedcli' ? 'BYTECLOUD_CLI_API_JWT_TOKEN_CN' : 'HOME'], {
        env: wrapperEnv, encoding: 'utf8',
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe(tool === 'bytedcli' ? 'scheduled-alice' : home);
    }
    // Queued messages leave the scheduled execution's selected identity intact.
    byteCloudJwts.set(BOB, { cn: 'bob-cloud' });
    await publish(botConfig({ enabled: true, tools: [tool] }), BOB, 'om_bob');
    const stale = spawnSync('/bin/sh', [wrapper, tool === 'bytedcli' ? 'BYTECLOUD_CLI_API_JWT_TOKEN_CN' : 'HOME'], {
      env: wrapperEnv, encoding: 'utf8',
    });
    expect(stale.status, stale.stderr).toBe(0);
    expect(stale.stdout.trim()).toBe(tool === 'bytedcli' ? 'scheduled-alice' : home);
  });

  it('keeps the creator identity when a cold-started scheduled turn is replayed after the worker reports proven', async () => {
    // A scheduled fire that opens a new topic (or finds no live worker)
    // publishes before the worker exists, so under the fail-closed single
    // default. The new worker then reports proven and the daemon replays the
    // turn. The replay must resolve the creator from the schedule authority
    // again — not read a human sender a scheduled turn never has.
    const h = await targetHarness();
    directSchedule(h);
    byteCloudJwts.set(ALICE, { cn: 'scheduled-alice' });
    Object.assign(h.ds.session, { status: 'active' });
    h.ds.worker = { killed: false };
    h.ds.reportedModel = 'single';
    await h.prepare(firstScheduledTurn);
    expect(h.ds.lastPublishedIdentityModel).toBe('single');

    h.ds.reportedModel = 'proven';
    await h.flip({ model: 'proven', flipped: true, turnId: firstScheduledTurn });

    expect(h.ds.lastIdentityDecisionRepublish).toEqual({ model: 'proven', turnId: firstScheduledTurn, ok: true });
    const body = recallProvenIdentityContent(dir, SESSION, firstScheduledTurn, 'bytedcli');
    expect(body).toContain('scheduled-alice');
    expect(body).not.toContain('denied');
  });

  it.each(['human message', 'scheduled fire'] as const)('leaves a live worker\'s wrappers alone when the policy goes off and back on (next %s)', async entry => {
    // Wrappers follow the policy the worker was spawned with; only a respawn
    // removes them. If the daemon removed them mid-life, turning the policy
    // back on before a respawn would leave nothing to enforce it: the tool
    // would run with the machine's login while every turn still publishes.
    const h = await targetHarness();
    directSchedule(h);
    const { installIdentityWrapper, sessionIdentityBinDir } = await import('../src/core/cli-identity.js');
    const binDir = sessionIdentityBinDir(dir, SESSION);
    for (const tool of ['bytedcli', 'codebase'] as const) installIdentityWrapper(binDir, tool, '/bin/true', 'proven', ['/bin/true']);
    h.ds.initConfig = { triggerUserAuth: botConfig({ enabled: true, tools: ['bytedcli'] }).triggerUserAuth };
    const next = (turn: string) => entry === 'human message' ? h.accept(turn) : h.prepare(turn);

    h.scopeValues.getBot = () => ({ config: botConfig({ enabled: false }) });
    await next(entry === 'human message' ? 'om_off' : firstScheduledTurn);
    h.scopeValues.getBot = () => ({ config: botConfig({ enabled: true, tools: ['bytedcli'] }) });
    await next(entry === 'human message' ? 'om_on_again' : nextScheduledTurn);
    expect(existsSync(join(binDir, 'bytedcli'))).toBe(true);
    expect(existsSync(join(binDir, 'codebase'))).toBe(true);
  });

  it('the production scheduler prepares ordinary tasks before dispatch', async () => {
    const h = await targetHarness();
    const { task } = directSchedule(h);
    // The real scheduler claims the run (writing lastRunId) before the
    // callback; the post-admission authority fence compares against it.
    task.lastRunId = 'test-run';
    byteCloudJwts.set(ALICE, { cn: 'scheduled-alice' });
    let execute: (task: any, context: any) => Promise<void>;
    let dispatches = 0;
    h.installSchedulerCallback({
      cfg: { larkAppId: APP }, scheduler: {
        setExecuteCallback: (fn: typeof execute) => { execute = fn; },
        // The production callback reads the parked-run state and persists the
        // per-target dispatch states. These tests run fresh (no parked run).
        getRuntimeTask: () => undefined,
        markDeferredTargetDispatching: () => false,
        markDeferredTargetAccepted: () => false,
        parkDeferredRun: () => false,
      },
      executeScheduledTaskWithPrecondition: async (_task: any, _app: any, run: () => Promise<void>) => {
        await run(); return 'executed';
      },
      executeScheduledTaskForTargets: async (task: any, _chats: any, run: (task: any) => Promise<void>) => {
        await run(task); return [];
      },
      withBotTurnAdmission: (_app: any, run: () => Promise<void>) => run(),
      activeSessions: new Map(), refreshCliVersion: vi.fn(),
      ScheduleTargetExecutionError: class extends Error {},
      resolveScheduleRunLogErrorDetails: (_precondition: any, error: Error) => ({ error: error.message }),
      executeScheduledTask: async (_task: any, _active: any, _refresh: any, _prompt: any, runtime: any) => {
        const turnId = dispatches++ === 0 ? firstScheduledTurn : nextScheduledTurn;
        await runtime?.prepareTurnIdentity(h.ds, turnId);
        const env = identityBody('bytedcli', turnId);
        expect(env).toContain('scheduled-alice');
        expect(env).toContain(turnId);
      },
      appendScheduleRunLog: vi.fn(),
    });
    for (let i = 0; i < 2; i++) await execute!(task, { runId: 'test-run', trigger: 'scheduler', startedAt: new Date().toISOString() });
    expect(dispatches).toBe(2);
  });

  it.each([
    { ownerOpenId: undefined }, { ownerUnionId: undefined },
    { creatorLarkAppId: 'cli_other' }, { ownerOpenId: BOB },
  ])('clears previous credentials when the scheduled creator is untrusted: %o', async patch => {
    const h = await targetHarness();
    directSchedule(h, patch);
    byteCloudJwts.set(ALICE, { cn: 'old-human' });
    byteCloudJwts.set(BOB, { cn: 'unauthorized-human' });
    await publish(botConfig({ enabled: true, tools: ['bytedcli'] }), ALICE, 'om_old');
    await h.run(firstScheduledTurn);
    const env = identityBody('bytedcli', firstScheduledTurn);
    expect(env).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(env).toContain(firstScheduledTurn);
    expect(env).not.toContain('old-human');
    expect(env).not.toContain('unauthorized-human');
  });

  it('runs a claimed task as its claimant, ahead of a creator who still has access', async () => {
    const h = await targetHarness();
    directSchedule(h, {
      ownerOpenId: BOB, ownerUnionId: 'on_bob',
      runAsClaim: { openId: ALICE, unionId: 'on_alice', larkAppId: APP, claimedAt: '2026-10-26T02:00:00.000Z' },
    });
    h.scopeValues.canOperate.mockReturnValue(true);
    byteCloudJwts.set(ALICE, { cn: 'claimant-alice' });
    byteCloudJwts.set(BOB, { cn: 'creator-bob' });
    await h.run(firstScheduledTurn);
    const env = identityBody('bytedcli', firstScheduledTurn);
    expect(env).toContain('claimant-alice');
    expect(env).not.toContain('creator-bob');
    expect(h.scopeValues.canOperate).toHaveBeenCalledWith(APP, 'oc_chat', ALICE, 'on_alice');
  });

  it('does not ask for a claimant when an explicit task Run as is already frozen', async () => {
    const h = await targetHarness();
    const runAsUser = { larkAppId: APP, openId: ALICE, unionId: 'on_alice' };
    directSchedule(h, { ownerOpenId: undefined, ownerUnionId: undefined, runAsUser });
    h.ds.session.replyTargets[firstScheduledTurn] = {
      automationUser: runAsUser,
      automationIdentitySource: 'task',
      automationIdentityTools: ['bytedcli'],
    };
    byteCloudJwts.set(ALICE, { cn: 'explicit-run-as' });

    await h.run(firstScheduledTurn);

    expect(identityBody('bytedcli', firstScheduledTurn)).toContain('explicit-run-as');
    expect(h.scopeValues.noteScheduledIdentityRestored).not.toHaveBeenCalled();
  });

  it('does not ask for a claimant when the bot automatic default is already frozen', async () => {
    const h = await targetHarness();
    const automaticUser = { larkAppId: APP, openId: ALICE, unionId: 'on_alice' };
    directSchedule(h, { ownerOpenId: undefined, ownerUnionId: undefined });
    h.scopeValues.getBot = () => ({ config: {
      ...botConfig({ enabled: true, tools: ['bytedcli'] }),
      automationIdentity: { user: automaticUser, tools: ['bytedcli'] },
    } });
    h.ds.session.replyTargets[firstScheduledTurn] = {
      automationUser: automaticUser,
      automationIdentitySource: 'bot_default',
      automationIdentityTools: ['bytedcli'],
    };
    byteCloudJwts.set(ALICE, { cn: 'bot-default-run-as' });

    await h.run(firstScheduledTurn);

    expect(identityBody('bytedcli', firstScheduledTurn)).toContain('bot-default-run-as');
    expect(h.scopeValues.noteScheduledIdentityRestored).not.toHaveBeenCalled();
  });

  it('keeps a scoped bot default on its own tools and publishes the creator for out-of-scope tools', async () => {
    const h = await targetHarness();
    const defaultUser = { larkAppId: APP, openId: 'ou_default', unionId: 'on_default' };
    directSchedule(h);
    h.scopeValues.getBot = () => ({ config: {
      ...botConfig({ enabled: true, tools: ['lark-cli', 'bytedcli'], fallback: 'none' }),
      automationIdentity: { user: defaultUser, tools: ['lark-cli'], credentialSource: 'local' },
    } });
    h.ds.session.replyTargets[firstScheduledTurn] = {
      automationUser: defaultUser,
      automationIdentitySource: 'bot_default',
      automationIdentityTools: ['lark-cli'],
    };
    larkHomes.set(defaultUser.openId, '/homes/default-c');
    larkHomes.set(ALICE, '/homes/creator-alice');
    byteCloudJwts.set(defaultUser.openId, { cn: 'default-c-cloud' });
    byteCloudJwts.set(ALICE, { cn: 'creator-cloud' });

    await h.run(firstScheduledTurn);

    const larkBody = identityBody('lark-cli', firstScheduledTurn);
    expect(larkBody).toContain('/homes/default-c');
    expect(larkBody).not.toContain('/homes/creator-alice');
    const cloudBody = identityBody('bytedcli', firstScheduledTurn);
    expect(cloudBody).toContain('creator-cloud');
    expect(cloudBody).not.toContain('default-c-cloud');
    expect(h.scopeValues.noteScheduledIdentityRestored).toHaveBeenCalledWith(h.ds,
      expect.objectContaining({ id: 'a1b2c3d4' }), firstScheduledTurn,
      { ok: true, openId: ALICE, unionId: 'on_alice', source: 'creator' });
    // The claim card is settled against the durable authority task, never a
    // copy with the scoped default injected as a whole-turn runAsUser.
    const claimTask = (h.scopeValues.noteScheduledIdentityRestored as any).mock.calls.at(-1)?.[1];
    expect(claimTask.runAsUser).toBeUndefined();
  });

  it('denies out-of-scope tools instead of reusing a scoped bot default when no creator is usable', async () => {
    const h = await targetHarness();
    const defaultUser = { larkAppId: APP, openId: 'ou_default', unionId: 'on_default' };
    directSchedule(h, { ownerOpenId: undefined, ownerUnionId: undefined });
    h.scopeValues.getBot = () => ({ config: {
      ...botConfig({ enabled: true, tools: ['lark-cli', 'bytedcli'], fallback: 'none' }),
      automationIdentity: { user: defaultUser, tools: ['lark-cli'], credentialSource: 'local' },
    } });
    h.ds.session.replyTargets[firstScheduledTurn] = {
      automationUser: defaultUser,
      automationIdentitySource: 'bot_default',
      automationIdentityTools: ['lark-cli'],
    };
    larkHomes.set(defaultUser.openId, '/homes/default-c');
    byteCloudJwts.set(defaultUser.openId, { cn: 'default-c-cloud' });

    await h.run(firstScheduledTurn);

    expect(identityBody('lark-cli', firstScheduledTurn)).toContain('/homes/default-c');
    const cloudBody = identityBody('bytedcli', firstScheduledTurn);
    expect(cloudBody).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(cloudBody).not.toContain('default-c-cloud');
    expect(h.scopeValues.noteScheduledIdentityRestored).not.toHaveBeenCalled();
  });

  it('lets an out-of-scope tool use its independent fixed user beside a scoped bot default', async () => {
    const h = await targetHarness();
    const defaultUser = { larkAppId: APP, openId: 'ou_default', unionId: 'on_default' };
    const fixedUser = { larkAppId: APP, openId: 'ou_fixed', unionId: 'on_fixed' };
    directSchedule(h);
    h.scopeValues.getBot = () => ({ config: {
      ...botConfig({ enabled: true, tools: ['lark-cli'], fallback: 'none' }),
      automationIdentity: { user: defaultUser, tools: ['lark-cli'], credentialSource: 'local' },
      toolIdentity: { user: fixedUser, tools: ['bytedcli'], credentialSource: 'local' },
    } });
    h.ds.session.replyTargets[firstScheduledTurn] = {
      automationUser: defaultUser,
      automationIdentitySource: 'bot_default',
      automationIdentityTools: ['lark-cli'],
    };
    larkHomes.set(defaultUser.openId, '/homes/default-c');
    byteCloudJwts.set(fixedUser.openId, { cn: 'fixed-b-cloud' });
    byteCloudJwts.set(ALICE, { cn: 'creator-cloud' });

    await h.run(firstScheduledTurn);

    expect(identityBody('lark-cli', firstScheduledTurn)).toContain('/homes/default-c');
    const cloudBody = identityBody('bytedcli', firstScheduledTurn);
    expect(cloudBody).toContain('fixed-b-cloud');
    expect(cloudBody).not.toContain('creator-cloud');
  });

  it('evaluates every governed tool on its independent baseline for an explicit empty scope', async () => {
    const h = await targetHarness();
    const defaultUser = { larkAppId: APP, openId: 'ou_default', unionId: 'on_default' };
    directSchedule(h);
    h.scopeValues.getBot = () => ({ config: {
      ...botConfig({ enabled: true, tools: ['lark-cli', 'bytedcli'], fallback: 'none' }),
      automationIdentity: { user: defaultUser, tools: [], credentialSource: 'local' },
    } });
    h.ds.session.replyTargets[firstScheduledTurn] = {
      automationUser: defaultUser,
      automationIdentitySource: 'bot_default',
      automationIdentityTools: [],
    };
    larkHomes.set(defaultUser.openId, '/homes/default-c');
    larkHomes.set(ALICE, '/homes/creator-alice');
    byteCloudJwts.set(defaultUser.openId, { cn: 'default-c-cloud' });
    byteCloudJwts.set(ALICE, { cn: 'creator-cloud' });

    await h.run(firstScheduledTurn);

    expect(identityBody('lark-cli', firstScheduledTurn)).toContain('/homes/creator-alice');
    expect(identityBody('lark-cli', firstScheduledTurn)).not.toContain('/homes/default-c');
    const cloudBody = identityBody('bytedcli', firstScheduledTurn);
    expect(cloudBody).toContain('creator-cloud');
    expect(cloudBody).not.toContain('default-c-cloud');
  });

  it.each([
    ['bot_default', { source: 'bot_default' }],
    ['automatic_default', { source: 'automatic_default' }],
    ['a frozen fixed bot user', { source: 'none', baseline: {
      perTurnTools: ['bytedcli'], perTurnCredentialSource: 'local' as const,
      fixedBotUser: { user: { larkAppId: APP, openId: 'ou_fixed', unionId: 'on_fixed' },
        tools: ['bytedcli'], credentialSource: 'local' as const },
    } }],
  ] as const)('refuses a scheduled turn whose missing snapshot expected %s even after the live default was cleared', async (_label, decisionPatch) => {
    const h = await targetHarness();
    directSchedule(h, { ownerOpenId: undefined, ownerUnionId: undefined });
    h.scopeValues.getBot = () => ({ config: botConfig({ enabled: true, tools: ['bytedcli'] }) });
    h.ds.session.replyTargets[firstScheduledTurn] = {
      toolIdentityDecision: {
        v: 1, authority: 'automatic', mode: 'host', tools: ['bytedcli'],
        frozenAt: new Date(0).toISOString(), ...decisionPatch,
      },
    };
    const publish = vi.fn();
    h.scopeValues.publishTurnCliIdentity = publish;
    await expect(h.run(firstScheduledTurn)).rejects.toThrow('schedule_execution_identity_snapshot_missing');
    expect(publish).not.toHaveBeenCalled();
  });

  it('runs an ownerless scheduled turn as the bot owner, never the talk-only session principal', async () => {
    const h = await targetHarness();
    h.scopeValues.getOwnerOpenId.mockReturnValue(ALICE);
    directSchedule(h, { ownerOpenId: undefined, ownerUnionId: undefined });
    h.ds.session.identityPrincipalOpenId = BOB;
    const principal = vi.fn(() => BOB);
    h.scopeValues.sessionPrincipalOpenId = principal;
    byteCloudJwts.set(ALICE, { cn: 'schedule-bot-owner' });
    byteCloudJwts.set(BOB, { cn: 'talk-only-last-speaker' });
    await h.run(firstScheduledTurn);
    const env = identityBody('bytedcli', firstScheduledTurn);
    expect(env).toContain('schedule-bot-owner');
    expect(env).not.toContain('talk-only-last-speaker');
    expect(principal).not.toHaveBeenCalled();
    expect(h.scopeValues.canOperate).toHaveBeenCalledWith(APP, 'oc_chat', ALICE);
    expect(h.scopeValues.noteScheduledIdentityRestored).not.toHaveBeenCalled();
  });

  it('withholds an ownerless schedule with no bot owner instead of using the talk-only principal', async () => {
    const h = await targetHarness();
    directSchedule(h, { ownerOpenId: undefined, ownerUnionId: undefined });
    h.ds.session.identityPrincipalOpenId = BOB;
    const principal = vi.fn(() => BOB);
    h.scopeValues.sessionPrincipalOpenId = principal;
    byteCloudJwts.set(BOB, { cn: 'talk-only-without-owner' });
    await h.run(firstScheduledTurn);
    const env = identityBody('bytedcli', firstScheduledTurn);
    expect(env).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(env).not.toContain('talk-only-without-owner');
    expect(principal).not.toHaveBeenCalled();
  });

  it.each([
    ['schedule', firstScheduledTurn],
    ['no-sender', 'bgnotify-principal-revocation'],
  ] as const)('withholds a %s fallback when admission is lost before the credential write', async (kind, turnId) => {
    const h = await targetHarness();
    if (kind === 'schedule') {
      h.scopeValues.getOwnerOpenId.mockReturnValue(ALICE);
      directSchedule(h, { ownerOpenId: undefined, ownerUnionId: undefined });
      h.ds.session.identityPrincipalOpenId = BOB;
    } else {
      h.ds.session.identityPrincipalOpenId = ALICE;
    }
    byteCloudJwts.set(ALICE, { cn: `revoked-${kind}-before-write` });
    let checks = 0;
    h.scopeValues.canOperate.mockImplementation(() => ++checks < 3);
    await h.run(turnId);
    expect(published('bytedcli', turnId)).toBe(false);
    expect(checks).toBeGreaterThanOrEqual(3);
  });

  it('withholds an ownerless schedule if the bot owner changes during publication', async () => {
    const h = await targetHarness();
    directSchedule(h, { ownerOpenId: undefined, ownerUnionId: undefined });
    byteCloudJwts.set(ALICE, { cn: 'replaced-schedule-owner' });
    let checks = 0;
    h.scopeValues.getOwnerOpenId.mockImplementation(() => ++checks < 3 ? ALICE : BOB);
    await h.run(firstScheduledTurn);
    expect(published('bytedcli', firstScheduledTurn)).toBe(false);
    expect(checks).toBeGreaterThanOrEqual(3);
  });

  it('withholds an ownerless schedule when the bot owner loses operate, never falling to a talk-only principal', async () => {
    const h = await targetHarness();
    h.scopeValues.getOwnerOpenId.mockReturnValue(ALICE);
    directSchedule(h, { ownerOpenId: undefined, ownerUnionId: undefined });
    h.ds.session.identityPrincipalOpenId = BOB;
    const principal = vi.fn(() => BOB);
    h.scopeValues.sessionPrincipalOpenId = principal;
    h.scopeValues.canOperate.mockReturnValue(false);
    byteCloudJwts.set(ALICE, { cn: 'revoked-schedule-owner' });
    byteCloudJwts.set(BOB, { cn: 'talk-only-after-owner-revoked' });
    await h.run(firstScheduledTurn);
    const env = identityBody('bytedcli', firstScheduledTurn);
    expect(env).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(env).not.toContain('revoked-schedule-owner');
    expect(env).not.toContain('talk-only-after-owner-revoked');
    expect(principal).not.toHaveBeenCalled();
  });

  it.each([
    { ownerOpenId: BOB, ownerUnionId: 'on_bob' },
    { runAsClaim: { openId: BOB, unionId: 'on_bob', larkAppId: APP, claimedAt: '2026-10-26T02:00:00.000Z' } },
  ])('does not promote the session principal after a creator or claimant loses access: %o', async patch => {
    const h = await targetHarness();
    directSchedule(h, patch);
    h.ds.session.identityPrincipalOpenId = ALICE;
    byteCloudJwts.set(BOB, { cn: 'lapsed-bob' });
    byteCloudJwts.set(ALICE, { cn: 'principal-alice' });
    await h.run(firstScheduledTurn);
    const env = identityBody('bytedcli', firstScheduledTurn);
    expect(env).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(env).not.toContain('principal-alice');
    expect(env).not.toContain('lapsed-bob');
    expect(h.scopeValues.noteScheduledIdentityRestored).not.toHaveBeenCalled();
  });

  it('a creator who still has access gets no claim card', async () => {
    const h = await targetHarness();
    directSchedule(h);
    byteCloudJwts.set(ALICE, { cn: 'creator-alice' });
    await h.run(firstScheduledTurn);
    expect(identityBody('bytedcli', firstScheduledTurn)).toContain('creator-alice');
    expect(h.scopeValues.noteSessionPrincipal).toHaveBeenCalledWith(h.ds, ALICE, expect.any(Function));
    // A card still asking for a claimant from an earlier fire gets settled.
    expect(h.scopeValues.noteScheduledIdentityRestored).toHaveBeenCalledWith(h.ds, expect.objectContaining({ id: 'a1b2c3d4' }),
      firstScheduledTurn, { ok: true, openId: ALICE, unionId: 'on_alice', source: 'creator' });
  });

  it('does not record an older scheduled creator after a newer current turn exists', async () => {
    const sessionStore = await import('../src/services/session-store.js');
    const update = vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
    try {
      const h = await targetHarness();
      directSchedule(h);
      h.scopeValues.noteSessionPrincipal = recordSessionPrincipal as any;
      h.ds.currentTurnId = firstScheduledTurn;
      const preparation = h.run(firstScheduledTurn);
      // The scheduled preparation reaches an await before its principal write.
      h.ds.currentTurnId = 'om_newer_human';
      await preparation;
      expect(h.ds.session.identityPrincipalOpenId).toBeUndefined();
    } finally {
      update.mockRestore();
    }
  });

  it('publishes a denial when the scheduled creator has not authorized the tool', async () => {
    const h = await targetHarness();
    directSchedule(h);
    await h.run(firstScheduledTurn);
    expect(identityBody('bytedcli', firstScheduledTurn))
      .toContain("BOTMUX_IDENTITY_MODE='denied'");
  });

  it('honors open-mode schedule creators without requiring dashboard admin membership', async () => {
    const h = await targetHarness();
    directSchedule(h);
    h.scopeValues.getDashboardAdminOpenIds = () => [];
    h.scopeValues.canOperate.mockReturnValue(true);
    byteCloudJwts.set(ALICE, { cn: 'open-mode-alice' });
    await h.run(firstScheduledTurn);
    expect(h.scopeValues.canOperate).toHaveBeenCalledWith(APP, 'oc_chat', ALICE, 'on_alice');
    expect(identityBody('bytedcli', firstScheduledTurn)).toContain('open-mode-alice');
  });

  it('prepares restored completed one-shot turns without allowing paused tasks', async () => {
    const h = await targetHarness();
    const { authority } = directSchedule(h, {
      parsed: { kind: 'once', timestamp: Date.now() }, disabledReason: 'once_completed',
    });
    authority.state = 'completed';
    byteCloudJwts.set(ALICE, { cn: 'restored-alice' });
    await h.run(firstScheduledTurn);
    expect(identityBody('bytedcli', firstScheduledTurn)).toContain('restored-alice');
    authority.state = 'paused';
    await expect(h.run(nextScheduledTurn)).rejects.toThrow('refusing identity');
  });

  it('rejects missing authority and wrong target chat before publishing credentials', async () => {
    const h = await targetHarness();
    await expect(h.run(firstScheduledTurn)).rejects.toThrow('authority record missing');
    directSchedule(h, { chatId: 'oc_other' });
    await expect(h.run(firstScheduledTurn)).rejects.toThrow('target does not match');
  });

  it('keeps disabled trigger-user authentication inert for scheduled turns', async () => {
    const h = await targetHarness();
    h.scopeValues.getBot = () => ({ config: botConfig({ enabled: false }) });
    directSchedule(h, { ownerOpenId: undefined, ownerUnionId: undefined });
    await h.run(firstScheduledTurn);
    expect(published('bytedcli', firstScheduledTurn)).toBe(false);
    expect(h.scopeValues.noteScheduledIdentityRestored).not.toHaveBeenCalled();
  });
  it.each(['live', 'restored'])('a proven human turn does not depend on the delegation store (%s)', async mode => {
    const h = await targetHarness();
    writeFileSync(join(dir, 'dispatch-user-delegations.json'), 'corrupt-json');
    h.ds.session.replyTargets.om_human = { senderOpenId: BOB, rootMessageId: 'om_root', updatedAt: new Date().toISOString(),
      ...(mode === 'restored' ? { participants: [{ openId: BOB, isBot: false }] } : {}),
    };
    if (mode === 'live') h.ds.activeInteractiveTurn = { turnId: 'om_human', caller: {
      senderType: 'user', requestLarkAppId: APP, requestUserOpenId: BOB,
    } };
    byteCloudJwts.set(BOB, { cn: 'direct-human' });
    await h.run('om_human');
    expect(identityBody('bytedcli', 'om_human')).toContain('direct-human');
    expect(h.resolveTargetAppOpenId).not.toHaveBeenCalled();
  });
  it('does not let an older delegated turn overwrite the principal recorded by a newer human turn', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    const sessionStore = await import('../src/services/session-store.js');
    const update = vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
    let releaseMapping: ((value: { status: 'resolved'; openId: string }) => void) | undefined;
    let t1: Promise<void> | undefined;
    try {
      const h = await targetHarness();
      h.scopeValues.noteSessionPrincipal = recordSessionPrincipal as any;
      h.ds.worker = { pid: process.pid, killed: false };
      h.ds.session.status = 'active';
      h.ds.currentTurnId = 'om_kickoff';
      let markMappingStarted!: () => void;
      const mappingStarted = new Promise<void>(resolve => { markMappingStarted = resolve; });
      h.resolveTargetAppOpenId.mockImplementationOnce(() => {
        markMappingStarted();
        return new Promise(resolve => { releaseMapping = resolve; });
      });
      // T1 has a real signed delegation but is still waiting for its target mapping.
      t1 = h.run('om_kickoff');
      await mappingStarted;

      // T2 is an ordinary human turn and records Bob while T1 is suspended.
      beginReplyTargetTurn(h.ds, 'om_root', 'om_t2', '2026-12-01T00:00:01.000Z', {
        senderOpenId: BOB, participants: [{ openId: BOB, isBot: false }],
      });
      h.ds.currentTurnId = 'om_t2';
      byteCloudJwts.set(BOB, { cn: 'newer-bob' });
      await h.run('om_t2');
      expect(h.ds.session.identityPrincipalOpenId).toBe(BOB);

      // T1 now resolves to Alice. Its late write must not roll the principal back.
      releaseMapping!({ status: 'resolved', openId: 'ou_alice_target' });
      releaseMapping = undefined;
      await t1;
      expect(h.ds.session.identityPrincipalOpenId).toBe(BOB);
    } finally {
      releaseMapping?.({ status: 'resolved', openId: 'ou_alice_target' });
      await t1;
      update.mockRestore();
      vi.useRealTimers();
    }
  });

  it('does not publish a cross-chat followed-thread sender as the origin human', async () => {
    const h = await targetHarness();
    beginReplyTargetTurn(h.ds, 'om_root', 'om_cross_chat', '2026-11-20T00:00:00.000Z', {
      senderOpenId: BOB,
      participants: [{ openId: BOB, isBot: false }],
      crossChatOrigin: {
        sourceChatId: 'oc_origin', followedChatId: 'oc_followed', followedRootMessageId: 'om_sent_in_followed',
      },
    });
    byteCloudJwts.set(BOB, { cn: 'must-not-use-cross-chat-sender' });
    await h.run('om_cross_chat');
    const env = identityBody('bytedcli', 'om_cross_chat');
    expect(env).not.toContain('must-not-use-cross-chat-sender');
    expect(env).toContain('[reason=no_sender]');
  });
  it('keeps a cross-chat sender blocked when its pinned reply target outlives the context map', async () => {
    const h = await targetHarness();
    h.ds.session.cronTaskReplyAnchors = { task: { turnId: 'om_cross_chat', createdAtMs: 0 } };
    beginReplyTargetTurn(h.ds, 'om_root', 'om_cross_chat', '2026-11-20T00:00:00.000Z', {
      senderOpenId: BOB,
      participants: [{ openId: BOB, isBot: false }],
      crossChatOrigin: {
        sourceChatId: 'oc_origin', followedChatId: 'oc_followed', followedRootMessageId: 'om_sent_in_followed',
      },
    });
    for (let i = 0; i < 1000 && h.ds.session.turnReplyContexts.om_cross_chat; i++) {
      beginReplyTargetTurn(h.ds, 'om_root', `om_later_${i}`, new Date(Date.parse('2026-11-20T00:00:00.000Z') + (i + 1) * 1000).toISOString());
    }
    expect(h.ds.session.turnReplyContexts.om_cross_chat).toBeUndefined();
    expect(h.ds.session.replyTargets.om_cross_chat.crossChatOrigin).toBeDefined();
    byteCloudJwts.set(BOB, { cn: 'must-not-use-pruned-cross-chat-sender' });
    await h.run('om_cross_chat');
    const env = identityBody('bytedcli', 'om_cross_chat');
    expect(env).not.toContain('must-not-use-pruned-cross-chat-sender');
    expect(env).toContain('[reason=no_sender]');
  });
  it('a delegated bot turn still refuses a corrupt delegation store', async () => {
    const h = await targetHarness();
    writeFileSync(join(dir, 'dispatch-user-delegations.json'), 'corrupt-json');
    byteCloudJwts.set(ALICE, { cn: 'must-not-leak' });
    byteCloudJwts.set('ou_peer', { cn: 'must-not-use-peer' });
    await h.run();
    const env = identityBody('bytedcli', 'om_kickoff');
    expect(env).not.toContain('must-not-');
  });
  it.each(['participants', 'quote'])('does not publish a peer bot as a human (%s)', async evidence => {
    const h = await targetHarness();
    h.ds.session.replyTargets.om_peer = { senderOpenId: 'ou_peer', rootMessageId: 'om_root', updatedAt: new Date().toISOString(),
      ...(evidence === 'participants' ? { participants: [{ openId: 'ou_peer', isBot: true }] } : {}),
    };
    if (evidence === 'quote') {
      h.ds.session.quoteTargetId = 'om_peer'; h.ds.session.quoteTargetSenderIsBot = true;
    }
    byteCloudJwts.set('ou_peer', { cn: 'must-not-use-peer' });
    await h.run('om_peer');
    expect(identityBody('bytedcli', 'om_peer')).not.toContain('must-not-use-peer');
  });
  it('uses a source-authorized task only for its exact proven target turn', async () => {
    const h = await targetHarness({ member: false, taskConsent: true });
    byteCloudJwts.set(ALICE, { cn: 'test-task-user' });
    await h.run();
    expect(identityBody('bytedcli', 'om_kickoff')).toContain('test-task-user');
    await h.run('om_unrelated');
    expect(identityBody('bytedcli', 'om_unrelated')).not.toContain('test-task-user');
  });

  it('withholds a ByteCloud task identity for a Meego-only target', async () => {
    const h = await targetHarness({ taskConsent: true });
    h.scopeValues.getBot = () => ({ config: botConfig({ enabled: true, capabilities: ['meego'] }) });
    byteCloudJwts.set(ALICE, { cn: 'private-task-user' });
    await h.run();
    expect(identityBody('bytedcli', 'om_kickoff')).toContain("BOTMUX_IDENTITY_MODE='denied'");
  });

  it('does not publish task credentials to disk when the worker changes model during lookup', async () => {
    const h = await targetHarness({ taskConsent: true, member: false });
    const read = h.scopeValues.readTaskBinding;
    h.scopeValues.readTaskBinding = async (...args: Parameters<typeof read>) => {
      h.ds.reportedModel = 'single';
      return read(...args);
    };
    byteCloudJwts.set(ALICE, { cn: 'private-task-user' });
    await h.run();
    const body = readFileSync(sessionIdentityPath(dir, SESSION, 'bytedcli'), 'utf8');
    expect(body).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(body).not.toContain('private-task-user');
  });

  it.each(['hub-only', 'shared-chat', 'file-identity'] as const)('refuses an unisolated or group-only recipient: %s', async kind => {
    const h = await targetHarness({ member: false, taskConsent: true, botAccess: kind !== 'hub-only',
      scope: kind === 'shared-chat' ? 'chat' : 'thread' });
    if (kind === 'file-identity') h.ds.reportedModel = 'single';
    byteCloudJwts.set(ALICE, { cn: 'test-task-user' });
    await h.run();
    expect(h.scopeValues.logger.info).toHaveBeenCalledWith(expect.stringContaining(
      'result=' + (kind === 'hub-only' ? 'target_access_denied' : 'task_turn_isolation_required')));
  });

  it('refuses task credentials after the origin revokes an approved decision', async () => {
    const h = await targetHarness({ member: false, taskConsent: true });
    const { answerDispatchTaskConsent, TASK_CONSENT_ACTION } = await import('../src/im/lark/dispatch-task-consent.js');
    // Approval is revocable: approved -> denied is the supported terminal flip.
    expect(await answerDispatchTaskConsent(dir, 'target-test-secret', 'cli_source', {
      action: { value: { action: TASK_CONSENT_ACTION, root: 'om_root', choice: 'deny' } },
      operator: { open_id: ALICE },
      context: { open_message_id: 'om_consent', open_chat_id: 'oc_source' },
    })).toBe(true);
    byteCloudJwts.set(ALICE, { cn: 'revoked-must-not-publish' });
    await h.run();
    const body = identityBody('bytedcli', 'om_kickoff');
    expect(body).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(body).not.toContain('revoked-must-not-publish');
  });

  it('withholds task credentials when its source approval card is withdrawn', async () => {
    const h = await targetHarness({ member: false, taskConsent: true });
    h.scopeValues.dispatchConsentCardAvailable = async () => false;
    byteCloudJwts.set(ALICE, { cn: 'withdrawn-card-must-not-publish' });
    await h.run();
    const body = identityBody('bytedcli', 'om_kickoff');
    expect(body).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(body).not.toContain('withdrawn-card-must-not-publish');
  });

  it('keeps renewing a task turn after a transient recipient validation failure', async () => {
    const h = await targetHarness({ member: false, taskConsent: true });
    const expiringJwt = [
      Buffer.from('{"alg":"none"}').toString('base64url'),
      Buffer.from(JSON.stringify({ region: 'cn', exp: Math.floor(Date.now() / 1000) + 60 })).toString('base64url'),
      'sig',
    ].join('.');
    byteCloudJwts.set(ALICE, { cn: expiringJwt });
    await h.run();
    expect(trackedBytedcliRenewalCount()).toBe(1);
    // The first renewal sweep meets a transient platform failure. A false
    // result here would permanently drop the renewal entry; a throw keeps it.
    h.resolveTargetAppOpenId.mockResolvedValueOnce({ status: 'transient' });
    expect(await renewExpiringBytedcliIdentities()).toBe(0);
    expect(renewBytedcliJwts).not.toHaveBeenCalled();
    expect(trackedBytedcliRenewalCount()).toBe(1);
    // Once the platform recovers, the retained entry renews on the next sweep.
    const fresh = 'fresh-cloud-jwt-after-transient';
    vi.mocked(renewBytedcliJwts).mockResolvedValueOnce({ cloudJwt: fresh });
    expect(await renewExpiringBytedcliIdentities()).toBe(1);
    expect(identityBody('bytedcli', 'om_kickoff')).toContain(fresh);
  });

  it('re-checks the task decision at publication time, not only at recipient lookup', async () => {
    const h = await targetHarness({ member: false, taskConsent: true });
    const read = h.scopeValues.readTaskBinding;
    let reads = 0;
    h.scopeValues.readTaskBinding = async (...args: Parameters<typeof read>) => {
      const binding = await read(...args);
      // First read is the recipient lookup (still approved, so the closure is
      // installed); every later read is the per-use re-check inside that closure.
      if (reads++ === 0) return binding;
      return { ...binding, taskOwner: { ...binding!.taskOwner!, decision: 'denied' as const } };
    };
    byteCloudJwts.set(ALICE, { cn: 'revoked-during-publish' });
    await h.run();
    const body = identityBody('bytedcli', 'om_kickoff');
    expect(body).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(body).not.toContain('revoked-during-publish');
  });

  it('reports unavailable member verification without telling the human to log in again', async () => {
    const h = await targetHarness({ memberError: true });
    byteCloudJwts.set(ALICE, { cn: 'must-not-leak' });
    await h.run();
    const env = identityBody('bytedcli', 'om_kickoff');
    expect(env).toContain('membership verification is unavailable');
    expect(env).toContain('report --dispatch-root om_root');
    expect(env).not.toContain('ask the original human to authorize');
    expect(env).not.toContain('must-not-leak');
  });
  it.each(['chat', 'thread'] as const)('publishes original credentials after signed dispatch + cross-app resolution (%s)', async scope => {
    const h = await targetHarness({ scope });
    byteCloudJwts.set(ALICE, { cn: 'original-user' });
    await h.run();
    expect(h.resolveTargetAppOpenId).toHaveBeenCalledExactlyOnceWith(APP, 'on_alice');
    expect(identityBody('bytedcli', 'om_kickoff')).toContain('original-user');
    // The receiving side records who the turn's tools will run as, and from whom.
    expect(h.scopeValues.logger.info).toHaveBeenCalledWith(expect.stringMatching(
      /^\[dispatch-user:audit\] receive source=cli_source target=cli_bot union=on_alice .*turn=om_kickoff .*tools=bytedcli .*result=delegated$/,
    ));
  });
  it.each([
    [{ mapping: 'transient' as const }, 'target_validation_unavailable'],
    [{ mapping: 'definitive' as const }, 'target_identity_unresolved'],
    [{ memberError: true }, 'target_validation_unavailable'],
    [{ member: false }, 'target_chat_membership_required'],
    [{ talk: false }, 'target_access_denied'],
  ] as const)('denies identity when target cannot validate user %j', async (options, expectedReason) => {
    const h = await targetHarness(options);
    byteCloudJwts.set(ALICE, { cn: 'must-not-leak' });
    await h.run();
    const env = identityBody('bytedcli', 'om_kickoff');
    expect(env).not.toContain('must-not-leak');
    expect(env).toContain('report --dispatch-root om_root');
    expect(h.scopeValues.logger.info).toHaveBeenCalledWith(expect.stringMatching(
      new RegExp(`result=${expectedReason}$`),
    ));
  });
  it('never uses root binding for an unrelated later turn', async () => {
    const h = await targetHarness();
    byteCloudJwts.set(ALICE, { cn: 'must-not-leak' });
    await h.run('om_unrelated');
    expect(h.resolveTargetAppOpenId).not.toHaveBeenCalled();
    expect(identityBody('bytedcli', 'om_unrelated')).not.toContain('must-not-leak');
  });
  it('publishes the persisted bytedcli scope for an exact delegated scheduled turn', async () => {
    const h = await targetHarness();
    const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    const task = { id: 'a1b2c3d4', chatId: 'oc_chat' };
    h.scopeValues.scheduleAuthorityStore = { getRecord: () => ({
      kind: 'delegated', state: 'active', task,
      controlOpenId: 'ou_alice_target', controlUnionId: 'on_alice',
      credentialOpenId: ALICE, runScopes: ['bytedcli'], selfManage: true,
      sourceMessageId: 'om_root',
    }) };
    h.scopeValues.authorizeDelegatedScheduleRun = vi.fn(async () => ({
      task, targetOpenId: 'ou_alice_target',
    }));
    h.scopeValues.readGlobalConfig = () => ({ scheduleDelegation: {
      runEnabled: true, runScopes: ['bytedcli'],
    } });
    h.scopeValues.getDashboardAdminOpenIds = () => ['ou_alice_target'];
    byteCloudJwts.set(ALICE, { cn: 'scheduled-original-user' });
    await h.run(turnId);
    expect(identityBody('bytedcli', turnId))
      .toContain('scheduled-original-user');
    expect(h.ds.scheduledToolActors).toBeUndefined();
  });

  it('rejects a native-admitted delegated turn after config becomes auth-off managed before preparation', async () => {
    const h = await targetHarness();
    const { authorizeDelegatedScheduleRun } = await import('../src/core/schedule-delegated-runtime.js');
    const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    const task = { id: 'a1b2c3d4', chatId: 'oc_chat', larkAppId: APP };
    const authority = {
      kind: 'delegated' as const, state: 'active' as const, task,
      controlOpenId: 'ou_alice_target', controlUnionId: 'on_alice',
      credentialOpenId: 'ou_alice_target', runScopes: [], selfManage: false,
    };
    const native = { ...botConfig({ enabled: false }), larkToolBinding: false };
    let cliConfig = native;
    const publication = vi.fn(async () => []);
    h.scopeValues.getBot = () => ({ config: cliConfig });
    h.scopeValues.scheduleAuthorityStore = { getRecord: () => authority };
    h.scopeValues.readGlobalConfig = () => ({ scheduleDelegation: { runEnabled: true, runScopes: [] } });
    h.scopeValues.getDashboardAdminOpenIds = () => ['ou_alice_target'];
    h.scopeValues.publishTurnCliIdentity = publication;
    (h.scopeValues as any).authorizeDelegatedScheduleRun = authorizeDelegatedScheduleRun;

    await authorizeDelegatedScheduleRun(task, authority as any, {
      runEnabled: true, hostRunScopes: [], adminOpenIds: ['ou_alice_target'],
      triggerUserAuth: native.triggerUserAuth, larkToolBinding: false,
      resolveTargetOpenId: async () => 'ou_alice_target',
      listChatMemberOpenIds: async () => ['ou_alice_target'],
    });
    cliConfig = { ...botConfig({ enabled: false }), larkToolBinding: true };
    await expect(h.run(turnId)).rejects.toThrow('requires triggerUserAuth isolation');
    expect(publication).not.toHaveBeenCalled();
    h.scopeValues.scheduleAuthorityStore = { getRecord: () => undefined };
    await expect(h.run(turnId)).rejects.toThrow('authority record missing');
  });

  it('clears a native controller actor when the same delegated turn is prepared as managed', async () => {
    const h = await targetHarness();
    const { authorizeDelegatedScheduleRun } = await import('../src/core/schedule-delegated-runtime.js');
    const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    const task = { id: 'a1b2c3d4', chatId: 'oc_chat', larkAppId: APP };
    const authority = {
      kind: 'delegated' as const, state: 'active' as const, task,
      controlOpenId: 'ou_alice_target', controlUnionId: 'on_alice',
      credentialOpenId: 'ou_alice_target', runScopes: [], selfManage: false,
    };
    let cliConfig = { ...botConfig({ enabled: false }), larkToolBinding: false };
    h.scopeValues.getBot = () => ({ config: cliConfig });
    h.scopeValues.scheduleAuthorityStore = { getRecord: () => authority };
    h.scopeValues.readGlobalConfig = () => ({ scheduleDelegation: { runEnabled: true, runScopes: [] } });
    h.scopeValues.getDashboardAdminOpenIds = () => ['ou_alice_target'];
    h.scopeValues.publishTurnCliIdentity = vi.fn(async () => []);
    (h.scopeValues as any).authorizeDelegatedScheduleRun = authorizeDelegatedScheduleRun;

    await h.run(turnId);
    expect(h.ds.scheduledControlActors?.get(turnId)?.openId).toBe('ou_alice_target');
    cliConfig = { ...botConfig({ enabled: true, tools: ['lark-cli', 'bytedcli'] }), larkToolBinding: true };
    await h.run(turnId);
    expect(h.ds.scheduledControlActors).toBeUndefined();
  });

  it.each([
    { from: 'native', to: 'managed', intermediate: undefined, expectedError: 'CLI execution policy changed during scheduled turn admission', expectedPublications: 0 },
    { from: 'managed', to: 'native', intermediate: undefined, expectedError: 'CLI execution policy changed during scheduled turn admission', expectedPublications: 1 },
    { from: 'native', to: 'native', intermediate: 'managed', expectedError: 'native scheduled control actor missing', expectedPublications: 0 },
  ] as const)('rejects an admission whose execution policy changes during delegated identity lookup: $from → $to', async ({ from, to, intermediate, expectedError, expectedPublications }) => {
    const h = await targetHarness();
    const { authorizeDelegatedScheduleRun } = await import('../src/core/schedule-delegated-runtime.js');
    const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    const task = { id: 'a1b2c3d4', chatId: 'oc_chat', larkAppId: APP };
    const authority = {
      kind: 'delegated' as const, state: 'active' as const, task,
      controlOpenId: 'ou_alice_target', controlUnionId: 'on_alice',
      credentialOpenId: 'ou_alice_target', runScopes: [], selfManage: false,
    };
    const native = { ...botConfig({ enabled: false }), larkToolBinding: false };
    const managed = { ...botConfig({ enabled: true, tools: ['lark-cli', 'bytedcli'] }), larkToolBinding: true };
    let cliConfig = from === 'native' ? native : managed;
    const publication = vi.fn(async () => []);
    let markLookupStarted!: () => void;
    let releaseLookup!: () => void;
    const lookupStarted = new Promise<void>(resolve => { markLookupStarted = resolve; });
    const lookupGate = new Promise<void>(resolve => { releaseLookup = resolve; });
    const lookup = vi.fn(async () => {
      markLookupStarted();
      await lookupGate;
      return { status: 'resolved' as const, openId: 'ou_alice_target' };
    });
    h.scopeValues.getBot = () => ({ config: cliConfig });
    h.scopeValues.scheduleAuthorityStore = { getRecord: () => authority };
    h.scopeValues.readGlobalConfig = () => ({ scheduleDelegation: { runEnabled: true, runScopes: [] } });
    h.scopeValues.getDashboardAdminOpenIds = () => ['ou_alice_target'];
    h.scopeValues.publishTurnCliIdentity = publication;
    h.scopeValues.resolveTargetAppOpenId = lookup;
    (h.scopeValues as any).authorizeDelegatedScheduleRun = authorizeDelegatedScheduleRun;

    const work = h.run(turnId);
    if (intermediate) cliConfig = intermediate === 'native' ? native : managed;
    await lookupStarted;
    cliConfig = to === 'native' ? native : managed;
    releaseLookup();
    await expect(work).rejects.toThrow(expectedError);
    expect(publication).toHaveBeenCalledTimes(expectedPublications);
    expect(h.ds.scheduledControlActors).toBeUndefined();
  });

  it('rejects a managed ABA when the only identity publication used native config', async () => {
    const h = await targetHarness();
    const { authorizeDelegatedScheduleRun } = await import('../src/core/schedule-delegated-runtime.js');
    const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    const task = { id: 'a1b2c3d4', chatId: 'oc_chat', larkAppId: APP };
    const authority = {
      kind: 'delegated' as const, state: 'active' as const, task,
      controlOpenId: 'ou_alice_target', controlUnionId: 'on_alice',
      credentialOpenId: 'ou_alice_target', runScopes: [], selfManage: false,
    };
    const native = { ...botConfig({ enabled: false }), larkToolBinding: false };
    const managed = { ...botConfig({ enabled: true, tools: ['lark-cli', 'bytedcli'] }), larkToolBinding: true };
    let cliConfig = managed;
    let markLookupStarted!: () => void;
    let releaseLookup!: () => void;
    let markPublicationStarted!: () => void;
    let releasePublication!: () => void;
    const lookupStarted = new Promise<void>(resolve => { markLookupStarted = resolve; });
    const lookupGate = new Promise<void>(resolve => { releaseLookup = resolve; });
    const publicationStarted = new Promise<void>(resolve => { markPublicationStarted = resolve; });
    const publicationGate = new Promise<void>(resolve => { releasePublication = resolve; });
    const publication = vi.fn(async () => {
      markPublicationStarted();
      await publicationGate;
      return [];
    });
    h.scopeValues.getBot = () => ({ config: cliConfig });
    h.scopeValues.scheduleAuthorityStore = { getRecord: () => authority };
    h.scopeValues.readGlobalConfig = () => ({ scheduleDelegation: { runEnabled: true, runScopes: [] } });
    h.scopeValues.getDashboardAdminOpenIds = () => ['ou_alice_target'];
    h.scopeValues.resolveTargetAppOpenId = vi.fn(async () => {
      markLookupStarted();
      await lookupGate;
      return { status: 'resolved' as const, openId: 'ou_alice_target' };
    });
    h.scopeValues.publishTurnCliIdentity = publication;
    (h.scopeValues as any).authorizeDelegatedScheduleRun = authorizeDelegatedScheduleRun;

    const work = h.run(turnId);
    await lookupStarted;
    cliConfig = native;
    releaseLookup();
    await publicationStarted;
    expect(publication.mock.calls[0]![0]?.botConfig.larkToolBinding).toBe(false);
    cliConfig = managed;
    releasePublication();
    await expect(work).rejects.toThrow('CLI execution policy changed during scheduled identity publication');
    expect(h.ds.scheduledControlActors).toBeUndefined();
    expect(h.ds.lastPublishedIdentityModel).toBeUndefined();
  });

  it('rejects a delegated turn whose controller is revoked during managed identity publication', async () => {
    const h = await targetHarness();
    const { authorizeDelegatedScheduleRun } = await import('../src/core/schedule-delegated-runtime.js');
    const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    const task = { id: 'a1b2c3d4', chatId: 'oc_chat', larkAppId: APP, ownerOpenId: undefined, ownerUnionId: undefined };
    const authority = {
      kind: 'delegated' as const, state: 'active' as const, task,
      grantId: 'schedule-child:cli_bot:parent01:schedule:parent01:run-1',
      controlOpenId: 'ou_alice_target', controlUnionId: 'on_alice',
      credentialOpenId: 'ou_alice_target', runScopes: [], selfManage: false,
    };
    let operators = ['ou_alice_target'];
    h.scopeValues.getBot = () => ({ config: { ...botConfig({ enabled: true, tools: ['lark-cli', 'bytedcli'] }), larkToolBinding: true } });
    h.scopeValues.scheduleAuthorityStore = { getRecord: () => authority };
    h.scopeValues.readGlobalConfig = () => ({ scheduleDelegation: { runEnabled: true, runScopes: [] } });
    h.scopeValues.getDashboardAdminOpenIds = () => operators;
    h.scopeValues.publishTurnCliIdentity = vi.fn(async () => {
      rememberProvenIdentityContent(dir, SESSION, turnId, 'bytedcli', 'must-be-revoked');
      rememberLarkToolDelegation(dir, SESSION, turnId, {
        credentialOpenId: 'ou_alice_target', unionId: 'on_alice', tools: ['bytedcli'], dispatchRoot: 'om_root',
      });
      operators = [];
      return [];
    });
    (h.scopeValues as any).authorizeDelegatedScheduleRun = authorizeDelegatedScheduleRun;

    await expect(h.run(turnId)).rejects.toThrow('schedule controller is no longer an allowed bot operator');
    expect(h.ds.scheduledControlActors).toBeUndefined();
    expect(h.ds.scheduledToolActors).toBeUndefined();
    expect(recallProvenIdentityContent(dir, SESSION, turnId, 'bytedcli')).toBeUndefined();
    expect(getLarkToolDelegation(dir, SESSION, turnId)).toBeUndefined();
    expect(activeIdentityTurns(dir, SESSION)).not.toContain(turnId);
    expect(h.ds.lastPublishedIdentityModel).toBeUndefined();
  });

  it('publishes an ownerless schedule child controller only as the exact-turn tool actor', async () => {
    const h = await targetHarness();
    const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    const task = {
      id: 'a1b2c3d4', chatId: 'oc_chat', ownerOpenId: undefined, ownerUnionId: undefined,
    };
    const authority = {
      kind: 'delegated', state: 'active', task,
      grantId: 'schedule-child:cli_app:parent01:schedule:parent01:run-1',
      controlOpenId: 'ou_alice_target', controlUnionId: 'on_alice',
      credentialOpenId: 'ou_alice_target', runScopes: [], selfManage: false,
    };
    let currentAuthority = authority;
    h.scopeValues.scheduleAuthorityStore = { getRecord: () => currentAuthority };
    h.scopeValues.readGlobalConfig = () => ({ scheduleDelegation: { runEnabled: true } });
    h.scopeValues.authorizeDelegatedScheduleRun = vi.fn(async () => ({
      task, targetOpenId: 'ou_alice_target', usesControllerToolActor: true,
    }));
    const publication = vi.fn(async () => []);
    h.scopeValues.publishTurnCliIdentity = publication;
    h.scopeValues.noteSenderUnionId = vi.fn();
    h.scopeValues.noteScheduledIdentityRestored = vi.fn();

    await h.run(turnId);

    expect(publication).toHaveBeenCalledWith(expect.objectContaining({
      senderOpenId: 'ou_alice_target', turnId,
    }));
    expect(publication.mock.calls[0]![0]).not.toHaveProperty('delegatedIdentity');
    expect(h.ds.scheduledToolActors?.get(turnId)).toEqual({
      openId: 'ou_alice_target', unionId: 'on_alice',
    });
    expect(task.ownerOpenId).toBeUndefined();
    expect(task.ownerUnionId).toBeUndefined();

    publication.mockImplementationOnce(async () => {
      currentAuthority = { ...authority, state: 'paused' };
      return [];
    });
    await expect(h.run(turnId)).rejects.toThrow();
    expect(h.ds.scheduledToolActors).toBeUndefined();
  });

  it('keeps an ownerless child\'s controller tool actor when its cold-started turn is replayed after the one-shot completed', async () => {
    // A child fired into a fresh or restored session publishes under the
    // single default; the new worker then reports proven. The one-shot was
    // already marked completed when its turn was dispatched, so the replay of
    // that admitted turn must still resolve the controller (owner path parity).
    const h = await targetHarness();
    const { authorizeDelegatedScheduleRun } = await import('../src/core/schedule-delegated-runtime.js');
    const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    const task = { id: 'a1b2c3d4', chatId: 'oc_chat', larkAppId: APP, enabled: true,
      parsed: { kind: 'once', runAt: '2026-11-16T12:00:00.000Z' } };
    const authority = {
      kind: 'delegated', state: 'active', task,
      grantId: 'schedule-child:cli_bot:parent01:schedule:parent01:run-1',
      controlOpenId: 'ou_alice_target', controlUnionId: 'on_alice',
      credentialOpenId: 'ou_alice_target', runScopes: [], selfManage: false,
    };
    let current: any = authority;
    h.scopeValues.scheduleAuthorityStore = { getRecord: () => current };
    h.scopeValues.readGlobalConfig = () => ({ scheduleDelegation: { runEnabled: true } });
    h.scopeValues.getBot = () => ({ config: botConfig({ enabled: true, tools: ['lark-cli', 'bytedcli'] }) });
    h.scopeValues.getDashboardAdminOpenIds = () => ['ou_alice_target'];
    (h.scopeValues as any).authorizeDelegatedScheduleRun = authorizeDelegatedScheduleRun;
    Object.assign(h.ds.session, { status: 'active' });
    h.ds.worker = { killed: false };
    h.ds.reportedModel = 'single';
    await h.prepare(turnId);
    expect(h.ds.lastPublishedIdentityModel).toBe('single');

    current = { ...authority, state: 'completed',
      task: { ...task, enabled: false, disabledReason: 'once_completed' } };
    h.ds.reportedModel = 'proven';
    await h.flip({ model: 'proven', flipped: true, turnId });

    expect(h.ds.lastIdentityDecisionRepublish).toEqual({ model: 'proven', turnId, ok: true });
    expect(h.ds.scheduledToolActors?.get(turnId)).toEqual({ openId: 'ou_alice_target', unionId: 'on_alice' });
  });

  it.each(['signed kickoff', 'delegated scheduled turn'] as const)(
    'asks the platform with the union_id the daemon verified for a %s, with the contact API down',
    async kind => {
      const h = await targetHarness();
      const { __setPlatformCredentialDepsForTest } = await import('../src/core/platform-credential-source.js');
      const grants: any[] = [];
      __setPlatformCredentialDepsForTest({
        readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }),
        resolveUnionId: async () => { throw new Error('contact API unavailable'); },
        requestGrant: async req => {
          grants.push(req);
          return { ok: true, value: { tool: 'bytedcli', unionId: 'on_alice', expiresAt: Date.now() + 3_600_000,
            variables: { BYTEDCLI_USER_CLOUD_JWT: 'platform-alice' } } } as any;
        },
      });
      try {
        h.scopeValues.getBot = () => ({ config: botConfig({ enabled: true, tools: ['bytedcli'], credentialSource: 'platform' }) });
        let turnId = 'om_kickoff';
        if (kind === 'delegated scheduled turn') {
          turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
          const task = { id: 'a1b2c3d4', chatId: 'oc_chat' };
          h.scopeValues.scheduleAuthorityStore = { getRecord: () => ({
            kind: 'delegated', state: 'active', task,
            controlOpenId: 'ou_alice_target', controlUnionId: 'on_alice',
            credentialOpenId: ALICE, runScopes: ['bytedcli'], selfManage: true, sourceMessageId: 'om_root',
          }) };
          h.scopeValues.authorizeDelegatedScheduleRun = vi.fn(async () => ({ task, targetOpenId: 'ou_alice_target' }));
          h.scopeValues.readGlobalConfig = () => ({ scheduleDelegation: { runEnabled: true, runScopes: ['bytedcli'] } });
          h.scopeValues.getDashboardAdminOpenIds = () => ['ou_alice_target'];
        }
        await h.run(turnId);
        expect(identityBody('bytedcli', turnId)).toContain('platform-alice');
        expect(grants.map(grant => grant.unionId)).toEqual(['on_alice']);
      } finally {
        __setPlatformCredentialDepsForTest(null);
      }
    },
  );

  it('withholds every identity publication while the worker decision conflicts', async () => {
    const h = await targetHarness();
    const publish = vi.fn();
    h.scopeValues.publishTurnCliIdentity = publish;
    h.scopeValues.identityDecisionConflict = () => 'structurally cannot run proven';
    await h.run('om_kickoff');
    expect(publish).not.toHaveBeenCalled();
    // A live worker reporting again clears the conflict: publication resumes.
    h.scopeValues.identityDecisionConflict = () => undefined;
    await h.run('om_kickoff');
    expect(publish).toHaveBeenCalledOnce();
  });

  // A talker-created task (ownerAccess: 'talk') is re-admitted through
  // core/schedule-talker, never through the administrator path: its creator has
  // no canOperate, and a failed re-admission must refuse without a claim card.
  function talkerSchedule(h: Awaited<ReturnType<typeof targetHarness>>) {
    const { task, authority } = directSchedule(h, {
      ownerOpenId: 'ou_alice_target', ownerUnionId: 'on_alice', ownerAccess: 'talk',
    });
    Object.assign(authority, {
      controlOpenId: 'ou_alice_target', controlUnionId: 'on_alice',
      runScopes: [], selfManage: false,
    });
    return { task, authority };
  }
  const enableTalkerPolicy = (h: Awaited<ReturnType<typeof targetHarness>>) => {
    h.scopeValues.getBot = () => ({
      config: { ...botConfig({ enabled: true, tools: ['bytedcli'] }), scheduleCreateByTalkers: true },
    });
  };

  it('refuses a destination change while waiting for group admission', async () => {
    const h = await targetHarness();
    enableTalkerPolicy(h);
    const { task, authority } = talkerSchedule(h);
    Object.assign(task, { creatorChatId: 'oc_chat', chatType: 'topic_group' });
    Object.assign(authority, { targetTurnId: 'om_create', runtimeRootRepairProvenance: 'authority' });
    const publish = vi.fn();
    h.scopeValues.publishTurnCliIdentity = publish;
    h.scopeValues.findCurrentChatUserMembers = async () => {
      h.scopeValues.scheduleAuthorityStore.getRecord = () => ({
        ...authority, task: { ...task, resultDelivery: { users: [], chats: ['oc_other'] } },
      });
      return new Set(['ou_alice_target']);
    };
    await expect(h.run(firstScheduledTurn)).rejects.toThrow(/authority changed/);
    expect(publish).not.toHaveBeenCalled();
  });

  it('publishes the original group creator without a Contact lookup and rechecks membership', async () => {
    const h = await targetHarness();
    enableTalkerPolicy(h);
    const { task, authority } = talkerSchedule(h);
    Object.assign(task, { creatorChatId: 'oc_chat', chatType: 'topic_group' });
    Object.assign(authority, { targetTurnId: 'om_create', runtimeRootRepairProvenance: 'authority' });
    h.resolveTargetAppOpenId.mockResolvedValue({ status: 'definitive' });
    const membership = vi.fn(async () => new Set(['ou_alice_target']));
    h.scopeValues.findCurrentChatUserMembers = membership;
    byteCloudJwts.set('ou_alice_target', { cn: 'group-creator' });
    await h.run(firstScheduledTurn);
    expect(identityBody('bytedcli', firstScheduledTurn)).toContain('group-creator');
    expect(h.resolveTargetAppOpenId).not.toHaveBeenCalled();
    expect(membership).toHaveBeenCalledWith(APP, 'oc_chat', ['ou_alice_target']);
    membership.mockResolvedValue(new Set());
    await expect(h.run(nextScheduledTurn)).rejects.toThrow(/no longer a target chat member/);
  });

  it('publishes a talker task as its creator while the policy holds', async () => {
    const h = await targetHarness();
    enableTalkerPolicy(h);
    talkerSchedule(h);
    byteCloudJwts.set('ou_alice_target', { cn: 'talker-cloud' });
    await h.run(firstScheduledTurn);
    expect(identityBody('bytedcli', firstScheduledTurn)).toContain('talker-cloud');
    expect(h.scopeValues.noteScheduledIdentityRestored).toHaveBeenCalledWith(h.ds,
      expect.objectContaining({ id: 'a1b2c3d4' }), firstScheduledTurn,
      { ok: true, openId: 'ou_alice_target', unionId: 'on_alice', source: 'creator' });
    // The administrator path must not be consulted for a talker task.
    expect(h.scopeValues.canOperate).not.toHaveBeenCalled();
  });

  it('runs a talker task as its creator even when the bot has an automatic default user', async () => {
    const h = await targetHarness();
    const defaultUser = { larkAppId: APP, openId: 'ou_default', unionId: 'on_default' };
    h.scopeValues.getBot = () => ({
      config: {
        ...botConfig({ enabled: true, tools: ['bytedcli'], fallback: 'none' }),
        scheduleCreateByTalkers: true,
        automationIdentity: { user: defaultUser, tools: ['bytedcli'], credentialSource: 'local' },
      },
    });
    talkerSchedule(h);
    byteCloudJwts.set('ou_alice_target', { cn: 'talker-cloud' });
    byteCloudJwts.set(defaultUser.openId, { cn: 'default-c-cloud' });
    await h.run(firstScheduledTurn);
    const env = identityBody('bytedcli', firstScheduledTurn);
    expect(env).toContain('talker-cloud');
    expect(env).not.toContain('default-c-cloud');
    expect(h.scopeValues.noteScheduledIdentityRestored).toHaveBeenCalledWith(h.ds,
      expect.objectContaining({ id: 'a1b2c3d4' }), firstScheduledTurn,
      { ok: true, openId: 'ou_alice_target', unionId: 'on_alice', source: 'creator' });
  });

  it('still refuses a talker task carrying an explicit execution user', async () => {
    const h = await targetHarness();
    enableTalkerPolicy(h);
    const { task } = talkerSchedule(h);
    task.runAsUser = { larkAppId: APP, openId: 'ou_default', unionId: 'on_default' };
    const publish = vi.fn();
    h.scopeValues.publishTurnCliIdentity = publish;
    await expect(h.run(firstScheduledTurn)).rejects.toThrow(/not a selected execution user/);
    expect(publish).not.toHaveBeenCalled();
  });

  it('publishes a talker task for a creator whose talk source is platform team membership', async () => {
    const h = await targetHarness();
    enableTalkerPolicy(h);
    talkerSchedule(h);
    h.scopeValues.evaluateTalk = vi.fn((...args: any[]) => ({
      allowed: args[3] === undefined && args[4] === 'on_alice', reason: 'teamMember',
    }));
    byteCloudJwts.set('ou_alice_target', { cn: 'team-member-cloud' });
    await h.run(firstScheduledTurn);
    expect(identityBody('bytedcli', firstScheduledTurn)).toContain('team-member-cloud');
  });

  it('runs an assistant owner\'s task without the talker switch, and stops once the chat has another owner', async () => {
    const h = await targetHarness();
    talkerSchedule(h);
    let owner: string | undefined = 'ou_alice_target';
    h.scopeValues.isAssistantOwnerOfChat = vi.fn((_app: string, _chat: string, _type: string, openId?: string) =>
      !!openId && openId === owner);
    byteCloudJwts.set('ou_alice_target', { cn: 'assistant-owner-cloud' });
    await h.run(firstScheduledTurn);
    expect(identityBody('bytedcli', firstScheduledTurn)).toContain('assistant-owner-cloud');
    expect(h.scopeValues.isAssistantOwnerOfChat).toHaveBeenCalledWith(APP, 'oc_chat', 'group', 'ou_alice_target');
    owner = 'ou_someone_else';
    await expect(h.run(firstScheduledTurn)).rejects.toThrow(/disabled/);
  });

  it('refuses a talker task when the switch changes during credential publication', async () => {
    const h = await targetHarness();
    enableTalkerPolicy(h);
    talkerSchedule(h);
    byteCloudJwts.set('ou_alice_target', { cn: 'published-before-revoke' });
    const publish = h.scopeValues.publishTurnCliIdentity;
    h.scopeValues.publishTurnCliIdentity = vi.fn(async (args: any) => {
      const outcomes = await publish(args);
      h.scopeValues.getBot = () => ({ config: botConfig({ enabled: true, tools: ['bytedcli'] }) });
      return outcomes;
    });
    await expect(h.run(firstScheduledTurn)).rejects.toThrow(/disabled/);
  });

  it.each([
    ['the bot switch is off', (h: Awaited<ReturnType<typeof targetHarness>>) => {
      h.scopeValues.getBot = () => ({ config: botConfig({ enabled: true, tools: ['bytedcli'] }) });
    }, /disabled/],
    ['the creator can no longer talk', (h: Awaited<ReturnType<typeof targetHarness>>) => {
      h.scopeValues.evaluateTalk = () => ({ allowed: false });
    }, /can no longer talk/],
    ['the creator left the group', (h: Awaited<ReturnType<typeof targetHarness>>) => {
      h.scopeValues.findCurrentChatUserMembers = async () => new Set();
    }, /no longer a target chat member/],
  ] as const)('refuses a talker scheduled turn when %s', async (_label, arrange, expected) => {
    const h = await targetHarness();
    enableTalkerPolicy(h);
    talkerSchedule(h);
    const publish = vi.fn();
    h.scopeValues.publishTurnCliIdentity = publish;
    arrange(h);
    byteCloudJwts.set('ou_alice_target', { cn: 'must-not-leak' });
    await expect(h.run(firstScheduledTurn)).rejects.toThrow(expected);
    expect(publish).not.toHaveBeenCalled();
  });

  it('the scheduler queue-entry re-admission blocks a talker task whose switch was turned off', async () => {
    const h = await targetHarness();
    enableTalkerPolicy(h);
    const { task } = talkerSchedule(h);
    task.lastRunId = 'test-run';
    let execute: (task: any, context: any) => Promise<void>;
    let dispatches = 0;
    h.installSchedulerCallback({
      cfg: { larkAppId: APP }, scheduler: {
        setExecuteCallback: (fn: typeof execute) => { execute = fn; },
        getRuntimeTask: () => undefined,
        markDeferredTargetDispatching: () => false,
        markDeferredTargetAccepted: () => false,
        parkDeferredRun: () => false,
      },
      executeScheduledTaskWithPrecondition: async (_task: any, _app: any, run: () => Promise<void>) => {
        await run(); return 'executed';
      },
      executeScheduledTaskForTargets: async (task: any, _chats: any, run: (task: any) => Promise<void>) => {
        await run(task); return [];
      },
      withBotTurnAdmission: (_app: any, run: () => Promise<void>) => run(),
      activeSessions: new Map(), refreshCliVersion: vi.fn(),
      ScheduleTargetExecutionError: class extends Error {},
      resolveScheduleRunLogErrorDetails: (_precondition: any, error: Error) => ({ error: error.message }),
      executeScheduledTask: async () => { dispatches += 1; },
      appendScheduleRunLog: vi.fn(),
    });
    // Switch turned off after creation: the run is refused before any dispatch.
    h.scopeValues.getBot = () => ({ config: botConfig({ enabled: true, tools: ['bytedcli'] }) });
    await expect(execute!(task, { runId: 'test-run', trigger: 'scheduler', startedAt: new Date().toISOString() }))
      .rejects.toThrow(/disabled/);
    expect(dispatches).toBe(0);
    // Re-enabling restores the task without rewriting anything.
    enableTalkerPolicy(h);
    await execute!(task, { runId: 'test-run-2', trigger: 'scheduler', startedAt: new Date().toISOString() });
    expect(dispatches).toBe(1);
  });

  it('re-admits talker tasks after queue waits even when trigger-user auth is off', async () => {
    const h = await targetHarness();
    const { task } = talkerSchedule(h);
    const withoutTriggerAuth = (scheduleCreateByTalkers: boolean) => ({
      ...botConfig({ enabled: true, tools: ['bytedcli'] }),
      triggerUserAuth: undefined,
      scheduleCreateByTalkers,
    });
    h.scopeValues.getBot = () => ({ config: withoutTriggerAuth(true) });
    task.lastRunId = 'test-run';
    let execute: (task: any, context: any) => Promise<void>;
    let dispatches = 0;
    let revokeOnWait = true;
    h.installSchedulerCallback({
      cfg: { larkAppId: APP }, scheduler: {
        setExecuteCallback: (fn: typeof execute) => { execute = fn; },
        getRuntimeTask: () => undefined,
        markDeferredTargetDispatching: () => false,
        markDeferredTargetAccepted: () => false,
        parkDeferredRun: () => false,
      },
      executeScheduledTaskWithPrecondition: async (_task: any, _app: any, run: () => Promise<void>) => {
        if (revokeOnWait) {
          revokeOnWait = false;
          h.scopeValues.getBot = () => ({ config: withoutTriggerAuth(false) });
        }
        await run(); return 'executed';
      },
      executeScheduledTaskForTargets: async (task: any, _chats: any, run: (task: any) => Promise<void>) => {
        await run(task); return [];
      },
      withBotTurnAdmission: (_app: any, run: () => Promise<void>) => run(),
      activeSessions: new Map(), refreshCliVersion: vi.fn(),
      ScheduleTargetExecutionError: class extends Error {},
      resolveScheduleRunLogErrorDetails: (_precondition: any, error: Error) => ({ error: error.message }),
      executeScheduledTask: async (_task: any, _active: any, _refresh: any, _prompt: any, runtime: any) => {
        await runtime?.prepareTurnIdentity(h.ds, firstScheduledTurn);
        dispatches += 1;
      },
      appendScheduleRunLog: vi.fn(),
    });
    await expect(execute!(task, { runId: 'test-run', trigger: 'scheduler', startedAt: new Date().toISOString() }))
      .rejects.toThrow(/disabled/);
    expect(dispatches).toBe(0);

    // Re-enabling the feature admits a later fire through the same no-trigger
    // path; this fence is not an unconditional rejection of talker tasks.
    h.scopeValues.getBot = () => ({ config: withoutTriggerAuth(true) });
    task.lastRunId = 'test-run-2';
    await execute!(task, { runId: 'test-run-2', trigger: 'scheduler', startedAt: new Date().toISOString() });
    expect(dispatches).toBe(1);
  });

  it('settles an ordinary non-TRAE dispatch error once without entering TRAE deferred retries', async () => {
    const h = await targetHarness();
    const previousDataDir = config.session.dataDir;
    const authority = ScheduleAuthorityStore.open(dir);
    const appendScheduleRunLog = vi.fn();
    const publish = vi.spyOn(dashboardEventBus, 'publish');
    let dispatches = 0;
    try {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-09T15:00:00Z'));
      config.session.dataDir = dir;
      scheduleStore.setScheduleScope(APP);
      authority.initializeApp(APP, []);
      scheduler.setScheduleAuthorityStore(authority);
      scheduler.setOwnerFilter(APP, true);
      const task = scheduler.addTask({
        id: 'nontrae1', name: 'ordinary CLI dispatch failure', schedule: 'every 30m',
        prompt: 'check', workingDir: dir, chatId: 'oc_chat', larkAppId: APP,
        creatorLarkAppId: APP,
        owner: { kind: 'human', openId: ALICE, unionId: 'on_alice' },
        repeat: { times: 2, completed: 0 },
      });
      h.scopeValues.scheduleAuthorityStore = authority;
      h.scopeValues.getBot = () => ({
        config: { ...botConfig({ enabled: false }), cliId: 'claude-code' },
      });
      (h.scopeValues as any).getAllBots = () => [h.scopeValues.getBot()];
      h.installSchedulerCallback({
        cfg: { larkAppId: APP, cliId: 'traex' },
        scheduler,
        executeScheduledTaskWithPrecondition: async (_task: any, _app: any, run: () => Promise<void>) => {
          await run(); return 'executed';
        },
        executeScheduledTaskForTargets,
        withBotTurnAdmission: (_app: any, run: () => Promise<void>) => run(),
        activeSessions: new Map(), refreshCliVersion: vi.fn(),
        ScheduleTargetExecutionError,
        resolveScheduleRunLogErrorDetails: (_precondition: any, error: Error) => ({ error: error.message }),
        executeScheduledTask: async (_task: any, _active: any, _refresh: any, _prompt: any, runtime: any) => {
          dispatches += 1;
          const selectedSession = {
            ...h.ds,
            session: {
              ...h.ds.session,
              cliId: 'claude-code',
              cliLaunchSnapshot: { cliId: 'claude-code' },
            },
          };
          expect(runtime.onBeforeDispatch(runtime.turnId, selectedSession)).toBe(true);
          throw new Error('working directory disappeared');
        },
        appendScheduleRunLog,
      });

      expect(scheduler.runNow(task.id)).toEqual({ ok: true });
      for (let i = 0; i < 20 && scheduler.getRuntimeTask(task.id, APP)?.lastStatus !== 'error'; i++) {
        await vi.advanceTimersByTimeAsync(0);
      }
      const settled = scheduler.getRuntimeTask(task.id, APP)!;
      expect(settled.lastStatus).toBe('error');
      expect(settled.lastError).toBe('working directory disappeared');
      expect(settled.deferredRun).toBeUndefined();
      expect(settled.repeat?.completed).toBe(1);
      expect(appendScheduleRunLog.mock.calls.filter(([entry]) => entry.outcome === 'error')).toHaveLength(1);
      expect(publish.mock.calls.filter(([event]) => event.type === 'schedule.fired')).toHaveLength(1);

      // The ordinary cadence is still 30 minutes away. Ten scheduler ticks must
      // not turn this one CLI failure into a TRAE handoff retry storm.
      scheduler.startScheduler();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(dispatches).toBe(1);
      expect(scheduler.getRuntimeTask(task.id, APP)?.deferredRun).toBeUndefined();
      expect(appendScheduleRunLog.mock.calls.filter(([entry]) => entry.outcome === 'error')).toHaveLength(1);
      expect(publish.mock.calls.filter(([event]) => event.type === 'schedule.fired')).toHaveLength(1);
    } finally {
      scheduler.stopScheduler();
      scheduler.setScheduleAuthorityStore(null);
      scheduler.setParkedRunCancellationHandler(null);
      authority.close();
      config.session.dataDir = previousDataDir;
      publish.mockRestore();
      vi.useRealTimers();
    }
  });
});


it('does not begin another login when the bytedcli provider fails', async () => {
  const provider = await import('../src/services/bytedcli-auth.js');
  vi.mocked(provider.beginBytedcliLogin).mockClear();
  vi.mocked(provider.mintByteCloudUserJwts).mockRejectedValueOnce(new Error('provider unavailable'));
  writeSessionIdentity(dir, SESSION, { tool: 'bytedcli', cloudJwts: { cn: 'old-sender-credential' }, turnId: 'turn-unavailable' }, 'proven');
  const result = await publishTurnCliIdentity({
    botConfig: botConfig({ enabled: true, tools: ['bytedcli'] }), sessionDataDir: dir, sessionId: SESSION, senderOpenId: ALICE,
    turnId: 'turn-unavailable', storageModel: 'proven',
  });
  expect(result).toContainEqual({ tool: 'bytedcli', state: 'unavailable' });
  expect(provider.beginBytedcliLogin).not.toHaveBeenCalled();
  const written = identityBody('bytedcli', 'turn-unavailable');
  expect(written).toContain('不要连续反复重试');
  expect(written).toContain('[reason=provider_unavailable]');
  expect(written).not.toContain('old-sender-credential');
});


it('keeps valid regional ByteCloud credentials when optional Codebase minting fails', async () => {
  const provider = await import('../src/services/bytedcli-auth.js');
  byteCloudJwts.set(ALICE, { 'i18n-bd': 'alice-bd' });
  vi.mocked(provider.mintBytedcliJwts).mockRejectedValueOnce(new Error('temporary provider failure'));
  const result = await publish(botConfig({ enabled: true, tools: ['bytedcli'] }), ALICE);
  expect(result).toContainEqual({ tool: 'bytedcli', state: 'user' });
  expect(identityBody('bytedcli')).toContain("BYTECLOUD_CLI_API_JWT_TOKEN_I18N_BD='alice-bd'");
  const companion = recallProvenIdentityContent(dir, SESSION, 'turn-default', 'codebase');
  expect(companion).toContain("BOTMUX_IDENTITY_MODE='denied'");
  expect(provider.mintBytedcliJwts).toHaveBeenLastCalledWith(ALICE, 'i18n-bd');
});


describe('fixed-user credential sources', () => {
  it.each(['lark-cli', 'bytedcli', 'larkdev'].flatMap(tool => ['not_authorized', 'unavailable', 'thrown'].map(state => [tool, state] as const)))('platform-only %s %s never reads local credentials or begins login', async (tool, state) => {
    const { __setPlatformCredentialDepsForTest } = await import('../src/core/platform-credential-source.js');
    const provider = await import('../src/services/bytedcli-auth.js');
    const mint = vi.mocked(provider.mintByteCloudUserJwts);
    mint.mockClear();
    const grant = vi.fn(async () => {
      if (state === 'thrown') throw new Error('platform disconnected');
      return { ok: false as const, reason: state === 'unavailable' ? 'network' : 'not_authorized', error: 'fixture' };
    });
    const resolveUnionId = vi.fn(async () => { throw new Error('contact API unavailable'); });
    vi.mocked(beginLarkCliLogin).mockClear();
    resolveLarkCliHomeForTurn.mockClear();
    __setPlatformCredentialDepsForTest({ readBinding: () => ({ platformUrl: 'https://platform.example', machineToken: 'fixture', machineId: 'test' }), resolveUnionId, requestGrant: grant as any });
    byteCloudJwts.set(ALICE, { cn: 'fake-local' });
    larkHomes.set(ALICE, '/fake-local');
    const cfg = { ...botConfig({ enabled: false, credentialSource: 'local' }), toolIdentity: {
      user: { larkAppId: APP, openId: ALICE, unionId: 'on_alice' }, tools: [tool], credentialSource: 'platform',
    } };
    try {
      const outcome = await publish(cfg, BOB);
      expect(outcome.find(o => o.tool === tool)?.state).not.toBe('user');
      expect(identityBody(tool as any)).toContain("BOTMUX_IDENTITY_MODE='denied'");
      expect(identityBody(tool as any)).not.toContain('fake-local');
      expect(mint).not.toHaveBeenCalled();
      expect(grant).toHaveBeenCalledOnce();
      expect(resolveUnionId).not.toHaveBeenCalled();
      expect(resolveLarkCliHomeForTurn).not.toHaveBeenCalled();
      expect(beginLarkCliLogin).not.toHaveBeenCalled();
    } finally { __setPlatformCredentialDepsForTest(null); }
  });

  it('local-only fixed user bypasses the platform even when sender policy requires it', async () => {
    const { __setPlatformCredentialDepsForTest } = await import('../src/core/platform-credential-source.js');
    const grant = vi.fn(async () => ({ ok: false as const, reason: 'network', error: 'fixture' }));
    __setPlatformCredentialDepsForTest({ readBinding: () => ({ platformUrl: 'https://platform.example', machineToken: 'fixture', machineId: 'test' }), resolveUnionId: async () => 'on_alice', requestGrant: grant as any });
    byteCloudJwts.set(ALICE, { cn: 'fixed-local' });
    try {
      await publish({ ...botConfig({ enabled: false, credentialSource: 'platform' }), toolIdentity: {
        user: { larkAppId: APP, openId: ALICE, unionId: 'on_alice' }, tools: ['bytedcli'], credentialSource: 'local',
      } }, BOB);
      expect(identityBody('bytedcli')).toContain('fixed-local');
      expect(grant).not.toHaveBeenCalled();
    } finally { __setPlatformCredentialDepsForTest(null); }
  });

  it('publishes independent sender credentials outside an assignment and freezes tool baselines', async () => {
    const { normalizeToolIdentityPolicy } = await import('../src/services/tool-identity-config.js');
    const { buildAutomaticTurnDecision } = await import('../src/core/tool-identity-decision.js');
    byteCloudJwts.set(ALICE, { cn: 'assignment-local' });
    byteCloudJwts.set(BOB, { cn: 'sender-local' });
    const cfg = botConfig({ enabled: true, tools: ['bytedcli'], credentialSource: 'local' });
    const decision = buildAutomaticTurnDecision({ user: { openId: ALICE }, source: 'task', tools: ['lark-cli'], policy: normalizeToolIdentityPolicy(cfg) });
    const later = botConfig({ enabled: true, tools: ['bytedcli', 'larkdev'], credentialSource: 'platform' });
    await publishTurnCliIdentity({ botConfig: later, policy: { ...normalizeToolIdentityPolicy(later), ...decision.baseline },
      decision, senderOpenId: BOB, turnId: 'frozen-baseline', sessionId: SESSION, sessionDataDir: dir, storageModel: 'proven' });
    expect(identityBody('bytedcli', 'frozen-baseline')).toContain('sender-local');
    expect(identityBody('bytedcli', 'frozen-baseline')).not.toContain('assignment-local');
    expect(published('larkdev', 'frozen-baseline')).toBe(false);
  });

  const fixedLarkConfig = () => ({
    ...botConfig({ enabled: false, credentialSource: 'local' }),
    toolIdentity: {
      user: { larkAppId: APP, openId: BOB, unionId: 'on_bob' },
      tools: ['lark-cli'],
      credentialSource: 'local',
    },
  });

  it('never mints the fixed user\'s login link for another sender\'s private chat', async () => {
    vi.mocked(beginLarkCliLogin).mockClear();
    const outcomes = await publish(fixedLarkConfig(), ALICE, 'turn-fixed-other-login');
    expect(outcomes.find(o => o.tool === 'lark-cli')?.state).toBe('needs-authorization');
    const body = identityBody('lark-cli', 'turn-fixed-other-login');
    expect(body).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(body).toContain('[reason=not_authorized]');
    expect(body).toContain('/login');
    expect(body).not.toMatch(/https?:\/\//);
    expect(body).not.toContain('https://example.com/lark-device');
    expect(body).not.toContain('user_code=');
    expect(vi.mocked(beginLarkCliLogin)).not.toHaveBeenCalled();
  });

  it('does not start personal-app setup for the fixed user on another sender\'s private chat', async () => {
    const begin = vi.mocked(beginLarkCliLogin);
    begin.mockClear();
    begin.mockResolvedValue({ authUrl: 'https://open.feishu.cn/page/cli?user_code=APP_SETUP_BOB', stage: 'app-setup' });
    try {
      const outcomes = await publish(fixedLarkConfig(), ALICE, 'turn-fixed-other-app-setup');
      expect(outcomes.find(o => o.tool === 'lark-cli')?.state).toBe('needs-authorization');
      const body = identityBody('lark-cli', 'turn-fixed-other-app-setup');
      expect(body).toContain("BOTMUX_IDENTITY_MODE='denied'");
      expect(body).not.toMatch(/https?:\/\//);
      expect(body).not.toContain('APP_SETUP_BOB');
      expect(body).not.toContain('user_code=');
      expect(begin).not.toHaveBeenCalled();
    } finally {
      begin.mockResolvedValue({ authUrl: 'https://example.com/lark-device', stage: 'user-login' });
    }
  });

  it('mints the fixed user\'s own login link in their private chat', async () => {
    vi.mocked(beginLarkCliLogin).mockClear();
    const outcomes = await publish(fixedLarkConfig(), BOB, 'turn-fixed-self-login');
    expect(outcomes.find(o => o.tool === 'lark-cli')?.state).toBe('needs-authorization');
    const body = identityBody('lark-cli', 'turn-fixed-self-login');
    expect(body).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(body).toContain('https://example.com/lark-device');
    expect(vi.mocked(beginLarkCliLogin)).toHaveBeenCalledWith(BOB);
  });

  it('embeds the fixed user\'s personal-app setup link in their own private chat', async () => {
    vi.mocked(beginLarkCliLogin).mockClear();
    vi.mocked(beginLarkCliLogin).mockResolvedValueOnce({
      authUrl: 'https://open.feishu.cn/page/cli?user_code=PERSONAL_BOB',
      stage: 'app-setup',
    });
    const outcomes = await publish(fixedLarkConfig(), BOB, 'turn-fixed-self-app-setup');
    expect(outcomes.find(o => o.tool === 'lark-cli')?.state).toBe('needs-authorization');
    const body = identityBody('lark-cli', 'turn-fixed-self-app-setup');
    expect(body).toContain('https://open.feishu.cn/page/cli?user_code=PERSONAL_BOB');
    expect(body).toContain('选择之前已经创建的应用');
    expect(vi.mocked(beginLarkCliLogin)).toHaveBeenCalledWith(BOB);
  });

  it.each([ALICE, BOB])('never starts the fixed user\'s login in a group chat (sender %s)', async sender => {
    vi.mocked(beginLarkCliLogin).mockClear();
    const turnId = `turn-fixed-group-${sender}`;
    const outcomes = await publish(fixedLarkConfig(), sender, turnId, false);
    expect(outcomes.find(o => o.tool === 'lark-cli')?.state).toBe('needs-authorization');
    const body = identityBody('lark-cli', turnId);
    expect(body).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(body).toContain('[reason=not_authorized]');
    expect(body).not.toMatch(/https?:\/\//);
    expect(body).not.toContain('user_code=');
    expect(vi.mocked(beginLarkCliLogin)).not.toHaveBeenCalled();
  });
});

describe('awaitTurnIdentityPublication — waits out a whole platform grant', () => {
  // A tool call that arrives while the turn's identity is still being fetched
  // waits for it. A wait shorter than the grant budget refused the call while
  // the credentials were still on their way.
  it('returns once a publication that took the whole grant budget has landed, not before', async () => {
    const { awaitTurnIdentityPublication } = await import('../src/core/turn-cli-identity.js');
    const { TOTAL_BUDGET_MS } = await import('../src/platform/credential-grant-budget.js');
    vi.useFakeTimers();
    try {
      let landed = false;
      void trackTurnIdentityPublication(dir, SESSION, new Promise<void>(resolve => setTimeout(() => {
        landed = true; resolve();
      }, TOTAL_BUDGET_MS)));
      let returned = false;
      const waiting = awaitTurnIdentityPublication(dir, SESSION).then(() => { returned = true; });
      await vi.advanceTimersByTimeAsync(TOTAL_BUDGET_MS - 1);
      expect(returned).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await waiting;
      expect(landed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});


describe('strict ByteCloud publication', () => {
  it('skips ByteCloud mint and companion publication on shared read turns', async () => {
    byteCloudJwts.set(ALICE, { cn: 'never-export', codeJwt: 'never-code' });
    const policy = { enabled: true, tools: ['bytedcli'], bytecloudExecution: 'read-machine-write-actor' } as const;
    await publishTurnCliIdentity({ botConfig: { larkAppId: APP, triggerUserAuth: policy } as any,
      sessionDataDir: dir, sessionId: SESSION, senderOpenId: ALICE, turnId: 'strict-read', storageModel: 'proven' });
    expect(recallProvenIdentityContent(dir, SESSION, 'strict-read', 'bytedcli')).toBeUndefined();
    expect(recallProvenIdentityContent(dir, SESSION, 'strict-read', 'codebase')).toBeUndefined();
    expect(trackedBytedcliRenewalCount()).toBe(0);
  });
});


it('fences an old async mint and later legacy publications after live strict mode selection', async () => {
  const { mintByteCloudUserJwts } = await import('../src/services/bytedcli-auth.js');
  let release!: (value: any) => void;
  let markEntered!: () => void;
  const entered = new Promise<void>(resolve => { markEntered = resolve; });
  vi.mocked(mintByteCloudUserJwts).mockImplementationOnce(() => {
    markEntered();
    return new Promise(resolve => { release = resolve; });
  });
  let current = { enabled: true, tools: ['bytedcli'] } as any;
  const args = { botConfig: botConfig(current), currentPolicy: () => current, sessionDataDir: dir,
    sessionId: SESSION, senderOpenId: ALICE, turnId: 'racing-mint', storageModel: 'proven' as const };
  const pending = publishTurnCliIdentity(args);
  await entered;
  current = { ...current, bytecloudExecution: 'read-machine-write-actor' };
  release({ cn: 'late-cloud' });
  await pending;
  expect(recallProvenIdentityContent(dir, SESSION, 'racing-mint', 'bytedcli')).toBeUndefined();
  expect(recallProvenIdentityContent(dir, SESSION, 'racing-mint', 'bitscli')).toBeUndefined();
  const before = vi.mocked(mintByteCloudUserJwts).mock.calls.length;
  current = { enabled: true, tools: ['bytedcli'] };
  await publishTurnCliIdentity({ ...args, turnId: 'after-disable' });
  expect(vi.mocked(mintByteCloudUserJwts).mock.calls.length).toBe(before);
  expect(trackedBytedcliRenewalCount()).toBe(0);
});

it('records signed delegation without resolving ByteCloud material in strict mode', async () => {
  const { mintByteCloudUserJwts } = await import('../src/services/bytedcli-auth.js');
  const before = vi.mocked(mintByteCloudUserJwts).mock.calls.length;
  const delegated = { targetOpenId: BOB, credentialOpenId: ALICE, unionId: 'on_actor', tools: ['bytedcli'] as any, dispatchRoot: 'om_root', recheck: () => undefined };
  await publishTurnCliIdentity({ botConfig: botConfig({ enabled: true, tools: ['bytedcli'], bytecloudExecution: 'read-machine-write-actor' }),
    sessionDataDir: dir, sessionId: SESSION, senderOpenId: undefined, delegatedIdentity: delegated, turnId: 'strict-delegation', storageModel: 'proven' });
  expect(getLarkToolDelegation(dir, SESSION, 'strict-delegation')?.credentialOpenId).toBe(ALICE);
  expect(vi.mocked(mintByteCloudUserJwts).mock.calls.length).toBe(before);
});

describe('publishTurnCliIdentity — partial publication scope (N1)', () => {
  it('publishes only the requested tool and reports only its outcome', async () => {
    larkHomes.set(ALICE, '/homes/alice');
    byteCloudJwts.set(ALICE, { cn: 'cloud-alice' });
    const config = botConfig({ enabled: true, tools: ['lark-cli', 'bytedcli'] });
    const base = {
      botConfig: config, turnId: 'turn-partial', storageModel: 'proven' as const,
      sessionDataDir: dir, sessionId: SESSION, senderOpenId: ALICE,
    };
    await publishTurnCliIdentity({ ...base, tools: ['lark-cli'] });
    expect(published('lark-cli', 'turn-partial')).toBe(true);
    expect(published('bytedcli', 'turn-partial')).toBe(false);

    const outcomes = await publishTurnCliIdentity({ ...base, tools: ['bytedcli'] });
    expect(outcomes.map(outcome => outcome.tool)).toEqual(['bytedcli']);
    expect(outcomes[0]?.state).toBe('user');
    // The earlier Lark publication is not rewritten or cleared by the scoped resend.
    expect(identityBody('lark-cli', 'turn-partial')).toContain('/homes/alice');
    expect(identityBody('bytedcli', 'turn-partial')).toContain('cloud-alice');
  });

  it('rolls back only the tools written by the failed scoped publication', async () => {
    larkHomes.set(ALICE, '/homes/alice');
    byteCloudJwts.set(ALICE, { cn: 'cloud-alice' });
    const config = botConfig({ enabled: true, tools: ['lark-cli', 'bytedcli'] });
    const base = {
      botConfig: config, turnId: 'turn-rollback', storageModel: 'proven' as const,
      sessionDataDir: dir, sessionId: SESSION, senderOpenId: ALICE,
    };
    await publishTurnCliIdentity({ ...base, tools: ['lark-cli'] });
    await expect(publishTurnCliIdentity({
      ...base, tools: ['bytedcli'],
      afterPublication: () => { throw new Error('post-publication failure'); },
    })).rejects.toThrow('post-publication failure');
    expect(published('bytedcli', 'turn-rollback')).toBe(false);
    expect(identityBody('lark-cli', 'turn-rollback')).toContain('/homes/alice');
  });
});

describe('publishTurnCliIdentity — delegation rollback on failed publication', () => {
  const prior = {
    targetOpenId: 'ou_prior_target', credentialOpenId: ALICE,
    tools: ['lark-cli'] as ('lark-cli' | 'bytedcli')[], dispatchRoot: 'om_prior',
  };
  const next = {
    targetOpenId: 'ou_next_target', credentialOpenId: BOB,
    tools: ['lark-cli'] as ('lark-cli' | 'bytedcli')[], dispatchRoot: 'om_next',
  };

  it('restores the prior delegation when afterPublication throws', async () => {
    larkHomes.set(BOB, '/homes/bob');
    rememberLarkToolDelegation(dir, SESSION, 'turn-delegation-after', prior);
    await expect(publishTurnCliIdentity({
      botConfig: botConfig({ enabled: true, tools: ['lark-cli'] }),
      sessionDataDir: dir, sessionId: SESSION, senderOpenId: 'ou_source_bot',
      turnId: 'turn-delegation-after', storageModel: 'proven', tools: ['lark-cli'],
      delegatedIdentity: next,
      afterPublication: () => { throw new Error('post-publication failure'); },
    })).rejects.toThrow('post-publication failure');
    expect(getLarkToolDelegation(dir, SESSION, 'turn-delegation-after')).toMatchObject({
      targetOpenId: 'ou_prior_target', credentialOpenId: ALICE, dispatchRoot: 'om_prior',
    });
  });

  it('clears a newly recorded delegation when a sibling publication rejects', async () => {
    await expect(publishTurnCliIdentity({
      botConfig: botConfig({ enabled: true, tools: ['lark-cli'] }),
      sessionDataDir: dir, sessionId: SESSION, senderOpenId: 'ou_source_bot',
      turnId: 'turn-delegation-sibling', storageModel: 'proven', tools: ['lark-cli'],
      delegatedIdentity: next,
      currentPolicy: () => { throw new Error('sibling publication failure'); },
    })).rejects.toThrow('sibling publication failure');
    expect(getLarkToolDelegation(dir, SESSION, 'turn-delegation-sibling')).toBeUndefined();
  });

  it('restores the prior delegation when a sibling publication rejects', async () => {
    rememberLarkToolDelegation(dir, SESSION, 'turn-delegation-sibling-prior', prior);
    await expect(publishTurnCliIdentity({
      botConfig: botConfig({ enabled: true, tools: ['lark-cli'] }),
      sessionDataDir: dir, sessionId: SESSION, senderOpenId: 'ou_source_bot',
      turnId: 'turn-delegation-sibling-prior', storageModel: 'proven', tools: ['lark-cli'],
      delegatedIdentity: next,
      currentPolicy: () => { throw new Error('sibling publication failure'); },
    })).rejects.toThrow('sibling publication failure');
    expect(getLarkToolDelegation(dir, SESSION, 'turn-delegation-sibling-prior')).toMatchObject({
      targetOpenId: 'ou_prior_target', credentialOpenId: ALICE, dispatchRoot: 'om_prior',
    });
  });

  it('clears the remembered delegation when validation is revoked before rollback', async () => {
    larkHomes.set(BOB, '/homes/bob');
    rememberLarkToolDelegation(dir, SESSION, 'turn-delegation-invalidated', prior);
    let calls = 0;
    const outcomes = await publishTurnCliIdentity({
      botConfig: botConfig({ enabled: true, tools: ['lark-cli'] }),
      sessionDataDir: dir, sessionId: SESSION, senderOpenId: 'ou_source_bot',
      turnId: 'turn-delegation-invalidated', storageModel: 'proven', tools: ['lark-cli'],
      delegatedIdentity: next,
      validateBeforeWrite: () => ++calls === 1,
    });
    expect(outcomes).toEqual([{ tool: 'lark-cli', state: 'off' }]);
    expect(getLarkToolDelegation(dir, SESSION, 'turn-delegation-invalidated')).toBeUndefined();
  });
});
