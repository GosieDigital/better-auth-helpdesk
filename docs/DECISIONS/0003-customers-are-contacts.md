# 3. Customers are contacts; visitors get one-ticket tokens

A customer is a contact in one scope, with an optional link to a Better Auth user. A visitor who files a
ticket gets a random token that opens this ticket only.

- **Not one token per contact.** Anyone can type anyone's address into a form. If a token opened all of a
  contact's tickets, typing an address would be enough to read them.
- **No automatic merging** of a visitor's contact with a user who has the same address, for the same reason.
- **Stored as a SHA-256 hash in a table**, not signed and stateless, so that tokens can be revoked. They have
  256 bits of randomness, so a slow hash would add nothing.
- **Sent in a header**, so that they do not end up in access logs and `Referer` headers.
- **Anonymous submission is off by default**, and organizations accept no customer tickets until the host
  provides `canSubmit`. Only the host knows which organizations run a public helpdesk.
