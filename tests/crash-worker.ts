import { Database } from "bun:sqlite";
import { createAuth } from "./harness.js";

// Started by events.test.ts as a process of its own: commits a ticket, then dies in the hook.
const auth = await createAuth(
  {
    hooks: {
      afterTicketCreate() {
        process.stdout.write("delivering");
        process.kill(process.pid, "SIGKILL");
      },
    },
  },
  { database: new Database(process.argv[2]) },
);
await auth.api.ingestHelpdeskTicket({
  body: { email: "c@example.com", subject: "S", body: "B" },
});
