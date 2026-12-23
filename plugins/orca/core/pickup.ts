// Orca's automation runs this every 10 minutes as its check. It starts the chat itself and always exits 1, so the automation
// never starts an agent of its own: those open in a terminal, where answers from the sheet can't reach them.
import { orcaCli } from "./cli.ts";
import { connectClyde } from "./clyde.ts";
import { openHome } from "./home.ts";
import { pickup } from "./start.ts";

let line: string;
try {
  line = await pickup({ clyde: connectClyde(), orca: orcaCli, home: openHome() });
} catch (e) {
  line = `The check failed. ${(e as Error).message}`.replace(/\s+/g, " ");
}
console.log(line);
process.exit(1);
