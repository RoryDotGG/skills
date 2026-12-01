// Regression tests for the Paseo parts of skills/pswarm/scripts/pswarm.mjs: spawning through `paseo run`,
// delivery through `paseo send`, status from `paseo ls`, kill and respawn. The board itself is the same
// code as /swarm and is covered by swarm.test.mjs. Each test drives the real CLI and UI server against a
// throwaway PSWARM_ROOT and a fake `paseo` CLI (PASEO_CLI) that records its calls. Run: node --test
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
const servers = [];
after(() => {
  for (const pid of servers) {
    try {
      process.kill(pid);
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

// The fake keeps agents in agents.json ({id: status}) and appends every call to calls.jsonl.
// `run` fails while a file named fail-run exists.
const FAKE = `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const dir = process.env.FAKE_PASEO_DIR, a = process.argv.slice(2);
const agentsFile = path.join(dir, 'agents.json');
const agents = fs.existsSync(agentsFile) ? JSON.parse(fs.readFileSync(agentsFile, 'utf8')) : {};
const save = () => fs.writeFileSync(agentsFile, JSON.stringify(agents));
const call = { args: a, env_agent: process.env.PASEO_AGENT_ID || null };
const pf = a.indexOf('--prompt-file');
if (pf >= 0) call.prompt = fs.readFileSync(a[pf + 1], 'utf8');
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify(call) + '\\n');
if (a[0] === 'ls') console.log(JSON.stringify(Object.entries(agents).map(([id, status]) => ({ id, status }))));
else if (a[0] === 'inspect') console.log(JSON.stringify({ Id: a[1], Provider: 'claude', Model: 'claude-opus-5-5', Mode: 'auto', Thinking: 'high' }));
else if (a[0] === 'run') {
  if (fs.existsSync(path.join(dir, 'fail-run'))) { console.error('provider unavailable'); process.exit(1); }
  const id = 'agent-' + (Object.keys(agents).length + 1);
  agents[id] = 'running'; save();
  if (a.includes('--new-workspace')) console.log('Created workspace wks_' + id.replace('-', '') + ' - x');
  console.log(JSON.stringify({ agentId: id, status: 'running' }, null, 2));
} else if (a[0] === 'send') { agents[a[1]] = 'running'; save(); console.log('{}'); }
else if (a[0] === 'archive') { delete agents[a[1]]; save(); }
`;

function setup({ cwd } = {}) {
  const root = mkdtemp('pswarm-test-');
  const fake = mkdtemp('pswarm-fake-');
  const bin = path.join(fake, 'paseo');
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });
  const env = { ...process.env, PSWARM_ROOT: root, PASEO_CLI: bin, FAKE_PASEO_DIR: fake, PSWARM_TICK_MS: '300', PASEO_AGENT_ID: 'coord-1' };
  const run = (args, { input = '', agent = 'coord-1', dir } = {}) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [CLI, ...args], { env: { ...env, PASEO_AGENT_ID: agent ?? '' }, input, cwd: dir, encoding: 'utf8' }) };
    } catch (e) {
      return { code: e.status, out: `${e.stdout}${e.stderr}` };
    }
  };
  const agents = () => JSON.parse(fs.readFileSync(path.join(fake, 'agents.json'), 'utf8'));
  const setAgent = (id, status) => {
    const a = fs.existsSync(path.join(fake, 'agents.json')) ? agents() : {};
    if (status === null) delete a[id];
    else a[id] = status;
    fs.writeFileSync(path.join(fake, 'agents.json'), JSON.stringify(a));
  };
  setAgent('coord-1', 'running');
  const calls = (cmd) => {
    const f = path.join(fake, 'calls.jsonl');
    const all = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    return cmd ? all.filter((c) => c.args[0] === cmd) : all;
  };
  const r = run(['start', '--title', 'test', ...(cwd ? ['--cwd', cwd] : [])]);
  assert.equal(r.code, 0, r.out);
  const server = JSON.parse(fs.readFileSync(path.join(root, 'server.json'), 'utf8'));
  servers.push(server.pid);
  const id = r.out.match(/Swarm (\S+) started/)[1];
  const as = (name, agent = name === 'coordinator' ? 'coord-1' : null) => (args, opts = {}) => run(['--swarm', id, '--as', name, ...args], { agent, ...opts });
  const members = () => JSON.parse(fs.readFileSync(path.join(root, id, 'members.json'), 'utf8')).members;
  const state = (n) => JSON.parse(fs.readFileSync(path.join(root, id, 'state', `${n}.json`), 'utf8'));
  return { root, fake, id, server, as, C: as('coordinator'), calls, agents, setAgent, members, state };
}

