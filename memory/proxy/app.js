// Authenticated heyclyde.me app pages (R51-R65): /memories, /entries/<id>, /graph, /quests, /agents, /apps, /access, /cleanup, /usage, /settings, /invite.
// Notes are read-only here by design: every write, edit, quest, and agent configuration happens through MCP tool calls. The
// exceptions are the owner's to decide and no agent's: who may read restricted notes (/access, access-app.js), what is forgotten or
// erased (/cleanup, cleanup-app.js), and exporting everything or deleting the account (/settings).
// Self-contained ES module with nonce'd CSS and vanilla client script, zero external scripts, zero inline style attrs,
// zero slop, and zero matches of /\bmemory\b/i in visible copy.
import { AUTH_PROVIDERS, OR_RULE, providerButton } from "../design/auth.js";
import { AUTH_CSS } from "../design/css.js";
import { appLogo, copyBox, DESIGN_URL, esc, INSTALL, LEGAL, LOGO, MARK, MCP_URL, SCENE_IMG, shell, UNINSTALL } from "./pages.js";
import { FREE, FREE_FOR, FREE_TOKENS, SEATS_SAY } from "./plan.js";
import { accessClient } from "./access-app.js";
import { agentNames } from "./agent-names.js";
import { cleanupClient } from "./cleanup-app.js";
import { socialClient } from "./social.js";

const APP_ROUTES = [
  ["/memories", "Notes"],
  ["/graph", "Graph"],
  ["/quests", "Quests"],
  ["/agents", "Agents"],
  ["/apps", "Apps"],
  ["/access", "Access"],
  ["/cleanup", "Cleanup"],
  ["/usage", "Usage"],
  ["/settings", "Settings"],
];

// What deleting an account does, said once: Settings asks with these words, and the privacy page and the FAQ (site.js) repeat them.
export const DELETED_NOW = "Your notes, tasks, messages, and files are deleted from the live service right away. They age out of Supabase's daily database backups within 7 days.";
/** Every kind of record that outlives an account (billing/lapse.ts, memory.leave_account), or that no account's deletion reaches:
 * Supabase Auth's own tables auth.flow_state (its user_id has no foreign key), auth.oauth_clients, and auth.users for a link
 * nobody opened, or one opened after a close, which has an auth.sessions row too. A new person's Google or GitHub sign-in makes
 * auth.users, auth.identities and auth.sessions rows before Clyde can refuse it: closed leaves those and no account (auth.ts's
 * Closed), and full leaves an account with no seat. memory.oauth_consent has no scheduled cleanup: oauth.ts's handle
 * clears rows over a day old when the next app sign-in request comes, and until then sent_to is a masked address. An account's own auth.identities and auth.sessions rows go with it, and the
 * entry on unfinished sign-ins says so. Plain text only: the pages escape it, and /privacy is compared with it word for word. */
export const KEPT_AFTER = [
  "Supabase's daily database backups, for up to 7 days.",
  "If you had a free seat: we keep a code made from your email address, not the address itself (a keyed hash), and that month's use counts, so nobody gets a second seat.",
  "Short-lived failed sign-in records, plus sign-up attempt and token-revocation records. Failed sign-ins and sign-up attempts keep the network (IP) address they came from, to limit repeated tries. Once your account is deleted, a one-way code replaces your email address in sign-up attempts. All of these expire after 24 hours and the next cleanup clears them.",
  "An anonymous log entry that your account was deleted, or that a free seat was returned. It holds a short one-way code, with no email address or notes. The log also keeps the name, ID, and callback address of any app you approved or denied through OAuth, but not who did it. Log entries don't expire.",
  "Sign-ins that were started and never finished, by email link, Google, or GitHub. Supabase Auth may keep a record of these, which can include a user ID and, if Google or GitHub had already answered, their token. Finished sign-ins are different: Supabase Auth may keep your network (IP) address and your browser or app name with each one, and deletes those when your account is deleted. The name, picture, account ID, and GitHub username that Google or GitHub sent are deleted then too.",
  "The registration of every app that asked to connect to Clyde. Supabase Auth keeps the app's name, its callback address, and the dates, with no person or email address attached. Registrations don't expire.",
  "If a new email address asked for a sign-in link and nobody opened it, or it was opened after sign-ups closed: no Clyde account was created, so there is none to delete. Supabase Auth keeps that address, when the link was sent, and, if it was opened, the sign-in record with its network (IP) address and browser or app name, until you email support@heyclyde.me to have them removed. Our own record of the sign-up attempt, which has the address too, expires after 24 hours and the next cleanup clears it.",
  "If you're new and sign in with Google or GitHub while sign-ups are closed: no Clyde account is made, so there is none to delete. Supabase Auth still keeps your email address, name, profile picture, and Google or GitHub account ID, your username if you used GitHub, and the sign-in record with its network (IP) address and browser or app name, until you email support@heyclyde.me to have them removed. If you started from an app's sign-in page, we also keep a sign-up attempt with that network (IP) address and the name Google or GitHub, and a record of the app's request. Neither has your email address. Both expire after 24 hours. The next cleanup clears the sign-up attempt, and the next app sign-in request from anyone clears the record of the app's request.",
  "If you're new and no free seat is left, what stays depends on how you came. Google or GitHub, or an emailed website or app link sent while a seat was free and opened after the last one was taken: a Clyde account with your email address and no seat, plus Supabase Auth's sign-in record and email address, and what Google or GitHub sent if you used one of them. You can still sign in to Settings (heyclyde.me/settings) to export or delete that account and those Supabase Auth records yourself. If the link came from an app, a record of the app's request stays even after you delete the account. It has a masked version of your email address (the first letter, dots, and the domain), expires after 24 hours, and is cleared by the next app sign-in request from anyone. Google or GitHub from an app's sign-in page also leaves the two 24-hour records described above. An installer's link makes that account only if the terminal finishes connecting. If it doesn't, Supabase Auth keeps your email address until you email support@heyclyde.me to have it removed. The installer, when it's refused before a link is sent: a sign-up attempt with your network (IP) address, your email address, and a one-way code made from it. It expires after 24 hours and the next cleanup clears it. No email is sent, and Supabase Auth keeps nothing. The sign-in form on heyclyde.me, or an app's email form with a password, leaves the same attempt for an address with no account, also while sign-ups are closed. The sign-up form at heyclyde.me/invite, or an app's email form without a password: only a daily count, with nothing tied to you.",
  "If you have a paid plan: a record to cancel your subscription, cleared once it's cancelled.",
  "If we added your address to Clyde's allowlist by hand: that entry, until you ask us to remove it.",
];
/** How to take a copy or leave, as the FAQ (site.js) and the private notes guide (guides.js) answer it. */
export const EXPORT_OR_DELETE = "To take a copy or leave, open Settings (heyclyde.me/settings). Export my notes downloads an NDJSON archive, with one JSON record per line. " +
  `Delete my account asks you to confirm first. ${DELETED_NOW} What stays: ${KEPT_AFTER.join(" ")} ` +
  `To take Clyde off a computer too, run ${UNINSTALL} in its terminal. It removes only what the installer added and restores your apps' own memory settings. If an older installer kept no record of a setting, it goes back to the app's default. ` +
  "Files over 4 MB, and any past 2 GB in total, are listed in the export without their contents. For those, or if you can't sign in, email support@heyclyde.me from your account email.";

const APP_CSS = `
.app-wrap{flex:1;padding-block:12px 64px;display:grid;grid-template-columns:minmax(0,1fr);gap:20px;align-content:start}
.app-nav{display:flex;align-items:center;gap:2px;flex-wrap:wrap}
.app-nav .cl-nav__item{width:auto;flex:none}
.app-bar-user{margin-left:auto;display:flex;align-items:center;gap:8px;flex-wrap:wrap;font:var(--cl-text-small);color:var(--cl-ink-2)}
.app-head{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;flex-wrap:wrap;padding-bottom:14px;border-bottom:1.5px dashed var(--cl-rule-strong)}
.app-head h1{margin:4px 0 0}
.app-head-acts{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.app-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:16px;min-width:0}
.app-cols-2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
.app-cols-3{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;align-items:start}
@media (max-width:900px){.app-cols-3{grid-template-columns:minmax(0,1fr)}}
@media (max-width:720px){.app-cols-2{grid-template-columns:minmax(0,1fr)}}
.app-filters{display:grid;grid-template-columns:minmax(0,2fr) repeat(5,minmax(0,1fr)) auto;gap:10px;align-items:end;padding:16px}
@media (max-width:980px){.app-filters{grid-template-columns:repeat(2,minmax(0,1fr))}}
.app-form{display:grid;gap:14px;padding:20px}
.app-form-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px}
.app-actions{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
.app-meta{display:flex;gap:8px;flex-wrap:wrap;align-items:center;min-width:0}
.app-body{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;max-width:100%;font:var(--cl-text-body);color:var(--cl-ink)}
.app-table-wrap{max-width:100%;min-width:0;overflow-x:auto;border:1px solid var(--cl-rule);border-radius:var(--cl-radius-lg);background:var(--cl-paper-1)}
.app-table{width:100%;border-collapse:collapse;font:var(--cl-text-small);color:var(--cl-ink-2)}
.app-table th,.app-table td{text-align:left;vertical-align:top;padding:10px 14px;border-top:1px dashed var(--cl-rule)}
.app-table thead th{border-top:0;font:var(--cl-text-label);text-transform:uppercase;letter-spacing:.06em;color:var(--cl-ink-3);background:var(--cl-paper-0)}
.meter-list{display:grid;gap:12px}
.meter-row{display:grid;gap:8px;padding:16px}
.meter-top{display:flex;justify-content:space-between;gap:12px;align-items:baseline;flex-wrap:wrap}
.meter-num{font-variant-numeric:tabular-nums}
.meter-bar{width:100%;height:10px;border:1px solid var(--cl-rule-strong);border-radius:var(--cl-radius-pill);background:var(--cl-paper-2);overflow:hidden;appearance:none}
.meter-bar::-webkit-progress-bar{background:var(--cl-paper-2)}
.meter-bar::-webkit-progress-value{background:var(--cl-carbon);border-radius:var(--cl-radius-pill)}
.meter-bar::-moz-progress-bar{background:var(--cl-carbon);border-radius:var(--cl-radius-pill)}
.meter-bar--warn::-webkit-progress-value{background:var(--cl-warn)}
.meter-bar--warn::-moz-progress-bar{background:var(--cl-warn)}
.meter-bar--bad::-webkit-progress-value{background:var(--cl-bad)}
.meter-bar--bad::-moz-progress-bar{background:var(--cl-bad)}
.sign-prov-skel{display:grid;gap:16px}
.sign-prov-skel .cl-skel{height:46px;border-radius:var(--cl-radius-md)}
.sign-prov-skel .sign-or-skel{width:96px;height:14px}
.skel-short{width:38%}.skel-mid{width:68%}
.app-filters-extra{display:contents}
.app-filter-toggle{display:none}
.app-pager{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding-top:4px}
.app-pager-acts{display:flex;align-items:center;gap:8px}
@media (max-width:720px){
  .app-filter-toggle{display:inline-flex}
  .app-filters-extra{display:none;grid-column:1 / -1;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
  .app-filters-extra.is-open{display:grid}
}
.app-crumb-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.app-crumb{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font:var(--cl-text-small);color:var(--cl-ink-3);min-width:0}
.app-crumb ol{display:flex;align-items:center;gap:8px;flex-wrap:wrap;list-style:none;margin:0;padding:0;min-width:0}
.app-crumb li{display:inline-flex;align-items:center;gap:8px;min-width:0}
.app-crumb li+li::before{content:"/";color:var(--cl-rule-strong)}
.app-crumb__cur{color:var(--cl-ink);font-weight:600;overflow-wrap:anywhere}
.mcp-box{display:grid;gap:10px;padding:16px 18px;border:1px solid var(--cl-rule-strong);border-radius:var(--cl-radius-lg);background:var(--cl-paper-1)}
.mcp-box--sticky{background:var(--cl-sticky);border-color:var(--cl-sticky-edge)}
.mcp-box__head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.mcp-box__title{margin:0;font:var(--cl-text-title-3)}
.mcp-box__pre{margin:0;padding:11px 13px;border:1px dashed var(--cl-rule-strong);border-radius:var(--cl-radius-md);background:var(--cl-paper-0);font:var(--cl-text-mono);font-size:12.5px;line-height:1.5;white-space:pre-wrap;word-break:break-word;color:var(--cl-ink)}
.mcp-list{display:grid;gap:12px}
.onb-card{display:grid;gap:16px;padding:20px;border:1px solid var(--cl-carbon);border-radius:var(--cl-radius-xl);background:var(--cl-paper-1);background-clip:padding-box;box-shadow:var(--cl-copy-2)}
.onb-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;flex-wrap:wrap}
.onb-head h2{margin:4px 0 0}
.onb-track{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
@media (max-width:720px){.onb-track{grid-template-columns:minmax(0,1fr)}}
.onb-pill{display:grid;gap:6px;padding:12px 14px;border:1px solid var(--cl-rule-strong);border-radius:var(--cl-radius-lg);background:var(--cl-paper-0)}
.onb-pill.is-done{border-color:var(--cl-ok);background:var(--cl-ok-wash)}
.onb-pill__top{display:flex;align-items:center;justify-content:space-between;gap:8px;font:600 13px/1.2 var(--cl-font-sans);color:var(--cl-ink)}
.onb-pill__sub{font:var(--cl-text-small);color:var(--cl-ink-2)}
.onb-tabs{display:flex;gap:8px;flex-wrap:wrap}
.onb-tab{appearance:none;display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border:1px solid var(--cl-edge);border-radius:var(--cl-radius-pill);background:var(--cl-paper-1);color:var(--cl-ink-2);font:600 12.5px/1.2 var(--cl-font-sans);cursor:pointer}
.onb-tab img{width:16px;height:16px;display:block}
.onb-tab.is-active{border-color:var(--cl-ink);background:var(--cl-sticky);color:var(--cl-ink);box-shadow:var(--cl-copy-1)}
.onb-panel{display:grid;gap:12px}
.inv-stage{display:grid;gap:18px;align-content:start}
.inv-pass{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;padding:16px 20px;border:1px solid var(--cl-rule-strong);border-radius:var(--cl-radius-xl);background:var(--cl-paper-1);background-clip:padding-box;box-shadow:var(--cl-shadow-1)}
.inv-pass--partner{background:var(--cl-sticky);border-color:var(--cl-sticky-edge);box-shadow:var(--cl-sticky-shadow)}
.inv-pass__copy{display:grid;gap:6px;min-width:0;flex:1 1 280px}
.inv-pass__copy h2{margin:0;font:var(--cl-text-title-2)}
.inv-pass__copy p{margin:0;font:var(--cl-text-small);color:var(--cl-ink-2)}
.inv-pass__note{margin:2px 0 0;padding:8px 12px;border:1px dashed var(--cl-rule-strong);border-radius:var(--cl-radius-md);background:var(--cl-paper-0);font:500 13px/1.4 var(--cl-font-sans);color:var(--cl-ink)}
.inv-pass__side{display:grid;gap:8px;justify-items:end;align-content:center}
@media (max-width:720px){.inv-pass__side{justify-items:start}}
.inv-apps{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.inv-app-pill{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border:1px solid var(--cl-rule-strong);border-radius:var(--cl-radius-pill);background:var(--cl-paper-0);font:600 12px/1 var(--cl-font-sans);color:var(--cl-ink-2)}
.inv-app-pill img{width:15px;height:15px;display:block}
.inv-tiles{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;margin:0;padding:0;list-style:none}
@media (max-width:900px){.inv-tiles{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:460px){.inv-tiles{grid-template-columns:minmax(0,1fr)}}
.inv-tile{display:grid;grid-template-rows:1fr auto;gap:10px;padding:14px;border:1px solid var(--cl-rule-strong);border-radius:var(--cl-radius-xl);background:var(--cl-paper-1);background-clip:padding-box;aspect-ratio:1 / 1}
.inv-tile:nth-child(2){background:var(--cl-sticky);border-color:var(--cl-sticky-edge)}
.inv-tile__art{position:relative;display:flex;align-items:center;justify-content:center;padding:8px;border:1px dashed var(--cl-rule-strong);border-radius:var(--cl-radius-md);background:var(--cl-paper-0);min-height:116px;overflow:hidden}
.inv-tile__art picture{display:flex;align-items:center;justify-content:center;width:100%;height:108px}
.inv-tile__art img{display:block;height:104px;width:auto;max-width:100%;object-fit:contain}
.inv-tile--flip img{transform:scaleX(-1)}
@media (max-width:900px){.inv-tile{aspect-ratio:auto;padding:11px;gap:8px}.inv-tile__art{min-height:82px;padding:6px}.inv-tile__art picture{height:74px}.inv-tile__art img{height:72px}}
.inv-tile__num{position:absolute;top:6px;left:6px;width:22px;height:22px;border-radius:50%;display:grid;place-items:center;border:1.5px solid var(--cl-ink);background:var(--cl-sticky);font:700 11px/1 var(--cl-font-mono);color:var(--cl-ink)}
.inv-tile__copy{display:grid;gap:3px}
.inv-tile__copy h3{margin:0;font:700 14px/1.2 var(--cl-font-display);color:var(--cl-ink)}
.inv-tile__copy p{margin:0;font:400 12px/1.35 var(--cl-font-sans);color:var(--cl-ink-2)}
.inv-seats{min-height:20px}.inv-stage .inv-seats{text-align:center}
.inv-cta-row{display:flex;align-items:center;justify-content:center;gap:16px;flex-wrap:wrap;padding-top:4px}
.inv-cta{min-width:260px;justify-content:center;font-size:16px;padding:14px 28px;box-shadow:var(--cl-copy-2)}
.inv-signup-wrap{display:grid;gap:14px}
.inv-signup-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,440px);gap:24px;align-items:center}
@media (max-width:860px){.inv-signup-grid{grid-template-columns:minmax(0,1fr)}}
.inv-scene{display:grid;gap:16px;padding:24px;border:1.5px dashed var(--cl-rule-strong);border-radius:var(--cl-radius-xl);background:var(--cl-paper-1)}
.inv-scene--partner{border-style:solid;border-color:var(--cl-sticky-edge);background:var(--cl-sticky);background-clip:padding-box;box-shadow:var(--cl-sticky-shadow)}
.inv-scene__stage{display:flex;align-items:center;justify-content:center;gap:14px;padding:12px 8px;border:1px dashed var(--cl-rule-strong);border-radius:var(--cl-radius-lg);background:var(--cl-paper-0)}
.inv-scene__stage picture{display:flex;align-items:center;justify-content:center}
.inv-scene__stage img{display:block;height:132px;width:auto;max-width:100%;object-fit:contain}
.inv-scene__arrow{width:48px;height:20px;color:var(--cl-carbon);flex:none}
@media (max-width:860px){.inv-scene__arrow{display:none}.inv-scene__stage img{height:104px}}
.inv-scene__note{padding:12px 14px;border:1px solid var(--cl-sticky-edge);border-radius:var(--cl-radius-md);background:var(--cl-sticky);color:var(--cl-ink);font:500 13.5px/1.45 var(--cl-font-sans);transform:rotate(-1deg)}
.inv-scene--partner .inv-scene__note{background:var(--cl-paper-0);border-color:var(--cl-ink)}
.inv-perks{list-style:none;margin:0;padding:0;display:grid;gap:7px;font:var(--cl-text-small);color:var(--cl-ink-2)}
.inv-perks li{display:grid;grid-template-columns:16px minmax(0,1fr);gap:6px}
.inv-perks li::before{content:"+";font:700 13px/1.3 var(--cl-font-mono);color:var(--cl-ok)}
.gr-shell{display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:16px;align-items:start}
@media (max-width:1040px){.gr-shell{grid-template-columns:minmax(0,1fr)}}
.gr-toolbar{display:grid;gap:12px;padding:14px 16px}
.gr-toolbar-top{display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end}
.gr-search-wrap{position:relative;flex:1 1 240px;min-width:200px}
.gr-results{position:absolute;left:0;right:0;top:100%;margin-top:4px;z-index:20;display:grid;max-height:260px;overflow:auto;border:1px solid var(--cl-ink);border-radius:var(--cl-radius-md);background:var(--cl-paper-1);box-shadow:var(--cl-shadow-2)}
.gr-res-btn{appearance:none;border:0;border-top:1px dashed var(--cl-rule);background:transparent;text-align:left;padding:9px 12px;cursor:pointer;display:grid;gap:2px;font:var(--cl-text-small);color:var(--cl-ink)}
.gr-res-btn:first-child{border-top:0}
.gr-res-btn:hover,.gr-res-btn:focus-visible{background:var(--cl-sticky);outline:none}
.gr-res-meta{font:var(--cl-text-mono);font-size:11px;color:var(--cl-ink-3)}
.gr-filters{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.gr-chip-btn{appearance:none;display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border:1px solid var(--cl-edge);border-radius:var(--cl-radius-pill);background:var(--cl-paper-0);color:var(--cl-ink-3);font:600 11.5px/1.2 var(--cl-font-mono);cursor:pointer}
.gr-chip-btn.is-on{border-color:var(--cl-ink);background:var(--cl-paper-1);color:var(--cl-ink)}
.gr-chip-btn[data-edge-type]:not(.is-on){text-decoration:line-through}
.gr-dot{width:8px;height:8px;border-radius:50%;display:inline-block}
.gr-dot--relates{background:var(--cl-pen-blue)}.gr-dot--supports{background:var(--cl-pen-green)}
.gr-dot--contradicts{background:var(--cl-pen-red)}.gr-dot--supersedes{background:var(--cl-pen-amber)}
.gr-dot--part_of{background:var(--cl-pen-violet)}.gr-dot--derived_from{background:var(--cl-pen-teal)}
.gr-dot--co_used{background:var(--cl-pen-graphite)}
.gr-wrap{position:relative;border:1px solid var(--cl-rule-strong);border-radius:var(--cl-radius-xl);background:var(--cl-paper-0);overflow:hidden}
.gr-zoom{position:absolute;right:12px;top:12px;z-index:5;display:flex;gap:6px}
.gr-svg{display:block;width:100%;height:580px;cursor:grab;user-select:none;touch-action:none}
.gr-svg.is-panning{cursor:grabbing}
.gr-edge{fill:none;stroke:var(--cl-rule-strong);stroke-width:1.5;opacity:.75;transition:opacity .12s}
.gr-edge--relates{stroke:var(--cl-pen-blue)}.gr-edge--supports{stroke:var(--cl-pen-green)}
.gr-edge--contradicts{stroke:var(--cl-pen-red);stroke-dasharray:5 3}.gr-edge--supersedes{stroke:var(--cl-pen-amber);stroke-dasharray:6 2}
.gr-edge--part_of{stroke:var(--cl-pen-violet)}.gr-edge--derived_from{stroke:var(--cl-pen-teal)}
.gr-edge--co_used{stroke:var(--cl-pen-graphite);stroke-dasharray:2 4;opacity:.45}
.gr-edge.is-dim{opacity:.08}.gr-edge.is-hi{opacity:1;stroke-width:2.5}
.gr-node{cursor:pointer}
.gr-node circle{stroke:var(--cl-paper-1);stroke-width:2;fill:var(--cl-pen-blue);transition:opacity .12s,stroke-width .12s}
.gr-node .gr-hit{fill:transparent;stroke:none}
.gr-node--decisions circle{fill:var(--cl-pen-blue)}.gr-node--projects circle{fill:var(--cl-pen-violet)}
.gr-node--preferences circle{fill:var(--cl-pen-amber)}.gr-node--observations circle{fill:var(--cl-pen-teal)}
.gr-node--references circle{fill:var(--cl-pen-green)}.gr-node--recommendations circle{fill:var(--cl-pen-green)}
.gr-node--reactions circle{fill:var(--cl-pen-red)}.gr-node--other circle{fill:var(--cl-pen-graphite)}
.gr-node.is-center circle{stroke:var(--cl-ink);stroke-width:3}
.gr-node.is-selected circle{stroke:var(--cl-ink);stroke-width:3.5}
.gr-node.is-dormant circle{opacity:.55;stroke-dasharray:3 2}
.gr-node text{font:600 11px/1.2 var(--cl-font-sans);fill:var(--cl-ink);paint-order:stroke;stroke:var(--cl-paper-0);stroke-width:3px;stroke-linejoin:round}
.gr-node.is-label-hide text{display:none}
.gr-node.is-dim{opacity:.16}
.gr-node.is-hi text{display:block}
.gr-inspector{display:grid;gap:14px;padding:18px;align-content:start}
.gr-inspector h2,.gr-inspector h3{margin:0;font:var(--cl-text-title-3)}
.gr-view-toggle{display:inline-flex;gap:4px}
.gr-view-toggle .cl-btn[aria-pressed="true"]{background:var(--cl-ink);border-color:var(--cl-ink);color:var(--cl-on-ink)}
.gr-legend{display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center;font:var(--cl-text-mono);font-size:11px;color:var(--cl-ink-3);padding:2px 4px}
.gr-leg-item{display:inline-flex;align-items:center;gap:5px}
.gr-leg-dot{width:8px;height:8px;border-radius:50%;display:inline-block;flex:none}
.gr-leg-dot--decisions{background:var(--cl-pen-blue)}.gr-leg-dot--projects{background:var(--cl-pen-violet)}.gr-leg-dot--preferences{background:var(--cl-pen-amber)}.gr-leg-dot--observations{background:var(--cl-pen-teal)}.gr-leg-dot--references{background:var(--cl-pen-green)}.gr-leg-dot--recommendations{background:var(--cl-pen-green)}.gr-leg-dot--reactions{background:var(--cl-pen-red)}.gr-leg-dot--other{background:var(--cl-pen-graphite)}
.gr-leg-dot--center{border:2px solid var(--cl-ink);background:var(--cl-paper-1)}
.gr-leg-dot--dormant{border:1.5px dashed var(--cl-ink-3);background:transparent;opacity:.65}
.gr-list{padding:12px;display:grid;gap:8px}
.gr-list-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px;border:1px solid var(--cl-rule);border-radius:var(--cl-radius-md);background:var(--cl-paper-1)}
.gr-list-row.is-selected{border-color:var(--cl-carbon);background:var(--cl-carbon-wash)}
.gr-list-btn{appearance:none;border:0;background:none;padding:0;display:inline-flex;align-items:center;min-height:24px;text-align:left;cursor:pointer;font:600 13.5px/1.3 var(--cl-font-sans);color:var(--cl-ink);touch-action:manipulation}
.gr-list-btn:focus-visible{outline:none;box-shadow:var(--cl-focus);border-radius:var(--cl-radius-xs)}
.gr-svg:focus-visible{outline:none;box-shadow:inset 0 0 0 2px var(--cl-carbon)}
.gr-node:focus-visible{outline:none}.gr-node:focus-visible circle.gr-vis{stroke:var(--cl-ink);stroke-width:3.5}.gr-node:focus-visible circle.gr-hit{stroke:var(--cl-carbon);stroke-width:2.5}
.gr-skel{padding:16px}
@media (max-width:720px){.gr-svg{height:min(420px,60vh);height:min(420px,60dvh)}}
.gr-ins-body{margin:0;font:var(--cl-text-small);color:var(--cl-ink-2);white-space:pre-wrap;max-height:220px;overflow:auto}
.gr-ins-links{display:grid;gap:6px;max-height:200px;overflow:auto}
.gr-ins-link{appearance:none;border:1px solid var(--cl-rule);border-radius:var(--cl-radius-sm);background:var(--cl-paper-0);padding:6px 9px;text-align:left;cursor:pointer;font:var(--cl-text-small);color:var(--cl-ink);display:flex;justify-content:space-between;gap:8px;align-items:center}
.gr-ins-link:hover{border-color:var(--cl-ink);background:var(--cl-sticky)}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
@media (max-width:640px){.bar{flex-wrap:wrap;gap:12px 16px}.app-nav{order:3;flex-basis:100%}}
.acct-keeps{margin:0;padding-left:20px;display:grid;gap:6px;font:var(--cl-text-small);color:var(--cl-ink-2)}
.acct-ask{display:grid;grid-template-columns:minmax(0,1fr);gap:12px;padding:16px;border:1px solid var(--cl-bad);border-radius:var(--cl-radius-md);background:var(--cl-paper-0);overflow-wrap:anywhere}
.acct-ask p,.acct-ask h3{margin:0}
.acct-ask.is-hidden{display:none}
.acct-ask h3:focus,#deleted-title:focus{outline:none;box-shadow:none}
.signin-box{max-width:460px;margin:12px auto;display:grid;gap:16px;padding:24px}
.app-banner{padding:12px 16px;border-radius:var(--cl-radius-md);font:var(--cl-text-small)}
.app-banner--ok{background:var(--cl-ok-wash);color:var(--cl-ok)}
.app-banner--bad{background:var(--cl-bad-wash);color:var(--cl-bad)}
.app-banner--warn{background:var(--cl-warn-wash);color:var(--cl-warn)}
.app-banner--ask{display:grid;gap:10px}
.is-hidden{display:none}
.app-qcol{display:grid;gap:12px}
.app-qcol-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-bottom:6px;border-bottom:1px dashed var(--cl-rule-strong)}
.agent-card{display:grid;gap:12px;padding:18px}
.ac-body{gap:36px}
#ac-note{position:sticky;top:8px;z-index:10}
.ac-head{display:flex;align-items:center;gap:8px 10px;flex-wrap:wrap;min-width:0}
.ac-head h2,.ac-head h3{margin:0;min-width:0;overflow-wrap:anywhere}
.ac-group--ask{border-color:var(--cl-warn)}
.ac-why{margin:0;overflow-wrap:anywhere}
.ac-chips,.ac-rows{list-style:none;margin:0;padding:0}
.ac-chips{display:flex;flex-wrap:wrap;gap:6px}
.ac-chip{display:inline-flex;flex-wrap:wrap;align-items:baseline;gap:2px 6px;max-width:100%;padding:4px 9px;border:1px solid var(--cl-rule-strong);border-radius:var(--cl-radius-md);background:var(--cl-paper-0);font:var(--cl-text-small);color:var(--cl-ink);overflow-wrap:anywhere}
.ac-chip small{color:var(--cl-ink-3)}
.ac-chip--off{border-style:dashed;color:var(--cl-ink-2)}
.ac-chip--old{border-color:var(--cl-bad);background:var(--cl-bad-wash);color:var(--cl-bad)}
.ac-chip--old small{color:inherit}
.ac-chip--count{background:var(--cl-paper-2);color:var(--cl-ink-2)}
.ac-fold{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px;min-width:0}
.ac-fold>.ac-more{min-width:0}
.ac-fold>.ac-more[open]{flex:1 1 100%}
.ac-fold>.ac-more summary{display:flex;align-items:center;width:fit-content;list-style:none;text-decoration:underline;text-underline-offset:3px}
.ac-fold>.ac-more summary::-webkit-details-marker{display:none}
.ac-names{list-style:none;margin:8px 0 0;padding:10px 12px;max-height:220px;overflow:auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(min(300px,100%),1fr));gap:4px 16px;border:1px dashed var(--cl-rule-strong);border-radius:var(--cl-radius-md);background:var(--cl-paper-0);font:var(--cl-text-mono);color:var(--cl-ink-2)}
.ac-names li{min-width:0;overflow-wrap:anywhere}
.ac-facts{display:grid;gap:10px;min-width:0}
.ac-fact{display:grid;grid-template-columns:72px minmax(0,1fr);gap:4px 12px;align-items:baseline}
.ac-pill{display:inline-flex;align-items:center;max-width:100%;padding:3px 10px;border:1px solid var(--cl-ok);border-radius:var(--cl-radius-pill);background:var(--cl-ok-wash);color:var(--cl-ok);font:600 12px/1.4 var(--cl-font-sans);overflow-wrap:anywhere}
.ac-pill--off{border-color:var(--cl-rule-strong);background:var(--cl-paper-0);color:var(--cl-ink-2)}
.ac-pill--bad{border-color:var(--cl-bad);background:var(--cl-bad-wash);color:var(--cl-bad)}
.ac-row{display:flex;align-items:center;justify-content:space-between;gap:6px 12px;flex-wrap:wrap;padding:8px 0;border-top:1px dashed var(--cl-rule);font:var(--cl-text-small)}
.ac-row:first-child{border-top:0}
.ac-row>span:first-child{min-width:0;flex:1 1 130px;overflow-wrap:anywhere}
.ac-edit{display:grid;gap:12px;padding:14px;border:1px dashed var(--cl-rule-strong);border-radius:var(--cl-radius-md);background:var(--cl-paper-0);min-width:0}
.ac-pick{display:flex;align-items:flex-end;gap:10px;flex-wrap:wrap}
.ac-pick .cl-field{flex:1 1 170px}
.ac-pick .cl-btn{height:40px}
.ac-sure{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font:var(--cl-text-small)}
.ac-sure>span{flex:1 1 220px;min-width:0;overflow-wrap:anywhere}
.ac-who{display:grid;gap:12px;grid-template-columns:minmax(0,1fr)}
.ac-who__top{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.ac-who__top .cl-btn{flex:none}
.ac-more[open] .ac-more__all,.ac-more:not([open]) .ac-more__less{display:none}
.ac-body .app-banner{margin:0}
#ac-note,.ac-body .app-banner{overflow-wrap:anywhere}
.cu-code{font-family:var(--cl-font-mono);overflow-wrap:anywhere}
.cu-id{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:var(--cl-text-mono);font-size:11px;color:var(--cl-ink-3)}
.ac-more summary{cursor:pointer;font:var(--cl-text-small);color:var(--cl-ink-2)}
.onb-tab,.gr-chip-btn,.gr-ins-link{touch-action:manipulation}
.onb-tab:focus-visible,.gr-chip-btn:focus-visible,.gr-ins-link:focus-visible{outline:none;box-shadow:var(--cl-focus)}
@media (max-width:720px),(pointer:coarse){
  .app-nav .cl-nav__item{min-height:44px;padding:8px 12px}
  .app-bar-user .cl-btn--sm,.app-head-acts .cl-btn--sm,.gr-zoom .cl-btn--sm,.onb-tab,.gr-chip-btn,.gr-res-btn,.gr-ins-link,.gr-list-btn{min-height:44px;height:auto;padding-block:8px}
  .gr-zoom .cl-btn--sm{min-width:44px}
  .app-form .cl-btn,.signin-box .cl-btn[type="submit"],.app-filters .cl-btn[type="submit"]{min-height:44px;height:auto}
  .cl-pw-wrap .cl-btn,.ac-body .cl-btn,.acct .cl-btn{min-height:44px;height:auto}
}
`;

