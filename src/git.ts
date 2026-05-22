import simpleGit from 'simple-git';
import { spawn } from 'child_process';
import { join, normalize, resolve, sep } from 'path';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';

const DEFAULT_CLONE_TIMEOUT_MS = 300_000; // 5 minutes
const CLONE_TIMEOUT_MS = (() => {
  const raw = process.env.SKILLS_CLONE_TIMEOUT_MS;
  if (!raw) return DEFAULT_CLONE_TIMEOUT_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CLONE_TIMEOUT_MS;
})();

/**
 * If true, suppress the auto-auth retry path entirely. Useful in tests
 * and in environments where interactive auth is not desired.
 */
const DISABLE_AUTO_AUTH =
  process.env.AISKILLS_DISABLE_AUTO_AUTH === '1' || process.env.AISKILLS_NO_AUTO_AUTH === '1';

export class GitCloneError extends Error {
  readonly url: string;
  readonly isTimeout: boolean;
  readonly isAuthError: boolean;

  constructor(message: string, url: string, isTimeout = false, isAuthError = false) {
    super(message);
    this.name = 'GitCloneError';
    this.url = url;
    this.isTimeout = isTimeout;
    this.isAuthError = isAuthError;
  }
}

// ─── URL helpers (host-agnostic) ───────────────────────────────────────────

interface ParsedUrl {
  hostname: string | null;
  /** True if the URL is a `git@host:owner/repo` SCP-style ref. */
  isScpStyle: boolean;
  /** Full original URL. */
  raw: string;
}

/**
 * Parse a git URL well enough to extract its hostname for credential lookup.
 * Supports both HTTPS and SSH/SCP-style URLs. Unknown forms are returned
 * with a null hostname.
 */
function parseGitUrl(url: string): ParsedUrl {
  const raw = url.trim();
  // SCP form: git@host:owner/repo(.git)
  const scp = raw.match(/^[^@\s]+@([^:]+):/);
  if (scp) {
    return { hostname: scp[1], isScpStyle: true, raw };
  }
  // ssh:// or https:// or git://
  try {
    const u = new URL(raw);
    return { hostname: u.hostname || null, isScpStyle: false, raw };
  } catch {
    return { hostname: null, isScpStyle: false, raw };
  }
}

/**
 * Convert a git@host:owner/repo SCP-style URL to https://host/owner/repo.
 * Returns null if the input is not SCP-style.
 */
function scpToHttps(url: string): string | null {
  const m = url.match(/^[^@\s]+@([^:]+):(.+)$/);
  if (!m) return null;
  const [, host, path] = m;
  return `https://${host}/${path.replace(/^\/+/, '')}`;
}

// ─── gh CLI helpers (no hardcoded hosts) ───────────────────────────────────

interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runProcess(
  command: string,
  args: string[],
  opts: { stdio?: 'inherit' | 'pipe'; timeoutMs?: number } = {}
): Promise<ProcessResult> {
  const { stdio = 'pipe', timeoutMs } = opts;
  return new Promise((resolveProc) => {
    const child = spawn(command, args, {
      stdio: stdio === 'inherit' ? 'inherit' : ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });

    let stdout = '';
    let stderr = '';
    if (stdio !== 'inherit') {
      child.stdout?.on('data', (b) => {
        stdout += b.toString();
      });
      child.stderr?.on('data', (b) => {
        stderr += b.toString();
      });
    }

    let timer: NodeJS.Timeout | null = null;
    if (timeoutMs && timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }, timeoutMs);
    }

    child.on('error', () => {
      if (timer) clearTimeout(timer);
      resolveProc({ code: -1, stdout, stderr: stderr || 'spawn error' });
    });

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolveProc({ code, stdout, stderr });
    });
  });
}

async function isGhInstalled(): Promise<boolean> {
  const r = await runProcess('gh', ['--version'], { timeoutMs: 5000 });
  return r.code === 0;
}

async function isGhSignedInTo(hostname: string): Promise<boolean> {
  // `gh auth status -h <host>` exits non-zero if not signed in to that host.
  const r = await runProcess('gh', ['auth', 'status', '-h', hostname], { timeoutMs: 10_000 });
  return r.code === 0;
}

