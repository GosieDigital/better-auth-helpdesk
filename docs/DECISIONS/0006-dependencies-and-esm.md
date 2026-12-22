# 6. zod as a regular dependency, ESM only

**zod is a dependency, not a peer.** We import it at runtime. As a peer it would conflict in applications that
still use zod 3 themselves; as a regular dependency, package managers share the zod 4 copy that Better Auth
brings. Taking it from `better-auth` is not possible: its runtime re-export was removed during the 1.7 line.

**better-call is a peer,** because our published types name its types. Without the declaration they would turn
into `any` under package managers that do not hoist. Nothing imports it at runtime. It is optional since 0.0.2:
Better Auth always brings it, and a required peer made npm add a second, newer copy in a fresh install.
`test:package` checks both: that the published code imports only `better-auth` and `zod`, and that the types resolve. `@better-fetch/fetch` is
not needed at all.

**No CommonJS build.** Better Auth itself is ESM only, so a CommonJS build would serve nobody. Node.js 22 can
`require()` ES modules.

**Built with Bun, for any runtime.** The build targets browsers, which excludes Bun and Node.js APIs. The
packed result is tested on Node.js.