const PAGE_SPEC = {
  entries: { title: "Notes · Clyde", heading: "Notes", sub: "Read-only view of notes from your agents. Copy an MCP prompt to save, replace, or link a note." },
  entry: { title: "Note · Clyde", heading: "Note detail", sub: "Inspect provenance, artifacts, links, and confidence history. Manage this note through your connected agent." },
  graph: { title: "Graph · Clyde", heading: "Graph", sub: "See how your notes connect. Pan, zoom, drag nodes, and filter by link type." },
  quests: { title: "Quest board · Clyde", heading: "Quest board", sub: "Track open, claimed, and finished agent tasks. Post or claim quests through MCP." },
  agents: { title: "Agents and devices · Clyde", heading: "Agents and devices", sub: "Connect a new agent or inspect registered agents and devices. Updates happen through register_agent." },
  apps: { title: "Connected apps · Clyde", heading: "Connected apps", sub: "See which client apps hold OAuth access to your Clyde brain." },
  access: { title: "Access · Clyde", heading: "Access", sub: "By default, all of your connected computers and apps share your Clyde notes. Approve private groups here, or block a computer or app from restricted notes." },
  cleanup: { title: "Cleanup · Clyde", heading: "Cleanup", sub: "When an agent asks to forget or erase notes, nothing happens until you confirm it here. You can also bring back notes and words that are hidden from your agents." },
  usage: { title: "Usage · Clyde", heading: "Usage", sub: "Check your plan and how much of it you've used this month." },
  settings: { title: "Settings · Clyde", heading: "Settings", sub: "Export your notes, delete your account, check your endpoint, or copy MCP prompts. Your agents write and edit the notes." },
  callback: { title: "Signing in · Clyde", heading: "Signing in", sub: "Finishing your Google or GitHub sign-in." },
  invite: { title: "Create your account · Clyde", heading: "Shared notes for Claude, Antigravity, and ChatGPT", sub: "Connect Clyde once so your agents recall past chats and save new decisions automatically." },
};

const PROVIDER_BUTTONS = Object.fromEntries(AUTH_PROVIDERS.map((p) => [p, providerButton(p)]));
const INVITE_ART = {
  standing: SCENE_IMG("standing", "Clyde holding a sticky note ready to connect", 92, 112),
  relay: SCENE_IMG("relay", "Clyde passing a sticky note from a chat window to a terminal", 156, 90),
  goldfish: SCENE_IMG("goldfish", "Clyde staring at a goldfish in a bowl", 96, 112),
  questboard: SCENE_IMG("questboard", "Clyde pointing at a board of sticky notes", 98, 110),
};
const CLIENT_ICONS = {
  antigravity: appLogo("antigravity", 16),
  "claude-code": appLogo("claude-code", 16),
  claude: appLogo("claude", 16),
  chatgpt: appLogo("chatgpt", 16),
};

