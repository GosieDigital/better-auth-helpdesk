# Contributing

## Setup

You need [Bun](https://bun.sh) 1.5 or later. For the packaging test also Node.js 22 and pnpm.
`bun install` also sets up the Git hooks.

```bash
bun install
```

```bash
bun run check
```

`check` runs lint, types, tests, the build and the size budget. CI runs the same script. Other suites:

| Command                 | What it proves                                                                                                    |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `bun run test:compat`   | The oldest supported Better Auth version, the current one and the beta pass. Others: `bun run test:compat 1.7.25` |
| `bun run test:package`  | The packed tarball runs and its types resolve, installed with npm, Bun and strict pnpm                            |
| `bun run test:postgres` | The repository contract holds on PostgreSQL. Needs `TEST_POSTGRES_URL` for a disposable database                  |
| `bun run test:mysql`    | The same on MySQL. Needs `TEST_MYSQL_URL` for a disposable server, without a database name                        |
| `bun run test:orm`      | The same through Drizzle and Prisma. Needs both variables                                                         |
| `bun run test:upgrade`  | Databases that the published 0.0.2 created and filled can be migrated and used. Needs both variables              |
| `bun run bench`         | Prints baselines for the hot paths                                                                                |

## Before you change something

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) shows the layers and what may depend on what.
- [docs/SPECIFICATION.md](docs/SPECIFICATION.md) says what is in scope; [docs/ROADMAP.md](docs/ROADMAP.md) what is
  not yet. Please open an issue before building something from the roadmap.
- The conventions, including the mistakes that are easy to make, are in
  [the project skill](.claude/skills/gosiedigital-helpdesk-development/SKILL.md). They apply to people too.

Write the test first, and check that it fails for the right reason. A security rule needs a test that fails when
the rule is removed. A new runtime dependency or a change to a public contract needs an ADR in `docs/DECISIONS/`.

## Commits

Messages follow [Conventional Commits](https://www.conventionalcommits.org): `type(optional scope): what changes`, with
one of `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `perf`, `ci`, `build`, `style` or `revert`. For example:

```
fix: keep the ticket open when a reply races an update
```

If a pull request is squashed, its title becomes the message and has to follow the same rule.

| Git hook     | What it does                                                                          | Rules                |
| ------------ | ------------------------------------------------------------------------------------- | -------------------- |
| `pre-commit` | Formats and lints the staged files, and nothing else                                  | `.lintstagedrc.json` |
| `commit-msg` | Checks the message                                                                    | `.commitlintrc.json` |
| `pre-push`   | Types and tests. `PRE_PUSH=full` runs all of `check` instead; `PRE_PUSH=off` skips it | `.husky/pre-push`    |

`HUSKY=0` turns all of them off, for example in containers and scripts; CI sets it. CI repeats every check, so skipping
a hook only delays the answer. A Git client that does not find `bun` needs its folder on `PATH`: put
`export PATH="$HOME/.bun/bin:$PATH"` into `~/.config/husky/init.sh`.

## Changesets

A pull request that changes `src/`, or anything in `package.json` that users notice, needs a changeset: what users will read in the changelog, and how big the change is.

```bash
bun run changeset
```

Commit the file it creates. A change that users will not notice gets an empty one:

```bash
bun run changeset --empty
```

Versions and `CHANGELOG.md` are generated from these files. Do not edit either by hand. The one exception is 0.0.1
itself, which [has no changeset](docs/RELEASING.md#the-first-release-001).

## Working with Claude Code

`CLAUDE.md`, the skills and the agent roles in `.claude/` are set up for this repository. `.claude/settings.json`
blocks publishing, force-pushing and reading `.env` files. Such rules match commands by prefix and are a safety net,
not a boundary: use the `/sandbox` command as well where your system supports it, and keep publishing credentials
out of development machines.

## Releasing

Described in [docs/RELEASING.md](docs/RELEASING.md). Nothing in this repository publishes by itself.
