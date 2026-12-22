# 9. Merged contacts stay as tombstones, and linking needs its own proof

## Merge

The tickets move to the target. The source stays, with `mergedIntoId`, and gives up its identity key.

- **Authors are never rewritten.** `message.authorContactId` and `conversation.contactId` keep the source: who wrote, and
  who opened the thread. Deleting the source would falsify that.
- **The key is released** so that a later message from that address becomes a new, unverified contact. Following the
  tombstone would let anyone who types the address write into the target's account.
- **Filing a ticket locks its contact.** In our tests, tickets filed during a merge otherwise stayed on the source.
- **A contact that belongs to a user cannot be the source.** One account would receive another account's tickets.
- **Merging, linking and deleting need real transactions** and refuse with `TRANSACTIONS_REQUIRED` otherwise.
- **There is no undo.**

## Deletion has two modes and no default

`anonymize` keeps the tickets, `erase` deletes them. Which one a request needs is for the host to decide, so it has to
say. Children are deleted explicitly: Better Auth's migration creates no foreign keys on MySQL.

## Linking a visitor's tickets to an account

`emailVerified` does not prove that whoever holds the session owns the mailbox. If somebody registers a victim's address
and the victim clicks the link of `/verify-email`, the registrant's older session becomes verified. Magic links and email
OTP remove earlier sessions first; `/verify-email` does not. OAuth claims and administrators set the flag as well.

So the plugin asks for its own proof. It sends a token to the address, through a callback of the host, and accepts it only
**from the session that asked for it**.

- The token is an HMAC over purpose, user, session, scope, contact, address and expiry. A click in another browser, or by
  another user, is refused.
- It is stateless. Using it twice does nothing: after the first time the contact is a tombstone.
- **Off by default.** It exists only if the host provides both an authorization callback and a sender.
- **Never automatic,** and never across organizations.
- **Not covered:** an account that its owner already shares with an attacker, for example after a password reset that left
  other sessions alive. Linking adds the tickets to that account like everything else in it.
