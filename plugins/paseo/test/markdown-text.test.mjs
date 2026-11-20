import assert from "node:assert/strict";
import test from "node:test";
import { escapeAngles } from "../client/markdown-text.ts";

test("placeholders in angle brackets survive markdown; code keeps its brackets", () => {
  assert.equal(escapeAngles("register as paseo-res-<slug>"), "register as paseo-res-\\<slug>");
  assert.equal(escapeAngles("run `r-<assignment>` now"), "run `r-<assignment>` now");
  assert.equal(escapeAngles("a\n```ts\nconst x: Array<string> = []\n```\nb <c>"), "a\n```ts\nconst x: Array<string> = []\n```\nb \\<c>");
});
