import assert from "node:assert/strict";
import { test } from "node:test";
import { onlyJson } from "./fakes.ts";

// A note dropped at the end of the pile has no "before", and Orca refuses a message with an undefined field.
test("the page sends the worker plain JSON", async () => {
  const sent: unknown[] = [];
  (globalThis as any).orca = { plugin: { request: async (_: string, input: unknown) => void sent.push(onlyJson(input)) } };
  const { ask } = await import("../page/dom.ts");
  await ask("quest.move", { id: 1, to: "pile", before: undefined, project: undefined });
  await ask("wall.read");
  assert.deepEqual(sent, [{ id: 1, to: "pile" }, {}]);
});
