# Releasing

Versions come from [changesets](https://changesets.dev). Two workflows are involved, and only a person can start the
second one.

| Workflow      | Starts                                          | Does                                                                                               | Can publish |
| ------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------- | ----------- |
| `release.yml` | On every push to `main` with pending changesets | Opens or updates the pull request "chore: version packages"                                        | No          |
| `publish.yml` | By hand                                         | Checks, runs CI, packs, waits for approval, publishes, then creates the Git tag and GitHub release | Yes         |

## The first release, 0.0.1

`package.json` and `CHANGELOG.md` already say 0.0.1, so **0.0.1 has no changeset**. A changeset would turn it into
0.0.2 before 0.0.1 ever existed. Do not merge a release pull request until 0.0.1 is on npm.

npm sets up trusted publishing in the settings of an existing package, so a maintainer has to publish the first version
from their own computer:

1. Make sure CI is green on `main`, and check out exactly that commit in a clean folder.
2. Run `bun install --frozen-lockfile`, then `npm publish --dry-run`, and look at the list of files.
3. Log in with an npm account that may publish in the `@gosiedigital` scope and has two-factor authentication, and run
   `npm publish`.
4. Create the tag `v0.0.1` on that commit, and a GitHub release with the text from `CHANGELOG.md`.
5. Do the setup below, so that nobody has to publish from their computer again.

This version has no provenance statement. Later ones get it automatically, if the repository is public.

## Setup, once

**On npm**, in the package settings under _Trusted Publisher_: organization `GosieDigital`, repository
`better-auth-helpdesk`, workflow `publish.yml`, environment `npm`, and allow direct publishing. The entry expires if
nothing is published through it within two days, so add it shortly before the second release. After that, disallow
tokens in the package's publishing access settings.

**On GitHub**, in the repository settings:

- _Environments_: create `npm`. Add required reviewers and limit it to the branch `main`. **Without reviewers, whoever
  can start the workflow can publish.**
- _Secrets and variables → Actions → Variables_: set `NPM_PUBLISH_ENABLED` to `true`. Remove it to switch publishing
  off.
- _Actions → General_: allow GitHub Actions to create and approve pull requests. `release.yml` needs it.
- _Rules_: protect `main` and require the CI jobs.

There is no npm token anywhere, and none should be added.

## Every later release

1. Pull requests bring their changesets. Once they are on `main`, the release pull request opens.
2. Review it: the version, and the changelog text. GitHub does not start CI for pull requests that a workflow opened, so
   start _CI_ by hand on the branch `changeset-release/main`.
3. Before merging, update the versions in [COMPATIBILITY.md](COMPATIBILITY.md) if the tested ones changed.
4. Merge it. Nothing is published yet.
5. Start _Publish to npm_ on `main` and type the version. A reviewer approves the last step.

`publish.yml` refuses if publishing is not switched on, the branch is not `main`, the typed version is not the one in
`package.json`, the changelog has no entry for it, changesets are still pending (delete leftover empty ones), npm already has the version, or CI
fails.

## Which version

| Changeset | From 0.0.1 | Use it for                                              |
| --------- | ---------- | ------------------------------------------------------- |
| patch     | 0.0.2      | Fixes                                                   |
| minor     | 0.1.0      | New features. **Before 1.0 also breaking changes**      |
| major     | 1.0.0      | Before 1.0: only the decision to declare the API stable |

Changesets does not treat versions below 1.0 differently, so choosing "major" for a breaking change really releases
1.0.0.
