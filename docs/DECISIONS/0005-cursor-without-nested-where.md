# 5. Cursors that remember ids

Lists are sorted by a date. The usual cursor needs `date < x OR (date = x AND id < y)`, which Better Auth
`where` clauses cannot express. Offsets can, but skip and repeat items when rows are added.

Our cursor holds the last date and the ids already returned with exactly that date. The next page asks for
`date <= x AND id NOT IN (seen)`.

The cursor grows with the number of rows that share one millisecond, which is one or two in practice. A bulk
import that gives many rows the same timestamp breaks this: after roughly 150 of them the cursor exceeds the
8,192 characters that the API accepts. We accept that limit for 0.0.1.
