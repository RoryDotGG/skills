// Regression tests for pswarm delivery, status and server upkeep (skills/pswarm/scripts/pswarm.mjs): the
// cursor only moves after an accepted `paseo send`, closed agents are woken, slow paseo calls never make
// the server deaf, a dead server comes back, and the routing edge cases of finished swarms, old mentions
// and --wake any. Each test drives the real CLI and UI server against a throwaway PSWARM_ROOT and a fake
// `paseo` CLI (PASEO_CLI). Run: node --test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'pswarm', 'scripts', 'pswarm.mjs');
const tmp = [];
const roots = [];
after(() => {
  // Servers restarted by a test write a new server.json, so the pid is read at the end.
  for (const r of roots) {
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(r, 'server.json'), 'utf8')).pid);
    } catch {}
  }
  for (const d of tmp) fs.rmSync(d, { recursive: true, force: true });
});
const mkdtemp = (p) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  tmp.push(d);
  return d;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A fake paseo daemon: agents.json holds {id: status} with Paseo's statuses (initializing, running, idle,
// error, closed); ids are unique and never reused. Every call is appended to calls.jsonl. Switches:
// slow-ls / slow-send (files holding milliseconds) make that call sleep, after writing its pid to
// ls-started / send-started; slow-ack delays the CLI's return after the daemon accepted a send (ack-started);
// fail-send makes send exit 1. A send to a closed or idle agent loads it and starts a turn.
const FAKE = `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const dir = process.env.FAKE_PASEO_DIR, a = process.argv.slice(2);
const f = (n) => path.join(dir, n);
const agents = fs.existsSync(f('agents.json')) ? JSON.parse(fs.readFileSync(f('agents.json'), 'utf8')) : {};
const save = () => fs.writeFileSync(f('agents.json'), JSON.stringify(agents));
const nap = (k) => {
  if (!fs.existsSync(f('slow-' + k))) return;
  fs.writeFileSync(f(k + '-started'), String(process.pid));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, +fs.readFileSync(f('slow-' + k), 'utf8'));
};
const call = { args: a, t: Date.now() };
const pf = a.indexOf('--prompt-file');
if (pf >= 0) call.prompt = fs.readFileSync(a[pf + 1], 'utf8');
fs.appendFileSync(f('calls.jsonl'), JSON.stringify(call) + '\\n');
if (a[0] === 'ls') {
  nap('ls');
  console.log(JSON.stringify(Object.entries(agents).map(([id, status]) => ({ id, status, title: 'x' }))));
} else if (a[0] === 'inspect') console.log(JSON.stringify({ Id: a[1], Provider: 'claude', Model: 'claude-opus-5-5', Mode: 'auto', Thinking: 'high' }));
else if (a[0] === 'run') {
  const n = fs.existsSync(f('next-id')) ? +fs.readFileSync(f('next-id'), 'utf8') : 1;
  fs.writeFileSync(f('next-id'), String(n + 1));
  const id = 'agent-' + n + '-' + process.pid;
  agents[id] = 'initializing'; save();
  console.log(JSON.stringify({ agentId: id, status: 'initializing' }, null, 2));
} else if (a[0] === 'send') {
  nap('send');
  if (fs.existsSync(f('fail-send'))) { console.error('daemon unavailable'); process.exit(1); }
  if (!(a[1] in agents)) { console.error('Agent not found: ' + a[1]); process.exit(1); }
  agents[a[1]] = 'running'; save(); nap('ack'); console.log('{}');
} else if (a[0] === 'archive') { delete agents[a[1]]; save(); }
`;

