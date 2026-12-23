# Better Auth Helpdesk

A headless helpdesk plugin for Better Auth: tickets, conversations, contacts and permissions on the
host's existing auth and database. Not an application, a service or a UI.

## Boundaries

- `src/core/` holds the rules and imports neither Better Auth nor zod.
- Every repository call takes a server-resolved `HelpdeskScope`. Only `src/plugin/access.ts` creates one.
- Only documented Better Auth entry points; no `@better-auth/core`, no `dist` paths.
- `zod` is the only runtime dependency. Adding one needs an ADR.

Load the `gosiedigital-helpdesk-development` skill before changing `src/` or `tests/`.

## Commands (Bun 1.5)

- `bun run check`: lint, types, tests, build, size budget. Run before every commit.
- `bun test tests -t "name"`: one test.
- `bun run format`: fix formatting and safe lint findings.
- `bun run test:compat`: the oldest supported Better Auth version, the current one and the beta.
  `test:package`: the packed tarball with npm, Bun and pnpm.
- `TEST_POSTGRES_URL=... bun run test:postgres`: needs a disposable database. Also `test:mysql` with
  `TEST_MYSQL_URL` (no database name), and `test:orm` and `test:upgrade` with both.

## Not obvious

- Relative imports end in `.js`; NodeNext consumers of the type files need that.
- `tests/package/` is compiled against the packed tarball, not against `src/`.
- Changes to `src/` need a changeset: `bun run changeset`. Never edit the version or `CHANGELOG.md`.
- Commit messages are Conventional Commits; the Git hooks and CI check them.
- Never publish, force-push or merge without being asked to.

## Where things are documented

`docs/SPECIFICATION.md` scope and acceptance criteria · `ARCHITECTURE.md` · `DOMAIN-MODEL.md` glossary ·
`DATABASE-DESIGN.md` · `SECURITY.md` · `COMPATIBILITY.md` · `UPGRADING.md` · `ROADMAP.md` · `RELEASING.md` · `DECISIONS/` ADRs
