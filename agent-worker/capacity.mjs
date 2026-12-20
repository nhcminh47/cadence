import { spawn, execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { clis, listAccounts, loginState, realHome } from './accounts.mjs';
import { startRemote } from './remote.mjs';

const cwd = realHome;
const percent = n => Number.isFinite(n) && n >= 0 && n <= 100 ? Math.round(n * 100) / 100 : null;

export function codexWindows(limits) {
  const windows = [limits?.primary, limits?.secondary];
  function read(minutes) {
    const w = windows.find(w => w?.windowDurationMins === minutes);
    return { remaining: percent(100 - (w?.usedPercent ?? NaN)), reset: w?.resetsAt * 1000 || null };
  }
  return { short: read(300), week: read(10080) };
}

async function codex(env) {
  const proc = spawn('codex', ['app-server'], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], timeout: 15000 });
  proc.stdin.on('error', () => {});
  const lines = createInterface({ input: proc.stdout });
  const send = (id, method, params) => proc.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  try {
    return await new Promise((resolve, reject) => {
      proc.once('error', reject);
      proc.once('exit', () => reject(new Error('Codex probe stopped')));
      send(1, 'initialize', { clientInfo: { name: 'cadence', version: '1' } });
      lines.on('line', line => {
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg.error) return reject(new Error('Codex quota unavailable'));
        if (msg.id === 1) send(2, 'account/rateLimits/read', {});
        if (msg.id === 2) resolve(codexWindows(msg.result?.rateLimitsByLimitId?.codex ?? msg.result?.rateLimits));
      });
    });
  } finally {
    lines.close();
    proc.stdin.end();
    proc.kill();
  }
}

export function agyWindows(groups, args) {
  const model = args.match(/(?:^|\s)--model[= ]+([^ ]+)/)?.[1] ?? '';
  const group = /claude|gpt/i.test(model) ? /claude|gpt/i : /gemini/i;
  const buckets = groups?.find(g => group.test(g.name))?.buckets;
  function read(window) {
    const b = buckets?.find(b => b.window === window);
    return { remaining: percent((b?.remaining_fraction ?? NaN) * 100), reset: Date.parse(b?.reset_time) || null };
  }
  return { short: read('5h'), week: read('weekly') };
}

async function agy(env) {
  const { stdout } = await promisify(execFile)('agy', ['usage', '--json'], { cwd, env, timeout: 15000 });
  return agyWindows(JSON.parse(stdout).command.data.groups, process.env.AGY_ARGS || '');
}

// The quota readers. Claude Code and Grok Build have no command that reports remaining quota:
// their accounts are balanced by active runs and paused when a run is refused for quota.
const probes = { codex, agy };

// The CLIs a run may be moved between. A run on a CLI outside the pool stays on that CLI and only
// picks among its accounts; Claude Code is outside by default, as it always was.
export const pool = (process.env.CADENCE_BALANCE_CLIS || 'codex,agy').split(',').map(s => s.trim()).filter(c => clis.includes(c));
const candidates = (accounts, preferred, pinCli = false) =>
  accounts.filter(a => (!pinCli && pool.includes(preferred) ? pool.includes(a.cli) : a.cli === preferred));

// Below this remaining percentage a window counts as exhausted.
const minQuota = Number(process.env.CADENCE_MIN_QUOTA ?? 1);
const retryMs = 600000;

// When a CLI can take work again: 0 when it can now. A quota rejection pauses it; so does a fresh
// reading of an exhausted window, until that window resets (or for ten minutes when no reset is known).
export function pausedUntil(q, now = Date.now()) {
  let until = q.blockedUntil > now ? q.blockedUntil : 0;
  for (const w of [q.short, q.week]) {
    if (!Number.isFinite(w?.remaining) || w.remaining >= minQuota) continue;
    if (!w.reset) until = Math.max(until, now + retryMs);
    else if (w.reset > now) until = Math.max(until, w.reset);
  }
  return until;
}

