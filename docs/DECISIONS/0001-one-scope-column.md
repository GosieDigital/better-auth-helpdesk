# 1. One scope column instead of two

Every tenant-owned row stores its scope as one string, `scopeKey` (`instance:default`,
`organization:<id>`), not as separate type and id columns. A query then cannot apply half of the tenant
filter, and each compound index needs one leading column.

Better Auth `where` lists cannot nest, and how an `OR` clause combines with the others is up to the adapter. A single
equality at the front of every list is the simplest filter to get right and to review.

The price: no foreign key to `organization`, so deleting an organization does not delete its helpdesk.
`purgeHelpdeskOrganization` exists for that.
