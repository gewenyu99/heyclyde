// The pages the Worker serves at memory.heyclyde.me (R46): the sign-in states the function reports as JSON, and the
// "connect your apps" page at /. They wear Clyde's sticky-note & doodle design system (R68): tokens.css, components.css
// and fonts.css, inlined from memory/design/css.js because the CSP allows only this response's nonce'd styles.
import { providerBlock } from "../design/auth.js";
import { AUTH_CSS, COMPONENTS_CSS, FONTS_CSS, TOKENS_CSS } from "../design/css.js";
import { WORK_INSTALL } from "./plan.js";
import { AGENT_SETUP_PROMPT, CLYDE_VERIFY_SH, HOOK_APPS, HOOK_INSTALL, HOOK_PATH, INSTALL } from "./hook.js";

// The one connector URL every app and store listing uses (R53). memory.heyclyde.me/mcp stays as an alias.
export const MCP_URL = "https://heyclyde.me/mcp";
// The one command (R78): MCP, sign-in, hooks, gate and rule. memory.heyclyde.me/install serves the same installer.
export { INSTALL };
export const DESIGN_URL = "https://claude.ai/artifact/2EHGVrGQfefmStu1TqikCb";

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ESC[c]);

/** An image with a dark-mode twin: <picture> switches on the system theme (these pages have no theme toggle). */
export const themed = (light, dark, alt, w, h, cls = "") => `<picture${cls ? ` class="${cls}"` : ""}><source media="(prefers-color-scheme: dark)" srcset="${dark}">` +
  `<img src="${light}" alt="${alt}" width="${w}" height="${h}"></picture>`;
// Sticky-Note Forehead Clyde lockup (332 x 92), mark (128 x 128), full mascot (156 x 310), and scene illustrations.
export const LOGO = (h = 30) => themed("/_clyde/brand/clyde-lockup-light.svg", "/_clyde/brand/clyde-lockup-dark.svg", "clyde", Math.round(h * 332 / 92), h);
export const MARK = (h = 20) => themed("/_clyde/brand/clyde-mark-light.svg", "/_clyde/brand/clyde-mark-dark.svg", "", h, h);
export const MASCOT = (h = 180) => themed("/_clyde/brand/clyde-mascot-light.svg", "/_clyde/brand/clyde-mascot-dark.svg", "Sticky-Note Forehead Clyde", Math.round(h * 156 / 310), h, "cl-mascot");
export const SCENE_IMG = (slug, alt, w, h) => themed(`/_clyde/scenes/${slug}-light.svg`, `/_clyde/scenes/${slug}-dark.svg`, alt, w, h, "cl-mascot");
const WORDMARK = `<a class="logo" href="https://heyclyde.me/" aria-label="clyde home">${LOGO()}</a>`;

export const PAGE_CSS = `
.soon{color:var(--cl-pen-red);font-weight:700;margin-left:2px}.soon-note{margin:6px 0 0;font:var(--cl-text-small);color:var(--cl-ink-3)}
body{margin:0;min-height:100vh;min-height:100dvh;display:flex;flex-direction:column;background-image:url(/_clyde/brand/grain.svg)}
a{color:var(--cl-carbon)}
:focus-visible{outline:2px solid var(--cl-carbon);outline-offset:2px}
img{max-width:100%}
.wrap{width:100%;max-width:var(--cl-page-max);margin:0 auto;padding-left:max(20px,env(safe-area-inset-left,0px));padding-right:max(20px,env(safe-area-inset-right,0px))}
.bar{display:flex;align-items:center;gap:24px;padding-block:22px}
.bar.center{justify-content:center}
.logo{display:inline-flex;line-height:0}
.logo img{height:30px;width:auto}
.topnav{display:flex;gap:8px 22px;margin-left:auto;font:500 14px/1 var(--cl-font-sans)}
.topnav a{display:inline-flex;align-items:center;min-height:24px;padding:4px 2px;color:var(--cl-ink-2);text-decoration:none}
.topnav a:hover{color:var(--cl-ink)}
@media (max-width:640px){.bar{flex-wrap:wrap;gap:12px 16px}.topnav{order:3;flex-basis:100%;margin-left:0;flex-wrap:wrap;gap:4px 12px;padding-top:10px;border-top:1px dashed var(--cl-rule)}.bar .acts,.bar .cl-status{margin-left:auto}}
.cl-status .v{text-transform:none;letter-spacing:0}
.foot{margin-top:auto;padding-block:40px 32px}
.foot .wrap{display:flex;align-items:center;justify-content:space-between;gap:12px 24px;flex-wrap:wrap;border-top:1px dashed var(--cl-rule-strong);padding-top:22px;font:var(--cl-text-mono);font-size:12px;color:var(--cl-ink-3)}
.foot .brand{display:flex;align-items:center;gap:10px}
.foot .brand img{height:22px;width:22px}
.foot nav{display:flex;gap:6px 18px;flex-wrap:wrap}
.foot nav a{display:inline-flex;align-items:center;min-height:24px;padding:4px 2px}
.foot a{color:var(--cl-ink-2)}
.foot .legal{flex-basis:100%;line-height:1.5}
@media (max-width:720px),(pointer:coarse){.topnav a,.foot nav a{min-height:44px;padding:8px 6px}}
code{font-family:var(--cl-font-mono);font-size:.9em;overflow-wrap:anywhere}pre code{overflow-wrap:normal}
`;

// R80: the sign-in form's Turnstile, password toggle, submit lock, provider double-click guard, and bfcache reset.
const ASK_JS = `(function(){var ae=document.getElementById('ask-error');if(ae&&typeof ae.focus==='function')ae.focus();` +
  `var f=document.getElementById('ask'),b=document.getElementById('send'),s=document.getElementById('human'),` +
  `p=document.getElementById('password'),tp=document.getElementById('toggle-pw'),ok=!s,busy=false;` +
  `function label(){return p&&p.value.length>0?'Sign in':'Send sign-in link'}` +
  `function sync(){if(!b)return;if(!busy){b.disabled=!(ok||(p&&p.value.length>0));b.textContent=label();b.removeAttribute('aria-busy')}}` +
  `window.clydeHuman=function(){ok=true;if(b)b.classList.remove('is-failed');if(s)s.textContent='Ready.';sync()};` +
  `window.clydeNotYet=function(){ok=false;if(s)s.textContent='Checking again\\u2026';sync()};` +
  `window.clydeCheckFailed=function(){ok=false;if(b)b.classList.add('is-failed');if(s)s.textContent="The check didn't load. Reload the page, or turn off a blocker for challenges.cloudflare.com.";sync()};` +
  `if(tp&&p)tp.addEventListener('click',function(){var show=p.type==='password';p.type=show?'text':'password';tp.textContent=show?'Hide':'Show';tp.setAttribute('aria-pressed',String(show));tp.setAttribute('aria-label',show?'Hide password':'Show password')});` +
  `if(p)p.addEventListener('input',sync);` +
  `if(f&&b)f.addEventListener('submit',function(e){if(busy||b.disabled){e.preventDefault();return}busy=true;setTimeout(function(){b.disabled=true;b.setAttribute('aria-busy','true');b.textContent=p&&p.value.length>0?'Signing in\\u2026':'Sending\\u2026'},0)});` +
  `document.querySelectorAll('.cl-auth-providers a.cl-btn--provider').forEach(function(a){a.addEventListener('click',function(e){if(e.metaKey||e.ctrlKey||e.shiftKey||e.altKey||e.button!==0)return;if(a.getAttribute('aria-busy')==='true'){e.preventDefault();return}a.setAttribute('aria-busy','true')})});` +
  `window.addEventListener('pageshow',function(e){busy=false;if(e&&e.persisted&&window.turnstile&&window.turnstile.reset){ok=!s;if(b)b.classList.remove('is-failed');if(s)s.textContent="Checking you're a person\\u2026";window.turnstile.reset()}sync();document.querySelectorAll('.cl-auth-providers a.cl-btn--provider').forEach(function(a){a.removeAttribute('aria-busy')})});` +
  `sync()})();`;

