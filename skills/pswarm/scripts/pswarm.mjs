#!/usr/bin/env node
// pswarm: the /swarm board, roster and UI server adapted to the Paseo harness. Members are Paseo agents:
// `add` spawns them with `paseo run`, the server wakes idle ones with `paseo send`, and live status comes
// from `paseo ls`. Nobody parks in a blocking wait; an agent with nothing to do ends its turn.
// State lives in ~/.paseo/swarms/<id>/ (override with PSWARM_ROOT):
//   swarm.json   {version, backend, swarm_id, title, created_at, cwd, done}
//   board.jsonl  append-only posts {seq, agent, text, time, channel, to[], all?, kind?}
//   members.json {title, channels:{name:{archived}}, members:{name:{role, owner, agent_id, provider, ...}}}
//   state/<n>.json live state {hb, last_read_seq, activity, worktree?, branch?}
//   plan.json    written by the coordinator for the Overview tab
//   bin/<n>      wrapper so agents type `~/.paseo/swarms/<id>/bin/<n> post "..."`
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

// Resolved: bin wrappers bake ROOT in and run from any directory.
// Its own root and port, so a /swarm server and a /pswarm server never replace each other.
const ROOT = path.resolve(process.env.PSWARM_ROOT || path.join(os.homedir(), '.paseo', 'swarms'));
const SELF = fileURLToPath(import.meta.url);
const UI = path.join(path.dirname(SELF), '..', 'ui', 'index.html');
const SERVER_FILE = path.join(ROOT, 'server.json');
const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
const RESERVED = new Set(['all', 'coordinator', 'monitor', 'user', 'main']);
// A mention must start a word: "a/@b", "x@y.z" and "@2x" paths are not mentions.
const MENTION_RE = /(?:^|[^A-Za-z0-9_@#./-])@(#?[A-Za-z][A-Za-z0-9-]*)/g;
const ROLES = ['worker', 'verifier'];
// Paseo provider ids: "claude", "codex/gpt-5.4", "claude/claude-sonnet-5-5", "claude/claude-opus-4-8[1m]".
const PROVIDER_RE = /^[a-z0-9][a-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._:-]*(?:\[[A-Za-z0-9]+\])?)?$/;
const OPT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PASEO = process.env.PASEO_CLI || 'paseo';
// An added member with no join this long after its owner's latest add is reported as stopped.
const JOIN_MS = 3 * 60000;
const DEFAULT_PORT = 47232;
const TICK_MS = +process.env.PSWARM_TICK_MS || 5000; // delivery and monitor cadence
const PERMIT_GRACE_MS = +process.env.PSWARM_PERMIT_GRACE_MS || 30000; // a pending permission this old is reported
// Code version of this install: ensureServer replaces a running server whose code differs.
const VERSION = (() => {
  const h = crypto.createHash('sha1');
  for (const f of [SELF, UI]) {
    try {
      h.update(fs.readFileSync(f));
    } catch {}
  }
  return h.digest('hex').slice(0, 12);
})();

const now = () => Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (msg, code = 1) => {
  throw Object.assign(new Error(msg), { exitCode: code });
};
const tilde = (f) => (f.startsWith(os.homedir() + '/') ? '~' + f.slice(os.homedir().length) : f);

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      o._.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--') && a.length > 2) {
      const k = a.slice(2);
      const n = argv[i + 1];
      if (n === undefined || (n.startsWith('--') && n.length > 2)) o[k] = true;
      else {
        o[k] = n;
        i++;
      }
    } else o._.push(a);
  }
  return o;
}

function paths(id) {
  if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) fail('missing or invalid --swarm id');
  const dir = path.join(ROOT, id);
  const j = (f) => path.join(dir, f);
  return { id, dir, swarm: j('swarm.json'), board: j('board.jsonl'), members: j('members.json'), plan: j('plan.json'), state: j('state'), bin: j('bin'), lock: j('.lock'), monitor: j('monitor.json') };
}

const readJSON = (f, d = null) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return d;
  }
};
function writeJSON(f, v, mode = 0o644) {
  const t = `${f}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(t, JSON.stringify(v, null, 2), { mode });
  fs.renameSync(t, f);
}

// ponytail: mkdir lock + whole-file board scan per post; fine to a few thousand posts, move to sqlite past that.
// Each lock dir holds an owner token, so a holder only ever removes its own lock, and a stale steal
// (holder crashed, lock older than 10s) re-checks the owner it judged stale before removing it.
const SLEEPER = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => Atomics.wait(SLEEPER, 0, 0, ms);
const lockOwner = (dir) => {
  try {
    return fs.readFileSync(path.join(dir, 'owner'), 'utf8');
  } catch {
    return '';
  }
};
function unlock(dir, owner) {
  if (lockOwner(dir) !== owner) return;
  try {
    fs.rmSync(path.join(dir, 'owner'), { force: true });
    fs.rmdirSync(dir);
  } catch {}
}
// One stealer at a time, re-checking under the steal mutex: two waiters that both judged the same
// lock stale can no longer have the second one remove the fresh lock the first one's peer just took.
function steal(dir) {
  const m = `${dir}.steal`;
  try {
    fs.mkdirSync(m);
  } catch (e) {
    if (e.code === 'EEXIST' && now() - fs.statSync(m).mtimeMs > 30000) fs.rmdirSync(m); // a stealer crashed
    return;
  }
  try {
    if (now() - fs.statSync(dir).mtimeMs > 10000) unlock(dir, lockOwner(dir));
  } finally {
    fs.rmdirSync(m);
  }
}
function lock(dir, what = 'lock') {
  const me = `${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  for (let i = 0; ; i++) {
    try {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'owner'), me);
      return me;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (now() - fs.statSync(dir).mtimeMs > 10000) steal(dir);
      } catch {}
      if (i > 2000) fail(`${what} busy: ${dir}`);
      sleepSync(5 + Math.random() * 10);
    }
  }
}
function withLock(dir, fn, what) {
  const me = lock(dir, what);
  try {
    return fn();
  } finally {
    unlock(dir, me);
  }
}
const own = (o, k) => (o && Object.hasOwn(o, k) ? o[k] : undefined);

const boardText = (p) => {
  try {
    return fs.readFileSync(p.board, 'utf8');
  } catch {
    return '';
  }
};
const readBoard = (p) => parseBoard(boardText(p));
function parseBoard(txt) {
  const out = [];
  for (const line of txt.split('\n')) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch {}
  }
  return out;
}

function loadSwarm(p) {
  const swarm = readJSON(p.swarm);
  if (!swarm) fail(`no swarm at ${p.dir}`);
  return swarm;
}

const stateFile = (p, n) => path.join(p.state, `${n}.json`);
const getState = (p, n) => readJSON(stateFile(p, n));
function setState(p, n, patch) {
  // Locked: the server's delivery must not write back a cursor that a member's own read just moved.
  return withLock(`${stateFile(p, n)}.lock`, () => {
    const s = { ...(getState(p, n) || {}), ...patch, hb: now() };
    writeJSON(stateFile(p, n), s);
    return s;
  }, 'state lock');
}

const seesAll = (m) => m && (m.role === 'coordinator' || m.role === 'monitor');
function canSee(roster, name, channel) {
  if (!channel || channel === 'main') return true;
  const m = own(roster.members, name);
  return seesAll(m) || !!m?.channels?.includes(channel);
}

// Text inside `code`, ``code`` or ``` / ~~~ fences is quoted, not spoken: mentions there wake nobody.
// The UI's fmtText holds back the same spans, so what it highlights is what wakes.
const FENCE_RE = /(`{3,}|~{3,})[\s\S]*?(?:\1|$)/g;
const SPAN_RE = /(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g;
const spoken = (text) => text.replace(FENCE_RE, ' ').replace(SPAN_RE, ' ');

// The nearest live member up the owner chain: helpers of a killed member report to its owner.
function liveOwner(roster, name) {
  let o = own(roster.members, name)?.owner || 'coordinator';
  for (let i = 0; i < 32 && o !== 'coordinator' && own(roster.members, o)?.killed !== false; i++) o = own(roster.members, o)?.owner || 'coordinator';
  return own(roster.members, o)?.killed === false ? o : 'coordinator';
}

function resolveMentions(text, roster, channel = 'main') {
  // Group wakes (@all, @#channel, @prefix) never include the monitor; it is only reached by name.
  // Group wakes only reach members who can see the post's channel; a named member who cannot is
  // returned in `unseen` so post() can refuse instead of recording a wake that never arrives.
  const live = Object.entries(roster.members).filter(([n, m]) => !m.killed && m.role !== 'monitor' && canSee(roster, n, channel)).map(([n]) => n);
  const to = new Set();
  const unseen = new Set();
  let all = false;
  for (const [, raw] of spoken(text).matchAll(MENTION_RE)) {
    const t = raw.toLowerCase();
    const m = own(roster.members, t);
    if (t === 'all') {
      all = true;
      live.forEach((n) => to.add(n));
    } else if (t.startsWith('#')) {
      const ch = t.slice(1);
      for (const n of live) if (roster.members[n].channels?.includes(ch)) to.add(n);
    } else if (t === 'user') to.add(t);
    else if (m) {
      // A killed member's mail goes to whoever now owns its work, so "@owner [done]" from an orphaned helper still lands.
      const n = m.killed ? liveOwner(roster, t) : t;
      if (canSee(roster, n, channel)) to.add(n);
      else unseen.add(n);
    } else for (const n of live) if (n.startsWith(`${t}-`) && /^\d+$/.test(n.slice(t.length + 1))) to.add(n);
  }
  return { to: [...to], all, unseen: [...unseen] };
}

// opts.to: fixed recipients instead of parsing mentions (briefs). opts.unlimited: skip the rate limit.
function post(p, as, text, channel = 'main', extra = {}, opts = {}) {
  text = String(text ?? '').trim();
  if (!text) fail('empty post');
  if (text.length > 20000) fail('post too long (20000 chars max); write details to a file and cite its path');
  if (/(?:^|[^\w@])@#main\b/i.test(spoken(text))) fail('@#main is refused: everyone reads main, so mention members by name');
  return withLock(p.lock, () => {
    const roster = readJSON(p.members);
    if (channel !== 'main') {
      const ch = own(roster.channels, channel);
      if (!ch || ch.archived) fail(`no open channel #${channel}`);
      if (as !== 'user' && !canSee(roster, as, channel)) fail(`you cannot see #${channel}, so you would never read the replies; subscribe first: channel subscribe ${channel}`);
    }
    const txt = boardText(p);
    const board = parseBoard(txt);
    // The monitor and briefs are exempt: a burst of nudges or a batch of adds is legitimate.
    const recent = board.filter((m) => m.agent === as && m.kind !== 'brief' && now() - m.time < 10000);
    if (!opts.unlimited && as !== 'monitor' && recent.length >= 5) fail('posting too fast; slow down and retry');
    let { to, all, unseen } = opts.to ? { to: opts.to, all: false, unseen: [] } : resolveMentions(text, roster, channel);
    if (unseen.length) fail(`${unseen.map((n) => `@${n}`).join(' ')} cannot see #${channel}, so the mention would never reach them; post in main or subscribe them first`);
    // The monitor never reads, so naming it reaches no one. A user post left with nobody, or sent to the
    // workers of a finished swarm (never woken), also goes to the coordinator, who decides whether to reopen.
    to = to.filter((n) => n !== as && n !== 'monitor');
    if (as === 'user' && !to.includes('coordinator') && (!to.length || readJSON(p.swarm)?.done)) to = [...to, 'coordinator'];
    const msg = { seq: (board.at(-1)?.seq ?? 0) + 1, agent: as, text, time: now(), channel, to, ...(all && { all }), ...extra };
    // A torn last line (a writer killed mid-append) must not swallow this post.
    fs.appendFileSync(p.board, `${txt && !txt.endsWith('\n') ? '\n' : ''}${JSON.stringify(msg)}\n`);
    let reopened = false;
    if (as === 'coordinator') {
      const s = readJSON(p.swarm);
      const isDone = /^\[done\]/i.test(text);
      reopened = !isDone && !!s.done;
      if (isDone !== !!s.done) writeJSON(p.swarm, { ...s, done: isDone, ...(isDone && { done_seq: msg.seq }) });
    }
    return { ...msg, reopened };
  });
}

