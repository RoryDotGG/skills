#!/usr/bin/env node
// swarm: file-backed board, roster and wake engine for the /swarm skill, plus the live UI server.
// State lives in ~/.claude/swarms/<id>/ (override with SWARM_ROOT):
//   swarm.json   {version, backend, swarm_id, title, created_at, cwd, done}
//   board.jsonl  append-only posts {seq, agent, text, time, channel, to[], all?, kind?}
//   members.json {title, channels:{name:{archived}}, members:{name:{role, owner, model, workspace, ...}}}
//   state/<n>.json live state written only by that member's own commands {phase, hb, last_read_seq, activity}
//   plan.json    written by the coordinator for the Overview tab
//   bin/<n>      wrapper so agents type `~/.claude/swarms/<id>/bin/<n> post "..."`
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = process.env.SWARM_ROOT || path.join(os.homedir(), '.claude', 'swarms');
const SELF = fileURLToPath(import.meta.url);
const UI = path.join(path.dirname(SELF), '..', 'ui', 'index.html');
const SERVER_FILE = path.join(ROOT, 'server.json');
const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
const RESERVED = new Set(['all', 'coordinator', 'monitor', 'user', 'main']);
const MENTION_RE = /(?:^|[^A-Za-z0-9_@#.-])@(#?[A-Za-z][A-Za-z0-9-]*)/g;
const WAIT_DEFAULT_S = 570; // fits under the Bash tool's 600000 ms ceiling
const IDLE_LIMIT = 3; // consecutive empty waits before a worker is told to stop (~28 min)
const HB_FRESH_MS = 20000;
const QUIET_MS = 15 * 60000;
const DEFAULT_PORT = 47231;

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
function writeJSON(f, v) {
  const t = `${f}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(t, JSON.stringify(v, null, 2));
  fs.renameSync(t, f);
}

// ponytail: mkdir lock + whole-file board scan per post; fine to a few thousand posts, move to sqlite past that.
async function withLock(p, fn) {
  for (let i = 0; ; i++) {
    try {
      fs.mkdirSync(p.lock);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (now() - fs.statSync(p.lock).mtimeMs > 10000) fs.rmdirSync(p.lock);
      } catch {}
      if (i > 2000) fail(`board lock busy: ${p.lock}`);
      await sleep(5 + Math.random() * 10);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      fs.rmdirSync(p.lock);
    } catch {}
  }
}

function readBoard(p) {
  let txt;
  try {
    txt = fs.readFileSync(p.board, 'utf8');
  } catch {
    return [];
  }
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
  const s = { ...(getState(p, n) || {}), ...patch, hb: now() };
  writeJSON(stateFile(p, n), s);
  return s;
}

const seesAll = (m) => m && (m.role === 'coordinator' || m.role === 'monitor');
function canSee(roster, name, channel) {
  if (!channel || channel === 'main') return true;
  const m = roster.members[name];
  return seesAll(m) || !!m?.channels?.includes(channel);
}

function resolveMentions(text, roster) {
  // Group wakes (@all, @#channel, @prefix) never include the monitor; it is only reached by name.
  const live = Object.entries(roster.members).filter(([, m]) => !m.killed && m.role !== 'monitor').map(([n]) => n);
  const to = new Set();
  let all = false;
  for (const [, raw] of text.matchAll(MENTION_RE)) {
    const t = raw.toLowerCase();
    if (t === 'all') {
      all = true;
      live.forEach((n) => to.add(n));
    } else if (t.startsWith('#')) {
      const ch = t.slice(1);
      for (const n of live) if (roster.members[n].channels?.includes(ch)) to.add(n);
    } else if (roster.members[t] || t === 'user') to.add(t);
    else for (const n of live) if (n.startsWith(`${t}-`) && /^\d+$/.test(n.slice(t.length + 1))) to.add(n);
  }
  return { to: [...to], all };
}

async function post(p, as, text, channel = 'main', extra = {}) {
  text = String(text ?? '').trim();
  if (!text) fail('empty post');
  if (text.length > 20000) fail('post too long (20000 chars max); write details to a file and cite its path');
  if (/(?:^|[^\w@])@#main\b/i.test(text)) fail('@#main is refused: everyone reads main, so mention members by name');
  return withLock(p, () => {
    const roster = readJSON(p.members);
    if (channel !== 'main') {
      const ch = roster.channels?.[channel];
      if (!ch || ch.archived) fail(`no open channel #${channel}`);
    }
    const board = readBoard(p);
    const recent = board.filter((m) => m.agent === as && now() - m.time < 10000);
    if (recent.length >= 5) fail('posting too fast; slow down and retry');
    let { to, all } = resolveMentions(text, roster);
    to = to.filter((n) => n !== as);
    if (as === 'user' && !to.length) to = ['coordinator'];
    const msg = { seq: (board.at(-1)?.seq ?? 0) + 1, agent: as, text, time: now(), channel, to, ...(all && { all }), ...extra };
    fs.appendFileSync(p.board, `${JSON.stringify(msg)}\n`);
    if (as === 'coordinator') {
      const s = readJSON(p.swarm);
      const isDone = /^\[done\]/i.test(text);
      if (isDone !== !!s.done) writeJSON(p.swarm, { ...s, done: isDone, ...(isDone && { done_seq: msg.seq }) });
    }
    return msg;
  });
}

