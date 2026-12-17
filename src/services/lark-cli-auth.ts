/**
 * Per-person `lark-cli` application + user authorization.
 *
 * `lark-cli` has two independent identities that must both follow the message
 * sender:
 *
 *   1. the OAuth application (app id + secret) that issues a device code;
 *   2. the human who approves that device code.
 *
 * A private HOME only isolates (2). Copying one machine/operator application
 * into every private HOME still makes every sender authorize through the same
 * app, and people outside that app's availability scope see
 * "you do not have permission to use this app". Worse, the link visibly carries
 * another person's application identity.
 *
 * The minimal fix keeps the original per-sender HOME contract and runs
 * `config init` inside that HOME. Its browser page lets the sender select an
 * application they already created or create one when needed; Botmux must not
 * force a new application. Only after that per-person selection exists do we
 * start `auth login` in the same HOME. Nothing is copied from the daemon
 * operator, a shared bootstrap app, or the receiving Bot's app. A small marker
 * distinguishes an app selected in-place from an old HOME seeded from shared
 * machine material; an unmarked HOME is cleared before setup so shared app
 * credentials can never be accepted as personal state.
 *
 * The resulting layout is:
 *
 *   ~/.botmux/data/lark-cli-home/<sender-open-id>/.lark-cli/config.json
 *   ~/.botmux/data/lark-cli-home/<sender-open-id>/.local/share/lark-cli/...
 *
 * (`Library/Application Support/lark-cli` is also recognized on macOS.)
 *
 * ## Revocation epoch
 *
 * Revoking bumps a per-person epoch before deleting the HOME. A HOME is only
 * usable when its `.botmux-auth-epoch` stamp matches the current epoch; an
 * in-flight setup or login that finishes after the bump must not publish
 * state. A missing stamp is valid only at epoch 0, so upgrading does not force
 * every existing login to scan again.
 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import xtermHeadless from '@xterm/headless';
import { sessionTempDir } from '../core/session-temp.js';
import type { Brand } from '../im/lark/lark-hosts.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { scrubCliIdentityEnv, scrubSessionTurnMarkerEnv } from '../utils/child-env.js';
import { logger } from '../utils/logger.js';
import { isUsableOpenId } from '../utils/user-token.js';
import { cliAuthEpochAllows, readCliAuthEpoch, stampCliAuthEpoch } from './cli-auth-epoch.js';

const { Terminal } = xtermHeadless;

/** Root under which every sender owns a complete lark-cli installation.
 *  Overridable for tests so a run never touches the real data dir. */
const LARK_CLI_HOME_ROOT_DEFAULT = join(
  homedir(), '.botmux', 'data', 'lark-cli-home',
);
let larkCliHomeRootOverride: string | null = null;

/** @internal test-only */
export function __setLarkCliHomeRootForTest(root: string | null): void {
  larkCliHomeRootOverride = root;
}

/** Device-code challenges live about 10 minutes (lark-cli `expires_in: 600`).
 *  Expire ours a little sooner so a resume token we hand back is not refused the
 *  instant it is used. */
const CHALLENGE_TTL_MS = 9 * 60_000;

/** How long to wait on a lark-cli invocation. The device-code calls are
 *  network-bound; generous enough for a slow network, short enough that a wedged
 *  CLI cannot hold a turn open. */
const LARK_CLI_TIMEOUT_MS = 30_000;
/** Failed automatic polls must not stall every incoming turn during an outage. */
const AUTO_POLL_COOLDOWN_MS = 60_000;
/** `config init` waits for a person to select or create an app in the browser. */
const APP_SETUP_TIMEOUT_MS = 10 * 60_000;
/** It should print the setup link promptly; otherwise the process is wedged. */
const APP_SETUP_URL_TIMEOUT_MS = 30_000;
const MAX_SETUP_OUTPUT_CHARS = 64 * 1024;
const SETUP_DIAGNOSTIC_TAIL_CHARS = 2 * 1024;

/**
 * Baseline scopes used by trigger-user lark-cli calls. This is lark-cli's own
 * issuer app, not the bot app: the bot-OAuth DEFAULT_SCOPES no longer bundles
 * the user-identity `im:resource` (it needs enterprise-admin approval there,
 * see lark-scope-catalog.ts ON_DEMAND_USER_SCOPES), but this list keeps it so a
 * switch of issuer does not narrow what already works.
 */
