import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import ts from 'typescript';
import { larkToolBindingPath } from '../src/core/lark-tool-binding.js';
import { isMessageListenerTaskAnchor } from '../src/core/message-listener-silence.js';
import { describe, expect, it } from 'vitest';
import { createCodexAdapter } from '../src/adapters/cli/codex.js';
import { createTraexAdapter } from '../src/adapters/cli/traex.js';
import { buildWrappedLaunch } from '../src/setup/cli-selection.js';
import {
  GIT_ASKPASS_BASENAME,
  IDENTITY_DENIED_EXIT_CODE,
  bytedcliTurnHome,
  identityShellTransportEnv,
  installIdentityWrapper,
  prepareTriggerUserCliEnv,
  prepareTurnGitConfigEnv,
  publishActiveTurn,
  sessionIdentityBinDir,
  writeSessionIdentity,
} from '../src/core/cli-identity.js';
import { capabilityOn } from '../src/services/trigger-user-auth.js';
import { buildSessionChildEnv } from '../src/core/env-policy.js';
import { isRemoteBackendType } from '../src/core/persistent-backend.js';
import { migrateLegacySandboxFields } from '../src/adapters/cli/fs-policy.js';
import { applyOncallBytedcliTraceBinEnv, applyOncallTraceDirEnv } from '../src/utils/child-env.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { spawnSyncBunTsEvalWithRepoImports } from './helpers/ts-runner.js';

const applySpawnOncallBytedcliTracePath = loadWorkerFunction('applySpawnOncallBytedcliTracePath', {
  applyOncallBytedcliTraceBinEnv,
  delimiter,
  sessionBytedcliTracePath: () => { throw new Error('Capture should be disabled for this fixture'); },
});