function memberStatus(m, s, t = now()) {
  if (m.killed) return 'killed';
  if (!s) return 'starting';
  if (s.phase === 'waiting') return t - s.hb < HB_FRESH_MS ? 'waiting' : 'stopped';
  if (s.phase === 'left') return 'stopped';
  return t - s.hb > QUIET_MS ? 'quiet' : 'working';
}

function snapshot(p) {
  const swarm = loadSwarm(p);
  const roster = readJSON(p.members);
  const board = readBoard(p);
  const t = now();
  const members = Object.entries(roster.members).map(([name, m]) => {
    const s = getState(p, name);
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
    return {
      name, role: m.role, owner: m.owner, model: m.model, workspace: m.workspace, wake_mode: m.wake_mode,
      channels: m.channels || [], killed: !!m.killed, created_at: m.created_at, brief_seq: m.brief_seq,
      status: memberStatus(m, s, t), cursor, unread, pending, posts, last_post: lastPost,
      activity: s?.activity || '', activity_at: s?.activity_at || 0,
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
  const root = process.env.SWARM_ROOT ? `SWARM_ROOT="${ROOT}" ` : '';
  fs.writeFileSync(f, `#!/bin/sh\n${root}exec "${process.execPath}" "${SELF}" --swarm ${p.id} --as ${name} "$@"\n`, { mode: 0o755 });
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
  const m = roster?.members?.[as];
  if (!m) fail(`${as} is not a member of swarm ${p.id}`);
  if (m.killed) fail(`${as} has been removed from the swarm (killed). Stop now and end your turn with a one-line final report.`, 3);
  return { roster, m };
}

function touch(p, as, patch = {}) {
  const s = getState(p, as);
  // A background wait owns the waiting phase; other commands by the same member mark it working.
  setState(p, as, { phase: 'working', ...patch, ...(s?.phase === 'left' && { idle_waits: 0 }) });
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// ---------- server management ----------

function ping(port) {
  return new Promise((resolve) => {
    const q = http.get({ host: '127.0.0.1', port, path: '/api/ping', timeout: 800 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    q.on('error', () => resolve(false));
    q.on('timeout', () => {
      q.destroy();
      resolve(false);
    });
  });
}

async function ensureServer() {
  const s = readJSON(SERVER_FILE);
  if (s && (await ping(s.port))) return s;
  fs.mkdirSync(ROOT, { recursive: true });
  const logFile = path.join(ROOT, 'server.log');
  const log = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [SELF, 'serve'], { detached: true, stdio: ['ignore', log, log], env: process.env });
  child.unref();
  for (let i = 0; i < 60; i++) {
    await sleep(100);
    const n = readJSON(SERVER_FILE);
    if (n && n.pid === child.pid && (await ping(n.port))) return n;
  }
  fail(`UI server did not start; see ${logFile}`);
}
const uiUrl = (s, id) => `http://127.0.0.1:${s.port}/?swarm=${encodeURIComponent(id)}#token=${s.token}`;

// ---------- commands ----------

async function cmdStart(o) {
  const title = typeof o.title === 'string' ? o.title : o._.join(' ') || 'Swarm';
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const id = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}-${crypto.randomBytes(2).toString('hex')}`;
  const p = paths(id);
  fs.mkdirSync(p.state, { recursive: true });
  const t = now();
  writeJSON(p.swarm, { version: 1, backend: 'local', swarm_id: id, title, created_at: t, cwd: o.cwd || process.cwd(), done: false });
  const base = { owner: null, model: 'inherit', workspace: 'inherit', wake_mode: 'mentions', channels: [], created_at: t, killed: false };
  writeJSON(p.members, { title, channels: {}, members: { coordinator: { ...base, role: 'coordinator' }, monitor: { ...base, role: 'monitor', owner: 'coordinator' } } });
  fs.writeFileSync(p.board, '');
  writeBin(p, 'coordinator');
  touch(p, 'coordinator', { activity: 'planning the split' });
  const s = await ensureServer();
  const coord = tilde(binPath(p, 'coordinator'));
  console.log(`Swarm ${id} started: "${title}"
UI:          ${uiUrl(s, id)}
Your board:  ${coord} <command>   (you are "coordinator")
Plan file:   ${tilde(p.plan)}
Next: add workers with \`${coord} add --name <name> <<'EOF' ... brief ... EOF\`, spawn each with the Agent call it prints,
write the plan file, open the UI, then park with \`${coord} wait --timeout 0\` as a background Bash command.`);
}

async function cmdAdd(p, as, o) {
  const { roster } = requireMember(p, as);
  const name = String(o.name || '').toLowerCase();
  if (!NAME_RE.test(name)) fail('name must be short, lowercase letters, digits or -, starting with a letter');
  if (RESERVED.has(name)) fail(`"${name}" is reserved`);
  if (roster.members[name]) fail(roster.members[name].killed ? `"${name}" was killed; killed names cannot be reused` : `"${name}" already exists`);
  const brief = readText(o, 'brief').trim();
  if (!brief) fail('a brief is required: pass --brief "..." or a heredoc on stdin');
  const role = o.role || 'worker';
  const workspace = o.workspace || 'inherit';
  if (!['inherit', 'branch'].includes(workspace)) fail('workspace must be inherit or branch');
  const wake = o.wake || 'mentions';
  if (!['mentions', 'any'].includes(wake)) fail('wake must be mentions or any');
  const channels = typeof o.channels === 'string' ? o.channels.split(',').map((c) => c.trim()).filter(Boolean) : [];
  for (const c of channels) if (!roster.channels?.[c] || roster.channels[c].archived) fail(`no open channel #${c}; create it first`);
  const model = typeof o.model === 'string' ? o.model : 'inherit';
  await withLock(p, () => {
    const r = readJSON(p.members);
    if (r.members[name]) fail(`"${name}" already exists`);
    r.members[name] = { role, owner: as, model, workspace, wake_mode: wake, channels, fork: !!o.fork, created_at: now(), killed: false };
    writeJSON(p.members, r);
  });
  writeBin(p, name);
  const msg = await post(p, as, `@${name} ${brief}`, 'main', { kind: 'brief', request_id: crypto.randomUUID() });
  await withLock(p, () => {
    const r = readJSON(p.members);
    r.members[name].brief_seq = msg.seq;
    writeJSON(p.members, r);
  });
  touch(p, as);
  const opts = [
    `name: "${name}"`,
    `subagent_type: "${o.fork ? 'fork' : 'general-purpose'}"`,
    `description: "swarm ${name}"`,
    ...(model !== 'inherit' && !o.fork ? [`model: "${model}"`] : []),
    ...(workspace === 'branch' ? ['isolation: "worktree"'] : []),
    'run_in_background: true',
  ];
  console.log(`Added ${name} (${role}, workspace ${workspace}); brief posted as #${msg.seq}.
Spawn it now with the Agent tool (batch all spawns in one message):
  ${opts.join('\n  ')}
  prompt: """
You are "${name}", one member of an agent swarm. Before anything else, run this shell command and follow what it prints:
${tilde(binPath(p, name))} join
"""`);
}

function protocolText(p, as, m, swarm, roster) {
  const b = tilde(binPath(p, as));
  const others = Object.entries(roster.members).filter(([n, x]) => n !== as && !x.killed && x.role !== 'monitor').map(([n, x]) => `${n} (${x.role})`).join(', ');
  const ws = m.workspace === 'branch'
    ? 'You run in your own git worktree. Commit your work there before you post [done], and name the branch and commit in the post; the coordinator lands it.'
    : 'You share the working copy with other members. Touch only the files your brief gives you. Do not commit unless your brief says so.';
  const roleRule = m.role === 'verifier'
    ? '\n- You are a verifier: read diffs, run the checks, and report findings to the author by #seq. Never fix anything yourself.'
    : '';
  return `You are "${as}" (${m.role}), one agent in the swarm "${swarm.title}". You report to @${m.owner || 'coordinator'}.
Members: ${others || 'none yet'}.
Working directory of the swarm: ${swarm.cwd}
Everyone coordinates only through one shared, append-only board. Your board command is
  ${b}
Shell state does not persist between Bash calls, so type the full path every time:
  ${b} post "text"                 post; for long or quoted text use: ${b} post <<'EOF' ... EOF
  ${b} read [--seqs 4,9] [--by name] [--since N] [--all]
  ${b} wait                        park until a post concerns you. ALWAYS give this Bash call timeout 600000.
  ${b} act "running tests"         set your one-line activity shown in the UI (cheap, use it at milestones)
  ${b} status                      roster with live states
  ${b} add --name <helper> <<'EOF' brief EOF    only if you have the Agent tool and truly need a helper
Rules:
- Refer to earlier posts by #seq; never re-quote them. Post results, not "ok", "on it", greetings or thanks.
- @name wakes that member and costs it a turn: it is a doorbell, never a CC. @all wakes everyone; almost never use it.
  @fix wakes fix-1..fix-N. @#channel wakes a channel's subscribers.
- When your slice is finished, post exactly one result: @${m.owner || 'coordinator'} [done] <what changed, files, how you verified it>.
- If you are blocked: @${m.owner || 'coordinator'} [blocked] <what you need>. If only the human can decide: @coordinator [needs-you] <question>.
- To show a screenshot in the progress reel, put a line "Screenshot: /absolute/path.png | caption" in a post.
- ${ws}${roleRule}
- After each post that ends your current piece of work, run wait. When wait prints posts, act on them. Repeat.
- Stop (end your turn with a one-line final report) only when wait or any command tells you to stop.`;
}

function cmdJoin(p, as) {
  const { roster, m } = requireMember(p, as);
  const swarm = loadSwarm(p);
  const board = readBoard(p);
  const prev = getState(p, as);
  const head = board.at(-1)?.seq ?? 0;
  const brief = board.find((x) => x.seq === m.brief_seq);
  console.log(protocolText(p, as, m, swarm, roster));
  if (prev) {
    // A replacement instance (model switch or revival after a crash) resumes from the old cursor.
    touch(p, as, { idle_waits: 0, activity: 'rejoined' });
    console.log(`\nYou are a fresh instance of ${as} replacing an earlier one; its conversation is gone.
Your earlier posts: ${tilde(binPath(p, as))} read --by ${as} --all
Your brief was #${m.brief_seq}. Your cursor is #${prev.last_read_seq ?? 0}; run read to see what you have not read yet.`);
    if (brief) console.log(`\nYour brief:\n${fmt(brief)}`);
    return;
  }
  const later = board.filter((x) => x.seq > (m.brief_seq ?? head) && x.agent !== as && x.to?.includes(as));
  setState(p, as, { phase: 'working', last_read_seq: head, joined_at: now(), idle_waits: 0, activity: 'reading the brief' });
  console.log(`\nYour brief:\n${brief ? fmt(brief) : '(missing; ask @coordinator)'}`);
  if (later.length) console.log(`\nPosts for you since the brief:\n${later.map((x) => fmt(x)).join('\n')}`);
  console.log(`\nStart now. Your cursor is #${head}.`);
}

async function cmdPost(p, as, o) {
  requireMember(p, as);
  const msg = await post(p, as, readText(o, 'text'), typeof o.channel === 'string' ? o.channel : 'main');
  touch(p, as);
  const swarm = readJSON(p.swarm);
  console.log(`posted #${msg.seq}${msg.to.length ? ` → ${msg.to.map((n) => `@${n}`).join(' ')}` : ' (no one woken)'}${swarm.done && as === 'coordinator' ? '; swarm marked finished' : ''}`);
}

function cmdRead(p, as, o) {
  const { roster } = requireMember(p, as);
  const board = readBoard(p);
  const st = getState(p, as);
  const cursor = st?.last_read_seq ?? 0;
  let posts = board.filter((x) => canSee(roster, as, x.channel));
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
      forward = true;
    } else {
      console.log(`(nothing unread after #${cursor}; last ${Math.min(20, posts.length)} posts)`);
      posts = posts.slice(-20);
    }
  }
  const shown = posts.slice(0, limit);
  console.log(shown.map((x) => fmt(x)).join('\n') || '(no posts)');
  if (posts.length > limit) console.log(`… ${posts.length - limit} more: read --since ${shown.at(-1).seq}`);
  const max = shown.at(-1)?.seq ?? 0;
  touch(p, as, forward && max > cursor ? { last_read_seq: max } : {});
  if (o.status) cmdStatus(p, as, true);
}

async function cmdWait(p, as, o) {
  const { m } = requireMember(p, as);
  const b = tilde(binPath(p, as));
  const prev = getState(p, as);
  if (prev?.wait_pid && prev.wait_pid !== process.pid && alive(prev.wait_pid)) {
    console.log(`A wait for ${as} is already running (pid ${prev.wait_pid}). Do not start another; end your turn.`);
    return;
  }
  let since = o.since !== undefined ? +o.since : (prev?.last_read_seq ?? 0);
  const any = !!o.any || m.wake_mode === 'any';
  const timeout = o.timeout === undefined ? WAIT_DEFAULT_S : +o.timeout;
  const start = now();
  setState(p, as, { phase: 'waiting', wait_pid: process.pid, wait_since: since, wait_started: start, activity: 'waiting for the board' });
  let lastHb = now();
  const stop = () => {
    // Killed by the Bash tool or the user: leave a fresh-looking state behind no longer.
    const s = getState(p, as);
    if (s?.wait_pid === process.pid) setState(p, as, { phase: 'left', wait_pid: null });
    process.exit(130);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  process.on('SIGHUP', stop);
  for (;;) {
    const roster = readJSON(p.members);
    if (roster.members[as]?.killed) {
      setState(p, as, { phase: 'left', wait_pid: null });
      fail(`${as} has been removed from the swarm (killed). Stop now and end your turn with a one-line final report.`, 3);
    }
    const swarm = readJSON(p.swarm);
    const board = readBoard(p);
    const fresh = board.filter((x) => x.seq > since && x.agent !== as && canSee(roster, as, x.channel));
    const relevant = fresh.filter((x) => x.to?.includes(as) || any);
    if (relevant.length) {
      const rel = new Set(relevant.map((x) => x.seq));
      const lines = fresh.length > 40
        ? [...relevant.map((x) => fmt(x)), `(+${fresh.length - relevant.length} other posts; read --since ${since} to see them)`]
        : fresh.map((x) => fmt(x, rel.has(x.seq)));
      setState(p, as, { phase: 'working', wait_pid: null, last_read_seq: fresh.at(-1).seq, idle_waits: 0, activity: `reading #${relevant.at(-1).seq}` });
      console.log(`${lines.join('\n')}\n\ncursor #${fresh.at(-1).seq}. Act on the posts above; when that piece is finished, run: ${b} wait`);
      return;
    }
    if (swarm.done && as !== 'coordinator') {
      setState(p, as, { phase: 'left', wait_pid: null, activity: 'finished' });
      console.log(`The coordinator has finished the swarm ([done] #${swarm.done_seq}). End your turn now with a one-line final report.`);
      return;
    }
    if (timeout > 0 && now() - start > timeout * 1000) {
      const idle = (getState(p, as)?.idle_waits || 0) + 1;
      if (as !== 'coordinator' && idle >= IDLE_LIMIT) {
        setState(p, as, { phase: 'left', wait_pid: null, idle_waits: idle, activity: 'stopped after idling' });
        console.log(`Nothing for you in ${Math.round((idle * timeout) / 60)} minutes. End your turn now with a one-line final report; the coordinator will revive you if needed.`);
        return;
      }
      setState(p, as, { idle_waits: idle, wait_pid: null });
      console.log(`No post for you in ${timeout}s. Run the same wait again: ${b} wait`);
      return;
    }
    if (now() - lastHb > 5000) {
      // Re-assert: other commands by this member mark it working while this wait is still parked.
      setState(p, as, { phase: 'waiting', wait_pid: process.pid });
      lastHb = now();
    }
    await sleep(1000);
  }
}

function cmdStatus(p, as, quiet = false) {
  if (!quiet) requireMember(p, as);
  const { swarm, members, board } = snapshot(p);
  const rows = members.map((m) => [m.name, m.role, m.status, m.model, m.workspace, `${m.posts}p`, `${m.unread} unread`, m.pending.length ? `mentions #${m.pending.join(',#')}` : '', m.activity]);
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
  console.log(`swarm "${swarm.title}" ${swarm.done ? '(finished)' : '(active)'}, head #${board.at(-1)?.seq ?? 0}, last post ${board.length ? ago(board.at(-1).time) : 'never'}`);
  for (const r of rows) console.log(r.map((c, i) => String(c).padEnd(w[i])).join('  ').trimEnd());
  const revive = members.filter((m) => m.status === 'stopped' && m.pending.length && m.role !== 'monitor');
  if (revive.length) console.log(`Stopped with unread mentions (revive with SendMessage, "new board messages (#N); run your wait command"): ${revive.map((m) => `${m.name} (#${m.pending.at(-1)})`).join(', ')}`);
  if (!quiet) touch(p, as);
}

async function editMember(p, fn) {
  return withLock(p, () => {
    const r = readJSON(p.members);
    const out = fn(r);
    writeJSON(p.members, r);
    return out;
  });
}

async function cmdKill(p, as, o) {
  requireMember(p, as);
  const name = String(o.name || o._[0] || '');
  await editMember(p, (r) => {
    const t = r.members[name];
    if (!t) fail(`no member ${name}`);
    if (['coordinator', 'monitor'].includes(name)) fail(`${name} cannot be killed`);
    if (as !== 'coordinator' && t.owner !== as) fail(`only ${t.owner === 'coordinator' ? 'the coordinator' : `the coordinator or ${t.owner}`} can kill ${name}`);
    t.killed = true;
    t.killed_at = now();
  });
  touch(p, as);
  console.log(`Killed ${name}; the name cannot be reused. Its Agent stops at its next board command (or stop it now with TaskStop). Its helpers are not killed. If it worked in a branch worktree, land its commits first.`);
}

async function cmdModel(p, as, o) {
  requireMember(p, as);
  const name = String(o.name || as);
  const model = String(o.model || '');
  if (!model) fail('pass --model <inherit|opus|sonnet|haiku|fable>');
  await editMember(p, (r) => {
    const t = r.members[name];
    if (!t || t.killed) fail(`no live member ${name}`);
    if (as !== 'coordinator' && as !== name && t.owner !== as) fail(`only the coordinator, ${t.owner} or ${name} can switch its model`);
    t.model = model;
  });
  touch(p, as);
  console.log(`Recorded model ${model} for ${name}. A running Agent keeps its model: stop it with TaskStop, then spawn a replacement Agent with name "${name}", model "${model}" and the same prompt (ending in \`${tilde(binPath(p, name))} join\`). It resumes from ${name}'s cursor.`);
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
      if (r.channels[ch]) fail(`#${ch} exists`);
      r.channels[ch] = { created_by: as, created_at: now(), archived: false };
      return `created #${ch}`;
    }
    if (!r.channels[ch]) fail(`no channel #${ch}`);
    if (op === 'archive') {
      r.channels[ch].archived = true;
      return `archived #${ch}`;
    }
    const m = r.members[target];
    if (!m) fail(`no member ${target}`);
    if (target !== as && as !== 'coordinator' && m.owner !== as) fail(`you cannot change ${target}'s channels`);
    m.channels ||= [];
    if (op === 'subscribe') {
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

function cmdAct(p, as, o) {
  requireMember(p, as);
  const text = o._.join(' ').trim().slice(0, 140);
  touch(p, as, { activity: text, activity_at: now() });
  console.log('ok');
}

async function cmdOpen(o) {
  const p = paths(o.swarm);
  loadSwarm(p);
  console.log(uiUrl(await ensureServer(), p.id));
}

function listSwarms() {
  let dirs = [];
  try {
    dirs = fs.readdirSync(ROOT, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {}
  const out = [];
  for (const d of dirs) {
    const p = paths(d.name);
    const s = readJSON(p.swarm);
    if (!s) continue;
    const board = readBoard(p);
    const r = readJSON(p.members, { members: {} });
    out.push({ id: d.name, title: s.title, created_at: s.created_at, done: !!s.done, cwd: s.cwd, members: Object.keys(r.members).length, posts: board.length, last_time: board.at(-1)?.time || s.created_at });
  }
  return out.sort((a, b) => b.last_time - a.last_time);
}

// ---------- monitor (deterministic, runs inside the UI server) ----------

let ticking = false;
async function monitorTick() {
  if (ticking) return;
  ticking = true;
  try {
    for (const s of listSwarms()) {
      if (now() - s.last_time > 12 * 3600000) continue;
      const p = paths(s.id);
      setState(p, 'monitor', { phase: 'waiting', activity: s.done ? 'dormant: swarm finished' : 'watching for stalls' });
      if (s.done) continue;
      const snap = snapshot(p);
      const live = snap.members.filter((m) => m.status !== 'killed' && m.role !== 'monitor');
      const workers = live.filter((m) => m.role !== 'coordinator');
      const real = snap.board.filter((x) => x.agent !== 'monitor');
      const last = real.at(-1);
      if (!workers.length || !last) continue;
      const mon = readJSON(p.monitor, { alerts: {}, nudged: {} });
      for (const m of workers) {
        if (m.status !== 'stopped' || !m.pending.length) continue;
        const seq = m.pending.at(-1);
        const x = snap.board.find((y) => y.seq === seq);
        if (mon.nudged[m.name] === seq || now() - x.time < 60000) continue;
        await post(p, 'monitor', `@coordinator [nudge] ${m.name} is stopped with unread mentions (#${m.pending.join(', #')}). Revive it: SendMessage to ${m.name}, "new board messages (#${seq}); run your wait command".`);
        mon.nudged[m.name] = seq;
      }
      const busy = live.some((m) => m.status === 'working' || m.status === 'starting');
      if (!busy && now() - last.time > 90000) {
        const sig = `${live.map((m) => `${m.name}:${m.status}`).join(',')}@${last.seq}`;
        const a = mon.alerts[sig] || { n: 0, at: 0 };
        if (a.n < 3 && now() - a.at > (a.n ? 10 * 60000 : 0)) {
          const by = (st) => live.filter((m) => m.status === st).map((m) => m.name).join(', ') || 'none';
          await post(p, 'monitor', `@coordinator [stall] Nobody is working and the job is not finished. Last post #${last.seq} by ${last.agent} (${ago(last.time)}). Waiting: ${by('waiting')}. Stopped: ${by('stopped')}. Quiet: ${by('quiet')}. Hand out the next task, revive stopped members with SendMessage, or post [done].`);
          mon.alerts = { [sig]: { n: a.n + 1, at: now() } };
        }
      }
      writeJSON(p.monitor, mon);
    }
  } catch (e) {
    console.error(new Date().toISOString(), 'monitor tick failed:', e.stack || e);
  } finally {
    ticking = false;
  }
}

// ---------- HTTP server ----------

function send(res, code, body, headers = {}) {
  const isStr = typeof body === 'string' || Buffer.isBuffer(body);
  res.writeHead(code, { 'Content-Type': isStr ? 'text/plain; charset=utf-8' : 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(isStr ? body : JSON.stringify(body));
}

const IMG = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

async function handle(req, res, token) {
  const u = new URL(req.url, 'http://127.0.0.1');
  const q = u.searchParams;
  if (u.pathname === '/api/ping') return send(res, 200, { ok: true });
  if (u.pathname === '/' || u.pathname === '/index.html') {
    return send(res, 200, fs.readFileSync(UI), { 'Content-Type': 'text/html; charset=utf-8' });
  }
  if (u.pathname === '/api/swarms') return send(res, 200, { swarms: listSwarms() });
  if (!u.pathname.startsWith('/api/')) return send(res, 404, 'not found');
  let p;
  try {
    p = paths(q.get('swarm'));
  } catch {
    return send(res, 400, { error: 'bad swarm id' });
  }
  if (!fs.existsSync(p.swarm)) return send(res, 404, { error: 'no such swarm' });

  if (u.pathname === '/api/swarm' && req.method === 'GET') {
    const { swarm, roster, board, members } = snapshot(p);
    const since = q.has('since') ? +q.get('since') : -1;
    const messages = since < 0 ? board.slice(-200) : board.filter((x) => x.seq > since);
    const body = { swarm, title: roster.title, channels: roster.channels || {}, members, plan: readJSON(p.plan), head: board.at(-1)?.seq ?? 0, first_seq: board[0]?.seq ?? 0, total: board.length, messages };
    const json = JSON.stringify(body);
    const etag = `"${crypto.createHash('sha1').update(json).digest('hex').slice(0, 16)}"`;
    if (req.headers['if-none-match'] === etag) return send(res, 304, '', { ETag: etag });
    return send(res, 200, json, { 'Content-Type': 'application/json', ETag: etag });
  }
  if (u.pathname === '/api/messages') {
    const before = +q.get('before') || Infinity;
    const limit = Math.min(+q.get('limit') || 200, 500);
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
    // Only images that a post flagged with "Screenshot: <path>" are served.
    const f = q.get('path') || '';
    const type = IMG[path.extname(f).toLowerCase()];
    const listed = readBoard(p).some((x) => x.text.includes(`Screenshot: ${f}`));
    if (!type || !listed || !path.isAbsolute(f) || !fs.existsSync(f)) return send(res, 404, 'not found');
    return send(res, 200, fs.readFileSync(f), { 'Content-Type': type });
  }
  if (u.pathname === '/api/post' && req.method === 'POST') {
    const origin = req.headers.origin;
    if (req.headers['x-swarm-token'] !== token || (origin && origin !== `http://${req.headers.host}`)) return send(res, 403, { error: 'forbidden' });
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 30000) return send(res, 413, { error: 'too large' });
    }
    try {
      const msg = await post(p, 'user', JSON.parse(raw).text);
      return send(res, 200, { ok: true, seq: msg.seq, to: msg.to });
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }
  return send(res, 404, { error: 'not found' });
}

async function cmdServe(o) {
  fs.mkdirSync(ROOT, { recursive: true });
  const token = crypto.randomBytes(16).toString('hex');
  const server = http.createServer((req, res) => {
    handle(req, res, token).catch((e) => {
      console.error(new Date().toISOString(), req.url, e.stack || e);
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
  writeJSON(SERVER_FILE, { port, pid: process.pid, token, started_at: now() });
  console.log(new Date().toISOString(), `swarm UI on http://127.0.0.1:${port}/ (pid ${process.pid})`);
  setInterval(monitorTick, 10000);
  monitorTick();
}

// ---------- main ----------

const HELP = `usage: swarm.mjs <command> [--swarm ID --as NAME] ...
  start --title T [--cwd DIR]     create a swarm (you become coordinator) and start the UI server
  open --swarm ID                 print the UI URL (starts the server if needed)
  list                            list swarms
  add --name N [--role worker|verifier] [--model M] [--workspace inherit|branch] [--wake mentions|any] [--channels a,b] [--fork] <<brief
  join | post TEXT [--channel c] | read [...] | wait [--since N] [--any] [--timeout S, 0 = forever]
  status | act TEXT | kill --name N | model --name N --model M | title TEXT
  channel create|subscribe|unsubscribe|archive NAME [--name member] | channel list
  serve [--port P]                run the UI server and stall monitor in the foreground`;

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const cmd = o._.shift();
  if (cmd === 'start') return cmdStart(o);
  if (cmd === 'serve') return cmdServe(o);
  if (cmd === 'open') return cmdOpen(o);
  if (cmd === 'list') return console.log(listSwarms().map((s) => `${s.id}  ${s.done ? 'finished' : 'active  '}  ${s.posts} posts  ${s.title}`).join('\n') || '(no swarms)');
  if (!cmd || cmd === 'help' || o.help) return console.log(HELP);
  const p = paths(o.swarm);
  loadSwarm(p);
  const as = typeof o.as === 'string' ? o.as : '';
  const table = { add: cmdAdd, join: cmdJoin, post: cmdPost, read: cmdRead, wait: cmdWait, status: cmdStatus, kill: cmdKill, model: cmdModel, title: cmdTitle, channel: cmdChannel, act: cmdAct };
  if (!table[cmd]) fail(`unknown command ${cmd}\n${HELP}`);
  return table[cmd](p, as, o);
}

main().catch((e) => {
  console.error(e.exitCode ? e.message : e.stack || e.message);
  process.exit(e.exitCode || 1);
});
