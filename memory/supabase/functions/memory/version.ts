// Two versions, one for each thing that can change under a client. Both are a date and a serial, YYYYMMDD.N. No Deno
// APIs here, so the tests import this file under node.
//
// SERVER_VERSION also covers, since R67, what chat apps that render cards read: the card links, resources and HTML.
//
// CLIENT_VERSION covers the client files computers update themselves from: client/memory-hook, install.sh, the two hook
// configs, the public key, the Gemini CLI and Antigravity files (R45), and clyde-hook.sh with its gate shim, rule and
// Antigravity hooks (R78). A computer whose hook is behind it replaces them. SERVER_VERSION covers the MCP tools and
// the server instructions, which every client reads fresh at initialize, so editing a tool description needs no update
// on any computer and bumps only this one.
//
// Each is pinned to the hash of its surface: version.test.ts fails unless the surface on disk hashes to the entry for the
// current version, no two versions share a hash, and no entry that main already has changed. After a bump, add an entry
// with the hash the failing test prints. deploy.sh runs that guard before it deploys.
export const CLIENT_VERSION = "20270101.1";
export const SERVER_VERSION = "20270101.4";

/** Every client version that was released, oldest first, with the day it was. A client is expired only when it is behind
 * a version released more than the cutoff ago, so a new release can never expire a client on the day it ships.
 * Add the new CLIENT_VERSION here in the same change that bumps it. */
export const CLIENT_RELEASES: { version: string; released: string }[] = [
  { version: "20261102.1", released: "2026-11-02" },
  { version: "20261115.1", released: "2026-11-15" },
  { version: "20261117.1", released: "2026-11-17" },
  { version: "20261117.2", released: "2026-11-17" },
  { version: "20261117.3", released: "2026-11-17" },
  { version: "20261117.4", released: "2026-11-17" },
  { version: "20261117.5", released: "2026-11-17" },
  { version: "20261118.1", released: "2026-11-18" },
  { version: "20261118.2", released: "2026-11-18" },
  { version: "20261119.1", released: "2026-11-19" },
  { version: "20261122.1", released: "2026-11-22" },
  { version: "20261122.2", released: "2026-11-22" },
  { version: "20261123.1", released: "2026-11-23" },
  { version: "20261219.1", released: "2026-12-19" },
  { version: "20261219.2", released: "2026-12-19" },
  { version: "20261223.1", released: "2026-12-23" },
  { version: "20261228.1", released: "2026-12-28" },
  { version: "20261228.2", released: "2026-12-28" },
  { version: "20261228.3", released: "2026-12-28" },
  { version: "20261228.4", released: "2026-12-28" },
  { version: "20261229.1", released: "2026-12-29" },
  { version: "20261230.1", released: "2026-12-30" },
  { version: "20261230.2", released: "2026-12-30" },
  { version: "20261230.3", released: "2026-12-30" },
  { version: "20261230.4", released: "2026-12-30" },
  { version: "20261230.5", released: "2026-12-30" },
  { version: "20270101.1", released: "2027-01-01" },
];