const APP_JS = `(function(){
var root = document.getElementById('app-root');
if (!root) return;
var view = root.getAttribute('data-view');
var entryId = root.getAttribute('data-id') || '';
var STORE = 'clyde_session_v1';
var MCP_ENDPOINT = ${JSON.stringify(MCP_URL)};
var INSTALL_CMD = ${JSON.stringify(INSTALL)};
var UNINSTALL_BOX = ${JSON.stringify(copyBox(UNINSTALL, "Copy uninstall command")).replace(/</g, "\\u003c")};
var INVITE_ART = ${JSON.stringify(INVITE_ART).replace(/</g, "\\u003c")};
var CLIENT_ICONS = ${JSON.stringify(CLIENT_ICONS).replace(/</g, "\\u003c")};
var PROVIDER_BUTTONS = ${JSON.stringify(PROVIDER_BUTTONS).replace(/</g, "\\u003c")};
var DELETED_NOW = ${JSON.stringify(DELETED_NOW).replace(/</g, "\\u003c")};
var KEPT_AFTER = ${JSON.stringify(KEPT_AFTER).replace(/</g, "\\u003c")};
var OR_RULE = ${JSON.stringify(OR_RULE).replace(/</g, "\\u003c")};
function __name(f) { return f; }
var social = (${socialClient.toString()})(window);
var agentNames = ${agentNames.toString()};
var accessClient = ${accessClient.toString()};
var cleanupClient = ${cleanupClient.toString()};
var afterSignIn = view === 'callback' ? '/memories' : (view === 'invite' ? '/memories?onboarding=1' : location.pathname + location.search);

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function(c) {
    return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c];
  });
}

var copyLiveEl = null;
function announceCopy(msg) {
  if (typeof document.createElement !== 'function' || !document.body) return;
  if (!copyLiveEl) {
    copyLiveEl = document.createElement('span');
    copyLiveEl.className = 'sr-only';
    copyLiveEl.setAttribute('role', 'status');
    copyLiveEl.setAttribute('aria-live', 'polite');
    copyLiveEl.setAttribute('aria-atomic', 'true');
    document.body.appendChild(copyLiveEl);
  }
  copyLiveEl.textContent = '';
  setTimeout(function() { copyLiveEl.textContent = msg; }, 10);
}

function copyText(text, btn) {
  var show = function(label, ok) {
    announceCopy(label);
    if (!btn) return;
    var old = btn.getAttribute('data-label') || btn.textContent;
    btn.setAttribute('data-label', old);
    if (btn._copyTimer) clearTimeout(btn._copyTimer);
    btn.textContent = label;
    if (btn.classList) btn.classList.toggle('is-done', Boolean(ok));
    btn._copyTimer = setTimeout(function() {
      btn.textContent = old;
      if (btn.classList) btn.classList.remove('is-done');
    }, 1600);
  };
  if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(function() {
      show('Copied', true);
    }).catch(function() {
      var ok = fallbackCopy(text);
      show(ok ? 'Copied' : 'Copy failed', ok);
    });
  } else {
    var ok = fallbackCopy(text);
    show(ok ? 'Copied' : 'Copy failed', ok);
  }
}

function fallbackCopy(text) {
  if (typeof document.createElement !== 'function' || !document.body) return false;
  var prev = document.activeElement;
  var ta = document.createElement('textarea');
  ta.value = text;
  ta.className = 'sr-only';
  if (ta.style) { ta.style.position = 'fixed'; ta.style.top = '0'; ta.style.left = '0'; }
  ta.setAttribute('readonly', '');
  document.body.appendChild(ta);
  ta.select();
  var ok = false;
  try { ok = Boolean(document.execCommand && document.execCommand('copy')); } catch (e) { ok = false; }
  ta.remove();
  if (prev && typeof prev.focus === 'function') {
    try { prev.focus({ preventScroll: true }); } catch (e) { prev.focus(); }
  }
  return ok;
}

function replaceUrl(u) {
  if (typeof history !== 'undefined' && history && typeof history.replaceState === 'function') {
    history.replaceState(null, '', u);
  }
}

function pushUrl(u) {
  if (typeof history !== 'undefined' && history && typeof history.pushState === 'function') {
    history.pushState(null, '', u);
  }
}

function setBusyAttr(el, busy) {
  if (!el) return;
  if (busy && typeof el.setAttribute === 'function') el.setAttribute('aria-busy', 'true');
  else if (!busy && typeof el.removeAttribute === 'function') el.removeAttribute('aria-busy');
}

function skelCards(count, lines) {
  var out = '';
  for (var c = 0; c < (count || 2); c++) {
    var bars = '';
    for (var i = 0; i < (lines || 3); i++) {
      bars += '<span class="cl-skel' + (i === 0 ? ' skel-short' : (i === (lines || 3) - 1 ? ' skel-mid' : '')) + '"></span>';
    }
    out += '<div class="cl-card app-grid" aria-hidden="true">' + bars + '</div>';
  }
  return out;
}

function formatTime(ts) {
  if (!ts) return '';
  var d = new Date(ts);
  if (isNaN(d.getTime())) return esc(String(ts));
  var txt = d.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  return '<time datetime="' + esc(d.toISOString()) + '">' + esc(txt) + '</time>';
}

function setBusy(btn, busy, busyLabel) {
  if (!btn) return;
  if (busy) {
    if (typeof btn.getAttribute === 'function' && !btn.getAttribute('data-idle')) {
      btn.setAttribute('data-idle', btn.textContent || '');
    }
    btn.disabled = true;
    if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-busy', 'true');
    if (busyLabel) btn.textContent = busyLabel;
  } else {
    btn.disabled = false;
    if (typeof btn.removeAttribute === 'function') btn.removeAttribute('aria-busy');
    var idle = typeof btn.getAttribute === 'function' ? btn.getAttribute('data-idle') : '';
    if (idle) btn.textContent = idle;
  }
}

function wirePwToggle(btnId, inputId) {
  var b = document.getElementById(btnId), inp = document.getElementById(inputId);
  if (!b || !inp || typeof b.addEventListener !== 'function') return;
  b.addEventListener('click', function() {
    var show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    b.textContent = show ? 'Hide' : 'Show';
    if (typeof b.setAttribute === 'function') {
      b.setAttribute('aria-pressed', String(show));
      b.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    }
  });
}

function isAuthFlowErr(err) {
  return Boolean(err && (err.message === 'Unauthorized' || err.message === 'Sign in required.'));
}

function renderRetryError(el, msg, onRetry) {
  if (!el) return;
  el.innerHTML =
    '<div class="cl-card app-grid" role="alert">' +
      '<div class="app-banner app-banner--bad">' + esc(msg || "Couldn't load this view. Try again.") + '</div>' +
      '<div class="app-actions"><button type="button" class="cl-btn cl-btn--sm" data-retry="1">Retry</button></div>' +
    '</div>';
  var btn = typeof el.querySelector === 'function' ? el.querySelector('[data-retry]') : null;
  if (btn && typeof btn.addEventListener === 'function') btn.addEventListener('click', onRetry);
}

if (document.addEventListener) document.addEventListener('click', function(ev) {
  var btn = ev.target && ev.target.closest ? ev.target.closest('[data-copy]') : null;
  if (!btn) return;
  copyText(btn.getAttribute('data-copy') || '', btn);
});

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pageshow', function() {
    if (typeof document.querySelectorAll === 'function') {
      document.querySelectorAll('[data-provider]').forEach(function(b) {
        if (typeof b.removeAttribute === 'function') b.removeAttribute('aria-busy');
      });
    }
    ['btn-send-code', 'btn-pw-submit', 'btn-inv-send'].forEach(function(id) {
      var btn = document.getElementById(id);
      if (btn) setBusy(btn, false);
    });
  });
}

function mcpCard(title, hint, tool, prompt, sticky, btnLabel, headingTag) {
  var hTag = headingTag || 'h2';
  var copyLbl = btnLabel || 'Copy prompt';
  return '<section class="mcp-box' + (sticky ? ' mcp-box--sticky' : '') + '">' +
    '<div class="mcp-box__head">' +
      '<div class="app-meta"><' + hTag + ' class="mcp-box__title">' + esc(title) + '</' + hTag + '>' +
      (tool ? '<span class="cl-chip cl-chip--carbon">MCP: ' + esc(tool) + '</span>' : '') + '</div>' +
      '<button type="button" class="cl-btn cl-btn--sm" data-copy="' + esc(prompt) + '" aria-label="' + esc(copyLbl + ': ' + title) + '">' + esc(copyLbl) + '</button>' +
    '</div>' +
    (hint ? '<p class="cl-hint">' + esc(hint) + '</p>' : '') +
    '<pre class="mcp-box__pre" tabindex="0">' + esc(prompt) + '</pre>' +
  '</section>';
}

function readSession() {
  try {
    var raw = localStorage.getItem(STORE);
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; }
}

function writeSession(data) {
  if (!data || !data.access_token) {
    try { localStorage.removeItem(STORE); } catch (e) {}
    updateUserBar(null);
    return null;
  }
  var user = data.user || {};
  var s = {
    access_token: data.access_token,
    refresh_token: data.refresh_token || '',
    email: user.email || data.email || '',
    user_id: user.id || data.user_id || '',
    expires_at: data.expires_in ? Date.now() + data.expires_in * 1000 : (data.expires_at || Date.now() + 3000000)
  };
  try { localStorage.setItem(STORE, JSON.stringify(s)); } catch (e) {}
  updateUserBar(s);
  return s;
}

function updateUserBar(s) {
  var bar = document.getElementById('app-user-bar');
  if (!bar) return;
  var inviteUrl = location.origin + '/invite';
  if (!s) {
    bar.innerHTML = '<a class="cl-btn cl-btn--primary cl-btn--sm" href="/invite">Get started</a>' +
      '<a class="cl-btn cl-btn--sm" href="/memories">Sign in</a>';
    return;
  }
  bar.innerHTML =
    '<button type="button" class="cl-btn cl-btn--sm" data-copy="' + esc(inviteUrl) + '">Copy invite link</button>' +
    '<span>' + esc(s.email || 'Signed in') + '</span>' +
    '<button type="button" class="cl-btn cl-btn--sm cl-btn--ghost" id="btn-signout">Sign out</button>';
  var out = document.getElementById('btn-signout');
  if (out) out.addEventListener('click', function() {
    var tok = s.access_token;
    writeSession(null);
    if (tok) fetch('/auth/v1/logout?scope=local', { method: 'POST', headers: { authorization: 'Bearer ' + tok } }).catch(function(){});
    renderSignIn();
  });
}

// The sign-in an emailed link landed here with, taken out of the address bar.
function sessionInHash() {
  var h = (location.hash || '').replace(/^#/, '');
  if (!h) return null;
  var p = new URLSearchParams(h);
  var tok = p.get('access_token');
  if (!tok) return null;
  replaceUrl(location.pathname + location.search);
  return { access_token: tok, refresh_token: p.get('refresh_token') || '', expires_in: Number(p.get('expires_in') || 3600) };
}

// Keeps that sign-in. When this browser is signed in to another account already, it asks first. An invite that came along
// belongs to the link's account, so it's held here and given back only once that account is the one signed in.
async function landSession(got) {
  var cur = readSession();
  if (!cur) { writeSession(got); return ''; }
  var invite = takeInvite();
  var user = null;
  try {
    var r = await fetch('/auth/v1/user', { headers: { authorization: 'Bearer ' + got.access_token } });
    if (r.ok) user = await r.json();
  } catch (e) {}
  if (!user || !user.id) {
    INV_BANNER_KIND = 'bad';
    INV_BANNER_MSG = "Clyde couldn't check that sign-in link, so you're still signed in as " + (cur.email || 'before') + '. To use another account, sign out first.';
    return '';
  }
  got.user = user;
  if (cur.user_id ? cur.user_id === user.id : Boolean(cur.email) && cur.email === user.email) { writeSession(got); return invite; }
  updateUserBar(cur);
  await new Promise(function(done) {
    root.innerHTML =
      '<section class="cl-card signin-box" role="alert">' +
        '<h2 class="cl-title-2">Switch accounts?</h2>' +
        '<p>That link signs in to <strong>' + esc(user.email || 'another account') + '</strong>. This browser is signed in as <strong>' + esc(cur.email || 'another account') + '</strong>.</p>' +
        '<div class="app-actions"><button type="button" class="cl-btn cl-btn--primary" id="btn-keep-account">Stay signed in</button>' +
        '<button type="button" class="cl-btn" id="btn-switch-account">Switch to ' + esc(user.email || 'that account') + '</button></div>' +
      '</section>';
    document.getElementById('btn-keep-account').addEventListener('click', function() {
      invite = '';
      savePendingInvite('');
      done();
    });
    document.getElementById('btn-switch-account').addEventListener('click', function() { writeSession(got); done(); });
  });
  root.innerHTML = '';
  return invite;
}

var refreshInFlight = null;

async function refreshSession(s) {
  if (!s || !s.refresh_token) return null;
  if (refreshInFlight) return refreshInFlight;
  var cur = readSession();
  if (cur && cur.refresh_token && cur.refresh_token !== s.refresh_token) {
    return cur;
  }
  refreshInFlight = (async function() {
    try {
      var r = await fetch('/auth/v1/token?grant_type=refresh_token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refresh_token: s.refresh_token })
      });
      if (!r.ok) {
        var latest = readSession();
        if (latest && latest.refresh_token === s.refresh_token) {
          writeSession(null);
        }
        return null;
      }
      var d = await r.json();
      // Another tab may have signed out, or in to a different account, while this was on its way. What it did stands.
      var stored = readSession();
      if (!stored || stored.refresh_token !== s.refresh_token) return stored;
      return writeSession(d);
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

function sameAccount(a, b) {
  if (a.access_token === b.access_token) return true;
  return a.user_id && b.user_id ? a.user_id === b.user_id : Boolean(a.email) && a.email === b.email;
}

// opts.as: the session of the account this is for. Another tab may have signed in to a different one since, and that one is never sent.
async function api(path, opts) {
  opts = opts || {};
  function onlyFor(s) {
    if (opts.as && !sameAccount(s, opts.as)) throw new Error('This browser is now signed in to a different account, so this page stopped. Reload it to go on.');
  }
  function send(s, headers) {
    onlyFor(s);
    return fetch(path, { method: opts.method || 'GET', headers: headers, body: opts.body });
  }
  var s = readSession();
  if (!s) { renderSignIn(); throw new Error('Sign in required.'); }
  if (s.expires_at && Date.now() > s.expires_at - 30000 && s.refresh_token) {
    var ref = await refreshSession(s);
    if (ref) {
      s = ref;
    } else {
      var afterRef = readSession();
      if (afterRef && afterRef.access_token !== s.access_token) s = afterRef;
      else if (!afterRef) {
        renderSignIn('Your session expired. Sign in again.');
        throw new Error('Unauthorized');
      }
    }
  }
  var headers = Object.assign({ authorization: 'Bearer ' + s.access_token }, opts.headers || {});
  if (opts.body !== undefined && !headers['content-type']) headers['content-type'] = 'application/json';
  var r = await send(s, headers);
  if (r.status === 401) {
    var cur = readSession();
    if (cur && cur.access_token && cur.access_token !== s.access_token) {
      s = cur;
      headers.authorization = 'Bearer ' + s.access_token;
      r = await send(s, headers);
    }
    if (r.status === 401) {
      cur = readSession();
      if (cur && cur.refresh_token) {
        var fresh = await refreshSession(cur);
        if (fresh) {
          s = fresh;
          headers.authorization = 'Bearer ' + fresh.access_token;
          r = await send(s, headers);
        }
      }
    }
  }
  if (r.status === 401) {
    var latest = readSession();
    if (latest && latest.access_token === s.access_token) {
      writeSession(null);
      renderSignIn('Your session expired. Sign in again.');
    } else if (!latest) {
      renderSignIn('Your session expired. Sign in again.');
    } else {
      onlyFor(latest);
    }
    throw new Error('Unauthorized');
  }
  if (r.status === 403) {
    // Signed in with Google or GitHub, but sign-ups are closed and this person isn't in.
    var shut = await r.clone().json().catch(function() { return {}; });
    if (shut.state === 'closed') {
      writeSession(null);
      renderSignIn(shut.error);
      throw new Error('Unauthorized');
    }
  }
  if (opts.raw) return r;
  var text = await r.text();
  var data = {};
  try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { error: text }; }
  if (!r.ok) {
    var failed = new Error(data.error || ('Request failed (HTTP ' + r.status + '). Try again.'));
    failed.status = r.status;
    failed.data = data;
    throw failed;
  }
  return data;
}

function notice(el, kind, msg) {
  if (!el) return;
  el.className = 'app-banner app-banner--' + kind;
  el.setAttribute('role', kind === 'bad' ? 'alert' : 'status');
  el.setAttribute('aria-live', kind === 'bad' ? 'assertive' : 'polite');
  el.textContent = msg;
}

function clearNotice(el) {
  if (!el) return;
  el.className = 'is-hidden';
  el.textContent = '';
}

var PROV_SKEL = '<div class="sign-prov-skel" aria-hidden="true"><div class="cl-auth-providers"><span class="cl-skel"></span><span class="cl-skel"></span></div><div class="cl-or-rule"><span class="cl-skel sign-or-skel"></span></div></div>';

function renderInviteBanner() {
  var el = document.getElementById('app-invite-banner');
  if (!el) return;
  if (INV_ASK) return renderInviteAsk(el);
  if (!INV_BANNER_MSG) {
    el.className = 'is-hidden';
    if (typeof el.removeAttribute === 'function') {
      el.removeAttribute('role');
      el.removeAttribute('aria-live');
    }
    el.textContent = '';
    return;
  }
  var isBad = INV_BANNER_KIND === 'bad';
  el.className = isBad ? 'app-banner app-banner--bad' : 'app-banner app-banner--ok';
  if (typeof el.setAttribute === 'function') {
    el.setAttribute('role', isBad ? 'alert' : 'status');
    el.setAttribute('aria-live', isBad ? 'assertive' : 'polite');
  }
  el.textContent = INV_BANNER_MSG;
}

// An invite takes a paid plan's place, so nothing is redeemed until the person picks.
function renderInviteAsk(el) {
  var ask = INV_ASK;
  el.className = 'app-banner app-banner--warn app-banner--ask';
  if (typeof el.setAttribute === 'function') {
    el.setAttribute('role', 'alert');
    el.setAttribute('aria-live', 'assertive');
  }
  el.innerHTML =
    '<p><strong>This invite would end your ' + esc(ask.plan) + ' plan.</strong> Your subscription would be cancelled and "' + esc(ask.label) + '" from ' + esc(ask.from) + ' would take its place. Nothing has changed yet.</p>' +
    '<div class="app-actions"><button type="button" class="cl-btn cl-btn--primary cl-btn--sm" id="btn-invite-keep">Keep my plan</button>' +
    '<button type="button" class="cl-btn cl-btn--sm" id="btn-invite-use">End my plan and use the invite</button></div>';
  document.getElementById('btn-invite-keep').addEventListener('click', function() {
    INV_ASK = null;
    dropInviteFromUrl();
    renderInviteBanner();
  });
  var use = document.getElementById('btn-invite-use');
  use.addEventListener('click', async function() {
    if (use.disabled) return;
    setBusy(use, true, 'Applying…');
    INV_ASK = null;
    if (await redeemInvite(ask.code, true)) return start();
    renderInviteBanner();
  });
}

function dropInviteFromUrl() {
  var sp = new URLSearchParams(location.search);
  if (!sp.has('invite') && !sp.has('code')) return;
  sp.delete('invite');
  sp.delete('code');
  var qs = sp.toString();
  replaceUrl(location.pathname + (qs ? '?' + qs : ''));
}

// Takes the invite out of the address and storage, so a reload or a sign-in on this page doesn't find it.
function takeInvite() {
  var sp = new URLSearchParams(location.search);
  var code = (sp.get('invite') || sp.get('code') || '').trim() || readPendingInvite();
  savePendingInvite('');
  dropInviteFromUrl();
  if (view !== 'invite') afterSignIn = location.pathname + location.search;
  return code;
}

// Redeems an invite and sets what the banner says. confirmed: the person agreed to end their paid plan for it.
// True when it was applied, false when it wasn't, and null when the page is asking for a sign-in instead.
async function redeemInvite(code, confirmed) {
  try {
    var red = await api('/me/invite/redeem', { method: 'POST', body: JSON.stringify(confirmed ? { code: code, end_paid_plan: true } : { code: code }) });
    savePendingInvite('');
    if (red && red.unlimited) {
      INV_BANNER_KIND = 'ok';
      INV_BANNER_MSG = 'Partner pass active (' + (red.label || 'Partner') + '): unlimited notes, files, recalls, and connected agents, plus the quest board.';
    } else if (confirmed) {
      INV_BANNER_KIND = 'ok';
      INV_BANNER_MSG = 'Invite applied' + (red && red.label ? ': ' + red.label : '') + '. It takes the place of your paid plan.';
    }
    dropInviteFromUrl();
    return true;
  } catch (e) {
    savePendingInvite('');
    if (isAuthFlowErr(e)) return null;
    if (e && e.status === 409 && e.data && e.data.state === 'ends_paid_plan') {
      INV_ASK = { code: code, plan: e.data.plan || 'paid', label: e.data.label || 'Partner invite', from: e.data.invited_by || 'Clyde' };
      return false;
    }
    INV_BANNER_KIND = 'bad';
    INV_BANNER_MSG = (e && e.message) ? ("Couldn't apply invite code: " + e.message) : "Couldn't apply invite code. Open your invite link again or contact support.";
    return false;
  }
}

function renderSignIn(msg) {
  INV_BANNER_MSG = '';
  INV_ASK = null;
  renderInviteBanner();
  var pend = readPendingInvite();
  var nextTarget = afterSignIn || '/memories';
  if (pend && nextTarget.indexOf('invite=') < 0 && nextTarget.indexOf('code=') < 0) {
    nextTarget += (nextTarget.indexOf('?') >= 0 ? '&' : '?') + 'invite=' + encodeURIComponent(pend);
  }
  afterSignIn = nextTarget;
  var bannerClass = msg ? 'app-banner app-banner--bad' : (pend ? 'app-banner app-banner--ok' : 'is-hidden');
  var bannerText = msg || (pend ? 'Invite code attached. Sign in below to apply it.' : '');
  root.innerHTML =
    '<section class="cl-card signin-box">' +
      '<h2 class="cl-title-2">Sign in to Clyde</h2>' +
      '<p class="cl-hint">Enter your email for a sign-in link, or use a password if your account has one. New here? <a class="cl-link" href="/invite">Create an account</a>.</p>' +
      '<div id="sign-msg" class="' + bannerClass + '">' + esc(bannerText) + '</div>' +
      '<div id="sign-providers" class="app-grid" aria-busy="true">' + PROV_SKEL + '</div>' +
      '<form id="otp-req" class="app-grid">' +
        '<div class="cl-field"><label for="s-email">Email</label><input id="s-email" class="cl-input" type="email" required placeholder="you@example.com" autocomplete="email"></div>' +
        '<div class="app-actions"><button type="submit" class="cl-btn cl-btn--primary" id="btn-send-code">Send sign-in email</button>' +
        '<button type="button" class="cl-btn cl-btn--ghost" id="btn-toggle-pw" aria-expanded="false" aria-controls="pw-form">Use password instead</button></div>' +
      '</form>' +
      '<form id="pw-form" class="app-grid is-hidden">' +
        '<div class="cl-field"><label for="s-pw">Password</label>' +
          '<div class="cl-pw-wrap">' +
            '<input id="s-pw" class="cl-input" type="password" required autocomplete="current-password">' +
            '<button type="button" class="cl-btn cl-btn--sm" id="btn-s-pw-vis" aria-pressed="false" aria-label="Show password">Show</button>' +
          '</div>' +
        '</div>' +
        '<button type="submit" class="cl-btn cl-btn--primary" id="btn-pw-submit">Sign in with password</button>' +
      '</form>' +
    '</section>';
  var banner = document.getElementById('sign-msg');
  var emailEl = document.getElementById('s-email');
  showProviders(document.getElementById('sign-providers'), banner);
  var pwForm = document.getElementById('pw-form');
  var togglePwBtn = document.getElementById('btn-toggle-pw');
  var sendBtn = document.getElementById('btn-send-code');
  var pwBtn = document.getElementById('btn-pw-submit');
  wirePwToggle('btn-s-pw-vis', 's-pw');
  function clearEmailErr() {
    if (!emailEl) return;
    if (typeof emailEl.removeAttribute === 'function') {
      emailEl.removeAttribute('aria-invalid');
      emailEl.removeAttribute('aria-describedby');
    }
    if (emailEl.parentElement && emailEl.parentElement.classList) emailEl.parentElement.classList.remove('is-error');
  }
  function flagEmailErr(errText) {
    notice(banner, 'bad', errText);
    if (!emailEl) return;
    if (typeof emailEl.setAttribute === 'function') {
      emailEl.setAttribute('aria-invalid', 'true');
      emailEl.setAttribute('aria-describedby', 'sign-msg');
    }
    if (emailEl.parentElement && emailEl.parentElement.classList) emailEl.parentElement.classList.add('is-error');
    if (typeof emailEl.focus === 'function') emailEl.focus();
  }
  if (emailEl && typeof emailEl.addEventListener === 'function') {
    emailEl.addEventListener('input', clearEmailErr);
  }

  if (togglePwBtn && togglePwBtn.addEventListener) togglePwBtn.addEventListener('click', function() {
    var hidden = pwForm.classList.toggle('is-hidden');
    if (typeof togglePwBtn.setAttribute === 'function') togglePwBtn.setAttribute('aria-expanded', String(!hidden));
    var pwIn = document.getElementById('s-pw');
    if (!hidden && pwIn && typeof pwIn.focus === 'function') pwIn.focus();
  });

  document.getElementById('otp-req').addEventListener('submit', async function(e) {
    e.preventDefault();
    if (sendBtn && sendBtn.disabled) return;
    clearNotice(banner);
    clearEmailErr();
    var email = emailEl.value.trim();
    setBusy(sendBtn, true, 'Sending…');
    try {
      var targetUrl = location.origin + nextTarget;
      var r = await fetch('/auth/v1/otp?redirect_to=' + encodeURIComponent(targetUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: email, email_redirect_to: targetUrl })
      });
      var d = await r.json().catch(function() { return {}; });
      if (!r.ok) throw new Error(d.error_description || d.msg || d.error || "Couldn't send the sign-in email. Check your address and try again.");
      notice(banner, 'ok', 'Sign-in email sent. Click the link in your inbox.');
    } catch (err) {
      notice(banner, 'bad', err.message);
    } finally {
      setBusy(sendBtn, false);
    }
  });

  pwForm.addEventListener('submit', async function(e) {
    e.preventDefault();
    if (pwBtn && pwBtn.disabled) return;
    clearNotice(banner);
    clearEmailErr();
    var email = emailEl && emailEl.value ? emailEl.value.trim() : '';
    if (!email) {
      flagEmailErr('Enter your email address in the Email field above, then sign in.');
      return;
    }
    if (emailEl && typeof emailEl.checkValidity === 'function' && !emailEl.checkValidity()) {
      flagEmailErr('Enter a valid email address like you@example.com above, then try again.');
      return;
    }
    var password = document.getElementById('s-pw').value;
    setBusy(pwBtn, true, 'Signing in…');
    try {
      var r = await fetch('/auth/v1/token?grant_type=password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: email, password: password })
      });
      var d = await r.json().catch(function() { return {}; });
      if (!r.ok || !d.access_token) throw new Error(d.error_description || d.msg || d.error || "Email or password didn't match. Check both and try again.");
      writeSession(d);
      start();
    } catch (err) {
      notice(banner, 'bad', err.message);
    } finally {
      setBusy(pwBtn, false);
    }
  });
}

var INV_CACHE = {};
var INV_PENDING_KEY = 'clyde_pending_invite_v1';
var INV_BANNER_MSG = '';
var INV_BANNER_KIND = 'ok';
var INV_ASK = null;
var SEATS_SAY = ${JSON.stringify(SEATS_SAY)};
var INV_ARROW = '<svg class="inv-scene__arrow" viewBox="0 0 120 36" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 20 C36 14 72 23 108 17"/><path d="M95 8 C102 12 108 15 113 17 C107 21 101 25 96 30"/></svg>';

function savePendingInvite(code) {
  try {
    if (code) { localStorage.setItem(INV_PENDING_KEY, code); sessionStorage.setItem(INV_PENDING_KEY, code); }
    else { localStorage.removeItem(INV_PENDING_KEY); sessionStorage.removeItem(INV_PENDING_KEY); }
  } catch (e) {}
}

function readPendingInvite() {
  try { return sessionStorage.getItem(INV_PENDING_KEY) || localStorage.getItem(INV_PENDING_KEY) || ''; } catch (e) { return ''; }
}

async function loadInviteInfo(code) {
  if (!code) return null;
  if (INV_CACHE[code]) return INV_CACHE[code];
  try {
    var r = await fetch('/invite/info?code=' + encodeURIComponent(code));
    var d = await r.json().catch(function() { return { valid: false, error: "Couldn't check this invite link." }; });
    INV_CACHE[code] = d;
    return d;
  } catch (e) {
    return { valid: false, error: "Couldn't reach Clyde to check this invite." };
  }
}

// Says whether free accounts are open. An invite code can carry its own plan, so its pages don't ask.
async function showSeats() {
  var says = '';
  try {
    var r = await fetch('/seats', { signal: AbortSignal.timeout(8000) });
    if (r.ok) says = (await r.json()).seats;
  } catch (e) {}
  var el = document.getElementById('inv-seats');
  if (!el) return;
  el.textContent = Object.prototype.hasOwnProperty.call(SEATS_SAY, says) ? SEATS_SAY[says] : SEATS_SAY.unknown;
  if (says !== 'full' && says !== 'closed') return;
  var go = document.getElementById('btn-inv-start');
  if (go) go.classList.add('is-hidden');
}

async function renderInvite(focusId) {
  var s = readSession();
  var sp = new URLSearchParams(location.search);
  var code = (sp.get('code') || '').trim();
  var fromParam = (sp.get('from') || '').trim().slice(0, 40);
  var step = sp.get('step') === 'signup' ? 'signup' : 'intro';

  var info = code ? await loadInviteInfo(code) : null;
  var isPartner = Boolean(info && info.valid && info.unlimited);
  var validCode = Boolean(info && info.valid) ? info.code : '';
  var from = (info && info.valid && info.invited_by) ? info.invited_by : fromParam;
  if (validCode) savePendingInvite(validCode);

  var redeemUrl = validCode ? ('/memories?onboarding=1&invite=' + encodeURIComponent(validCode)) : '/memories?onboarding=1';
  var alreadyBanner = s
    ? '<div class="app-banner app-banner--ok">You\\'re signed in as ' + esc(s.email || 'your account') + '. <a class="cl-link" href="' + redeemUrl + '">' + (isPartner ? 'Activate partner pass and start setup' : 'Continue to setup') + '</a></div>'
    : '';
  var badCodeBanner = (code && info && !info.valid)
    ? '<div class="app-banner app-banner--warn">' + esc(info.error || 'That invite link is no longer active.') + ' You can still create a regular account below.</div>'
    : '';

  var seatsLine = validCode ? '' : '<p class="cl-hint inv-seats" id="inv-seats" role="status"></p>';

  var appPills =
    '<div class="inv-apps">' +
      '<span class="inv-app-pill">' + CLIENT_ICONS.antigravity + 'Antigravity</span>' +
      '<span class="inv-app-pill">' + CLIENT_ICONS.claude + 'Claude</span>' +
      '<span class="inv-app-pill">' + CLIENT_ICONS.chatgpt + 'ChatGPT / Codex</span>' +
    '</div>';

  var passBanner = isPartner
    ? '<section class="inv-pass inv-pass--partner">' +
        '<div class="inv-pass__copy">' +
          '<div class="app-meta"><span class="cl-stamp cl-stamp--ok">Partner pass · Unlimited</span><span class="cl-chip cl-chip--carbon">Invited by ' + esc(from || 'Wen') + '</span></div>' +
          '<h2>' + esc(info.label || 'Partner invite') + '</h2>' +
          '<p>On the house: unlimited notes, files, recalls, and connected agents, plus the quest board.</p>' +
          (info.note ? '<div class="inv-pass__note">' + esc(info.note) + '</div>' : '') +
        '</div>' +
        '<div class="inv-pass__side">' + appPills + '</div>' +
      '</section>'
    : '<section class="inv-pass">' +
        '<div class="inv-pass__copy">' +
          '<div class="app-meta"><span class="cl-chip cl-chip--carbon">' + (from ? 'Invited by ' + esc(from) : 'Free for ${FREE_FOR}') + '</span><span class="cl-stamp">One brain for every agent</span></div>' +
          '<p>Tell Claude once on your laptop. Pick it up in Antigravity or ChatGPT later without repeating yourself.</p>' +
        '</div>' +
        '<div class="inv-pass__side">' + appPills + '</div>' +
      '</section>';

  if (step === 'intro') {
    root.innerHTML =
      alreadyBanner + badCodeBanner +
      '<div class="inv-stage">' +
        passBanner +
        '<h2 class="cl-sr-only">How Clyde works</h2>' +
        '<ol class="inv-tiles">' +
          '<li class="inv-tile inv-tile--flip">' +
            '<div class="inv-tile__art"><span class="inv-tile__num">1</span>' + INVITE_ART.standing + '</div>' +
            '<div class="inv-tile__copy"><h3>Connect once</h3><p>Run one command for MCP and hooks, or add the OAuth URL.</p></div>' +
          '</li>' +
          '<li class="inv-tile">' +
            '<div class="inv-tile__art"><span class="inv-tile__num">2</span>' + INVITE_ART.relay + '</div>' +
            '<div class="inv-tile__copy"><h3>Recall and save</h3><p>Agents pull past notes into fresh chats and save decisions as you work.</p></div>' +
          '</li>' +
          '<li class="inv-tile">' +
            '<div class="inv-tile__art"><span class="inv-tile__num">3</span>' + INVITE_ART.goldfish + '</div>' +
            '<div class="inv-tile__copy"><h3>No blank slates</h3><p>Notes cap at 500 chars so chats start fast.</p></div>' +
          '</li>' +
          '<li class="inv-tile">' +
            '<div class="inv-tile__art"><span class="inv-tile__num">4</span>' + INVITE_ART.questboard + '</div>' +
            '<div class="inv-tile__copy"><h3>Agents write the notes</h3><p>Read them here. There are no note forms to fill out.</p></div>' +
          '</li>' +
        '</ol>' +
        seatsLine +
        '<div class="inv-cta-row">' +
          '<button type="button" class="cl-btn cl-btn--primary cl-btn--lg inv-cta" id="btn-inv-start">' + (isPartner ? 'Claim your partner pass' : 'Create your account') + '</button>' +
          '<a class="cl-link" href="' + (validCode ? ('/memories?invite=' + encodeURIComponent(validCode)) : '/memories') + '">Already have an account? Sign in</a>' +
        '</div>' +
      '</div>';

    if (seatsLine) showSeats();
    var goBtn = document.getElementById('btn-inv-start');
    if (goBtn) goBtn.addEventListener('click', function() {
      if (s) {
        location.assign(redeemUrl);
        return;
      }
      var nextQs = new URLSearchParams(location.search);
      nextQs.set('step', 'signup');
      pushUrl('/invite?' + nextQs.toString());
      renderInvite('btn-inv-back');
    });
    if (focusId) {
      var fEl = document.getElementById(focusId);
      if (fEl && typeof fEl.focus === 'function') fEl.focus();
    }
    return;
  }

  var sceneBlock =
    '<aside class="inv-scene' + (isPartner ? ' inv-scene--partner' : '') + '">' +
      '<div class="app-meta">' +
        (isPartner
          ? '<span class="cl-stamp cl-stamp--ok">Partner pass · Unlimited</span><span class="cl-chip cl-chip--carbon">From ' + esc(from || 'Wen') + '</span>'
          : '<span class="cl-chip cl-chip--carbon">' + (from ? 'Invited by ' + esc(from) : 'Step 2 of 2') + '</span><span class="cl-stamp">Under 2 minutes</span>') +
      '</div>' +
      '<div class="inv-scene__stage">' + INVITE_ART.relay + INV_ARROW + '</div>' +
      '<div class="inv-scene__note">' +
        (isPartner
          ? '<strong>Partner pass stamped.</strong> ' + esc(info.note || 'Your free unlimited plan kicks in as soon as you sign in.')
          : '<strong>Fresh brain ready.</strong> Save a decision in one app and your other agents can pull it in the next chat.') +
      '</div>' +
      '<ul class="inv-perks">' +
        (isPartner
          ? '<li>Unlimited notes, files, recalls, and connected agents</li>' +
            '<li>Quest board and cross-agent messaging included</li>' +
            '<li>Free comp plan with no card or monthly bill</li>'
          : '<li>Works with Antigravity, Claude Code, Claude, and ChatGPT / Codex</li>' +
            '<li>One prompt tests agent setup, saving, and recall</li>' +
            '<li>Your agents write the notes, so you never maintain them by hand</li>' +
            (validCode ? '' : '<li>Free for ${FREE_FOR}, one seat per person: ${FREE.notes} stored notes, ${FREE.recalls} recalls and ${FREE.writes} writes a month, ${FREE_TOKENS} tokens a month, ${FREE.computers} computers</li>')) +
      '</ul>' +
    '</aside>';

  root.innerHTML =
    alreadyBanner + badCodeBanner +
    '<div class="inv-signup-wrap">' +
      '<div><button type="button" class="cl-btn cl-btn--sm cl-btn--ghost" id="btn-inv-back">Back to overview</button></div>' +
      '<div class="inv-signup-grid">' +
        sceneBlock +
        '<section class="cl-card app-form">' +
          (isPartner ? '<span class="cl-stamp cl-stamp--ok">Free partner plan</span>' : '') +
          '<h2 class="cl-title-2">' + (isPartner ? 'Claim your partner pass' : 'Create your account') + '</h2>' +
          '<p class="cl-hint">Sign up with Google, GitHub, or email. Next, you\\'ll connect your first agent and test it with one prompt.</p>' +
          seatsLine +
          '<div id="inv-msg" class="is-hidden"></div>' +
          '<div id="inv-providers" class="app-grid" aria-busy="true">' + PROV_SKEL + '</div>' +
          '<form id="inv-email-form" class="app-grid">' +
            '<div class="cl-field"><label for="inv-email">Email</label><input id="inv-email" class="cl-input" type="email" required placeholder="you@example.com" autocomplete="email"></div>' +
            '<div id="inv-human" class="is-hidden"></div>' +
            '<button type="submit" class="cl-btn cl-btn--primary" id="btn-inv-send">Send sign-up link</button>' +
          '</form>' +
          '<p class="cl-hint">Already have an account? <a class="cl-link" href="' + (validCode ? ('/memories?invite=' + encodeURIComponent(validCode)) : '/memories') + '">Sign in instead</a>.</p>' +
        '</section>' +
      '</div>' +
    '</div>';

  if (seatsLine) showSeats();
  var backBtn = document.getElementById('btn-inv-back');
  if (backBtn) backBtn.addEventListener('click', function() {
    var backQs = new URLSearchParams(location.search);
    backQs.delete('step');
    var q = backQs.toString();
    pushUrl('/invite' + (q ? '?' + q : ''));
    renderInvite('btn-inv-start');
  });
  if (focusId) {
    var sEl = document.getElementById(focusId);
    if (sEl && typeof sEl.focus === 'function') sEl.focus();
  }

  var banner = document.getElementById('inv-msg');
  var emailEl = document.getElementById('inv-email');
  afterSignIn = redeemUrl;
  showProviders(document.getElementById('inv-providers'), banner);
  var human = drawHuman(document.getElementById('inv-human'), banner);

  document.getElementById('inv-email-form').addEventListener('submit', async function(e) {
    e.preventDefault();
    var btn = document.getElementById('btn-inv-send');
    if (btn && btn.disabled) return;
    clearNotice(banner);
    var email = emailEl.value.trim();
    if (human.key && !human.token) {
      notice(banner, 'bad', "Clyde is still checking that a person is here. Wait for the check to finish, then send again.");
      return;
    }
    setBusy(btn, true, 'Sending…');
    try {
      var payload = { email: email, turnstile: human.token };
      if (validCode) payload.code = validCode;
      var r = await fetch('/invite/signup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
      var d = await r.json().catch(function() { return {}; });
      if (!r.ok) throw new Error(d.error || "Couldn't send the sign-up link. Check your email and try again.");
      notice(banner, 'ok', 'Sign-up link sent to ' + email + '. Click the link in your inbox.');
    } catch (err) {
      notice(banner, 'bad', err.message);
    } finally {
      human.again();
      setBusy(btn, false);
    }
  });
}

if (window.addEventListener) window.addEventListener('popstate', function() {
  if (view === 'invite') renderInvite();
});

// R93: Cloudflare Turnstile tells Clyde that a person is sending the sign-up form. A token works once, so again() asks for
// a new one after each send.
function drawHuman(box, banner) {
  var human = { key: '', token: '', id: null, again: function() {
    human.token = '';
    if (human.id !== null && window.turnstile) window.turnstile.reset(human.id);
  } };
  function draw() {
    if (!box || box.isConnected === false || human.id !== null) return;
    box.className = '';
    human.id = window.turnstile.render(box, {
      sitekey: human.key,
      callback: function(token) { human.token = token; },
      'expired-callback': function() { human.token = ''; },
      'error-callback': function() {
        human.token = '';
        notice(banner, 'bad', "The check that a person is here didn't load. Reload the page, or sign up with Google or GitHub.");
        return true;
      }
    });
  }
  fetch('/invite/info').then(function(r) { return r.ok ? r.json() : {}; }).then(function(d) {
    human.key = d && typeof d.turnstile_site_key === 'string' ? d.turnstile_site_key : '';
    if (!human.key) return;
    if (window.turnstile) { draw(); return; }
    window.clydeTurnstile = draw;
    var s = document.createElement('script');
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=clydeTurnstile';
    s.async = true;
    document.head.appendChild(s);
  }).catch(function() {});
  return human;
}

async function showProviders(box, banner) {
  var on = [];
  try {
    var r = await fetch('/auth/v1/settings');
    var d = r.ok ? await r.json() : {};
    on = Object.keys(PROVIDER_BUTTONS).filter(function(p) { return d && d.external && d.external[p] === true; });
  } catch (e) { on = []; }
  if (!box) return;
  if (typeof box.removeAttribute === 'function') box.removeAttribute('aria-busy');
  if (!on.length) {
    box.className = 'is-hidden';
    box.innerHTML = '';
    return;
  }
  box.className = 'app-grid';
  box.innerHTML = '<div class="cl-auth-providers">' + on.map(function(p) { return PROVIDER_BUTTONS[p]; }).join('') + '</div>' + OR_RULE;
  if (typeof box.querySelectorAll === 'function') box.querySelectorAll('[data-provider]').forEach(function(b) {
    b.addEventListener('click', async function() {
      if (b.getAttribute('aria-busy') === 'true') return;
      clearNotice(banner);
      b.setAttribute('aria-busy', 'true');
      try { await social.begin(b.getAttribute('data-provider'), afterSignIn); }
      catch (err) { b.removeAttribute('aria-busy'); notice(banner, 'bad', err.message || "Couldn't start that sign-in. Try again."); }
    });
  });
}

async function finishProviderSignIn() {
  var search = location.search;
  replaceUrl('/auth/callback');
  root.innerHTML = '<p class="cl-hint" role="status">Finishing sign-in...</p>';
  var res = await social.finish(search);
  if (!res.ok) {
    afterSignIn = res.next;
    writeSession(null);
    renderSignIn(res.message);
    return;
  }
  writeSession(res.session);
  location.replace(res.next);
}

function confText(c) {
  return Math.round((Number(c == null ? 0.5 : c)) * 100) + '%';
}

function stateBadge(n) {
  if (n.superseded_by) return '<span class="cl-state cl-state--superseded">Superseded</span>';
  if (Number(n.confidence) < 0.15) return '<span class="cl-state cl-state--dormant">Pruned</span>';
  return '<span class="cl-state cl-state--settled">Active</span>';
}

function buildOnboardingHtml(ob, activeTab, detailsOpen) {
  var s1 = ob.agents > 0;
  var s2 = ob.entries > 0;
  var s3 = ob.recalls > 0;
  var doneCount = (s1 ? 1 : 0) + (s2 ? 1 : 0) + (s3 ? 1 : 0);
  var allDone = doneCount === 3;
  var tab = activeTab || 'antigravity';

  var agentName = tab === 'antigravity' ? 'antigravity-main' : (tab === 'chatgpt' ? 'codex-main' : 'claude-main');
  var surfaceName = tab === 'antigravity' ? 'Antigravity' : (tab === 'claude-code' ? 'claude-code' : (tab === 'chatgpt' ? 'codex' : 'claude.ai'));
  var allInOnePrompt =
    'Run all three Clyde onboarding checks in order:\\n' +
    '1. Call Clyde register_agent with name "' + agentName + '", context "both", surface "' + surfaceName + '", and a short description of what you help me with.\\n' +
    '2. Call Clyde remember to save a test note: pattern "observations", title "Clyde setup check", body "Connected my first agent and verified saving a note over MCP.", evidence "Onboarding verification".\\n' +
    '3. Call Clyde recall with query "Clyde setup check", then call get_entry on the returned note id to verify full details load.\\n' +
    'Reply with the registered agent name, saved note id, and retrieved note title.';

  var connectBlock = '';
  if (tab === 'antigravity') {
    connectBlock =
      '<p class="cl-hint">Run this in your terminal, then restart Antigravity and sign in when asked. It adds Clyde MCP to <code>~/.gemini/config/mcp_config.json</code>, installs hooks in <code>~/.gemini/config/hooks.json</code>, and adds the Clyde rule to <code>~/.gemini/GEMINI.md</code>.</p>' +
      mcpCard('1. Install Antigravity MCP + hooks', 'Adds Clyde MCP, hooks, and the Clyde rule for Antigravity.', '', INSTALL_CMD, false, 'Copy command', 'h3');
  } else if (tab === 'claude-code') {
    connectBlock =
      '<p class="cl-hint">Run this in your terminal, then restart Claude Code. It adds Clyde MCP to <code>~/.claude.json</code>, installs hooks in <code>~/.claude/settings.json</code>, and adds the Clyde rule to <code>~/.claude/CLAUDE.md</code>.</p>' +
      mcpCard('1. Install Claude Code MCP + hooks', 'Sets up MCP, hooks, and device sign-in in one command.', '', INSTALL_CMD, false, 'Copy command', 'h3');
  } else if (tab === 'chatgpt') {
    connectBlock =
      '<p class="cl-hint">For <strong>ChatGPT desktop (Work tab)</strong> and <strong>Codex CLI</strong>, run the command below. In ChatGPT desktop, open <strong>Settings / Coding / Hooks / User config</strong> and click <strong>Trust all</strong> (or run <code>/hooks</code> in Codex CLI). When ChatGPT asks <strong>Allow ChatGPT to use clyde?</strong>, click <strong>Always allow</strong>.</p>' +
      mcpCard('1. Install ChatGPT Work / Codex MCP + hooks', 'Adds Clyde to ~/.codex/config.toml, ~/.codex/hooks.json, and ~/.codex/AGENTS.md, and turns off built-in Codex notes.', '', INSTALL_CMD, false, 'Copy command', 'h3') +
      '<p class="cl-hint">Without hooks, connect over OAuth: in ChatGPT desktop, open <strong>Settings / Integrations / Plugins / MCPs</strong>, click <strong>Add</strong>, then <strong>Add MCP server (Streamable HTTP)</strong> (or run <code>codex mcp add clyde --url https://heyclyde.me/mcp &amp;&amp; codex mcp login clyde</code>). For <strong>ChatGPT Chat mode</strong> on <code>chatgpt.com</code>, turn on Developer mode in <strong>Settings / Apps &amp; Connectors</strong> and add the URL below.</p>' +
      mcpCard('Or connect ChatGPT over OAuth', 'Streamable HTTP MCP endpoint for ChatGPT Chat mode, desktop Plugins / MCPs, or Codex CLI.', 'OAuth URL', MCP_ENDPOINT, false, 'Copy URL', 'h3');
  } else {
    connectBlock =
      '<p class="cl-hint">In Claude (web, desktop, or mobile), open <strong>Settings / Connectors / Add custom connector</strong>, paste the URL below, click Add, then click Connect and sign in with the same account.</p>' +
      mcpCard('1. Add Claude custom connector', 'Paste into Claude Settings / Connectors.', 'OAuth URL', MCP_ENDPOINT, false, 'Copy URL', 'h3');
  }

  var onbTabList = [
    ['antigravity', 'Antigravity', CLIENT_ICONS.antigravity],
    ['claude-code', 'Claude Code', CLIENT_ICONS['claude-code']],
    ['claude-web', 'Claude (Web / Desktop)', CLIENT_ICONS.claude],
    ['chatgpt', 'ChatGPT / Codex', CLIENT_ICONS.chatgpt]
  ];
  var setupBody =
    '<div class="onb-tabs" id="onb-tabs" role="tablist" aria-label="Choose your client">' +
      onbTabList.map(function(it) {
        var act = tab === it[0];
        return '<button type="button" class="onb-tab' + (act ? ' is-active' : '') + '" id="onb-tab-' + it[0] + '" role="tab" aria-selected="' + act + '" aria-controls="onb-panel" tabindex="' + (act ? '0' : '-1') + '" data-onb-tab="' + it[0] + '">' + it[2] + it[1] + '</button>';
      }).join('') +
    '</div>' +
    '<div class="onb-panel" id="onb-panel" role="tabpanel" aria-labelledby="onb-tab-' + esc(tab) + '">' +
      connectBlock +
      mcpCard(
        '2. Run all 3 checks in one prompt',
        'Paste this into your agent to run register_agent, remember, recall, and get_entry in one turn.',
        'register_agent + remember + recall',
        allInOnePrompt,
        !allDone,
        'Copy all 3 steps',
        'h3'
      ) +
    '</div>';

  var savedLabel = ob.latest_entry ? String(ob.latest_entry.title || '') : '';
  if (savedLabel.length > 26) savedLabel = savedLabel.slice(0, 25) + '…';

  return '<section class="onb-card" id="onb-box">' +
    '<div class="onb-head">' +
      '<div>' +
        '<span class="cl-chip cl-chip--carbon">' + (allDone ? 'Setup complete · 3 of 3' : 'First-run setup · ' + doneCount + ' of 3 complete') + '</span>' +
        '<h2 class="cl-title-2">' + (allDone ? 'Your first agent is connected' : 'Connect your first agent') + '</h2>' +
        '<p class="cl-hint">' + (allDone
          ? 'All three checks passed. Your agents share one brain.'
          : 'Your agents write the notes, not this page. Connect your client, paste the prompt below, then click Check progress.') + '</p>' +
      '</div>' +
      '<div class="app-actions">' +
        '<button type="button" class="cl-btn cl-btn--sm" id="onb-refresh">Check progress</button>' +
        (allDone ? '<a class="cl-btn cl-btn--primary cl-btn--sm" href="/graph">Open graph</a>' : '') +
      '</div>' +
    '</div>' +
    '<div id="onb-msg" class="is-hidden" role="alert"></div>' +
    '<div class="onb-track">' +
      '<div class="onb-pill' + (s1 ? ' is-done' : '') + '">' +
        '<div class="onb-pill__top"><span>1. Connect agent</span>' + (s1 ? '<span class="cl-stamp cl-stamp--ok">Done</span>' : '<span class="cl-chip">Waiting</span>') + '</div>' +
        '<span class="onb-pill__sub">' + (s1 ? esc(ob.latest_agent ? ob.latest_agent.name : (ob.agents + ' connected')) : 'Calls register_agent') + '</span>' +
      '</div>' +
      '<div class="onb-pill' + (s2 ? ' is-done' : '') + '">' +
        '<div class="onb-pill__top"><span>2. Save first note</span>' + (s2 ? '<span class="cl-stamp cl-stamp--ok">Done</span>' : '<span class="cl-chip">Waiting</span>') + '</div>' +
        '<span class="onb-pill__sub">' + (s2 && ob.latest_entry ? '<a class="cl-link" href="/entries/' + encodeURIComponent(ob.latest_entry.id) + '">' + esc(savedLabel) + '</a>' : 'Calls remember') + '</span>' +
      '</div>' +
      '<div class="onb-pill' + (s3 ? ' is-done' : '') + '">' +
        '<div class="onb-pill__top"><span>3. Retrieve note</span>' + (s3 ? '<span class="cl-stamp cl-stamp--ok">Done</span>' : '<span class="cl-chip">Waiting</span>') + '</div>' +
        '<span class="onb-pill__sub">' + (s3 ? (ob.recalls + (ob.recalls === 1 ? ' recall verified' : ' recalls verified')) : 'Calls recall + get_entry') + '</span>' +
      '</div>' +
    '</div>' +
    (allDone
      ? '<details' + (detailsOpen ? ' open' : '') + '><summary class="cl-hint">Setup instructions and all-in-one prompt</summary>' + setupBody + '</details>'
      : setupBody) +
  '</section>';
}

async function mountOnboarding(container, forceShow, onRefresh) {
  var activeTab = 'antigravity';
  var cachedOb = null;
  var onbSeq = 0;
  var pollTimer = null;
  var lastSig = '';
  var visWired = false;

  function obSig(ob) {
    if (!ob) return '';
    return [ob.no_seat || '', ob.agents, ob.devices, ob.entries, ob.recalls, ob.latest_agent && ob.latest_agent.name, ob.latest_entry && ob.latest_entry.id].join(':');
  }

  function clearPoll() {
    if (pollTimer && typeof clearTimeout === 'function') { clearTimeout(pollTimer); pollTimer = null; }
  }

  function isMounted() {
    return Boolean(container && container.isConnected && document.getElementById('onb-box'));
  }

  function schedulePoll(ob) {
    clearPoll();
    if (!ob || ob.no_seat || (ob.agents > 0 && ob.entries > 0 && ob.recalls > 0)) return;
    if (typeof document.addEventListener !== 'function' || !container || !container.isConnected) return;
    if (!visWired) {
      visWired = true;
      document.addEventListener('visibilitychange', function onVis() {
        if (!container || !container.isConnected) {
          clearPoll();
          if (typeof document.removeEventListener === 'function') document.removeEventListener('visibilitychange', onVis);
          return;
        }
        if (typeof document.visibilityState === 'string' && document.visibilityState === 'hidden') {
          clearPoll();
        } else if (cachedOb && (cachedOb.agents === 0 || cachedOb.entries === 0 || cachedOb.recalls === 0)) {
          pollTick();
        }
      });
    }
    if (typeof document.visibilityState === 'string' && document.visibilityState === 'hidden') return;
    if (typeof setTimeout === 'function') {
      pollTimer = setTimeout(pollTick, 4000);
    }
  }

  async function pollTick() {
    pollTimer = null;
    if (!isMounted()) return;
    if (typeof document.visibilityState === 'string' && document.visibilityState === 'hidden') return;
    var prevSig = lastSig;
    var prevAgents = cachedOb ? Number(cachedOb.agents || 0) : 0;
    var prevDevices = cachedOb ? Number(cachedOb.devices || 0) : 0;
    try {
      await draw({ forcePaint: false });
      if (cachedOb && lastSig !== prevSig && onRefresh && (Number(cachedOb.agents || 0) !== prevAgents || Number(cachedOb.devices || 0) !== prevDevices || lastSig !== prevSig)) {
        await onRefresh(cachedOb);
      }
    } catch (e) {
      if (isAuthFlowErr(e)) return;
    }
    if (cachedOb && isMounted()) schedulePoll(cachedOb);
  }

  function paint(ob, focusTab, focusRefresh) {
    if (!container || !ob) return;
    if (ob.no_seat) {
      container.innerHTML = '<section class="cl-card app-grid" id="onb-box"><h2 class="cl-title-2">No free seat</h2><p class="cl-hint" role="alert">' + esc(ob.no_seat) + '</p></section>';
      return;
    }
    var needs = ob.agents === 0 || ob.entries === 0 || ob.recalls === 0;
    if (!forceShow && !needs) {
      var hadFocus = Boolean(focusRefresh || (typeof container.contains === 'function' && document.activeElement && container.contains(document.activeElement)));
      container.innerHTML = '';
      if (hadFocus) {
        var nextFocus = document.getElementById('q-in') || document.getElementById('main');
        if (nextFocus && typeof nextFocus.focus === 'function') nextFocus.focus({ preventScroll: true });
      }
      return;
    }
    var det = typeof container.querySelector === 'function' ? container.querySelector('#onb-box details') : null;
    var detailsOpen = Boolean(det && det.open);
    container.innerHTML = buildOnboardingHtml(ob, activeTab, detailsOpen);
    var tabs = typeof container.querySelectorAll === 'function' ? Array.prototype.slice.call(container.querySelectorAll('[data-onb-tab]')) : [];
    tabs.forEach(function(btn, idx) {
      btn.addEventListener('click', function() {
        activeTab = btn.getAttribute('data-onb-tab') || 'antigravity';
        paint(cachedOb, activeTab, false);
      });
      btn.addEventListener('keydown', function(ev) {
        var nextIdx = -1;
        if (ev.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
        else if (ev.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
        else if (ev.key === 'Home') nextIdx = 0;
        else if (ev.key === 'End') nextIdx = tabs.length - 1;
        if (nextIdx >= 0) {
          ev.preventDefault();
          activeTab = tabs[nextIdx].getAttribute('data-onb-tab') || 'antigravity';
          paint(cachedOb, activeTab, false);
        }
      });
    });
    if (focusTab && typeof container.querySelector === 'function') {
      var activeEl = container.querySelector('[data-onb-tab="' + focusTab + '"]');
      if (activeEl && typeof activeEl.focus === 'function') activeEl.focus();
    }
    var ref = document.getElementById('onb-refresh');
    if (focusRefresh && ref && typeof ref.focus === 'function') ref.focus();
    if (ref && typeof ref.addEventListener === 'function') ref.addEventListener('click', async function() {
      var msgEl = document.getElementById('onb-msg');
      clearNotice(msgEl);
      setBusy(ref, true, 'Checking…');
      try {
        await draw({ forcePaint: true, focusRefresh: true, rethrow: true });
        if (onRefresh) await onRefresh(cachedOb);
      } catch (err) {
        if (isAuthFlowErr(err)) return;
        var errEl = document.getElementById('onb-msg');
        if (errEl) notice(errEl, 'bad', err.message || "Couldn't check setup progress. Wait a moment and click Check progress again.");
      } finally {
        var refEnd = document.getElementById('onb-refresh');
        if (refEnd) setBusy(refEnd, false);
      }
    });
  }

  async function draw(opts) {
    opts = opts || {};
    var mySeq = ++onbSeq;
    try {
      var ob = await api('/me/onboarding');
      if (mySeq !== onbSeq) return;
      var sig = obSig(ob);
      var changed = sig !== lastSig;
      lastSig = sig;
      cachedOb = ob;
      if (opts.forcePaint || changed || !document.getElementById('onb-box')) {
        paint(cachedOb, null, opts.focusRefresh);
      }
      schedulePoll(cachedOb);
    } catch (e) {
      if (isAuthFlowErr(e) || opts.rethrow) throw e;
    }
  }
  await draw({ forcePaint: true });
}

async function renderEntries() {
  var sp = new URLSearchParams(location.search);
  var forceOnb = sp.get('onboarding') === '1';
  var PAGE_SIZE = 50;
  var curOffset = Math.max(0, parseInt(sp.get('offset') || '0', 10) || 0);
  var entriesSeq = 0;
  var hasExtraInit = Boolean(sp.get('kind') || sp.get('project') || sp.get('context') || sp.get('agent') || (sp.get('state') && sp.get('state') !== 'active'));
  root.innerHTML =
    '<div id="onb-slot" class="app-grid"></div>' +
    mcpCard(
      'Save a note through your agent',
      'Clyde has no manual write forms. Copy this prompt into Claude or Antigravity to save a note over MCP.',
      'remember',
      'Save a note to Clyde using remember: pattern "decisions", title "<short title>", body "<under 500 chars>", evidence "<source or command output>".',
      false
    ) +
    '<section class="app-grid">' +
      '<h2 class="cl-sr-only">Saved notes</h2>' +
      '<form id="f-entries" class="cl-card app-filters">' +
        '<div class="cl-field"><label for="q-in">Search</label><input id="q-in" name="q" class="cl-input" value="' + esc(sp.get('q') || '') + '" placeholder="ID, title, or text"></div>' +
        '<div id="f-extra" class="app-filters-extra' + (hasExtraInit ? ' is-open' : '') + '">' +
          '<div class="cl-field"><label for="kind-in">Kind</label><select id="kind-in" name="kind" class="cl-select"><option value="">All</option><option value="decisions">decisions</option><option value="fact">fact</option><option value="preferences">preferences</option><option value="projects">projects</option><option value="observations">observations</option><option value="recommendations">recommendations</option><option value="references">references</option><option value="reactions">reactions</option><option value="wen">wen</option><option value="plan">plan</option></select></div>' +
          '<div class="cl-field"><label for="proj-in">Project</label><input id="proj-in" name="project" class="cl-input" value="' + esc(sp.get('project') || '') + '" placeholder="e.g. clyde"></div>' +
          '<div class="cl-field"><label for="ctx-in">Context</label><select id="ctx-in" name="context" class="cl-select"><option value="">All</option><option value="general">general</option><option value="work">work</option><option value="home">home</option><option value="hobby">hobby</option><option value="personal">personal</option></select></div>' +
          '<div class="cl-field"><label for="agent-in">Agent</label><input id="agent-in" name="agent" class="cl-input" value="' + esc(sp.get('agent') || '') + '" placeholder="Agent name"></div>' +
          '<div class="cl-field"><label for="state-in">State</label><select id="state-in" name="state" class="cl-select"><option value="active">active</option><option value="pruned">pruned</option><option value="superseded">superseded</option><option value="all">all</option></select></div>' +
        '</div>' +
        '<div class="app-actions">' +
          '<button type="submit" class="cl-btn cl-btn--primary" id="btn-f-entries">Filter notes</button>' +
          '<button type="button" class="cl-btn cl-btn--sm app-filter-toggle" id="btn-filter-toggle" aria-expanded="' + String(hasExtraInit) + '" aria-controls="f-extra">Filters</button>' +
          '<button type="button" class="cl-btn cl-btn--sm cl-btn--ghost is-hidden" id="btn-f-clear">Clear filters</button>' +
        '</div>' +
      '</form>' +
      '<div id="entries-status" class="cl-hint" role="status" aria-live="polite">Loading notes...</div>' +
      '<div id="entries-list" class="app-grid" aria-busy="true">' + skelCards(3, 3) + '</div>' +
      '<nav id="entries-pager" class="app-pager is-hidden" aria-label="Notes pages"></nav>' +
    '</section>';

  var qIn = document.getElementById('q-in');
  var kindIn = document.getElementById('kind-in');
  var projIn = document.getElementById('proj-in');
  var ctxIn = document.getElementById('ctx-in');
  var agentIn = document.getElementById('agent-in');
  var stateIn = document.getElementById('state-in');
  var clearBtn = document.getElementById('btn-f-clear');
  var toggleBtn = document.getElementById('btn-filter-toggle');
  var extraBox = document.getElementById('f-extra');

  if (kindIn && sp.get('kind')) kindIn.value = sp.get('kind');
  if (ctxIn && sp.get('context')) ctxIn.value = sp.get('context');
  if (stateIn && sp.get('state')) stateIn.value = sp.get('state');

  function getFilters() {
    return {
      q: qIn && qIn.value ? qIn.value.trim() : '',
      kind: kindIn && kindIn.value ? kindIn.value.trim() : '',
      project: projIn && projIn.value ? projIn.value.trim() : '',
      context: ctxIn && ctxIn.value ? ctxIn.value.trim() : '',
      agent: agentIn && agentIn.value ? agentIn.value.trim() : '',
      state: stateIn && stateIn.value ? stateIn.value.trim() : 'active'
    };
  }

  function syncFilterUi(f) {
    var filtered = Boolean(f.q || f.kind || f.project || f.context || f.agent || (f.state && f.state !== 'active'));
    if (clearBtn && clearBtn.classList) clearBtn.classList.toggle('is-hidden', !filtered);
    var uq = new URLSearchParams();
    if (forceOnb) uq.set('onboarding', '1');
    if (f.q) uq.set('q', f.q);
    if (f.kind) uq.set('kind', f.kind);
    if (f.project) uq.set('project', f.project);
    if (f.context) uq.set('context', f.context);
    if (f.agent) uq.set('agent', f.agent);
    if (f.state && f.state !== 'active') uq.set('state', f.state);
    if (curOffset > 0) uq.set('offset', String(curOffset));
    replaceUrl(location.pathname + (uq.toString() ? '?' + uq.toString() : ''));
  }

  function renderPager(total, countOnPage, hasMore) {
    var pager = document.getElementById('entries-pager');
    if (!pager) return;
    if (!total || (total <= PAGE_SIZE && curOffset === 0)) {
      if (pager.classList) pager.classList.add('is-hidden');
      pager.innerHTML = '';
      return;
    }
    var startN = curOffset + 1;
    var endN = curOffset + countOnPage;
    if (pager.classList) pager.classList.remove('is-hidden');
    pager.innerHTML =
      '<span class="cl-hint">Showing ' + startN.toLocaleString('en-US') + ' to ' + endN.toLocaleString('en-US') + ' of ' + total.toLocaleString('en-US') + ' notes</span>' +
      '<div class="app-pager-acts">' +
        '<button type="button" class="cl-btn cl-btn--sm" id="btn-pg-prev"' + (curOffset <= 0 ? ' disabled' : '') + '>Previous</button>' +
        '<button type="button" class="cl-btn cl-btn--sm" id="btn-pg-next"' + (!hasMore ? ' disabled' : '') + '>Next</button>' +
      '</div>';
    var prevBtn = document.getElementById('btn-pg-prev');
    var nextBtn = document.getElementById('btn-pg-next');
    if (prevBtn && prevBtn.addEventListener) prevBtn.addEventListener('click', function() {
      curOffset = Math.max(0, curOffset - PAGE_SIZE);
      load({ scroll: true, focusPager: 'prev' });
    });
    if (nextBtn && nextBtn.addEventListener) nextBtn.addEventListener('click', function() {
      curOffset = curOffset + PAGE_SIZE;
      load({ scroll: true, focusPager: 'next' });
    });
  }

  async function load(opts) {
    opts = opts || {};
    var mySeq = ++entriesSeq;
    var f = getFilters();
    syncFilterUi(f);
    var qs = new URLSearchParams();
    if (f.q) qs.set('q', f.q);
    if (f.kind) qs.set('kind', f.kind);
    if (f.project) qs.set('project', f.project);
    if (f.context) qs.set('context', f.context);
    if (f.agent) qs.set('agent', f.agent);
    if (f.state) qs.set('state', f.state);
    qs.set('limit', String(PAGE_SIZE));
    qs.set('offset', String(curOffset));
    var url = '/me/entries?' + qs.toString();
    var fBtn = document.getElementById('btn-f-entries');
    var status = document.getElementById('entries-status');
    var list = document.getElementById('entries-list');
    setBusy(fBtn, true, 'Loading…');
    setBusyAttr(list, true);
    if (list && !list.innerHTML) list.innerHTML = skelCards(3, 3);
    try {
      var d = await api(url);
      if (mySeq !== entriesSeq) return;
      var entries = d.entries || [];
      var total = typeof d.total === 'number' ? d.total : entries.length;
      var hasMore = typeof d.has_more === 'boolean' ? d.has_more : (curOffset + entries.length < total);
      if (status) {
        status.className = 'cl-hint';
        if (!total) status.textContent = '0 notes';
        else if (total > PAGE_SIZE || curOffset > 0) status.textContent = 'Showing ' + (curOffset + 1).toLocaleString('en-US') + ' to ' + (curOffset + entries.length).toLocaleString('en-US') + ' of ' + total.toLocaleString('en-US') + ' notes';
        else status.textContent = total.toLocaleString('en-US') + ' ' + (total === 1 ? 'note' : 'notes');
      }
      if (!entries.length) {
        if (list) list.innerHTML = '<div class="cl-empty"><p class="cl-empty__title">No matching notes</p><p class="cl-empty__text">Nothing matches those filters. Connect an agent above and save your first note over MCP, or switch State to all.</p></div>';
        renderPager(0, 0, false);
        return;
      }
      if (list) list.innerHTML = entries.map(function(n) {
        var cls = 'cl-card cl-card--lift cl-memory' + (n.superseded_by ? ' is-superseded' : '') + (Number(n.confidence) < 0.15 ? ' is-dormant' : '');
        var sensChip = n.sensitivity === 'confidential'
          ? '<span class="cl-chip cl-chip--bad">Confidential</span>'
          : (n.sensitivity === 'private' ? '<span class="cl-chip cl-chip--warn">Private</span>' : '');
        return '<a class="' + cls + '" href="/entries/' + encodeURIComponent(n.id) + '">' +
          '<div class="cl-memory__top"><span class="cl-chip">' + esc(n.pattern || n.kind) + '</span>' +
          (n.project ? '<span class="cl-chip cl-chip--carbon">' + esc(n.project) + '</span>' : '') +
          sensChip + stateBadge(n) + '<span class="cl-memory__conf">' + confText(n.confidence) + '</span></div>' +
          '<h3 class="cl-memory__title">' + esc(n.title) + '</h3>' +
          '<p class="cl-memory__body">' + esc(n.body) + '</p>' +
          '<div class="cl-memory__foot"><span>id: ' + esc(n.id) + '</span><span>' + esc(n.context || 'general') + '</span><span>' + esc(n.authority || 'draft') + '</span></div>' +
        '</a>';
      }).join('');
      renderPager(total, entries.length, hasMore);
      if (opts.scroll && status && typeof status.scrollIntoView === 'function') {
        status.scrollIntoView({ block: 'nearest' });
      }
      if (opts.focusPager) {
        var alt = opts.focusPager === 'prev' ? 'next' : 'prev';
        var targetBtn = document.getElementById('btn-pg-' + opts.focusPager);
        if (!targetBtn || targetBtn.disabled) targetBtn = document.getElementById('btn-pg-' + alt);
        if (targetBtn && !targetBtn.disabled && typeof targetBtn.focus === 'function') {
          targetBtn.focus({ preventScroll: true });
        } else if (status) {
          if (typeof status.setAttribute === 'function' && (typeof status.hasAttribute !== 'function' || !status.hasAttribute('tabindex'))) status.setAttribute('tabindex', '-1');
          if (typeof status.focus === 'function') status.focus({ preventScroll: true });
        }
      }
    } catch (err) {
      if (mySeq !== entriesSeq || isAuthFlowErr(err)) return;
      if (status) { status.className = 'cl-hint'; status.textContent = "Couldn't load notes."; }
      renderPager(0, 0, false);
      renderRetryError(list, err.message, load);
    } finally {
      if (mySeq === entriesSeq) {
        setBusy(fBtn, false);
        setBusyAttr(list, false);
      }
    }
  }

  var debTimer = null;
  function queueSearch() {
    if (debTimer && typeof clearTimeout === 'function') clearTimeout(debTimer);
    curOffset = 0;
    if (typeof setTimeout === 'function') debTimer = setTimeout(function() { load(); }, 250);
    else load();
  }
  [qIn, projIn, agentIn].forEach(function(el) {
    if (el && typeof el.addEventListener === 'function') el.addEventListener('input', queueSearch);
  });
  [kindIn, ctxIn, stateIn].forEach(function(el) {
    if (el && typeof el.addEventListener === 'function') el.addEventListener('change', function() { curOffset = 0; load(); });
  });
  if (toggleBtn && extraBox && typeof toggleBtn.addEventListener === 'function') {
    toggleBtn.addEventListener('click', function() {
      var open = extraBox.classList.toggle('is-open');
      if (typeof toggleBtn.setAttribute === 'function') toggleBtn.setAttribute('aria-expanded', String(open));
    });
  }
  if (clearBtn && typeof clearBtn.addEventListener === 'function') {
    clearBtn.addEventListener('click', function() {
      if (qIn) qIn.value = '';
      if (kindIn) kindIn.value = '';
      if (projIn) projIn.value = '';
      if (ctxIn) ctxIn.value = '';
      if (agentIn) agentIn.value = '';
      if (stateIn) stateIn.value = 'active';
      curOffset = 0;
      load();
    });
  }

  var formEl = document.getElementById('f-entries');
  if (formEl && typeof formEl.addEventListener === 'function') formEl.addEventListener('submit', function(e) {
    e.preventDefault();
    if (debTimer && typeof clearTimeout === 'function') clearTimeout(debTimer);
    curOffset = 0;
    load();
  });
  await Promise.all([mountOnboarding(document.getElementById('onb-slot'), forceOnb, function() { curOffset = 0; return load(); }), load()]);
}

async function renderEntryDetail() {
  if (!entryId) { renderEntries(); return; }
  root.innerHTML = '<div id="detail-status" class="app-grid" aria-busy="true"><span class="cl-sr-only" role="status">Loading note...</span>' + skelCards(2, 4) + '</div>';
  try {
    var d = await api('/me/entries/' + encodeURIComponent(entryId));
    var e = d.entry || d;
    var artifactsHtml = (d.artifacts || []).length
      ? '<ul class="app-grid">' + d.artifacts.map(function(a) {
          return '<li><code>' + esc(a.name) + '</code> · ' + esc(a.kind) + ' · ' + esc(formatBytes(a.size)) + ' · <code>' + esc(String(a.sha256).slice(0, 12)) + '</code></li>';
        }).join('') + '</ul>'
      : '<p class="cl-hint">No artifacts attached.</p>';
    var linksHtml = (d.links || []).length
      ? '<ul class="app-grid">' + d.links.map(function(l) {
          var other = l.src === e.id ? l.dst : l.src;
          var dir = l.src === e.id ? '->' : '<-';
          var titlePart = l.title ? esc(l.title) + ' <span class="cl-mono cl-muted">(' + esc(other) + ')</span>' : esc(other);
          return '<li><code>' + esc(l.type) + '</code> ' + dir + ' <a class="cl-link" href="/entries/' + encodeURIComponent(other) + '">' + titlePart + '</a></li>';
        }).join('') + '</ul>'
      : '<p class="cl-hint">No linked notes.</p>';
    var prov = d.provenance;
    var provHtml = prov
      ? '<div class="cl-prov"><span class="cl-prov__who">' + esc(prov.agent) + '</span> on ' + esc(prov.device) +
        (prov.repo ? ' · repo ' + esc(prov.repo) : '') + (prov.cwd ? ' · ' + esc(prov.cwd) : '') + (prov.created_at ? ' · ' + formatTime(prov.created_at) : '') + '</div>'
      : '<p class="cl-hint">No provenance recorded.</p>';
    var histHtml = (d.confidence_history || []).length
      ? '<div class="app-table-wrap" tabindex="0"><table class="app-table"><thead><tr><th>When</th><th>Before</th><th>After</th><th>Reason</th></tr></thead><tbody>' +
        d.confidence_history.map(function(h) {
          return '<tr><td>' + formatTime(h.at) + '</td><td>' + esc(confText(h.before)) + '</td><td>' + esc(confText(h.after)) + '</td><td>' + esc(h.reason || '') + '</td></tr>';
        }).join('') + '</tbody></table></div>'
      : '<p class="cl-hint">No confidence changes yet.</p>';

    var replacePrompt = 'In Clyde, call get_entry with id "' + e.id + '", then call remember with supersedes: ["' + e.id + '"] to replace it with an updated note and evidence.';
    var linkPrompt = 'In Clyde, save a related note using remember with links: [{"type": "relates", "to": "' + e.id + '"}] and evidence.';
    var inspectPrompt = 'In Clyde, call get_entry with id "' + e.id + '" and read any attached artifacts using get_blob.';

    var crumbTitle = String(e.title || e.id || 'Note');
    if (crumbTitle.length > 64) crumbTitle = crumbTitle.slice(0, 63) + '…';
    var badgeState = stateBadge({ superseded_by: d.superseded_by || e.superseded_by, confidence: e.confidence });
    var sensBadge = e.sensitivity === 'confidential'
      ? '<span class="cl-chip cl-chip--bad">Confidential</span>'
      : (e.sensitivity === 'private' ? '<span class="cl-chip cl-chip--warn">Private</span>' : '');

    root.innerHTML =
      '<div class="app-crumb-bar">' +
        '<nav class="app-crumb" aria-label="Breadcrumb"><ol>' +
          '<li><a class="cl-link" href="/memories">Notes</a></li>' +
          '<li aria-current="page"><span class="app-crumb__cur">' + esc(crumbTitle) + '</span></li>' +
        '</ol></nav>' +
        '<div class="app-actions"><a class="cl-btn cl-btn--sm" href="/graph?center=' + encodeURIComponent(e.id) + '">Open in graph</a></div>' +
      '</div>' +
      '<article class="cl-card app-grid">' +
        '<div class="app-meta"><span class="cl-chip">' + esc(e.pattern || e.kind) + '</span>' + badgeState + sensBadge +
        (e.project ? '<span class="cl-chip cl-chip--carbon">' + esc(e.project) + '</span>' : '') +
        (d.superseded_by ? '<a class="cl-chip cl-chip--warn" href="/entries/' + encodeURIComponent(d.superseded_by) + '"><span>Replaced by ' + esc(d.superseded_by) + '</span></a>' : '') +
        '<span class="cl-memory__conf">Confidence ' + confText(e.confidence) + '</span></div>' +
        '<h2 class="cl-title-2">' + esc(e.title) + '</h2>' +
        '<pre class="app-body">' + esc(e.body) + '</pre>' +
        (e.evidence ? '<div class="cl-well"><strong>Evidence:</strong> ' + esc(e.evidence) + '</div>' : '') +
        provHtml +
      '</article>' +
      '<section class="app-cols-2">' +
        '<div class="cl-card app-grid"><h2 class="cl-title-3">Artifacts</h2>' + artifactsHtml + '</div>' +
        '<div class="cl-card app-grid"><h2 class="cl-title-3">Links</h2>' + linksHtml + '</div>' +
      '</section>' +
      '<section class="cl-card app-grid"><h2 class="cl-title-3">Confidence history</h2>' + histHtml + '</section>' +
      '<section class="app-grid">' +
        '<h2 class="cl-title-3">Manage this note via MCP</h2>' +
        '<div class="app-cols-2">' +
          mcpCard('Replace or update this note', 'Write a replacement note with supersedes so history stays intact.', 'remember', replacePrompt, true, 'Copy prompt', 'h3') +
          mcpCard('Link another note to this one', 'Connect decisions, evidence, or follow-ups in the graph.', 'remember', linkPrompt, false, 'Copy prompt', 'h3') +
        '</div>' +
        mcpCard('Load full note and artifacts in chat', 'Pull this exact note and its attached files into Claude or Antigravity.', 'get_entry + get_blob', inspectPrompt, false, 'Copy prompt', 'h3') +
      '</section>';
  } catch (err) {
    if (isAuthFlowErr(err)) return;
    renderRetryError(root, err.message, renderEntryDetail);
  }
}

async function renderGraph() {
  var sp = new URLSearchParams(location.search);
  var EDGE_TYPES = ['relates', 'supports', 'contradicts', 'supersedes', 'part_of', 'derived_from', 'co_used'];
  var PATTERN_LIST = ['decisions', 'projects', 'preferences', 'observations', 'references', 'recommendations', 'reactions', 'other'];
  var activeEdges = {};
  EDGE_TYPES.forEach(function(t) { activeEdges[t] = true; });
  var rawDepth = sp.get('depth') || '2';
  var state = {
    center: sp.get('center') || '',
    depth: ['1', '2', '3'].indexOf(rawDepth) >= 0 ? rawDepth : '2',
    pattern: sp.get('pattern') || '',
    showPruned: sp.get('pruned') === '1',
    viewMode: sp.get('view') === 'list' ? 'list' : 'graph',
    data: null,
    pos: {},
    deg: {},
    selected: null,
    hovered: null,
    viewBox: { x: 0, y: 0, w: 960, h: 580 }
  };
  var graphSeq = 0;
  var searchSeq = 0;

  var legendHtml =
    '<div class="gr-legend" aria-label="Node pattern legend">' +
      '<span class="cl-label">Nodes</span>' +
      PATTERN_LIST.map(function(p) {
        return '<span class="gr-leg-item"><span class="gr-leg-dot gr-leg-dot--' + p + '"></span>' + p + '</span>';
      }).join('') +
      '<span class="gr-leg-item"><span class="gr-leg-dot gr-leg-dot--center"></span>center</span>' +
      '<span class="gr-leg-item"><span class="gr-leg-dot gr-leg-dot--dormant"></span>pruned</span>' +
    '</div>';

  root.innerHTML =
    '<section class="cl-card gr-toolbar">' +
      '<div class="gr-toolbar-top">' +
        '<div class="cl-field gr-search-wrap"><label for="g-search">Find or jump to note</label>' +
          '<input id="g-search" class="cl-input" autocomplete="off" placeholder="Search by title or id..." role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="g-results">' +
          '<div id="g-results" class="gr-results is-hidden" role="listbox"></div>' +
          '<div id="g-search-err" class="cl-hint cl-error is-hidden" role="alert" aria-live="polite"></div>' +
        '</div>' +
        '<div class="cl-field"><label for="g-depth">Depth</label><select id="g-depth" class="cl-select"><option value="1">1 hop</option><option value="2">2 hops</option><option value="3">3 hops</option></select></div>' +
        '<div class="cl-field"><label for="g-pattern">Pattern</label><select id="g-pattern" class="cl-select"><option value="">All patterns</option><option value="decisions">decisions</option><option value="projects">projects</option><option value="preferences">preferences</option><option value="observations">observations</option><option value="references">references</option><option value="recommendations">recommendations</option><option value="reactions">reactions</option></select></div>' +
        '<label id="g-pruned-lbl" class="gr-chip-btn' + (state.showPruned ? ' is-on' : '') + '" for="g-pruned"><input id="g-pruned" type="checkbox"' + (state.showPruned ? ' checked' : '') + '> Show pruned</label>' +
        '<div class="gr-view-toggle" role="group" aria-label="View mode">' +
          '<button type="button" class="cl-btn cl-btn--sm" id="g-mode-graph" aria-pressed="' + (state.viewMode === 'graph' ? 'true' : 'false') + '">Graph</button>' +
          '<button type="button" class="cl-btn cl-btn--sm" id="g-mode-list" aria-pressed="' + (state.viewMode === 'list' ? 'true' : 'false') + '">List</button>' +
        '</div>' +
      '</div>' +
      '<div class="gr-filters" id="g-edge-filters">' +
        '<span class="cl-label">Links</span>' +
        EDGE_TYPES.map(function(t) {
          return '<button type="button" class="gr-chip-btn is-on" data-edge-type="' + t + '" aria-pressed="true"><span class="gr-dot gr-dot--' + t + '"></span>' + t + '</button>';
        }).join('') +
      '</div>' +
      legendHtml +
    '</section>' +
    '<div id="g-status" class="cl-hint" role="status" aria-live="polite">Loading graph...</div>' +
    '<div class="gr-shell">' +
      '<div class="gr-wrap" id="g-canvas-wrap">' +
        '<div id="g-zoom" class="gr-zoom' + (state.viewMode === 'list' ? ' is-hidden' : '') + '">' +
          '<button type="button" class="cl-btn cl-btn--sm" id="g-zin" aria-label="Zoom in">+</button>' +
          '<button type="button" class="cl-btn cl-btn--sm" id="g-zout" aria-label="Zoom out">-</button>' +
          '<button type="button" class="cl-btn cl-btn--sm" id="g-fit">Fit</button>' +
        '</div>' +
        '<div id="g-canvas" aria-busy="true"><div class="gr-skel app-grid">' + skelCards(3, 3) + '</div></div>' +
      '</div>' +
      '<aside class="cl-card gr-inspector" id="g-inspector" aria-label="Selected note details"><p class="cl-hint">Select a note to inspect its full text, links, and MCP prompt.</p></aside>' +
    '</div>';

  var depthEl = document.getElementById('g-depth');
  depthEl.value = state.depth;
  var patEl = document.getElementById('g-pattern');
  patEl.value = state.pattern;
  var prunedEl = document.getElementById('g-pruned');
  prunedEl.checked = state.showPruned;
  var prunedLbl = document.getElementById('g-pruned-lbl');
  var searchEl = document.getElementById('g-search');
  var resultsEl = document.getElementById('g-results');
  var searchErrEl = document.getElementById('g-search-err');
  var modeGraphEl = document.getElementById('g-mode-graph');
  var modeListEl = document.getElementById('g-mode-list');
  var zoomWrapEl = document.getElementById('g-zoom');

  function syncGraphUrl() {
    var qs = new URLSearchParams();
    if (state.center) qs.set('center', state.center);
    if (state.depth && state.depth !== '2') qs.set('depth', state.depth);
    if (state.pattern) qs.set('pattern', state.pattern);
    if (state.showPruned) qs.set('pruned', '1');
    if (state.viewMode === 'list') qs.set('view', 'list');
    var s = qs.toString();
    replaceUrl('/graph' + (s ? '?' + s : ''));
  }

  function setSearchExpanded(open) {
    if (searchEl && typeof searchEl.setAttribute === 'function') {
      searchEl.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    if (resultsEl && resultsEl.classList) {
      resultsEl.classList.toggle('is-hidden', !open);
    }
  }

  function setPressed(el, pressed) {
    if (el && typeof el.setAttribute === 'function') {
      el.setAttribute('aria-pressed', pressed ? 'true' : 'false');
    }
  }

  function visibleGraph() {
    if (!state.data) return { nodes: [], edges: [], adj: {}, byId: {} };
    var nodes = state.data.nodes.filter(function(n) {
      if (!state.showPruned && Number(n.confidence) < 0.15 && n.id !== state.data.center) return false;
      if (state.pattern && (n.pattern || n.kind) !== state.pattern && n.id !== state.data.center) return false;
      return true;
    });
    var keep = {};
    nodes.forEach(function(n) { keep[n.id] = n; });
    var edges = state.data.edges.filter(function(e) {
      var t = EDGE_TYPES.indexOf(e.type) >= 0 ? e.type : 'relates';
      return keep[e.src] && keep[e.dst] && activeEdges[t];
    });
    var adj = {};
    nodes.forEach(function(n) { adj[n.id] = []; });
    edges.forEach(function(e) {
      adj[e.src].push({ id: e.dst, type: e.type, dir: '->' });
      adj[e.dst].push({ id: e.src, type: e.type, dir: '<-' });
    });
    return { nodes: nodes, edges: edges, adj: adj, byId: keep };
  }

  function runLayout(nodes, edges, centerId) {
    var pos = {};
    var vel = {};
    var W = 960, H = 580, cx = W / 2, cy = H / 2;
    nodes.forEach(function(n, i) {
      if (n.id === centerId) {
        pos[n.id] = { x: cx, y: cy };
      } else {
        var ang = i * 2.3999632;
        var rad = 65 + Math.sqrt(i + 1) * 42;
        pos[n.id] = { x: cx + Math.cos(ang) * rad * 1.25, y: cy + Math.sin(ang) * rad };
      }
      vel[n.id] = { x: 0, y: 0 };
    });
    var nCount = nodes.length;
    var ticks = nCount > 180 ? 55 : (nCount > 80 ? 85 : 120);
    var repulse = nCount > 120 ? 2200 : 3400;
    var springLen = nCount > 120 ? 95 : 125;
    for (var t = 0; t < ticks; t++) {
      var cool = 1 - (t / ticks) * 0.72;
      for (var i = 0; i < nCount; i++) {
        var a = nodes[i].id, pa = pos[a];
        for (var j = i + 1; j < nCount; j++) {
          var b = nodes[j].id, pb = pos[b];
          var dx = pa.x - pb.x, dy = pa.y - pb.y;
          var d2 = dx * dx + dy * dy + 25;
          var f = repulse / d2;
          var dist = Math.sqrt(d2);
          var fx = (dx / dist) * f, fy = (dy / dist) * f;
          vel[a].x += fx; vel[a].y += fy;
          vel[b].x -= fx; vel[b].y -= fy;
        }
      }
      for (var k = 0; k < edges.length; k++) {
        var ed = edges[k];
        var p1 = pos[ed.src], p2 = pos[ed.dst];
        if (!p1 || !p2) continue;
        var ex = p2.x - p1.x, ey = p2.y - p1.y;
        var d = Math.sqrt(ex * ex + ey * ey) || 1;
        var pull = (d - springLen) * 0.045;
        var ux = (ex / d) * pull, uy = (ey / d) * pull;
        vel[ed.src].x += ux; vel[ed.src].y += uy;
        vel[ed.dst].x -= ux; vel[ed.dst].y -= uy;
      }
      for (var m = 0; m < nCount; m++) {
        var id = nodes[m].id;
        vel[id].x += (cx - pos[id].x) * 0.012;
        vel[id].y += (cy - pos[id].y) * 0.012;
        vel[id].x *= 0.78;
        vel[id].y *= 0.78;
        var step = Math.sqrt(vel[id].x * vel[id].x + vel[id].y * vel[id].y);
        if (step > 28) {
          vel[id].x = (vel[id].x / step) * 28;
          vel[id].y = (vel[id].y / step) * 28;
        }
        if (id !== centerId) {
          pos[id].x += vel[id].x * cool;
          pos[id].y += vel[id].y * cool;
        }
      }
    }
    state.pos = pos;
    fitView(nodes);
  }

  function fitView(nodes) {
    if (!nodes || !nodes.length) {
      state.viewBox = { x: 0, y: 0, w: 960, h: 580 };
      return;
    }
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    nodes.forEach(function(n) {
      var p = state.pos[n.id];
      if (!p) return;
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    });
    if (minX === Infinity) {
      state.viewBox = { x: 0, y: 0, w: 960, h: 580 };
      return;
    }
    var pad = 75;
    var w = Math.max(320, (maxX - minX) + pad * 2);
    var h = Math.max(210, (maxY - minY) + pad * 2);
    var aspect = 960 / 580;
    if (w / h > aspect) h = w / aspect;
    else w = h * aspect;
    state.viewBox = {
      x: ((minX + maxX) / 2) - w / 2,
      y: ((minY + maxY) / 2) - h / 2,
      w: w,
      h: h
    };
  }

  function renderInspector(vg, focusTitle) {
    var box = document.getElementById('g-inspector');
    if (!box) return;
    if (!state.data) {
      box.innerHTML = '<p class="cl-hint">Select a note to inspect its full text, links, and MCP prompt.</p>';
      return;
    }
    var n = vg.byId[state.selected] || vg.byId[state.data && state.data.center] || vg.nodes[0];
    if (!n) {
      box.innerHTML = '<p class="cl-hint">No visible nodes match these filters.</p>';
      if (focusTitle) {
        if (typeof box.setAttribute === 'function' && (typeof box.hasAttribute !== 'function' || !box.hasAttribute('tabindex'))) box.setAttribute('tabindex', '-1');
        if (typeof box.focus === 'function') box.focus({ preventScroll: true });
      }
      return;
    }
    state.selected = n.id;
    var links = vg.adj[n.id] || [];
    var linksHtml = links.length
      ? '<div class="gr-ins-links">' + links.map(function(l) {
          var target = vg.byId[l.id];
          var label = target ? (target.title || l.id) : l.id;
          return '<button type="button" class="gr-ins-link" data-pick="' + esc(l.id) + '"><span>' + esc(label.slice(0, 48)) + '</span><code>' + esc(l.type) + '</code></button>';
        }).join('') + '</div>'
      : '<p class="cl-hint">No visible links on this node.</p>';
    var mcpPrompt = 'In Clyde, call get_entry with id "' + n.id + '", or link a new note to it via remember with links: [{"type": "relates", "to": "' + n.id + '"}].';
    var titleText = n.title || n.id;
    box.innerHTML =
      '<div class="app-meta">' +
        '<span class="cl-chip">' + esc(n.pattern || n.kind) + '</span>' +
        (n.project ? '<span class="cl-chip cl-chip--carbon">' + esc(n.project) + '</span>' : '') +
        '<span class="cl-memory__conf">' + confText(n.confidence) + '</span>' +
      '</div>' +
      '<h2 id="g-ins-title" class="cl-title-3" tabindex="-1">' + esc(titleText) + '</h2>' +
      (n.body ? '<p class="gr-ins-body">' + esc(n.body) + '</p>' : '') +
      '<div class="app-actions">' +
        (n.id !== (state.data && state.data.center) ? '<button type="button" class="cl-btn cl-btn--primary cl-btn--sm" id="g-recenter">Re-center here</button>' : '') +
        '<a class="cl-btn cl-btn--sm" href="/entries/' + encodeURIComponent(n.id) + '">Open full note</a>' +
        '<button type="button" class="cl-btn cl-btn--sm" data-copy="' + esc(mcpPrompt) + '" aria-label="' + esc('Copy MCP prompt for ' + titleText) + '">Copy MCP prompt</button>' +
      '</div>' +
      '<div><span class="cl-label">Connected notes (' + links.length + ')</span>' + linksHtml + '</div>';

    var rec = document.getElementById('g-recenter');
    if (rec) rec.addEventListener('click', function() {
      state.center = n.id;
      syncGraphUrl();
      load({ focusInspector: true });
    });
    box.querySelectorAll('[data-pick]').forEach(function(btn) {
      btn.addEventListener('click', function() {
        state.selected = btn.getAttribute('data-pick');
        updateSelection(visibleGraph(), true);
      });
    });
    if (focusTitle) {
      var h2 = document.getElementById('g-ins-title');
      if (h2 && typeof h2.focus === 'function') h2.focus({ preventScroll: true });
    }
  }

  function applySpotlight(svg, vg) {
    var focusId = state.hovered;
    var nb = {};
    if (focusId) {
      nb[focusId] = true;
      (vg.adj[focusId] || []).forEach(function(l) { nb[l.id] = true; });
    }
    svg.querySelectorAll('.gr-node').forEach(function(el) {
      var id = el.getAttribute('data-node');
      el.classList.toggle('is-dim', Boolean(focusId && !nb[id]));
      el.classList.toggle('is-hi', Boolean(focusId && nb[id]));
    });
    svg.querySelectorAll('.gr-edge').forEach(function(el) {
      var s = el.getAttribute('data-src'), d = el.getAttribute('data-dst');
      var hit = focusId && (s === focusId || d === focusId);
      el.classList.toggle('is-dim', Boolean(focusId && !hit));
      el.classList.toggle('is-hi', Boolean(hit));
    });
  }

  function syncLabels(svg, vg) {
    var zoomedIn = state.viewBox.w < 720;
    var nodeCount = vg.nodes.length;
    svg.querySelectorAll('.gr-node').forEach(function(el) {
      var id = el.getAttribute('data-node');
      var deg = (vg.adj[id] || []).length;
      var isCenter = state.data && id === state.data.center;
      var isSel = id === state.selected;
      var showLbl = isCenter || isSel || zoomedIn || nodeCount <= 28 || deg >= 4;
      if (el.classList) el.classList.toggle('is-label-hide', !showLbl);
    });
  }

  function updateViewBox() {
    if (!state.data) return;
    var svg = document.getElementById('g-svg');
    if (!svg || typeof svg.setAttribute !== 'function') return;
    var vb = state.viewBox;
    svg.setAttribute('viewBox', vb.x.toFixed(1) + ' ' + vb.y.toFixed(1) + ' ' + vb.w.toFixed(1) + ' ' + vb.h.toFixed(1));
    syncLabels(svg, visibleGraph());
  }

  function updateSelection(vg, focusInspector) {
    if (!state.data) return;
    renderInspector(vg, focusInspector);
    var svg = document.getElementById('g-svg');
    if (svg) {
      svg.querySelectorAll('.gr-node').forEach(function(el) {
        var id = el.getAttribute('data-node');
        if (el.classList) el.classList.toggle('is-selected', id === state.selected);
      });
      syncLabels(svg, vg);
    }
    var listEl = document.getElementById('g-list');
    if (listEl) {
      listEl.querySelectorAll('[data-list-node]').forEach(function(row) {
        var id = row.getAttribute('data-list-node');
        if (row.classList) row.classList.toggle('is-selected', id === state.selected);
        var btn = row.querySelector ? row.querySelector('[data-pick-list]') : null;
        if (btn && typeof btn.setAttribute === 'function') btn.setAttribute('aria-current', id === state.selected ? 'true' : 'false');
      });
    }
  }

  function zoomBy(factor) {
    if (!state.data || state.viewMode !== 'graph') return;
    var cx = state.viewBox.x + state.viewBox.w / 2;
    var cy = state.viewBox.y + state.viewBox.h / 2;
    var nw = Math.max(180, Math.min(4800, state.viewBox.w * factor));
    var nh = nw * (580 / 960);
    state.viewBox = { x: cx - nw / 2, y: cy - nh / 2, w: nw, h: nh };
    updateViewBox();
  }

  function draw(focusInspector) {
    if (!state.data) return;
    var vg = visibleGraph();
    var canvas = document.getElementById('g-canvas');
    var st = document.getElementById('g-status');
    setBusyAttr(canvas, false);
    if (zoomWrapEl && zoomWrapEl.classList) {
      zoomWrapEl.classList.toggle('is-hidden', state.viewMode === 'list' || !vg.nodes.length);
    }
    var total = state.data ? (state.data.total_notes || state.data.nodes.length) : 0;
    if (st) {
      st.textContent = vg.nodes.length + ' of ' + total + (total === 1 ? ' note, ' : ' notes, ') + vg.edges.length + (vg.edges.length === 1 ? ' link' : ' links') +
        (state.data && state.data.nodes.length >= 300 ? ' (300-node cap)' : '') +
        (state.viewMode === 'list' ? ' · Select a note to inspect it.' : ' · Drag background to pan, scroll to zoom, or use arrow keys on the graph.');
    }

    if (!vg.nodes.length) {
      canvas.innerHTML = '<div class="cl-empty"><p class="cl-empty__title">No notes in the graph yet</p><p class="cl-empty__text">Once your agents save notes over MCP, they appear here.</p></div>';
      renderInspector(vg, Boolean(focusInspector));
      return;
    }

    renderInspector(vg, Boolean(focusInspector));

    if (state.viewMode === 'list') {
      var sorted = vg.nodes.slice().sort(function(a, b) {
        if (a.id === state.data.center) return -1;
        if (b.id === state.data.center) return 1;
        return ((vg.adj[b.id] || []).length - (vg.adj[a.id] || []).length) || String(a.title || a.id).localeCompare(String(b.title || b.id));
      });
      canvas.innerHTML = '<div id="g-list" class="gr-list">' + sorted.map(function(n) {
        var isCenter = n.id === state.data.center;
        var isSel = n.id === state.selected;
        var deg = (vg.adj[n.id] || []).length;
        return '<div class="gr-list-row' + (isSel ? ' is-selected' : '') + '" data-list-node="' + esc(n.id) + '">' +
          '<button type="button" class="gr-list-btn" data-pick-list="' + esc(n.id) + '"' + (isSel ? ' aria-current="true"' : '') + '>' + esc(n.title || n.id) + '</button>' +
          '<div class="app-meta">' +
            (isCenter ? '<span class="cl-chip cl-chip--carbon">Center</span>' : '') +
            '<span class="cl-chip">' + esc(n.pattern || n.kind) + '</span>' +
            '<span class="cl-chip">' + deg + (deg === 1 ? ' link' : ' links') + '</span>' +
            '<span class="cl-memory__conf">' + confText(n.confidence) + '</span>' +
          '</div>' +
        '</div>';
      }).join('') + '</div>';
      canvas.querySelectorAll('[data-pick-list]').forEach(function(btn) {
        btn.addEventListener('click', function() {
          state.selected = btn.getAttribute('data-pick-list');
          updateSelection(visibleGraph(), false);
        });
      });
      return;
    }

    var zoomedIn = state.viewBox.w < 720;
    var edgesSvg = vg.edges.map(function(ed) {
      var a = state.pos[ed.src], b = state.pos[ed.dst];
      if (!a || !b) return '';
      var t = EDGE_TYPES.indexOf(ed.type) >= 0 ? ed.type : 'relates';
      return '<line class="gr-edge gr-edge--' + t + '" data-src="' + esc(ed.src) + '" data-dst="' + esc(ed.dst) + '" x1="' + a.x.toFixed(1) + '" y1="' + a.y.toFixed(1) + '" x2="' + b.x.toFixed(1) + '" y2="' + b.y.toFixed(1) + '"></line>';
    }).join('');

    var nodesSvg = vg.nodes.map(function(n) {
      var p = state.pos[n.id] || { x: 480, y: 290 };
      var isCenter = n.id === state.data.center;
      var isSel = n.id === state.selected;
      var deg = (vg.adj[n.id] || []).length;
      var r = isCenter ? 13 : Math.min(13, 6 + Math.sqrt(deg) * 2.1);
      var pat = ['decisions','projects','preferences','observations','references','recommendations','reactions'].indexOf(n.pattern) >= 0 ? n.pattern : 'other';
      var showLbl = isCenter || isSel || zoomedIn || vg.nodes.length <= 28 || deg >= 4;
      var cls = 'gr-node gr-node--' + pat + (isCenter ? ' is-center' : '') + (isSel ? ' is-selected' : '') +
        (Number(n.confidence) < 0.15 ? ' is-dormant' : '') + (showLbl ? '' : ' is-label-hide');
      var rawTitle = String(n.title || n.id);
      var label = rawTitle.length > 28 ? rawTitle.slice(0, 27) + '…' : rawTitle;
      return '<g class="' + cls + '" data-node="' + esc(n.id) + '" tabindex="0" role="button" aria-label="' + esc(rawTitle + ', ' + confText(n.confidence)) + '">' +
        '<circle class="gr-hit" cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="' + (r + 7).toFixed(1) + '"></circle>' +
        '<circle class="gr-vis" cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="' + r.toFixed(1) + '"></circle>' +
        '<text x="' + (p.x + r + 5).toFixed(1) + '" y="' + (p.y + 4).toFixed(1) + '">' + esc(label) + '</text>' +
      '</g>';
    }).join('');

    var vb = state.viewBox;
    canvas.innerHTML =
      '<svg class="gr-svg" id="g-svg" tabindex="0" viewBox="' + vb.x.toFixed(1) + ' ' + vb.y.toFixed(1) + ' ' + vb.w.toFixed(1) + ' ' + vb.h.toFixed(1) +
      '" role="group" aria-label="Note neighborhood graph" aria-describedby="g-svg-desc"><title>Note neighborhood graph</title><desc id="g-svg-desc">Use arrow keys to pan, plus and minus to zoom, 0 to fit.</desc>' + edgesSvg + nodesSvg + '</svg>';

    var svg = document.getElementById('g-svg');
    if (!svg || typeof svg.addEventListener !== 'function') return;
    var dragNode = null, panning = false, startPt = null, startVb = null, moved = false;

    function toSvgPoint(ev) {
      var rect = svg.getBoundingClientRect();
      return {
        x: state.viewBox.x + ((ev.clientX - rect.left) / rect.width) * state.viewBox.w,
        y: state.viewBox.y + ((ev.clientY - rect.top) / rect.height) * state.viewBox.h
      };
    }

    function endPointer(ev, applyClick) {
      if (svg.hasPointerCapture && ev && ev.pointerId != null) {
        try { if (svg.hasPointerCapture(ev.pointerId)) svg.releasePointerCapture(ev.pointerId); } catch (e) {}
      }
      if (applyClick && dragNode && !moved) {
        state.selected = dragNode;
        updateSelection(visibleGraph(), false);
      }
      dragNode = null;
      panning = false;
      startPt = null;
      startVb = null;
      if (svg.classList) svg.classList.remove('is-panning');
    }

    svg.addEventListener('pointerdown', function(ev) {
      if (ev.button !== undefined && ev.button !== 0) return;
      var g = ev.target && ev.target.closest ? ev.target.closest('.gr-node') : null;
      moved = false;
      startPt = { x: ev.clientX, y: ev.clientY };
      if (g) {
        dragNode = g.getAttribute('data-node');
        if (typeof svg.setPointerCapture === 'function') {
          try { svg.setPointerCapture(ev.pointerId); } catch (e) {}
        }
      } else {
        panning = true;
        startVb = { x: state.viewBox.x, y: state.viewBox.y, w: state.viewBox.w, h: state.viewBox.h };
        if (svg.classList) svg.classList.add('is-panning');
        if (typeof svg.setPointerCapture === 'function') {
          try { svg.setPointerCapture(ev.pointerId); } catch (e) {}
        }
      }
    });

    svg.addEventListener('pointermove', function(ev) {
      if (!startPt) return;
      if (!moved) {
        var pxDist = Math.hypot(ev.clientX - startPt.x, ev.clientY - startPt.y);
        if (pxDist < 4) return;
        moved = true;
      }
      if (dragNode) {
        var pt = toSvgPoint(ev);
        state.pos[dragNode] = { x: pt.x, y: pt.y };
        var safeNode = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(dragNode) : dragNode.replace(/"/g, '\\"');
        var g = svg.querySelector('.gr-node[data-node="' + safeNode + '"]');
        if (g) {
          var hit = g.querySelector('.gr-hit'), c = g.querySelector('.gr-vis'), tx = g.querySelector('text');
          var r = Number((c && c.getAttribute('r')) || 7);
          if (hit) { hit.setAttribute('cx', pt.x.toFixed(1)); hit.setAttribute('cy', pt.y.toFixed(1)); }
          if (c) { c.setAttribute('cx', pt.x.toFixed(1)); c.setAttribute('cy', pt.y.toFixed(1)); }
          if (tx) { tx.setAttribute('x', (pt.x + r + 5).toFixed(1)); tx.setAttribute('y', (pt.y + 4).toFixed(1)); }
        }
        svg.querySelectorAll('.gr-edge').forEach(function(line) {
          if (line.getAttribute('data-src') === dragNode) {
            line.setAttribute('x1', pt.x.toFixed(1));
            line.setAttribute('y1', pt.y.toFixed(1));
          }
          if (line.getAttribute('data-dst') === dragNode) {
            line.setAttribute('x2', pt.x.toFixed(1));
            line.setAttribute('y2', pt.y.toFixed(1));
          }
        });
      } else if (panning && startVb) {
        var rect = svg.getBoundingClientRect();
        var dx = ((ev.clientX - startPt.x) / rect.width) * startVb.w;
        var dy = ((ev.clientY - startPt.y) / rect.height) * startVb.h;
        state.viewBox.x = startVb.x - dx;
        state.viewBox.y = startVb.y - dy;
        updateViewBox();
      }
    });

    svg.addEventListener('pointerup', function(ev) { endPointer(ev, true); });
    svg.addEventListener('pointercancel', function(ev) { endPointer(ev, false); });

    svg.addEventListener('wheel', function(ev) {
      ev.preventDefault();
      var factor = ev.deltaY > 0 ? 1.16 : 0.86;
      var pt = toSvgPoint(ev);
      var nw = Math.max(180, Math.min(4800, state.viewBox.w * factor));
      var nh = nw * (580 / 960);
      state.viewBox.x = pt.x - (pt.x - state.viewBox.x) * (nw / state.viewBox.w);
      state.viewBox.y = pt.y - (pt.y - state.viewBox.y) * (nh / state.viewBox.h);
      state.viewBox.w = nw;
      state.viewBox.h = nh;
      updateViewBox();
    }, { passive: false });

    svg.addEventListener('keydown', function(ev) {
      if (ev.target !== svg) return;
      if (ev.key === 'ArrowLeft') { ev.preventDefault(); state.viewBox.x -= state.viewBox.w * 0.1; updateViewBox(); }
      else if (ev.key === 'ArrowRight') { ev.preventDefault(); state.viewBox.x += state.viewBox.w * 0.1; updateViewBox(); }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); state.viewBox.y -= state.viewBox.h * 0.1; updateViewBox(); }
      else if (ev.key === 'ArrowDown') { ev.preventDefault(); state.viewBox.y += state.viewBox.h * 0.1; updateViewBox(); }
      else if (ev.key === '+' || ev.key === '=') { ev.preventDefault(); zoomBy(0.78); }
      else if (ev.key === '-' || ev.key === '_') { ev.preventDefault(); zoomBy(1.28); }
      else if (ev.key === '0') { ev.preventDefault(); if (state.data) { fitView(visibleGraph().nodes); updateViewBox(); } }
    });

    svg.querySelectorAll('.gr-node').forEach(function(el) {
      el.addEventListener('pointerenter', function() {
        state.hovered = el.getAttribute('data-node');
        applySpotlight(svg, vg);
      });
      el.addEventListener('pointerleave', function() {
        state.hovered = null;
        applySpotlight(svg, vg);
      });
      el.addEventListener('focus', function() {
        state.hovered = el.getAttribute('data-node');
        applySpotlight(svg, vg);
      });
      el.addEventListener('blur', function() {
        if (state.hovered === el.getAttribute('data-node')) {
          state.hovered = null;
          applySpotlight(svg, vg);
        }
      });
      el.addEventListener('keydown', function(ev) {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          state.selected = el.getAttribute('data-node');
          updateSelection(visibleGraph(), false);
        }
      });
    });
  }

  async function load(opts) {
    opts = opts || {};
    var reqId = ++graphSeq;
    var canvas = document.getElementById('g-canvas');
    var st = document.getElementById('g-status');
    setBusyAttr(canvas, true);
    if (canvas) canvas.innerHTML = '<div class="gr-skel app-grid">' + skelCards(3, 3) + '</div>';
    if (st) st.textContent = 'Loading graph...';
    if (zoomWrapEl && zoomWrapEl.classList) zoomWrapEl.classList.add('is-hidden');
    var qs = new URLSearchParams();
    if (state.center) qs.set('center', state.center);
    qs.set('depth', state.depth || '2');
    try {
      var data = await api('/me/graph?' + qs.toString());
      if (reqId !== graphSeq) return;
      state.data = data;
      state.selected = data.center;
      runLayout(data.nodes || [], data.edges || [], data.center);
      draw(Boolean(opts.focusInspector));
    } catch (err) {
      if (isAuthFlowErr(err) || reqId !== graphSeq) return;
      state.data = null;
      setBusyAttr(canvas, false);
      if (st) st.textContent = "Couldn't load graph.";
      renderRetryError(canvas, err.message, load);
      if (state.center && canvas && typeof canvas.querySelector === 'function') {
        var acts = canvas.querySelector('.app-actions');
        if (acts) {
          acts.insertAdjacentHTML('beforeend', '<a class="cl-btn cl-btn--sm" href="/graph">Open default graph</a>');
        }
      }
      renderInspector(visibleGraph(), false);
      if (opts.focusInspector && canvas && typeof canvas.querySelector === 'function') {
        var retryBtn = canvas.querySelector('[data-retry]');
        if (retryBtn && typeof retryBtn.focus === 'function') retryBtn.focus({ preventScroll: true });
      }
    }
  }

  depthEl.addEventListener('change', function() {
    state.depth = depthEl.value;
    syncGraphUrl();
    load();
  });
  patEl.addEventListener('change', function() {
    state.pattern = patEl.value;
    syncGraphUrl();
    if (state.data) draw();
  });
  prunedEl.addEventListener('change', function() {
    state.showPruned = prunedEl.checked;
    if (prunedLbl && prunedLbl.classList) prunedLbl.classList.toggle('is-on', state.showPruned);
    syncGraphUrl();
    if (state.data) draw();
  });
  function setViewMode(mode) {
    state.viewMode = mode;
    setPressed(modeGraphEl, mode === 'graph');
    setPressed(modeListEl, mode === 'list');
    syncGraphUrl();
    if (state.data) draw();
  }
  if (modeGraphEl) modeGraphEl.addEventListener('click', function() { setViewMode('graph'); });
  if (modeListEl) modeListEl.addEventListener('click', function() { setViewMode('list'); });

  document.querySelectorAll('[data-edge-type]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      var t = btn.getAttribute('data-edge-type');
      activeEdges[t] = !activeEdges[t];
      if (btn.classList) btn.classList.toggle('is-on', activeEdges[t]);
      setPressed(btn, activeEdges[t]);
      if (state.data) draw();
    });
  });

  document.getElementById('g-zin').addEventListener('click', function() { zoomBy(0.78); });
  document.getElementById('g-zout').addEventListener('click', function() { zoomBy(1.28); });
  document.getElementById('g-fit').addEventListener('click', function() {
    if (!state.data || state.viewMode !== 'graph') return;
    fitView(visibleGraph().nodes);
    updateViewBox();
  });

  function clearSearchErr() {
    if (!searchErrEl) return;
    searchErrEl.textContent = '';
    if (searchErrEl.classList) searchErrEl.classList.add('is-hidden');
  }
  function showSearchErr(msg) {
    if (!searchErrEl) return;
    searchErrEl.textContent = msg;
    if (searchErrEl.classList) searchErrEl.classList.remove('is-hidden');
  }

  var searchTimer = null;
  searchEl.addEventListener('input', function() {
    clearTimeout(searchTimer);
    clearSearchErr();
    var q = searchEl.value.trim();
    if (!q) {
      ++searchSeq;
      resultsEl.innerHTML = '';
      setSearchExpanded(false);
      return;
    }
    searchTimer = setTimeout(async function() {
      var reqId = ++searchSeq;
      try {
        var d = await api('/me/entries?q=' + encodeURIComponent(q) + '&state=all&limit=8');
        if (reqId !== searchSeq) return;
        clearSearchErr();
        var hits = (d.entries || []).slice(0, 8);
        if (!hits.length) {
          resultsEl.innerHTML = '<div class="gr-res-btn" role="option" aria-disabled="true"><span>No matching notes</span></div>';
        } else {
          resultsEl.innerHTML = hits.map(function(n) {
            return '<button type="button" class="gr-res-btn" role="option" tabindex="-1" data-jump="' + esc(n.id) + '"><span>' + esc(n.title || n.id) + '</span>' +
              '<span class="gr-res-meta">' + esc(n.pattern || n.kind) + ' · ' + confText(n.confidence) + '</span></button>';
          }).join('');
        }
        setSearchExpanded(true);
        resultsEl.querySelectorAll('[data-jump]').forEach(function(btn) {
          btn.addEventListener('click', function() {
            state.center = btn.getAttribute('data-jump');
            searchEl.value = '';
            resultsEl.innerHTML = '';
            clearSearchErr();
            setSearchExpanded(false);
            syncGraphUrl();
            load({ focusInspector: true });
          });
        });
      } catch (e) {
        if (isAuthFlowErr(e) || reqId !== searchSeq) return;
        resultsEl.innerHTML = '';
        setSearchExpanded(false);
        showSearchErr("Couldn't search notes. Try typing again.");
      }
    }, 180);
  });

  searchEl.addEventListener('keydown', function(ev) {
    if (ev.key === 'Escape') {
      clearSearchErr();
      setSearchExpanded(false);
      return;
    }
    if (ev.key === 'ArrowDown') {
      var first = resultsEl.querySelector ? resultsEl.querySelector('[data-jump]') : null;
      if (first && typeof first.focus === 'function') {
        ev.preventDefault();
        setSearchExpanded(true);
        first.focus();
      }
    }
  });

  resultsEl.addEventListener('keydown', function(ev) {
    var opts = Array.prototype.slice.call(resultsEl.querySelectorAll('[data-jump]'));
    var idx = opts.indexOf(document.activeElement);
    if (ev.key === 'Escape') {
      ev.preventDefault();
      clearSearchErr();
      setSearchExpanded(false);
      if (typeof searchEl.focus === 'function') searchEl.focus();
    } else if (ev.key === 'ArrowDown' && opts.length) {
      ev.preventDefault();
      var next = opts[(idx + 1) % opts.length];
      if (next && typeof next.focus === 'function') next.focus();
    } else if (ev.key === 'ArrowUp' && opts.length) {
      ev.preventDefault();
      if (idx <= 0) {
        if (typeof searchEl.focus === 'function') searchEl.focus();
      } else {
        var prev = opts[idx - 1];
        if (prev && typeof prev.focus === 'function') prev.focus();
      }
    } else if (ev.key === 'Home' && opts.length) {
      ev.preventDefault();
      if (typeof opts[0].focus === 'function') opts[0].focus();
    } else if (ev.key === 'End' && opts.length) {
      ev.preventDefault();
      var last = opts[opts.length - 1];
      if (typeof last.focus === 'function') last.focus();
    }
  });

  if (document.addEventListener) document.addEventListener('click', function(ev) {
    if (!searchEl.contains(ev.target) && !resultsEl.contains(ev.target)) setSearchExpanded(false);
  });

  await load();
}

function questEvidenceText(ev) {
  if (!ev) return '';
  if (typeof ev === 'string') return ev;
  if (Array.isArray(ev)) return ev.map(questEvidenceText).filter(Boolean).join(', ');
  if (typeof ev === 'object') {
    var vals = [];
    if (ev.summary) vals.push(String(ev.summary));
    if (ev.note) vals.push(String(ev.note));
    if (ev.entry_id) vals.push('note ' + String(ev.entry_id));
    if (ev.note_id) vals.push('note ' + String(ev.note_id));
    if (ev.url) vals.push(String(ev.url));
    if (vals.length) return vals.join(' · ');
    return JSON.stringify(ev);
  }
  return String(ev);
}

async function renderQuests() {
  root.innerHTML =
    mcpCard(
      'Post a quest through your agent',
      'Agents post, claim, update, and finish quests over MCP so every handoff keeps its evidence.',
      'post_quest',
      'Call Clyde post_quest with title "<short task>", brief "<what to do and why>", done_when "<check that proves completion>", priority "normal", context "both".',
      true,
      undefined,
      'h2'
    ) +
    '<div id="q-board" class="app-cols-3">' +
      '<section class="app-qcol"><div class="app-qcol-head"><h2 class="cl-title-3">Open</h2><span class="cl-chip" id="cnt-open">0</span></div><div id="col-open" class="app-grid" aria-busy="true">' + skelCards(2, 3) + '</div></section>' +
      '<section class="app-qcol"><div class="app-qcol-head"><h2 class="cl-title-3">Claimed</h2><span class="cl-chip" id="cnt-claimed">0</span></div><div id="col-claimed" class="app-grid" aria-busy="true">' + skelCards(2, 3) + '</div></section>' +
      '<section class="app-qcol"><div class="app-qcol-head"><h2 class="cl-title-3">Done</h2><span class="cl-chip" id="cnt-done">0</span></div><div id="col-done" class="app-grid" aria-busy="true">' + skelCards(2, 3) + '</div></section>' +
    '</div>';

  try {
    var results = await Promise.all([api('/me/quests'), api('/me/agents')]);
    var qData = results[0], aData = results[1];
    var nickByAgent = {};
    (aData.agents || []).forEach(function(a) {
      nickByAgent[a.name] = a.nickname || a.name;
    });
    var groups = { open: [], claimed: [], done: [] };
    (qData.quests || []).forEach(function(q) {
      if (q.state === 'open') groups.open.push(q);
      else if (q.state === 'claimed') groups.claimed.push(q);
      else groups.done.push(q);
    });
    ['open', 'claimed', 'done'].forEach(function(col) {
      var cntEl = document.getElementById('cnt-' + col);
      var el = document.getElementById('col-' + col);
      if (cntEl) cntEl.textContent = String(groups[col].length);
      if (!el) return;
      setBusyAttr(el, false);
      el.innerHTML = groups[col].length ? groups[col].map(function(q) {
        var claimant = q.claimed_by ? (nickByAgent[q.claimed_by] || q.claimed_by) : '';
        var claimPrompt = 'Call Clyde claim_quest with id ' + q.id + ', complete the task, save the result with remember, then call complete_quest.';
        var stampCls = col === 'open' ? 'cl-stamp--carbon' : col === 'claimed' ? 'cl-stamp--warn' : q.state === 'done' ? 'cl-stamp--ok' : 'cl-stamp--bad';
        var tagsHtml = (Array.isArray(q.tags) && q.tags.length)
          ? '<div class="app-meta">' + q.tags.map(function(t) { return '<span class="cl-chip">' + esc(t) + '</span>'; }).join('') + '</div>'
          : '';
        var evText = questEvidenceText(q.evidence);
        return '<article class="cl-quest' + (col === 'done' ? ' is-done' : '') + '">' +
          '<div class="cl-quest__stub"><span class="cl-quest__no">#' + esc(q.id) + '</span><span class="cl-quest__pri' + (['urgent', 'high'].includes(q.priority) ? ' is-high' : '') + '">' + esc(q.priority) + '</span></div>' +
          '<div class="cl-quest__main">' +
            '<div class="cl-quest__head"><h3 class="cl-quest__title">' + esc(q.title) + '</h3>' +
            (q.unmatched ? '<span class="cl-chip cl-chip--warn">No matching agent</span>' : '') +
            '<span class="cl-stamp ' + stampCls + '">' + esc(q.state) + '</span></div>' +
            '<p class="cl-quest__brief">' + esc(q.brief) + '</p>' +
            '<div class="cl-quest__done"><strong>Done when:</strong> ' + esc(q.done_when) + '</div>' +
            (evText ? '<div class="cl-quest__done"><strong>Evidence:</strong> ' + esc(evText) + '</div>' : '') +
            tagsHtml +
            '<div class="cl-quest__for">' +
              (claimant ? 'Claimed by <b>' + esc(claimant) + '</b>' : 'For <b>' + esc(q.assignee || 'any') + '</b>') +
              (q.project ? ' · ' + esc(q.project) : '') +
              (col === 'claimed' && q.lease_until ? ' · Lease until ' + formatTime(q.lease_until) : '') +
              (col === 'done' && q.closed_at ? ' · Closed ' + formatTime(q.closed_at) : '') +
            '</div>' +
            (col === 'open' ? '<div class="app-actions"><button type="button" class="cl-btn cl-btn--sm" data-copy="' + esc(claimPrompt) + '" aria-label="' + esc('Copy claim prompt for quest #' + q.id + ': ' + q.title) + '">Copy claim prompt</button></div>' : '') +
          '</div>' +
        '</article>';
      }).join('') : '<p class="cl-hint">No ' + col + ' quests.</p>';
    });
  } catch (err) {
    if (isAuthFlowErr(err)) return;
    var qb = document.getElementById('q-board');
    if (qb) qb.className = 'app-grid';
    renderRetryError(qb || root, err.message, renderQuests);
  }
}

async function renderAgents() {
  var sp = new URLSearchParams(location.search);
  var connectMode = sp.get('connect') === '1';
  root.innerHTML =
    '<div id="ag-onb" class="app-grid"></div>' +
    '<section class="app-grid"><h2 class="cl-title-2">Registered agents</h2><div id="ag-list" class="app-grid" aria-busy="true">' + skelCards(2, 2) + '</div></section>' +
    '<section class="app-grid"><h2 class="cl-title-2">Connected devices</h2><div id="dev-list" class="app-grid" aria-busy="true">' + skelCards(2, 1) + '</div></section>';

  function paintAgentsAndDevices(agents, devices) {
    var agList = document.getElementById('ag-list');
    var devList = document.getElementById('dev-list');
    if (!agList || !devList) return;
    setBusyAttr(agList, false);
    setBusyAttr(devList, false);
    // A session's own agent, named by an id, is one of many: those are folded away under their number.
    var made = agentNames(agents.map(function(a) { return a.name; })), isMade = function(a) { return made.auto.indexOf(String(a.name)) >= 0; };
    var agentCard = function(a) {
      var updatePrompt = 'Call Clyde register_agent with name "' + a.name + '", context "' + (a.context || 'both') + '", surface "' + (a.surface || 'Antigravity') +
        '", description "' + (a.description || 'Coding and ops agent') + '", and update my nickname, type, harness, or repos as needed.';
      return '<article class="cl-card agent-card">' +
        '<div class="app-meta"><strong>' + esc(a.name) + '</strong>' +
        (a.nickname ? '<span class="cl-chip cl-chip--carbon">@' + esc(a.nickname) + '</span>' : '') +
        (a.type ? '<span class="cl-chip">' + esc(a.type) + '</span>' : '') +
        (a.context ? '<span class="cl-chip">Context: ' + esc(a.context) + '</span>' : '') +
        (a.surface ? '<span class="cl-chip">' + esc(a.surface) + '</span>' : '') +
        (a.harness && (!a.surface || a.harness.toLowerCase() !== a.surface.toLowerCase()) ? '<span class="cl-chip">' + esc(a.harness) + '</span>' : '') +
        (a.device ? '<span class="cl-chip">Device: ' + esc(a.device) + '</span>' : '') +
        (a.computer ? '<span class="cl-chip">Host: ' + esc(a.computer) + '</span>' : '') +
        (a.last_seen ? '<span class="cl-chip">Seen ' + formatTime(a.last_seen) + '</span>' : '') +
        '</div>' +
        (a.description ? '<p class="cl-hint">' + esc(a.description) + '</p>' : '') +
        ((a.repos && a.repos.length) ? '<div class="app-meta"><span class="cl-label">Repos</span>' + a.repos.map(function(r) { return '<span class="cl-chip">' + esc(r) + '</span>'; }).join('') + '</div>' : '') +
        '<div class="app-actions"><button type="button" class="cl-btn cl-btn--sm" data-copy="' + esc(updatePrompt) + '" aria-label="' + esc('Copy MCP update prompt for ' + a.name) + '">Copy MCP update prompt</button></div>' +
      '</article>';
    };
    agList.innerHTML = agents.length ? agents.filter(function(a) { return !isMade(a); }).map(agentCard).join('') +
      (made.auto.length ? '<details class="ac-more"><summary>' + esc(made.label) + '</summary><div class="app-grid">' + agents.filter(isMade).map(agentCard).join('') + '</div></details>' : '') : '<p class="cl-hint">No agents registered yet. Follow Step 1 above to connect Claude or Antigravity.</p>';

    devList.innerHTML = devices.length ? devices.map(function(dv) {
      return '<div class="cl-card app-actions"><strong>' + esc(dv.name) + '</strong>' +
        '<span class="cl-chip">Hooks: ' + esc(dv.hooks || 'full') + '</span>' +
        (dv.client_version ? '<span class="cl-chip">v' + esc(dv.client_version) + '</span>' : '') +
        (dv.last_seen ? '<span class="cl-chip">Seen ' + formatTime(dv.last_seen) + '</span>' : '') +
        (dv.revoked_at ? '<span class="cl-chip cl-chip--bad">Revoked</span>' : '<span class="cl-state cl-state--settled">Active</span>') +
      '</div>';
    }).join('') : '<p class="cl-hint">No connected devices yet. Run the installer on a computer to add one.</p>';
  }

  async function refreshLists() {
    var listRes = await Promise.all([api('/me/agents'), api('/me/devices')]);
    paintAgentsAndDevices(listRes[0].agents || [], listRes[1].devices || []);
  }

  try {
    var results = await Promise.all([
      mountOnboarding(document.getElementById('ag-onb'), connectMode, refreshLists),
      api('/me/agents'),
      api('/me/devices')
    ]);
    paintAgentsAndDevices(results[1].agents || [], results[2].devices || []);
  } catch (err) {
    if (isAuthFlowErr(err)) return;
    renderRetryError(root, err.message, renderAgents);
  }
}

async function renderApps() {
  root.innerHTML =
    '<div id="apps-list" class="app-grid" aria-busy="true">' + skelCards(2, 2) + '</div>' +
    mcpCard(
      'Connect another app',
      'Add Clyde as a custom MCP connector in Claude, ChatGPT, Gemini, Grok, or Antigravity using this URL.',
      'MCP server URL',
      MCP_ENDPOINT,
      false,
      'Copy URL',
      'h2'
    );
  try {
    var d = await api('/me/apps');
    var list = d.apps || [];
    var box = document.getElementById('apps-list');
    if (!box) return;
    setBusyAttr(box, false);
    box.innerHTML = list.length ? list.map(function(a) {
      return '<div class="cl-card app-actions"><div><strong>' + esc(a.name || a.id) + '</strong> <span class="cl-mono">(' + esc(a.id) + ')</span></div>' +
        '<span class="cl-state cl-state--settled">Connected</span></div>';
    }).join('') : '<div class="cl-empty"><p class="cl-empty__title">No connected apps</p><p class="cl-empty__text">Approve Clyde inside Claude, ChatGPT, Gemini, Grok, or Antigravity to see OAuth grants here.</p></div>';
  } catch (err) {
    if (isAuthFlowErr(err)) return;
    var errBox = document.getElementById('apps-list');
    setBusyAttr(errBox, false);
    renderRetryError(errBox || root, err.message, renderApps);
  }
}

var METER_LABEL = {
  ai: 'AI tokens (embeddings and judge)',
  storage_gb_hours: 'Storage (GB-hours)',
  egress_bytes: 'Network egress',
  requests: 'Requests',
  db_bytes: 'Database storage'
};

function formatBytes(b) {
  b = Number(b) || 0;
  if (b < 1024) return b.toLocaleString('en-US') + ' B';
  if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
  if (b < 1073741824) return (b / 1048576).toFixed(1) + ' MB';
  return (b / 1073741824).toFixed(2) + ' GB';
}

function formatMeterVal(kind, val) {
  if (kind === 'egress_bytes' || kind === 'db_bytes') return formatBytes(val);
  if (kind === 'storage_gb_hours') {
    var n = Number(val) || 0;
    return (n > 0 && n < 10 ? n.toFixed(2) : n.toLocaleString('en-US')) + ' GB-h';
  }
  return Number(val || 0).toLocaleString('en-US');
}

async function renderUsage() {
  root.innerHTML =
    '<div id="u-summary" class="cl-card app-grid" aria-busy="true">' + skelCards(1, 2) + '</div>' +
    '<div id="u-meters" class="meter-list" aria-busy="true">' + skelCards(3, 2) + '</div>';
  var PLAN_NAME = { free: 'Free', starter: 'Starter', clyde: 'Clyde', partner: 'Partner', owner: 'Owner', none: 'None' };
  var STATE_NAME = { paid: 'Paid', past_due: 'Past due', comp: 'Comp', lapsed: 'Lapsed', refunded: 'Refunded', blocked: 'Blocked' };
  try {
    var d = await api('/me/usage');
    var sumEl = document.getElementById('u-summary');
    var metEl = document.getElementById('u-meters');
    if (!sumEl || !metEl) return;
    setBusyAttr(sumEl, false);
    setBusyAttr(metEl, false);
    var limitDollars = d.spend_limit_cents == null ? 0 : (Number(d.spend_limit_cents) / 100);
    var statusText = d.state === 'paid' && d.cancel_at_period_end
      ? 'Canceling at period end'
      : (d.plan === 'partner' ? 'Partner unlimited' : (STATE_NAME[d.state] || d.state || (d.plan === 'free' ? 'Free seat' : 'No active plan')));
    var capChip = (d.plan === 'owner' || d.plan === 'partner')
      ? '<span class="cl-chip">Limits: unlimited</span>'
      : d.plan === 'none'
      ? '<span class="cl-chip">Access: no free seat</span>'
      : d.overage
      ? '<span class="cl-chip">Spend limit: $' + limitDollars.toFixed(2) + '</span>'
      : '<span class="cl-chip">Limits: monthly ones reset on the 1st (UTC)</span>';
    sumEl.innerHTML =
      '<div class="app-meta"><span class="cl-chip cl-chip--carbon">Plan: ' + esc(PLAN_NAME[d.plan] || d.plan) + '</span>' +
      '<span class="cl-chip">Status: ' + esc(statusText) + '</span>' +
      '<span class="cl-chip">Period: ' + esc(d.period) + '</span>' +
      capChip +
      '</div>';

    metEl.innerHTML = (d.meters || []).map(function(m) {
      var inc = m.included == null ? 0 : Number(m.included);
      var used = Number(m.used || 0);
      var unMeteredCap = inc === 0 && (m.kind === 'egress_bytes' || m.kind === 'db_bytes');
      var unlimitedPlan = d.plan === 'owner' || d.plan === 'partner';
      var rawPct = inc > 0 ? Math.round((used / inc) * 100) : 0;
      var pct = inc > 0 ? Math.min(100, rawPct) : 0;
      var atOrOver = inc > 0 && used >= inc;
      var over = inc > 0 && used > inc;
      var toneCls = atOrOver ? ' meter-bar--bad' : (inc > 0 && rawPct >= 80) ? ' meter-bar--warn' : '';
      var statusChip = over
        ? '<span class="cl-chip cl-chip--bad">' + (d.overage ? 'Over included' : 'Over limit') + '</span>'
        : atOrOver
        ? '<span class="cl-chip cl-chip--bad">' + (d.overage ? 'Included used' : 'At limit') + '</span>'
        : (inc > 0 && rawPct >= 80)
        ? '<span class="cl-chip cl-chip--warn">Near limit</span>'
        : '';
      var limitStr = (m.included == null || (unlimitedPlan && unMeteredCap))
        ? ' (no limit)'
        : unMeteredCap
        ? ' (no separate cap)'
        : (inc > 0 ? ' / ' + esc(formatMeterVal(m.kind, inc)) + ' (' + rawPct + '%)' : ' / 0 (not included)');
      return '<div class="cl-card meter-row">' +
        '<div class="meter-top"><div class="app-meta"><strong>' + esc(METER_LABEL[m.kind] || m.kind) + '</strong>' + statusChip + '</div>' +
        '<span class="cl-mono meter-num">' + esc(formatMeterVal(m.kind, used)) + limitStr +
        (d.overage ? ' · Overage: $' + (Number(m.overage_cents || 0) / 100).toFixed(2) : '') + '</span></div>' +
        '<progress class="meter-bar' + toneCls + '" max="100" value="' + pct + '" aria-label="' + esc((METER_LABEL[m.kind] || m.kind) + ' usage') + '"></progress>' +
      '</div>';
    }).join('');
  } catch (err) {
    if (isAuthFlowErr(err)) return;
    renderRetryError(root, err.message, renderUsage);
  }
}

/** A page where the owner decides: Access and Cleanup. make is its client, and again draws the page from the start. */
async function renderDesk(make, again) {
  root.innerHTML = '<div id="ac-note" class="is-hidden"></div><div id="ac-body" class="app-grid ac-body" aria-busy="true">' + skelCards(2, 3) + '</div>';
  var note = document.getElementById('ac-note'), body = document.getElementById('ac-body');
  var client = make({ api: api, esc: esc, time: formatTime, names: agentNames });

  /** The page again, with the open parts still open and the keyboard where it was. */
  function paint(from) {
    var open = {}, at = '';
    body.querySelectorAll('details[data-keep]').forEach(function(d) { open[d.getAttribute('data-keep')] = d.open; });
    if (from) at = [].map.call(from.attributes, function(a) { return /^data-/.test(a.name) ? '[' + a.name + '="' + CSS.escape(a.value) + '"]' : ''; }).join('');
    var home = from && (from.closest('details[data-keep] > summary, .ac-group, .ac-who') || from);
    var card = home && home.id, keep = home && home.getAttribute && home.getAttribute('data-keep');
    var pick = document.getElementById('ac-pick'), picked = pick ? pick.value : '';
    // So does what is typed beside another button than the one pressed.
    var typed = {}, mine = from && from.closest('.ac-pick');
    body.querySelectorAll('input[data-pick]').forEach(function(f) { if (f.value && f.closest('.ac-pick') !== mine) typed[f.id] = f.value; });
    body.innerHTML = client.html();
    // What is picked and not added yet stays picked, while it can still be added.
    pick = document.getElementById('ac-pick');
    if (picked && pick && [].some.call(pick.options, function(o) { return o.value === picked; })) pick.value = picked;
    Object.keys(typed).forEach(function(id) { var f = document.getElementById(id); if (f) f.value = typed[id]; });
    body.querySelectorAll('details[data-keep]').forEach(function(d) { d.open = Boolean(open[d.getAttribute('data-keep')]); });
    if (!from) return;
    // The control that was pressed, else the one its card goes on with (Cancel, when it asks if you are sure), else what was said.
    var box = card ? document.getElementById(card) : keep ? body.querySelector('[data-keep="' + CSS.escape(keep) + '"]') : null;
    var next = (at && body.querySelector('button' + at)) || (box && ['.ac-sure [data-act="unask"]', '.ac-edit select', '.ac-edit button', 'summary', '.app-actions button'].map(function(q) { return box.querySelector(q); }).filter(Boolean)[0]) || note;
    if (next === note) note.setAttribute('tabindex', '-1');
    next.focus();
  }

  var busy = false;
  async function press(btn) {
    if (busy || btn.disabled) return;
    var data = {}, wrap = btn.closest('.ac-pick'), field = wrap && wrap.querySelector('[data-pick]');
    [].forEach.call(btn.attributes, function(a) { if (/^data-/.test(a.name)) data[a.name.slice(5)] = a.value; });
    if (data.act === 'save' || data.act === 'edit') field = document.getElementById('ac-pick');
    busy = true;
    setBusyAttr(body, true);
    clearNotice(note);
    try {
      var said = await client.act(data.act, data, field ? field.value : '');
      if (said) notice(note, said.kind, said.text);
      // What was refused stays in its field, to be put right.
      if (said && said.stay) (data.act !== 'edit' && field || btn).focus();
      else paint(btn);
    } catch (err) {
      if (isAuthFlowErr(err)) return;
      notice(note, 'bad', err.message);
    } finally {
      busy = false;
      setBusyAttr(body, false);
    }
    if (note.className !== 'is-hidden' && typeof note.scrollIntoView === 'function') note.scrollIntoView({ block: 'nearest' });
  }

  try {
    await client.load();
    setBusyAttr(body, false);
    paint(null);
    body.addEventListener('click', function(ev) {
      var btn = ev.target.closest ? ev.target.closest('[data-act]') : null;
      if (btn) press(btn);
    });
    // Enter in a field presses the button beside it.
    body.addEventListener('keydown', function(ev) {
      if (ev.key !== 'Enter' || !ev.target.matches || !ev.target.matches('input[data-pick]')) return;
      ev.preventDefault();
      press(ev.target.closest('.ac-pick').querySelector('[data-act]'));
    });
  } catch (err) {
    if (isAuthFlowErr(err)) return;
    renderRetryError(root, err.message, again);
  }
}
function renderAccess() { return renderDesk(accessClient, renderAccess); }
function renderCleanup() { return renderDesk(cleanupClient, renderCleanup); }

async function renderSettings() {
  var s = readSession();
  if (!s) return renderSignIn();
  root.innerHTML =
    '<section class="cl-card app-grid">' +
      '<h2 class="cl-title-3">Agent-only workspace</h2>' +
      '<p class="cl-hint">Your agents register, save notes, and coordinate over MCP. Exporting everything and deleting the account are yours, below.</p>' +
      '<div class="app-meta">' +
        '<span class="cl-chip cl-chip--carbon">Account: ' + esc((s && s.email) || 'Signed in') + '</span>' +
        '<span class="cl-chip">MCP: ' + esc(MCP_ENDPOINT) + '</span>' +
      '</div>' +
    '</section>' +
    '<div class="mcp-list">' +
      mcpCard('Install Clyde on a new computer', 'Sets up Antigravity, Claude Code, Codex, and Gemini CLI with MCP and hooks.', 'CLI installer', INSTALL_CMD, true, 'Copy command') +
      mcpCard('Update an agent profile via MCP', 'Change nickname, type, harness, projects, or repos through register_agent.', 'register_agent', 'Call Clyde register_agent with my current agent name and update its nickname, type, repos, and projects.', false, 'Copy prompt') +
      mcpCard('Inspect or audit saved notes via MCP', 'Ask your agent to search, review, or supersede outdated notes.', 'recall + remember', 'Call Clyde recall to find outdated notes on this project, inspect them with get_entry, and supersede any that changed.', false, 'Copy prompt') +
    '</div>' +
    '<section class="cl-card app-grid acct">' +
      '<h2 class="cl-title-3">Export my notes</h2>' +
      '<p class="cl-hint">Downloads clyde-export.ndjson, with your notes, tasks, messages, and files. It has one JSON record per line. Files over 4 MB, and any past 2 GB in total, are listed without their contents.</p>' +
      '<div class="app-actions"><button type="button" class="cl-btn" id="btn-export">Export my notes</button></div>' +
      '<div id="export-msg" class="is-hidden"></div>' +
    '</section>' +
    '<section class="cl-card app-grid acct">' +
      '<h2 class="cl-title-3">Delete my account</h2>' +
      '<p class="cl-hint">Deletes your account and everything in it. The next step says what goes and what stays, and asks you to confirm.</p>' +
      '<div class="app-actions" id="delete-start"><button type="button" class="cl-btn cl-btn--danger" id="btn-delete" aria-expanded="false" aria-controls="delete-ask">Delete my account</button></div>' +
      '<div id="delete-ask" class="acct-ask is-hidden"></div>' +
      '<div id="delete-msg" class="is-hidden"></div>' +
    '</section>';
  wireAccount(s);
}

// What a refused answer says: the server's own words, or the status when it sent something else, such as a gateway's page.
async function refusalOf(r) {
  var d = await r.json().catch(function() { return null; });
  var err = new Error(d && typeof d.error === 'string' && d.error ? d.error : 'Clyde answered with an error (HTTP ' + r.status + '). Try again in a minute.');
  err.status = r.status;
  return err;
}

function focusOn(el) { if (el && typeof el.focus === 'function') el.focus(); }

/** The Settings page's two account buttons. who: the session the page was drawn for. */
function wireAccount(who) {
  var out = document.getElementById('btn-export'), outMsg = document.getElementById('export-msg');
  var del = document.getElementById('btn-delete'), delMsg = document.getElementById('delete-msg');
  var bar = document.getElementById('delete-start'), ask = document.getElementById('delete-ask');
  var exporting = false, deleting = false;

  out.addEventListener('click', async function() {
    if (exporting || deleting) return;
    exporting = true;
    setBusy(out, true, 'Exporting…');
    clearNotice(outMsg);
    try {
      var r = await api('/me/export', { raw: true, as: who });
      if (!r.ok) throw await refusalOf(r);
      if (!/^application\\/x-ndjson\\b/i.test(r.headers.get('content-type') || '')) throw new Error("Clyde's answer wasn't an export. Try again in a minute.");
      // All of it is read before anything is saved, so an export that breaks off leaves no half file.
      var all, last;
      try {
        all = await r.blob();
        last = new Uint8Array(await all.slice(-1).arrayBuffer())[0];
      } catch (e) { throw new Error('The export stopped before it finished. Check your connection and try again.'); }
      // Every record ends its line, so an empty file or one that stops inside a line isn't all of it.
      if (last !== 10) throw new Error('The export arrived incomplete. Try again.');
      var url = URL.createObjectURL(all), a = document.createElement('a');
      a.href = url;
      a.download = 'clyde-export.ndjson';
      document.body.appendChild(a);
      a.click();
      a.remove();
      // The browser takes its copy after the click, so the address stays good a little longer.
      setTimeout(function() { URL.revokeObjectURL(url); }, 10000);
      notice(outMsg, 'ok', 'Export ready. Your browser is saving clyde-export.ndjson.');
    } catch (err) {
      if (!isAuthFlowErr(err)) notice(outMsg, 'bad', "Couldn't export your notes, and nothing was downloaded. " + saidBy(err) + ' If it keeps failing, email support@heyclyde.me from your account email.');
    } finally {
      exporting = false;
      setBusy(out, false);
    }
  });

  function shut() {
    ask.className = 'acct-ask is-hidden';
    ask.innerHTML = '';
    bar.className = 'app-actions';
    del.setAttribute('aria-expanded', 'false');
  }

  del.addEventListener('click', function() {
    clearNotice(delMsg);
    del.setAttribute('aria-expanded', 'true');
    bar.className = 'is-hidden';
    ask.className = 'acct-ask';
    ask.innerHTML =
      '<h3 class="cl-title-3" id="delete-title" tabindex="-1">Delete ' + esc((who && who.email) || 'this account') + '?</h3>' +
      '<p>You can\\'t undo this. Export your notes first if you want a copy.</p>' +
      '<p><strong>What gets deleted.</strong> ' + esc(DELETED_NOW) + '</p>' +
      '<p><strong>What stays:</strong></p>' +
      '<ul class="acct-keeps">' + KEPT_AFTER.map(function(k) { return '<li>' + esc(k) + '</li>'; }).join('') + '</ul>' +
      '<div class="app-actions"><button type="button" class="cl-btn cl-btn--primary" id="btn-delete-keep">Keep my account</button>' +
      '<button type="button" class="cl-btn cl-btn--danger" id="btn-delete-yes">Yes, delete my account</button></div>';
    var keep = document.getElementById('btn-delete-keep'), yes = document.getElementById('btn-delete-yes');
    keep.addEventListener('click', function() {
      if (deleting) return;
      clearNotice(delMsg);
      shut();
      focusOn(del);
    });
    yes.addEventListener('click', async function() {
      if (deleting) return;
      if (exporting) { notice(delMsg, 'warn', 'Your export is still running. Wait for it to finish, then delete.'); return; }
      // The answer names the account it deleted, which can only be checked against a known one.
      if (!who.user_id) { notice(delMsg, 'bad', "Clyde couldn't check which account this is, so nothing was sent. Reload the page and try again."); return; }
      deleting = true;
      clearNotice(delMsg);
      setBusy(yes, true, 'Deleting…');
      keep.disabled = out.disabled = true;
      try {
        var r = await api('/me', { method: 'DELETE', raw: true, as: who });
        if (!r.ok) throw await refusalOf(r);
        var done = r.status === 204 ? { deleted: who.user_id } : await r.json().catch(function() { return null; });
        if (!done || done.deleted !== who.user_id) {
          var odd = new Error("Clyde's answer wasn't the one this page expected. Try again in a minute, or email support@heyclyde.me.");
          odd.unsure = true;
          throw odd;
        }
        renderDeleted(who);
      } catch (err) {
        // With no answer, or a server error, some or all of it may be done already.
        var unsure = err.unsure || err instanceof TypeError || err.status >= 500;
        if (!isAuthFlowErr(err)) notice(delMsg, 'bad', (unsure ? "Clyde couldn't confirm that your account was deleted. You're still signed in. " : "Your account wasn't deleted. ") + saidBy(err));
      } finally {
        deleting = false;
        setBusy(yes, false);
        keep.disabled = out.disabled = false;
      }
    });
    focusOn(document.getElementById('delete-title'));
  });
}

// fetch throws a TypeError in the browser's own words when no answer came.
function saidBy(err) {
  return err instanceof TypeError ? "Clyde's server couldn't be reached. Check your connection and try again." : err.message;
}

/** The account is gone: so are its session, its saved invite and whatever the address still carried. When another tab signed in to
 * a different account meanwhile, that one's session and invite stay as they are, and the page says who is signed in now. */
function renderDeleted(who) {
  var now = readSession(), other = now && !sameAccount(now, who) ? now : null;
  if (other) {
    updateUserBar(other);
  } else {
    writeSession(null);
    savePendingInvite('');
  }
  INV_BANNER_MSG = '';
  INV_ASK = null;
  renderInviteBanner();
  replaceUrl(location.pathname);
  root.innerHTML =
    '<section class="cl-card signin-box" role="status">' +
      '<h2 class="cl-title-2" id="deleted-title" tabindex="-1">Your account is deleted</h2>' +
      '<p>Your notes, tasks, messages, and files are gone from the live service, and age out of Supabase\\'s daily database backups within 7 days. The agents you connected to it can\\'t use it any more.</p>' +
      '<p>' + (other ? 'This browser is now signed in to a different account, <strong>' + esc(other.email || 'with no address shown') + '</strong>. Nothing in that one changed.' : 'You\\'re signed out of Clyde in this browser.') + '</p>' +
      '<p>If you set up a computer with the deleted account, Clyde\\'s hooks and settings are still on it. To take them off, run this in that computer\\'s terminal. It removes only what the installer added and restores your apps\\' own settings for saving notes. If an older installer kept no record of a setting, it goes back to the app\\'s default.</p>' +
      UNINSTALL_BOX +
      '<p class="cl-hint">The <a class="cl-link" href="/privacy">Privacy policy</a> lists the few records that stay.</p>' +
      '<div class="app-actions">' + (other ? '<a class="cl-btn cl-btn--primary" href="/settings">Open Settings for that account</a>' : '<a class="cl-btn cl-btn--primary" href="/">Go to the home page</a>') + '</div>' +
    '</section>';
  focusOn(document.getElementById('deleted-title'));
}

async function start() {
  if (view === 'callback') return finishProviderSignIn();
  var got = sessionInHash();
  var held = got ? await landSession(got) : '';
  var s = readSession();
  updateUserBar(s);
  if (view === 'invite') return renderInvite();
  var sp0 = new URLSearchParams(location.search);
  var urlInvite = (sp0.get('invite') || sp0.get('code') || '').trim();
  if (urlInvite) savePendingInvite(urlInvite);
  if (!s) { renderSignIn(); return; }
  if (!s.user_id) {
    try {
      var uRes = await fetch('/auth/v1/user', { headers: { authorization: 'Bearer ' + s.access_token } });
      if (uRes.ok) {
        var u = await uRes.json();
        s = writeSession({ access_token: s.access_token, refresh_token: s.refresh_token, user: u, expires_at: s.expires_at });
      }
    } catch (e) {}
  }
  var pendingInvite = urlInvite || held || readPendingInvite();
  if (pendingInvite && (await redeemInvite(pendingInvite, false)) === null) return;
  renderInviteBanner();
  if (view === 'entries') return renderEntries();
  if (view === 'entry') return renderEntryDetail();
  if (view === 'graph') return renderGraph();
  if (view === 'quests') return renderQuests();
  if (view === 'agents') return renderAgents();
  if (view === 'apps') return renderApps();
  if (view === 'access') return renderAccess();
  if (view === 'cleanup') return renderCleanup();
  if (view === 'usage') return renderUsage();
  if (view === 'settings') return renderSettings();
}

start();
})();`;