const ALLOW_JS = `(function(){var f=document.getElementById('allow'),busy=false;if(!f)return;` +
  `var btns=f.querySelectorAll('button[type="submit"]');` +
  `f.addEventListener('submit',function(e){if(busy){e.preventDefault();return}busy=true;setTimeout(function(){btns.forEach(function(b){b.disabled=true;b.setAttribute('aria-busy','true')})},0)});` +
  `window.addEventListener('pageshow',function(){busy=false;btns.forEach(function(b){b.disabled=false;b.removeAttribute('aria-busy')})})})();`;

const SIGN_CSS = `
main.sign{flex:1;display:flex;align-items:center;justify-content:center;padding:max(8px,env(safe-area-inset-top,0px)) max(16px,env(safe-area-inset-right,0px)) max(40px,env(safe-area-inset-bottom,0px)) max(16px,env(safe-area-inset-left,0px))}
.ticket{width:100%;max-width:460px;overflow:hidden}
.ticket-head{display:flex;justify-content:space-between;gap:12px;padding:12px 20px;border-bottom:1.5px dashed var(--cl-rule-strong);background:transparent}
.ticket-body{display:grid;gap:14px;padding:28px 28px 30px;grid-template-columns:minmax(0,1fr)}
@media (max-width:480px){.ticket-body{padding:24px 20px 26px}}
.ticket h1{margin:4px 0 0}
.ticket .cl-lead strong{color:var(--cl-ink);font-weight:600;overflow-wrap:anywhere}
.badge{width:46px;height:46px;display:grid;place-items:center;border:1px solid var(--cl-rule-strong);border-radius:var(--cl-radius-md);background:var(--cl-paper-1);color:var(--cl-ink-2);box-shadow:var(--cl-copy-1)}
.badge svg{width:22px;height:22px}
.ticket .cl-stamp{justify-self:start;font-size:14px;padding:7px 12px 6px;margin:4px 0 4px 2px}
.ticket .cl-well{overflow-wrap:anywhere}
.ticket .cl-well code{color:var(--cl-ink)}
.live{display:flex;align-items:center;gap:10px;font:var(--cl-text-small);color:var(--cl-ink-3)}
.dots{display:inline-flex;gap:4px}.dots i{width:6px;height:6px;border-radius:1px;background:var(--cl-carbon);animation:cl-dot 1.2s infinite ease-in-out}
.dots i:nth-child(2){animation-delay:.15s}.dots i:nth-child(3){animation-delay:.3s}
@keyframes cl-dot{0%,80%,100%{opacity:.25}40%{opacity:1}}
@media (prefers-reduced-motion:reduce){.dots i{animation:none;opacity:.7}}
form.ask{display:grid;gap:14px;margin-top:4px}
details.cl-field summary{cursor:pointer;font:var(--cl-text-small);color:var(--cl-ink-2);list-style-position:inside;min-height:24px;padding:4px 0}
details.cl-field[open] summary{margin-bottom:4px}
@media (max-width:720px),(pointer:coarse){details.cl-field summary{min-height:44px;padding:10px 0}.cl-pw-wrap .cl-btn{min-height:44px}}
.human{margin:0;font:var(--cl-text-small);color:var(--cl-ink-3)}
form.ask .cl-btn[disabled]{opacity:.55;cursor:progress}
form.ask .cl-btn[disabled].is-failed{cursor:not-allowed}
.retry{justify-self:start;text-decoration:none}
.code{justify-self:start;font:700 28px/1.2 var(--cl-font-mono);letter-spacing:.06em;color:var(--cl-ink);user-select:all;-webkit-user-select:all}
.cl-input.code-in{font:600 20px/1.3 var(--cl-font-mono);letter-spacing:.08em;height:48px;text-transform:uppercase}
.code-row{display:flex;flex-wrap:wrap;align-items:center;gap:12px}.code-row [hidden]{display:none}
.acts{display:flex;flex-wrap:wrap;gap:8px}
`;

// The hero, section, works and how styles heyclyde.me shares with the connect page (R72 keeps the site home under 50 KB).
export const HERO_CSS = `
.hero{position:relative;display:grid;grid-template-columns:minmax(0,1.05fr) minmax(0,.95fr);gap:48px;align-items:center;padding-block:36px 68px}
@media (max-width:960px){.hero{grid-template-columns:minmax(0,1fr);gap:40px;padding-block:20px 52px}}
.hero::before{content:"";position:absolute;inset:0 0 0 46%;z-index:-1;background:repeating-linear-gradient(to bottom,transparent 0 31px,var(--cl-rule) 31px 32px);-webkit-mask-image:radial-gradient(70% 70% at 60% 50%,#000,transparent);mask-image:radial-gradient(70% 70% at 60% 50%,#000,transparent)}
@media (max-width:960px){.hero::before{inset:auto 0 0;height:60%}}
.hero-text{display:grid;gap:20px;min-width:0}
.hero h1{margin:0;max-width:12ch}
.hero h1 em{font-style:normal;color:var(--cl-carbon)}
.hero .cl-lead{max-width:48ch}
.cta{display:flex;flex-wrap:wrap;align-items:center;gap:12px}
.works{display:grid;gap:10px;margin-top:4px}
.works ul{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:8px}
.works li{display:inline-flex;align-items:center;gap:7px;height:34px;padding:0 13px;border:1px solid var(--cl-rule);border-radius:var(--cl-radius-pill);background:var(--cl-paper-1);font:500 13px/1 var(--cl-font-sans);color:var(--cl-ink-2)}
.section{display:grid;gap:12px;margin:0 0 26px;max-width:720px}
.section h2{margin:0}
.how{list-style:none;margin:0 0 24px;padding:0;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px}
@media (max-width:860px){.how{grid-template-columns:minmax(0,1fr)}}
.how{counter-reset:how}
.how li{counter-increment:how;font:var(--cl-text-title-3);overflow-wrap:anywhere;padding:22px;border:1px solid var(--cl-rule);border-radius:var(--cl-radius-lg);background:var(--cl-paper-1)}
.how li::before{content:counter(how);display:block;margin-bottom:10px;font:780 44px/1 var(--cl-font-display);letter-spacing:-.04em;color:var(--cl-carbon)}
`;