/** SHA-256 of the client files at each client version: `{ "20261102.1": "<hash>" }`. Entries are never edited or removed. */
export const CLIENT_SURFACE_HASHES: Record<string, string> = {
  "20270101.1": "24d4e9e3f2bf61089b563eee677e72246bf23b0dc87f6a4a42c7e6324d022dd0",
  "20261230.5": "c7ff273bfe2049ee411ebe4611cbd95f11e21c538d8d520d8be753fc308ec680",
  "20261230.4": "170ec66a36d3e8b38e87ffa982ddd0049c2fee871056df8eb2066d300ec04871",
  "20261230.3": "f25bb13631f817731fbc231426ed9a3ec5a26c01d113c808588e45258ad9683e",
  "20261230.2": "167cf9fb8fb5dc71682a10a6da23855ae31afceb8f3b6c398931de8606113052",
  "20261230.1": "40be3c861d6805e080df65775fca9d23680502bf69914b77c9256285b47cb4a9",
  "20261229.1": "9f4d2ac40e03435821a3cce08cdf4312822f6b4764fe73b9713d161c25c39b60",
  "20261228.4": "8713750d7af31aee4e727121fc188450393328ec4551044c520c12ae87cd2942",
  "20261228.3": "b4cd45af463a66cfc17090eb3230c65919b735c423a224a4551b01f7f14ecb4d",
  "20261228.2": "bc8bd593177aab6cb1d49dbba50d36fd7df53fdd3c70c44298488b3767b52c67",
  "20261228.1": "1c461fd1df5dd93836555339ffc33a3a8b135d7906d2f9f075bc25dbce9c49de",
  "20261223.1": "369c8446aa21536d96d65ce2429f930e09f1e80d31db8b5bca75bb93082870a3",
  "20261219.2": "34db8ad8ac715a36e70c5f10c86078fb601ffd9436ce25787b50cec117ab6a2e",
  "20261219.1": "b66371732aee721bba3d7e8a1b5adc09b8a2d2bec3d4b0901ac5316e699f3ecd",
  "20261123.1": "27df932790a4307f1ca15329bdd942c0245dcc2142ae661eb915bf2e59c4a642",
  "20261122.2": "ff3ad485dbb8cc79a194c6a145103102909759b4ad35184b6578cc7583126323",
  "20261122.1": "6b0a1c5b805ad4a528c5fc70ca3daa5f88dfcb235c43e9de9f40d6b64f691bd9",
  "20261119.1": "de5c63e72988407a38aa121773c3f920d72820699d2f7390696237c2b036332e",
  "20261118.2": "ce7c73c9a66f8bdce4868891ae6887709e8911b05f2c3ec22b46ef4c42789231",
  "20261102.1": "70276f9bf6b6cc030f83e7e46afdc3b02abd42973615d249c433f40415ec89cb",
  "20261115.1": "e1224e98bff182a79adb223a3341793a8eabc0f980e963ba3605c5b1950b7ccb",
  "20261117.1": "28194dd98f0ec4cd38b26ccd8d1bf3d889173f3caafad014edecde5348067c5d",
  "20261117.2": "fe076057a1a60d3f33b26fc236d5ac9183dce56aa8eea7975b37e95f4db1af56",
  "20261117.3": "44f13bbd8d465614ddeb4e1fd7316a1b4af3143760411a6b8887a5bacffbc7c2",
  "20261117.4": "e635f223c07e1eadd0f5d3317c9260b8861da6dab0e124a6fac92cbfba1aaa70",
  "20261117.5": "212cf957d3730bd715f63b2957c98a96feb4370803b9f3d374dece5345bbfbf8",
  "20261118.1": "6fd89dc5e95afbb3f702637ad88705fd179be304f52798f74d3df6f8651af8d3",
};

