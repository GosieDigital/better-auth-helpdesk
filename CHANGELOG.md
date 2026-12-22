# Changelog

This project follows [Semantic Versioning](https://semver.org). Before 1.0, a minor version may contain breaking
changes. New entries are generated from [changesets](docs/RELEASING.md); do not write them here.

## 0.0.1

First version.

- Tickets, conversations, messages, internal notes and contacts as a Better Auth plugin
- One helpdesk per application, or one per Better Auth organization
- Roles and permissions mapped from Better Auth roles
- Customers without accounts, through one-ticket access tokens
- Before hooks that reject; after hooks and a realtime provider fed by a transactional outbox
- Optimistic locking, idempotency keys, cursor pagination
- Typed server API and client plugin
- Repository contract with a default implementation on the Better Auth database adapter

Supports Better Auth 1.7.21 and later 1.7 releases, and 1.8.0-beta.13 experimentally.
