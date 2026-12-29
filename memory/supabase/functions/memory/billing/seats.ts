// Whether a new person would get a free seat now, for the site (GET /seats): open, full, or closed while sign-up is off. It
// says no more than that: never how many. memory.free_seats_left counts them, as memory.take_free_seat does when it gives one.
import { openSignup } from "../auth.ts";
import { root } from "../db.ts";

export async function seatState(): Promise<"open" | "full" | "closed"> {
  if (!(await openSignup())) return "closed";
  const [r] = await root`select coalesce(memory.free_seats_left(), 1) > 0 as open`;
  return r?.open ? "open" : "full";
}
