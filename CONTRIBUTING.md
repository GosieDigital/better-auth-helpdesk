# Contributing

## Setup

You need [Bun](https://bun.sh) 1.5 or later. For the packaging test also Node.js 22 and pnpm.

```bash
bun install
```

```bash
bun run check
```

`check` runs lint, types, tests, the build and the size budget. CI runs the same script. Other suites:

| Command                 | What it proves                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------ |
| `bun run test:compat`   | Every supported Better Auth version passes. Accepts versions: `bun run test:compat 1.7.31`       |
| `bun run test:package`  | The packed tarball works on Node.js, and its types resolve under strict pnpm                     |
| `bun run test:postgres` | The repository contract holds on PostgreSQL. Needs `TEST_POSTGRES_URL` for a disposable database |
| `bun run bench`         | Prints baselines for the hot paths                                                               |

## Before you change something

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) shows the layers and what may depend on what.
- [docs/SPECIFICATION.md](docs/SPECIFICATION.md) says what is in scope; [docs/ROADMAP.md](docs/ROADMAP.md) what is
  not yet. Please open an issue before building something from the roadmap.
- The conventions, including the mistakes that are easy to make, are in
  [the project skill](.claude/skills/gosiedigital-helpdesk-development/SKILL.md). They apply to people too.

Write the test first, and check that it fails for the right reason. A security rule needs a test that fails when
the rule is removed. A new runtime dependency or a change to a public contract needs an ADR in `docs/DECISIONS/`.

## Working with Claude Code

`CLAUDE.md`, the skills and the agent roles in `.claude/` are set up for this repository. `.claude/settings.json`
blocks publishing, force-pushing and reading `.env` files. Such rules match commands by prefix and are a safety net,
not a boundary: use the `/sandbox` command as well where your system supports it, and keep publishing credentials
out of development machines.

## Releasing

1. Run `check`, `test:compat`, `test:package` and `test:postgres`.
2. Update `CHANGELOG.md`, the version in `package.json`, and the versions in `docs/COMPATIBILITY.md`.
3. A maintainer publishes. Nothing in this repository publishes automatically.