async function until(fn, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (fn()) return true;
  return false;
}

function pagePost(server, id, text) {
  return new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port: server.port, agent: false, method: 'POST', path: `/api/post?swarm=${id}`, headers: { 'Content-Type': 'application/json', 'X-Swarm-Token': server.token } }, (r) => {
      let b = '';
      r.on('data', (c) => (b += c));
      r.on('end', () => resolve(JSON.parse(b)));
    });
    q.on('error', reject);
    q.end(JSON.stringify({ text }));
  });
}

test('start refuses outside a Paseo agent', () => {
  const root = mkdtemp('pswarm-test-');
  const env = { ...process.env, PSWARM_ROOT: root };
  delete env.PASEO_AGENT_ID;
  assert.throws(() => execFileSync(process.execPath, [CLI, 'start', '--title', 'x'], { env, encoding: 'utf8', stdio: 'pipe' }), /PASEO_AGENT_ID is not set/);
  assert.ok(!fs.existsSync(path.join(root, 'server.json')), 'no server started');
});

test('add spawns a Paseo agent with the caller\'s settings, and a failed spawn rolls the member back', () => {
  const T = setup();
  const r = T.C(['add', '--name', 'parser', '--prompt-prefix', 'You are a subagent.', '--brief', 'parse things']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Spawned Paseo agent agent-2 \(claude\/claude-opus-5-5, mode auto, thinking high\)/);
  const run = T.calls('run').at(-1);
  const opt = (k) => run.args[run.args.indexOf(k) + 1];
  assert.equal(opt('--provider'), 'claude/claude-opus-5-5');
  assert.equal(opt('--mode'), 'auto');
  assert.equal(opt('--thinking'), 'high');
  assert.ok(run.args.includes(`pswarm=${T.id}`) && run.args.includes('pswarm-member=parser'));
  assert.equal(run.env_agent, 'coord-1', 'spawned from the coordinator, so Paseo parents it');
  assert.match(run.args.at(-1), /^You are a subagent\.\n\nYou are "parser".*\n.*bin\/parser join$/s);
  assert.equal(T.members().parser.agent_id, 'agent-2');

  // Flags win over inherited settings and are validated.
  assert.equal(T.C(['add', '--name', 'x1', '--provider', 'codex/gpt-5.4', '--mode', 'full-access', '--brief', 'b']).code, 0);
  assert.equal(T.calls('run').at(-1).args[T.calls('run').at(-1).args.indexOf('--provider') + 1], 'codex/gpt-5.4');
  assert.match(T.C(['add', '--name', 'x2', '--provider', 'bad provider', '--brief', 'b']).out, /not a valid Paseo provider/);

  // A spawn failure keeps nothing but the brief, so the same add works once the cause is fixed.
  fs.writeFileSync(path.join(T.fake, 'fail-run'), '');
  const bad = T.C(['add', '--name', 'lexer', '--brief', 'lex things']);
  assert.notEqual(bad.code, 0);
  assert.match(bad.out, /paseo run failed for lexer: provider unavailable[\s\S]*run the same add again/);
  assert.equal(T.members().lexer, undefined);
  fs.rmSync(path.join(T.fake, 'fail-run'));
  assert.equal(T.C(['add', '--name', 'lexer', '--brief', 'lex things']).code, 0);
});

test('a branch member gets a new worktree branched off the checkout\'s current branch', () => {
  const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' }).trim();
  const repo = mkdtemp('pswarm-repo-');
  g(repo, 'init', '-q', '-b', 'feature');
  g(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'base');
  const T = setup({ cwd: repo });
  const r = T.C(['add', '--name', 'auth', '--workspace', 'branch', '--brief', 'b']);
  assert.equal(r.code, 0, r.out);
  const args = T.calls('run').at(-1).args;
  const opt = (k) => args[args.indexOf(k) + 1];
  const branch = `pswarm-${T.id.slice(-4)}-auth`;
  assert.equal(opt('--new-workspace'), 'worktree');
  assert.equal(opt('--worktree-mode'), 'branch-off');
  assert.equal(opt('--new-branch'), branch);
  assert.equal(opt('--base'), 'feature');
  assert.equal(opt('--cwd'), repo);
  assert.equal(T.members().auth.workspace_id, 'wks_agent2');

  // A detached checkout has no branch to branch off or land into.
  g(repo, 'checkout', '-q', '--detach');
  assert.match(T.C(['add', '--name', 'auth2', '--workspace', 'branch', '--brief', 'b']).out, /is not on a branch/);
});

