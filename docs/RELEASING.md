# Releasing

Versions come from [changesets](https://changesets.dev). Two workflows are involved, and only a person can start the
second one.

| Workflow      | Starts                  | Does                                                                                               | Can publish |
| ------------- | ----------------------- | -------------------------------------------------------------------------------------------------- | ----------- |
| `release.yml` | On every push to `main` | If changesets are pending, opens or updates the pull request "chore: version packages"             | No          |
| `publish.yml` | By hand                 | Checks, runs CI, packs, waits for approval, publishes, then creates the Git tag and GitHub release | Yes         |

## The first release, 0.0.1

`package.json` and `CHANGELOG.md` already say 0.0.1, so **0.0.1 has no changeset**. A changeset would turn it into
0.0.2 before 0.0.1 ever existed. Do not merge changesets until 0.0.1 is on npm.

Trusted publishing cannot do this release: npm only lets you
[configure it for a package that already exists](https://docs.npmjs.com/cli/v11/commands/npm-trust). So a person
publishes 0.0.1 once, and `publish.yml` does everything after that.

You need an npm account with two-factor authentication that may publish in the organization `gosiedigital`. You do not
need an npm token, and nothing is stored on GitHub.

1. Wait until CI is green on `main`, then check out exactly that commit in a new folder:

   ```bash
   git clone https://github.com/GosieDigital/better-auth-helpdesk.git release-0.0.1 && cd release-0.0.1
   ```

2. Check and pack it. This needs Bun 1.5 and Node.js 22 or newer.

   ```bash
   bun install --frozen-lockfile && bun run check && npm pack
   ```

3. Look at the content. It should be `dist/`, `README.md`, `LICENSE`, `CHANGELOG.md` and `package.json`.

   ```bash
   tar tzf gosiedigital-better-auth-helpdesk-0.0.1.tgz
   ```

4. Log in, and publish that file. npm asks for the second factor. **This cannot be undone:** a version number can never
   be used again.

   ```bash
   npm login
   ```

   ```bash
   npm publish ./gosiedigital-better-auth-helpdesk-0.0.1.tgz --access public
   ```

5. Tag the commit, and create a GitHub release for the tag with the text from `CHANGELOG.md`:

   ```bash
   git tag v0.0.1 && git push origin v0.0.1
   ```

6. Log out with `npm logout`.

This version has no provenance statement. Later ones get it automatically, if the repository is public.

## Setup for every release after that

Do it in this order. The environment is what npm trusts, so it has to be protected first.

1. **Repository visibility.** On the GitHub plans Free, Pro and Team, required reviewers exist only in public
   repositories. In a private one `publish.yml` refuses to run.
2. **GitHub, _Environments_:** create `npm`. Add required reviewers, limit it to the branch `main`, and do not allow
   administrators to bypass the rules. With two or more maintainers, also prevent self-review.
3. **GitHub, _Rules_:** protect `main`: pull requests only, no force pushes, and the CI jobs `check`, `compatibility`,
   `package`, `postgres` and `conventions` required.
4. **GitHub, _Actions → General_:** allow GitHub Actions to create and approve pull requests. `release.yml` needs it.
5. **npm, trusted publisher:** shortly before the second release, because the entry expires if nothing is published
   through it within two days. In the package settings, or with npm 11.15 or newer:

   ```bash
   npm trust github @gosiedigital/better-auth-helpdesk --repo GosieDigital/better-auth-helpdesk --file publish.yml --env npm --allow-publish
   ```

6. **npm, _Publishing access_:** choose "Require two-factor authentication and disallow tokens".
7. **GitHub, _Secrets and variables → Actions → Variables_:** set `NPM_PUBLISH_ENABLED` to `true`. Remove it to switch
   publishing off.

The variable and `scripts/release-guard.sh` prevent accidents. They do not stop somebody with write access, who can
change the workflow on a branch. Only the environment does: its reviewers and its limit to `main`.

## Every later release

1. Pull requests bring their changesets. Once they are on `main`, the release pull request opens. Its text says that
   merging publishes to npm. The action always writes that; here it is not true.
2. Review the version and the changelog text. GitHub may ask you to approve the CI run of this pull request. If it does
   not, start _CI_ by hand on the branch `changeset-release/main`.
3. Before merging, update the versions in [COMPATIBILITY.md](COMPATIBILITY.md) if the tested ones changed.
4. Merge it. Nothing is published yet.
5. Start _Publish to npm_ on `main` and type the version. A reviewer approves the last step.

`publish.yml` refuses if any of these is true: publishing is not switched on, the branch is not `main`, the typed
version is not the one in `package.json`, the changelog has no entry for it, changesets are still pending (delete
leftover empty ones), the environment has no reviewers or no branch limit, npm already has the version, or CI fails.

If npm has the new version but the tag or the GitHub release is missing, create them by hand for the commit of that run.
Running the workflow again does not help, because npm already has the version.

## Which version

| Changeset | From 0.0.1 | Use it for                                              |
| --------- | ---------- | ------------------------------------------------------- |
| patch     | 0.0.2      | Fixes                                                   |
| minor     | 0.1.0      | New features. **Before 1.0 also breaking changes**      |
| major     | 1.0.0      | Before 1.0: only the decision to declare the API stable |

Changesets does not treat versions below 1.0 differently, so choosing "major" for a breaking change really releases
1.0.0.
