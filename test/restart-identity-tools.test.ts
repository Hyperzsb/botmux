import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  adoptParkedIdentityToolsPatch,
  identityToolsForBot,
  latestIdentityToolsForRespawn,
  requestSessionRestart,
  __testOnly_resetRestartCoordinator,
} from '../src/core/worker-pool.js';
import * as botRegistry from '../src/bot-registry.js';
import type { DaemonSession } from '../src/core/types.js';

const FIXED_USER = { larkAppId: 'cli_test', openId: 'ou_fixed', unionId: 'on_fixed' };

function makeSession(session: Record<string, unknown> = { sessionId: 'identity-tools-session' }): DaemonSession {
  return { larkAppId: 'cli_test', session } as unknown as DaemonSession;
}

describe('identityToolsForBot (N10 wrapper transport scope)', () => {
  it('derives the transport scope from a fixed toolIdentity assignment', () => {
    expect(identityToolsForBot(makeSession(), {
      toolIdentity: { user: FIXED_USER, tools: ['bytedcli'], credentialSource: 'auto' },
    })).toEqual(['bytedcli']);
  });

  it('unions per-turn trigger tools with fixed-user tools', () => {
    expect(identityToolsForBot(makeSession(), {
      triggerUserAuth: { enabled: true, tools: ['lark-cli'] },
      toolIdentity: { user: FIXED_USER, tools: ['bytedcli'], credentialSource: 'auto' },
    })).toEqual(['lark-cli', 'bytedcli']);
  });

  it('installs every wrapper when the fixed assignment is configured-but-invalid', () => {
    expect(identityToolsForBot(makeSession(), { toolIdentityInvalid: 'foreign_app' }))
      .toEqual(['lark-cli', 'bytedcli', 'larkdev']);
  });

  it('forces all managed tools for a non-independent internal task worker', () => {
    expect(identityToolsForBot(makeSession({ sessionId: 'internal-worker', internalTask: {} }), {
      triggerUserAuth: { enabled: false, tools: [] },
    })).toEqual(['lark-cli', 'bytedcli', 'larkdev']);
  });

  it('keeps the bot scope for an independent internal task worker', () => {
    expect(identityToolsForBot(
      makeSession({ sessionId: 'independent-worker', internalTask: { authorityMode: 'independent' } }),
      { toolIdentity: { user: FIXED_USER, tools: ['larkdev'], credentialSource: 'auto' } },
    )).toEqual(['larkdev']);
  });
});

describe('latestIdentityToolsForRespawn (daemon-side carrier)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns the fixed tools array when the bot resolves', () => {
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: {
        larkAppId: 'cli_test',
        toolIdentity: { user: FIXED_USER, tools: ['bytedcli'], credentialSource: 'auto' },
      },
    } as any);
    expect(latestIdentityToolsForRespawn(makeSession())).toEqual(['bytedcli']);
  });

  it('returns null when no wrapper tool is configured (explicit clear)', () => {
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: { larkAppId: 'cli_test', triggerUserAuth: { enabled: false, tools: [] } },
    } as any);
    expect(latestIdentityToolsForRespawn(makeSession())).toBeNull();
  });

  it('returns undefined when the bot lookup throws (keep the worker snapshot)', () => {
    vi.spyOn(botRegistry, 'getBot').mockImplementation(() => {
      throw new Error('bot_not_found');
    });
    expect(latestIdentityToolsForRespawn(makeSession())).toBeUndefined();
  });

  it('returns the forced scope for a non-independent internal task worker', () => {
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: { larkAppId: 'cli_test' },
    } as any);
    expect(latestIdentityToolsForRespawn(makeSession({ sessionId: 'internal-carrier', internalTask: {} })))
      .toEqual(['lark-cli', 'bytedcli', 'larkdev']);
  });

  it('returns null for an independent internal task worker without configured tools', () => {
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: { larkAppId: 'cli_test' },
    } as any);
    expect(latestIdentityToolsForRespawn(
      makeSession({ sessionId: 'independent-carrier', internalTask: { authorityMode: 'independent' } }),
    )).toBeNull();
  });
});