/** App steps and card bodies: the connect page, /docs and the home page's app picker all use these. */
export const APP_STEPS_CSS = `
.works li img,.app-logo img{display:block;width:20px;height:20px;object-fit:contain}
.app{display:flex;flex-direction:column;gap:14px;padding:20px}
.app>*,.app .app-head>div{min-width:0;max-width:100%;overflow-wrap:anywhere}
.app .cl-copy,.app .cl-file{width:100%;max-width:100%;min-width:0}
.app.cl-sticky{padding:24px 20px 20px}
.app .fine{margin:0;font:var(--cl-text-small);color:var(--cl-ink-2)}
.app .fine code{color:var(--cl-ink);overflow-wrap:anywhere}
.app .cl-file pre{max-height:220px;overflow:auto}
.app-fold{border-top:1px dashed var(--cl-rule-strong);padding-top:10px}
.app-fold summary{cursor:pointer;font:var(--cl-text-mono);font-size:12px;color:var(--cl-ink-2);list-style-position:inside;min-height:24px;padding:4px 0}
.app-fold[open] summary{margin-bottom:10px}
@media (max-width:720px),(pointer:coarse){.app-fold summary{min-height:44px;padding:10px 0}}
@media (max-width:480px){.app .cl-copy code{font-size:12px}}
ol.steps{margin:0;padding:0;list-style:none;counter-reset:s;display:grid;gap:8px;font:var(--cl-text-body);color:var(--cl-ink-2)}
ol.steps li{counter-increment:s;display:grid;grid-template-columns:22px minmax(0,1fr);gap:8px;align-items:baseline}
ol.steps li::before{content:counter(s);font:600 11px/1 var(--cl-font-mono);color:var(--cl-ink-3)}
.k{font-weight:600;color:var(--cl-ink)}
.hook-note{margin:8px 0 4px;font:var(--cl-text-small);color:var(--cl-ink-2)}
`;
/** The rest of the connect page and /docs: the hero, the mosaic card stack and the logo tiles. */
export const CONNECT_CSS = APP_STEPS_CSS + `
.hero-note{max-width:44ch;padding:12px 16px;font:var(--cl-text-small)}
.hero-art{min-width:0}.hero-art img{display:block;width:100%;max-width:484px;height:auto}
.apps-head{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,420px);gap:24px;align-items:end;margin-bottom:24px}
@media (max-width:860px){.apps-head{grid-template-columns:minmax(0,1fr)}}
.apps-head .section{margin:0}
.apps-head .cl-copy{box-shadow:var(--cl-copy-2);border-color:var(--cl-ink-3);padding:8px 8px 8px 14px}
.apps{columns:2 380px;column-gap:16px;margin-bottom:68px}
@media (max-width:820px){.apps{columns:1}}
.apps>.app{display:inline-flex;width:100%;vertical-align:top;break-inside:avoid;margin:0 0 16px}
.app-head{display:flex;align-items:center;gap:12px;min-width:0;flex-wrap:wrap}
.app-logo{width:40px;height:40px;flex:none;display:grid;place-items:center;border:1px solid var(--cl-rule);border-radius:var(--cl-radius-md);background:var(--cl-paper-1)}
.app-logo img{width:24px;height:24px}
.mono-tile{font:700 13px/1 var(--cl-font-mono);color:var(--cl-ink-2)}
.app-head > div{min-width:0}
.app h3{margin:0}
.app .sub{margin:2px 0 0;font:var(--cl-text-small);color:var(--cl-ink-3)}
.app-head .cl-chip{margin-left:auto}
`;

export const HOME_CSS = HERO_CSS + CONNECT_CSS;

// The mock Claude and Codex windows on heyclyde.me. The connect page shows the relay drawing instead, to stay under 40 KB.
export const SCENE_CSS = `
.scene{position:relative;min-width:0;padding:0 0 96px}
.win{border:1px solid var(--cl-rule-strong);border-radius:var(--cl-radius-xl);background:var(--cl-paper-1);box-shadow:var(--cl-shadow-2);overflow:hidden}
.win-top{display:flex;align-items:center;gap:8px;height:38px;padding:0 14px;border-bottom:1px solid var(--cl-rule);font:500 13px/1 var(--cl-font-sans);color:var(--cl-ink)}
.win-top img{width:18px;height:18px}
.win-top span{margin-left:auto;font:var(--cl-text-label);letter-spacing:.06em;text-transform:uppercase;color:var(--cl-ink-3)}
.w1 .body{display:grid;gap:12px;padding:16px;background:var(--cl-paper-0)}
.ask{justify-self:end;max-width:82%;padding:9px 13px;border-radius:14px 14px 4px 14px;background:var(--cl-ink);color:var(--cl-on-ink);font:var(--cl-text-small)}
.say{font:var(--cl-text-small);color:var(--cl-ink-2);margin:0}
.w1 .cl-memory{box-shadow:var(--cl-copy-2);border-color:var(--cl-carbon)}
.via{display:flex;align-items:center;gap:6px;font:var(--cl-text-label);letter-spacing:.06em;text-transform:uppercase;color:var(--cl-ink-3)}
.via img{width:16px;height:16px}
.w2{position:absolute;right:-8px;bottom:0;width:min(76%,350px);transform:rotate(1.2deg)}
.w2 pre{margin:0;padding:12px 14px;font:400 12px/1.6 var(--cl-font-mono);color:var(--cl-ink-2);background:var(--cl-paper-1);white-space:pre-wrap}
.w2 b{color:var(--cl-ink);font-weight:600}.w2 i{font-style:normal;color:var(--cl-carbon)}
.pin{position:absolute;left:-10px;bottom:-4px;transform:rotate(-4deg);background:var(--cl-paper-1)}
@media (max-width:960px){.scene{padding:0}.w2{position:relative;right:auto;width:auto;margin:-18px 0 0 24px}.pin{position:relative;left:0;bottom:0;margin-top:14px}}
.win-top .dots{display:inline-flex;gap:5px;margin-right:4px}.win-top .dots::before,.win-top .dots::after{content:"";width:9px;height:9px;border-radius:50%;border:1px solid var(--cl-rule-strong);background:var(--cl-paper-2)}
`;

export const COPY_JS = `(function(){var lr=null;function say(m){if(!lr){lr=document.createElement('span');lr.className='cl-sr-only';lr.setAttribute('role','status');lr.setAttribute('aria-live','polite');lr.setAttribute('aria-atomic','true');document.body.appendChild(lr)}lr.textContent='';setTimeout(function(){lr.textContent=m},10)}` +
  `function fb(t){var p=document.activeElement,a=document.createElement('textarea');a.value=t;a.className='cl-sr-only';a.style.position='fixed';a.style.top='0';a.style.left='0';a.setAttribute('readonly','');document.body.appendChild(a);a.select();var c=false;try{c=Boolean(document.execCommand&&document.execCommand('copy'))}catch(e){c=false}a.remove();if(p&&p.focus)try{p.focus({preventScroll:true})}catch(e){p.focus()}return c}` +
  `document.querySelectorAll('[data-copy]').forEach(function(b){b.addEventListener('click',function(){var t=b.getAttribute('data-copy')||'',orig=b.getAttribute('data-label');if(orig===null){orig=b.textContent;b.setAttribute('data-label',orig)}` +
  `function show(lbl,done){clearTimeout(b._ct);b.textContent=lbl;b.classList.toggle('is-done',!!done);say(lbl);b._ct=setTimeout(function(){b.textContent=b.getAttribute('data-label')||orig;b.classList.remove('is-done')},1600)}` +
  `if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(t).then(function(){show('Copied',true)},function(){var ok=fb(t);show(ok?'Copied':'Copy failed',ok)})}` +
  `else{var ok=fb(t);show(ok?'Copied':'Copy failed',ok)}})})})();`;

const STATUS_JS = `(function(){var p=document.getElementById('status');if(!p)return;p.setAttribute('aria-atomic','true');
fetch('/healthz',{cache:'no-store'}).then(function(r){if(!r.ok)throw 0;return r.json()}).then(function(d){
p.className='cl-status is-ok';p.textContent='Online';if(d&&d.version){var v=document.createElement('span');v.className='v';
v.textContent='v'+d.version;p.appendChild(document.createTextNode(' \\u00b7 '));p.appendChild(v)}}).catch(function(){p.className='cl-status is-bad';p.textContent='Offline'})})();`;

export const SITE = "https://heyclyde.me";
export const OG_IMAGE = `${SITE}/brand/og-banner.png`;

/** R72: a public page's search tags. seo is {description, path, jsonld}: a canonical URL on heyclyde.me, the OG and
 * Twitter cards with the OG banner, and each JSON-LD object in its own data block. */
function seoTags(nonce, title, seo) {
  if (!seo) return "";
  const url = SITE + seo.path, d = esc(seo.description), t = esc(title);
  return `<meta name="description" content="${d}"><link rel="canonical" href="${url}">` +
    `<meta name="robots" content="index,follow,max-image-preview:large,max-snippet:-1"><meta property="og:locale" content="en_US">` +
    `<link rel="apple-touch-icon" href="/brand/clyde-512.png">` +
    `<meta property="og:type" content="${esc(seo.type || "website")}"><meta property="og:site_name" content="Clyde"><meta property="og:title" content="${t}">` +
    `<meta property="og:description" content="${d}"><meta property="og:url" content="${url}"><meta property="og:image" content="${OG_IMAGE}">` +
    `<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:alt" content="Clyde, a doodle with a sticky note on his forehead">` +
    `<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${t}"><meta name="twitter:description" content="${d}">` +
    `<meta name="twitter:image" content="${OG_IMAGE}">` +
    (seo.jsonld ?? []).map((j) => `<script type="application/ld+json" nonce="${nonce}">${JSON.stringify(j).replace(/</g, "\\u003c")}</script>`).join("");
}

