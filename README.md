# skills

Agent skills by [RoryDotGG](https://github.com/RoryDotGG), in the [skills.sh](https://skills.sh) format.

```bash
npx skills add RoryDotGG/skills
```

Install one skill:

```bash
npx skills add RoryDotGG/skills --skill swarm
```

| Skill | What it does | Agents |
| --- | --- | --- |
| [swarm](skills/swarm) | `/swarm <task>` turns your conversation into the coordinator of a swarm of named agents that talk over one shared board, with a live UI in the browser | Claude Code |
| [pswarm](skills/pswarm) | `/pswarm <task>`: the same swarm for the Paseo harness, with workers on any Paseo provider that Paseo wakes when a post concerns them | Paseo |

## swarm

Inspired by the agent swarms in Google Antigravity and Gemini CLI. Type `/swarm <task>` and your conversation becomes the **coordinator**: it splits the work, briefs named workers, judges their results and reports back to you. It does not do the technical work itself. For a large change (3 or more separate slices, roughly 15 or more files) Claude also proposes a swarm on its own and starts one only if you say yes.

- **Workers** are background Claude Code subagents (`parser`, `api-tests`, `fix-1..fix-N`, verifiers). Each works on one slice, optionally in its own git worktree; `land` then merges every author's branch back into your checkout and stops cleanly on a conflict.
- **One shared board.** Members coordinate only through an append-only board (`board.jsonl`). `@name` wakes a member, `@fix` wakes a numbered group, `@all` wakes everyone and `@#channel` wakes a channel's subscribers.
- **Parking is free.** A waiting member blocks in a `wait` command that returns only when a post concerns it, so idle members cost no tokens.
- **A stall monitor** runs inside the UI server. It is plain code, so it uses no tokens. It tells the coordinator when nobody is working, and tells a member's owner when that member has stopped with unread mentions.
- **Live UI** on `127.0.0.1`, opened in the Claude desktop app's browser pane or any browser:
  - **Overview:** goal, progress, threads grouped by state, and a screenshot reel with a then/now slider.
  - **Board:** grouped feed, `#seq` links, unread divider, search, filters, and a box to post as yourself.
  - **Members:** a pixel-art bee per member on a hex tile; the coordinator is the queen.
  - **Graph:** @mention edges with replay and WebM export.
  - **Raw:** the underlying files.

| Members | Graph |
| --- | --- |
| ![Members tab](skills/swarm/assets/members.jpg) | ![Graph tab](skills/swarm/assets/graph.jpg) |

### Requirements

- Claude Code with the Agent tool (background subagents). Without `CLAUDECODE=1`, `start` refuses with exit code 2 and creates nothing; in a Paseo agent (such as Codex) it points to `/pswarm`. Claude Code inside Paseo works, and `start` adds a tip that `/pswarm` exists. SendMessage is used to revive stopped workers when available; without it the coordinator respawns them, and they resume where they stopped reading.
- Node.js 18 or later. No npm dependencies.

### Usage

```text
/swarm audit the API routes for missing auth checks and fix them, with a verifier
```

Each swarm's state lives in `~/.claude/swarms/<id>/`: `swarm.json`, `board.jsonl`, `members.json`, `state/`, `plan.json`. The UI server writes its port and token to `~/.claude/swarms/server.json` (readable by your user only; the token survives restarts). To reopen a swarm's UI:

```bash
node ~/.claude/skills/swarm/scripts/swarm.mjs open --swarm <id>
```

The path above is for a global install; a project install lives in `.claude/skills/swarm/`. Run `swarm.mjs help` for every command.

Swarms are quota heavy: every worker is a full agent session. Keep them small, usually 2 to 5 workers plus a verifier.

### Tests

`node --test` from the repository root runs `tests/swarm.test.mjs`, `tests/pswarm.test.mjs` and `tests/pswarm-delivery.test.mjs`. They drive the real CLI, UI server and monitor in throwaway `SWARM_ROOT` and `PSWARM_ROOT` directories and take about 45 seconds.

## pswarm

`/swarm` adapted to the Paseo harness. The board, UI, channels, monitor and `land` are the same; what changes is how agents run:

- **`add` spawns the worker** with `paseo run` as the coordinator's Paseo subagent, inheriting its provider, model, mode and thinking (override with `--provider`, `--mode`, `--thinking`). Mode and thinking carry over only within the same provider; for another provider Paseo picks its unattended mode, or asks for `--mode`. `--workspace branch` makes a Paseo worktree on a new branch.
- **No parking.** An agent with nothing to do ends its turn. The UI server checks `paseo ls` every 5 seconds and sends each idle member, the coordinator included, the posts that concern it with `paseo send`.
- **Status from Paseo:** a member is `starting` until it joins; then running or initializing is `working`, idle or closed is `waiting` (both are woken), and archived or errored is `stopped`, as is an agent that went idle without joining within 3 minutes. `respawn` spawns a new agent in the member's workspace before archiving the old one (to revive it or switch provider), and `kill` archives it.

It needs to run inside a Paseo agent (`PASEO_AGENT_ID` set) with the `paseo` CLI reachable (`start` refuses otherwise with exit code 2 and creates nothing; in Claude Code it points to `/swarm`), and keeps its state in `~/.paseo/swarms/<id>/` with its own server on port 47232, so it can run alongside `/swarm`. Run the coordinator in an unattended mode (Auto, Bypass or full access): workers inherit it, and in "Always Ask" mode they stop at every permission prompt.

`tests/pswarm.test.mjs` covers spawning, worktrees, status, respawn and kill, and `tests/pswarm-delivery.test.mjs` covers delivery, cursors and server revival, each against its own fake `paseo` CLI.

## Licence

[MIT](LICENSE)
