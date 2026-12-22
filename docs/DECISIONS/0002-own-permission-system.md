# 2. A permission system separate from organization access control

Helpdesk permissions are a flat list of strings grouped into helpdesk roles. Better Auth roles are mapped to
those roles.

We could have added helpdesk statements to the organization plugin's access control. That would not work in
single-tenant mode, would make every host pass our statements into `organization({ ac, roles })`, and would
tie our permission names to another plugin's configuration.

The default mapping grants nothing to the organization role `member`. In many applications organizations are
customers, not support teams, and a wrong guess would expose every ticket.