/** SHA-256 of the MCP tools and server instructions at each server version. Entries are never edited or removed. */
export const SERVER_SURFACE_HASHES: Record<string, string> = {
  "20270101.4": "37a76ecbd74a9e3929244302acc4477ed38e2190f594342ffe2c9afd9a5abe93",
  "20270101.3": "16814c5476419affada28a7a987a8d2b79d7f90ad1d91e27c72874d21cb86d27",
  "20270101.2": "150feeec84b9564defaae7e4a3c34f81d233e27dbc341825b0c3b1b1e174d03a",
  "20270101.1": "7a8f569bd84be1720cadb52f2782897ca01cbcba9c78575635df87a1eb850961",
  "20261230.5": "a26be9cf0ec15dbee47202c53e3c362029ec0b728e183e7bd7ae7d5d130f647f",
  "20261230.4": "34c2f71e97b8bbb00b2ef779c91410e2bad56e6ce3064eafa949f669ea111958",
  "20261230.2": "5b0b5e6870666d59cb3ecba7e8d8a2b5dbbbbf2ed9086a3f8ba597608eb113a0",
  "20261230.1": "9e05d11f79c4a295942d39ffb8ffdea859d76191800be57528554a40a7d27e26",
  "20261229.2": "22c830e2db341a55153d25610c470a4796dfcc3300ba36506f11f6dec294ce6e",
  "20261229.1": "614fa6bc4607e3a790ce6a117dbf610f95f7d84ee40fbb95b3b27537f534fc8e",
  "20261228.2": "01644a69cb3e0dc19bc0a6dfae8e5e4d8c139589f0883ba7f92ba911f9d7bcb5",
  "20261228.1": "c1d67509f30ebbdb8cfb0cc2c419465272d1c09e8b269c715f57df8fdb9c1dff",
  "20261223.1": "d63583e8d6c8b3219fb76f3c2ab49183fae9f6429dadc3296148ee9fd84aca39",
  "20261219.7": "976073574712ba33e3f95833c3dcb0a2e714c500d7a76ad9af16c81f27cd37a9",
  "20261219.6": "82cf8f53377d244a48c9e55f1a060c30ab9a14c24a44e945f1bc66419cdaa65b",
  "20261219.5": "434c739a624e531238738919a2b7fd0ee756dddb054c480d40e9fbe09944eaba",
  "20261219.4": "3a5dcdb7d0c1c31ccce36208eed8890d5658092314ef7e0ed5daac8a5e03eb3d",
  "20261219.3": "a463d32f7092bda3b046150b37c93512721ca28b101e00e69270f706f7d59d90",
  "20261219.2": "1dcfe621a5a09a78eb8ddcd6afd880754a2dbe3574191868f538f045156f068e",
  "20261219.1": "949ef821ec8f5d31a3cc57096f6b970ee943cf1a6207d16cdd02f3b7e7dc937b",
  "20261126.2": "d407eeda5a1176f8a7f9c6d038d9fff6ca618ce52148ce2cab9cceb621d92229",
  "20261126.1": "9d2d3959ef58c9f05e9c8d492ae3a0c40c48fd04199e05f93f038ef6c7a35740",
  "20261123.4": "ba0a9631cdd68a365f0dfc434a0b88fabc739a129239a9d8cb81178101fb1423",
  "20261123.3": "0881ac1d40b9a2135ee442c56037071ffcca7f7dd0ab332a81aa7f73939f7a25",
  "20261123.2": "ac7d1497a9347dfbd4bfeafa198efb1e893f5b61f94b536bd9065feba753bca0",
  "20261123.1": "ab58efcc1f48537ae97aa1739357b277a1cec659afaf83c3e59c5efce9317d6a",
  "20261122.3": "84e99b55093fede431921b3920feaf56744d9add1a5f0269ea81fd6b9f25399b",
  "20261122.2": "a23d7ee4a09db0eed6597238afbf06e126cf70d41e7dd2832113f002b2bd86f1",
  "20261122.1": "5925bf9937a81d67210ff3bd8f758a86a12491b59c81d3e59182e59064b686c8",
  "20261118.5": "112fb7bbe6c89b07ca03a72a65fdce1e031b2f90c5f573444b1e5c5f6fa89048",
  "20261118.4": "231c153806b5b3764a722358bfed7cf235410e9ebc19dce2bb947bcb266f7557",
  "20261118.3": "2cbef010c4a9700128e9fa2d63d61a3ae3077f882f510c1da4118ee913d93a2e",
  "20261118.2": "306b9f793b9cc84f9b484641c5f9fb84d447a2035bbcad45e1380add0896717c",
  "20261118.1": "013980225a3457aa9ded80040f9b979462319c762be3ac1300fed9fc40dc7ee5",
  "20261102.1": "3939a99db140e32c8c8771ac7d36472cedfbd0e26ca075e709881c5e315895eb",
  "20261103.1": "f9f639d4b34c74d0d72724a7b9f5562187298de3b3dfe9d7897215ef09469e42",
  "20261103.2": "0b8f702e199b78808e19240efd80211e5621509e70be3ffef285c5c9214b542e",
  "20261103.3": "d931bc8fba6f779e8fece3ceb2936a07e243e242e96576a8f70e4b7a994993ed",
  "20261103.4": "21e4af40659e013adbc72dea2915b862646927957b1e2918260a429fa140e2d4",
  "20261103.5": "0851f7bd157b591987c9fdde99e16a88cb1a82e5d20f8f9a67b203c53cd72df9",
  "20261104.1": "3d7449c7158e88d770c8b285e50e1a596f5f496ded659e0ce852b03f1df7e92f",
  "20261115.1": "f4446bde0480e1f30931efaa9b25f111690b7ebbc7837953041177c70fb20942",
  "20261115.2": "ed27bbb75e5ec839eec8fc2a762d6e0d36ae46ea4c8024b04f004e97a236ff55",
  "20261115.3": "b20d400d5763709a2c339674f0370da85ac4a1443f802b8f0bf00326d9d6ecc8",
  "20261115.4": "5869e57299cb1b166ec967649248e34367be3c318dbd065deaf0291c614af5c9",
  "20261115.5": "23e3b0d085953ec2624f93b03e53ea085fb248ff5b074aadcb9b9abd9f1391ce",
  "20261115.6": "8106e8136005bbb28578b1c325710edb8878f54b7e41757c0790b01a6aaf61b3",
  "20261115.7": "72665030df87ec47d5cef22011f8481e247578d54f32973ecdc414995f6fe614",
  "20261116.1": "4d4f1bd495b287e7a002dccce212da147d84a2861bcb32c5ee82ee492122f352",
  "20261117.1": "e4b7811bc92dc400f89580000215d7569111eeb491c8ad710900d427f2af3ec5",
  "20261117.2": "b22f55adc013ff3cdc1dd9cb08b11340f350b6d9c7d5e176cb09053ad398d725",
  "20261117.3": "f7bfdd61b2914288d803570e7bd1f74ecf5ee38be6bda66973c33a9878db2620",
  "20261117.4": "37008ee09b9b5503bf155b0ca46f4086a17182f0d90290c30e976eab6ab26a23",
};

