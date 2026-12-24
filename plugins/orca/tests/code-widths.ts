// Made-up sheets, one for each way a code block can be laid out.
const step = (blocks: object[]) => ({
  kind: "sheet", quest: 7, launch: "3f9a1c22b0de", title: "The kettle boils twice.", impact: "One cup in ten is late.", status: "The cause is known.", needs: "Pick a fix.",
  plan: [
    { id: "look", skill: "debug", why: "Something is broken", name: "Reproduce it", how: "Boil the kettle ten times.", ends: "It fails every time", state: "done", note: "Fails 10 of 10" },
    { id: "fix", skill: "code", name: "Fix the switch", how: "Change one line.", ends: "You say yes", state: "now" },
    { id: "ship", name: "Open the pull request", how: "One push.", ends: "You click", agents: 0, state: "next" },
  ], blocks,
});
const LONG = "  Reached only through the `boil_kettle` tool, which the breakfast program and the tea program may both use.";
const NOTE = "Traced: breakfast.ts:41 is the one call, and it runs after the toast is done.";

export const SHEETS: Record<string, object> = {
  // Quest 104's sheet: sentences in a code block, with notes. The notes had no room at all.
  "sentences with notes": step([{ type: "code", name: "The opening, on pull request 12", file: "What a review shows first", lines: [
    { code: "What I think it does", say: "Written from the diff, before the description is read." }, { code: LONG }, { code: "  It says how the boil ended.", say: "Short." },
    { code: "Blast radius: Small", gap: true, say: "The first word is the size: Small, Medium or Large." }, { code: LONG, say: NOTE },
  ], end: { title: "Then", text: "the review's plan" } }]),
  "short code, long notes": step([{ type: "code", name: "boil", file: "kettle.ts", lines: [{ n: 4, code: "on();", say: NOTE }, { n: 5, code: "off();", say: `${NOTE} ${NOTE}` }] }]),
  "code with no notes": step([{ type: "code", name: "boil", file: "kettle.ts", lines: [{ n: 4, code: "if (kettle.isOn && !kettle.isEmpty) await kettle.boilUntil(temperature, { timeoutMs: 60_000, retries: 3 });" }, { n: 5, code: "off();", isNew: true }] }]),
  "a name that can't wrap": step([{ type: "code", file: "kettle.ts", lines: [{ code: "KETTLE_TEMPERATURE_SENSOR_CALIBRATION_OFFSET_IN_MILLIDEGREES_CELSIUS_BEFORE_THE_FIRST_BOIL_OF_THE_DAY = 0", say: NOTE }] }]),
  "one case": step([{ type: "code", name: "boil", file: "kettle.ts", traces: [{ name: "Kettle A", note: "half full" }], lines: [{ n: 4, code: "const hot = kettle.temperature > 95", values: ["false"], circle: "Kettle A", say: NOTE }, { n: 5, code: "off();", values: ["skipped"], say: "Never runs." }] }]),
  "two cases, one wrong": step([{ type: "code", name: "boil", file: "kettle.ts", traces: [{ name: "Timed out", note: "someone opened the lid first" }, { name: "Cancelled", note: "the lid is still closed" }], lines: [
    { n: 122, code: "() => resolve(SKIPPED),", values: ["opened: []", "opened: []"] }, { n: 131, code: "signal.addEventListener('abort', abandon, { once: true });", values: ["", "timedOut stays false"] },
    { n: 318, code: "timed_out: end.timedOut,", values: ["true", "false"], wrong: "Cancelled", say: "The same two values as someone pressing skip." }, { n: 325, code: "opened_count: opened.length,", values: ["0", "0"], circle: "Timed out", say: "The opened lid is lost, so this is always 0 on a timeout." },
  ] }]),
  "three cases, long values": step([{ type: "code", name: "boil", file: "a/very/long/folder/name/that/goes/on/kettle.ts", traces: [{ name: "Morning", note: "cold water" }, { name: "Noon", note: "warm water" }, { name: "Night", note: "no water" }], lines: [
    { n: 4, code: "const hot = kettle.temperature > threshold", values: ["false, still at 21 degrees", "true, at 96 degrees", "never measured"], say: NOTE }, { n: 5, code: "off();", values: ["", "called", ""], stops: ["", "", "REFUSED"] },
  ] }]),
  // Quest 103's sheet: findings beside the code, so the code has about half the panel.
  "code beside findings": step([
    { type: "code", name: "How two endings reach the event", file: "src/kitchen/tools/kettle.ts", traces: [{ name: "Timed out", note: "someone opened the lid first" }, { name: "Cancelled", note: "the lid is still closed" }], lines: [
      { n: 122, code: "() => resolve(SKIPPED),", values: ["opened: []", "opened: []"] }, { n: 318, code: "timed_out: end.timedOut,", values: ["true", "false"], wrong: "Cancelled", say: "The same two values as someone pressing skip." }, { n: 325, code: "opened_count: opened.length,", values: ["0", "0"], circle: "Timed out", say: "The opened lid is lost, so this is always 0." }] },
    { type: "findings", items: [{ says: "A timeout always reports 0 opened lids.", at: "src/kitchen/tools/kettle.ts:325", by: ["Correctness"], stamp: "REPRODUCED" }, { says: "A cancelled boil is recorded as a skip.", at: "src/kitchen/tools/kettle.ts:318", by: ["Architecture", "What the event sends"], stamp: "REPRODUCED" }] },
  ]),
  "notes beside findings": step([
    { type: "code", name: "boil", file: "kettle.ts", lines: [{ n: 4, code: LONG.trim(), say: NOTE }, { n: 5, code: "off();", say: "Short." }] },
    { type: "findings", items: [{ says: "The kettle stays on.", at: "kettle.ts:4", by: ["Safety"], stamp: "REPRODUCED" }, { says: "The lid has no test.", at: "kettle.ts:5", by: ["Tests"], stamp: "NOT CAUGHT" }] },
  ]),
  "notes beside a question": step([
    { type: "code", name: "boil", file: "kettle.ts", lines: [{ n: 4, code: LONG.trim(), say: NOTE }, { n: 5, code: "off();" }] },
    { type: "decision", question: "Who turns it off?", at: "kettle.ts:4", options: [{ label: "The kettle", text: "When it's hot" }, { label: "The person", text: "When they want" }] },
  ]),
  "before and after": step([{ type: "code", name: "boil", file: "kettle.ts", states: [{ name: "Now", lines: [{ code: LONG, say: NOTE }] }, { name: "With the fix", lines: [{ code: "off();", isNew: true }] }] }]),
};
/** From a phone to a wide screen. The steps are uneven, so they land on both sides of every breakpoint. */
export const WIDTHS = [320, 360, 400, 440, 480, 520, 560, 600, 611, 640, 641, 680, 720, 760, 800, 860, 861, 900, 960, 1024, 1100, 1199, 1200, 1220, 1280, 1366, 1440, 1512, 1600, 1728, 1920, 2200, 2400];
