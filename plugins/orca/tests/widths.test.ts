// A sheet can be read at every width, from a phone to a wide screen. Quest 104's notes once stood one letter to a line.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SHEETS, WIDTHS } from "./code-widths.ts";
import { canDraw, lookAt } from "./widths.ts";

const names = Object.keys(SHEETS);
const seen = canDraw ? lookAt(Object.values(SHEETS), WIDTHS) : [];
names.forEach((name, i) => test(`a sheet with ${name} can be read at every width`, { skip: canDraw ? false : "needs bun and Playwright's Chromium" }, () => {
  const wrong = seen[i].flatMap(({ width, broken, over, cut, clash, crooked, noteLines }) => {
    const list = { broken, over, cut, clash, crooked, tall: noteLines > 12 ? [`a note of ${noteLines} lines`] : [] };
    return Object.entries(list).filter(([, found]) => found.length).map(([what, found]) => `${width}px, ${what}: ${found.slice(0, 3).join(" | ")}`);
  });
  assert.deepEqual(wrong, []);
}));