// worker.ts is a process entrypoint: execute its actual environment-assembly
// block without starting a worker, rather than recreating that block in a fixture.
const worker = readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8');
const start = worker.indexOf('const identityShellEnv: Record<string, string> = {');
const end = worker.indexOf('const args = cliAdapter.buildArgs({', start);
if (start < 0 || end <= start) throw new Error('Cannot locate worker identity environment assembly');
const assembly = ts.transpileModule(worker.slice(start, end), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;
const assemble = new Function('cfg', 'process', 'sessionIdentityBinDir', 'join', 'GIT_ASKPASS_BASENAME',
  'perBotInjectEnv', 'sandboxRequested', 'effectiveResume',
  'effectiveAdapterSessionId', 'boundLark', 'larkToolBindingPath', 'identityDataDir',
  'identityPolicy', 'identityShellTransportEnv', 'isMessageListenerTaskAnchor', 'capabilityOn', 'applyOncallTraceDirEnv',
  // The extracted assembly's pre-buildArgs re-check reads the spawn-local
  // AtomCode isolation pin (worker.ts `isolatedAtomcodeHome`).
  'isolatedAtomcodeHome',
  // PR #4362 added the sibling Qoder pin (`else if (isolatedQoderHome)`) in the
  // same childEnv block inside this slice; the shell-env scenarios never launch
  // Qoder, so the injected value is inert but the binding must exist.
  'isolatedQoderHome',
  // The slice now also spans the Antigravity terminal launch-prep block
  // (PR #4543), which reads spawn-local transport/cli identity. These shell-env
  // contract scenarios never launch Antigravity; inert values make every
  // Antigravity branch short-circuit before its other free variables.
  'agyTransport', 'effectiveCliId',
  // Doubao ACP transport guard (PR #5578) sits in the same extracted slice.
  // These scenarios never launch Doubao; an inert value skips both transport
  // verify branches before their imported helper is touched.
  'dbTransport',
  // The Herdr resume-target wiring (PR #4287) added an unconditional
  // `let nativeResumeTarget = effectiveCliSessionId;` inside this slice; the
  // spawn-local native id is inert for these shell-env contract scenarios.
  'effectiveCliSessionId',
  // PR #4757's --add-dir wiring hoisted the child-env builder and the legacy
  // sandbox-path migration into the tail of this extracted slice (the
  // `buildArgsBaseEnv` const and the `launchAdditionalDirs` IIFE). The
  // shell-env scenarios run non-scratch with no sandboxPaths, so the IIFE
  // returns right after the migration no-op; bind the two real helpers and
  // the scratch flag the executed path references.
  'buildSessionChildEnv', 'migrateLegacySandboxFields', 'scratchRequested',
  'applySpawnOncallBytedcliTracePath', 'sessionScratchDir', 'willReattachPersistent',
  'isRemoteBackendType', 'effectiveBackendType', 'spawnNetworkShape', 'launchEnv',
  `${assembly}\nreturn identityShellEnv;`);
const identityPolicyForSpawn = loadWorkerFunction<(
  cfg: { triggerUserAuth?: unknown; identityTools?: readonly string[] },
  boundLark: boolean,
) => unknown>('identityPolicyForSpawn', {});

function workerShellEnv(sessionDataDir: string | undefined, enabled = true, tools = ['bytedcli'], boundLark = false, path?: string, sandboxRequested = false, launch: { cliId?: string; wrapperCli?: string; path?: string } = {}): Record<string, string> {
  const cfg = { sessionId: 'botmux-session', chatId: 'oc_chat', larkAppId: 'cli_app', cliId: launch.cliId ?? 'traex', wrapperCli: launch.wrapperCli, oncallTraceDir: launch.oncallTraceDir, triggerUserAuth: { enabled, tools } };
  return assemble(
    cfg,
    { env: { PATH: path, ...(sessionDataDir === undefined ? {} : { SESSION_DATA_DIR: sessionDataDir, BOTMUX_DAEMON_IPC_PORT: '12345' }) } },
    sessionIdentityBinDir, join, GIT_ASKPASS_BASENAME, { PATH: launch.path }, sandboxRequested, false, 'native-session', boundLark, larkToolBindingPath, sessionDataDir,
    identityPolicyForSpawn(cfg, boundLark), identityShellTransportEnv,
    isMessageListenerTaskAnchor, capabilityOn, applyOncallTraceDirEnv,
    // These shell-env contract scenarios never launch AtomCode read isolation;
    // the `isolatedAtomcodeHome && ...` guard short-circuits on undefined.
    undefined,
    // Inert Qoder isolation pin for the PR #4362 branch in the same slice.
    undefined,
    // Inert Antigravity spawn locals (see the Function parameter list).
    undefined, undefined,
    // Inert Doubao transport local (PR #5578).
    undefined,
    // Inert spawn-local native resume id for the PR #4287 slice line.
    undefined,
    // PR #4757 slice-tail bindings (see the Function parameter list).
    buildSessionChildEnv, migrateLegacySandboxFields, false,
    applySpawnOncallBytedcliTracePath, sessionDataDir, false,
    isRemoteBackendType, 'pty', { loopbackShared: true }, { PATH: launch.path },
  );
}

function shellOverrides(args: string[]): Record<string, string> {
  const prefix = 'shell_environment_policy.set.';
  return Object.fromEntries(args.flatMap((arg, index) => {
    if (!arg.startsWith(prefix)) return [];
    expect(args[index - 1]).toBe('-c');
    const separator = arg.indexOf('=');
    return [[arg.slice(prefix.length, separator), JSON.parse(arg.slice(separator + 1))]];
  }));
}

const routingEnv = { BOTMUX_SESSION_ID: 'botmux-session', BOTMUX_CHAT_ID: 'oc_chat', BOTMUX_LARK_APP_ID: 'cli_app', BOTMUX_SESSION_SCOPE: 'chat' };

describe('worker trigger-user shell contract', () => {
  it('passes the assigned Oncall trace path to Codex tools even without trigger-user auth', () => {
    const oncallTraceDir = '/tmp/oncall trace/session';
    const shellSubprocessEnv = workerShellEnv(undefined, false, [], false, undefined, false, { cliId: 'codex', oncallTraceDir });
    const args = createCodexAdapter('/bin/cli').buildArgs({ sessionId: 'native-session', resume: false, shellSubprocessEnv });
    expect(shellOverrides(args).BOTMUX_ONCALL_TRACE_DIR).toBe(oncallTraceDir);
  });
  it('uses the configured per-bot PATH ahead of the daemon PATH', () => {
    const env = workerShellEnv('/tmp/data', false, [], true, '/daemon/bin', false, { path: '/bot/bin:/usr/bin' });
    expect(env.PATH).toBe(env.BOTMUX_IDENTITY_BIN + ':/bot/bin:/usr/bin');
  });
  it.each(['aiden x codex', 'cjadk codex'])('leaves final %s gateway composition unchanged', wrapperCli => {
    const createAdapter = createCodexAdapter;
    const current = workerShellEnv('/tmp/data', false, [], true, '/daemon/bin', false, { cliId: 'codex', wrapperCli });
    const prior = { ...current }; delete prior.PATH;
    const compose = (shellSubprocessEnv: Record<string, string>) => buildWrappedLaunch(wrapperCli,
      createAdapter('/bin/cli').buildArgs({ sessionId: 'native-session', shellSubprocessEnv }), bin => '/bin/' + bin);
    expect(compose(current)).toEqual(compose(prior));
    expect(current).not.toHaveProperty('PATH');
  });
  it('does not change other CLI tool PATH policies', () => {
    expect(workerShellEnv('/tmp/data', false, [], true, '/daemon/bin', false, { cliId: 'codex' })).not.toHaveProperty('PATH');
  });
  it('preserves the sandbox-owned command PATH instead of overriding it with host paths', () => {
    expect(workerShellEnv('/tmp/data', false, [], true, '/usr/bin:/bin', true)).not.toHaveProperty('PATH');
  });
  it('pins the managed wrapper PATH in explicit tool policy after a CLI launcher resets its inherited PATH', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'managed-tool-path-'));
    try {
      const inheritedPath = '/usr/bin:/bin';
      const shellEnv = workerShellEnv(dataDir, false, [], true, inheritedPath);
      const bin = shellEnv.BOTMUX_IDENTITY_BIN;
      // Install a harmless wrapper fixture through the same generated layout.
      const wrapper = installIdentityWrapper(bin, 'bytedcli', '/bin/true')!;
      for (const createAdapter of [createTraexAdapter]) {
        const args = createAdapter('/bin/cli').buildArgs({ sessionId: 'native-session', shellSubprocessEnv: shellEnv });
        const overrides = shellOverrides(args);
        // CLI tool processes may reset PATH and use sh without reading BASH_ENV.
        // Only explicit .set entries cross that boundary reliably.
        const result = spawnSync('/bin/sh', ['-c', 'command -v bytedcli'], {
          env: { PATH: inheritedPath, ...overrides }, encoding: 'utf8', timeout: 5000,
        });
        expect(result.stdout.trim()).toBe(wrapper);
        expect(overrides.PATH.split(':')[0]).toBe(bin);
      }
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });
  it('uses the credential file identity, not the native CLI resume identity', () => {
    const dataDir = '/tmp/data "quoted"';
    expect(workerShellEnv(dataDir)).toEqual({
      ...routingEnv,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_IDENTITY_BIN: sessionIdentityBinDir(dataDir, 'botmux-session'),
      ZDOTDIR: join(sessionIdentityBinDir(dataDir, 'botmux-session'), 'shell'),
      BASH_ENV: join(sessionIdentityBinDir(dataDir, 'botmux-session'), 'shell', 'bash_env.sh'),
      GIT_ASKPASS: join(sessionIdentityBinDir(dataDir, 'botmux-session'), GIT_ASKPASS_BASENAME),
    });
  });

  it('retains routing without identity wrappers when auth is off or has no data root', () => {
    expect(workerShellEnv('/tmp/data', false)).toEqual(routingEnv);
    expect(workerShellEnv(undefined)).toEqual(routingEnv);
  });

  it.each([false, true])('forwards a bound lark entry with trigger-user auth enabled=%s', (enabled) => {
    const dataDir = '/tmp/data "quoted"';
    const bin = sessionIdentityBinDir(dataDir, 'botmux-session');
    expect(workerShellEnv(dataDir, enabled, ['lark-cli'], true)).toEqual({
      ...routingEnv,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_IDENTITY_BIN: bin,
      ZDOTDIR: join(bin, 'shell'),
      BASH_ENV: join(bin, 'shell', 'bash_env.sh'),
      BOTMUX_LARK_TOOL_BINDING: larkToolBindingPath(dataDir, 'botmux-session'),
      BOTMUX_DAEMON_IPC_PORT: '12345',
    });
  });

  it('does not request git askpass for lark-only authentication', () => {
    expect(workerShellEnv('/tmp/data', true, ['lark-cli'])).not.toHaveProperty('GIT_ASKPASS');
  });
});