// ---------- Paseo ----------

// Runs the paseo CLI. The server strips the coordinator's PASEO_AGENT_* variables at spawn, so its
// sends come from the harness rather than from the coordinator.
const paseo = (...args) => execFileSync(PASEO, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
// The server's calls: asynchronous, so a slow daemon never stops it answering /api/ping (ensureServer
// replaces a server that stays deaf for about 16s), and bounded, so a hung call cannot stall every tick.
const execFileP = promisify(execFile);
const paseoAsync = async (...args) => (await execFileP(PASEO, args, { encoding: 'utf8', timeout: 20000 })).stdout;
// `paseo run` prints progress lines before its JSON.
const lastJSON = (out) => JSON.parse(out.slice(out.search(/^\{/m)));
const paseoErr = (e) => String(e.stderr || e.stdout || e.message).trim().split('\n').slice(-3).join(' ');

// id -> Paseo status ('running', 'idle', ...) for every live agent on this daemon; null if paseo is unreachable.
// Archived agents are absent. Cached briefly: the UI polls snapshots often. Inside the server only the
// tick refreshes it (refreshAgents), so no request ever waits on paseo.
// perms: agent id -> its pending permission prompt ({id, description, ...}). `paseo ls` reports an agent
// stuck on a prompt as plain 'running', so only `paseo permit ls` shows that it is waiting on a human.
let agentCache = { at: 0, map: null, perms: new Map() };
let serving = false;
const lsArgs = ['ls', '-g', '--background', '--json'];
const permArgs = ['permit', 'ls', '--json'];
const toMap = (out) => new Map(JSON.parse(out).map((a) => [a.id, a.status]));
const toPerms = (out) => new Map(JSON.parse(out).map((x) => [x.agentId, x]));
function paseoAgents() {
  if (serving || now() - agentCache.at < 2000) return agentCache.map;
  let map = null;
  let perms = new Map();
  try {
    map = toMap(paseo(...lsArgs));
  } catch {}
  try {
    perms = toPerms(paseo(...permArgs));
  } catch {}
  agentCache = { at: now(), map, perms };
  return map;
}
async function refreshAgents() {
  let map = null;
  let perms = new Map();
  try {
    map = toMap(await paseoAsync(...lsArgs));
  } catch {}
  try {
    perms = toPerms(await paseoAsync(...permArgs));
  } catch {}
  agentCache = { at: now(), map, perms };
}
// Paseo statuses: initializing, running, idle, error, closed. 'closed' is a stored agent with no loaded
// session (after a daemon restart, say); `paseo send` loads it, so it is woken like an idle one. A status
// this code does not know is treated the same way rather than read as busy forever.
const BUSY = new Set(['running', 'initializing']);
const wakeable = (ps) => typeof ps === 'string' && ps !== 'error' && !BUSY.has(ps);

// The calling agent's own launch settings, which `add` passes on to the agents it spawns.
function selfSettings() {
  const id = process.env.PASEO_AGENT_ID;
  if (!id) return {};
  try {
    const a = JSON.parse(paseo('inspect', id, '--json'));
    return { provider: a.Provider && a.Model ? `${a.Provider}/${a.Model}` : a.Provider, mode: a.Mode, thinking: a.Thinking };
  } catch {
    return {};
  }
}

// Spawns a member's Paseo agent and returns {agent_id, workspace_id?}. `ws` is how to place it:
// {workspace_id} reuses a workspace, {branch, base} branches a new worktree off base, {} shares swarm.cwd.
function spawnAgent(p, name, m, swarm, ws) {
  const prompt = `${m.prompt_prefix ? `${m.prompt_prefix}\n\n` : ''}You are "${name}", one member of an agent swarm. Before anything else, run this shell command and follow what it prints:\n${tilde(binPath(p, name))} join`;
  const args = ['run', '--no-wait', '--json', '--title', `pswarm ${name}`, '--label', `pswarm=${p.id}`, '--label', `pswarm-member=${name}`];
  if (m.provider) args.push('--provider', m.provider);
  if (m.mode) args.push('--mode', m.mode);
  if (m.thinking) args.push('--thinking', m.thinking);
  if (ws.workspace_id) args.push('--workspace', ws.workspace_id);
  else if (ws.branch) args.push('--cwd', swarm.cwd, '--new-workspace', 'worktree', '--worktree-mode', 'branch-off', '--new-branch', ws.branch, '--base', ws.base);
  else args.push('--cwd', swarm.cwd);
  let out;
  try {
    out = paseo(...args, prompt);
  } catch (e) {
    fail(`paseo run failed for ${name}: ${paseoErr(e)}${ws.branch ? dropWorktree(swarm, ws, String(e.stderr || '')) : ''}`);
  }
  const r = lastJSON(out);
  if (!r.agentId) fail(`paseo run returned no agent id for ${name}: ${out.trim().slice(0, 300)}`);
  if (!ws.branch) return { agent_id: r.agentId, workspace_id: ws.workspace_id || null };
  // `paseo run` prints the new workspace only as a human line on stderr; `paseo ls` records it per agent.
  let wsId = null;
  try {
    wsId = JSON.parse(paseo('ls', '-g', '--background', '--json')).find((a) => a.id === r.agentId)?.workspaceId || null;
  } catch {}
  return { agent_id: r.agentId, workspace_id: wsId };
}

// After a failed branch spawn, removes what that spawn created (`paseo run` creates the workspace before the
// agent and never rolls it back), so the same add can be retried. Only a workspace the run reported creating
// is touched, and its branch is deleted only while no worktree has it checked out and it has no commits of
// its own; the deletion is conditional on the tip that was checked.
function dropWorktree(swarm, ws, stderr) {
  const wsId = stderr.match(/Created workspace (wks_\w+)/)?.[1];
  if (!wsId) return '';
  try {
    paseo('workspace', 'archive', wsId);
  } catch (e) {
    return `\nLeft behind: workspace ${wsId} (${paseoErr(e)}) and branch ${ws.branch}; remove them before retrying.`;
  }
  const ref = `refs/heads/${ws.branch}`;
  const tip = tryGit(swarm.cwd, 'rev-parse', '--verify', '--quiet', ref);
  if (!tip) return '';
  // An unreadable worktree list counts as checked out: Paseo can report an archive whose teardown kept the directory.
  const list = tryGit(swarm.cwd, 'worktree', 'list', '--porcelain');
  const used = list === null || list.split('\n').includes(`branch ${ref}`);
  const own = tryGit(swarm.cwd, 'rev-list', '--count', `${ws.base}..${tip}`);
  if (used || own !== '0' || tryGit(swarm.cwd, 'update-ref', '-d', ref, tip) === null) return `\nLeft behind: branch ${ws.branch}; remove it before retrying.`;
  return '';
}

// A branch member whose workspace id was not recorded at add: its join recorded the worktree, Paseo's workspace there.
function findWorkspace(wt) {
  if (!wt) return null;
  const real = (f) => {
    try {
      return fs.realpathSync(f);
    } catch {
      return f;
    }
  };
  try {
    return JSON.parse(paseo('workspace', 'ls', '--background', '--json')).find((w) => real(w.cwd) === real(wt))?.workspaceId || null;
  } catch {
    return null;
  }
}

// Best effort: the member is already marked killed or replaced, so a failure is reported, not fatal.
function archiveAgent(id) {
  if (!id) return '';
  try {
    paseo('archive', id, '--force');
    agentCache.at = 0;
    return `archived its Paseo agent ${id.slice(0, 8)}`;
  } catch (e) {
    return `could not archive its Paseo agent ${id.slice(0, 8)} (${paseoErr(e)}); archive it with the Paseo archive_agent tool`;
  }
}

function memberStatus(m, s, t = now(), joinFrom = m.created_at, done = false, agents = paseoAgents()) {
  if (m.killed) return 'killed';
  // After the coordinator's [done] nobody has work left.
  if (done) return 'finished';
  if (m.role === 'monitor') return 'waiting';
  // Paseo knows whether the agent is mid-turn. Without it (paseo unreachable) a joined member reads as working.
  if (!agents) return s ? 'working' : 'starting';
  const ps = m.agent_id ? agents.get(m.agent_id) : undefined;
  // Absent from `paseo ls` means archived or deleted: nothing will ever wake it.
  if (ps === undefined || ps === 'error') return 'stopped';
  if (agentCache.perms.has(m.agent_id)) return 'blocked';
  if (BUSY.has(ps)) return s ? 'working' : 'starting';
  // An agent that went idle without joining failed to start. The clock runs from the owner's latest
  // add still waiting to join, since spawns follow a whole batch of adds.
  if (!s) return t - (joinFrom || 0) > JOIN_MS ? 'stopped' : 'starting';
  return 'waiting';
}

function snapshot(p) {
  const swarm = loadSwarm(p);
  const roster = readJSON(p.members);
  const board = readBoard(p);
  const t = now();
  const agents = paseoAgents();
  const states = Object.fromEntries(Object.keys(roster.members).map((n) => [n, getState(p, n)]));
  const batch = {};
  for (const [n, m] of Object.entries(roster.members)) if (!states[n] && !m.killed) batch[m.owner] = Math.max(batch[m.owner] || 0, m.created_at || 0);
  const members = Object.entries(roster.members).map(([name, m]) => {
    const s = states[name];
    const cursor = s?.last_read_seq ?? 0;
    let unread = 0;
    const pending = [];
    let posts = 0;
    let lastPost = 0;
    for (const x of board) {
      if (x.agent === name) {
        posts++;
        lastPost = x.time;
        continue;
      }
      if (x.seq <= cursor || !canSee(roster, name, x.channel)) continue;
      unread++;
      if (x.to?.includes(name)) pending.push(x.seq);
    }
    const status = memberStatus(m, s, t, batch[m.owner], !!swarm.done, agents);
    return {
      name, role: m.role, owner: m.owner, model: m.provider || 'inherit', workspace: m.workspace, wake_mode: m.wake_mode, agent_id: m.agent_id || null,
      channels: m.channels || [], killed: !!m.killed, created_at: m.created_at, brief_seq: m.brief_seq,
      status, cursor, unread, pending, posts, last_post: lastPost, permission: (m.agent_id && agentCache.perms.get(m.agent_id)) || null,
      activity: status === 'finished' ? 'finished' : s?.activity || '', activity_at: s?.activity_at || 0, branch: s?.branch || null,
    };
  });
  return { swarm, roster, board, members };
}

const ago = (time) => {
  const s = Math.max(0, Math.round((now() - time) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  return `${(s / 3600).toFixed(1)}h ago`;
};
const trunc = (s, n) => (s.length > n ? `${s.slice(0, n)}… (cut, read --seqs to see all)` : s);
function fmt(x, full = true) {
  const to = x.all ? ' → @all' : x.to?.length ? ` → ${x.to.map((n) => `@${n}`).join(' ')}` : '';
  const ch = x.channel && x.channel !== 'main' ? ` [#${x.channel}]` : '';
  return `#${x.seq} ${x.agent}${to}${ch} (${ago(x.time)}): ${full ? x.text : trunc(x.text, 300)}`;
}

function binPath(p, name) {
  return path.join(p.bin, name);
}
function writeBin(p, name) {
  fs.mkdirSync(p.bin, { recursive: true });
  const f = binPath(p, name);
  const q = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`; // sh single quotes: nothing inside expands
  const root = process.env.PSWARM_ROOT ? `PSWARM_ROOT=${q(ROOT)} ` : '';
  fs.writeFileSync(f, `#!/bin/sh\n${root}exec ${q(process.execPath)} ${q(SELF)} --swarm ${p.id} --as ${name} "$@"\n`, { mode: 0o755 });
  return f;
}

function readText(o, key) {
  if (typeof o[key] === 'string') return o[key];
  const pos = o._.join(' ').trim();
  if (pos && pos !== '-') return pos;
  if (process.stdin.isTTY) return '';
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function requireMember(p, as) {
  if (!as || typeof as !== 'string') fail('missing --as <member>');
  const roster = readJSON(p.members);
  const m = own(roster?.members, as);
  if (!m) fail(`${as} is not a member of swarm ${p.id}`);
  if (m.killed) fail(`${as} has been removed from the swarm (killed). Stop now and end your turn with a one-line final report.`, 3);
  return { roster, m };
}

function touch(p, as, patch = {}) {
  setState(p, as, patch);
}

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const tryGit = (cwd, ...args) => {
  try {
    return git(cwd, ...args);
  } catch {
    return null;
  }
};

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// ---------- server management ----------

// Resolves to the server's {ok, pid, root, version}, or null when nothing (or something else) answers.
function ping(port) {
  return new Promise((resolve) => {
    const q = http.get({ host: '127.0.0.1', port, path: '/api/ping', timeout: 800, agent: false }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => {
        try {
          resolve(res.statusCode === 200 ? JSON.parse(b) : null);
        } catch {
          resolve(null);
        }
      });
    });
    q.on('error', () => resolve(null));
    q.on('timeout', () => {
      q.destroy();
      resolve(null);
    });
  });
}

// The command line of a live pid, or '' (pids are reused, so a live pid alone proves nothing).
function procCmd(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || !alive(pid)) return '';
  try {
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}
const isServer = (pid) => /pswarm\.mjs['"]? serve\b/.test(procCmd(pid));
async function stopPid(pid) {
  try {
    process.kill(pid, 'SIGTERM');
  } catch {}
  for (let i = 0; i < 30 && alive(pid); i++) await sleep(100);
  if (alive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
}

// Only a server of this root, running this code, at the pid server.json names, is reused.
const current = (s, info) => !!info && info.root === ROOT && info.version === VERSION && info.pid === s.pid;

async function ensureServer() {
  const s = readJSON(SERVER_FILE);
  if (s && current(s, await ping(s.port))) return s;
  fs.mkdirSync(ROOT, { recursive: true });
  // One starter at a time: concurrent start/open calls would otherwise each spawn a server and monitor.
  const lockDir = path.join(ROOT, '.server-lock');
  const me = lock(lockDir, 'server start lock');
  try {
    const again = readJSON(SERVER_FILE);
    if (again) {
      let info = await ping(again.port);
      // A live server can be briefly deaf (a stale board lock blocks it for up to 10s), so give it
      // time before calling it hung; starting a twin would leave two monitors on one root.
      for (let i = 0; !info && isServer(again.pid) && i < 15; i++) {
        await sleep(1000);
        info = await ping(again.port);
      }
      if (current(again, info)) return again;
      // Ours but hung, or ours running older code (older servers answer a bare {ok}): replace it.
      // A server of another root answering on that port is left alone.
      const foreign = info?.root && (info.root !== ROOT || info.pid !== again.pid);
      if (isServer(again.pid) && !foreign) await stopPid(again.pid);
    }
    const logFile = path.join(ROOT, 'server.log');
    const log = fs.openSync(logFile, 'a');
    const env = { ...process.env };
    for (const k of ['PASEO_AGENT_ID', 'PASEO_AGENT_CWD', 'PASEO_WORKSPACE_ID']) delete env[k];
    const child = spawn(process.execPath, [SELF, 'serve'], { detached: true, stdio: ['ignore', log, log], env });
    child.unref();
    for (let i = 0; i < 60; i++) {
      await sleep(100);
      const n = readJSON(SERVER_FILE);
      if (n && n.pid === child.pid && current(n, await ping(n.port))) return n;
    }
    fail(`UI server did not start; see ${logFile}`);
  } finally {
    unlock(lockDir, me);
  }
}
// The UI link carries a one-time pairing code, never the server token: the page trades the code for the
// token (POST /api/pair) and keeps the token in localStorage, so a link left in a transcript, log or tool
// call is dead after its first use or PAIR_MS, whichever comes first.
const PAIR_DIR = path.join(ROOT, 'pairs');
const PAIR_MS = 15 * 60000;
function uiUrl(s, id) {
  fs.mkdirSync(PAIR_DIR, { recursive: true, mode: 0o700 });
  for (const f of fs.readdirSync(PAIR_DIR)) {
    try {
      if (now() - fs.statSync(path.join(PAIR_DIR, f)).mtimeMs > PAIR_MS) fs.unlinkSync(path.join(PAIR_DIR, f));
    } catch {}
  }
  const code = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(path.join(PAIR_DIR, code), '', { mode: 0o600, flag: 'wx' });
  return `http://127.0.0.1:${s.port}/?swarm=${encodeURIComponent(id)}#pair=${code}`;
}

// ---------- commands ----------

async function cmdStart(o) {
  const title = typeof o.title === 'string' ? o.title : o._.join(' ') || 'Swarm';
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const id = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}-${crypto.randomBytes(2).toString('hex')}`;
  const p = paths(id);
  // The coordinator is woken by `paseo send` to its own agent id, so it must be a Paseo agent. Both refusals
  // come before anything is written, and point Claude Code users to /swarm, which needs no Paseo.
  const agentId = process.env.PASEO_AGENT_ID;
  const toSwarm = process.env.CLAUDECODE === '1' ? '\nThis is Claude Code (CLAUDECODE=1), so use /swarm instead: npx skills add RoryDotGG/skills --skill swarm' : '';
  if (!agentId) fail(`/pswarm needs a Paseo agent with the paseo CLI, and PASEO_AGENT_ID is not set here, so nothing was started.${toSwarm || '\nStart it from an agent running in Paseo.'}`, 2);
  try {
    paseo('inspect', agentId, '--json');
  } catch (e) {
    fail(`/pswarm cannot reach Paseo through \`${PASEO}\` (PASEO_CLI; ${paseoErr(e)}), so nothing was started.${toSwarm || '\nCheck that Paseo is running and its CLI is on PATH, then try again.'}`, 2);
  }
  const s = await ensureServer(); // first, so a failed server start leaves no orphan swarm behind
  fs.mkdirSync(p.state, { recursive: true });
  const t = now();
  writeJSON(p.swarm, { version: 1, backend: 'local', swarm_id: id, title, created_at: t, cwd: o.cwd || process.cwd(), done: false });
  const base = { owner: null, workspace: 'inherit', wake_mode: 'mentions', channels: [], created_at: t, killed: false };
  writeJSON(p.members, { title, channels: {}, members: { coordinator: { ...base, role: 'coordinator', agent_id: agentId }, monitor: { ...base, role: 'monitor', owner: 'coordinator' } } });
  fs.writeFileSync(p.board, '');
  writeBin(p, 'coordinator');
  touch(p, 'coordinator', { activity: 'planning the split' });
  const coord = tilde(binPath(p, 'coordinator'));
  console.log(`Swarm ${id} started: "${title}"
UI:          ${uiUrl(s, id)}
             (one-time link, valid 15 minutes; \`open --swarm ${id}\` prints a fresh one)
Your board:  ${coord} <command>   (you are "coordinator")
Plan file:   ${tilde(p.plan)}
Next: add workers with \`${coord} add --name <name> <<'EOF' ... brief ... EOF\` (add spawns each Paseo agent),
write the plan file, open the UI, then end your turn. Posts for you arrive as messages from Paseo.`);
}

// Each provider's mode that runs without stopping for approval. Paseo has no such default for every provider:
// Codex's default mode `auto` ("Default Permissions") asks before anything outside its sandbox, so a Codex
// member spawned without a mode waits silently on a prompt.
const UNATTENDED = { claude: 'auto', codex: 'auto-review', antigravity: 'full-access' };
// Modes that stop for approval, flagged at spawn so an inherited one is not a surprise.
const ASKING = { claude: ['default', 'acceptEdits', 'plan'], codex: ['auto'], antigravity: ['default', 'accept-edits', 'auto', 'plan'] };
const family = (v) => String(v || '').split('/')[0];

// Launch settings for a member: flags win, otherwise the fallback's (the caller's or the member's recorded)
// provider, mode and thinking. Mode and thinking ids are per provider, so they are inherited only within
// the same provider; a member on another provider gets that provider's unattended mode.
function launchSettings(o, fallback) {
  const pick = (k, re, from) => {
    const v = o[k] === undefined ? from[k] : String(o[k]);
    if (v !== undefined && v !== null && v !== '' && !re.test(v)) fail(`--${k} "${v}" is not a valid Paseo ${k}`);
    return v || null;
  };
  const provider = pick('provider', PROVIDER_RE, fallback);
  const from = family(provider) === family(fallback.provider) ? fallback : {};
  let mode = pick('mode', OPT_RE, from);
  if (!mode && provider) {
    mode = UNATTENDED[family(provider)] || null;
    if (!mode) fail(`no known unattended mode for provider ${family(provider)}; pass --mode with one that runs without approval prompts (ids from inspect_provider)`);
  }
  if (ASKING[family(provider)]?.includes(mode)) console.log(`Note: mode ${mode} on ${family(provider)} stops for approval prompts; the swarm stalls on each one until you answer it in Paseo.`);
  return { provider, mode, thinking: pick('thinking', OPT_RE, from) };
}

// A member killed meanwhile keeps its record, so its name stays reserved and its agent is told it was removed.
function removeMember(p, name) {
  const killed = withLock(p.lock, () => {
    const r = readJSON(p.members);
    if (r.members[name]?.killed) return true;
    delete r.members[name];
    writeJSON(p.members, r);
    return false;
  });
  if (!killed) fs.rmSync(binPath(p, name), { force: true });
}

function setMember(p, name, patch) {
  withLock(p.lock, () => {
    const r = readJSON(p.members);
    Object.assign(r.members[name], patch);
    writeJSON(p.members, r);
  });
}

// While `paseo run` runs for a member, members.json marks it spawning, so a second respawn is refused
// instead of replacing the same old agent twice. A mark older than any run can take is left by a crash.
const SPAWN_MS = 5 * 60000;
const spawning = (m) => !!m.spawning && now() - m.spawning < SPAWN_MS;

// Records a freshly spawned agent, unless the member was killed while `paseo run` ran. Kill archived only the
// agent it saw (the old one, or the new one if that joined first), so both are archived here if still live.
function claimAgent(p, name, patch, old) {
  const killed = withLock(p.lock, () => {
    const r = readJSON(p.members);
    const m = r.members[name];
    if (!m || m.killed) return true;
    Object.assign(m, patch);
    delete m.spawning;
    writeJSON(p.members, r);
    return false;
  });
  if (!killed) return;
  agentCache.at = 0;
  const live = paseoAgents();
  // The new agent exists (run just returned it), so it is always archived; `ls` may not list it yet.
  const gone = [patch.agent_id, old !== patch.agent_id && live?.has(old) !== false && old].filter(Boolean).map(archiveAgent);
  fail(`${name} was killed while its Paseo agent was spawning${gone.length ? `; ${gone.join('; ')}` : ''}.`);
}

async function cmdAdd(p, as, o) {
  const { roster } = requireMember(p, as);
  const swarm = loadSwarm(p);
  const name = String(o.name || '').toLowerCase();
  if (!NAME_RE.test(name)) fail('name must be short, lowercase letters, digits or -, starting with a letter');
  if (RESERVED.has(name)) fail(`"${name}" is reserved`);
  const existing = own(roster.members, name);
  if (existing) fail(existing.killed ? `"${name}" was killed; killed names cannot be reused` : `"${name}" already exists`);
  const brief = readText(o, 'brief').trim();
  if (!brief) fail('a brief is required: pass --brief "..." or a heredoc on stdin');
  const role = o.role || 'worker';
  if (!ROLES.includes(role)) fail(`role must be ${ROLES.join(' or ')}`);
  const workspace = o.workspace || 'inherit';
  if (!['inherit', 'branch'].includes(workspace)) fail('workspace must be inherit or branch');
  const wake = o.wake || 'mentions';
  if (!['mentions', 'any'].includes(wake)) fail('wake must be mentions or any');
  const channels = typeof o.channels === 'string' ? o.channels.split(',').map((c) => c.trim()).filter(Boolean) : [];
  for (const c of channels) if (!own(roster.channels, c) || roster.channels[c].archived) fail(`no open channel #${c}; create it first`);
  const settings = launchSettings(o, selfSettings());
  const prefix = typeof o['prompt-prefix'] === 'string' ? o['prompt-prefix'].trim() : '';
  // A branch member gets a new worktree branched off whatever the swarm's checkout has checked out now.
  let ws = {};
  if (workspace === 'branch') {
    const base = tryGit(swarm.cwd, 'symbolic-ref', '--short', 'HEAD');
    if (!base) fail(`${swarm.cwd} is not on a branch, so there is nothing to branch a worktree off or land into`);
    const branch = `pswarm-${p.id.slice(-4)}-${name}`;
    if (tryGit(swarm.cwd, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`)) fail(`branch ${branch} already exists; delete it or pick another name`);
    ws = { branch, base };
  }
  withLock(p.lock, () => {
    const r = readJSON(p.members);
    if (own(r.members, name)) fail(`"${name}" already exists`);
    r.members[name] = { role, owner: as, ...settings, prompt_prefix: prefix, workspace, wake_mode: wake, channels, created_at: now(), killed: false, spawning: now() };
    writeJSON(p.members, r);
  });
  writeBin(p, name);
  // The brief goes up before the agent exists, so its join always finds it. It wakes only the new member
  // (names of peers in it are for reading). If it cannot be posted the member is rolled back.
  let msg;
  try {
    msg = post(p, as, `@${name} ${brief}`, 'main', { kind: 'brief', request_id: crypto.randomUUID() }, { to: [name], unlimited: true });
  } catch (e) {
    removeMember(p, name);
    throw e;
  }
  setMember(p, name, { brief_seq: msg.seq });
  let agent;
  try {
    // A finished swarm's server may have exited, and a retry after a failed reopening add no longer reopens,
    // so every add brings back a server that is not answering before the spawn can fail. A live server of this
    // root is kept whatever its code version, so two installs sharing a root never replace each other.
    const srv = readJSON(SERVER_FILE);
    const info = srv && (await ping(srv.port));
    if (info?.root !== ROOT || info.pid !== srv.pid) await ensureServer();
    agent = spawnAgent(p, name, readJSON(p.members).members[name], swarm, ws);
  } catch (e) {
    removeMember(p, name);
    fail(`${e.message}\nNothing was kept except brief #${msg.seq} on the board, which no one will read; fix the cause and run the same add again.`);
  }
  claimAgent(p, name, agent);
  touch(p, as);
  if (msg.reopened) console.log('This add reopened the finished swarm (the monitor is active again; post [done] to finish).');
  const how = [settings.provider || 'default provider', settings.mode && `mode ${settings.mode}`, settings.thinking && `thinking ${settings.thinking}`].filter(Boolean).join(', ');
  console.log(`Added ${name} (${role}, workspace ${workspace}${ws.branch ? ` on new branch ${ws.branch} off ${ws.base}` : ''}); brief posted as #${msg.seq}.
Spawned Paseo agent ${agent.agent_id} (${how})${agent.workspace_id ? ` in workspace ${agent.workspace_id}` : ''}. It joins on its own; nothing else to do.`);
}

function protocolText(p, as, m, swarm, roster) {
  const b = tilde(binPath(p, as));
  const others = Object.entries(roster.members).filter(([n, x]) => n !== as && !x.killed && x.role !== 'monitor').map(([n, x]) => `${n} (${x.role})`).join(', ');
  const ws = m.workspace === 'branch'
    ? 'You run in your own git worktree on your own branch. Touch only your slice\'s files so it merges cleanly. Commit your work there before you post [done], and name the branch and commit in the post; the coordinator merges it with land. If you are asked to resolve a conflict, merge the named branch into yours, resolve, commit and post [done] again.'
    : 'You share the working copy with other members. Touch only the files your brief gives you. Do not commit unless your brief says so.';
  const roleRule = m.role === 'verifier'
    ? '\n- You are a verifier: read diffs, run the checks, and report findings to the author by #seq. Never fix anything yourself.'
    : '';
  return `You are "${as}" (${m.role}), one agent in the swarm "${swarm.title}". You report to @${m.owner || 'coordinator'}.
Members: ${others || 'none yet'}.
Working directory of the swarm: ${swarm.cwd}
Everyone coordinates only through one shared, append-only board. Your board command is
  ${b}
Shell state does not persist between shell calls, so type the full path every time:
  ${b} post "text"                 post; for long or quoted text use: ${b} post <<'EOF' ... EOF
  ${b} read [--seqs 4,9] [--by name] [--since N] [--all]   (only a plain read moves your cursor)
  ${b} act "running tests"         set your one-line activity shown in the UI (cheap, use it at milestones)
  ${b} status                      roster with live states
  ${b} add --name <helper> <<'EOF' brief EOF    only if you truly need a helper (it spawns a Paseo agent)
Rules:
- Refer to earlier posts by #seq; never re-quote them. Post results, not "ok", "on it", greetings or thanks.
- @name wakes that member and costs it a turn: it is a doorbell, never a CC. @all wakes everyone; almost never use it.
  @fix wakes fix-1..fix-N. @#channel wakes a channel's subscribers. A name in \`backticks\` wakes nobody.
- When your slice is finished, post exactly one result: @${m.owner || 'coordinator'} [done] <what changed, files, how you verified it>.
- If you are blocked: @${m.owner || 'coordinator'} [blocked] <what you need>. If only the human can decide: @coordinator [needs-you] <question>.
- To show a screenshot in the progress reel, put a line "Screenshot: /absolute/path.png | caption" in a post.
- ${ws}${roleRule}
- Never wait, poll or sleep for replies. After a post that ends your current piece of work, end your turn.
  Posts that concern you arrive later as a new message starting "[pswarm]"; act on them, then end your turn again.
- If a command says you have been removed or the swarm is finished, end your turn with a one-line final report.`;
}

async function cmdJoin(p, as) {
  const { roster, m } = requireMember(p, as);
  const swarm = loadSwarm(p);
  const board = readBoard(p);
  const prev = getState(p, as);
  const head = board.at(-1)?.seq ?? 0;
  const brief = board.find((x) => x.seq === m.brief_seq);
  console.log(protocolText(p, as, m, swarm, roster));
  // A branch member records where it works, so land can merge it later. If the worktree isolation did not
  // happen, it would edit the shared copy, so it is told to stop instead.
  const ws = {};
  if (m.workspace === 'branch') {
    const wt = tryGit(process.cwd(), 'rev-parse', '--show-toplevel');
    const branch = wt && tryGit(wt, 'symbolic-ref', '--short', 'HEAD');
    const shared = !!wt && wt === tryGit(swarm.cwd, 'rev-parse', '--show-toplevel');
    if (wt && branch && !shared) Object.assign(ws, { worktree: wt, branch });
    else console.log(`\nSTOP: your workspace is branch, but you are ${shared ? 'in the shared working copy' : !wt ? 'not in a git repository' : 'on a detached HEAD'} (${process.cwd()}). Do not edit anything. Post: @${m.owner || 'coordinator'} [blocked] no worktree of my own, then end your turn.`);
  }
  // `add` records the agent id it spawned; a join from another agent (a manual respawn) takes the name over.
  const id = process.env.PASEO_AGENT_ID;
  if (id && id !== m.agent_id) setMember(p, as, { agent_id: id });
  if (prev) {
    // A replacement instance (model switch or revival after a crash) resumes from the old cursor.
    touch(p, as, { activity: 'rejoined', ...ws });
    console.log(`\nYou are a fresh instance of ${as} replacing an earlier one; its conversation is gone.
Your earlier posts: ${tilde(binPath(p, as))} read --by ${as} --all
Your brief was #${m.brief_seq}. Your cursor is #${prev.last_read_seq ?? 0}; run read to see what you have not read yet.`);
    if (brief) console.log(`\nYour brief:\n${fmt(brief)}`);
    return;
  }
  // Everything delivery would have woken it for: mentions, and with --wake any every visible post but others' briefs.
  const later = board.filter((x) => x.seq > (m.brief_seq ?? head) && x.agent !== as && canSee(roster, as, x.channel) && (x.to?.includes(as) || (m.wake_mode === 'any' && x.kind !== 'brief')));
  setState(p, as, { last_read_seq: head, joined_at: now(), activity: 'reading the brief', ...ws });
  console.log(`\nYour brief:\n${brief ? fmt(brief) : '(missing; ask @coordinator)'}`);
  if (later.length) console.log(`\nPosts for you since the brief:\n${later.map((x) => fmt(x)).join('\n')}`);
  console.log(`\nStart now. Your cursor is #${head}.`);
}

// Member commands bring back a server that died or exited (on a finished swarm, say), since nothing else
// would and wakes and stall alerts stop with it. Any live server of this root is kept, whatever its code
// version: two installs sharing a root must not keep replacing each other (start and open do upgrades).
async function reviveServer() {
  try {
    const s = readJSON(SERVER_FILE);
    const info = s && (await ping(s.port));
    if (info?.root === ROOT && info.pid === s.pid) return;
    await ensureServer();
  } catch (e) {
    console.error(`warning: ${e.message}; posts wake nobody until \`open --swarm <id>\` starts the server`);
  }
}

async function cmdPost(p, as, o) {
  requireMember(p, as);
  const msg = post(p, as, readText(o, 'text'), typeof o.channel === 'string' ? o.channel : 'main');
  touch(p, as);
  await reviveServer();
  const swarm = readJSON(p.swarm);
  const note = as !== 'coordinator' ? '' : swarm.done ? '; swarm marked finished' : msg.reopened ? '; this reopened the finished swarm (the monitor is active again; post [done] to finish)' : '';
  console.log(`posted #${msg.seq}${msg.to.length ? ` → ${msg.to.map((n) => `@${n}`).join(' ')}` : ' (no one woken)'}${note}`);
}

async function cmdRead(p, as, o) {
  const { roster } = requireMember(p, as);
  const board = readBoard(p);
  const st = getState(p, as);
  const cursor = st?.last_read_seq ?? 0;
  let posts = board.filter((x) => canSee(roster, as, x.channel));
  // A filtered view hides posts, so it must never move the cursor past them.
  const filteredView = typeof o.by === 'string' || (typeof o.channel === 'string' && o.channel !== '*');
  if (typeof o.channel === 'string' && o.channel !== '*') posts = posts.filter((x) => (x.channel || 'main') === o.channel);
  if (typeof o.by === 'string') posts = posts.filter((x) => x.agent === o.by);
  const limit = Math.min(+o.limit || 200, 200);
  let forward = false;
  if (typeof o.seqs === 'string') {
    const want = new Set(o.seqs.split(',').map((s) => +s.replace('#', '')));
    posts = posts.filter((x) => want.has(x.seq));
  } else if (o.all) {
    posts = posts.filter((x) => x.seq > (+o.since || 0));
  } else {
    const since = o.since !== undefined ? +o.since : cursor;
    const fresh = posts.filter((x) => x.seq > since);
    if (fresh.length || o.since !== undefined) {
      posts = fresh;
      // --since above the cursor skips (cursor, since]; only a gap-free, unfiltered read advances it.
      forward = !filteredView && since <= cursor;
    } else {
      console.log(filteredView
        ? `(no matching posts after #${cursor}; last ${Math.min(20, posts.length)} matching posts; a plain read shows all unread)`
        : `(nothing unread after #${cursor}; last ${Math.min(20, posts.length)} posts)`);
      posts = posts.slice(-20);
    }
  }
  const shown = posts.slice(0, limit);
  console.log(shown.map((x) => fmt(x)).join('\n') || '(no posts)');
  if (posts.length > limit) console.log(`… ${posts.length - limit} more: read --since ${shown.at(-1).seq}`);
  const max = shown.at(-1)?.seq ?? 0;
  if (!forward && max > cursor && !o.seqs && !o.all) console.log(`(your cursor stays at #${cursor}; a plain read shows what you have not read)`);
  if (forward && max > cursor) advanceCursor(p, as, max);
  else touch(p, as);
  if (o.status) await cmdStatus(p, as, true);
  else await reviveServer();
}

// Paseo delivery replaces /swarm's blocking wait: the server sends an idle member the posts that concern it
// (mentions, or every post in its channels with --wake any) as a new turn, and moves its cursor past them.
// Returns the message to send, or null when nothing concerns it.
function inbox(p, name, m, roster, board, cursor) {
  const fresh = board.filter((x) => x.seq > cursor && x.agent !== name && canSee(roster, name, x.channel));
  // A brief wakes only the member it was written for, even one that wakes on any post.
  const relevant = fresh.filter((x) => x.to?.includes(name) || (m.wake_mode === 'any' && x.kind !== 'brief'));
  if (!relevant.length) return null;
  const rel = new Set(relevant.map((x) => x.seq));
  const lines = fresh.length > 40
    ? [...relevant.map((x) => fmt(x)), `(+${fresh.length - relevant.length} other posts; read --since ${cursor} to see them)`]
    : fresh.map((x) => fmt(x, rel.has(x.seq)));
  const b = tilde(binPath(p, name));
  const text = `[pswarm] New board posts for "${name}" in swarm "${roster.title}":
${lines.join('\n')}

Your cursor is now #${fresh.at(-1).seq}. Act on the posts above with your board command ${b} (post, read, status, ...). When that piece is finished, post the result and end your turn; never wait or poll for replies.`;
  return { text, next: fresh.at(-1).seq, last: relevant.at(-1).seq };
}

// Moves a member's cursor forward only, under its state lock: delivery and the member's own read race.
function advanceCursor(p, n, seq, patch = {}) {
  withLock(`${stateFile(p, n)}.lock`, () => {
    const s = getState(p, n) || {};
    writeJSON(stateFile(p, n), { ...s, ...patch, last_read_seq: Math.max(s.last_read_seq ?? 0, seq), hb: now() });
  }, 'state lock');
}

// `${swarm}/${member}/${agent}` -> last seq this server sent to that agent. It is the lower bound of the next
// prompt, so a cursor write that keeps failing after an accepted send resends nothing; a restarted server
// may wake once more (a duplicate beats a lost wake).
const sentUpTo = new Map();
// ponytail: one `paseo send` per idle member per tick, retried every tick on failure; add backoff if a daemon outage floods the log.
async function deliver(p) {
  const board = readBoard(p);
  for (const name of Object.keys(readJSON(p.members)?.members || {})) {
    // Re-read for each member: an earlier send may have been slow, and the swarm finished or the roster changed meanwhile.
    const roster = readJSON(p.members);
    const rm = own(roster.members, name);
    // After [done] only the coordinator is woken (by user posts); workers are finished.
    if (!rm || rm.killed || rm.role === 'monitor' || !rm.agent_id || (readJSON(p.swarm)?.done && rm.role !== 'coordinator')) continue;
    // Not mid-turn: a running agent reads the board itself, and a queued send would start a stale extra turn.
    if (!wakeable(paseoAgents()?.get(rm.agent_id))) continue;
    // Not before it has joined: join prints the brief and every later mention itself.
    const st = getState(p, name);
    if (!st) continue;
    const cursor = st.last_read_seq ?? 0;
    const key = `${p.id}/${name}/${rm.agent_id}`;
    const box = inbox(p, name, rm, roster, board, Math.max(cursor, sentUpTo.get(key) ?? 0));
    if (box) {
      const f = path.join(p.dir, `.deliver-${name}.txt`);
      try {
        fs.writeFileSync(f, box.text, { mode: 0o600 });
        await paseoAsync('send', rm.agent_id, '--behavior', 'queue', '--no-wait', '--prompt-file', f);
      } catch (e) {
        console.error(new Date().toISOString(), `delivery to ${name} (${rm.agent_id}) in ${p.id} failed:`, paseoErr(e));
        await refreshAgents();
        continue;
      } finally {
        fs.rmSync(f, { force: true });
      }
      sentUpTo.set(key, box.next);
    }
    // The cursor moves only after Paseo accepted the send, so a server dying mid-send leaves the posts to be
    // sent again. A member respawned (or being respawned) since keeps them: they reached the old agent.
    // The check and the write run under the members lock, which respawn takes to mark and swap the agent,
    // so neither can land in between. Lock order is members, then state; nothing takes them the other way.
    const upTo = sentUpTo.get(key) ?? 0;
    if (upTo <= cursor) continue;
    try {
      withLock(p.lock, () => {
        // `spawning` is respawn's mark while `paseo run` runs; one older than 5 minutes was left by a crash.
        const cur = own(readJSON(p.members).members, name);
        if (cur?.agent_id !== rm.agent_id || now() - (cur.spawning || 0) < 5 * 60000) return;
        advanceCursor(p, name, upTo, box ? { activity: `reading #${box.last}` } : {});
      });
    } catch (e) {
      console.error(new Date().toISOString(), `cursor update for ${name} in ${p.id} failed (retried next tick):`, e.message);
    }
    // A send can be slow, and the statuses read before it may be stale for the members still to come.
    if (box) await refreshAgents();
  }
}

// A member whose Paseo agent is gone (archived, deleted, errored) or never joined cannot be woken by delivery.
const needsRevive = (m) => m.role !== 'monitor' && m.role !== 'coordinator' && m.status === 'stopped' && m.pending.length > 0;

async function cmdStatus(p, as, quiet = false) {
  if (!quiet) requireMember(p, as);
  const { swarm, members, board } = snapshot(p);
  const rows = members.map((m) => [m.name, m.role, m.status, m.model, m.branch ? `branch ${m.branch}` : m.workspace, `${m.posts}p`, `${m.unread} unread`, m.pending.length ? `mentions #${m.pending.join(',#')}` : '', m.activity]);
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
  console.log(`swarm "${swarm.title}" ${swarm.done ? '(finished)' : '(active)'}, head #${board.at(-1)?.seq ?? 0}, last post ${board.length ? ago(board.at(-1).time) : 'never'}`);
  for (const r of rows) console.log(r.map((c, i) => String(c).padEnd(w[i])).join('  ').trimEnd());
  const revive = members.filter(needsRevive);
  if (revive.length) console.log(`Stopped with unread mentions; their Paseo agent is gone or never joined, so revive each with \`respawn --name <n>\`: ${revive.map((m) => `${m.name} (#${m.pending.at(-1)})`).join(', ')}`);
  const blocked = members.filter((m) => m.status === 'blocked');
  if (blocked.length) console.log(`Blocked on a Paseo permission prompt only the user can answer (in Paseo): ${blocked.map((m) => `${m.name} (${String(m.permission.description || m.permission.name).slice(0, 120)})`).join('; ')}`);
  if (!quiet) touch(p, as);
  await reviveServer();
}

async function editMember(p, fn) {
  return withLock(p.lock, () => {
    const r = readJSON(p.members);
    const out = fn(r);
    writeJSON(p.members, r);
    return out;
  });
}

async function cmdKill(p, as, o) {
  requireMember(p, as);
  const name = String(o.name || o._[0] || '');
  const { heir, helpers, agentId } = await editMember(p, (r) => {
    const t = own(r.members, name);
    if (!t) fail(`no member ${name}`);
    if (['coordinator', 'monitor'].includes(name)) fail(`${name} cannot be killed`);
    if (as !== 'coordinator' && t.owner !== as) fail(`only ${t.owner === 'coordinator' ? 'the coordinator' : `the coordinator or ${t.owner}`} can kill ${name}`);
    t.killed = true;
    t.killed_at = now();
    // Its live helpers move to its own owner, who now gets their reports and nudges.
    const to = liveOwner(r, name);
    const moved = Object.entries(r.members).filter(([, m]) => m.owner === name && !m.killed).map(([n, m]) => ((m.owner = to), n));
    return { heir: to, helpers: moved, agentId: t.agent_id };
  });
  touch(p, as);
  const kids = helpers.length ? ` Its helpers (${helpers.join(', ')}) now report to ${heir}; mentions of ${name} reach ${heir}.` : ` Mentions of ${name} now reach ${heir}.`;
  // Archiving the agent leaves its worktree and branch, so land still works after a kill.
  const gone = archiveAgent(agentId);
  console.log(`Killed ${name}; the name cannot be reused${gone ? `; ${gone}` : ''}.${kids}`);
}

// Replaces a member's Paseo agent: revives one whose agent is gone, or switches its provider, mode or
// thinking (unset flags keep the recorded ones). The new agent joins in the same workspace and resumes
// from the member's cursor; the old one, if still there, is archived.
async function cmdRespawn(p, as, o) {
  requireMember(p, as);
  const swarm = loadSwarm(p);
  const name = String(o.name || o._[0] || '');
  const t = own(readJSON(p.members).members, name);
  if (!t || t.killed || ['coordinator', 'monitor'].includes(name)) fail(`no live worker ${name}`);
  if (as !== 'coordinator' && t.owner !== as) fail(`only the coordinator or ${t.owner} can respawn ${name}`);
  const settings = launchSettings(o, t);
  const wsId = t.workspace_id || (t.workspace === 'branch' ? findWorkspace(getState(p, name)?.worktree) : null);
  if (t.workspace === 'branch' && !wsId) fail(`cannot find ${name}'s own workspace (none recorded, and no Paseo workspace at the worktree its join recorded), so a new agent would land in the shared copy; respawn refused`);
  // Under the lock: the agent this respawn displaces is the one recorded now, and only one respawn runs at a time.
  const old = withLock(p.lock, () => {
    const r = readJSON(p.members);
    const m = r.members[name];
    if (!m || m.killed) fail(`no live worker ${name}`);
    if (spawning(m)) fail(`${name} is already being spawned; check status once that finishes`);
    m.spawning = now();
    writeJSON(p.members, r);
    return m.agent_id;
  });
  // New agent first: a failed spawn leaves the member, its settings and its old agent as they were.
  let agent;
  try {
    agent = spawnAgent(p, name, { ...t, ...settings }, swarm, wsId ? { workspace_id: wsId } : {});
  } catch (e) {
    setMember(p, name, { spawning: undefined });
    throw e;
  }
  claimAgent(p, name, { ...settings, ...agent }, old);
  const gone = old === agent.agent_id ? '' : archiveAgent(old);
  touch(p, as);
  console.log(`Respawned ${name} as Paseo agent ${agent.agent_id} (${[settings.provider || 'default provider', settings.mode && `mode ${settings.mode}`].filter(Boolean).join(', ')})${gone ? `; ${gone}` : ''}. It rejoins from its cursor on its own.`);
}

async function cmdTitle(p, as, o) {
  requireMember(p, as);
  if (as !== 'coordinator') fail('only the coordinator can set the title');
  const title = o._.join(' ').trim();
  if (!title) fail('pass a title');
  await editMember(p, (r) => {
    r.title = title;
  });
  writeJSON(p.swarm, { ...readJSON(p.swarm), title });
  touch(p, as);
  console.log(`title set: ${title}`);
}

async function cmdChannel(p, as, o) {
  requireMember(p, as);
  const [op, rawName] = o._;
  const ch = String(rawName || '').toLowerCase();
  const target = String(o.name || as);
  const out = await editMember(p, (r) => {
    r.channels ||= {};
    if (op === 'list') return Object.entries(r.channels).map(([n, c]) => `#${n}${c.archived ? ' (archived)' : ''}: ${Object.entries(r.members).filter(([, m]) => m.channels?.includes(n)).map(([mn]) => mn).join(', ') || 'no subscribers'}`).join('\n') || '(no channels; everyone is in main)';
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(ch) || ch === 'main') fail('channel names are lowercase letters, digits or -, start with a letter, and cannot be main');
    if (op === 'create') {
      if (own(r.channels, ch)) fail(`#${ch} exists`);
      r.channels[ch] = { created_by: as, created_at: now(), archived: false };
      return `created #${ch}`;
    }
    const c = own(r.channels, ch);
    if (!c) fail(`no channel #${ch}`);
    if (op === 'archive') {
      if (as !== 'coordinator' && c.created_by !== as) fail(`only the coordinator or ${c.created_by} can archive #${ch}`);
      c.archived = true;
      return `archived #${ch}`;
    }
    const m = own(r.members, target);
    if (!m) fail(`no member ${target}`);
    if (target !== as && as !== 'coordinator' && m.owner !== as) fail(`you cannot change ${target}'s channels`);
    m.channels ||= [];
    if (op === 'subscribe') {
      if (c.archived) fail(`#${ch} is archived`);
      if (!m.channels.includes(ch)) m.channels.push(ch);
      return `${target} subscribed to #${ch}`;
    }
    if (op === 'unsubscribe') {
      m.channels = m.channels.filter((c) => c !== ch);
      return `${target} unsubscribed from #${ch}`;
    }
    fail('usage: channel create|subscribe|unsubscribe|archive <name> [--name member] | channel list');
  });
  touch(p, as);
  console.log(out);
}

// Merges each branch member's committed work into the branch checked out at the swarm's cwd, one
// --no-ff merge per member in add order. A conflict is aborted and reported, so the repository is never
// left mid-merge; the member resolves it in its own worktree and land runs again.
function cmdLand(p, as, o) {
  requireMember(p, as);
  if (as !== 'coordinator') fail('only the coordinator can land branches');
  const swarm = loadSwarm(p);
  const repo = tryGit(swarm.cwd, 'rev-parse', '--show-toplevel');
  if (!repo) fail(`${swarm.cwd} is not a git repository, so there is nothing to land into`);
  const target = tryGit(repo, 'symbolic-ref', '--short', 'HEAD') || 'HEAD';
  const dry = !!o['dry-run'];
  if (!dry && git(repo, 'status', '--porcelain', '--untracked-files=no')) fail(`${repo} has uncommitted changes; commit or stash them, then land again`);
  const want = typeof o.name === 'string' ? o.name.split(',').map((n) => n.trim()).filter(Boolean) : null;
  const roster = readJSON(p.members);
  const members = Object.entries(roster.members).sort((a, b) => (a[1].created_at || 0) - (b[1].created_at || 0));
  const rows = [];
  const done = { merged: [], conflict: [], skipped: [] };
  for (const [n, m] of members) {
    if (want ? !want.includes(n) : m.workspace !== 'branch') continue;
    const st = getState(p, n);
    const br = st?.branch;
    const skip = (why) => (rows.push(`${n}: ${why}`), done.skipped.push(n));
    if (!br) {
      skip('no branch recorded (it has not joined from its own worktree)');
      continue;
    }
    if (!tryGit(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${br}`)) {
      skip(`branch ${br} not found`);
      continue;
    }
    if (st.worktree && fs.existsSync(st.worktree) && tryGit(st.worktree, 'status', '--porcelain', '--untracked-files=no')) {
      skip(`uncommitted changes in ${st.worktree}; ask @${n} to commit, then land again`);
      continue;
    }
    const ahead = +git(repo, 'rev-list', '--count', `HEAD..refs/heads/${br}`);
    if (!ahead) {
      rows.push(`${n}: ${br} has nothing new for ${target}`);
      continue;
    }
    if (dry) {
      rows.push(`${n}: would merge ${br} (${ahead} commit${ahead === 1 ? '' : 's'})`);
      continue;
    }
    try {
      git(repo, 'merge', '--no-ff', '--no-edit', '-m', `Land ${n} (${br}) from swarm "${swarm.title}"`, `refs/heads/${br}`);
      rows.push(`${n}: merged ${br} (${ahead} commit${ahead === 1 ? '' : 's'})`);
      done.merged.push(n);
    } catch (e) {
      const files = (tryGit(repo, 'diff', '--name-only', '--diff-filter=U') || '').split('\n').filter(Boolean);
      tryGit(repo, 'merge', '--abort');
      done.conflict.push(n);
      rows.push(files.length
        ? `${n}: conflicts with ${target} in ${files.join(', ')}; merge aborted. Ask @${n} to run \`git merge ${target}\` in its worktree, resolve, commit and post [done], then land again`
        : `${n}: merge of ${br} failed: ${String(e.stderr || e.message).trim().split('\n')[0]}`);
    }
  }
  touch(p, as);
  console.log(rows.join('\n') || '(no branch members to land)');
  if (dry || !(done.merged.length + done.conflict.length + done.skipped.length)) return;
  // Names without @, so the record on the board wakes nobody.
  const list = (k) => done[k].join(', ') || 'none';
  post(p, 'coordinator', `Landed into ${target}: merged ${list('merged')}; conflicts ${list('conflict')}; skipped ${list('skipped')}.`, 'main', {}, { unlimited: true });
  if (done.merged.length) console.log(`\nNext: run the project's checks in ${repo} (or have a verifier do it) before you post [done].`);
}

async function cmdAct(p, as, o) {
  requireMember(p, as);
  const text = o._.join(' ').trim().slice(0, 140);
  touch(p, as, { activity: text, activity_at: now() });
  console.log('ok');
  await reviveServer();
}

async function cmdOpen(o) {
  const p = paths(o.swarm);
  loadSwarm(p);
  console.log(uiUrl(await ensureServer(), p.id));
}

async function cmdStop() {
  const s = readJSON(SERVER_FILE);
  if (!s?.pid || !isServer(s.pid)) return console.log('no UI server is running');
  await stopPid(s.pid);
  console.log(`stopped the UI server and monitor (pid ${s.pid}); \`open --swarm <id>\` starts it again`);
}

function listSwarms() {
  let dirs = [];
  try {
    dirs = fs.readdirSync(ROOT, { withFileTypes: true }).filter((d) => d.isDirectory() && /^[A-Za-z0-9_-]+$/.test(d.name));
  } catch {}
  const out = [];
  for (const d of dirs) {
    // One corrupt swarm dir must not break the list, the picker or every monitor tick.
    try {
      const p = paths(d.name);
      const s = readJSON(p.swarm);
      if (!s || typeof s !== 'object') continue;
      const board = readBoard(p);
      const r = readJSON(p.members);
      if (!r?.members || typeof r.members !== 'object') continue;
      out.push({ id: d.name, title: s.title, created_at: s.created_at, done: !!s.done, cwd: s.cwd, members: Object.keys(r.members).length, posts: board.length, last_time: board.at(-1)?.time || s.created_at });
    } catch {}
  }
  return out.sort((a, b) => b.last_time - a.last_time);
}

// ---------- monitor (deterministic, runs inside the UI server) ----------

let ticking = false;
async function monitorTick() {
  if (ticking) return;
  ticking = true;
  try {
    await refreshAgents();
    for (const s of listSwarms()) {
      // One broken swarm must not stop the others from being watched.
      try {
        await monitorSwarm(s);
      } catch (e) {
        console.error(new Date().toISOString(), `monitor tick failed for ${s.id}:`, e.stack || e);
      }
    }
  } catch (e) {
    console.error(new Date().toISOString(), 'monitor tick failed:', e.stack || e);
  } finally {
    ticking = false;
  }
}

async function monitorSwarm(s) {
  const p = paths(s.id);
  // Stall watching stops 12h after the last post; delivery never does, so an old mention to a member that
  // was busy (or closed) all that time still reaches it once it can be woken.
  // ponytail: snapshot of every swarm per tick, like listSwarms' board reads; skip quiet old swarms if roots grow large.
  const old = now() - s.last_time > 12 * 3600000;
  // Delivery runs even for a finished swarm: a user post to the coordinator must still reach it.
  if (!old) setState(p, 'monitor', { activity: s.done ? 'dormant: swarm finished' : 'delivering posts, watching for stalls' });
  await deliver(p);
  if (old) return;
  // Fresh, since delivery may have taken a while: a [done] posted meanwhile silences stall and nudge.
  const snap = snapshot(p);
  if (snap.swarm.done) return;
  const live = snap.members.filter((m) => m.status !== 'killed' && m.role !== 'monitor');
  const workers = live.filter((m) => m.role !== 'coordinator');
  const real = snap.board.filter((x) => x.agent !== 'monitor');
  const last = real.at(-1);
  if (!workers.length || !last) return;
  const mon = readJSON(p.monitor, { alerts: {}, nudged: {} });
  // Saved after every post, so a failure part-way never makes the next tick repeat what was already sent.
  const save = () => writeJSON(p.monitor, mon);
  for (const m of workers) {
    if (!needsRevive(m)) continue;
    const seq = m.pending.at(-1);
    const x = snap.board.find((y) => y.seq === seq);
    if (mon.nudged[m.name] === seq || now() - x.time < 60000) continue;
    const why = m.cursor === 0 && !m.posts ? 'it never joined' : 'its Paseo agent is gone (archived, deleted or errored)';
    // The owner ran the add, so the owner is the one who can respawn it.
    post(p, 'monitor', `@${liveOwner(snap.roster, m.name)} [nudge] ${m.name} has unread mentions (#${m.pending.join(', #')}) but ${why}. Revive it: respawn --name ${m.name}.`);
    mon.nudged[m.name] = seq;
    save();
  }
  // A permission prompt only a human can answer: tell the user once per prompt. The grace period leaves room
  // for prompts that an auto-reviewer or a quick human answer clears on its own.
  const seen = {};
  for (const m of live) {
    const x = m.permission;
    if (!x?.id) continue;
    const first = (seen[x.id] = mon.permits?.[x.id] ?? now());
    if (first === true || now() - first < PERMIT_GRACE_MS) continue;
    post(p, 'monitor', `@user [needs-you] ${m.name} is stuck on a Paseo permission prompt: ${String(x.description || x.name || 'approval needed').slice(0, 300)} Answer it in Paseo, or respawn ${m.name} with an unattended --mode.`, 'main', { kind: 'permission', about: m.name });
    seen[x.id] = true;
    mon.permits = seen;
    save();
  }
  mon.permits = seen;
  const busy = live.some((m) => m.status === 'working' || m.status === 'starting');
  if (!busy && now() - last.time > 90000) {
    const sig = `${live.map((m) => `${m.name}:${m.status}`).join(',')}@${last.seq}`;
    // Alerts are capped per situation; situations from older posts are dropped, flips between
    // situations since the same post keep their own counts.
    mon.alerts = Object.fromEntries(Object.entries(mon.alerts || {}).filter(([k]) => k.endsWith(`@${last.seq}`)));
    const a = mon.alerts[sig] || { n: 0, at: 0 };
    const lastAlert = Math.max(0, ...Object.values(mon.alerts).map((v) => v.at));
    if (a.n < 3 && now() - lastAlert > (lastAlert ? 10 * 60000 : 0)) {
      const by = (st) => live.filter((m) => m.status === st).map((m) => m.name).join(', ') || 'none';
      post(p, 'monitor', `@coordinator [stall] Nobody is working and the job is not finished. Last post #${last.seq} by ${last.agent} (${ago(last.time)}). Waiting: ${by('waiting')}. Stopped: ${by('stopped')}. Hand out the next task, respawn stopped members, or post [done].`);
      mon.alerts[sig] = { n: a.n + 1, at: now() };
    }
  }
  save();
}

// ---------- HTTP server ----------

function send(res, code, body, headers = {}) {
  const isStr = typeof body === 'string' || Buffer.isBuffer(body);
  res.writeHead(code, { 'Content-Type': isStr ? 'text/plain; charset=utf-8' : 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(isStr ? body : JSON.stringify(body));
}

const IMG = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
// Same pattern as fmtText() in ui/index.html.
const SHOT_RE = /(?:^|\n)Screenshot: (\/[^\n|]+?)\s*(?:\|\s*([^\n]*))?(?=\n|$)/g;
const shotPaths = (text) => [...text.matchAll(SHOT_RE)].map((m) => m[1]);

const ASK_RE = /^(?:\s*@[\w#-]+)*\s*\[needs-you\]/i;
// Facts the Overview needs from the whole board, since the page only loads the latest 200 posts.
// asks: posts waiting on the human (an @user mention or a [needs-you] report). One is answered by a later
// user post addressed to its author or to whoever it was sent to (a [needs-you] goes via the coordinator),
// or dropped once its author posts again without asking (it moved on).
function boardSummary(board) {
  const last = {};
  const mentioned = {};
  const briefs = {};
  const shots = [];
  let asks = [];
  for (const x of board) {
    if (x.agent === 'user') {
      const to = new Set(x.to || []);
      asks = asks.filter((a) => !to.has(a.agent) && !a.to.some((n) => to.has(n)));
    } else {
      asks = asks.filter((a) => a.agent !== x.agent);
      // The monitor's permission report is the blocked member's ask: that member's next post clears it.
      if (x.kind === 'permission' && x.about) asks.push({ seq: x.seq, agent: x.about, time: x.time, text: x.text.slice(0, 300), to: [] });
      else if (x.to?.includes('user') || ASK_RE.test(x.text)) asks.push({ seq: x.seq, agent: x.agent, time: x.time, text: x.text.slice(0, 300), to: (x.to || []).filter((n) => n !== 'user') });
    }
    last[x.agent] = { seq: x.seq, time: x.time, text: x.text.slice(0, 400) };
    for (const n of x.to || []) mentioned[n] = x.seq;
    if (x.kind === 'brief' && x.to?.length === 1) briefs[x.to[0]] ??= x.text.replace(/^@\S+\s*/, '').split('\n')[0].slice(0, 300);
    for (const m of x.text.matchAll(SHOT_RE)) shots.push({ seq: x.seq, agent: x.agent, time: x.time, path: m[1], caption: m[2] || '' });
  }
  return { last, mentioned, briefs, shots, asks };
}

const safeEq = (a, b) => {
  const x = Buffer.from(typeof a === 'string' ? a : '');
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

async function handle(req, res, token) {
  // DNS rebinding guard: a page on evil.example resolving to 127.0.0.1 sends Host: evil.example, so only
  // the loopback names this server is reached by are served. Every read endpoint relies on this.
  const lp = req.socket.localPort;
  if (![`127.0.0.1:${lp}`, `localhost:${lp}`].includes(req.headers.host)) return send(res, 403, { error: 'forbidden host' });
  const u = new URL(req.url, 'http://127.0.0.1');
  const q = u.searchParams;
  if (u.pathname === '/api/ping') return send(res, 200, { ok: true, pid: process.pid, root: ROOT, version: VERSION });
  if (u.pathname === '/' || u.pathname === '/index.html') {
    return send(res, 200, fs.readFileSync(UI), { 'Content-Type': 'text/html; charset=utf-8' });
  }
  if (!u.pathname.startsWith('/api/')) return send(res, 404, 'not found');
  // A browser POST always carries Origin; one from another site (or another localhost port) is refused.
  const origin = req.headers.origin;
  if (req.method === 'POST' && origin && origin !== `http://${req.headers.host}`) return send(res, 403, { error: 'forbidden' });
  if (u.pathname === '/api/pair' && req.method === 'POST') {
    // Single use: of two racing trades, only the one whose unlink succeeds gets the token.
    const code = String(req.headers['x-swarm-pair'] || '');
    let fresh = false;
    if (/^[0-9a-f]{32}$/.test(code)) {
      try {
        const f = path.join(PAIR_DIR, code);
        fresh = now() - fs.statSync(f).mtimeMs < PAIR_MS;
        fs.unlinkSync(f);
      } catch {
        fresh = false;
      }
    }
    return fresh ? send(res, 200, { token }) : send(res, 403, { error: 'expired' });
  }
  // Every other endpoint, reads included, needs the token: the board, plans and screenshots are the
  // user's data, and other local users and processes can reach 127.0.0.1 too. <img> cannot send headers,
  // so /api/file alone also takes it as ?t=.
  const given = req.headers['x-swarm-token'] || (u.pathname === '/api/file' ? q.get('t') : '');
  if (!safeEq(given, token)) return send(res, 401, { error: 'locked' });
  if (u.pathname === '/api/swarms') return send(res, 200, { swarms: listSwarms() });
  let p;
  try {
    p = paths(q.get('swarm'));
  } catch {
    return send(res, 400, { error: 'bad swarm id' });
  }
  if (!fs.existsSync(p.swarm)) return send(res, 404, { error: 'no such swarm' });

  if (u.pathname === '/api/swarm' && req.method === 'GET') {
    const { swarm, roster, board, members } = snapshot(p);
    const sinceRaw = q.get('since');
    const since = sinceRaw && Number.isFinite(+sinceRaw) ? +sinceRaw : -1;
    const messages = since < 0 ? board.slice(-200) : board.filter((x) => x.seq > since);
    const body = { script: tilde(SELF), swarm, title: roster.title, channels: roster.channels || {}, members, plan: readJSON(p.plan), head: board.at(-1)?.seq ?? 0, first_seq: board[0]?.seq ?? 0, total: board.length, summary: boardSummary(board), messages };
    const json = JSON.stringify(body);
    const etag = `"${crypto.createHash('sha1').update(json).digest('hex').slice(0, 16)}"`;
    if (req.headers['if-none-match'] === etag) return send(res, 304, '', { ETag: etag });
    return send(res, 200, json, { 'Content-Type': 'application/json', ETag: etag });
  }
  if (u.pathname === '/api/messages') {
    const before = +q.get('before') || Infinity;
    const limit = Math.max(1, Math.min(Math.floor(+q.get('limit')) || 200, 500));
    return send(res, 200, { messages: readBoard(p).filter((x) => x.seq < before).slice(-limit) });
  }
  if (u.pathname === '/api/raw') {
    const rd = (f) => {
      try {
        return fs.readFileSync(f, 'utf8');
      } catch {
        return '';
      }
    };
    return send(res, 200, { 'swarm.json': rd(p.swarm), 'members.json': rd(p.members), 'board.jsonl': rd(p.board), 'plan.json': rd(p.plan) });
  }
  if (u.pathname === '/api/file') {
    // Only images that a post flagged on its own "Screenshot: <path>" line are served, parsed exactly as
    // the UI parses them, and only if the file the path really resolves to (after symlinks) is an image.
    const f = q.get('path') || '';
    const type = IMG[path.extname(f).toLowerCase()];
    const listed = readBoard(p).some((x) => shotPaths(x.text).includes(f));
    if (!type || !listed || !path.isAbsolute(f)) return send(res, 404, 'not found');
    let real;
    try {
      real = fs.realpathSync(f);
      if (!fs.statSync(real).isFile()) throw new Error('not a file');
    } catch {
      return send(res, 404, 'not found');
    }
    if (!IMG[path.extname(real).toLowerCase()]) return send(res, 404, 'not found');
    return send(res, 200, fs.readFileSync(real), { 'Content-Type': type });
  }
  if (u.pathname === '/api/post' && req.method === 'POST') {
    // Bytes first, decoded once: a multibyte character split across chunks must not become U+FFFD.
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > 100000) return send(res, 413, { error: 'too large' });
    }
    try {
      const msg = post(p, 'user', JSON.parse(Buffer.concat(chunks).toString('utf8')).text);
      return send(res, 200, { ok: true, seq: msg.seq, to: msg.to });
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }
  return send(res, 404, { error: 'not found' });
}

async function cmdServe(o) {
  fs.mkdirSync(ROOT, { recursive: true });
  const prev = readJSON(SERVER_FILE);
  if (prev?.pid && prev.pid !== process.pid && isServer(prev.pid)) fail(`a swarm server already runs for ${ROOT} (pid ${prev.pid}, port ${prev.port}); stop that pid first`);
  // The token survives restarts, so open tabs and stored tokens keep working; server.json is owner-only.
  const token = /^[0-9a-f]{32}$/.test(prev?.token) ? prev.token : crypto.randomBytes(16).toString('hex');
  let lastHit = now();
  const server = http.createServer((req, res) => {
    lastHit = now();
    handle(req, res, token).catch((e) => {
      console.error(new Date().toISOString(), req.url.replace(/([?&]t=)[^&]*/, '$1redacted'), e.stack || e);
      if (!res.headersSent) send(res, 500, { error: e.message });
    });
  });
  const listen = (port) => new Promise((ok, bad) => {
    server.once('error', bad);
    server.listen(port, '127.0.0.1', () => ok(server.address().port));
  });
  let port;
  try {
    port = await listen(+o.port || DEFAULT_PORT);
  } catch {
    port = await listen(0);
  }
  writeJSON(SERVER_FILE, { port, pid: process.pid, token, started_at: now(), version: VERSION }, 0o600);
  console.log(new Date().toISOString(), `swarm UI on http://127.0.0.1:${port}/ (pid ${process.pid})`);
  serving = true;
  setInterval(monitorTick, TICK_MS);
  monitorTick();
  // Not a resident service: with every swarm finished and no page or command calling for IDLE_EXIT_MS, it
  // exits. start, open, an add that reopens a swarm and a member's post, read, status or act start it again.
  const idleMs = +process.env.SWARM_IDLE_EXIT_MS || 30 * 60000;
  setInterval(() => {
    if (now() - lastHit < idleMs || listSwarms().some((s) => !s.done)) return;
    console.log(new Date().toISOString(), 'no active swarm and no requests; exiting');
    process.exit(0);
  }, Math.min(60000, idleMs));
}

// ---------- main ----------

const HELP = `usage: pswarm.mjs <command> [--swarm ID --as NAME] ...
  start --title T [--cwd DIR]     create a swarm (you become coordinator) and start the UI server; needs PASEO_AGENT_ID
  open --swarm ID                 print a one-time UI link (starts the server if needed)
  list                            list swarms
  add --name N [--role worker|verifier] [--workspace inherit|branch] [--provider P] [--mode M] [--thinking T]
      [--wake mentions|any] [--channels a,b] [--prompt-prefix TEXT] <<brief     posts the brief and spawns a Paseo agent
  join | post TEXT [--channel c] | read [--seqs 4,9] [--by N] [--since N] [--all] | status | act TEXT
  kill --name N                   remove a member for good and archive its Paseo agent
  respawn --name N [--provider P] [--mode M] [--thinking T]   replace its Paseo agent; it resumes from its cursor
  title TEXT | land [--name a,b] [--dry-run] | channel create|subscribe|unsubscribe|archive NAME [--name member] | channel list
  serve [--port P]                run the UI server, delivery and stall monitor in the foreground
  stop                            stop the UI server and monitor`;

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const cmd = o._.shift();
  if (!cmd || cmd === 'help' || o.help) return console.log(HELP);
  if (cmd === 'start') return cmdStart(o);
  if (cmd === 'serve') return cmdServe(o);
  if (cmd === 'open') return cmdOpen(o);
  if (cmd === 'stop') return cmdStop();
  if (cmd === 'list') return console.log(listSwarms().map((s) => `${s.id}  ${s.done ? 'finished' : 'active  '}  ${s.posts} posts  ${s.title}`).join('\n') || '(no swarms)');
  const p = paths(o.swarm);
  loadSwarm(p);
  const as = typeof o.as === 'string' ? o.as : '';
  const table = { add: cmdAdd, join: cmdJoin, post: cmdPost, read: cmdRead, status: cmdStatus, kill: cmdKill, respawn: cmdRespawn, title: cmdTitle, channel: cmdChannel, act: cmdAct, land: cmdLand };
  if (!table[cmd]) fail(`unknown command ${cmd}\n${HELP}`);
  return table[cmd](p, as, o);
}

main().catch((e) => {
  console.error(e.exitCode ? e.message : e.stack || e.message);
  process.exit(e.exitCode || 1);
});