function setup() {
  const root = mkdtemp('pswarm-dtest-');
  roots.push(root);
  const fake = mkdtemp('pswarm-dfake-');
  const bin = path.join(fake, 'paseo');
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });
  const env = { ...process.env, PSWARM_ROOT: root, PASEO_CLI: bin, FAKE_PASEO_DIR: fake, PSWARM_TICK_MS: '300' };
  const run = (args, { input = '', agent } = {}) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [CLI, ...args], { env: { ...env, PASEO_AGENT_ID: agent ?? '' }, input, encoding: 'utf8' }) };
    } catch (e) {
      return { code: e.status, out: `${e.stdout}${e.stderr}` };
    }
  };
  const ff = (n) => path.join(fake, n);
  const agents = () => JSON.parse(fs.readFileSync(ff('agents.json'), 'utf8'));
  const setAgent = (id, status) => {
    const a = fs.existsSync(ff('agents.json')) ? agents() : {};
    a[id] = status;
    fs.writeFileSync(ff('agents.json'), JSON.stringify(a));
  };
  setAgent('coord-1', 'running');
  const calls = (cmd) => {
    const all = fs.existsSync(ff('calls.jsonl')) ? fs.readFileSync(ff('calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    return cmd ? all.filter((c) => c.args[0] === cmd) : all;
  };
  const r = run(['start', '--title', 'test'], { agent: 'coord-1' });
  assert.equal(r.code, 0, r.out);
  const id = r.out.match(/Swarm (\S+) started/)[1];
  const dir = path.join(root, id);
  const server = () => JSON.parse(fs.readFileSync(path.join(root, 'server.json'), 'utf8'));
  const members = () => JSON.parse(fs.readFileSync(path.join(dir, 'members.json'), 'utf8')).members;
  const as = (name) => (args, opts = {}) => run(['--swarm', id, '--as', name, ...args], { agent: name === 'coordinator' ? 'coord-1' : members()[name]?.agent_id, ...opts });
  const state = (n) => JSON.parse(fs.readFileSync(path.join(dir, 'state', `${n}.json`), 'utf8'));
  // Adds and joins a worker, then leaves its agent idle so delivery may wake it.
  const worker = (name, extra = []) => {
    const a = as('coordinator')(['add', '--name', name, '--brief', `brief for ${name}`, ...extra]);
    assert.equal(a.code, 0, a.out);
    as(name)(['join']);
    setAgent(members()[name].agent_id, 'idle');
    return members()[name].agent_id;
  };
  const sends = (agentId) => calls('send').filter((c) => c.args[1] === agentId);
  const flag = (n, v = '') => fs.writeFileSync(ff(n), String(v));
  const unflag = (n) => fs.rmSync(ff(n), { force: true });
  const has = (n) => fs.existsSync(ff(n));
  return { root, fake, dir, id, server, as, C: as('coordinator'), calls, sends, agents, setAgent, members, state, worker, flag, unflag, has };
}

async function until(fn, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (fn()) return true;
  return false;
}

// Resolves to the ping body, or null if the server does not answer within `ms`.
function ping(port, ms = 1000) {
  return new Promise((resolve) => {
    const q = http.get({ host: '127.0.0.1', port, path: '/api/ping', timeout: ms, agent: false }, (r) => {
      let b = '';
      r.on('data', (c) => (b += c));
      r.on('end', () => resolve(JSON.parse(b)));
    });
    q.on('error', () => resolve(null));
    q.on('timeout', () => {
      q.destroy();
      resolve(null);
    });
  });
}

function pagePost(s, id, text) {
  return new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port: s.port, agent: false, method: 'POST', path: `/api/post?swarm=${id}`, headers: { 'Content-Type': 'application/json', 'X-Swarm-Token': s.token } }, (r) => {
      let b = '';
      r.on('data', (c) => (b += c));
      r.on('end', () => resolve(JSON.parse(b)));
    });
    q.on('error', reject);
    q.end(JSON.stringify({ text }));
  });
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('#3 #2: a server killed mid-send loses no wake, and a member command brings the server back', { timeout: 30000 }, async () => {
  const T = setup();
  const w1 = T.worker('w1');
  T.flag('slow-send', 4000);
  const seq = +T.C(['post', '@w1 build the lexer']).out.match(/posted #(\d+)/)[1];
  assert.ok(await until(() => T.has('send-started')), 'the server started a send');
  const old = T.server().pid;
  // The server dies before Paseo accepted the send, and the send dies with it.
  process.kill(old, 'SIGKILL');
  process.kill(+fs.readFileSync(path.join(T.fake, 'send-started'), 'utf8'), 'SIGKILL');
  assert.ok(await until(() => !alive(old)));
  T.unflag('slow-send');
  assert.ok(T.state('w1').last_read_seq < seq, 'the cursor did not move before the send was accepted');

  // Any member command revives the server, which sends the mention again.
  const r = T.as('w1')(['act', 'thinking']);
  assert.equal(r.code, 0, r.out);
  const fresh = T.server();
  assert.notEqual(fresh.pid, old);
  assert.ok(await ping(fresh.port), 'the new server answers');
  assert.ok(await until(() => T.sends(w1).length === 2 && T.state('w1').last_read_seq === seq), 'the wake was sent again and then the cursor moved');
  assert.match(T.sends(w1).at(-1).prompt, /build the lexer/);
});

test('#10: a failed send never rewinds a cursor the member moved meanwhile, so nothing is sent twice', { timeout: 30000 }, async () => {
  const T = setup();
  const w1 = T.worker('w1');
  T.flag('slow-send', 1500);
  T.flag('fail-send');
  T.C(['post', '@w1 first']);
  assert.ok(await until(() => T.has('send-started')));
  // While the send hangs, the member reads everything itself.
  T.C(['post', '@w1 second']);
  T.as('w1')(['read']);
  const head = T.state('w1').last_read_seq;
  assert.equal(head, 3);
  assert.ok(await until(() => T.sends(w1).length >= 1 && fs.readFileSync(path.join(T.root, 'server.log'), 'utf8').includes('daemon unavailable')));
  T.unflag('fail-send');
  T.unflag('slow-send');
  await sleep(1500);
  assert.equal(T.state('w1').last_read_seq, head, 'the cursor stayed where the read left it');
  assert.equal(T.sends(w1).length, 1, 'the posts it already read were not sent again');
});

test('#7: a closed agent (stored, no loaded session) is woken, and so is one in a status pswarm does not know', { timeout: 30000 }, async () => {
  const T = setup();
  const w1 = T.worker('w1');
  const w2 = T.worker('w2');
  T.setAgent(w1, 'closed');
  T.setAgent(w2, 'paused');
  assert.match(T.C(['status']).out, /^w1\s+worker\s+waiting/m);
  T.C(['post', '@w1 @w2 wake up']);
  assert.ok(await until(() => T.sends(w1).length === 1 && T.sends(w2).length === 1), 'both were woken');
  assert.equal(T.agents()[w1], 'running', 'the send loaded the closed agent');
  // Busy statuses are still left alone.
  T.setAgent(w1, 'initializing');
  T.C(['post', '@w1 later']);
  await sleep(1200);
  assert.equal(T.sends(w1).length, 1);
});

test('#9: the server keeps answering pings while a paseo call hangs', { timeout: 30000 }, async () => {
  const T = setup();
  T.flag('slow-ls', 5000);
  assert.ok(await until(() => T.has('ls-started')), 'the tick is inside paseo ls');
  const t = Date.now();
  const info = await ping(T.server().port, 1000);
  assert.ok(info?.ok, `ping answered in ${Date.now() - t}ms while paseo ls hung`);
  T.unflag('slow-ls');
});

test('#11: on a finished swarm a user post naming workers reaches the coordinator', { timeout: 30000 }, async () => {
  const T = setup();
  const w1 = T.worker('w1');
  T.C(['post', '[done] all finished']);
  T.setAgent('coord-1', 'idle');
  const r = await pagePost(T.server(), T.id, '@w1 one more thing');
  assert.ok(r.to.includes('coordinator'), JSON.stringify(r));
  assert.ok(await until(() => T.sends('coord-1').some((c) => /one more thing/.test(c.prompt))), 'the coordinator was woken');
  assert.equal(T.sends(w1).length, 0, 'the finished worker was not');
});

test('#12: a mention older than 12h is still delivered once its member can be woken', { timeout: 30000 }, async () => {
  const T = setup();
  const w1 = T.worker('w1');
  T.setAgent(w1, 'running');
  T.C(['post', '@w1 old news']);
  // Age the whole board by 13 hours.
  const board = path.join(T.dir, 'board.jsonl');
  const aged = fs.readFileSync(board, 'utf8').trim().split('\n').map((l) => JSON.stringify({ ...JSON.parse(l), time: JSON.parse(l).time - 13 * 3600000 }));
  fs.writeFileSync(board, `${aged.join('\n')}\n`);
  T.setAgent(w1, 'idle');
  assert.ok(await until(() => T.sends(w1).some((c) => /old news/.test(c.prompt))), 'the old mention was delivered');
});

test('#17: a --wake any member is not woken by briefs for others, but is by other posts', { timeout: 30000 }, async () => {
  const T = setup();
  const w1 = T.worker('w1', ['--wake', 'any']);
  assert.equal(T.C(['add', '--name', 'w2', '--brief', 'brief for w2']).code, 0);
  await sleep(1200);
  assert.equal(T.sends(w1).length, 0, 'w2\'s brief woke nobody else');
  T.C(['post', 'progress note for everyone']);
  assert.ok(await until(() => T.sends(w1).some((c) => /progress note/.test(c.prompt))));
});

test('review: a send accepted by an agent replaced mid-send leaves the posts for the new agent', { timeout: 30000 }, async () => {
  const T = setup();
  const old = T.worker('w1');
  T.flag('slow-ack', 1800);
  T.C(['post', '@w1 work']);
  assert.ok(await until(() => T.has('ack-started')), 'the old agent accepted the send');
  T.unflag('slow-ack');
  assert.equal(T.C(['respawn', '--name', 'w1']).code, 0);
  const fresh = T.members().w1.agent_id;
  T.as('w1')(['join']);
  T.setAgent(fresh, 'idle');
  assert.ok(await until(() => T.sends(fresh).some((c) => /@w1 work/.test(c.prompt))), 'the replacement got the post');
  assert.equal(T.sends(old).length, 1);
});

test('review: a [done] posted during a slow send stops the remaining wakes', { timeout: 30000 }, async () => {
  const T = setup();
  const w1 = T.worker('w1');
  const w2 = T.worker('w2');
  T.flag('slow-send', 1800);
  T.C(['post', '@w1 @w2 work']);
  assert.ok(await until(() => T.has('send-started')));
  T.unflag('slow-send');
  assert.equal(T.C(['post', '[done] finished']).code, 0);
  await sleep(2300);
  assert.equal(T.sends(w1).length + T.sends(w2).length, 1, 'only the send already in flight went out');
});

test('review: a cursor that cannot be written is not resent when unrelated posts arrive', { timeout: 30000, skip: process.platform !== 'darwin' && 'needs chflags' }, async () => {
  const T = setup();
  const w1 = T.worker('w1');
  const w2 = T.worker('w2');
  const st = path.join(T.dir, 'state', 'w1.json');
  execFileSync('chflags', ['uchg', st]);
  try {
    T.C(['post', '@w1 task']);
    assert.ok(await until(() => T.sends(w1).length === 1 && fs.readFileSync(path.join(T.root, 'server.log'), 'utf8').includes('EPERM')));
    T.setAgent(w1, 'idle');
    T.C(['post', '@w2 unrelated task']);
    assert.ok(await until(() => T.sends(w2).length === 1));
    await sleep(900);
    assert.equal(T.sends(w1).length, 1, 'w1 was not sent its task again');
  } finally {
    execFileSync('chflags', ['nouchg', st]);
  }
  assert.ok(await until(() => T.state('w1').last_read_seq === 3), 'the cursor write was retried once possible');
});

test('review: member commands keep a healthy server of the same root, even from another install', { timeout: 30000 }, () => {
  const T = setup();
  const first = T.server().pid;
  const other = path.join(mkdtemp('pswarm-install-'), 'pswarm.mjs');
  fs.writeFileSync(other, `${fs.readFileSync(CLI, 'utf8')}\n// a second install\n`);
  execFileSync(process.execPath, [other, '--swarm', T.id, '--as', 'coordinator', 'act', 'reading'], { env: { ...process.env, PSWARM_ROOT: T.root, PASEO_CLI: path.join(T.fake, 'paseo'), FAKE_PASEO_DIR: T.fake, PASEO_AGENT_ID: 'coord-1' } });
  assert.equal(T.server().pid, first);
  T.C(['read']);
  assert.equal(T.server().pid, first);
});

test('review: a send acknowledged while the member is being respawned leaves the posts for the new agent', { timeout: 30000 }, async () => {
  const T = setup();
  const old = T.worker('w1');
  const file = path.join(T.dir, 'members.json');
  const edit = (fn) => {
    const r = JSON.parse(fs.readFileSync(file, 'utf8'));
    fn(r.members.w1);
    fs.writeFileSync(`${file}.t`, JSON.stringify(r));
    fs.renameSync(`${file}.t`, file);
  };
  T.flag('slow-ack', 1500);
  T.C(['post', '@w1 work']);
  assert.ok(await until(() => T.has('ack-started')), 'the old agent accepted the send');
  T.unflag('slow-ack');
  // What respawn records while `paseo run` runs for the replacement.
  edit((m) => (m.spawning = Date.now()));
  assert.ok(await until(() => T.sends(old).length === 1));
  await sleep(1500);
  assert.equal(T.state('w1').last_read_seq, 1, 'no cursor move for an agent being replaced');
  const fresh = 'agent-replacement';
  T.setAgent(fresh, 'idle');
  edit((m) => {
    m.agent_id = fresh;
    delete m.spawning;
  });
  assert.ok(await until(() => T.sends(fresh).some((c) => /@w1 work/.test(c.prompt))), 'the replacement got the post');
});

test('review: a member that becomes busy during a slow send to another is not queued a turn', { timeout: 30000 }, async () => {
  const T = setup();
  const w1 = T.worker('w1');
  const w2 = T.worker('w2');
  T.flag('slow-ack', 1800);
  T.C(['post', '@w1 @w2 work']);
  assert.ok(await until(() => T.has('ack-started')));
  T.unflag('slow-ack');
  T.setAgent(w2, 'running');
  await sleep(2300);
  assert.equal(T.sends(w1).length, 1);
  assert.equal(T.sends(w2).length, 0, 'w2 is busy, so it reads the post itself');
});
