# 10. Erasing a contact happens in steps

**Proposed for 0.0.4. Not approved and not implemented.**

0.0.3 erases a contact in one transaction, however many tickets it has. With 10,000 tickets, Prisma's default limit of
5 seconds ends it every time, and on MySQL a visitor waited 2 seconds meanwhile. See
[HD-05](../audits/0.0.4-audit.md#hd-05).

- **First step: anonymize.** One transaction removes name and address, ends the tokens, releases the identity key and marks
  the contact as deleted. From here on nobody can file for it.
- **Then 100 tickets per transaction,** each with its conversations, messages and tokens. No ticket is ever half deleted.
- **Last step:** the merged contacts, the contact, and the `contact.deleted` event, in one transaction. The event still means
  that everything is gone.
- **An interruption leaves an anonymized contact with some tickets.** Calling `contact.delete` with `erase` again finishes
  it. 0.0.3 already allows erasing an anonymized contact. The endpoint still answers only when everything is gone.
- **What we give up:** all or nothing. Messages are free text, so until the repeat, some personal data can remain. The error
  tells the caller, as it does today.
- **No background job.** It would need a queue, a state the host can ask for, and an answer to who repeats it.
- **The repository gets one optional method.** Without it, a custom repository erases in one transaction as before.
- **`beforeContactDelete` runs once per call,** before the first step, so a legal hold still stops everything.

Rejected: only documenting longer limits. It helps Prisma, but MySQL holds its locks just as long.