/** The same minifier memory/design/build.mjs runs on the design system: comments out, whitespace collapsed. */
const minCss = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ").replace(/\s*([{}:;,>])\s*/g, "$1").trim();

export function shell({ nonce, title, css, body, script = "", noindex = true, seo = null }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(title)}</title><meta name="color-scheme" content="light dark"><meta name="theme-color" content="#f4f4f1" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#121311" media="(prefers-color-scheme: dark)">${noindex ? '<meta name="robots" content="noindex">' : ""}${seoTags(nonce, title, seo)}
<link rel="icon" href="/_clyde/brand/favicon.svg" type="image/svg+xml"><style nonce="${nonce}">${FONTS_CSS}${TOKENS_CSS}${COMPONENTS_CSS}${minCss(PAGE_CSS + css)}</style></head><body class="cl-root">${body}${
    script ? `<script nonce="${nonce}">${script}</script>` : ""}</body></html>`;
}

/** Takes the installer's work off a computer: uninstall.js, which siteFile (site.js) serves. */
export const UNINSTALL = "curl -fsSL https://heyclyde.me/uninstall | sh";
export const copyBox = (value, label = "Copy") =>
  `<div class="cl-copy"><code>${esc(value)}</code><button class="cl-btn cl-btn--sm" type="button" data-copy="${esc(value)}" aria-label="${esc(label)}">Copy</button></div>`;
export const copyPre = (name, value) =>
  `<div class="cl-file"><div class="cl-file__head"><span>${esc(name)}</span><button class="cl-btn cl-btn--sm" type="button" data-copy="${esc(value)}" aria-label="Copy ${esc(name)}">Copy</button></div>` +
  `<pre tabindex="0"><code>${esc(value)}</code></pre></div>`;
export const LEGAL = "Claude, ChatGPT, Codex, Gemini, Antigravity, and Grok are trademarks of their respective owners. None of them endorse Clyde. Not available in the EU, EEA, UK, Switzerland, or Quebec.";
const footer = `<footer class="foot"><div class="wrap"><span class="brand">${MARK(22)}clyde · a boring memory system</span>
<nav aria-label="Footer"><a href="https://heyclyde.me/privacy">Privacy</a><a href="https://heyclyde.me/terms">Terms</a><a href="${DESIGN_URL}">Design system</a><a href="/healthz">Status</a></nav>
<span class="legal">${LEGAL}</span></div></footer>`;

// ---- Sign-in states ----

const svg = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICON = {
  mail: svg(`<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3.5 6.5 8.5 6.5 8.5-6.5"/>`),
  wait: svg(`<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>`),
  shield: svg(`<path d="M12 3l7 3v5c0 5-3.5 8.5-7 10-3.5-1.5-7-5-7-10V6l7-3Z"/><path d="m9.5 12 2 2 3.5-4"/>`),
};


const live = (text) => `<div class="live" role="status"><span class="dots" aria-hidden="true"><i></i><i></i><i></i></span>${text}</div>`;
const stamp = (tone, word, when) => `<span class="cl-stamp cl-stamp--${tone} is-new">${word} <small>${when}</small></span>`;
const note = (html) => `<p class="cl-well">${html}</p>`;

function sentence(message, fallback = "Restart the connection from your app.") {
  const s = String(message ?? "").replace(/^memory:\s*/, "").trim();
  return s ? s[0].toUpperCase() + s.slice(1) : fallback;
}

const today = () => new Date().toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/** The field for a code shown somewhere else, with the reason a last try didn't work. Deny and an outage keep what was typed. */
function codeField(label, data, warning) {
  const err = data?.error ? `<p class="cl-error" id="code-error" role="alert">${esc(data.error)}</p>` : "";
  return `${err}<div class="cl-field${err ? " is-error" : ""}"><label for="code">${label}</label><input class="cl-input code-in" id="code" type="text" name="code" value="${esc(data?.typed)}" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="20" required${err ? ' aria-describedby="code-error" aria-invalid="true"' : ""}></div>
<p class="human">${warning}</p>`;
}

/** An emailed link's form: what the link holds, posted back to spend it. */
const linkForm = (link, fields, button) => `<form class="ask" id="allow" method="post" action="/auth/v1/verify">
${["token", "type", "redirect_to"].map((k) => `<input type="hidden" name="${k}" value="${esc(link?.[k])}">`).join("")}${fields}
<button class="cl-btn cl-btn--primary cl-btn--lg cl-btn--block" type="submit">${button}</button></form>`;
const TERMINAL_CODE = "Only type a code you see in your own terminal. If someone sent or read you one, close this page.";

/** How to get another link, by where the last one led. */
const NEW_LINK = {
  install: "Run the install command again to get a new one.",
  app: "Go back to the window that asked, choose Use another address, and send a new one.",
  site: `<a href="https://heyclyde.me/memories">Sign in again</a> to get a new one.`,
};

