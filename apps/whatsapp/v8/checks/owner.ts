// A link runs on one device at a time, in every interleaving:
// `bun tooling/explore/explore.ts apps/whatsapp/v8/checks/owner.ts` (in the-one-app, which has the model checker).
//
// The real `Links` (`server/links.ts`) runs over an in-memory SQLite for its database and fakes of the Vault and the
// app's artifact where each call is one step, so the environment may stop a request at any step, as it does a server
// between a link's row changing and its session being kept (`assumptions.ts`). A session's content says which start of it
// kept it, and how many times, so what each start carried on from is known.
//
// After each interleaving:
// - the session kept is never older than one the app said it kept (a stale start that's told `true` kept a session no
//   later start's was replaced by), and a copy on the device a link moved from keeps nothing once it moved;
// - an account signed out is gone for good: nothing starts it, and, where no request was stopped, no key in the Vault,
//   no session, no messages and no row that starts it.
import { Database } from "bun:sqlite";
import type { SqlStorage } from "one";
import { ask, type Scenario } from "../../../../tooling/explore/explore.ts";
import { Links, MIGRATIONS, type Ports } from "../server/links.ts";
import * as rules from "../server/rules.ts";

const account = "61400000000";
const a = "devices/a";
const b = "devices/b";
const item = `WhatsApp +${account}`;
const data = btoa("session");

type World = { db: Database; links: Links; vault: Set<string>; blobs: Map<string, Uint8Array>; said: { epoch: number; times: number }[] };

const storage = (db: Database): SqlStorage =>
  ({ exec: (query: string, ...bindings: never[]) => ({ toArray: () => db.query(query).all(...bindings) }) }) as unknown as SqlStorage;

// A call of the Vault or the artifact is one step, which lands whole or not at all.
const world = (linked: boolean) => async (): Promise<World> => {
  const db = new Database(":memory:");
  for (const one of MIGRATIONS) db.exec(one);
  const vault = new Set<string>();
  const blobs = new Map<string, Uint8Array>();
  const said: World["said"] = [];
  const key = () => {
    if (!vault.has(item)) throw new Error(`no ${item} in the Vault`);
  };
  const ports: Ports = {
    vault: {
      keep: (name) => ask(`vault keeps ${name}`, () => void vault.add(name)),
      encrypt: (name, bytes) => ask(`vault encrypts with ${name}`, () => (key(), bytes), true),
      decrypt: (name, sealed) => ask(`vault decrypts with ${name}`, () => (key(), sealed), true),
      state: (name) => ask(`vault says ${name}'s state`, () => undefined),
      remove: (name) => ask(`vault removes ${name}`, () => void vault.delete(name)),
    },
    sessions: {
      read: (name) => ask(`artifact reads ${name}`, () => blobs.get(name) ?? null, true),
      remove: (name) => ask(`artifact removes ${name}`, () => void blobs.delete(name)),
      // A conditional write lands whole or not at all.
      update: (name, next) =>
        ask(`artifact updates ${name}`, () => {
          const kept = next(blobs.get(name) ?? null);
          blobs.set(name, kept);
          return kept;
        }),
    },
    notify: () => ask("notifies", () => undefined),
  };
  const links = new Links(storage(db), ports);
  if (linked) {
    vault.add(item);
    blobs.set(account, rules.blob(1, 1, new TextEncoder().encode("session")));
    db.exec(`insert into links (account, device, state, epoch, at, live, beat) values ('${account}', '${a}', null, 1, 0, 'connected', 0)`);
  }
  return { db, links, vault, blobs, said };
};

const epochOf = (w: World) => rules.kept(w.blobs.get(account)!).epoch;
const row = (w: World) => w.db.query("select state, epoch, device from links where account = ?").get(account) as { state: string | null; epoch: number; device: string } | null;

// A copy of the link that keeps its session as its program sends it out, as `pump` does, and says what it was told.
const keeps = (epoch: number, times: number, device = a) => async (w: World) => {
  if (await w.links.storeSession(account, device, epoch, times, data)) w.said.push({ epoch, times });
};

const always: Scenario<World>["always"] = ({ world: w }) => {
  const kept = w.blobs.get(account);
  const newest = Math.max(0, ...w.said.map((s) => s.epoch));
  if (kept && epochOf(w) < newest) return `the session kept is of start ${epochOf(w)}, older than start ${newest}'s, which was told it kept its own`;
  const r = row(w);
  if (r?.state === "signed_out" && w.db.query("select 1 from links where account = ? and state is null").get(account)) return "an account signed out has a row that starts it";
  return null;
};

export const scenarios: Scenario<World>[] = [
  {
    name: "a start of a link that came late keeps nothing over the next one's",
    world: world(true),
    requests: {
      stale: keeps(1, 2),
      claim: async (w) => {
        const claimed = await w.links.claim(account);
        if (claimed) {
          await keeps(claimed.epoch, 1)(w);
        }
      },
    },
    crashes: 1,
    always,
  },
  {
    name: "a link that's signed out stays gone, whatever keeps or starts it as it is",
    world: world(true),
    requests: {
      out: async (w) => {
        await w.links.signedOut(account, 1);
      },
      stale: keeps(1, 2),
      claim: async (w) => {
        const claimed = await w.links.claim(account);
        if (claimed) await keeps(claimed.epoch, 1)(w);
      },
    },
    crashes: 1,
    always: (run) => {
      const w = run.world;
      const gone = row(w)?.state === "signed_out";
      if (gone && Object.keys(run.cut).length === 0 && (w.vault.has(item) || w.blobs.has(account))) return "signed out, but its key or its session is still kept";
      return always(run);
    },
  },
  {
    name: "a link moves from a to b as a's copy keeps its session, and a's copy keeps nothing once it moved",
    world: world(true),
    requests: {
      // `move`: a's copy keeps its session as it stops, then the row moves and b's start claims it.
      move: async (w) => {
        const was = row(w)!;
        if (await w.links.storeSession(account, was.device, was.epoch, null, data)) w.said.push({ epoch: was.epoch, times: 0 });
        if (!w.links.move(account, was.epoch, b)) return;
        const claimed = await w.links.claim(account);
        if (claimed) await keeps(claimed.epoch, 1, claimed.device)(w);
      },
      stale: keeps(1, 2, a),
      restart: async (w) => {
        const claimed = await w.links.claim(account);
        if (claimed) await keeps(claimed.epoch, 1, claimed.device)(w);
      },
    },
    crashes: 1,
    always,
  },
  {
    name: "a link linked twice as it's linked keeps one start's session",
    world: world(false),
    requests: {
      a: async (w) => void (await w.links.storeSession(account, a, null, 1, data).catch(() => undefined)),
      b: async (w) => void (await w.links.storeSession(account, b, null, 1, data).catch(() => undefined)),
    },
    crashes: 1,
    always: ({ world: w }) => {
      const r = row(w);
      const kept = w.blobs.get(account);
      if (r && r.state === null && kept && epochOf(w) !== r.epoch) return `the row is at start ${r.epoch} and the session kept is of start ${epochOf(w)}`;
      return null;
    },
  },
];