/** What a rerun of the installer fixes: it replaces a hook too old to update itself or one that can't, and keeps the
 * device token. */
const UPDATE_NOTE = "Clyde: the Clyde client on this computer is out of date. Rerun `curl -fsSL https://heyclyde.me/install | sh`, " +
  "which needs no new sign-in.";

// current: at the newest client version or newer, or a checkout's unstamped "dev". behind: older, but not by a release
// past the cutoff, so it updates itself. expired: behind a version released more than the cutoff ago. unknown: sent no
// version, or a bad one.
export type ClientStatus = "current" | "behind" | "expired" | "unknown";

const VERSION = /^(\d{4})(\d{2})(\d{2})\.(\d{1,5})$/;
const DAY_MS = 86_400_000;

/** The version's date (UTC midnight) and serial, or null when it isn't YYYYMMDD.N with a real date. */
export function parseVersion(v: unknown): { date: Date; serial: number } | null {
  const m = typeof v === "string" ? VERSION.exec(v) : null;
  if (!m) return null;
  const date = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return date.getUTCMonth() === +m[2] - 1 && date.getUTCDate() === +m[3] ? { date, serial: +m[4] } : null;
}

/** A client header worth keeping: a real version, or the literal "dev" from a checkout's unstamped memory-hook. */
export const reportable = (v: unknown): v is string => v === "dev" || parseVersion(v) !== null;

/** Negative when a is older than b, 0 when equal, positive when newer. Both must parse. */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a)!, y = parseVersion(b)!;
  return x.date.getTime() - y.date.getTime() || x.serial - y.serial;
}

/** Where a client stands. A client is expired when some release newer than it came out more than cutoffDays ago, which
 * is a measure of how long it has had to update, not of how old its own stamp is. */
export function clientStatus(
  client: string | null | undefined,
  cutoffDays: number,
  now = new Date(),
  releases = CLIENT_RELEASES,
  latest = CLIENT_VERSION,
): ClientStatus {
  if (client === "dev") return "current";
  if (!parseVersion(client)) return "unknown";
  if (compareVersions(client!, latest) >= 0) return "current";
  const stale = releases.some((r) =>
    compareVersions(r.version, client!) > 0 && (now.getTime() - Date.parse(`${r.released}T00:00:00Z`)) / DAY_MS > cutoffDays
  );
  return stale ? "expired" : "behind";
}

/** The rerun-the-installer line for a client, or "". It goes to a client that sent no version (a hook from before
 * self-update, which can't print its own line or fix itself), and to one that is expired and reports its update failed.
 * An expired client whose update hasn't failed may yet update on its own, so it hears nothing. */
export function installerNote(status: ClientStatus, updateFailed: boolean): string {
  return status === "unknown" || (status === "expired" && updateFailed) ? UPDATE_NOTE : "";
}

/** True for a call from clyde-hook.sh: Python's urllib (copies from before 20261117.1) or clyde-hook/<version>. Old copies send
 * no version (they came from the docs, not the installer, and have no memory-hook to update them), so a missing version
 * from one of them is no reason to tell the person their client is out of date. */
export const fromClydeHook = (userAgent: string | null | undefined): boolean => /^(Python-urllib|clyde-hook)\//.test(userAgent ?? "");
