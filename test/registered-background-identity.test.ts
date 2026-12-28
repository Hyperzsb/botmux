import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import * as processIdentity from '../src/utils/process-identity.js';
import { spawnTsEval } from './helpers/ts-runner.js';
import { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import { clearSessionIdentity, rememberProvenIdentityContent, recallProvenIdentityContent, sessionIdentityDataDir } from '../src/core/cli-identity.js';
import { bytecloudExportBlocked } from '../src/core/bytedcli-strict-session.js';
import { TRIGGER_USER_AUTH_TOOLS } from '../src/services/trigger-user-auth.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { bumpCliAuthEpoch } from '../src/services/cli-auth-epoch.js';
import { recordPerson } from '../src/services/person-directory.js';
import { registerScheduledBackgroundExecution, resolveAuthorizedScheduledSession,
  resolveDetachedScheduledExecutionIdentity, resolveRegisteredBackgroundContext, revokeScheduledBackgroundExecution,
  peerMatchesRetiredBackgroundExecution }
  from '../src/core/detached-scheduled-identity.js';

import * as registry from '../src/bot-registry.js';
import * as i18n from '../src/i18n/index.js';
import * as access from '../src/im/lark/event-dispatcher.js';
import * as workerPool from '../src/core/worker-pool.js';
import * as sessions from '../src/services/session-store.js';
import * as scheduler from '../src/core/scheduler.js';
import * as platformCredentials from '../src/core/platform-credential-source.js';
import * as capabilityAuthorization from '../src/core/capability-authorization.js';
import * as publication from '../src/core/turn-cli-identity.js';
import { freezeAutomationTurnUser } from '../src/services/automation-identity.js';
import { platformToolCredentialDecision, withDecisionBaseline } from '../src/core/platform-publication-auth.js';
import { normalizeToolIdentityPolicy } from '../src/services/tool-identity-config.js';
import { capabilityOfTool } from '../src/core/identity-policy.js';
import { isLarkToolBound } from '../src/core/lark-tool-binding.js';
const realPublishTurnCliIdentity = publication.publishTurnCliIdentity;
const h = { root: '', ds: undefined as any, session: undefined as any,
  store: undefined as any, jobs: undefined as any, storageModel: 'proven', allowed: true, delay: 0, publishes: 0, bot: undefined as any,
  realPublish: false, lapseClears: [] as Array<{ openId: string; outcomes: readonly publication.ToolIdentityOutcome[] }> };
function mockDependencies() {
  vi.spyOn(registry, 'getBot').mockImplementation(() => ({ config: h.bot }) as any);
  vi.spyOn(i18n, 'localeForBot').mockReturnValue('en');
  vi.spyOn(access, 'canOperate').mockImplementation(() => h.allowed);
  vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 's-bg' ? h.ds : undefined);
  vi.spyOn(workerPool, 'identityStorageModelForDaemonSession').mockImplementation(() => h.storageModel as 'proven' | 'single');
  vi.spyOn(sessions, 'getOwnedSession').mockImplementation(id => id === 's-bg' ? h.session : undefined);
  vi.spyOn(scheduler, 'getScheduleAuthorityRecord').mockImplementation((id, app) => h.store.getRecord(app, id));
  vi.spyOn(scheduler, 'registerBackgroundExecution').mockImplementation(job => h.store.registerBackgroundExecution(job));
  vi.spyOn(scheduler, 'backgroundExecutions').mockImplementation((app, session) => h.jobs ?? h.store.backgroundExecutions(app, session));
  vi.spyOn(scheduler, 'backgroundExecutionsIncludingRetired').mockImplementation((app, session) => h.store.backgroundExecutionsIncludingRetired(app, session));
  vi.spyOn(scheduler, 'revokeBackgroundExecution').mockImplementation(id => h.store.revokeBackgroundExecution(id));
  vi.spyOn(platformCredentials, 'noteSenderUnionId').mockImplementation(() => {});
  vi.spyOn(capabilityAuthorization, 'clearRestoredLapses').mockImplementation(args => {
    h.lapseClears.push({ openId: args.openId, outcomes: args.outcomes });
  });
  vi.spyOn(publication, 'publishTurnCliIdentity').mockImplementation(async args => {
    if (h.realPublish) return realPublishTurnCliIdentity(args);
    h.publishes++;
    if (h.delay) await new Promise(resolve => setTimeout(resolve, h.delay));
    const identityPolicy = withDecisionBaseline(
      args.policy ?? normalizeToolIdentityPolicy(args.botConfig),
      args.decision?.baseline,
    );
    const liveConfig = (args.currentPolicy ?? (() => args.botConfig.triggerUserAuth))();
    const assignmentScope = args.decision?.tools;
    const turnId = args.turnId!;
    const outcomes: publication.ToolIdentityOutcome[] = [];
    const bodyFor = (
      tool: (typeof TRIGGER_USER_AUTH_TOOLS)[number] | 'codebase',
      decision: ReturnType<typeof platformToolCredentialDecision>,
    ): string => decision.mode === 'managed_user'
      ? tool === 'lark-cli'
        ? `BOTMUX_IDENTITY_MODE='user'\nLARKSUITE_CLI_APP_ID='${app}'\nLARKSUITE_CLI_USER_ACCESS_TOKEN='uat-${decision.user.openId}'\nBOTMUX_IDENTITY_OPEN_ID='${decision.user.openId}'\nBOTMUX_IDENTITY_TURN='${turnId}'\n`
        : tool === 'codebase'
          ? `BOTMUX_IDENTITY_MODE='user'\nBOTMUX_IDENTITY_OPEN_ID='${decision.user.openId}'\nBOTMUX_IDENTITY_TURN='${turnId}'\nCODEBASE_CLI_USER_JWT='${jwt(7200)}'\n`
          : `BOTMUX_IDENTITY_MODE='user'\nBOTMUX_IDENTITY_OPEN_ID='${decision.user.openId}'\nBOTMUX_IDENTITY_TURN='${turnId}'\nBYTEDCLI_USER_CLOUD_JWT='${jwt(7200)}'\n`
      : decision.mode === 'denied'
        ? `BOTMUX_IDENTITY_MODE='denied'\nBOTMUX_DENY_MESSAGE='denied'\nBOTMUX_IDENTITY_TURN='${turnId}'\n`
        : `BOTMUX_IDENTITY_MODE='host'\nBOTMUX_IDENTITY_TURN='${turnId}'\n`;
    for (const tool of args.tools ?? TRIGGER_USER_AUTH_TOOLS) {
      if ((tool === 'bytedcli' || tool === 'larkdev')
        && bytecloudExportBlocked(args.sessionDataDir, args.sessionId, liveConfig)) {
        outcomes.push({ tool, state: 'off' });
        continue;
      }
      const decision = platformToolCredentialDecision({
        larkAppId: args.botConfig.larkAppId,
        tool,
        policy: identityPolicy,
        ...(args.decision ? { decisionRecord: args.decision } : {}),
        ...(args.senderOpenId ? { senderOpenId: args.senderOpenId } : {}),
        bindingInstalled: tool === 'lark-cli'
          && isLarkToolBound(args.botConfig, args.sessionDataDir, args.sessionId),
      });
      if (assignmentScope && !assignmentScope.includes(tool)) {
        clearSessionIdentity(args.sessionDataDir, args.sessionId, tool, args.turnId, args.storageModel);
      }
      if (decision.mode === 'host') {
        if (!args.decision
          || (args.decision.authority === 'automatic'
            && (!assignmentScope || assignmentScope.includes(tool)))) {
          rememberProvenIdentityContent(args.sessionDataDir, args.sessionId, turnId, tool, bodyFor(tool, decision));
          if (tool === 'bytedcli') {
            rememberProvenIdentityContent(args.sessionDataDir, args.sessionId, turnId, 'codebase', bodyFor('codebase', decision));
          }
        }
        outcomes.push({ tool, state: 'off' });
        continue;
      }
      const governed = identityPolicy.perTurnTools.includes(tool);
      const routeGated = governed || decision.mode === 'delegated'
        || (decision.mode === 'managed_user' && decision.source === 'sender');
      if (routeGated && !identityPolicy.perTurnCapabilities.has(capabilityOfTool(tool))) {
        outcomes.push({ tool, state: 'off' });
        continue;
      }
      rememberProvenIdentityContent(args.sessionDataDir, args.sessionId, turnId, tool, bodyFor(tool, decision));
      if (tool === 'bytedcli') {
        rememberProvenIdentityContent(args.sessionDataDir, args.sessionId, turnId, 'codebase', bodyFor('codebase', decision));
      }
      outcomes.push({
        tool,
        state: decision.mode === 'managed_user' ? 'user' : decision.mode === 'denied' ? 'needs-authorization' : 'off',
      });
    }
    return outcomes;
  });
}
const app = 'cli_background';
const turn = 'schedule:abcd1234:12345678-1234-1234-1234-123456789abc';
let rootProcess: ChildProcess;
const peer = () => ({ pid: rootProcess.pid!, procStart: readProcessStartIdentity(rootProcess.pid!)! });
const input = () => ({ sessionDataDir: h.root, sessionId: 's-bg', peer: peer(), tool: 'bytedcli' as const });
const jwt = (seconds: number) => `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds })).toString('base64url')}.sig`;
beforeEach(async () => {
  mockDependencies();
  h.root = mkdtempSync(join(tmpdir(), 'registered-bg-'));
  h.store = ScheduleAuthorityStore.open(h.root); h.store.initializeApp(app, []);
  h.store.createDirect({ id: 'abcd1234', larkAppId: app, chatId: 'oc_bg', enabled: true,
    ownerOpenId: 'ou_bg0001', ownerUnionId: 'on_bg0001', name: 'job', prompt: 'work', workingDir: '/repo',
    parsed: { kind: 'interval', minutes: 30, display: 'every 30m' }, createdAt: new Date().toISOString() } as any);
  h.session = { sessionId: 's-bg', larkAppId: app, chatId: 'oc_bg', status: 'active', creationSource: 'message', sandbox: 'off' };
  h.ds = { session: h.session, larkAppId: app, chatId: 'oc_bg', workerGeneration: 1,
    worker: { pid: process.pid, killed: false, connected: true },
    reportedIdentityModel: { model: 'proven' },
    localProcessAttestation: { workerGeneration: 1, cliPid: process.pid, cliProcStart: readProcessStartIdentity(process.pid) },
    managedTurnOrigin: { turnId: turn, callerOpenId: 'ou_bg0001', dispatchAttempt: 1,
      capability: 'a'.repeat(64), preexistingProcessIdentities: [`${process.pid}:${readProcessStartIdentity(process.pid)}`] } };
  h.allowed = true; h.jobs = undefined; h.storageModel = 'proven'; h.delay = h.publishes = 0; h.realPublish = false;
  h.lapseClears = [];
  h.bot = { larkAppId: app, apiOnly: false };
  // The platform publication gate checks the learned app-scoped person record;
  // the scheduled job fixture already carries the principal, so seed the same
  // mapping the event pipeline would have recorded.
  recordPerson(app, 'ou_bg0001', 'on_bg0001');
  rootProcess = spawnTsEval('setInterval(() => {}, 1000)', { stdio: 'ignore' });
  await once(rootProcess, 'spawn');
});
afterEach(async () => {
  vi.useRealTimers(); vi.restoreAllMocks();
  if (rootProcess.exitCode === null && rootProcess.signalCode === null) {
    const end = once(rootProcess, 'exit'); rootProcess.kill('SIGKILL'); await end;
  }
  h.store.close(); rmSync(h.root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== 'linux')('registered scheduled identity', () => {
  it('requires exact scheduled execution and original principal at registration', () => {
    expect(registerScheduledBackgroundExecution(input())).not.toBeNull();
    h.ds.managedTurnOrigin.turnId = 'om_ordinary';
    expect(registerScheduledBackgroundExecution(input())).toBeNull();
    h.ds.managedTurnOrigin.turnId = turn; h.ds.managedTurnOrigin.callerOpenId = 'ou_other';
    expect(registerScheduledBackgroundExecution(input())).toBeNull();
  });
  it.each(['task', 'new-topic'] as const)('registers background identity for the exact personal %s execution', position => {
    h.store.updateTask(app, 'abcd1234', (task: any) => ({ ...task, chatId: 'schedule-private',
      executionPosition: position, resultDelivery: { users: ['ou_recipient'], chats: [] } }));
    const chatId = position === 'new-topic'
      ? 'schedule-private:abcd1234:12345678-1234-1234-1234-123456789abc' : 'schedule-private:abcd1234';
    h.ds.chatId = h.session.chatId = chatId;
    expect(registerScheduledBackgroundExecution(input())).not.toBeNull();
    h.ds.chatId = h.session.chatId = 'schedule-private:other001';
    expect(registerScheduledBackgroundExecution(input())).toBeNull();
  });

  it('uses an explicit task run-as identity when the creator has no union id', async () => {
    h.store.updateTask(app, 'abcd1234', (task: any) => ({
      ...task,
      ownerUnionId: undefined,
      runAsUser: { larkAppId: app, openId: 'ou_runner', unionId: 'on_runner' },
    }));
    h.ds.managedTurnOrigin.callerOpenId = 'ou_runner';
    h.session.replyTargets = { [turn]: {
      automationUser: { larkAppId: app, openId: 'ou_runner', unionId: 'on_runner' },
      automationIdentitySource: 'task',
      automationIdentityTools: ['bytedcli'],
    } };
    expect(resolveAuthorizedScheduledSession(h.root, 's-bg', turn)?.runIdentity)
      .toMatchObject({ ok: true, openId: 'ou_runner', unionId: 'on_runner', source: 'frozen' });
    const job = registerScheduledBackgroundExecution(input());
    expect(job).toMatchObject({ openId: 'ou_runner', unionId: 'on_runner' });

    h.ds = undefined;
    h.store.close();
    h.store = ScheduleAuthorityStore.open(h.root);
    const identityDir = sessionIdentityDataDir(h.root, 's-bg');
    mkdirSync(identityDir, { recursive: true });
    writeFileSync(join(identityDir, 'identity-layout'), 'proven-v1');
    const resolved = await resolveDetachedScheduledExecutionIdentity(input());
    expect(resolved?.env).toContain("BOTMUX_IDENTITY_OPEN_ID='ou_runner'");
  });
  it('refuses a configured bot default when the turn has no frozen snapshot', () => {
    h.session.replyTargets = { [turn]: {
      toolIdentityDecision: { v: 1, authority: 'automatic', mode: 'host', source: 'none', tools: ['bytedcli'],
        frozenAt: new Date(0).toISOString() },
    } };
    h.bot.automationIdentity = {
      user: { larkAppId: app, openId: 'ou_runner', unionId: 'on_runner' },
      tools: ['bytedcli'], credentialSource: 'local',
    };
    expect(resolveAuthorizedScheduledSession(h.root, 's-bg', turn)).toBeNull();
    delete h.bot.automationIdentity;
    expect(resolveAuthorizedScheduledSession(h.root, 's-bg', turn)?.runIdentity)
      .toMatchObject({ ok: true, openId: 'ou_bg0001', source: 'creator' });
  });
  it('keeps refusing a missing snapshot after the live default is cleared when admission froze a default', () => {
    h.session.replyTargets = { [turn]: {
      toolIdentityDecision: { v: 1, authority: 'automatic', mode: 'managed_user', source: 'bot_default',
        user: { larkAppId: app, openId: 'ou_runner', unionId: 'on_runner' }, tools: ['bytedcli'],
        frozenAt: new Date(0).toISOString() },
    } };
    h.bot.automationIdentity = {
      user: { larkAppId: app, openId: 'ou_runner', unionId: 'on_runner' },
      tools: ['bytedcli'], credentialSource: 'local',
    };
    expect(resolveAuthorizedScheduledSession(h.root, 's-bg', turn)).toBeNull();
    delete h.bot.automationIdentity;
    expect(resolveAuthorizedScheduledSession(h.root, 's-bg', turn)).toBeNull();
  });
  it('registers and runs a no-default creator task from a real host freeze snapshot', async () => {
    h.bot.triggerUserAuth = { enabled: true, tools: ['bytedcli'], fallback: 'none' };
    freezeAutomationTurnUser(h.ds, turn, null, { source: 'none', tools: ['bytedcli'] });
    expect(h.session.replyTargets[turn]).toMatchObject({
      automationUser: null, automationIdentitySource: 'none',
    });
    expect(resolveAuthorizedScheduledSession(h.root, 's-bg', turn)?.runIdentity)
      .toEqual({ ok: true, openId: 'ou_bg0001', unionId: 'on_bg0001', source: 'creator' });

    const job = registerScheduledBackgroundExecution(input());
    expect(job).toMatchObject({ openId: 'ou_bg0001', unionId: 'on_bg0001' });

    const first = await resolveDetachedScheduledExecutionIdentity(input());
    expect(first?.env).toContain("BOTMUX_IDENTITY_MODE='user'");
    expect(first?.env).toContain("BOTMUX_IDENTITY_OPEN_ID='ou_bg0001'");
    expect(h.publishes).toBe(1);

    const second = await resolveDetachedScheduledExecutionIdentity(input());
    expect(second?.env).toBe(first?.env);
    expect(h.publishes).toBe(1);

    h.allowed = false;
    expect(await resolveDetachedScheduledExecutionIdentity(input())).toBeNull();
    expect(h.store.backgroundExecutions(app, 's-bg')).toEqual([]);
    expect(recallProvenIdentityContent(h.root, 's-bg', `background:${job!.id}`, 'bytedcli')).toBeUndefined();
  });
  it('keeps a failed no-default freeze snapshot fail-closed for background registration', () => {
    h.bot.triggerUserAuth = { enabled: true, tools: ['bytedcli'], fallback: 'none' };
    freezeAutomationTurnUser(h.ds, turn, null, {
      source: 'none', tools: ['bytedcli'], failure: 'invalid_identity',
    });
    expect(resolveAuthorizedScheduledSession(h.root, 's-bg', turn)).toBeNull();
    expect(registerScheduledBackgroundExecution(input())).toBeNull();
  });
  it('refuses an explicit task run-as when the turn has no frozen snapshot', () => {
    h.store.updateTask(app, 'abcd1234', (task: any) => ({
      ...task,
      ownerUnionId: undefined,
      runAsUser: { larkAppId: app, openId: 'ou_runner', unionId: 'on_runner' },
    }));
    expect(resolveAuthorizedScheduledSession(h.root, 's-bg', turn)).toBeNull();
    expect(registerScheduledBackgroundExecution(input())).toBeNull();
    expect(h.store.backgroundExecutions(app, 's-bg')).toEqual([]);
  });
  it('refuses persistent engine roots and a process already present before the turn', () => {
    expect(registerScheduledBackgroundExecution({ ...input(), peer: { pid: process.pid,
      procStart: readProcessStartIdentity(process.pid)! } })).toBeNull();
    h.ds.managedTurnOrigin.preexistingProcessIdentities.push(`${peer().pid}:${peer().procStart}`);
    expect(registerScheduledBackgroundExecution(input())).toBeNull();
  });
  it('uses the actual worker sandbox report even if frozen session configuration says off', () => {
    h.ds.reportedIdentityModel.sandboxEngaged = true;
    expect(registerScheduledBackgroundExecution(input())).toBeNull();
  });
  it('refuses registration beyond the maximum lease', () => {
    expect(registerScheduledBackgroundExecution({ ...input(), ttlSeconds: 604801 })).toBeNull();
    expect(h.store.backgroundExecutions(app, 's-bg')).toEqual([]);
  });
  it('rereads the peer birth after live attestation before registration', () => {
    const request = input();
    vi.spyOn(processIdentity, 'readProcessStartIdentity').mockReturnValue('reused-after-proof');
    expect(registerScheduledBackgroundExecution(request)).toBeNull();
    expect(h.store.backgroundExecutions(app, 's-bg')).toEqual([]);
  });
  it('refuses registration when the peer UID differs from the daemon', () => {
    const uid = process.getuid!();
    vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
    expect(registerScheduledBackgroundExecution(input())).toBeNull();
  });
  it.each(['adoptedFrom', 'vcMeetingReceiver'] as const)('refuses the %s session path', field => {
    h.session[field] = 'external-session';
    expect(registerScheduledBackgroundExecution(input())).toBeNull();
  });
  it('requires the session chat to belong to the task', () => {
    h.store.updateTask(app, 'abcd1234', (task: any) => ({ ...task, chatId: 'oc_other', chatIds: ['oc_other'] }));
    expect(registerScheduledBackgroundExecution(input())).toBeNull();
  });
  it('requires proven identity from the worker report', () => {
    h.ds.reportedIdentityModel.model = 'single'; h.storageModel = 'single';
    expect(registerScheduledBackgroundExecution(input())).toBeNull();
  });
  it('requires proven identity from disk when the worker has no report', () => {
    delete h.ds.reportedIdentityModel;
    const dir = sessionIdentityDataDir(h.root, 's-bg'); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'identity-layout'), 'single');
    expect(registerScheduledBackgroundExecution(input())).toBeNull();
  });
  it.each(['appId', 'taskId', 'openId', 'unionId', 'authorityKey'] as const)(
    'retires a stored job whose %s no longer matches current authority', field => {
      const job = registerScheduledBackgroundExecution(input())!;
      expect(resolveRegisteredBackgroundContext(input())?.job.id).toBe(job.id);
      // Inject a stale persisted snapshot without using updateTask, whose own
      // proactive invalidation would conceal deletion of resolver safeguards.
      h.jobs = [{ ...job, [field]: `mismatched-${field}` }];
      expect(resolveRegisteredBackgroundContext(input())).toBeNull();
      h.jobs = undefined;
      expect(h.store.backgroundExecutions(app, 's-bg')).toEqual([]);
    });
  it('retires a stored job after the task run-as identity changes', () => {
    expect(registerScheduledBackgroundExecution(input())).not.toBeNull();
    h.store.updateTask(app, 'abcd1234', (task: any) => ({
      ...task,
      runAsUser: { larkAppId: app, openId: 'ou_runner', unionId: 'on_runner' },
    }));
    expect(resolveRegisteredBackgroundContext(input())).toBeNull();
    expect(h.store.backgroundExecutions(app, 's-bg')).toEqual([]);
  });
  it.each(['automationIdentity', 'toolIdentity'] as const)(
    'retires a stored job after bot %s changes',
    field => {
      expect(registerScheduledBackgroundExecution(input())).not.toBeNull();
      h.bot[field] = {
        user: { larkAppId: app, openId: 'ou_runner', unionId: 'on_runner' },
        tools: ['bytedcli'], credentialSource: 'local',
      };
      expect(resolveRegisteredBackgroundContext(input())).toBeNull();
      expect(h.store.backgroundExecutions(app, 's-bg')).toEqual([]);
    },
  );
  it('rejects a peer matching two otherwise valid persisted registrations', () => {
    const job = registerScheduledBackgroundExecution(input())!;
    expect(resolveRegisteredBackgroundContext(input())?.job.id).toBe(job.id);
    // Corrupt/legacy snapshots can contain overlaps even though new writes
    // prevent them. Resolver must fail closed instead of picking the first.
    h.jobs = [job, { ...job, id: 'overlapping-registration' }];
    expect(resolveRegisteredBackgroundContext(input())).toBeNull();
  });
  it('lets the live original human revoke a job outside its process lineage', () => {
    const job = registerScheduledBackgroundExecution(input())!;
    expect(revokeScheduledBackgroundExecution({ ...input(), peer: { pid: process.pid,
      procStart: readProcessStartIdentity(process.pid)! }, jobId: job.id })).toBe(true);
    expect(h.store.backgroundExecutions(app, 's-bg')).toEqual([]);
  });
  it('lets a real descendant of the registered root revoke itself after the original turn ends', async () => {
    const exited = once(rootProcess, 'exit'); rootProcess.kill('SIGKILL'); await exited;
    rootProcess = spawnTsEval(`import { spawn } from 'node:child_process';
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      child.once('spawn', () => process.send({ pid: child.pid }));
      setInterval(() => {}, 1000);`, { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const [message] = await once(rootProcess, 'message') as [{ pid: number }];
    try {
      const job = registerScheduledBackgroundExecution(input())!;
      expect(job).not.toBeNull(); h.ds.managedTurnOrigin = undefined;
      const descendant = { pid: message.pid, procStart: readProcessStartIdentity(message.pid)! };
      expect(revokeScheduledBackgroundExecution({ ...input(), peer: descendant, jobId: job.id })).toBe(true);
      expect(h.store.backgroundExecutions(app, 's-bg')).toEqual([]);
    } finally { try { process.kill(message.pid, 'SIGKILL'); } catch { /* gone */ } }
  });
  it('refuses a live different human revoking a job outside its process lineage', () => {
    const job = registerScheduledBackgroundExecution(input())!;
    h.ds.managedTurnOrigin.callerOpenId = 'ou_other';
    expect(revokeScheduledBackgroundExecution({ ...input(), peer: { pid: process.pid,
      procStart: readProcessStartIdentity(process.pid)! }, jobId: job.id })).toBe(false);
    expect(h.store.backgroundExecutions(app, 's-bg')).toHaveLength(1);
  });
  it('refuses an unrelated same-UID peer after the original turn ends', () => {
    const job = registerScheduledBackgroundExecution(input())!;
    h.ds.managedTurnOrigin = undefined;
    expect(revokeScheduledBackgroundExecution({ ...input(), peer: { pid: process.pid,
      procStart: readProcessStartIdentity(process.pid)! }, jobId: job.id })).toBe(false);
    expect(h.store.backgroundExecutions(app, 's-bg')).toHaveLength(1);
  });
  it('rejects a same-UID peer without registration even when its session has a schedule receipt', async () => {
    h.ds.managedTurnOrigin = undefined;
    h.session.dispatchInputReceipts = { [turn]: { committedAt: new Date().toISOString() } };
    expect(await resolveDetachedScheduledExecutionIdentity(input())).toBeNull();
    expect(h.publishes).toBe(0);
  });
  it('continues for a registered root after turn terminal and authority-store restart', async () => {
    const job = registerScheduledBackgroundExecution(input())!; expect(job).not.toBeNull();
    h.ds = undefined; h.store.close(); h.store = ScheduleAuthorityStore.open(h.root);
    const dir = sessionIdentityDataDir(h.root, 's-bg'); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'identity-layout'), 'proven-v1');
    const result = await resolveDetachedScheduledExecutionIdentity(input());
    expect(result?.identityTurnId).toBe(turn);
    expect(result?.env).toContain("BOTMUX_IDENTITY_MODE='host'");
    expect(result?.env).toContain(`BOTMUX_IDENTITY_TURN='background:${job.id}'`);
    expect(h.publishes).toBe(1);
  });
  it.each(['pause', 'revoke', 'operator', 'claim', 'auth-epoch', 'close', 'expiry', 'policy'] as const)(
    'rejects %s during the provider await and removes late identity contents', async change => {
      const job = registerScheduledBackgroundExecution(input())!; expect(job).not.toBeNull();
      h.ds.managedTurnOrigin = undefined; vi.useFakeTimers();
      h.delay = change === 'expiry' ? 86_401_000 : 1000;
      const pending = resolveDetachedScheduledExecutionIdentity(input());
      await vi.advanceTimersByTimeAsync(100);
      if (change === 'pause') h.store.updateTask(app, 'abcd1234', (t: any) => ({ ...t, enabled: false }));
      if (change === 'revoke') h.store.revokeBackgroundExecution(job.id);
      if (change === 'operator') h.allowed = false;
      if (change === 'claim') h.store.updateTask(app, 'abcd1234', (t: any) => ({ ...t,
        runAsClaim: { larkAppId: app, openId: 'ou_new', unionId: 'on_new', claimedAt: new Date().toISOString() } }));
      if (change === 'auth-epoch') bumpCliAuthEpoch('ou_bg0001');
      if (change === 'close') h.session.status = 'closed';
      if (change === 'policy') h.bot.triggerUserAuth = { credentialSource: 'platform', enabled: true };
      if (change === 'expiry') await vi.advanceTimersByTimeAsync(86_400_000);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await pending).toBeNull();
      expect(recallProvenIdentityContent(h.root, 's-bg', `background:${job.id}`, 'bytedcli')).toBeUndefined();
    });
  it('does not accept a peer birth mismatch or cross-session selection', () => {
    registerScheduledBackgroundExecution(input());
    expect(resolveRegisteredBackgroundContext({ ...input(), peer: { ...peer(), procStart: 'reused' } })).toBeNull();
    expect(resolveRegisteredBackgroundContext({ ...input(), sessionId: 's-foreign' })).toBeNull();
  });
  it('coalesces concurrent cache misses without publishing another original turn', async () => {
    const job = registerScheduledBackgroundExecution(input())!; h.ds.managedTurnOrigin = undefined;
    vi.useFakeTimers(); h.delay = 1000;
    const first = resolveDetachedScheduledExecutionIdentity(input());
    const next = resolveDetachedScheduledExecutionIdentity(input());
    await vi.advanceTimersByTimeAsync(1100);
    expect(await first).toEqual(await next); expect(h.publishes).toBe(1);
    expect(recallProvenIdentityContent(h.root, 's-bg', turn, 'bytedcli')).toBeUndefined();
    expect(recallProvenIdentityContent(h.root, 's-bg', `background:${job.id}`, 'bytedcli')).toBeDefined();
  });
  it('rejects a cached user-mode body when the turn now expects host execution', async () => {
    const job = registerScheduledBackgroundExecution(input())!; h.ds.managedTurnOrigin = undefined;
    rememberProvenIdentityContent(h.root, 's-bg', `background:${job.id}`, 'bytedcli',
      `BOTMUX_IDENTITY_MODE='user'\nBOTMUX_IDENTITY_OPEN_ID='ou_bg0001'\nBOTMUX_IDENTITY_TURN='background:${job.id}'\nBYTEDCLI_USER_CLOUD_JWT='${jwt(7200)}'\n`);
    const result = await resolveDetachedScheduledExecutionIdentity(input());
    expect(h.publishes).toBe(1);
    expect(result?.env).toContain("BOTMUX_IDENTITY_MODE='host'");
    expect(result?.env).not.toContain("BOTMUX_IDENTITY_MODE='user'");
  });
  it('accepts an exact host body and rejects a host body for another turn', async () => {
    const job = registerScheduledBackgroundExecution(input())!; h.ds.managedTurnOrigin = undefined;
    const exact = `BOTMUX_IDENTITY_MODE='host'\nBOTMUX_IDENTITY_TURN='background:${job.id}'\n`;
    rememberProvenIdentityContent(h.root, 's-bg', `background:${job.id}`, 'bytedcli', exact);
    const accepted = await resolveDetachedScheduledExecutionIdentity(input());
    expect(h.publishes).toBe(0);
    expect(accepted?.env).toBe(exact);

    rememberProvenIdentityContent(h.root, 's-bg', `background:${job.id}`, 'bytedcli',
      `BOTMUX_IDENTITY_MODE='host'\nBOTMUX_IDENTITY_TURN='background:stale'\n`);
    const refreshed = await resolveDetachedScheduledExecutionIdentity(input());
    expect(h.publishes).toBe(1);
    expect(refreshed?.env).toBe(exact);
  });
  it('retires an active background job whose bot credential policy changed before fallback', () => {
    const job = registerScheduledBackgroundExecution(input())!; h.ds.managedTurnOrigin = undefined;
    expect(peerMatchesRetiredBackgroundExecution({ ...input() })).toBe(false);
    h.bot.triggerUserAuth = { credentialSource: 'platform', enabled: true };
    expect(peerMatchesRetiredBackgroundExecution({ ...input() })).toBe(true);
    expect(h.store.backgroundExecutions(app, 's-bg')).toEqual([]);
  });
  it('does not advertise regional retries that the detached background route cannot perform', async () => {
    const { parseTriggerUserAuthConfig } = await import('../src/services/trigger-user-auth.js');
    h.bot = { ...h.bot, larkToolBinding: true, triggerUserAuth: parseTriggerUserAuthConfig({
      enabled: true, tools: ['bytedcli'], credentialSource: 'platform',
    }) };
    const job = registerScheduledBackgroundExecution(input())!;
    h.ds.managedTurnOrigin = undefined;
    h.realPublish = true;
    let grants = 0;
    platformCredentials.__setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }),
      resolveUnionId: async () => 'on_bg0001',
      requestGrant: async () => {
        grants++;
        return { ok: true, value: {
          tool: 'bytedcli', unionId: 'on_bg0001', expiresAt: Date.now() + 3_600_000,
          cloudJwtRegions: ['i18n'], cloudJwtRegionStates: { i18n: 'failed' },
          variables: { BYTEDCLI_USER_CLOUD_JWT: jwt(7200) },
        } };
      },
    });
    try {
      const first = await resolveDetachedScheduledExecutionIdentity(input());
      expect(first?.env).toContain(`BOTMUX_IDENTITY_TURN='background:${job.id}'`);
      expect(first?.env).toContain("BOTMUX_IDENTITY_UNATTENDED='1'");
      expect(first?.env).toContain("BOTMUX_IDENTITY_REGIONAL_STATE_I18N='failed'");
      expect(first?.env).not.toContain('BOTMUX_IDENTITY_REGIONAL_RETRY');
      expect(grants).toBe(1);
      const second = await resolveDetachedScheduledExecutionIdentity(input());
      expect(second?.env).toBe(first?.env);
      expect(grants).toBe(1);
    } finally {
      platformCredentials.__setPlatformCredentialDepsForTest(null);
    }
  });
  it.each(['BYTEDCLI_USER_CLOUD_JWT', 'BYTEDCLI_USER_CODE_JWT', 'BOTMUX_IDENTITY_CLOUD_JWT_I18N',
    'BOTMUX_IDENTITY_CLOUD_JWT_I18NBD', 'BOTMUX_IDENTITY_CLOUD_JWT_TX'])('refreshes an expired %s independently', async field => {
      const job = registerScheduledBackgroundExecution(input())!; h.ds.managedTurnOrigin = undefined;
      const env = `BOTMUX_IDENTITY_MODE='local'\nBOTMUX_IDENTITY_OPEN_ID='ou_bg0001'\n`
        + ['BYTEDCLI_USER_CLOUD_JWT', 'BYTEDCLI_USER_CODE_JWT', 'BOTMUX_IDENTITY_CLOUD_JWT_I18N',
          'BOTMUX_IDENTITY_CLOUD_JWT_I18NBD', 'BOTMUX_IDENTITY_CLOUD_JWT_TX']
          .map(key => `${key}='${jwt(key === field ? -60 : 7200)}'`).join('\n');
      rememberProvenIdentityContent(h.root, 's-bg', `background:${job.id}`, 'bytedcli', env);
      await resolveDetachedScheduledExecutionIdentity(input()); expect(h.publishes).toBe(1);
    });
  it('resolves opaque legacy Lark UATs from the provider on each invocation', async () => {
    registerScheduledBackgroundExecution(input()); h.ds.managedTurnOrigin = undefined;
    await resolveDetachedScheduledExecutionIdentity({ ...input(), tool: 'lark-cli' });
    await resolveDetachedScheduledExecutionIdentity({ ...input(), tool: 'lark-cli' });
    expect(h.publishes).toBe(2);
  });
  it('supports explicit self-revocation and cannot restore the same job cache', async () => {
    const job = registerScheduledBackgroundExecution(input())!; h.ds.managedTurnOrigin = undefined;
    await resolveDetachedScheduledExecutionIdentity(input());
    expect(revokeScheduledBackgroundExecution({ ...input(), jobId: job.id })).toBe(true);
    expect(await resolveDetachedScheduledExecutionIdentity(input())).toBeNull();
  });
  it('does not resurrect a job after an observed credential-policy withdrawal is restored', async () => {
    registerScheduledBackgroundExecution(input()); h.ds.managedTurnOrigin = undefined;
    await resolveDetachedScheduledExecutionIdentity(input());
    h.bot.triggerUserAuth = { credentialSource: 'platform', enabled: true };
    expect(await resolveDetachedScheduledExecutionIdentity(input())).toBeNull();
    delete h.bot.triggerUserAuth;
    expect(await resolveDetachedScheduledExecutionIdentity(input())).toBeNull();
  });
  it('retires a job when transport withdrawal makes its authorization context unavailable', async () => {
    registerScheduledBackgroundExecution(input()); h.ds.managedTurnOrigin = undefined;
    await resolveDetachedScheduledExecutionIdentity(input());
    h.bot.apiOnly = true;
    expect(await resolveDetachedScheduledExecutionIdentity(input())).toBeNull();
    h.bot.apiOnly = false;
    h.store.close(); h.store = ScheduleAuthorityStore.open(h.root);
    expect(await resolveDetachedScheduledExecutionIdentity(input())).toBeNull();
  });
  it('keeps a strict detached lark-cli publication on independent provenance when the frozen default is scoped elsewhere', async () => {
    const { parseTriggerUserAuthConfig } = await import('../src/services/trigger-user-auth.js');
    const defaultUser = { larkAppId: app, openId: 'ou_default', unionId: 'on_default' };
    recordPerson(app, defaultUser.openId, defaultUser.unionId);
    h.bot = {
      larkAppId: app, apiOnly: false,
      triggerUserAuth: parseTriggerUserAuthConfig({
        enabled: true, tools: ['lark-cli', 'bytedcli'],
        bytecloudExecution: 'read-machine-write-actor',
      }),
      automationIdentity: { user: defaultUser, tools: ['bytedcli'], credentialSource: 'local' },
    };
    freezeAutomationTurnUser(h.ds, turn, defaultUser, { source: 'bot_default', tools: ['bytedcli'] });
    h.ds.managedTurnOrigin.callerOpenId = defaultUser.openId;
    const job = registerScheduledBackgroundExecution(input())!;
    expect(job).toMatchObject({ openId: defaultUser.openId });

    const result = await resolveDetachedScheduledExecutionIdentity({ ...input(), tool: 'lark-cli' });
    expect(result?.env).toContain("BOTMUX_IDENTITY_OPEN_ID='ou_bg0001'");
    expect(result?.env).not.toContain("BOTMUX_IDENTITY_OPEN_ID='ou_default'");
    expect(recallProvenIdentityContent(h.root, 's-bg', `background:${job.id}`, 'bytedcli')).toBeUndefined();
    expect(h.lapseClears).toContainEqual(expect.objectContaining({ openId: 'ou_bg0001' }));
    expect(h.lapseClears.some(call => call.openId === 'ou_default')).toBe(false);
  });
  it('keeps forced strict lark-cli governance when the admission baseline excludes lark-cli', async () => {
    const { parseTriggerUserAuthConfig } = await import('../src/services/trigger-user-auth.js');
    const defaultUser = { larkAppId: app, openId: 'ou_default', unionId: 'on_default' };
    recordPerson(app, defaultUser.openId, defaultUser.unionId);
    h.bot = {
      larkAppId: app, apiOnly: false,
      triggerUserAuth: parseTriggerUserAuthConfig({
        enabled: true, tools: ['bytedcli'],
        bytecloudExecution: 'read-machine-write-actor',
      }),
      automationIdentity: { user: defaultUser, tools: ['bytedcli'], credentialSource: 'local' },
    };
    freezeAutomationTurnUser(h.ds, turn, defaultUser, { source: 'bot_default', tools: [] });
    h.ds.managedTurnOrigin.callerOpenId = defaultUser.openId;
    const job = registerScheduledBackgroundExecution(input())!;
    expect(job).toMatchObject({ openId: defaultUser.openId });

    const result = await resolveDetachedScheduledExecutionIdentity({ ...input(), tool: 'lark-cli' });
    expect(result?.env).toContain("BOTMUX_IDENTITY_OPEN_ID='ou_bg0001'");
    expect(result?.env).not.toContain("BOTMUX_IDENTITY_OPEN_ID='ou_default'");
  });
  it('refuses a strict detached lark-cli publication with no provenance instead of borrowing the scoped default', async () => {
    const { parseTriggerUserAuthConfig } = await import('../src/services/trigger-user-auth.js');
    const defaultUser = { larkAppId: app, openId: 'ou_default', unionId: 'on_default' };
    recordPerson(app, defaultUser.openId, defaultUser.unionId);
    h.bot = {
      larkAppId: app, apiOnly: false,
      triggerUserAuth: parseTriggerUserAuthConfig({
        enabled: true, tools: ['lark-cli', 'bytedcli'],
        bytecloudExecution: 'read-machine-write-actor',
      }),
      automationIdentity: { user: defaultUser, tools: ['bytedcli'], credentialSource: 'local' },
    };
    freezeAutomationTurnUser(h.ds, turn, defaultUser, { source: 'bot_default', tools: ['bytedcli'] });
    h.ds.managedTurnOrigin.callerOpenId = defaultUser.openId;
    h.store.updateTask(app, 'abcd1234', (task: any) => ({
      ...task, ownerOpenId: undefined, ownerUnionId: undefined,
    }));
    vi.spyOn(registry, 'getOwnerOpenId').mockReturnValue(undefined);
    const job = registerScheduledBackgroundExecution(input())!;

    expect(await resolveDetachedScheduledExecutionIdentity({ ...input(), tool: 'lark-cli' })).toBeNull();
    const body = recallProvenIdentityContent(h.root, 's-bg', `background:${job.id}`, 'lark-cli');
    expect(body).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(body).not.toContain("BOTMUX_IDENTITY_OPEN_ID='ou_default'");
  });
  it('keeps a strict detached lark-cli publication on a frozen default whose scope includes lark-cli', async () => {
    const { parseTriggerUserAuthConfig } = await import('../src/services/trigger-user-auth.js');
    const defaultUser = { larkAppId: app, openId: 'ou_default', unionId: 'on_default' };
    recordPerson(app, defaultUser.openId, defaultUser.unionId);
    h.bot = {
      larkAppId: app, apiOnly: false,
      triggerUserAuth: parseTriggerUserAuthConfig({
        enabled: true, tools: ['lark-cli', 'bytedcli'],
        bytecloudExecution: 'read-machine-write-actor',
      }),
      automationIdentity: { user: defaultUser, tools: ['lark-cli'], credentialSource: 'local' },
    };
    freezeAutomationTurnUser(h.ds, turn, defaultUser, { source: 'bot_default', tools: ['lark-cli'] });
    h.ds.managedTurnOrigin.callerOpenId = defaultUser.openId;
    const job = registerScheduledBackgroundExecution(input())!;

    const result = await resolveDetachedScheduledExecutionIdentity({ ...input(), tool: 'lark-cli' });
    expect(result?.env).toContain("BOTMUX_IDENTITY_OPEN_ID='ou_default'");
    expect(recallProvenIdentityContent(h.root, 's-bg', `background:${job.id}`, 'lark-cli'))
      .toContain("BOTMUX_IDENTITY_OPEN_ID='ou_default'");
  });
});
