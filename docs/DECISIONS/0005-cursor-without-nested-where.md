# 5. Cursors without a nested where

Lists are sorted by a date. The usual cursor needs `date < x OR (date = x AND id < y)`, which Better Auth
`where` clauses cannot express. Offsets can, but skip and repeat items when rows are added.

## Since 0.0.2: date and id, in two queries

The cursor holds the date and the id of the last item. The next page is read in two steps:

1. the rest of that millisecond: `date in [x, x + 1 ms) AND id > y`, sorted by id;
2. if the page is not full yet, what comes after it, sorted by date.

A query can sort by one field only, so rows of one millisecond come out of step 2 in no particular order. If the
page ends among such rows, they are read again, sorted by id. Otherwise the next page would skip some of them and
repeat others.

- **Constant size.** Any number of rows may share a timestamp.
- **The database compares ids, never our code.** Collations differ, and only the database's own order is
  consistent with its own `id > y`.
- **A range instead of equality**, because a row written by other means can have microseconds.
- **Cost:** one more indexed query per following page, and another one when a page ends among equal timestamps.
- **A row added later, with the timestamp of an item already returned, is only seen if its id is higher.** Ids are
  random, so this is chance. Reading from the first page again shows it.
- **Not on Better Auth's memory adapter.** It sorts with `localeCompare` but compares by character code, so items of
  one timestamp can be missing or appear twice.

## Not signed

A cursor is encoded, not authenticated. A malformed one, or one of another sort order, is refused. A well-formed one
that we never issued is accepted, and means "start here". That is harmless: scope, owner and visibility are part of
every `where`, whatever the cursor says, and a caller may read the whole list anyway. It holds the id and the date of
an item that the caller has just received, so it reveals nothing either.

A signature would need a key, its rotation, and an error for every cursor older than that, and protect nothing. This
changes if a cursor ever carries something the server relies on, such as a filter or a scope.

## In 0.0.1: a list of ids

The cursor listed every id already returned for its date. With about 150 rows of one timestamp it exceeded the
8,192 characters that the API accepts, and paging stopped with an error. Cursors from 0.0.1 are refused with
`INVALID_CURSOR`, because they assume another order among equal timestamps. Reload the first page.