async function ghAuthLogin(hostname: string): Promise<boolean> {
  // Run gh auth login attached to the user's TTY so they can complete the
  // browser-based SSO flow. This is the ONE point in the program where we
  // must let the user interact with gh directly.
  const r = await runProcess(
    'gh',
    ['auth', 'login', '--hostname', hostname, '--git-protocol', 'https', '--web'],
    { stdio: 'inherit' }
  );
  return r.code === 0;
}

// ─── Core clone, with auto-auth retry ──────────────────────────────────────

interface CloneAttemptResult {
  ok: true;
  tempDir: string;
}

interface CloneAttemptError {
  ok: false;
  message: string;
  isTimeout: boolean;
  isAuthError: boolean;
}

async function cloneAttempt(
  url: string,
  ref?: string
): Promise<CloneAttemptResult | CloneAttemptError> {
  const tempDir = await mkdtemp(join(tmpdir(), 'aiskills-'));
  const git = simpleGit({
    timeout: { block: CLONE_TIMEOUT_MS },
    env: {
      ...process.env,
      // Disable any interactive credential prompts inside git itself —
      // we handle auth via the gh CLI on retry.
      GIT_TERMINAL_PROMPT: '0',
      GIT_LFS_SKIP_SMUDGE: '1',
    },
    config: [
      'filter.lfs.required=false',
      'filter.lfs.smudge=',
      'filter.lfs.clean=',
      'filter.lfs.process=',
    ],
  });
  const cloneOptions = ref ? ['--depth', '1', '--branch', ref] : ['--depth', '1'];

  try {
    await git.clone(url, tempDir, cloneOptions);
    return { ok: true, tempDir };
  } catch (err) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    const message = err instanceof Error ? err.message : String(err);
    const lower = message.toLowerCase();

    const isTimeout = lower.includes('block timeout') || lower.includes('timed out');
    const isAuthError =
      lower.includes('authentication failed') ||
      lower.includes('could not read username') ||
      lower.includes('could not read password') ||
      lower.includes('permission denied') ||
      lower.includes('repository not found') ||
      lower.includes('access denied') ||
      lower.includes('403') ||
      lower.includes('401') ||
      lower.includes('terminal prompts disabled');

    return { ok: false, message, isTimeout, isAuthError };
  }
}

/**
 * Clone a repository, automatically running `gh auth login` on auth failure.
 *
 * The flow:
 *   1. Try `git clone <url>`.
 *   2. If it fails with what looks like an auth error AND `gh` is
 *      available AND `--no-auto-auth` was not set, run
 *      `gh auth login --hostname <host> --git-protocol https --web` and
 *      retry exactly once.
 *   3. For SCP-form URLs (git@host:owner/repo), if the first attempt
 *      fails with a network/auth error, also try the HTTPS rewrite as a
 *      fallback before giving up — purely mechanical, still no host
 *      hardcoding.
 *
 * This works for any host `gh` understands (github.com, dnb.ghe.com,
 * any GitHub Enterprise instance) without any per-host configuration.
 */
