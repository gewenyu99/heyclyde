import { assertEquals } from "jsr:@std/assert@1";
import {
  INVALID_SLOT_MARKER,
  materializeSlots,
  normalizeSlot,
  parseSlot,
  resolveSlotBinding,
  SHARED_UNREGISTERED_NAME,
  sharedUnregisteredScope,
} from "../../../memory/supabase/functions/memory/core/binding.ts";
import { canReadEntry } from "../../../memory/supabase/functions/memory/core/permissions.ts";

Deno.test("Q129 parseSlot and normalizeSlot distinguish empty from malformed non-empty slots", () => {
  assertEquals(parseSlot("orca-bot-0123456789abcdef"), { slot: "orca-bot-0123456789abcdef", invalid: false });
  assertEquals(parseSlot("  ORCA-BOT-AbCd  "), { slot: "orca-bot-abcd", invalid: false });
  assertEquals(parseSlot(""), { slot: "", invalid: false });
  assertEquals(parseSlot(null), { slot: "", invalid: false });
  assertEquals(parseSlot("../escape"), { slot: "", invalid: true });
  assertEquals(parseSlot("has space"), { slot: "", invalid: true });
  assertEquals(parseSlot(INVALID_SLOT_MARKER), { slot: "", invalid: true });
  assertEquals(parseSlot("a".repeat(65)), { slot: "", invalid: true });
  assertEquals(normalizeSlot("../escape"), "");
  // Invalid slot must never resolve to slots[""].
  const bad = resolveSlotBinding(
    { agent: "host", agents: ["host"], slots: { "": { agents: ["host"], session: "s1" } } },
    new Set(["host"]),
    "",
    true,
  );
  assertEquals(bad.agent, null);
  assertEquals(bad.shared, true);
});

Deno.test("Q129 materializeSlots preserves legacy rows and captures rollback writes safely", () => {
  const live = new Set(["a", "b", "c"]);
  // Legacy pre-migration row: slots = '{}' -> materialized into slots[""].
  const legacy = materializeSlots({ agent: "a", agents: ["a"], registered_session: "s1", slots: {} }, live);
  assertEquals(legacy, { "": { agents: ["a"], session: "s1" } });

  // Rollback write: old Edge Function overwrote agent = 'c' while slots still only listed 'a' in s1.
  const rb = materializeSlots(
    { agent: "c", agents: ["a", "c"], slots: { "orca-bot-1": { agents: ["a"], session: "s1" } } },
    live,
  );
  assertEquals(rb["orca-bot-1"], { agents: ["a"], session: "s1" });
  assertEquals(rb[""], { agents: ["c"], session: null });

  // Resolving an unknown slot when any live agent exists marks shared=true (never falls back to permissive 0-agent scope).
  const res = resolveSlotBinding(
    { agent: "a", agents: ["a"], slots: { "orca-bot-1": { agents: ["a"], session: "s1" } } },
    live,
    "orca-bot-unknown",
  );
  assertEquals(res.agent, null);
  assertEquals(res.shared, true);
});

Deno.test("Q129 sharedUnregisteredScope enforces strict intersection on realms, projects, computer, and @author", () => {
  const disjoint = sharedUnregisteredScope("dev-box", [
    { context: "work", computer: "mac-a", projects: ["acme/alpha"], strict_projects: true },
    { context: "home", computer: "mac-b", projects: ["home/beta"], strict_projects: true },
  ]);
  assertEquals(disjoint?.name, SHARED_UNREGISTERED_NAME);
  assertEquals(disjoint?.unregistered, undefined);
  assertEquals(disjoint?.blockComputer, true);
  assertEquals(disjoint?.blockSessionRepo, true);
  assertEquals(disjoint?.noAuthorMatch, true);
  assertEquals(disjoint?.allowedRealmsOverride?.size, 0);
  assertEquals(disjoint?.projects, []);

  assertEquals(canReadEntry(disjoint, { context: "work", transferability: "context" }), false);
  assertEquals(canReadEntry(disjoint, { context: "home", transferability: "context" }), false);
  assertEquals(canReadEntry(disjoint, { context: "general", transferability: "computer", computer: "dev-box" }), false);
  assertEquals(canReadEntry(disjoint, { context: "general", transferability: "project", project_slug: "acme/alpha" }), false);
  assertEquals(canReadEntry(disjoint, { context: "general", transferability: "general", readers: "@author", provenance: { agent: SHARED_UNREGISTERED_NAME, device: "dev-box" } }), false);
  assertEquals(canReadEntry(disjoint, { context: "general", transferability: "general", readers: null }), true);

  // Overlapping: 'both' ∩ 'work' = 'work', strict 'acme/alpha' ∩ strict 'alpha' = 'acme/alpha' (narrower slug), same computer.
  const overlap = sharedUnregisteredScope("dev-box", [
    { context: "both", computer: "mac-same", projects: ["acme/alpha"], strict_projects: true },
    { context: "work", computer: "mac-same", projects: ["alpha"], strict_projects: true },
  ]);
  assertEquals(overlap?.projects, ["acme/alpha"]);
  assertEquals(overlap?.blockComputer, false);
  assertEquals(overlap?.computer, "mac-same");
  assertEquals(canReadEntry(overlap, { context: "work", transferability: "project", project_slug: "acme/alpha" }), true);
  assertEquals(canReadEntry(overlap, { context: "work", transferability: "project", project_slug: "other/alpha" }), false);
  assertEquals(canReadEntry(overlap, { context: "home", transferability: "context" }), false);

  // 3+ strict bots mixing bare 'app' with disjoint 'org1/app' and 'org2/app' must intersect to [] regardless of order!
  const pBare = { context: "work", computer: "mac-same", projects: ["app"], strict_projects: true };
  const pOrg1 = { context: "work", computer: "mac-same", projects: ["org1/app"], strict_projects: true };
  const pOrg2 = { context: "work", computer: "mac-same", projects: ["org2/app"], strict_projects: true };
  for (const order of [[pBare, pOrg1, pOrg2], [pOrg1, pBare, pOrg2], [pOrg2, pOrg1, pBare]]) {
    const scope = sharedUnregisteredScope("dev-box", order);
    assertEquals(scope?.projects, []);
    assertEquals(canReadEntry(scope, { context: "work", transferability: "project", project_slug: "org1/app" }), false);
    assertEquals(canReadEntry(scope, { context: "work", transferability: "project", project_slug: "org2/app" }), false);
  }
  // When all 3 agree on 'org2/app' (even if bot 2 has both org1/app and org2/app), intersection picks 'org2/app'.
  const agree = sharedUnregisteredScope("dev-box", [
    pBare,
    { context: "work", computer: "mac-same", projects: ["org1/app", "org2/app"], strict_projects: true },
    pOrg2,
  ]);
  assertEquals(agree?.projects, ["org2/app"]);
});
