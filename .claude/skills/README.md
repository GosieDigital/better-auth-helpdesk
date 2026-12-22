# Installed skills

Copied unmodified from the commits below (minus their OpenAI-specific `agents/` files), after
reading them. Licences are in `_licenses/`.

| Skill | Source | Used for |
|---|---|---|
| `grilling`, `grill-with-docs`, `domain-modeling`, `research`, `to-spec`, `to-tickets` | [mattpocock/skills](https://github.com/mattpocock/skills) at `6634aff3416b6cd9cc6ac825ab68349096ff35eb` (MIT) | Requirements, domain model, specification, tickets |
| `test-driven-development`, `systematic-debugging`, `requesting-code-review`, `verification-before-completion` | [obra/superpowers](https://github.com/obra/superpowers) at `522986dabe61efd8bee711a6ffe30df679cf6195` (MIT) | Implementation discipline |
| `gosiedigital-helpdesk-development` | This repository | Architecture rules and conventions |

Left out on purpose:

- Matt Pocock's `tdd`, `diagnosing-bugs` and `code-review` compete with the Superpowers skills for
  the same tasks, and his `implement-spec` builds on them.
- [better-auth/skills](https://github.com/better-auth/skills) is useful but had no licence file at
  `20c9e88a5c007461a703f1c213572b073196113e`, so it is not redistributed here. Install it for
  yourself if you want it.

Where a skill names other paths, this repository wins: decisions go to `docs/DECISIONS/`, the
glossary is in `docs/DOMAIN-MODEL.md`.