export function statePage(data, nonce, id = "") {
  const state = data?.state;
  const app = (fallback = "your app") => data?.client ? `<strong>${esc(data.client)}</strong>` : fallback;
  const date = today();
  const validId = /^[A-Za-z0-9_-]{8,100}$/.test(id);
  const checkNow = validId
    ? `<a class="cl-btn cl-btn--sm retry" href="/oauth/wait?authorization_id=${esc(encodeURIComponent(id))}">Check now</a>`
    : "";
  // The window that asked shows the code that the link's page wants, and a way back if the address was wrong.
  const shown = data?.code
    ? `<div><p class="human">The link's page asks for this code:</p><div class="code-row"><code class="code" id="code">${esc(data.code)}</code><button class="cl-btn cl-btn--sm" type="button" data-copy="${esc(data.code)}" aria-label="Copy the code" hidden>Copy</button></div></div>` : "";
  const acts = data?.email && validId
    ? `<div class="acts">${checkNow}<a class="cl-btn cl-btn--sm cl-btn--ghost retry" href="/oauth/consent?authorization_id=${esc(encodeURIComponent(id))}&amp;change=1">Use another address</a></div>`
    : checkNow;
  // The page reloads itself while it waits, which clears a selection, so a button copies the code. It takes JavaScript to work.
  let mark, h1, lead, extra = "", title, kind = "Sign-in", script = shown ? `document.querySelectorAll('.code-row [hidden]').forEach(function(b){b.hidden=false});${COPY_JS}` : "";
  switch (state) {
    case "check_email":
      mark = `<div class="badge">${ICON.mail}</div>`; h1 = "Check your email"; title = "Check your email";
      lead = `We sent a sign-in link to ${data.email ? `<strong>${esc(data.email)}</strong>` : "your inbox"}. Open it on any device.`;
      extra = shown + live("This page updates after you allow it there.") + acts;
      break;
    case "waiting":
      mark = `<div class="badge">${ICON.wait}</div>`; h1 = "Waiting for confirmation"; title = "Waiting for confirmation";
      lead = data?.code ? `Click the link we sent to <strong>${esc(data.email)}</strong> to finish connecting. If it isn't in your inbox, check spam.`
        : "Finish signing in to connect.";
      extra = shown + live("Checking automatically.") + acts;
      break;
    case "elsewhere":
      mark = `<div class="badge">${ICON.wait}</div>`; h1 = "Open in another window"; title = "Open in another window";
      lead = "This sign-in was started in another browser window. Finish it there, or start connecting again from your app.";
      break;
    case "link_open":
      mark = `<div class="badge">${ICON.shield}</div>`; h1 = "Sign in to Clyde?"; title = "Sign in";
      lead = "Continue only if you asked for this email in the last few minutes.";
      extra = linkForm(data?.link, "", "Continue") + note("Didn't ask for it? Close this page and nothing happens.");
      script = ALLOW_JS;
      break;
    case "install_code":
      kind = "Install";
      mark = `<div class="badge">${ICON.shield}</div>`; h1 = "Connect this computer?"; title = "Connect a computer";
      lead = `A computer that calls itself <strong>${esc(data?.computer)}</strong> asked to use your Clyde. It could read and write all your notes.`;
      extra = linkForm(data?.link, codeField("Code from your terminal", data, TERMINAL_CODE), "Connect it");
      script = ALLOW_JS;
      break;
    case "install_done":
      kind = "Install";
      mark = stamp("ok", "Signed in", date); h1 = "Signed in"; title = "Signed in";
      lead = "Go back to your terminal. It finishes on its own.";
      break;
    case "install_over":
      kind = "Install";
      mark = stamp("warn", "Ended", date); h1 = "Install not connected"; title = "Install not connected";
      lead = esc(sentence(data?.message, "Run the install command again."));
      break;
    case "install_updating":
      kind = "Install";
      mark = `<div class="badge">${ICON.wait}</div>`; h1 = "Clyde is being updated"; title = "Clyde is being updated";
      lead = "This link can't connect a computer right now, and nothing was connected. Press Ctrl-C in your terminal. Run the install command again in a few minutes.";
      break;
    case "link_busy":
      mark = `<div class="badge">${ICON.wait}</div>`; h1 = "Try again in a minute"; title = "Try again";
      lead = "Clyde's sign-in server is busy. Your link still works.";
      extra = linkForm(data?.link, data?.kind === "install" ? codeField("Code from your terminal", data, TERMINAL_CODE) : "", "Try again");
      script = ALLOW_JS;
      break;
    case "link_dead":
      mark = stamp("warn", "Expired", date); h1 = "Link expired"; title = "Link expired";
      lead = `This sign-in link expired or was already used. ${NEW_LINK[data?.kind] ?? NEW_LINK.site}`;
      break;
    case "link_bad":
      mark = stamp("bad", "Error", date); h1 = "That link isn't complete"; title = "Link not complete";
      lead = "It's missing a part, or doesn't lead to Clyde. Open it from the email again, or ask for a new one.";
      break;
    case "connected":
      mark = stamp("ok", "Approved", date); h1 = "Connected"; title = "Connected";
      lead = `${app("Your app")} is connected to Clyde.`;
      // R74: past the free tier's last seat, the app connects but its tools don't work yet.
      extra = data?.free_full
        ? note("This account has no free seat, so Clyde's tools won't work in it. Anything you saved before is still there to read.")
        : note("Close this tab and return to your app.");
      break;
    case "refused":
      mark = stamp("bad", "Refused", date); h1 = "Connection refused"; title = "Connection refused";
      lead = `${app("This client")} wasn't connected. Nothing was shared.`;
      extra = note(`The callback URL${data?.callback ? ` <code>${esc(data.callback)}</code>` : ""} didn't match a supported app or localhost. Clyde refused it and logged the attempt.`);
      break;
    case "confirm_allow": {
      kind = "Authorization";
      mark = `<div class="badge">${ICON.shield}</div>`; h1 = `Allow ${app("this app")} to use your Clyde?`; title = "Allow access";
      const host = data?.callback_host ? `<code>${esc(data.callback_host)}</code>` : "this app";
      lead = `${data?.email ? `Signed in as <strong>${esc(data.email)}</strong>. ` : ""}Approve only if you meant to connect to ${host}.`;
      const details = [
        data?.client ? `<p><strong>App:</strong> ${esc(data.client)}</p>` : "",
        data?.callback ? `<p><strong>Callback:</strong> <code>${esc(data.callback)}</code></p>` : "",
        `<p><strong>Access:</strong> Read and write your Clyde notes and quests</p>`,
      ].filter(Boolean).join("");
      const action = `/oauth/approve?authorization_id=${esc(encodeURIComponent(id))}`;
      const field = data?.needs_code
        ? codeField("Code from the window that asked", data, "Only type a code you see in your own window. If someone sent or read you one, press Deny.")
        : data?.error ? `<p class="cl-error" role="alert">${esc(data.error)}</p>` : "";
      extra = `<div class="cl-well">${details}</div><form class="ask" id="allow" method="post" action="${action}">
<input type="hidden" name="decision_token" value="${esc(String(data?.decision_token ?? ""))}">${field}
<button class="cl-btn cl-btn--primary cl-btn--lg cl-btn--block" type="submit" name="decision" value="allow">Allow ${esc(data?.client || "app")}</button>
<button class="cl-btn cl-btn--ghost cl-btn--lg cl-btn--block" type="submit" name="decision" value="deny" formnovalidate>Deny</button></form>`;
      script = ALLOW_JS;
      break;
    }
    case "ask_email": {
      mark = `<div class="badge">${ICON.mail}</div>`; h1 = "Sign in to Clyde"; title = "Sign in";
      const providers = Array.isArray(data?.providers) ? data.providers.filter((x) => x === "google" || x === "github") : [];
      const names = providers.map((pr) => pr === "google" ? "Google" : "GitHub");
      lead = names.length
        ? `Sign in with ${names.join(" or ")}, or enter your email for a one-time link.`
        : "Enter your email and Clyde sends you a one-time sign-in link.";
      // The provider buttons are design/auth.mjs's. Each starts /oauth/provider for this same request.
      const social = providerBlock(providers, (pr) => `/oauth/provider?authorization_id=${esc(encodeURIComponent(id))}&amp;provider=${pr}`);
      // R80: with Turnstile on, the button waits for its token (Cloudflare's callbacks), says what it's waiting for, and
      // locks again if the token expires or errors. A password sign-in needs no token. A failed try comes back here with
      // the address kept and the reason above the form.
      const human = Boolean(data?.turnstile_site_key);
      const hasErr = Boolean(data?.error);
      const typed = typeof data?.email === "string" ? ` value="${esc(data.email)}"` : "";
      extra = `${social}<form class="ask" id="ask" method="post" action="/oauth/consent?authorization_id=${esc(encodeURIComponent(id))}">
${hasErr ? `<p class="cl-error" id="ask-error" role="alert" tabindex="-1">${esc(data.error)}</p>` : ""}
<div class="cl-field${hasErr ? " is-error" : ""}"><label for="email">Email</label><input class="cl-input" id="email" type="email" name="email" autocomplete="email" required${hasErr ? ' aria-describedby="ask-error" aria-invalid="true"' : " autofocus"} placeholder="you@example.com"${typed}></div>
<details class="cl-field"><summary>Have a password?</summary><div class="cl-field"><label for="password">Password</label><div class="cl-pw-wrap"><input class="cl-input" id="password" type="password" name="password" autocomplete="current-password"><button type="button" class="cl-btn cl-btn--sm" id="toggle-pw" aria-pressed="false" aria-label="Show password">Show</button></div></div></details>
${human ? `<div class="cf-turnstile" data-sitekey="${esc(data.turnstile_site_key)}" data-callback="clydeHuman" data-expired-callback="clydeNotYet" data-error-callback="clydeCheckFailed" data-refresh-expired="auto"></div>
<p class="human" id="human" role="status" aria-live="polite">Checking you're a person…</p>` : ""}
<button class="cl-btn cl-btn--primary cl-btn--lg cl-btn--block" id="send" type="submit"${human ? " disabled" : ""}>Send sign-in link</button></form>${human
        ? `<script nonce="${nonce}" src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>` : ""}`;
      script = ASK_JS;
      break;
    }
    case "closed":
      mark = stamp("warn", "Closed", date); h1 = "Sign-ups are closed"; title = "Sign-ups closed";
      // An emailed link opened after a close lands here too, so this can't say what was sent or made.
      lead = "Clyde isn't taking new accounts right now.";
      break;
    case "no_seat":
      mark = stamp("warn", "No seat", date); h1 = "No free seat"; title = "No free seat";
      lead = esc(sentence(data?.message, "No free accounts are open right now."));
      break;
    case "blocked":
      mark = stamp("bad", "Not available", date); h1 = "Not available in your region"; title = "Not available";
      lead = esc(sentence(data?.message, "Connection canceled."));
      extra = note("Clyde isn't available in the EU, EEA, UK, Switzerland, or Quebec yet.");
      break;
    case "subscribed":
      kind = "Subscription";
      mark = stamp("ok", "Paid", date); h1 = "Subscription active"; title = "Subscribed";
      lead = "Your Clyde plan is active. Paid limits apply within a minute.";
      extra = note("Close this tab and return to your app.");
      break;
    case "denied":
      mark = stamp("warn", data?.client ? "Denied" : "Cancelled", date);
      h1 = data?.client ? "Connection denied" : "Sign-in cancelled";
      title = data?.client ? "Connection denied" : "Sign-in cancelled";
      lead = data?.client
        ? `${app("This app")} wasn't connected. Nothing was shared.`
        : esc(sentence(data?.message, "Sign-in was cancelled at the provider. Nothing was shared."));
      break;
    case "expired":
      mark = stamp("warn", "Expired", date); h1 = "Link expired"; title = "Link expired";
      lead = "Sign-in links work once and expire after 15 minutes. Start again from your app.";
      break;
    default:
      mark = stamp("bad", "Error", date); h1 = "Sign-in failed"; title = "Sign-in failed";
      lead = esc(sentence(data?.message));
  }
  // A provider sign-in that failed or was cancelled goes back to this request's own sign-in page, never anywhere else.
  if (data?.reopen === true && validId) {
    extra += `<a class="cl-btn cl-btn--lg retry" href="/oauth/approve?authorization_id=${esc(encodeURIComponent(id))}">Try again</a>`;
  } else if (data?.retry === true && validId) {
    extra += `<a class="cl-btn cl-btn--lg retry" href="/oauth/consent?authorization_id=${esc(encodeURIComponent(id))}">Back to sign-in</a>`;
  } else if ((state === "refused" || state === "expired") && data?.retry !== true) {
    extra += `<a class="cl-btn cl-btn--ghost retry" href="https://heyclyde.me/docs">Open setup docs</a>`;
  }
  const body = `<a class="cl-skip" href="#main">Skip to content</a><header class="bar center wrap">${WORDMARK}</header>
<main id="main" tabindex="-1" class="sign"><section class="cl-sheet ticket"><div class="ticket-head"><span class="cl-label">${kind}</span><span class="cl-label">memory.heyclyde.me</span></div>
<div class="ticket-body">${mark}<h1 class="cl-title-1">${h1}</h1><p class="cl-lead">${lead}</p>${extra}</div></section></main>${footer}`;
  return shell({ nonce, title: `${title} · Clyde`, css: SIGN_CSS + AUTH_CSS, body, script });
}

// ---- Connect your apps ----

// Official marks from each company's own press kit or site (memory/design/APP-LOGOS.md). Wen chose to show them all on
// 2026-11-16. The OpenAI marks switch light and dark inside the SVG. Grok's comes as two files.
export const APP_LOGO = {
  "agent-setup": ["/_clyde/brand/clyde-mark-light.svg", "/_clyde/brand/clyde-mark-dark.svg"],
  claude: ["/_clyde/apps/claude.svg"], "claude-code": ["/_clyde/apps/claude-code.svg"], codex: ["/_clyde/apps/codex.svg"],
  chatgpt: ["/_clyde/apps/chatgpt.svg"], gemini: ["/_clyde/apps/gemini.svg"], antigravity: ["/_clyde/apps/antigravity.svg"],
  grok: ["/_clyde/apps/grok.svg", "/_clyde/apps/grok-dark.svg"],
  other: ["/_clyde/brand/clyde-mark-light.svg", "/_clyde/brand/clyde-mark-dark.svg"],
};
const MONO = { claude: "C", "claude-code": "&gt;_", codex: "&gt;_", gemini: "G", antigravity: "Ag", chatgpt: "G" };
export const appLogo = (slug, size = 24) => {
  const files = APP_LOGO[slug];
  if (!files) return `<span class="mono-tile" aria-hidden="true">${MONO[slug]}</span>`;
  const [light, dark] = files;
  return dark ? themed(light, dark, "", size, size) : `<img src="${light}" alt="" width="${size}" height="${size}">`;
};

// The hooks are what make Clyde stick (R78), so every coding app's card carries its own hook config in full: the file, the
// entries, the gate and the memory-file guard, and the switch that turns the app's own memory off. Chat apps have no hooks,
// and their cards say so.
const HOOKS_BY = Object.fromEntries(HOOK_APPS.map((h) => [h.app, h]));
export const hookCfg = (app, where) => {
  const h = HOOKS_BY[app];
  return `<div class="hook-note"><span class="k">${esc(h.app)} hooks (required):</span> ${esc(h.memory)} ${esc(h.blocks)}</div>` +
    copyPre(where ?? h.where, h.config) + (h.extra ? copyPre(h.extra[0], h.extra[1]) : "");
};
const REGISTER = (who) => `<li><span><span class="k">Register first:</span> ${who} <code>register_agent</code> (name, context, surface, description, computer, type, projects) before anything else.`;
const NO_HOOKS = (app) => `<li><span><span class="k">No hooks:</span> ${app} has no hook system, so Clyde's server instructions carry it. Optional backup: paste the <a href="https://heyclyde.me/docs#instructions">Clyde rule</a>`;
/** Coding apps: each card's hook configs, by the apps in HOOK_APPS it covers. hook_cards_test.ts checks every one. */
export const CARD_HOOKS = {
  "agent-setup": ["Claude Code", "Codex", "Gemini CLI", "Antigravity"], "claude-code": ["Claude Code", "Codex"],
  antigravity: ["Antigravity"], "antigravity-cloud": ["Antigravity"], gemini: ["Gemini CLI"], other: ["Claude Code"],
};
export const CHAT_CARDS = ["claude-ai", "grok", "chatgpt"];

const APPS = [
  {
    id: "agent-setup", logo: "agent-setup", name: "Let your agent set it up", sub: "Claude Code, Codex, Antigravity, and Gemini CLI", tag: "Full setup", sticky: true,
    body: `<ol class="steps">${REGISTER("The agent calls")} The hooks refuse every other tool until it does.</span></li>
<li><span><span class="k">Install:</span> Paste the prompt below into your coding agent. It runs <code>${INSTALL}</code>, which connects Clyde as <code>clyde</code> in every coding app, signs in with an email link, installs <code>${HOOK_PATH}</code>, merges the hooks, and turns off each app's own memory.</span></li>
<li><span><span class="k">Hooks (required):</span> The prompt carries every app's hook config, shown below, and the agent checks each file holds them once.</span></li>
<li><span><span class="k">Gate check:</span> A new task's first tool call is refused once, so the agent calls <code>recall</code> or goes on without it, and writes to the app's own memory files are always refused.</span></li>
<li><span><span class="k">Confirm:</span> After the restart, the agent registers, calls <code>recall</code>, and saves a first note with <code>remember</code> so a note ID returns.</span></li>
<li><span><span class="k">Restart:</span> Restart every app (in ChatGPT desktop, open <span class="k">Settings → Coding → Hooks → User config</span> and click <span class="k">Trust all</span>, or run <code>/hooks</code> once in Codex CLI).</span></li></ol>
${copyPre("Paste into your coding agent", AGENT_SETUP_PROMPT)}
${CARD_HOOKS["agent-setup"].map((a) => hookCfg(a)).join("\n")}
<details class="app-fold"><summary>Pre-restart check via ~/.config/memory/token</summary>${copyPre("Confirm register_agent + first memory", CLYDE_VERIFY_SH)}</details>`,
  },
  {
    id: "claude-ai", logo: "claude", name: "Claude", sub: "claude.ai, Cowork, and mobile", tag: "Connector",
    body: `<ol class="steps">${REGISTER("Once the connector is on, the first thing Claude does is call")}</span></li>
<li><span><span class="k">MCP:</span> Open <span class="k">Settings → Connectors → Add custom connector</span> and paste the URL below.</span></li>
<li><span><span class="k">Login:</span> Click <span class="k">Add</span>, click <span class="k">Connect</span>, open the sign-in link in your email, and type the code from the window that asked.</span></li>
${NO_HOOKS("Claude on the web")} into <span class="k">Settings → Profile → Personal preferences</span>.</span></li>
<li><span><span class="k">Confirm:</span> Ask Claude to save a first note with <code>remember</code> so a note ID returns.</span></li>
<li><span><span class="k">Restart:</span> Open a new chat so Clyde loads.</span></li></ol>${copyBox(MCP_URL, "Copy Claude MCP server URL")}`,
  },
  {
    id: "antigravity", logo: "antigravity", name: "Antigravity", sub: "Desktop App, IDE, and CLI", tag: "MCP + hooks",
    body: `<ol class="steps">${REGISTER("The agent calls")} The hooks refuse every other tool until it does.</span></li>
<li><span><span class="k">Install:</span> Run <code>${INSTALL}</code>. It merges <code>clyde</code> into <code>~/.gemini/config/mcp_config.json</code>, installs <code>${HOOK_PATH}</code>, and merges the hooks below into <code>~/.gemini/config/hooks.json</code>.</span></li>
<li><span><span class="k">Login:</span> Refresh <span class="k">MCP Servers</span> in Antigravity, click the sign-in link in your email, and type the code from the window that asked.</span></li>
<li><span><span class="k">Hooks (required):</span> These exact entries, once each. By hand: install the script with the second command and merge them yourself, removing any hard per-step hook.</span></li>
<li><span><span class="k">Confirm:</span> After the restart, the agent registers, calls <code>recall</code>, and saves a first note with <code>remember</code> so a note ID returns.</span></li>
<li><span><span class="k">Restart:</span> Restart Antigravity (or check <span class="k">Customizations → Hooks</span>) so the hooks take over.</span></li></ol>
${copyBox(INSTALL, "Copy Antigravity installer command")}${copyBox(HOOK_INSTALL, "Copy hook script install command")}
${copyPre("~/.gemini/config/mcp_config.json", JSON.stringify({ mcpServers: { clyde: { serverUrl: MCP_URL } } }, null, 2))}
${hookCfg("Antigravity")}`,
  },
  {
    id: "grok", logo: "grok", name: "Grok", sub: "grok.com", tag: "Connector",
    body: `<ol class="steps">${REGISTER("Once the connector is on, the first thing Grok does is call")}</span></li>
<li><span><span class="k">MCP:</span> Open <a href="https://grok.com/connectors" rel="noopener noreferrer" target="_blank">grok.com/connectors</a>, choose <span class="k">Custom</span>, and paste the URL.</span></li>
<li><span><span class="k">Login:</span> Click <span class="k">Connect</span>, open the sign-in link in your email, and type the code from the window that asked.</span></li>
${NO_HOOKS("Grok")} into <span class="k">Customize Grok</span>.</span></li>
<li><span><span class="k">Confirm:</span> Ask Grok to save a first note with <code>remember</code> so a note ID returns.</span></li>
<li><span><span class="k">Restart:</span> Open a new Grok chat so Clyde loads.</span></li></ol>${copyBox(MCP_URL, "Copy Grok MCP server URL")}`,
  },
  {
    id: "other", logo: "other", name: "Other agents", sub: "Anything that speaks MCP", tag: "Remote MCP",
    body: `<ol class="steps">${REGISTER("The agent calls")}</span></li>
<li><span><span class="k">MCP:</span> Add a remote MCP server with this URL.</span></li>
<li><span><span class="k">Login:</span> Click the sign-in link in your email and type the code from the window that asked, or send <span class="k">Authorization: Bearer</span> plus <code>~/.config/memory/token</code> on headless hosts.</span></li>
<li><span><span class="k">Hooks (required where it has them):</span> Install the script with the command below. A client with Claude Code-style hooks takes this config as is. One with no hooks has only Clyde's server instructions.</span></li>
<li><span><span class="k">Confirm:</span> Call <code>recall</code> and save a first note with <code>remember</code> to confirm a note ID returns.</span></li>
<li><span><span class="k">Restart:</span> Restart your client so MCP and hooks load.</span></li></ol>
${copyPre("mcp.json", JSON.stringify({ mcpServers: { clyde: { url: MCP_URL } } }, null, 2))}
${copyBox(HOOK_INSTALL, "Copy hook script install command")}
${hookCfg("Claude Code", "Your client's hook config (Claude Code format)")}`,
  },
  {
    id: "claude-code", logo: "claude-code", name: "Claude Code and Codex", sub: "Claude Code (CLI and the desktop app's Code tab) and Codex (CLI and app)", tag: "CLI + hooks",
    body: `<ol class="steps">${REGISTER("In each app, the agent calls")} The hooks refuse every other tool until it does.</span></li>
<li><span><span class="k">MCP &amp; login:</span> Run the one command below, open the email sign-in link and type the code from your terminal. It connects Clyde's MCP server as <code>clyde</code>, installs <code>${HOOK_PATH}</code>, merges the hooks, and turns off each app's own memory. On a work machine, run <code>${WORK_INSTALL}</code> instead, so no prompt text is sent.</span></li>
<li><span><span class="k">Hooks (required):</span> These exact entries, once each. By hand: install the script with the second command and merge them yourself.</span></li>
<li><span><span class="k">Gate:</span> On a new task the first call of a tool other than <code>recall</code> is refused once, so the agent recalls or goes on without it, and writes to the app's own memory files are always refused.</span></li>
<li><span><span class="k">Confirm:</span> After the restart, the agent registers, calls <code>recall</code>, and saves a first note with <code>remember</code> so a note ID returns.</span></li>
<li><span><span class="k">Restart:</span> Restart Claude Code. In ChatGPT desktop open <span class="k">Settings → Coding → Hooks → User config</span> and click <span class="k">Trust all</span> (or run <code>/hooks</code> once in Codex CLI).</span></li></ol>
${copyBox(INSTALL, "Copy Claude Code and Codex installer command")}${copyBox(HOOK_INSTALL, "Copy hook script install command")}
${hookCfg("Claude Code")}
${hookCfg("Codex")}`,
  },
  {
    id: "gemini", logo: "gemini", name: "Gemini app and CLI", sub: "gemini.google.com and Gemini CLI", tag: "App + hooks",
    body: `<ol class="steps">${REGISTER("Gemini calls")} In Gemini CLI the hooks refuse every other tool until it does.</span></li>
<li><span><span class="k">MCP:</span> On web, open <span class="k">Settings → Connected Apps</span> and add the URL (Google AI Ultra or US account). In Gemini CLI, run <code>${INSTALL}</code>, which installs the <code>clyde</code> extension with its hooks.</span></li>
<li><span><span class="k">Login:</span> Click the one-time sign-in link in your email and type the code from the window that asked.</span></li>
<li><span><span class="k">Hooks:</span> Gemini on the web has no hook system, so Clyde's server instructions carry it there. Gemini CLI's hooks are required: these exact entries, in the extension or in <code>~/.gemini/settings.json</code>, never both.</span></li>
<li><span><span class="k">Confirm:</span> Ask Gemini to call <code>recall</code> and save a first note with <code>remember</code> so a note ID returns.</span></li>
<li><span><span class="k">Restart:</span> Restart Gemini CLI (or open a new web chat) so hooks load.</span></li></ol>
${copyBox(MCP_URL, "Copy Gemini MCP server URL")}${copyBox(INSTALL, "Copy Gemini CLI installer command")}${copyBox(HOOK_INSTALL, "Copy hook script install command")}
${hookCfg("Gemini CLI")}`,
  },
  {
    id: "chatgpt", logo: "chatgpt", name: "ChatGPT", sub: "chatgpt.com", tag: "Custom connector",
    body: `<ol class="steps">${REGISTER("Once the connector is on, the first thing ChatGPT does is call")}</span></li>
<li><span><span class="k">MCP:</span> Turn on developer mode in <span class="k">Settings → Apps &amp; Connectors</span> and add the URL (or in ChatGPT desktop open <span class="k">Settings → Integrations → Plugins → MCPs</span>, click <span class="k">Add</span>, then <span class="k">Add MCP server</span> with Streamable HTTP).</span></li>
<li><span><span class="k">Login:</span> Connect, click the sign-in link in your email, and type the code from the window that asked.</span></li>
${NO_HOOKS("ChatGPT")} into <span class="k">Settings → Personalization → Custom instructions</span>.</span></li>
<li><span><span class="k">Confirm:</span> Ask ChatGPT to save a first note with <code>remember</code>.</span></li>
<li><span><span class="k">Restart:</span> Start a new chat so Clyde loads.</span></li></ol>${copyBox(MCP_URL, "Copy ChatGPT MCP server URL")}`,
  },
  {
    id: "antigravity-cloud", logo: "antigravity", name: "Antigravity cloud", sub: "Headless cloud environments", tag: "Token + hooks",
    body: `<ol class="steps">${REGISTER("The cloud agent calls")} The hooks refuse every other tool until it does.</span></li>
<li><span><span class="k">MCP &amp; login:</span> Run the installer on a local machine first, copy <code>~/.config/memory/token</code> to cloud secrets (never git), and add <code>mcp_config.json</code>.</span></li>
<li><span><span class="k">Hooks (required):</span> Install the script with the command below and add these exact entries as <code>.agents/hooks.json</code>.</span></li>
<li><span><span class="k">Confirm:</span> The cloud agent calls <code>recall</code> and saves a first note with <code>remember</code> to confirm the token works.</span></li>
<li><span><span class="k">Restart:</span> Start a fresh cloud session so MCP and the workspace hooks load together.</span></li></ol>
${copyPre("mcp_config.json", JSON.stringify({ mcpServers: { clyde: { serverUrl: MCP_URL, headers: { Authorization: "Bearer <your device token>" } } } }, null, 2))}
${copyBox(HOOK_INSTALL, "Copy hook script install command")}
${hookCfg("Antigravity", ".agents/hooks.json")}`,
  },
];

/** Apps nobody has connected to Clyde yet (no sessions from them as of 16 Nov 2026). They show a red asterisk. */
export const SOON = new Set(["gemini", "grok", "chatgpt"]);
export const soon = (slug) => SOON.has(slug) ? '<span class="soon" aria-hidden="true">*</span><span class="cl-sr-only"> (work in progress)</span>' : "";
export const SOON_NOTE = `<p class="soon-note"><span class="soon" aria-hidden="true">*</span> Work in progress: Clyde is still finishing this integration.</p>`;
export const WORKS = [["claude", "Claude"], ["claude-code", "Claude Code"], ["codex", "Codex"], ["gemini", "Gemini"], ["antigravity", "Antigravity"], ["grok", "Grok"], ["chatgpt", "ChatGPT"]];

export const SCENE = `<div class="scene" aria-label="The same Clyde note showing up in Claude and in Gemini">
<div class="win w1"><div class="win-top"><i class="dots"></i>Claude<span>chat</span></div><div class="body">
<div class="ask">Plan dinners for this week.</div><p class="say">You, to ChatGPT, 3 weeks ago: "I'm vegetarian. I've said this four times."</p>
<article class="cl-card cl-memory"><div class="cl-memory__top"><span class="cl-chip">Preference</span><span class="cl-state cl-state--settled">Settled</span><span class="cl-memory__conf">97% sure</span></div>
<h3 class="cl-memory__title">You're vegetarian. You called the last chicken recipe "a personal attack."</h3>
<div class="cl-prov"><span class="cl-prov__who">juniper</span><span>ChatGPT</span><span class="cl-prov__sep">/</span><span>phone</span><span class="cl-prov__sep">/</span><span>3 w ago</span></div></article>
<span class="via">${MARK(16)}from clyde</span></div></div>
<div class="win w2"><div class="win-top"><i class="dots"></i>Gemini<span>phone</span></div><pre><b>›</b> make the grocery list
<i>clyde</i> recall "diet" <b>→</b> 1 note
  Vegetarian. Chicken is "a personal attack."
<b>›</b> tofu, chickpeas, halloumi. no chicken.</pre></div></div>`;

/** One app from APPS by id: its logo slug, its name with the red asterisk when it's in SOON, and its install steps.
 * The picker on heyclyde.me's home page shows these, so the steps are written once. */
export const appSteps = (id) => { const a = APPS.find((x) => x.id === id); return { id, logo: a.logo, name: esc(a.name) + soon(a.logo), body: a.body }; };

/** One card per app with its install steps. The connect page and heyclyde.me/docs both show them in a mosaic. */
export const appCards = () => APPS.map((a) => `<article class="${a.sticky ? "cl-sticky" : "cl-card"} app" data-app="${a.id}" id="${a.id}"><div class="app-head"><span class="app-logo">${appLogo(a.logo)}</span>
<div><h3 class="cl-title-3">${esc(a.name)}${soon(a.logo)}</h3><p class="sub">${esc(a.sub)}</p></div><span class="cl-chip${a.sticky ? " cl-chip--carbon" : ""}">${esc(a.tag)}</span></div>${a.body}</article>`).join("\n");

export function homePage(nonce) {
  const cards = appCards();
  const works = WORKS.map(([slug, name]) => `<li>${APP_LOGO[slug] ? appLogo(slug, 20) : ""}${name}${soon(slug)}</li>`).join("");
  const body = `<a class="cl-skip" href="#main">Skip to content</a><header class="bar wrap">${WORDMARK}<nav class="topnav" aria-label="Primary"><a href="https://heyclyde.me/">Home</a><a href="#apps">Apps</a><a href="https://heyclyde.me/docs#hooks">Hooks</a><a href="#how">How it works</a></nav>
<span class="cl-status" id="status" role="status" aria-atomic="true">Checking</span></header>
<main id="main" tabindex="-1">
<section class="hero wrap"><div class="hero-text"><span class="cl-label">Get Clyde</span>
<h1 class="cl-display">Connect your <em class="cl-scribble">apps</em></h1>
<p class="cl-lead">Add one MCP URL to each app, then sign in with the link Clyde emails you. New here? <a class="cl-link" href="https://heyclyde.me/invite">Create your account</a> first.</p>
<div class="cl-sticky cl-sticky--tilt hero-note"><b>Use with caution.</b> Put normal context and preferences in it.</div>
<div class="cta"><a class="cl-btn cl-btn--primary cl-btn--lg" href="#apps">Pick your app</a><a class="cl-btn cl-btn--ghost cl-btn--lg" href="https://heyclyde.me/docs#hooks">Set up hooks</a></div>
<div class="works"><span class="cl-label">Connects to</span><ul>${works}</ul>${SOON_NOTE}</div></div><div class="hero-art">${SCENE_IMG("relay", "Clyde passing a sticky note from a chat window to a terminal", 484, 280)}</div></section>
<section class="wrap" id="apps"><div class="apps-head"><div class="section"><span class="cl-label">Connect</span><h2 class="cl-title-1">Pick your app</h2>
<p class="cl-lead">Every supported app takes the same URL or one terminal installer.</p></div>
<div class="cl-field"><span class="cl-field__label">Server URL</span>${copyBox(MCP_URL, "Copy MCP server URL")}</div></div>
<div class="apps">${cards}</div></section>
<section class="wrap" id="how"><div class="section"><span class="cl-label">Authentication</span><h2 class="cl-title-1">OAuth + magic link</h2></div>
<ol class="how">
<li>Paste the URL or run the installer. Apps register via OAuth, or the installer saves a device token. No manual API key needed.</li>
<li>Enter your email and open the sign-in link Clyde sends you, on your phone or computer. Type the code from your terminal or sign-in window there.</li>
<li>Clyde refuses callbacks from anything except Claude, ChatGPT, Antigravity, Gemini, Grok, or localhost.</li>
</ol></section></main>${footer}`;
  return shell({ nonce, title: "Connect · Clyde", css: HOME_CSS, body, script: COPY_JS + STATUS_JS });
}
