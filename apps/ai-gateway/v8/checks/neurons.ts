// What AI Gateway tells the owners of a day's Cloudflare neurons, in every interleaving:
// `bun tooling/explore/explore.ts apps/ai-gateway/v8/checks/neurons.ts` (in the-one-app, which has the model checker).
//
// Three apps use neurons at once against a lowered limit (`Usage.count`, over an in-memory SQLite for its database), and a
// server may stop at any step, as it does between a day's count being kept and the notification being sent. After each
// interleaving: the owners were told at most once each, a day's total is past the limit exactly where the day's alert is
// kept (one turn keeps both, so no two uses are both first), and where no server stopped, each owner was told exactly
// when the total passed the limit, naming the app that used the most.
import { Database } from "bun:sqlite";
import type { SqlStorage, Subject } from "one";
import { ask, type Scenario } from "../../../../tooling/explore/explore.ts";
import { MIGRATIONS, Usage } from "../server/usage.ts";

const limit = 10;
const uses: Record<string, number> = { claims: 6, board: 5, agent: 4 };
const owners: Subject[] = ["users/alice", "users/bob"];

type World = { db: Database; usage: Usage; sent: [Subject, string][] };

// An Actor's SQLite, in memory: a turn's statements commit together up to its first `await`, so none is a step.
const storage = (db: Database): SqlStorage =>
  ({ exec: (query: string, ...bindings: never[]) => ({ toArray: () => db.query(query).all(...bindings) }) }) as unknown as SqlStorage;

const world = async (): Promise<World> => {
  const db = new Database(":memory:");
  for (const one of MIGRATIONS) db.exec(one);
  const sent: [Subject, string][] = [];
  // The notification is a request to another service: a step, which a server may stop before.
  const usage = new Usage(storage(db), {
    list: async () => owners,
    tell: (owner, { body }) => ask(`send to ${owner}`, () => void sent.push([owner, body])),
  });
  return { db, usage, sent };
};

const scenario = (crashes: number): Scenario<World> => ({
  name: `three apps use neurons at once against a limit of ${limit}, and ${crashes} server stops`,
  world,
  requests: Object.fromEntries(Object.entries(uses).map(([app, neurons]) => [app, ({ usage }: World) => usage.count(app, neurons, limit)])),
  crashes,
  always: ({ world: { db, sent } }) => {
    const rows = db.query("select app, neurons from neurons").all() as { app: string; neurons: number }[];
    const total = rows.reduce((sum, r) => sum + r.neurons, 0);
    const kept = db.query("select day from neuron_alerts").all().length > 0;
    const top = rows.reduce<{ app: string; neurons: number } | undefined>((best, r) => (!best || r.neurons > best.neurons ? r : best), undefined)?.app;
    const twice = sent.length !== new Set(sent.map(([owner]) => owner)).size;
    if (kept !== total > limit) return `the day's alert is ${kept ? "kept" : "not kept"} with ${total} neurons counted against a limit of ${limit}`;
    if (twice) return `an owner was told twice: ${JSON.stringify(sent)}`;
    if (crashes === 0 && total > limit && sent.length !== owners.length) return `past the limit, each of the ${owners.length} owners should be told once, and ${sent.length} were`;
    if (crashes === 0 && total <= limit && sent.length > 0) return `the owners were told with ${total} neurons counted, which isn't past ${limit}`;
    if (crashes === 0 && sent.some(([, text]) => !text.includes("most by "))) return `a notification doesn't say which app used the most: ${JSON.stringify(sent)}`;
    if (crashes === 0 && total > limit && top === undefined) return "no app counted";
    return null;
  },
});

export const scenarios = [scenario(0), scenario(1)];