test('the server delivers posts to idle joined members once, and leaves running ones alone', { timeout: 30000 }, async () => {
  const T = setup();
  assert.equal(T.C(['add', '--name', 'w1', '--brief', 'b1']).code, 0);
  assert.equal(T.C(['add', '--name', 'w2', '--brief', 'b2']).code, 0);
  const w1 = T.as('w1', 'agent-2');
  assert.match(w1(['join']).out, /Never wait, poll or sleep/);
  T.as('w2', 'agent-3')(['join']);
  T.setAgent('agent-2', 'idle');
  T.setAgent('coord-1', 'idle');
  // w2 stays running: it reads the board itself.
  T.C(['post', '@w1 @w2 next: build the parser']);
  assert.ok(await until(() => T.calls('send').some((c) => c.args[1] === 'agent-2')), 'w1 was woken');
  const sent = T.calls('send').find((c) => c.args[1] === 'agent-2');
  assert.deepEqual(sent.args.slice(2, 5), ['--behavior', 'queue', '--no-wait']);
  assert.match(sent.prompt, /^\[pswarm\] New board posts for "w1"[\s\S]*coordinator → @w1 @w2 .*next: build the parser/);
  assert.equal(sent.env_agent, null, 'the server sends as the harness, not as the coordinator');
  assert.equal(T.state('w1').last_read_seq, 3);

  // Once only, even when it goes idle again; nothing to the running w2 or to the coordinator, which had nothing.
  T.setAgent('agent-2', 'idle');
  await sleep(1500);
  assert.equal(T.calls('send').filter((c) => c.args[1] === 'agent-2').length, 1);
  assert.equal(T.calls('send').filter((c) => c.args[1] !== 'agent-2').length, 0);

  // w1's [done] reaches the idle coordinator.
  w1(['post', '@coordinator [done] parser built']);
  assert.ok(await until(() => T.calls('send').some((c) => c.args[1] === 'coord-1' && /\[done\] parser built/.test(c.prompt))));

  // After the coordinator's [done], workers are no longer woken, but a user post still reaches the coordinator.
  T.setAgent('coord-1', 'running');
  T.C(['post', '[done] all finished']);
  T.setAgent('coord-1', 'idle');
  T.setAgent('agent-2', 'idle');
  await pagePost(T.server, T.id, '@w1 one more thing');
  await pagePost(T.server, T.id, 'thanks, one question');
  assert.ok(await until(() => T.calls('send').some((c) => c.args[1] === 'coord-1' && /one question/.test(c.prompt))));
  assert.equal(T.calls('send').filter((c) => c.args[1] === 'agent-2').length, 1);
});

test('status comes from Paseo, a gone agent is flagged for respawn, respawn replaces it and kill archives it', { timeout: 30000 }, async () => {
  const T = setup();
  T.C(['add', '--name', 'w1', '--brief', 'b']);
  T.C(['add', '--name', 'w2', '--brief', 'b']);
  T.as('w1', 'agent-2')(['join']);
  T.as('w2', 'agent-3')(['join']);
  T.setAgent('agent-3', 'idle');
  let st = T.C(['status']).out;
  assert.match(st, /^w1\s+worker\s+working/m);
  assert.match(st, /^w2\s+worker\s+waiting/m);

  // An archived agent reads as stopped; a mention to it brings a nudge to its owner after a minute.
  T.setAgent('agent-2', null);
  T.C(['post', '@w1 are you there?']);
  st = T.C(['status']).out;
  assert.match(st, /^w1\s+worker\s+stopped/m);
  assert.match(st, /revive each with `respawn --name <n>`: w1/);

  const r = T.C(['respawn', '--name', 'w1', '--provider', 'codex']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Respawned w1 as Paseo agent agent-\d+ \(codex\)/);
  const fresh = T.members().w1.agent_id;
  assert.notEqual(fresh, 'agent-2');
  assert.equal(T.members().w1.provider, 'codex');
  assert.match(T.as('w1', fresh)(['join']).out, /fresh instance of w1/);

  const k = T.C(['kill', '--name', 'w2']);
  assert.match(k.out, /archived its Paseo agent agent-3/);
  assert.equal(T.agents()['agent-3'], undefined);
  assert.match(T.as('w2', 'agent-3')(['post', 'hello']).out, /removed from the swarm/);
});