describe('wrapper rendering model (review gate: no resolver argv on legacy paths)', () => {
  function install(model: 'single' | 'proven', execution?: { appId: string; ipcPort?: number }): { outer: string; identity: string } {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-wrapper-model-'));
    const realTool = join(dataDir, 'bytedcli');
    writeFileSync(realTool, '#!/bin/sh\nprintf ok\n', { mode: 0o755 });
    const shellEnv: Record<string, string> = { PATH: dataDir };
    const log = () => {};
    prepareTriggerUserCliEnv(
      shellEnv, dataDir, 'gate-session',
      { enabled: true, tools: ['bytedcli'] } as any, log, model, execution,
    );
    const binDir = shellEnv.BOTMUX_IDENTITY_BIN!;
    // The governed `bytedcli` entry is the invocation-audit supervisor; the
    // identity renderer is layered behind it as `.bytedcli-identity`.
    return {
      outer: readFileSync(join(binDir, 'bytedcli'), 'utf8'),
      identity: readFileSync(join(binDir, '.bytedcli-identity'), 'utf8'),
    };
  }

  it('renders NO cli-identity-runner argv and NO --ipc-port for the single model', () => {
    const { outer, identity } = install('single');
    // The identity model contract lives in the inner identity wrapper.
    expect(identity).not.toContain('cli-identity-runner');
    expect(identity).not.toContain('--ipc-port');
    // It uses the legacy single-file source block instead.
    expect(identity).toContain('.data"');
    // The outer entry is the audit supervisor chaining that inner wrapper.
    expect(outer).toContain('bytedcli-audit-runner');
    expect(outer).toContain('.bytedcli-identity');
  });

  it('renders the runner argv and eval block for the proven model', () => {
    const { outer, identity } = install('proven', { appId: 'cli_app', ipcPort: 12345 });
    expect(identity).toContain('cli-identity-runner');
    expect(identity).toContain('--ipc-port');
    expect(identity).toContain('12345');
    expect(identity).toContain('eval "$__botmux_cred_body"');
    // Proven wrapper must never name a turns/ path or source a disk file.
    expect(identity).not.toContain('turns/');
    expect(identity).not.toContain('. "$__botmux_cred"');
    // The audit supervisor sits in front of the proven identity wrapper.
    expect(outer).toContain('bytedcli-audit-runner');
    expect(outer).toContain('.bytedcli-identity');
  });
});

