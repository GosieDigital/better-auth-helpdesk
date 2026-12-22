# Releasing

Versions come from [changesets](https://changesets.dev). Two workflows are involved, and only a person can start the
second one.

| Workflow      | Starts                  | Does                                                                                               | Can publish |
| ------------- | ----------------------- | -------------------------------------------------------------------------------------------------- | ----------- |
| `release.yml` | On every push to `main` | If changesets are pending, opens or updates the pull request "chore: version packages"             | No          |
| `publish.yml` | By hand                 | Checks, runs CI, packs, waits for approval, publishes, then creates the Git tag and GitHub release | Yes         |

0.0.1 was published by hand on 2026-12-22, because npm only lets you configure trusted publishing
[for a package that already exists](https://docs.npmjs.com/cli/v11/commands/npm-trust). It has no provenance statement.
Every later version comes from `publish.yml`, which adds one.

## Setup before the second release

Do it in this order. The environment is what npm trusts, so it has to be protected first.

1. **Repository visibility.** On the GitHub plans Free, Pro and Team, required reviewers exist only in public
   repositories. In a private one `publish.yml` refuses to run.
2. **GitHub, _Environments_:** create `npm`. Add required reviewers, limit it to the branch `main`, and do not allow
   administrators to bypass the rules. With two or more maintainers, also prevent self-review.
3. **GitHub, _Rules_:** protect `main`: pull requests only, no force pushes, and the CI jobs `check`, `compatibility`,
   `package`, `postgres`, `mysql`, `orm`, `upgrade` and `conventions` required.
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

## Every release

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

**Exception: 0.0.3.** It adds features, changes the database schema and breaks some custom roles and repositories, so by
this table it would be 0.1.0. It is released as a patch on purpose: 0.1.0 is reserved for the next product milestone. Its
changesets say `patch`, and its changelog starts with the migration. The table applies again to every later version.

Changesets does not treat versions below 1.0 differently, so choosing "major" for a breaking change really releases
1.0.0.
