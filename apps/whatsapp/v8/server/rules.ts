// @pure
// What WhatsApp's link decides, as plain functions of what it holds and what it was told, so they're checked alone
// (`checks/owner.ts`): how linking a phone moves, what a link's program saying something of its own means, and which
// session kept is the newest.
//
// A link runs only at the `epoch` its row of `links` is at (`Links.claim`), and whatever it does to what's kept, its
// session and how it ended, is done only while the row still says its `epoch`: a link that stopped, was started
// again or was signed out meanwhile, or one late to be heard, changes nothing.

// Linking a phone, by the state it's in and what its program says. What isn't here leaves it as it is, as codes that
// come after it's over.
const PAIRING: Record<string, string> = {
  "starting/codes": "pairing",
  "pairing/codes": "pairing",
  "starting/paired": "linked",
  "pairing/paired": "linked",
  "starting/ran_out": "ran_out",
  "pairing/ran_out": "ran_out",
  "starting/fail": "failed",
  "pairing/fail": "failed",
};

/** The state linking a phone goes to from `state` on `event`, or undefined where it stays. */
export const pairing = (state: string, event: string): string | undefined => PAIRING[`${state}/${event}`];

/**
 * What a link does as its program says something of its own: `unlinked` ends it for good; `replaced` (another copy
 * connected with its keys) has it keep its session and start again; anything else is what it heard.
 */
export const heard = (event: string): "ended" | "restart" | "heard" => (event === "unlinked" ? "ended" : event === "replaced" ? "restart" : "heard");

const MAGIC = new TextEncoder().encode("WhatsApp session 2\n");

/** A session's blob: which `epoch` kept it, the `times`th time, then the session as sealed. */
export function blob(epoch: number, times: number, sealed: Uint8Array): Uint8Array {
  const out = new Uint8Array(MAGIC.length + 16 + sealed.length);
  out.set(MAGIC);
  const view = new DataView(out.buffer);
  view.setBigUint64(MAGIC.length, BigInt(epoch));
  view.setBigUint64(MAGIC.length + 8, BigInt(times));
  out.set(sealed, MAGIC.length + 16);
  return out;
}

/** A blob's `epoch`, times kept and sealed session. */
export function kept(bytes: Uint8Array): { epoch: number; times: number; sealed: Uint8Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < MAGIC.length + 16 || !MAGIC.every((b, i) => bytes[i] === b)) throw new Error("not a session blob");
  return {
    epoch: Number(view.getBigUint64(MAGIC.length)),
    times: Number(view.getBigUint64(MAGIC.length + 8)),
    sealed: bytes.subarray(MAGIC.length + 16),
  };
}

/** Whether `was`, the blob kept, stays where `next` comes: it does where it's as new or newer. */
export function stays(was: Uint8Array, next: Uint8Array): boolean {
  const a = kept(was);
  const b = kept(next);
  return a.epoch > b.epoch || (a.epoch === b.epoch && a.times >= b.times);
}
