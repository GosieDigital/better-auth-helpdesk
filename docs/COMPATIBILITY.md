# Compatibility

A version counts as supported when the type check and the whole test suite pass on it. `bun run test:compat`
installs each one into an isolated copy and runs both.

| Better Auth   | Status           | Verification                                                                 | better-call | zod                 |
| ------------- | ---------------- | ---------------------------------------------------------------------------- | ----------- | ------------------- |
| 1.7.21        | Oldest supported | All tests and types pass                                                     | 1.4.5       | 4.3.6 (our minimum) |
| 1.7.31        | Stable target    | All tests and types pass; also the packed tarball on Node.js, and PostgreSQL | 1.4.6       | 4.6.7               |
| 1.8.0-beta.13 | Experimental     | All tests and types pass                                                     | 1.4.6       | 4.6.7               |

Last run: 2026-12-22, with Bun 1.5.0 on Linux x64. The releases between 1.7.21 and 1.7.31 are in range; of
those, 1.7.22 and 1.7.24 were also run.

The peer range excludes 1.8.0 itself on purpose: it is not out, so it is not tested.

## Why not 1.7.0

Releases up to 1.7.20 turn a `null` filter on a foreign key into `0` when ids are serial numbers, so the list
of unassigned tickets comes back empty. In addition, in the releases tested up to 1.7.4 the client drops the
visitor's token. Both work in 1.7.21, so we raised the minimum instead of carrying workarounds.

## What we use from Better Auth

| API                                                                                                                        | Import               |
| -------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `createAuthEndpoint` (including `.serverOnly`), `sensitiveSessionMiddleware`, `getAuthoritativeSessionFromCtx`, `APIError` | `better-auth/api`    |
| `getCurrentAdapter`                                                                                                        | `better-auth`        |
| `mergeSchema`                                                                                                              | `better-auth/db`     |
| Types: `BetterAuthPlugin`, `AuthContext`, `DBAdapter`, `Where`, `User` and others                                          | `better-auth`        |
| Type: `BetterAuthClientPlugin`                                                                                             | `better-auth/client` |
| Tables `organization`, `member` and `team`, read through the adapter                                                       | –                    |

Between 1.7.31 and 1.8.0-beta.13, the adapter, transaction, schema and client plugin types we use do not
differ. No version switches exist in the code.

## Runtimes

| Runtime       | Verification                                                                           |
| ------------- | -------------------------------------------------------------------------------------- |
| Node.js 22.24 | The packed package, server and client (`bun run test:package`)                         |
| Bun 1.5.0     | The whole suite                                                                        |
| Others        | Not tested. The code uses only web standard APIs (`crypto.subtle`, `Headers`, `btoa`). |