export const LARK_CLI_DEVICE_SCOPES = [
  'offline_access',
  'docx:document:readonly',
  'docs:document.content:read',
  'drive:drive.metadata:readonly',
  'drive:drive.search:readonly',
  'wiki:wiki:readonly',
  'sheets:spreadsheet:read',
  'sheets:spreadsheet.meta:read',
  'im:message:readonly',
  'im:resource',
];

export function larkCliLoginScopes(extraScopes: readonly string[] = []): string[] {
  return [...new Set([...LARK_CLI_DEVICE_SCOPES, ...extraScopes])];
}

/**
 * This person's private lark-cli HOME.
 *
 * Keyed by open_id so two people on one bot never share auth state. The id is
 * concatenated into a filesystem path, so a non-open-id (a `../`-shaped value)
 * must not redirect it at another directory.
 */
export function larkCliHomeFor(openId: string): string {
  if (!isUsableOpenId(openId)) {
    throw new Error(`[lark-cli-auth] unusable open_id: ${JSON.stringify(openId)}`);
  }
  return join(larkCliHomeRootOverride ?? LARK_CLI_HOME_ROOT_DEFAULT, openId);
}

/** Local inventory only: a HOME is a candidate, not proof of authorization. */
export function listLarkCliAuthOpenIds(): string[] {
  try {
    return readdirSync(larkCliHomeRootOverride ?? LARK_CLI_HOME_ROOT_DEFAULT, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && isUsableOpenId(entry.name) && entry.name.startsWith('ou_'))
      .map(entry => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function larkCliConfigPath(home: string): string {
  return join(home, '.lark-cli', 'config.json');
}

function larkCliDataDirs(home: string): string[] {
  return [
    join(home, '.local', 'share', 'lark-cli'),
    join(home, 'Library', 'Application Support', 'lark-cli'),
  ];
}

function configuredAppId(home: string): string | null {
  try {
    const cfg = JSON.parse(readFileSync(larkCliConfigPath(home), 'utf8')) as
      { apps?: Array<{ appId?: unknown }> };
    const app = cfg.apps?.find(entry =>
      typeof entry.appId === 'string' && /^cli_[A-Za-z0-9_]+$/.test(entry.appId));
    return typeof app?.appId === 'string' ? app.appId : null;
  } catch {
    return null;
  }
}

function personalAppMarkerPath(home: string): string {
  return join(home, '.botmux-personal-app');
}

function markPersonalApp(openId: string, home: string): boolean {
  if (!configuredAppId(home)) return false;
  try {
    atomicWriteFileSync(personalAppMarkerPath(home), 'v1\n', { mode: 0o600 });
    stampCliAuthEpoch(openId, home);
    return true;
  } catch (error) {
    logger.warn(`[lark-cli-auth] could not mark personal app setup: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/**
 * Whether this sender completed Botmux's isolated `config init`.
 *
 * The legacy marker name says "personal app", but it means an application the
 * sender personally selected for this HOME; the application may already have
 * existed before Botmux initiated setup.
 */
export function hasPersonalLarkCliApp(openId: string): boolean {
  try {
    const home = larkCliHomeFor(openId);
    if (!cliAuthEpochAllows(openId, home)) return false;
    return existsSync(personalAppMarkerPath(home)) && configuredAppId(home) !== null;
  } catch {
    return false;
  }
}

function hasConfiguredAppToken(openId: string): boolean {
  try {
    const home = larkCliHomeFor(openId);
    if (!hasPersonalLarkCliApp(openId)) return false;
    const appId = configuredAppId(home);
    if (!appId) return false;
    const prefix = `${appId}_`;
    return larkCliDataDirs(home).some(dir => {
      try {
        return readdirSync(dir).some(name => name.startsWith(prefix) && name.endsWith('.enc'));
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/** Whether this person has ever completed a lark-cli login here. Cheap enough to
 *  call per turn; says nothing about whether the token is still valid (a login
 *  can expire — the call itself reports that). */
export function hasLarkCliHome(openId: string): boolean {
  return hasConfiguredAppToken(openId);
}

/**
 * This person's lark-cli device-login state, for a status query.
 *
 * The per-person token file is encrypted, so expiry is not known here — only
 * whether a login exists. Does not seed a HOME, start a device flow, or read
 * the ciphertext.
 */
export function describeLarkCliAuth(openId: string): {
  state: 'authorized' | 'needs-login' | 'unknown';
} {
  if (!isUsableOpenId(openId)) return { state: 'unknown' };
  try {
    return { state: hasLarkCliHome(openId) ? 'authorized' : 'needs-login' };
  } catch {
    return { state: 'unknown' };
  }
}

/** Forget only this person's personal app and user authorization. */
export function clearLarkCliAuth(openId: string): void {
  const setup = appSetups.get(openId);
  if (setup) {
    try { setup.child.kill(); } catch { /* best effort */ }
    appSetups.delete(openId);
  }
  try { rmSync(larkCliHomeFor(openId), { recursive: true, force: true }); }
  catch { /* absence is the desired state */ }
}

/**
 * `lark-cli auth logout` revokes the refresh token server-side, then clears
 * local users. Only when a HOME already exists — never mkdir one just to log
 * out. Failure (missing binary, non-zero exit) is reported as false; the
 * caller still deletes the local HOME.
 */
export async function logoutLarkCli(openId: string): Promise<boolean> {
  try {
    if (!isUsableOpenId(openId) || !existsSync(larkCliHomeFor(openId))) return false;
    const result = await runAsUser(openId, ['auth', 'logout', '--json']);
    return result.ok;
  } catch {
    return false;
  }
}

export interface LarkCliResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/**
 * Test seam: replace the lark-cli invocation. Receives the argv and the HOME the
 * call would use, returns the same shape the real child reports. Production never
 * sets this; tests use it to script the device-flow conversation without lark-cli.
 */
export type LarkCliRunner = (args: string[], home: string) => Promise<LarkCliResult>;
let __runnerOverride: LarkCliRunner | null = null;
/** @internal test-only */
export function __setLarkCliRunnerForTest(runner: LarkCliRunner | null): void {
  __runnerOverride = runner;
}

/** Test seam for the blocking `config init` setup process. */
export type LarkCliAppSetupRunner = (
  home: string,
  args: readonly string[],
) => Promise<LarkCliResult>;
let appSetupRunnerOverride: LarkCliAppSetupRunner | null = null;
/** @internal test-only */
export function __setLarkCliAppSetupRunnerForTest(runner: LarkCliAppSetupRunner | null): void {
  appSetupRunnerOverride = runner;
}

function isolatedLarkCliEnv(home: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  scrubSessionTurnMarkerEnv(env);
  scrubCliIdentityEnv(env);
  // These overrides would silently redirect every personal HOME back to one
  // machine-wide config/store or inject the receiving Bot's identity. XDG
  // roots matter too: several CLI/runtime libraries prefer them over HOME.
  for (const key of [
    'LARKSUITE_CLI_CONFIG_DIR', 'LARKSUITE_CLI_DATA_DIR',
    'LARKSUITE_CLI_APP_ID', 'LARKSUITE_CLI_APP_SECRET',
    'LARKSUITE_CLI_USER_ACCESS_TOKEN', 'FEISHU_USER_ACCESS_TOKEN',
    'LARKSUITE_CLI_TENANT_ACCESS_TOKEN',
    'LARKSUITE_CLI_TENANT_ACCESS_TOKEN_SOURCE',
    'LARKSUITE_CLI_TOKEN_ONLY__',
    'LARKSUITE_CLI_PROFILE', 'LARKSUITE_CLI_DEFAULT_AS',
  ]) delete env[key];
  env.HOME = home;
  env.XDG_CONFIG_HOME = join(home, '.config');
  env.XDG_DATA_HOME = join(home, '.local', 'share');
  env.XDG_STATE_HOME = join(home, '.local', 'state');
  env.XDG_CACHE_HOME = join(home, '.cache');
  env.LARKSUITE_CLI_LOG_DIR = join(home, '.local', 'state', 'lark-cli', 'logs');
  env.LARKSUITE_CLI_NO_UPDATE_NOTIFIER = '1';
  env.LARKSUITE_CLI_NO_SKILLS_NOTIFIER = '1';
  return env;
}

/** @internal test-only */
export function __isolatedLarkCliEnvForTest(home: string): NodeJS.ProcessEnv {
  return isolatedLarkCliEnv(home);
}

/** Run `lark-cli` with HOME pointed at one person's directory. PATH and the rest
 *  of the environment are inherited (proxy/site/PATH resolution still needed);
 *  HOME is the whole identity mechanism. */
async function runAsUser(openId: string, args: string[]): Promise<LarkCliResult> {
  const home = larkCliHomeFor(openId);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (__runnerOverride) return __runnerOverride(args, home);
  return await new Promise<LarkCliResult>(resolve => {
    let child;
    try {
      child = spawn('lark-cli', args, {
        env: isolatedLarkCliEnv(home),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ ok: false, stdout: '', stderr: error instanceof Error ? error.message : String(error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, stdout, stderr });
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      stderr += '\n[lark-cli-auth] timed out';
      child.stdout.destroy();
      child.stderr.destroy();
      finish(false);
    }, LARK_CLI_TIMEOUT_MS);
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    // A missing binary lands here, not on a non-zero exit.
    child.on('error', error => { stderr += `\n${error.message}`; finish(false); });
    child.on('close', code => finish(code === 0));
  });
}

const APP_SETUP_URL_RE = /https:\/\/(?:open\.feishu\.cn|open\.larksuite\.com)\/page\/cli\?[^\s<>'"]+/;

function extractAppSetupUrl(output: string): string | null {
  return output.match(APP_SETUP_URL_RE)?.[0] ?? null;
}

interface AppSetupProcess {
  child: Pick<ReturnType<typeof spawn>, 'kill'>;
  url: Promise<string | null>;
  /** Epoch observed when this setup began; a revocation invalidates it. */
  epoch: number;
}
const appSetups = new Map<string, AppSetupProcess>();

// `--new` is intentionally absent: it skips lark-cli's browser-side mode
// selection and would create a fresh application every time a new sender HOME
// is initialized. `--force-init` only permits this isolated HOME to configure
// an app while running under an Agent host; it does not choose/create an app.
const APP_SETUP_ARGS = ['config', 'init', '--force-init'] as const;

/**
 * Start one blocking `config init` process and return its browser URL as soon
 * as it appears. The child stays alive after this function resolves and writes
 * the application selected in the browser into this sender's HOME.
 */
async function beginPersonalAppSetup(openId: string, brand: Brand): Promise<string | null> {
  const epochAtStart = readCliAuthEpoch(openId);
  const existing = appSetups.get(openId);
  if (existing) {
    if (existing.epoch === epochAtStart) return existing.url;
    try { existing.child.kill(); } catch { /* best effort */ }
    appSetups.delete(openId);
  }

  const home = larkCliHomeFor(openId);
  // Old Botmux versions copied a machine/shared issuer into this same path.
  // No marker means none of it is trusted: start from an actually empty HOME.
  try {
    rmSync(home, { recursive: true, force: true });
    mkdirSync(home, { recursive: true, mode: 0o700 });
  } catch (error) {
    logger.warn(`[lark-cli-auth] personal credential storage initialization failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }

  if (appSetupRunnerOverride) {
    const result = await appSetupRunnerOverride(home, APP_SETUP_ARGS);
    if (readCliAuthEpoch(openId) !== epochAtStart) {
      // Revocation won while setup ran: do not publish or leave state behind.
      try { rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ }
      return null;
    }
    if (result.ok) markPersonalApp(openId, home);
    return extractAppSetupUrl(`${result.stdout}\n${result.stderr}`);
  }

  let child: ReturnType<typeof spawn>;
  try {
    // The daemon may itself run under Bun, whose node-pty ReadStream can close
    // immediately after an initial EAGAIN. `script` supplies the same OS PTY
    // without routing its master fd through Bun's tty.ReadStream. Both Linux's
    // util-linux form and macOS/BSD's argv form are supported.
    const ptyCommand = `stty rows 30 cols 120; exec lark-cli ${APP_SETUP_ARGS.join(' ')}`;
    const scriptArgs = process.platform === 'linux'
      ? ['-qefc', ptyCommand, '/dev/null']
      : ['-q', '/dev/null', '/bin/sh', '-c', ptyCommand];
    child = spawn('script', scriptArgs, {
      cwd: home,
      env: isolatedLarkCliEnv(home),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    logger.warn(`[lark-cli-auth] could not start personal app setup: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }

  let resolveUrl!: (url: string | null) => void;
  let urlSettled = false;
  let output = '';
  let diagnosticTail = '';
  let promptStep: 'language' | 'action' | 'platform' | 'waiting' = 'language';
  const terminal = new Terminal({ cols: 120, rows: 30, allowProposedApi: true });
  const terminalInput = terminal.onData(data => {
    try { child.stdin?.write(data); } catch { /* child already exited */ }
  });
  const url = new Promise<string | null>(resolve => { resolveUrl = resolve; });
  const settleUrl = (value: string | null) => {
    if (urlSettled) return;
    urlSettled = true;
    clearTimeout(urlTimer);
    resolveUrl(value);
  };
  const inspect = (chunk: unknown) => {
    const data = String(chunk);
    if (output.length < MAX_SETUP_OUTPUT_CHARS) {
      output += data.slice(0, MAX_SETUP_OUTPUT_CHARS - output.length);
    }
    diagnosticTail = `${diagnosticTail}${data}`.slice(-SETUP_DIAGNOSTIC_TAIL_CHARS);
    const found = extractAppSetupUrl(output);
    if (found) settleUrl(found);
    // `config init` without --new deliberately opens lark-cli's native picker.
    // Botmux only answers its three deterministic preliminaries. The browser
    // page still owns the meaningful choice: reuse an existing application or
    // create one. Feeding output through xterm also answers terminal capability
    // queries emitted by the picker, which a plain pipe cannot do.
    terminal.write(data, () => {
      if (promptStep === 'language' && /Language\s*\/\s*语言/i.test(output)) {
        promptStep = 'action';
        child.stdin?.write('\r');
      } else if (promptStep === 'action' && /(?:Select action|选择操作)/i.test(output)) {
        promptStep = 'platform';
        child.stdin?.write('\r');
      } else if (promptStep === 'platform' && /(?:Select platform|选择平台)/i.test(output)) {
        promptStep = 'waiting';
        child.stdin?.write(brand === 'lark' ? '\x1b[B\r' : '\r');
      }
    });
  };
  const urlTimer = setTimeout(() => {
    const tail = diagnosticTail
      .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g, '')
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
      .trim();
    logger.warn(`[lark-cli-auth] personal app setup timed out waiting for URL at step ${promptStep}; output tail: ${tail || '<empty>'}`);
    settleUrl(null);
    try { child.kill(); } catch { /* best effort */ }
  }, APP_SETUP_URL_TIMEOUT_MS);
  urlTimer.unref();
  const hardTimer = setTimeout(() => {
    try { child.kill(); } catch { /* best effort */ }
  }, APP_SETUP_TIMEOUT_MS);
  hardTimer.unref();

  const entry: AppSetupProcess = { child, url, epoch: epochAtStart };
  appSetups.set(openId, entry);
  child.stdout?.on('data', inspect);
  child.stderr?.on('data', inspect);
  child.on('error', error => {
    logger.warn(`[lark-cli-auth] personal app setup failed to start: ${error.message}`);
    settleUrl(null);
  });
  child.on('close', code => {
    clearTimeout(hardTimer);
    terminalInput.dispose();
    terminal.dispose();
    settleUrl(extractAppSetupUrl(output));
    const current = appSetups.get(openId);
    if (current === entry) appSetups.delete(openId);
    // A newer setup owns the HOME now; never touch it from this stale child.
    if (current !== undefined && current !== entry) return;
    if (readCliAuthEpoch(openId) !== epochAtStart || current !== entry) {
      // Revoked or cleared while setup ran: discard files this child wrote
      // after the revocation so they cannot be accepted later.
      try { rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ }
      return;
    }
    if (code === 0 && markPersonalApp(openId, home)) {
      logger.info('[lark-cli-auth] personal lark-cli app setup completed');
    } else if (!hasPersonalLarkCliApp(openId)) {
      logger.warn(`[lark-cli-auth] personal app setup ended before completion (exit ${code ?? 'unknown'})`);
    }
  });

  return url;
}

/** Where a started-but-unfinished login's resume token lives — inside that
 *  person's HOME, for the same reasons as bytedcli's challenge. */
function challengePath(openId: string): string {
  return join(larkCliHomeFor(openId), '.botmux-login-challenge');
}

/** The resume token + link from an in-progress login if still usable. */
export interface PendingLarkCliChallenge {
  deviceCode: string;
  authUrl?: string;
  scopes: string[];
  createdAt: number;
  autoPollAfter?: number;
  appId?: string;
}

export function pendingLarkCliChallenge(openId: string): PendingLarkCliChallenge | null {
  try {
    const raw = JSON.parse(readFileSync(challengePath(openId), 'utf8')) as
      { deviceCode?: unknown; authUrl?: unknown; scopes?: unknown; createdAt?: unknown; autoPollAfter?: unknown; appId?: unknown };
    if (typeof raw.deviceCode !== 'string' || typeof raw.createdAt !== 'number') return null;
    if (Date.now() - raw.createdAt > CHALLENGE_TTL_MS) return null;
    return {
      deviceCode: raw.deviceCode,
      ...(typeof raw.authUrl === 'string' ? { authUrl: raw.authUrl } : {}),
      scopes: Array.isArray(raw.scopes) && raw.scopes.every(scope => typeof scope === 'string')
        ? raw.scopes as string[]
        : [...LARK_CLI_DEVICE_SCOPES],
      createdAt: raw.createdAt,
      ...(typeof raw.autoPollAfter === 'number' && Number.isFinite(raw.autoPollAfter)
        ? { autoPollAfter: raw.autoPollAfter } : {}),
      ...(typeof raw.appId === 'string' ? { appId: raw.appId } : {}),
    };
  } catch { return null; }
}

function saveChallenge(
  openId: string,
  deviceCode: string,
  authUrl: string,
  scopes: string[],
  appId: string | undefined,
): void {
  try {
    atomicWriteFileSync(
      challengePath(openId),
      JSON.stringify({
        deviceCode,
        authUrl,
        scopes,
        createdAt: Date.now(),
        ...(appId ? { appId } : {}),
      }),
      { mode: 0o600 },
    );
  } catch (error) {
    logger.debug(`[lark-cli-auth] could not persist the login challenge: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function clearChallengeIfCurrent(openId: string, deviceCode: string): void {
  try {
    const raw = JSON.parse(readFileSync(challengePath(openId), 'utf8')) as { deviceCode?: unknown };
    if (raw.deviceCode !== deviceCode) return;
  } catch { return; }
  clearChallenge(openId);
}

function clearChallenge(openId: string): void {
  try { rmSync(challengePath(openId), { force: true }); } catch { /* already absent */ }
}

function deferAutomaticPoll(openId: string, deviceCode: string): void {
  const challenge = pendingLarkCliChallenge(openId);
  // Do not resurrect an expired request or change a replacement challenge.
  if (!challenge || challenge.deviceCode !== deviceCode) return;
  try {
    atomicWriteFileSync(challengePath(openId), JSON.stringify({
      ...challenge, autoPollAfter: Date.now() + AUTO_POLL_COOLDOWN_MS,
    }), { mode: 0o600 });
  } catch {
    logger.debug('[lark-cli-auth] could not persist automatic poll cooldown');
  }
}

export interface LarkCliLoginChallenge {
  /** The page the person opens to authorize. */
  authUrl: string;
  /** First bind the app selected by the sender, then authorize through it. */
  stage: 'app-setup' | 'user-login';
  scopes?: string[];
}

/**
 * Start (or resume) the next required step for one sender.
 *
 * No selected app -> config-init link. Selected app ready -> user OAuth link.
 * There is deliberately no shared-app fallback between those states.
 */
export async function beginLarkCliLogin(
  openId: string,
  extraScopes: readonly string[] = [],
  brand: Brand = 'feishu',
): Promise<LarkCliLoginChallenge | null> {
  if (!hasPersonalLarkCliApp(openId)) {
    const authUrl = await beginPersonalAppSetup(openId, brand);
    return authUrl ? { authUrl, stage: 'app-setup' } : null;
  }

  const home = larkCliHomeFor(openId);
  const scopes = larkCliLoginScopes(extraScopes);
  // Reuse a still-fresh, not-yet-completed challenge: several turns in quick
  // succession from one person who has not authorized must not mint a new code
  // (and invalidate the link already shown) on every message. A fresh scan
  // clears the challenge, so after they authorize a new code is correctly made.
  const pending = pendingLarkCliChallenge(openId);
  // A code minted for another app (left behind by an interrupted setup) is not
  // reused: completing it would land a token this HOME no longer reads.
  const configuredApp = configuredAppId(home);
  if (pending?.authUrl && !hasLarkCliHome(openId)
    && pending.scopes.length === scopes.length
    && pending.scopes.every(scope => scopes.includes(scope))
    && (pending.appId === undefined || pending.appId === configuredApp)) {
    return { authUrl: pending.authUrl, stage: 'user-login', scopes };
  }

  const epochAtStart = readCliAuthEpoch(openId);
  const { ok, stdout, stderr } = await runAsUser(openId, [
    'auth', 'login', '--no-wait', '--json', '--scope', scopes.join(' '),
  ]);
  let parsed: Record<string, unknown> | null = null;
  try { parsed = JSON.parse(stdout) as Record<string, unknown>; }
  catch { parsed = null; }
  const authUrl = typeof parsed?.verification_url === 'string' ? parsed.verification_url : undefined;
  const deviceCode = typeof parsed?.device_code === 'string' ? parsed.device_code : undefined;
  if (!ok || !authUrl || !deviceCode) {
    logger.warn(`[lark-cli-auth] could not start a personal login: ${stderr.trim() || stdout.trim() || 'no output'}`);
    return null;
  }
  // A revoke (or a newer login) won while the CLI was running. Leave the HOME
  // alone so that newer login is not deleted.
  if (readCliAuthEpoch(openId) !== epochAtStart) return null;
  stampCliAuthEpoch(openId, home);
  saveChallenge(openId, deviceCode, authUrl, scopes, configuredApp ?? undefined);
  return { authUrl, stage: 'user-login', scopes };
}

export type LarkCliLoginState = 'authorized' | 'pending' | 'failed';

/**
 * Poll a user-login device code once. App setup is completed by its child.
 * `pending` is the ordinary "the person has not scanned yet" state, not an
 * error.
 */
export async function completeLarkCliLogin(
  openId: string,
  deviceCode?: string,
): Promise<{ state: LarkCliLoginState; detail?: string }> {
  const code = deviceCode ?? pendingLarkCliChallenge(openId)?.deviceCode;
  if (!code) {
    return hasConfiguredAppToken(openId)
      ? { state: 'authorized' }
      : { state: 'failed', detail: 'no active user login — start again' };
  }
  const { ok, stdout, stderr } = await runAsUser(openId, [
    'auth', 'login', '--device-code', code, '--json',
  ]);
  let parsed: Record<string, unknown> | null = null;
  try { parsed = JSON.parse(stdout) as Record<string, unknown>; }
  catch { parsed = null; }
  if (ok) {
    // A successful poll means the user token is now on disk under this HOME.
    if (hasLarkCliHome(openId)) { clearChallenge(openId); return { state: 'authorized' }; }
    // ok but no token file yet — treat as pending rather than authorized.
    return { state: 'pending' };
  }
  // CLI error envelopes are written to stderr; older runners used stdout.
  if (!parsed?.error) {
    try { parsed = JSON.parse(stderr) as Record<string, unknown>; } catch { /* plain stderr */ }
  }
  const raw = String((parsed?.error as Record<string, unknown> | undefined)?.message ?? stderr).trim();
  if (/pending|not yet|waiting/i.test(raw)) return { state: 'pending' };
  // A bounded local wait or transport failure does not invalidate the server's
  // device code. Keep the same challenge so a later approval can still finish.
  // Only explicit terminal authorization outcomes justify issuing a new link.
  // lark-cli 1.0.96 reports device-flow terminal errors as subtype=unknown.
  // That subtype alone is not evidence of expiry or rejection.
  const denied = /access_denied|authorization_declined|authorization denied/i.test(raw);
  const invalidCode = /device[_ ]code.*(?:invalid|unknown)|invalid.*device[_ ]code/i.test(raw);
  const expired = /expired[_ ]token|(?:device[_ ]code|authorization).*expired/i.test(raw);
  if (denied || invalidCode || expired) {
    // Only the challenge this poll was about: a newer one (issued meanwhile,
    // e.g. after the app changed) must survive the old code's verdict.
    clearChallengeIfCurrent(openId, code);
  } else {
    deferAutomaticPoll(openId, code);
  }
  return { state: 'failed', detail: raw || undefined };
}

/** The acting HOME for this turn, only after both personal-app and user login. */
export function larkCliHomeForTurn(openId: string | undefined): string | null {
  if (!openId) return null;
  try { return hasLarkCliHome(openId) ? larkCliHomeFor(openId) : null; }
  catch { return null; }
}

/**
 * Resolve the acting HOME for THIS turn, polling a pending device login once.
 *
 * A browser approval writes nothing locally: only the `--device-code` poll
 * lands the per-person token. Without this poll on the turn path, a person who
 * tapped the link and (as instructed) retried the operation would be refused
 * again until they guessed `/login done`. One poll per turn is the same shape
 * bytedcli already uses; a still-pending or failed poll resolves to null (the
 * caller refuses again). Temporary failures reuse the link and defer automatic
 * polls for one minute; explicit /login done calls complete directly. It never
 * manufactures a HOME, so someone who has not approved stays refused.
 */
export async function resolveLarkCliHomeForTurn(openId: string | undefined): Promise<string | null> {
  if (!openId) return null;
  try {
    if (!hasLarkCliHome(openId)) {
      const challenge = pendingLarkCliChallenge(openId);
      if (challenge && (challenge.autoPollAfter ?? 0) <= Date.now()) {
        await completeLarkCliLogin(openId);
      }
    }
    return hasLarkCliHome(openId) ? larkCliHomeFor(openId) : null;
  } catch {
    // A poll failure must not deny someone whose HOME is already on disk.
    return hasLarkCliHome(openId) ? larkCliHomeFor(openId) : null;
  }
}

/**
 * Materialize the current sender's lark-cli HOME inside one session's existing
 * writable temp root.
 *
 * A sandbox cannot bind a different host directory for every turn after it has
 * started, and granting the shared `lark-cli-home/` parent would expose every
 * sender. The daemon therefore keeps the durable personal HOME outside the
 * sandbox and publishes a session-local copy keyed by the credential owner.
 * Preparing another person's queued turn must not replace the HOME an active
 * turn already references. The same person's copy may refresh in place; another
 * person or session never shares that path. All copies retire with the session.
 */
export async function materializeLarkCliHomeForSession(
  openId: string,
  sessionDataDir: string,
  sessionId: string,
): Promise<string | null> {
  const source = await resolveLarkCliHomeForTurn(openId);
  if (!source) return null;

  // Intentionally pay one bounded network verification per sandboxed turn so
  // a refreshed token is captured before the immutable-at-spawn bind is copied.
  // A transient verification failure does not discard an otherwise usable
  // stored login; the copied CLI still enforces its own token state.
  try { await runAsUser(openId, ['auth', 'status', '--json', '--verify']); }
  catch { /* best effort; copy the last known personal state */ }

  const root = join(sessionTempDir(sessionDataDir, sessionId), 'lark-cli-home');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const principal = createHash('sha256').update(openId).digest('hex').slice(0, 24);
  const target = join(root, principal);
  const staging = join(root, `.next-${randomUUID()}`);
  const cacheRoot = join(source, '.cache');
  const stateRoot = join(source, '.local', 'state');
  const challenge = challengePath(openId);
  try {
    rmSync(staging, { recursive: true, force: true });
    cpSync(source, staging, {
      recursive: true,
      force: false,
      errorOnExist: true,
      filter: path => path !== cacheRoot && !path.startsWith(`${cacheRoot}/`)
        && path !== stateRoot && !path.startsWith(`${stateRoot}/`)
        && path !== challenge,
    });
    rmSync(target, { recursive: true, force: true });
    renameSync(staging, target);
    return target;
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    logger.warn(`[lark-cli-auth] could not materialize isolated session HOME: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