describe('adoptParkedIdentityToolsPatch (parked handoff mirror)', () => {
  it('replaces the init snapshot with the carried tools', () => {
    const ds = makeSession() as any;
    ds.initConfig = { workingDir: '/tmp', identityTools: ['lark-cli'] };
    adoptParkedIdentityToolsPatch(ds, ['bytedcli']);
    expect(ds.initConfig.identityTools).toEqual(['bytedcli']);
  });

  it('clears the init snapshot on null or an empty list', () => {
    const ds = makeSession() as any;
    ds.initConfig = { workingDir: '/tmp', identityTools: ['bytedcli'] };
    adoptParkedIdentityToolsPatch(ds, null);
    expect(ds.initConfig.identityTools).toBeUndefined();

    ds.initConfig.identityTools = ['lark-cli'];
    adoptParkedIdentityToolsPatch(ds, []);
    expect(ds.initConfig.identityTools).toBeUndefined();
  });

  it('keeps the snapshot when the carrier is undefined or no initConfig exists', () => {
    const ds = makeSession() as any;
    ds.initConfig = { workingDir: '/tmp', identityTools: ['larkdev'] };
    adoptParkedIdentityToolsPatch(ds, undefined);
    expect(ds.initConfig.identityTools).toEqual(['larkdev']);

    const noInit = makeSession() as any;
    expect(() => adoptParkedIdentityToolsPatch(noInit, ['bytedcli'])).not.toThrow();
    expect(noInit.initConfig).toBeUndefined();
  });
});

describe('requestSessionRestart live-worker branch carries identityTools', () => {
  afterEach(() => {
    __testOnly_resetRestartCoordinator();
    vi.restoreAllMocks();
  });

  it.each([
    ['fixed bytedcli', { larkAppId: 'cli_test', toolIdentity: { user: FIXED_USER, tools: ['bytedcli'], credentialSource: 'auto' } }, {}, ['bytedcli']],
    ['no tools', { larkAppId: 'cli_test', triggerUserAuth: { enabled: false, tools: [] } }, {}, null],
    ['replaced with larkdev', { larkAppId: 'cli_test', toolIdentity: { user: FIXED_USER, tools: ['larkdev'], credentialSource: 'auto' } }, {}, ['larkdev']],
    ['forced internal task scope', { larkAppId: 'cli_test' }, { internalTask: {} }, ['lark-cli', 'bytedcli', 'larkdev']],
  ] as const)('bot config (%s) → restart IPC identityTools %j', (_name, botConfig, sessionExtra, expected) => {
    __testOnly_resetRestartCoordinator();
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({ config: botConfig } as any);
    const send = vi.fn();
    const ds = {
      larkAppId: 'cli_test',
      session: { sessionId: `idt-${_name.replace(/\s+/g, '-')}`, ...sessionExtra },
      worker: { killed: false, send },
    };
    const request = requestSessionRestart(ds as unknown as DaemonSession, {
      source: 'slash',
      notify: vi.fn(async () => {}),
    } as any);
    expect(request).toBeDefined();
    expect(send).toHaveBeenCalledTimes(1);
    const msg = send.mock.calls[0][0];
    expect(msg).toMatchObject({ type: 'restart', attemptId: request!.attemptId });
    if (expected === null) {
      expect(msg.identityTools).toBeNull();
    } else {
      expect(msg.identityTools).toEqual(expected);
    }
  });

  it('keeps the worker snapshot (undefined) when the bot lookup throws', () => {
    __testOnly_resetRestartCoordinator();
    vi.spyOn(botRegistry, 'getBot').mockImplementation(() => {
      throw new Error('bot_not_found');
    });
    const send = vi.fn();
    const ds = {
      larkAppId: 'cli_test',
      session: { sessionId: 'idt-lookup-failed' },
      worker: { killed: false, send },
    };
    const request = requestSessionRestart(ds as unknown as DaemonSession, {
      source: 'slash',
      notify: vi.fn(async () => {}),
    } as any);
    expect(request).toBeDefined();
    expect(send).toHaveBeenCalledTimes(1);
    const msg = send.mock.calls[0][0];
    expect(msg).toMatchObject({ type: 'restart', attemptId: request!.attemptId });
    expect(msg.identityTools).toBeUndefined();
  });
});
