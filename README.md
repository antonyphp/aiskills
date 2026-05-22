# aiskills

> Generic, auto-authenticated CLI for installing AI agent skills.
> Forked from [vercel-labs/skills](https://github.com/vercel-labs/skills) — this fork
> drops telemetry, adds the DNB Radical AI agents (RaiCode and RaiWork), and adds
> automatic interactive `gh auth login` retry on private-repo clone failures.

```bash
# Public repo, any agent
npx aiskills add owner/repo

# Install for RaiWork specifically
npx aiskills add owner/repo --agent raiwork

# Private repo on any host (github.com, GHE, …):
# the first failed clone triggers `gh auth login --hostname <host>`
# automatically. Tell aiskills to install once you're signed in.
npx aiskills add https://my-private-host.example.com/org/repo --agent raiwork
```

## Why this exists

The Vercel `skills` CLI is great, but a couple of things made it awkward for use
inside DNB:

1. **No first-class slot for RaiCode / RaiWork.** Skills are expected to land
   under `~/.claude/skills/` or `~/.raiwork/skills/` — but neither shows up in
   the Vercel agent picker as an obvious target.
2. **Private repositories on GitHub Enterprise (or any non-default host)
   require you to manually run `gh auth login` first.** Most users hit a
   confusing auth error and walk away.
3. **No host-specific installer scripts should be needed.** A generic CLI
   should be able to clone `https://anything.example.com/org/repo` without
   anyone hardcoding host names.

`aiskills` solves these:

- **RaiCode** and **RaiWork** are first-class agents, surfaced at the top of
  the agent picker. RaiCode targets `~/.claude/skills/` (since RaiCode is a
  Claude Code wrapper). RaiWork targets `~/.raiwork/skills/`.
- **No host names are hardcoded anywhere in the codebase.** When a clone fails
  with an authentication error, aiskills extracts the URL's hostname, checks
  whether the GitHub CLI (`gh`) can sign in to it, and runs
  `gh auth login --hostname <host> --git-protocol https --web` interactively.
  Then it retries the clone exactly once. This works for `github.com`, any
  GitHub Enterprise instance, or anywhere `gh` understands.
- **Telemetry is removed.** `track()` and friends are no-op stubs. aiskills
  never sends data anywhere.

## Install

`aiskills` is published as an npm package. Until a stable release is on the
npm registry, install it directly from this GitHub repo:

```bash
npx github:antonyphp/aiskills add owner/repo --agent raiwork
```

(Once published to npm, this becomes `npx aiskills add ...`.)

## Commands

| Command | Description |
|---|---|
| `add <package>` | Add a skill package. Aliases: `a`, `i`, `install` |
| `remove [skills]` | Remove installed skills. Aliases: `rm`, `r` |
| `list` | List installed skills. Alias: `ls` |
| `find [query]` | Search for skills interactively |
| `update [skills…]` | Update skills to latest versions. Alias: `upgrade`, `check` |

Run `aiskills --help` for the complete option list.

## How auto-auth works

When you run `aiskills add <url>`:

1. `git clone <url>` is attempted with `GIT_TERMINAL_PROMPT=0` (no interactive
   git prompts — those are clunky in CLI tools).
2. If the clone fails with a recognisable authentication error (401, 403,
   "Authentication failed", "Permission denied", "Repository not found",
   etc.), aiskills:
   - Parses the URL to extract its hostname.
   - Checks `gh --version` — if not installed, prints a clear message
     pointing at <https://cli.github.com> and exits.
   - Checks `gh auth status -h <hostname>` — if already signed in but the
     clone still fails, surfaces a "you may need `gh auth refresh -s repo`"
     hint and exits.
   - Otherwise runs `gh auth login --hostname <hostname> --git-protocol https --web`
     attached to your TTY. You complete the browser-based SSO flow.
3. After auth completes, the clone is retried exactly once.

For SSH-form URLs (`git@host:owner/repo`), aiskills also tries an HTTPS
rewrite (`https://host/owner/repo`) before giving up — purely a mechanical
URL transformation, not a host-specific code path.

You can disable the auto-auth behaviour entirely by setting
`AISKILLS_NO_AUTO_AUTH=1`.

## Agents

The full agent matrix is inherited from upstream Vercel `skills`. Two agents
are added on top:

- **`raiwork`** — DNB's desktop AI assistant. Installs to `~/.raiwork/skills/`.
- **`raicode`** — DNB's Claude Code wrapper. Installs to `~/.claude/skills/`
  (same target as `claude-code`, since RaiCode is a Claude Code wrapper).

In the interactive picker both agents appear at the top of the selectable
list. Use `--agent raiwork` or `--agent raicode` non-interactively.

## Differences from upstream `skills`

- ✅ All agent integrations preserved (Claude Code, Codex, Cursor, Windsurf,
  Goose, …)
- ➕ `raicode` and `raiwork` agents added
- ➕ Auto-authenticated clone via `gh auth login` on failure
- ➖ All telemetry removed (no audit, no event tracking, no skills.sh fetch)
- ➖ `init` command removed (write SKILL.md by hand — it's a 5-line file)
- ➖ `experimental_install` and `experimental_sync` commands removed
- ➖ Snapshot publish flow removed

## Development

Requires Node ≥ 22. Build is via `obuild` (which uses Rolldown — needs the
native binding for your platform).

```bash
git clone https://github.com/antonyphp/aiskills
cd aiskills
npm install
npm run build              # produces dist/cli.mjs
node bin/cli.mjs --help    # smoke test
```

The `dist/` folder is committed to the repo so `npx github:…` works without
running an install-time build step. Re-run `npm run build` after editing
`src/`.

## License

MIT (inherited from upstream `vercel-labs/skills`).
