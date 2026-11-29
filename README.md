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

- Claude Code with the Agent tool (background subagents). SendMessage is used to revive stopped workers when available; without it the coordinator respawns them, and they resume where they stopped reading.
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

`node --test` from the repository root runs `tests/swarm.test.mjs`. It drives the real CLI, UI server and monitor in throwaway `SWARM_ROOT` directories and takes about 30 seconds.

## Licence

[MIT](LICENSE)
