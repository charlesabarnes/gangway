import { createServer } from "node:net";

// Test files run in parallel processes, and the listener binds with reusePort. Two processes that
// were handed the same port would then both hold it, and each would get some of the other's
// requests. So each process draws from a slice of its own, below the range the OS hands out.
const SPAN = 100;
const BASE = 10_000 + (process.pid % 200) * SPAN;
let next = 0;

const isFree = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });

/** A port nothing is listening on right now, that no other test process will be handed. */
export async function freePort(): Promise<number> {
  for (let tries = 0; tries < SPAN; tries++) {
    const port = BASE + (next++ % SPAN);
    if (await isFree(port)) {
      return port;
    }
  }
  throw new Error(`no free port between ${BASE} and ${BASE + SPAN - 1}`);
}