// After a quota rejection: the reset of the tightest window when the reading explains it, else ten minutes.
export function rejectedUntil(q, now = Date.now()) {
  const tight = [q.short, q.week].filter(w => Number.isFinite(w?.remaining) && w.remaining <= 10 && w.reset > now)
    .sort((a, b) => a.remaining - b.remaining)[0];
  return Math.min(Math.max(now + retryMs, tight?.reset ?? 0), now + 7 * 86400000);
}

// Whether an account may take this run at all, quota aside.
export function eligible(a, context = {}, now = Date.now()) {
  if (!a.enabled || a.loggedIn === false) return false;
  if (a.maxJobs > 0 && a.active >= a.maxJobs) return false;
  const project = (context.project || '').toLowerCase(), role = (context.role || '').toLowerCase();
  if (a.projects?.length && !a.projects.includes(project)) return false;
  if (a.roles?.length && !a.roles.includes(role)) return false;
  return true;
}

// The less constrained account wins: the smaller remaining percentage of its two windows, divided
// by one plus its active runs. Known quota beats unknown. A higher priority wins over any score;
// ties favour the requested CLI, then the default account.
export function choose(accounts, preferred, exclude = [], context = {}, now = Date.now()) {
  let best = null, bestKey = null;
  for (const a of candidates(accounts, preferred, context.pinCli)) {
    if (exclude.includes(a.key) || exclude.includes(a.cli) || !eligible(a, context, now) || pausedUntil(a, now) > now) continue;
    const values = [a.short, a.week].map(w => w?.remaining).filter(Number.isFinite);
    const rank = values.length ? Math.min(...values) / (1 + a.active) : -a.active;
    const key = [a.priority, rank, a.cli === preferred ? 1 : 0, a.name === 'default' ? 1 : 0];
    const i = bestKey ? key.findIndex((v, j) => v !== bestKey[j]) : 0;
    if (!bestKey || (i >= 0 && key[i] > bestKey[i])) { best = a; bestKey = key; }
  }
  return best;
}

// The earliest time an account (not excluded, usable for this run) is expected to take work again.
export function nextFree(accounts, exclude = [], context = {}, now = Date.now(), preferred = pool[0]) {
  const times = candidates(accounts, preferred, context.pinCli).filter(a => !exclude.includes(a.key) && !exclude.includes(a.cli) && a.enabled && a.loggedIn !== false &&
      eligible({ ...a, active: 0 }, context, now))
    .map(a => Math.max(pausedUntil(a, now), a.maxJobs > 0 && a.active >= a.maxJobs ? now + 30000 : 0));
  return times.length ? Math.min(...times) : now + retryMs;
}

// What Cadence sees per CLI: paused only while every usable account is, the windows of the best one.
export function summarize(accounts, cli, now = Date.now()) {
  const own = accounts.filter(a => a.cli === cli);
  const usable = own.filter(a => a.enabled && a.loggedIn !== false);
  const free = usable.filter(a => pausedUntil(a, now) <= now);
  const best = choose(free, cli, [], {}, now) ?? free[0] ?? usable[0] ?? own[0];
  const blockedUntil = free.length ? 0 : usable.length ? Math.min(...usable.map(a => pausedUntil(a, now))) : now + 86400000;
  return {
    short: best?.short ?? {}, week: best?.week ?? {}, checkedAt: best?.checkedAt,
    active: own.reduce((n, a) => n + a.active, 0), blockedUntil,
  };
}

