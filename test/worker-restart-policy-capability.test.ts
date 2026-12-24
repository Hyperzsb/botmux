import { type ChildProcess, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { probeTmuxFunctional } from '../src/setup/ensure-tmux.js';
import { IDENTITY_DENIED_EXIT_CODE, sessionIdentityBinDir } from '../src/core/cli-identity.js';
import type { TriggerUserAuthConfig, TriggerUserAuthTool } from '../src/services/trigger-user-auth.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { isBunRuntime, spawnTsScript } from './helpers/ts-runner.js';
import { killWorkerTmuxSession } from './helpers/worker-tmux-session.js';

type Origin = Extract<WorkerToDaemon, { type: 'managed_turn_origin' }>;
type OriginRevoke = Extract<WorkerToDaemon, { type: 'managed_turn_origin_revoked' }>;

interface Harness {
  child: ChildProcess;
  logs: string[];
  messages: WorkerToDaemon[];
  root: string;
  sessionId: string;
  crashSignal?: string;
  launchCount?: string;
  tmuxSession?: string;
  realBin: string;
  mojoPath: string;
}

const children = new Set<ChildProcess>();
const tempDirs = new Set<string>();
const tmuxSessions = new Set<string>();
let sequence = 0;
const tmuxAvailable = probeTmuxFunctional().ok;
const directPtyUnavailableInBun = isBunRuntime();

async function waitFor(
  harness: Harness,
  predicate: () => boolean,
  description: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    if (harness.child.exitCode !== null || harness.child.signalCode !== null) {
      throw new Error(`worker exited before ${description}\n${harness.logs.join('')}`);
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 25));
  }
  throw new Error(`timed out waiting for ${description}\n${harness.logs.join('')}`);
}