describe.each([
  ['traex', createTraexAdapter],
  ['codex', createCodexAdapter],
] as const)('%s explicit identity environment', (_name, createAdapter) => {
  it('emits each routing override once and skips undefined config values', () => {
    const args = createAdapter('/bin/cli').buildArgs({
      sessionId: 'native-session',
      shellSubprocessEnv: { ...routingEnv, UNSET: undefined } as unknown as Record<string, string>,
    });
    expect(args.filter(arg => arg.startsWith('shell_environment_policy.set.BOTMUX_SESSION_ID='))).toHaveLength(1);
    expect(shellOverrides(args)).toMatchObject(routingEnv);
    expect(shellOverrides(args)).not.toHaveProperty('UNSET');
  });

  it('forwards the bound lark entry to shell commands without legacy authentication', () => {
    const shellEnv = workerShellEnv('/tmp/bound-lark', false, [], true);
    const args = createAdapter('/bin/cli').buildArgs({
      sessionId: 'native-session', shellSubprocessEnv: shellEnv,
    });
    expect(shellOverrides(args)).toEqual(shellEnv);
    expect(args.filter(arg => arg.startsWith('shell_environment_policy.set.BOTMUX_LARK_TOOL_BINDING='))).toHaveLength(1);
  });

  it.each([false, true])('runs the real wrapper without inherited identity variables, resume=%s', (resume) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-shell-env-'));
    try {
      const shellEnv = workerShellEnv(dataDir);
      const realTool = join(dataDir, 'real-tool');
      writeFileSync(
        realTool,
        '#!/bin/sh\nprintf "%s|%s|%s|%s|%s" "$BYTECLOUD_CLI_API_JWT_TOKEN_CN" "$BYTECLOUD_CLI_API_JWT_TOKEN_I18N_BD" "$HOME" "$BYTEDCLI_USER_CLOUD_JWT" "$BYTECLOUD_AUTH_ACCESS_KEY_ID"\n',
        { mode: 0o755 },
      );
      const wrapper = installIdentityWrapper(shellEnv.BOTMUX_IDENTITY_BIN, 'bytedcli', realTool, 'single')!;
      const args = createAdapter('/bin/cli').buildArgs({
        sessionId: 'native-session',
        resume,
        resumeSessionId: resume ? 'native-session' : undefined,
        shellSubprocessEnv: shellEnv,
      });
      // Model a shell receiving ONLY the adapter's explicit .set entries. This
      // tests our contract, not any particular TRAE version's inheritance policy.
      const toolEnv = {
        PATH: '/usr/bin:/bin',
        HOME: '/machine/home',
        BYTEDCLI_USER_CLOUD_JWT: 'stale-private-value',
        BYTECLOUD_AUTH_ACCESS_KEY_ID: 'machine-ak',
        ...shellOverrides(args),
      };
      expect(shellOverrides(args)).not.toHaveProperty('BYTEDCLI_USER_CLOUD_JWT');
      const run = (env: Record<string, string> = toolEnv) => spawnSync('/bin/sh', [wrapper, 'x'], {
        env, encoding: 'utf8', timeout: 5_000,
      });
      const publish = (token: string, turnId: string) => {
        writeSessionIdentity(dataDir, 'botmux-session', {
          tool: 'bytedcli', cloudJwts: { cn: `${token}-cn`, 'i18n-bd': `${token}-bd` }, turnId,
        });
        publishActiveTurn(dataDir, 'botmux-session', turnId);
      };
      publish('test-alice', 'turn-a');
      let first = run();
      expect(first.status).toBe(0);
      let [cnJwt, bdJwt, isolatedHome, legacyJwt, machineAk] = first.stdout.split('|');
      expect(cnJwt).toBe('test-alice-cn');
      expect(bdJwt).toBe('test-alice-bd');
      expect(isolatedHome).toBe(bytedcliTurnHome(dataDir, 'botmux-session', {}));
      expect(legacyJwt).toBe('');
      expect(machineAk).toBe('');
      publish('test-bob', 'turn-b');
      first = run();
      [cnJwt, bdJwt, isolatedHome, legacyJwt, machineAk] = first.stdout.split('|');
      expect(first.status).toBe(0);
      expect(cnJwt).toBe('test-bob-cn');
      expect(bdJwt).toBe('test-bob-bd');
      expect(isolatedHome).toBe(bytedcliTurnHome(dataDir, 'botmux-session', {}));
      expect(legacyJwt).toBe('');
      expect(machineAk).toBe('');

      for (const key of ['BOTMUX_SESSION_ID', 'SESSION_DATA_DIR']) {
        const missing: Record<string, string> = { ...toolEnv };
        delete missing[key];
        expect(run(missing)).toMatchObject({ status: IDENTITY_DENIED_EXIT_CODE, stdout: '' });
      }
      publishActiveTurn(dataDir, 'botmux-session', 'turn-a');
      // Single-snapshot model: B's publication overwrote the only file (stamped
      // turn-b), so pointing the marker back at turn-a is a mismatch and denies.
      // Per-turn tail access across overwrite is the proven model's contract.
      expect(run()).toMatchObject({ status: IDENTITY_DENIED_EXIT_CODE, stdout: '' });
      publishActiveTurn(dataDir, 'botmux-session', 'turn-unprepared');
      expect(run()).toMatchObject({ status: IDENTITY_DENIED_EXIT_CODE, stdout: '' });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});


function makePolicyRealBin(root: string): string {
  const realBin = join(root, 'real-bin');
  mkdirSync(realBin, { recursive: true });
  for (const tool of ['bytedcli', 'lark-cli', 'larkdev', 'codebase', 'bitscli', 'git']) {
    writeFileSync(join(realBin, tool), '#!/bin/sh\nprintf "ARGS=%s\\n" "$*"\n', { mode: 0o755 });
  }
  return realBin;
}

describe('identityPolicyForSpawn wrapper transport merge (N3)', () => {
  it('keeps explicit capabilities, git attribution, credential source and broker policy when adding fixed-user tools', () => {
    const base = {
      enabled: true,
      tools: ['lark-cli'],
      capabilities: ['lark-user'],
      gitCommitIdentity: true,
      gitHost: 'code.example.com',
      gitTokenExchangeUrl: 'https://exchange.example.com/token',
      credentialSource: 'local',
      bytecloudExecution: 'read-machine-write-actor',
      bytedcliOperationPolicy: { operations: { read: 'allow' } },
      legacyFallback: 'bot-identity',
    } as const;
    const merged = identityPolicyForSpawn(
      { triggerUserAuth: base as any, identityTools: ['bytedcli'] },
      false,
    ) as Record<string, any>;
    expect(merged).toEqual({
      ...base,
      enabled: true,
      tools: ['lark-cli', 'bytedcli'],
      capabilities: ['lark-user', 'bytecloud', 'meego'],
    });
    expect(merged.gitHost).toBe('code.example.com');
    expect(merged.gitCommitIdentity).toBe(true);
    expect(merged.gitTokenExchangeUrl).toBe('https://exchange.example.com/token');
    expect(merged.credentialSource).toBe('local');
    expect(merged.bytecloudExecution).toBe('read-machine-write-actor');
    expect(merged.bytedcliOperationPolicy).toEqual({ operations: { read: 'allow' } });
  });

  it('derives a clean enabled policy from extra tools without reviving dormant disabled fields', () => {
    const merged = identityPolicyForSpawn(
      {
        triggerUserAuth: {
          enabled: false,
          tools: ['bytedcli'],
          capabilities: ['bytecloud', 'meego'],
          gitCommitIdentity: true,
          gitHost: 'code.example.com',
          gitTokenExchangeUrl: 'https://exchange.example.com/token',
          bytecloudExecution: 'read-machine-write-actor',
          credentialSource: 'platform',
          legacyFallback: 'none',
        } as any,
        identityTools: ['larkdev'],
      },
      false,
    ) as Record<string, any>;
    expect(merged).toEqual({
      enabled: true,
      tools: ['larkdev'],
      capabilities: ['bytecloud'],
      credentialSource: 'platform',
      legacyFallback: 'none',
    });
    expect(merged).not.toHaveProperty('gitHost');
    expect(merged).not.toHaveProperty('gitCommitIdentity');
    expect(merged).not.toHaveProperty('gitTokenExchangeUrl');
    expect(merged).not.toHaveProperty('bytecloudExecution');
    expect(merged).not.toHaveProperty('bytedcliOperationPolicy');
  });

  it('filters lark-cli from both the base policy and fixed-user extras when the managed app binding owns it', () => {
    const merged = identityPolicyForSpawn(
      {
        triggerUserAuth: { enabled: true, tools: ['lark-cli', 'bytedcli'] },
        identityTools: ['lark-cli', 'larkdev'],
      },
      true,
    ) as Record<string, any>;
    expect(merged).toMatchObject({
      enabled: true,
      tools: ['bytedcli', 'larkdev'],
      capabilities: ['bytecloud', 'meego'],
    });
    expect(merged.tools).not.toContain('lark-cli');

    const onlyBoundLark = identityPolicyForSpawn(
      {
        triggerUserAuth: { enabled: true, tools: ['lark-cli'] },
        identityTools: ['lark-cli'],
      },
      true,
    ) as Record<string, any>;
    expect(onlyBoundLark).toMatchObject({ enabled: true, tools: [] });
  });
});

describe('real wrapper installation for partial capabilities and fixed-user extras (N3)', () => {
  it('Meego-only governs Meego while ByteCloud stays native', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-policy-meego-'));
    try {
      const realBin = makePolicyRealBin(root);
      const dataDir = join(root, 'data');
      const home = join(root, 'home');
      mkdirSync(home, { recursive: true });
      const env: Record<string, string> = { HOME: home, PATH: `${realBin}:/usr/bin:/bin` };
      prepareTriggerUserCliEnv(
        env, dataDir, 'sess-meego',
        { enabled: true, tools: ['bytedcli'], capabilities: ['meego'] } as any,
        () => {}, 'single',
      );
      const binDir = sessionIdentityBinDir(dataDir, 'sess-meego');
      const names = readdirSync(binDir);
      expect(names).toEqual(expect.arrayContaining(['bytedcli', '.bytedcli-identity']));
      for (const absent of ['lark-cli', 'larkdev', 'codebase', 'bitscli', 'bits-cli', 'git', 'botmux-git-askpass', 'botmux-webhook-git-credential']) {
        expect(names).not.toContain(absent);
      }
      expect(env.GIT_ASKPASS).toBeUndefined();

      const wrapper = join(binDir, 'bytedcli');
      const nativeRun = spawnSync(wrapper, ['cloud', 'whoami'], { env, encoding: 'utf8', timeout: 15_000 });
      expect(nativeRun.status, nativeRun.stderr).toBe(0);
      expect(nativeRun.stdout).toContain('ARGS=cloud whoami');
      const governedRun = spawnSync(wrapper, ['meego', 'config'], { env, encoding: 'utf8', timeout: 15_000 });
      expect(governedRun.status).toBe(IDENTITY_DENIED_EXIT_CODE);
      expect(governedRun.stdout).toBe('');
      expect(governedRun.stderr).toContain('identity_not_published');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('ByteCloud-only governs ByteCloud and installs companions/askpass while Meego stays native', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-policy-bytecloud-'));
    try {
      const realBin = makePolicyRealBin(root);
      const dataDir = join(root, 'data');
      const home = join(root, 'home');
      mkdirSync(home, { recursive: true });
      const env: Record<string, string> = { HOME: home, PATH: `${realBin}:/usr/bin:/bin` };
      prepareTriggerUserCliEnv(
        env, dataDir, 'sess-bytecloud',
        { enabled: true, tools: ['bytedcli'], capabilities: ['bytecloud'] } as any,
        () => {}, 'single',
      );
      const binDir = sessionIdentityBinDir(dataDir, 'sess-bytecloud');
      const names = readdirSync(binDir);
      expect(names).toEqual(expect.arrayContaining([
        'bytedcli', '.bytedcli-identity', 'codebase', 'bitscli', 'bits-cli', GIT_ASKPASS_BASENAME,
      ]));
      for (const absent of ['lark-cli', 'larkdev', 'git', 'botmux-webhook-git-credential']) {
        expect(names).not.toContain(absent);
      }
      expect(env.GIT_ASKPASS).toBe(join(binDir, GIT_ASKPASS_BASENAME));

      const wrapper = join(binDir, 'bytedcli');
      const nativeRun = spawnSync(wrapper, ['meego', 'config'], { env, encoding: 'utf8', timeout: 15_000 });
      expect(nativeRun.status, nativeRun.stderr).toBe(0);
      expect(nativeRun.stdout).toContain('ARGS=meego config');
      const governedRun = spawnSync(wrapper, ['cloud', 'whoami'], { env, encoding: 'utf8', timeout: 15_000 });
      expect(governedRun.status).toBe(IDENTITY_DENIED_EXIT_CODE);
      expect(governedRun.stdout).toBe('');
      expect(governedRun.stderr).toContain('identity_not_published');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('governs both ByteCloud and Meego when both capabilities are enabled', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-policy-both-'));
    try {
      const realBin = makePolicyRealBin(root);
      const dataDir = join(root, 'data');
      const home = join(root, 'home');
      mkdirSync(home, { recursive: true });
      const env: Record<string, string> = { HOME: home, PATH: `${realBin}:/usr/bin:/bin` };
      prepareTriggerUserCliEnv(
        env, dataDir, 'sess-both',
        { enabled: true, tools: ['bytedcli'], capabilities: ['bytecloud', 'meego'] } as any,
        () => {}, 'single',
      );
      const wrapper = join(sessionIdentityBinDir(dataDir, 'sess-both'), 'bytedcli');
      for (const args of [['cloud', 'whoami'], ['meego', 'config']]) {
        const result = spawnSync(wrapper, args, { env, encoding: 'utf8', timeout: 15_000 });
        expect(result.status, result.stderr).toBe(IDENTITY_DENIED_EXIT_CODE);
        expect(result.stdout).toBe('');
        expect(result.stderr).toContain('identity_not_published');
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('fixed-user bytedcli extras keep git attribution, SSH rewrite and exchange URL from the base policy', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-policy-fixed-git-'));
    try {
      const realBin = makePolicyRealBin(root);
      const dataDir = join(root, 'data');
      const home = join(root, 'home');
      mkdirSync(home, { recursive: true });
      const env: Record<string, string> = { HOME: home, PATH: `${realBin}:/usr/bin:/bin` };
      const merged = identityPolicyForSpawn(
        {
          triggerUserAuth: {
            enabled: true,
            tools: ['lark-cli'],
            capabilities: ['lark-user'],
            gitCommitIdentity: true,
            gitHost: 'code.example.com',
            gitTokenExchangeUrl: 'https://exchange.example.com/token',
          },
          identityTools: ['bytedcli'],
        },
        false,
      ) as any;
      const pairs = prepareTurnGitConfigEnv(env, dataDir, 'sess-fixed', merged, () => {}, 'single');
      const binDir = sessionIdentityBinDir(dataDir, 'sess-fixed');
      const askpass = join(binDir, GIT_ASKPASS_BASENAME);
      expect(readdirSync(binDir)).toEqual(expect.arrayContaining([
        'git', 'botmux-webhook-git-credential', 'lark-cli', 'bytedcli', '.bytedcli-identity',
        'codebase', 'bitscli', 'bits-cli', GIT_ASKPASS_BASENAME,
      ]));
      expect(readdirSync(binDir)).not.toContain('larkdev');
      expect(readFileSync(askpass, 'utf8')).toContain('https://exchange.example.com/token');
      expect(pairs).toEqual([
        [`credential.https://code.example.com.helper`, `!f() { "${askpass}" "$@"; }; f`],
        ['url.https://code.example.com/.insteadOf', 'ssh://git@code.example.com/'],
        ['url.https://code.example.com/.insteadOf', 'git@code.example.com:'],
      ]);
      expect(env.GIT_ASKPASS).toBe(askpass);
      expect(env.GIT_CONFIG_COUNT).toBe('3');
      expect(env.GIT_CONFIG_KEY_0).toBe('credential.https://code.example.com.helper');
      expect(env.GIT_CONFIG_VALUE_0).toBe(`!f() { "${askpass}" "$@"; }; f`);
      expect(env.GIT_CONFIG_KEY_1).toBe('url.https://code.example.com/.insteadOf');
      expect(env.GIT_CONFIG_VALUE_1).toBe('ssh://git@code.example.com/');
      expect(env.GIT_CONFIG_KEY_2).toBe('url.https://code.example.com/.insteadOf');
      expect(env.GIT_CONFIG_VALUE_2).toBe('git@code.example.com:');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('strict ByteCloud broker keeps the export fence and denies git askpass credentials', () => {
    const result = spawnSyncBunTsEvalWithRepoImports(`
      import { mkdtempSync, rmSync } from 'node:fs';
      import { tmpdir } from 'node:os';
      import { join } from 'node:path';
      import { spawnSync } from 'node:child_process';
      import { prepareTurnGitConfigEnv, sessionIdentityBinDir } from './src/core/cli-identity.ts';
      import { bytecloudExportBlocked } from './src/core/bytedcli-strict-session.ts';
      const root = mkdtempSync(join(tmpdir(), 'policy-strict-'));
      try {
        const env = { ...process.env, HOME: root, PATH: '/usr/bin:/bin' };
        const policy = {
          enabled: true,
          tools: ['bytedcli'],
          capabilities: ['bytecloud'],
          bytecloudExecution: 'read-machine-write-actor',
          credentialSource: 'local',
        };
        if (!bytecloudExportBlocked(root, 'sess-strict', policy)) throw new Error('strict fence missing');
        const pairs = prepareTurnGitConfigEnv(
          env, root, 'sess-strict', policy, () => {}, 'proven',
          { appId: 'cli_app', ipcPort: 12345 }, { loopbackShared: true },
        );
        const binDir = sessionIdentityBinDir(root, 'sess-strict');
        const denied = join(binDir, 'botmux-git-askpass');
        const expected = [['credential.helper', ''], ['core.askPass', denied]];
        if (JSON.stringify(pairs) !== JSON.stringify(expected)) throw new Error('pairs=' + JSON.stringify(pairs));
        if (env.GIT_ASKPASS !== denied) throw new Error('GIT_ASKPASS=' + env.GIT_ASKPASS);
        if (env.GIT_TERMINAL_PROMPT !== '0') throw new Error('GIT_TERMINAL_PROMPT=' + env.GIT_TERMINAL_PROMPT);
        if (env.GIT_CONFIG_COUNT !== '2') throw new Error('GIT_CONFIG_COUNT=' + env.GIT_CONFIG_COUNT);
        if (env.GIT_CONFIG_KEY_0 !== 'credential.helper' || env.GIT_CONFIG_VALUE_0 !== '') throw new Error('helper override');
        if (env.GIT_CONFIG_KEY_1 !== 'core.askPass' || env.GIT_CONFIG_VALUE_1 !== denied) throw new Error('askpass override');
        const askpass = spawnSync(denied, [], { env, encoding: 'utf8' });
        if (askpass.status !== 77 || askpass.stdout !== '' || !askpass.stderr.includes('git_remote_unavailable_in_mixed_mode')) {
          throw new Error('askpass=' + askpass.status + ':' + askpass.stderr);
        }
        if (!bytecloudExportBlocked(root, 'sess-strict')) throw new Error('strict fence not persisted');
        process.stdout.write('strict-ok');
      } finally { rmSync(root, { recursive: true, force: true }); }
    `, { cwd: process.cwd(), encoding: 'utf8', timeout: 15_000 });
    expect(result.status, String(result.stderr)).toBe(0);
    expect(result.stdout).toBe('strict-ok');
  });
});