function monitor() {
  // pid -> account key ("codex/work").
  const jobs = new Map();
  // account key -> { short, week, checkedAt }, { blockedUntil }, { loggedIn }.
  const quota = new Map(), blocked = new Map(), login = new Map();
  let registry = listAccounts();

  function snapshot() {
    for (const pid of jobs.keys()) {
      try { process.kill(pid, 0); } catch { jobs.delete(pid); }
    }
    const now = Date.now();
    return registry.map(a => {
      const q = quota.get(a.key) ?? {};
      const fresh = now - q.checkedAt < 180000;
      const active = [...jobs.values()].filter(key => key === a.key).length;
      const state = { ...a, ...(fresh ? q : {}), active, blockedUntil: blocked.get(a.key) ?? 0, loggedIn: login.get(a.key) ?? null };
      // Published as one pause, so Cadence holds dispatches and bot wake-ups while it lasts.
      return { ...state, blockedUntil: pausedUntil(state, now) };
    });
  }

  function report(accounts = snapshot()) {
    const result = {};
    // A CLI that is not installed is left out, so Cadence never waits on it.
    for (const cli of clis) if (cli === 'codex' || cli === 'agy' || accounts.some(a => a.cli === cli)) result[cli] = summarize(accounts, cli);
    result.pool = pool;
    result.accounts = accounts.map(({ env, key, ...a }) => a);
    return result;
  }

  async function publish() {
    const { CADENCE_URL, CADENCE_TOKEN } = process.env;
    if (!CADENCE_TOKEN || !CADENCE_URL) return;
    try {
      const response = await fetch(CADENCE_URL + '/api/v1/agent-capacity', {
        method: 'POST', headers: { Authorization: 'Bearer ' + CADENCE_TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify(report()), signal: AbortSignal.timeout(5000), redirect: 'error',
      });
      if (!response.ok) console.warn('Capacity report rejected', response.status);
    } catch { console.warn('Capacity report unavailable'); }
  }

  async function refresh() {
    registry = listAccounts();
    await Promise.all(registry.filter(a => a.enabled).map(async a => {
      const env = { ...process.env, ...a.env };
      const signedIn = await loginState(a.cli, a.name);
      // The default account may run on an API key with no login: only named accounts are dropped.
      login.set(a.key, a.name === 'default' && signedIn === false ? null : signedIn);
      if (signedIn === false || !probes[a.cli]) return;
      try {
        const windows = await probes[a.cli](env);
        quota.set(a.key, { ...windows, checkedAt: Date.now() });
      } catch { console.warn('Quota unavailable for', a.key); }
    }));
    await publish();
  }

  const ready = refresh();
  setInterval(refresh, 60000);
  // Account changes from the board: a new or changed account shows up in the next report at once.
  startRemote({ refresh, reload: () => { registry = listAccounts(); return publish(); } });
  createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pid = Number(url.searchParams.get('pid'));
    const cli = url.searchParams.get('cli');
    if (req.method === 'GET' && url.pathname === '/') return res.end(JSON.stringify(report()));
    if (req.method !== 'POST' || !Number.isSafeInteger(pid) || pid < 1 || !clis.includes(cli)) {
      res.writeHead(400).end(); return;
    }
    await ready;
    if (url.pathname === '/reserve') {
      const exclude = (url.searchParams.get('exclude') || '').split(',').filter(Boolean);
      const context = { project: url.searchParams.get('project') || '', role: url.searchParams.get('role') || '', pinCli: url.searchParams.get('pinCli') === '1' };
      const current = snapshot();
      const held = jobs.get(pid);
      const pick = held ?? choose(current, cli, exclude, context)?.key;
      if (pick) jobs.set(pid, pick);
      // "codex work": run codex on that account. "wait <ms epoch>": no account can take work before then.
      res.end(pick ? pick.replace('/', ' ') : 'wait ' + nextFree(current, exclude, context, Date.now(), cli));
    } else if (url.pathname === '/release') {
      const key = cli + '/' + (url.searchParams.get('account') || 'default');
      if (jobs.get(pid) === key) {
        const q = quota.get(key) ?? {};
        const fresh = Date.now() - q.checkedAt < 180000;
        if (url.searchParams.get('limited') === '1') blocked.set(key, rejectedUntil(fresh ? q : {}));
        // A rejected login: drop the account until the next check finds it signed in again.
        if (url.searchParams.get('auth') === '1') { login.set(key, false); blocked.set(key, Date.now() + retryMs); }
      }
      jobs.delete(pid);
      res.end();
    } else { res.writeHead(404).end(); return; }
    void publish();
  }).listen(7318, '127.0.0.1');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) monitor();
