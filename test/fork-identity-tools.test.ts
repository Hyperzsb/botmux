import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const spawnState = vi.hoisted(() => ({ worker: undefined as any }));
vi.mock('../src/core/self-spawn.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/self-spawn.js')>();
  return { ...actual, spawnWorker: () => spawnState.worker };
});

import * as pool from '../src/core/worker-pool.js';
import * as store from '../src/services/session-store.js';
import { registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import type { DaemonSession } from '../src/core/types.js';

const originalDir = config.session.dataDir;
let dataDir: string;
let sequence = 0;
const appId = 'app_fork_identity';
const fixedUser = { larkAppId: appId, openId: 'ou_fixed', unionId: 'on_fixed' };

function fakeWorker() {
  const worker: any = new EventEmitter();
  worker.killed = false;
  worker.connected = true;
  worker.pid = 555222;
  worker.stdout = new EventEmitter();
  worker.stderr = new EventEmitter();
  worker.sent = [] as any[];
  worker.send = vi.fn((message: any) => { worker.sent.push(message); return true; });
  worker.kill = vi.fn(() => { worker.killed = true; return true; });
  return worker;
}

function fixture() {
  const row = store.createSession('chat-fork-identity', `root-fork-${++sequence}`, 'existing', 'group', 'thread');
  Object.assign(row, {
    cliId: 'codex',
    cliSessionId: 'native-original',
    promptInjection: 'default',
    workingDir: dataDir,
    backendType: 'tmux',
    sandbox: false,
    larkAppId: appId,
  });
  store.updateSession(row);
  const ds = {
    session: row,
    larkAppId: appId,
    chatId: row.chatId,
    chatType: 'group',
    scope: 'thread',
    workingDir: dataDir,
    worker: null,
    workerGeneration: 1,
    spawnedAt: Date.now(),
    lastMessageAt: Date.now(),
    hasHistory: true,
    lastScreenStatus: 'idle',
    initConfig: { backendType: 'tmux', cliId: 'codex', promptInjection: 'default' },
  } as unknown as DaemonSession;
  const worker = fakeWorker();
  spawnState.worker = worker;
  return { row, ds, worker };
}

function initMessages(worker: any) {
  return worker.sent.filter((message: any) => message.type === 'init');
}

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'fork-identity-tools-'));
  config.session.dataDir = dataDir;
  __testOnly_resetBotRegistry();
  registerBot({
    larkAppId: appId,
    larkAppSecret: 'review-test-secret',
    cliId: 'codex',
    backendType: 'tmux',
    sandbox: false,
    defaultWorkingDir: dataDir,
    triggerUserAuth: { enabled: false, tools: [] },
    toolIdentity: { user: fixedUser, tools: ['bytedcli'], credentialSource: 'auto' },
  });
  store.init(appId);
  pool.initWorkerPool({
    sessionReply: async () => 'om_noop',
    getSessionWorkingDir: () => dataDir,
    getActiveCount: () => 1,
    closeSession: async () => ({ ok: true }),
  } as never);
});

afterEach(() => {
  spawnState.worker = undefined;
  pool.setActiveSessionsRegistry(undefined);
});

afterAll(() => {
  config.session.dataDir = originalDir;
  rmSync(dataDir, { recursive: true, force: true });
  spawnState.worker = undefined;
  pool.__testOnly_resetOrdinaryImDeliveries();
  __testOnly_resetBotRegistry();
});

describe('fork and reattach carry the fixed-user wrapper scope', () => {
  it('fresh fork init carries identityTools computed from the bot config', () => {
    const { ds, worker } = fixture();
    const turnId = `turn-fresh-${++sequence}`;
    const forked = pool.forkWorker(
      ds,
      { type: 'message', content: 'forked prompt', turnId } as any,
      { resume: false, turnId },
    );
    expect(forked).toBe(true);
    const init = initMessages(worker)[0];
    expect(init).toBeTruthy();
    expect(init.identityTools).toEqual(['bytedcli']);
  });

  it('reattachLiveBackend fork init carries identityTools computed from the bot config', () => {
    const { ds, worker } = fixture();
    const turnId = `turn-reattach-${++sequence}`;
    const forked = pool.forkWorker(
      ds,
      { type: 'message', content: 'reattached prompt', turnId } as any,
      { resume: true, turnId, dispatchAttempt: 2 },
      { reattachLiveBackend: true },
    );
    expect(forked).toBe(true);
    const init = initMessages(worker)[0];
    expect(init).toBeTruthy();
    expect(init.identityTools).toEqual(['bytedcli']);
  });

  it('adopt re-fork init carries identityTools computed from the bot config', () => {
    const { ds, worker } = fixture();
    ds.worker = null;
    (ds as any).adoptedFrom = {
      cwd: dataDir,
      source: 'tmux',
      tmuxTarget: 'review-only:0.0',
      sessionId: 'native-original',
      cliId: 'codex',
    };
    expect(pool.forkAdoptWorker(ds, { restoredFromMetadata: true })).toBe('accepted');
    const init = initMessages(worker)[0];
    expect(init).toBeTruthy();
    expect(init.identityTools).toEqual(['bytedcli']);
  });
});