export async function cloneRepo(url: string, ref?: string): Promise<string> {
  const { hostname, isScpStyle } = parseGitUrl(url);

  // First attempt — exactly the URL the user gave us.
  let result = await cloneAttempt(url, ref);
  if (result.ok) return result.tempDir;

  // SCP fallback: rewrite `git@host:owner/repo` to `https://host/owner/repo`
  // and retry once. This is host-agnostic — we simply translate the URL
  // form. Only attempt if the first error was network/auth-shaped, so we
  // don't paper over a "repo not found".
  let lastErr: CloneAttemptError = result;
  if (isScpStyle && (result.isTimeout || result.isAuthError)) {
    const httpsUrl = scpToHttps(url);
    if (httpsUrl) {
      const second = await cloneAttempt(httpsUrl, ref);
      if (second.ok) return second.tempDir;
      lastErr = second;
      url = httpsUrl; // keep the rewritten URL for any further retries
    }
  }

  // Auto-auth retry: only triggers if the failure looks like auth, gh is
  // installed, and the URL had a parseable hostname.
  if (lastErr.isAuthError && hostname && !DISABLE_AUTO_AUTH) {
    if (!(await isGhInstalled())) {
      throw new GitCloneError(
        `Authentication failed for ${url}.\n` +
          `\n` +
          `  This looks like a private repository. To install authenticated\n` +
          `  skills, aiskills uses the GitHub CLI (\`gh\`) to log in once and\n` +
          `  cache credentials for the host.\n` +
          `\n` +
          `  GitHub CLI is not installed. Install it from:\n` +
          `      https://cli.github.com\n` +
          `\n` +
          `  Then run \`aiskills add\` again.`,
        url,
        false,
        true
      );
    }

    // Already signed in but the clone still failed — most likely the token
    // doesn't have access to this repo, or the org enforces SSO that hasn't
    // been authorised. Surface a helpful message instead of silently
    // re-running auth login.
    if (await isGhSignedInTo(hostname)) {
      throw new GitCloneError(
        `Authentication failed for ${url}.\n` +
          `\n` +
          `  You are already signed in to \`${hostname}\` via the GitHub CLI,\n` +
          `  but the clone still failed. Possible causes:\n` +
          `    - The repository is private and your account doesn't have access.\n` +
          `    - The org enforces SSO that hasn't been authorised for your token.\n` +
          `      Run: gh auth refresh --hostname ${hostname} -s repo\n` +
          `    - The repository URL is wrong.\n` +
          `\n` +
          `  Original error: ${lastErr.message}`,
        url,
        false,
        true
      );
    }

    // Not signed in — run interactive login.
    process.stderr.write(
      `\nAuthentication required for \`${hostname}\`.\n` +
        `Opening browser-based sign-in via the GitHub CLI…\n` +
        `(set AISKILLS_NO_AUTO_AUTH=1 to disable this behaviour)\n\n`
    );
    const authOk = await ghAuthLogin(hostname);
    if (!authOk) {
      throw new GitCloneError(
        `\`gh auth login --hostname ${hostname}\` did not complete successfully.\n` +
          `Re-run aiskills after signing in manually with:\n` +
          `    gh auth login --hostname ${hostname}`,
        url,
        false,
        true
      );
    }

    // Retry the clone with the now-authenticated gh credential helper.
    const retry = await cloneAttempt(url, ref);
    if (retry.ok) return retry.tempDir;
    lastErr = retry;
  }

  // Final failure — translate to GitCloneError with a useful message.
  if (lastErr.isTimeout) {
    const seconds = Math.round(CLONE_TIMEOUT_MS / 1000);
    throw new GitCloneError(
      `Clone timed out after ${seconds}s. Common causes:\n` +
        `  - Large repository: raise the timeout with SKILLS_CLONE_TIMEOUT_MS=600000 (10m)\n` +
        `  - Slow network: retry, or clone manually and pass the local path to 'aiskills add'\n` +
        `  - Private repo without credentials: ensure auth is configured\n` +
        `      - For SSH: ssh-add -l (to check loaded keys)\n` +
        `      - For HTTPS: \`gh auth status\` (aiskills will prompt for login automatically on auth failure)`,
      url,
      true,
      false
    );
  }

  if (lastErr.isAuthError) {
    throw new GitCloneError(
      `Authentication failed for ${url}.\n` +
        `  - For private repos, ensure you have access\n` +
        `  - For SSH: Check your keys with 'ssh -T <user>@<host>'\n` +
        `  - For HTTPS: aiskills will trigger \`gh auth login\` automatically when \`gh\` is installed.\n` +
        `    Install it from https://cli.github.com if you haven't already.`,
      url,
      false,
      true
    );
  }

  throw new GitCloneError(`Failed to clone ${url}: ${lastErr.message}`, url, false, false);
}

export async function cleanupTempDir(dir: string): Promise<void> {
  // Validate that the directory path is within tmpdir to prevent deletion of arbitrary paths
  const normalizedDir = normalize(resolve(dir));
  const normalizedTmpDir = normalize(resolve(tmpdir()));

  if (!normalizedDir.startsWith(normalizedTmpDir + sep) && normalizedDir !== normalizedTmpDir) {
    throw new Error('Attempted to clean up directory outside of temp directory');
  }

  await rm(dir, { recursive: true, force: true });
}
