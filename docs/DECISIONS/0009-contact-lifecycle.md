# 9. Merged contacts stay as tombstones, and customers cannot link them

## Merge

The tickets move to the target. The source stays, with `mergedIntoId`, and gives up its identity key.

- **Authors are never rewritten.** `message.authorContactId` and `conversation.contactId` keep the source: who wrote, and
  who opened the thread. Deleting the source would falsify that.
- **The key is released** so that a later message from that address becomes a new, unverified contact. Following the
  tombstone would let anyone who types the address write into the target's account.
- **Filing a ticket locks its contact.** In our tests, tickets filed during a merge otherwise stayed on the source.
- **A contact that belongs to a user cannot be the source.** One account would receive another account's tickets.
- **Merging and deleting need real transactions** and refuse with `TRANSACTIONS_REQUIRED` otherwise.
- **There is no undo.**

## Deletion has two modes and no default

`anonymize` keeps the tickets, `erase` deletes them. Which one a request needs is for the host to decide, so it has to
say. Children are deleted explicitly: Better Auth's migration creates no foreign keys on MySQL.

## Linking a visitor's tickets to an account: deferred

A customer who files tickets as a visitor and then signs up would like to see them in the account. 0.0.3 does not do it.

We built it: a token went to the address by mail, and only the session that asked for it could use it. An independent
review took it apart, and we reproduced the result on Better Auth 1.7.31. **The token proves who reads the mail. The
tickets go to an account, and somebody else can have a key to that account.**

1. An attacker registers the victim's address with a password of their own.
2. The victim clicks the link of `/verify-email`. The account is verified now, and the attacker keeps the password.
3. The victim, signed in to that account, follows the linking flow exactly as intended.
4. The attacker signs in and reads the victim's tickets.

The same happened when the victim signed in with a magic link, with Google, or after a password reset with default
settings, and when the attacker moved their own account to the address with `/change-email`. Magic links do remove earlier
sessions and passwords, but only while the address is unverified.

- **Ending other sessions is not enough.** The password and linked providers stay.
- **A callback of the host cannot decide it.** It is not told how old the account's credentials are, and asking the host
  is not a proof.
- **Binding the token to a session does not hold everywhere.** A plugin such as `oneTimeToken()` can move the attacker's
  session into the victim's browser.

**When to look at this again:** if the plugin can make sure that the account has no session, password or provider older than
the proof of the mailbox. That is account recovery, and probably belongs in Better Auth. An alternative without accounts is
to mail the address new access links for its tickets.

An agent can merge a visitor into an account today. That is a decision of a person who has to know who is asking; see
[SECURITY.md](../SECURITY.md#deleting-personal-data).
