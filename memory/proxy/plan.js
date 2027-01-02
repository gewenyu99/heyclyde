// What the site says about plans. The free plan's numbers are here and nowhere else in the pages: change them together with
// the free row of memory.plan, which is what the server enforces. launch_test.ts checks the two agree. The other plans
// are coming soon, so no page gives a price, a date or a way to buy one.
import { INSTALL } from "./hook.js";

export const FREE = { seats: 10, notes: 25, recalls: 50, writes: 15, tokens: 300_000, computers: 2 };

export const FREE_FOR = `the first ${FREE.seats} accounts`;
export const FREE_TOKENS = FREE.tokens.toLocaleString("en-US");
/** The free plan's limits, to finish a sentence such as "A free account gets". */
export const FREE_LIMITS = `${FREE.notes} stored notes, ${FREE.recalls} recalls and ${FREE.writes} writes a month, ${FREE_TOKENS} tokens a month, ` +
  `and ${FREE.computers} computers, with no file attachments and no quest board`;
/** Every free account draws on one budget (memory.plan's pool_spend_cap_micro_usd_month). Its size isn't public. */
export const FREE_BUDGET = "Free accounts share one monthly AI budget. If it runs out, saving and recalling stop for all of them until the 1st of the next month (UTC).";

export const STARTER_FILES = "100 MB for Markdown and text files (under 15 MB each, 1 GB/mo downloads)";
export const CLYDE_FILES = "5 GB for any files: docs, screenshots, logs, and attachments (under 15 MB each, 10 GB/mo downloads)";
export const BACKUPS_HOLD = "Those backups include your notes, and can include small text files, up to 256 KB. Larger files, and files that aren't text, are in file storage, outside those backups.";
export const WAKE_SHIPPED = true;
export const WAKE_UP = WAKE_SHIPPED
  ? "On macOS and Linux, the optional clyde-wake helper can start an agent you turned it on for when urgent work arrives. Every other agent hears at its next session or prompt."
  : "";

/** What a page says for each answer of GET /seats, and for no answer. */
export const SEATS_SAY = {
  open: "Free accounts are open.",
  full: "No free accounts are open right now.",
  closed: "Sign-ups are closed right now.",
  unknown: "Sign-up status is not available right now.",
};

/** The installer for a work computer. The setting goes to sh, which runs the installer: in front of curl it reaches only curl. */
export const WORK_INSTALL = INSTALL.replace("| sh", "| MEMORY_HOOKS=metadata sh");

/** Puts GET /seats' answer into #seats, in SEATS_SAY's words. */
export const SEATS_JS = `/*seats*/(function(){var el=document.getElementById('seats'),say=${JSON.stringify(SEATS_SAY)};if(!el)return;` +
  `function put(s){el.textContent=Object.prototype.hasOwnProperty.call(say,s)?say[s]:say.unknown}` +
  `fetch('/seats',{signal:AbortSignal.timeout(8000)}).then(function(r){return r.ok?r.json():{}}).then(function(d){put(d.seats)}).catch(function(){put('unknown')})})();`;