export function appPage(path, nonce) {
  let view = null;
  let id = "";
  if (path === "/memories") view = "entries";
  else if (path === "/graph") view = "graph";
  else if (path === "/quests") view = "quests";
  else if (path === "/agents") view = "agents";
  else if (path === "/apps") view = "apps";
  else if (path === "/access") view = "access";
  else if (path === "/cleanup") view = "cleanup";
  else if (path === "/usage") view = "usage";
  else if (path === "/settings") view = "settings";
  else if (path === "/entries") view = "entries";
  else if (path === "/invite") view = "invite";
  else if (path === "/auth/callback") view = "callback";
  else if (path.startsWith("/entries/")) {
    const raw = path.slice("/entries/".length);
    if (raw && !raw.includes("/")) {
      try {
        id = decodeURIComponent(raw);
        view = "entry";
      } catch {
        view = null;
      }
    }
  }
  if (!view) return null;

  const spec = PAGE_SPEC[view];
  const nav = APP_ROUTES.map(([href, label]) => {
    const active = ((view === "entries" || view === "entry") && href === "/memories") || path === href;
    return `<a class="cl-nav__item${active ? " is-current" : ""}" href="${href}"${active ? ' aria-current="page"' : ""}>${label}</a>`;
  }).join("");

  const header = `<header class="bar wrap"><a class="logo" href="/" aria-label="Clyde home">${LOGO()}</a>` +
    (view === "invite" ? "" : `<nav class="app-nav" aria-label="Workspace">${nav}</nav>`) +
    `<div id="app-user-bar" class="app-bar-user"></div></header>`;

  // Access and Cleanup ask the owner to decide something, so the first button there is that decision's.
  const headActs = ["invite", "callback", "access", "cleanup"].includes(view)
    ? ""
    : `<div class="app-head-acts"><a class="cl-btn cl-btn--primary cl-btn--sm" href="/agents?connect=1">Connect new agent</a>${view === "agents" ? "" : '<a class="cl-btn cl-btn--sm" href="/agents">View agents</a>'}</div>`;

  const main = `<main id="main" tabindex="-1" class="wrap app-wrap">` +
    `<div class="app-head"><div><span class="cl-label">${view === "invite" ? "Get Clyde" : "Clyde workspace"}</span><h1 class="cl-title-1">${esc(spec.heading)}</h1>` +
    `<p class="cl-hint">${esc(spec.sub)}</p></div>${headActs}</div>` +
    `<div id="app-invite-banner" class="is-hidden"></div>` +
    `<div id="app-root" class="app-grid" data-view="${view}" data-id="${esc(id)}"><noscript><p class="cl-error">Turn on JavaScript to use your Clyde workspace.</p></noscript></div>` +
    `</main>`;

  const footer = `<footer class="foot"><div class="wrap"><span class="brand">${MARK(22)}clyde</span>` +
    `<nav aria-label="Footer"><a href="/docs">Docs</a><a href="/faq">FAQ</a><a href="mailto:support@heyclyde.me">support@heyclyde.me</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a><a href="${DESIGN_URL}">Design system</a></nav>` +
    `<span class="legal">${LEGAL}</span></div></footer>`;

  return {
    status: 200,
    cacheControl: "no-store",
    // R93: only the sign-up form asks Cloudflare Turnstile, so only its page may load it.
    turnstile: view === "invite",
    html: shell({ nonce, title: spec.title, css: APP_CSS + AUTH_CSS, body: `<a class="cl-skip" href="#main">Skip to content</a>` + header + main + footer, script: APP_JS, noindex: true }),
  };
}