function launchCountEquals(harness: Harness, expected: string): boolean {
  try {
    return readFileSync(harness.launchCount!, 'utf8') === expected;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

function origins(harness: Harness): Origin[] {
  return harness.messages.filter((message): message is Origin => message.type === 'managed_turn_origin');
}

function revokesSince(harness: Harness, index: number): OriginRevoke[] {
  return harness.messages.slice(index)
    .filter((message): message is OriginRevoke => message.type === 'managed_turn_origin_revoked');
}

function startWorker(
  backendType: 'pty' | 'tmux' | 'mojo',
  opts: {
    initialAtMostOnce?: boolean;
    identityTools?: TriggerUserAuthTool[];
    triggerUserAuth?: TriggerUserAuthConfig;
  } = {},
): Harness {
  const root = mkdtempSync(join(tmpdir(), 'botmux-restart-policy-'));
  tempDirs.add(root);
  const launchCount = join(root, 'launch-count');
  const crashSignal = join(root, 'crash-now');
  const mojoPath = join(root, 'mojo-path');
  const realBin = join(root, 'real-bin');
  mkdirSync(realBin, { recursive: true });
  for (const tool of ['bytedcli', 'lark-cli', 'larkdev', 'codebase', 'bitscli', 'git']) {
    writeFileSync(join(realBin, tool), '#!/bin/sh\nprintf "ARGS=%s\\n" "$*"\n', { mode: 0o755 });
  }
  const fakeCli = join(root, backendType === 'mojo' ? 'mojo' : 'trae');
  writeFileSync(fakeCli, backendType === 'mojo' ? `#!/usr/bin/env bash
count=0
if [ -f '${launchCount}' ]; then count=$(< '${launchCount}'); fi
count=$((count + 1))
printf '%s' "$PATH" > '${mojoPath}'
printf '%s' "$count" > '${launchCount}'
echo '{"type":"system","subtype":"init","session_id":"mojo-restart-session"}'
echo '{"type":"result","status":"ok","result":"ok","session_id":"mojo-restart-session","warnings":[]}'
` : `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then
  echo "fake trae 1.0.0"
  exit 0
fi
count=0
if [ -f '${launchCount}' ]; then count=$(cat '${launchCount}'); fi
count=$((count + 1))
printf '%s' "$count" > '${launchCount}'
if [ "$count" -eq 1 ]; then
  while :; do
    if [ -f '${crashSignal}' ]; then exit 17; fi
    printf '\n› \n'
    sleep 0.05
  done
else
  for _ in $(seq 1 20); do
    printf '\n› \n'
    sleep 0.05
  done
  exec sleep 60
fi
`);
  chmodSync(fakeCli, 0o755);

  const prefix = `${process.pid.toString(36)}${(++sequence).toString(36)}${Date.now().toString(36)}`;
  const sessionId = `rpc${prefix}`;
  const tmuxSession = backendType === 'tmux' ? `bmx-${sessionId.slice(0, 8)}` : undefined;
  if (tmuxSession) tmuxSessions.add(tmuxSession);
  const logs: string[] = [];
  const messages: WorkerToDaemon[] = [];
  const child = spawnTsScript(resolve('src/worker.ts'), [], {
    cwd: resolve('.'),
    env: {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      SESSION_DATA_DIR: root,
      BOTMUX_SESSION_ID: sessionId,
      LARK_APP_ID: 'app_restart_policy',
      LARK_APP_SECRET: 'secret',
      PATH: `${realBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  children.add(child);
  child.stdout?.on('data', chunk => logs.push(chunk.toString()));
  child.stderr?.on('data', chunk => logs.push(chunk.toString()));
  child.on('message', raw => messages.push(raw as WorkerToDaemon));
  child.send({
    type: 'init',
    sessionId,
    chatId: 'oc_restart_policy',
    rootMessageId: 'om_restart_policy',
    workingDir: root,
    cliId: backendType === 'mojo' ? 'mojo' : 'traex',
    cliPathOverride: fakeCli,
    backendType,
    ...(backendType === 'mojo' ? { backendConfig: { cloud: true } } : {}),
    prompt: 'opening turn',
    turnId: 'turn-before-restart',
    ...(opts.initialAtMostOnce ? { atMostOnce: true } : {}),
    ...(opts.identityTools !== undefined ? { identityTools: opts.identityTools } : {}),
    ...(opts.triggerUserAuth !== undefined ? { triggerUserAuth: opts.triggerUserAuth } : {}),
    larkAppId: 'app_restart_policy',
    larkAppSecret: 'secret',
    launchShell: '/bin/sh',
  } satisfies DaemonToWorker);
  return { child, logs, messages, root, sessionId, crashSignal, launchCount, tmuxSession, realBin, mojoPath };
}

function launchCount(harness: Harness): number {
  try {
    const value = Number(readFileSync(harness.launchCount!, 'utf8'));
    return Number.isFinite(value) ? value : 0;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }
}

async function waitForInitialOrigin(harness: Harness): Promise<Origin> {
  await waitFor(
    harness,
    () => harness.messages.some(message => message.type === 'ready')
      && origins(harness).some(message => message.turnId === 'turn-before-restart')
      && launchCountEquals(harness, '1'),
    'initial worker readiness, managed origin and first CLI launch',
  );
  return origins(harness).filter(message => message.turnId === 'turn-before-restart').at(-1)!;
}

async function restartAndPublishNextTurn(
  harness: Harness,
  attemptId: string,
  patch: Pick<Extract<DaemonToWorker, { type: 'restart' }>, 'identityTools'> = {},
): Promise<Origin> {
  harness.child.send({ type: 'restart', attemptId, ...patch } satisfies DaemonToWorker);
  await waitFor(
    harness,
    () => harness.messages.some(message => message.type === 'restart_result'
      && message.attemptId === attemptId && message.status === 'succeeded'),
    `restart ${attemptId} to succeed`,
    30_000,
  );
  // Restart teardown may invoke the CLI itself (e.g. Mojo `session cancel`),
  // so snapshot the launch count only after the restart has settled.
  const launchesBeforeTurn = launchCount(harness);
  harness.child.send({
    type: 'message',
    content: 'turn after restart',
    turnId: `turn-${attemptId}`,
  } satisfies DaemonToWorker);
  await waitFor(
    harness,
    () => origins(harness).some(message => message.turnId === `turn-${attemptId}`)
      // The managed origin can arrive before the replacement CLI's first line
      // writes its PATH snapshot; wait for that launch so PATH assertions read
      // the replacement process, not the pre-restart file.
      && launchCount(harness) > launchesBeforeTurn,
    `managed origin and CLI launch after ${attemptId}`,
  );
  return origins(harness).filter(message => message.turnId === `turn-${attemptId}`).at(-1)!;
}

afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  children.clear();
  for (const session of tmuxSessions) {
    killWorkerTmuxSession(session);
  }
  tmuxSessions.clear();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

describe('worker restart policy capability lifecycle', () => {
  it.skipIf(directPtyUnavailableInBun)(
    'keeps worker-generation policy authority across natural crash recovery',
    async () => {
    const harness = startWorker('pty', { initialAtMostOnce: true });
    const before = await waitForInitialOrigin(harness);
    const crashMessageIndex = harness.messages.length;

    writeFileSync(harness.crashSignal!, 'crash');
    await waitFor(
      harness,
      () => harness.messages.some(message => message.type === 'claude_exit'),
      'natural backend crash',
    );
    rmSync(harness.crashSignal!);
    harness.child.send({ type: 'restart', attemptId: 'natural-crash-recovery' } satisfies DaemonToWorker);
    await waitFor(
      harness,
      () => launchCountEquals(harness, '2'),
      'replacement process launch after natural crash',
    );
    harness.child.send({ type: 'session_ready', source: 'resume' } satisfies DaemonToWorker);
    await waitFor(
      harness,
      () => harness.messages.some(message => message.type === 'restart_result'
        && message.attemptId === 'natural-crash-recovery' && message.status === 'succeeded'),
      'replacement readiness after natural crash',
      30_000,
    );
    harness.child.send({
      type: 'message',
      content: 'turn after natural crash',
      turnId: 'turn-natural-crash-recovery',
    } satisfies DaemonToWorker);
    await waitFor(
      harness,
      () => origins(harness).some(message => message.turnId === 'turn-natural-crash-recovery'),
      'managed origin after natural crash',
    );
    const after = origins(harness).filter(
      message => message.turnId === 'turn-natural-crash-recovery',
    ).at(-1)!;
    expect(readFileSync(harness.launchCount!, 'utf8')).toBe('2');
    expect(after.policyCapability).toBe(before.policyCapability);
    expect(after.capability).not.toBe(before.capability);
    const crashRevokes = revokesSince(harness, crashMessageIndex);
    expect(crashRevokes.some(message => message.capability === before.capability)).toBe(true);
    expect(crashRevokes.every(message => message.policyCapability === undefined)).toBe(true);
    },
    45_000,
  );

  it('revokes policy authority when the worker generation tears down', async () => {
    const harness = startWorker('pty');
    const before = await waitForInitialOrigin(harness);
    const teardownMessageIndex = harness.messages.length;

    harness.child.send({
      type: 'detach_for_transfer',
      requestId: 'worker-generation-teardown',
    } satisfies DaemonToWorker);
    await waitFor(
      harness,
      () => harness.messages.some(message => message.type === 'transfer_detached'
        && message.requestId === 'worker-generation-teardown'),
      'worker generation teardown acknowledgement',
    );

    const teardownRevokes = revokesSince(harness, teardownMessageIndex);
    expect(teardownRevokes.some(message => message.policyCapability === before.policyCapability)).toBe(true);
  }, 30_000);

  it.skipIf(!tmuxAvailable)('keeps policy authority stable through intentional restart entry and killCli', async () => {
    const harness = startWorker('tmux');
    const before = await waitForInitialOrigin(harness);
    const restartMessageIndex = harness.messages.length;

    harness.child.send({ type: 'restart', attemptId: 'kill-cli' } satisfies DaemonToWorker);
    await waitFor(
      harness,
      () => launchCountEquals(harness, '2')
        && revokesSince(harness, restartMessageIndex).length >= 2,
      'intentional restart teardown and replacement launch after killCli',
      30_000,
    );
    expect(readFileSync(harness.launchCount!, 'utf8')).toBe('2');
    const restartRevokes = revokesSince(harness, restartMessageIndex);
    // Natural-crash coverage above owns backend.onExit. This case isolates the
    // intentional restart entry plus killCli teardown edge.
    expect(restartRevokes).toHaveLength(2);
    expect(restartRevokes.some(message => message.capability === before.capability)).toBe(true);
    expect(restartRevokes.every(message => message.policyCapability === undefined)).toBe(true);
  }, 45_000);

  it('reuses policy authority when the replacement publishes its next turn', async () => {
    const harness = startWorker('mojo');
    const before = await waitForInitialOrigin(harness);
    const restartMessageIndex = harness.messages.length;

    const after = await restartAndPublishNextTurn(harness, 'after-on-exit');
    expect(after.policyCapability).toBe(before.policyCapability);
    expect(after.capability).not.toBe(before.capability);
    const restartRevokes = revokesSince(harness, restartMessageIndex);
    // The opening Mojo turn may finish before restart begins and revoke its
    // live capability already. The policy token is stable by design: require
    // the replacement to retain it and any restart revocation to exclude it.
    expect(restartRevokes.every(message => message.policyCapability === undefined)).toBe(true);
  }, 45_000);

  it('applies fixed-user identity tool add, replace and remove on in-worker restart without replacing the worker', async () => {
    const harness = startWorker('mojo', {
      triggerUserAuth: { enabled: false, tools: [] },
      identityTools: ['lark-cli'],
    });
    const workerPid = harness.child.pid;
    const binDir = sessionIdentityBinDir(harness.root, harness.sessionId);
    const pathSegments = (): string[] => readFileSync(harness.mojoPath, 'utf8').split(':').filter(Boolean);
    const binNames = (): string[] => readdirSync(binDir);
    const toolEnv = (): Record<string, string> => ({
      HOME: harness.root,
      SESSION_DATA_DIR: harness.root,
      BOTMUX_SESSION_ID: harness.sessionId,
      PATH: [binDir, harness.realBin, '/usr/bin', '/bin'].join(':'),
    });

    await waitForInitialOrigin(harness);
    expect(harness.child.pid).toBe(workerPid);
    expect(harness.child.exitCode).toBeNull();
    expect(binNames()).toContain('lark-cli');
    expect(binNames()).not.toContain('bytedcli');
    expect(pathSegments()[0]).toBe(binDir);
    const initialTool = spawnSync(join(binDir, 'lark-cli'), ['--version'], {
      env: toolEnv(), encoding: 'utf8', timeout: 20_000,
    });
    expect(initialTool.status, initialTool.stderr).toBe(IDENTITY_DENIED_EXIT_CODE);
    expect(initialTool.stdout).toBe('');
    expect(initialTool.stderr).toContain('identity_not_published');

    await restartAndPublishNextTurn(harness, 'identity-add-bytedcli', { identityTools: ['bytedcli'] });
    expect(harness.child.pid).toBe(workerPid);
    expect(binNames()).toEqual(expect.arrayContaining([
      'bytedcli', '.bytedcli-identity', 'codebase', 'bitscli', 'bits-cli', 'botmux-git-askpass',
    ]));
    expect(binNames()).not.toContain('lark-cli');
    expect(pathSegments()[0]).toBe(binDir);
    const bytedcliRun = spawnSync(join(binDir, 'bytedcli'), ['cloud', 'whoami'], {
      env: toolEnv(), encoding: 'utf8', timeout: 20_000,
    });
    expect(bytedcliRun.status, bytedcliRun.stderr).toBe(IDENTITY_DENIED_EXIT_CODE);
    expect(bytedcliRun.stdout).toBe('');
    expect(bytedcliRun.stderr).toContain('identity_not_published');

    await restartAndPublishNextTurn(harness, 'identity-replace-larkdev', { identityTools: ['larkdev'] });
    expect(harness.child.pid).toBe(workerPid);
    expect(binNames()).toContain('larkdev');
    for (const absent of ['bytedcli', 'codebase', 'bitscli', 'bits-cli', 'lark-cli']) {
      expect(binNames()).not.toContain(absent);
    }
    expect(pathSegments()[0]).toBe(binDir);
    const larkdevRun = spawnSync(join(binDir, 'larkdev'), ['--version'], {
      env: toolEnv(), encoding: 'utf8', timeout: 20_000,
    });
    expect(larkdevRun.status, larkdevRun.stderr).toBe(IDENTITY_DENIED_EXIT_CODE);
    expect(larkdevRun.stdout).toBe('');
    expect(larkdevRun.stderr).toContain('identity_not_published');

    await restartAndPublishNextTurn(harness, 'identity-remove-all', { identityTools: null });
    expect(harness.child.pid).toBe(workerPid);
    expect(harness.child.exitCode).toBeNull();
    expect(binNames()).not.toContain('larkdev');
    const clearedPath = pathSegments();
    expect(clearedPath).not.toContain(binDir);
    const resolved = spawnSync('/bin/sh', ['-c', 'command -v bytedcli'], {
      env: { ...toolEnv(), PATH: clearedPath.join(':') }, encoding: 'utf8', timeout: 20_000,
    });
    expect(resolved.status, resolved.stderr).toBe(0);
    expect(resolved.stdout.trim()).toBe(join(harness.realBin, 'bytedcli'));
  }, 90_000);
});
