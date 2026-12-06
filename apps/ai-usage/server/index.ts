// AI Usage: every AI plan's limits, and whether the pace lasts to reset. The `one` on each of its person's devices reads
// the plans signed in there, as a tool of the device's own (`ai-usage_read`, `core/client/src/ai_usage.rs`); this asks
// every one of them, merges by account (the newest read wins, wherever it was made), keeps the readings in its
// database for 30 days, and says in the providers' own words how much is left and what the pace does: a deficit or a
// reserve against even use, what was expected by now, and whether it lasts until it resets.
//
// A reading is a row of `readings`, and each account's newest is found through the index on (provider, account, at), so
// finding them costs the same however many readings are kept. Asking only reads: the devices are asked again every five
// minutes by the schedule, which keeps what they say, so the pace has readings far enough apart to say when a window
// runs out.
import { defineApp, query, schedule, type CallContext, type Env, type ObjectSchema } from "one";

// A reading this new is answered as it is; an older one is read again. Readings are kept this long.
const FRESH = 5 * 60_000;
const KEEP = 30 * 86_400_000;
// How long a device has to answer.
const ASKED_MS = 30_000;

const PROVIDERS = {
  claude: { title: "Claude", session: 300, weekly: 10_080 },
  codex: { title: "Codex", session: 300, weekly: 10_080 },
  opencodego: { title: "OpenCode Go", session: 300, weekly: 10_080 },
} as const;
type ProviderId = keyof typeof PROVIDERS;
const ORDER: readonly ProviderId[] = ["claude", "codex", "opencodego"];

interface Pace {
  readonly summary: string;
  readonly will_last: boolean | null;
  readonly delta: number;
}

interface ModelWindow {
  readonly name?: string;
  readonly used?: number | null;
  readonly resets_at?: number | null;
}

/** A reading, as the table keeps it. */
interface Reading {
  readonly provider: ProviderId;
  readonly account: string;
  readonly machine: string;
  readonly machines: readonly string[];
  readonly at: number;
  readonly plan: string | null;
  readonly active: boolean;
  readonly disabled: boolean;
  readonly session_used: number | null;
  readonly session_resets: number | null;
  readonly weekly_used: number | null;
  readonly weekly_resets: number | null;
  readonly monthly_used: number | null;
  readonly monthly_resets: number | null;
  readonly models: readonly ModelWindow[];
  readonly pace: { readonly session: Pace | null; readonly weekly: Pace | null };
  readonly extra: { readonly used: number; readonly limit: number } | null;
  readonly note: string | null;
}

/** What a device says of one account: each window as `{ used, resets_at }`. */
interface Read {
  readonly provider: string;
  readonly account?: string;
  readonly email?: string;
  readonly plan?: string | null;
  readonly active?: boolean;
  readonly disabled?: boolean;
  readonly session?: { readonly used?: number | null; readonly resets_at?: number | null };
  readonly weekly?: { readonly used?: number | null; readonly resets_at?: number | null };
  readonly monthly?: { readonly used?: number | null; readonly resets_at?: number | null };
  readonly models?: readonly ModelWindow[];
  readonly extra?: { readonly used: number; readonly limit: number | null } | null;
  readonly note?: string | null;
  readonly error?: string;
}

/** What each device said, by its name: its accounts, or why it couldn't. */
type Responses = Readonly<Record<string, readonly Read[] | { readonly error: string }>>;
type Asked = { readonly responses: Responses } | { readonly problem: string };

type Db = Env<"DB">;

// ---- The devices ----

// Every device's reading, by its name, or why none could be asked.
async function ask(env: Env<"DEVICES">, device: string | undefined): Promise<Asked> {
  const all = (await env.DEVICES.list()).filter((d) => d.online);
  const devices = device ? all.filter((d) => d.name.toLowerCase() === device.toLowerCase()) : all;
  if (devices.length === 0 && device) return { problem: `no device called ${device} reads your AI plans` };
  if (devices.length === 0) return { problem: "no device of yours with the One App open reads your AI plans" };
  const answers = await Promise.all(
    devices.map(async (d): Promise<[string, Responses[string]]> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const said = await Promise.race([
          env.DEVICES.call<{ accounts?: readonly Read[]; error?: string }>(d.id, "ai-usage_read"),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("it didn't answer in time")), ASKED_MS);
          }),
        ]);
        return [d.name, said.accounts ?? { error: said.error ?? "it didn't say" }];
      } catch (why) {
        return [d.name, { error: why instanceof Error ? why.message : String(why) }];
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  return { responses: Object.fromEntries(answers) };
}

// ---- The readings ----

const columns = `provider, account, machine, machines, at, plan, active, disabled, session_used, session_resets, weekly_used, weekly_resets, monthly_used, monthly_resets, models, pace, extra, note`;

type Row = {
  provider: string;
  account: string;
  machine: string;
  machines: string;
  at: number;
  plan: string | null;
  active: number;
  disabled: number;
  session_used: number | null;
  session_resets: number | null;
  weekly_used: number | null;
  weekly_resets: number | null;
  monthly_used: number | null;
  monthly_resets: number | null;
  models: string;
  pace: string;
  extra: string | null;
  note: string | null;
};

// Each account's newest reading of a provider, the one in use first.
function latest(env: Db, provider: string): Reading[] {
  // Each account's newest time comes from the index alone, and its row is then found by it: `cross join` keeps SQLite
  // from walking every reading of the provider to match them up.
  const rows = env.DB.sql
    .exec<Row>(
      `select r.* from (select account, max(at) as newest from readings where provider = ? and at <= ? group by account) l
       cross join readings r on r.provider = ? and r.account = l.account and r.at = l.newest
       order by r.active desc, r.disabled, r.weekly_used`,
      provider, 9_999_999_999_999, provider,
    )
    .toArray();
  return rows.map((r) => ({
    ...r,
    provider: r.provider as ProviderId,
    machines: JSON.parse(r.machines),
    active: r.active === 1,
    disabled: r.disabled === 1,
    models: JSON.parse(r.models),
    pace: JSON.parse(r.pace),
    extra: r.extra ? JSON.parse(r.extra) : null,
  }));
}

// The account's last reading in the same session window, for how fast it's being used.
function previous(env: Db, provider: string, account: string, now: number, resets: number | null | undefined) {
  const rows = env.DB.sql
    .exec<{ at: number; session_used: number | null; session_resets: number | null }>(
      "select at, session_used, session_resets from readings where provider = ? and account = ? and at < ? order by at desc limit 5",
      provider, account, now,
    )
    .toArray();
  const found = rows.find((r) => r.session_resets === (resets ?? null));
  return found ? { at: found.at, used: found.session_used } : null;
}

const key = (read: Read) => read.account || read.email || "";
const counted = (read: Read) => [read.session, read.weekly, read.monthly].some((w) => w?.used != null);
const cut = (text: string) => text.slice(0, 160);

/** What asking changes: the readings to keep, the accounts to let go, and the notes to put on those that couldn't be read. */
interface Merged {
  readonly shown: Reading[];
  readonly insert: Reading[];
  readonly forget: string[];
  readonly noted: Reading[];
}

// One provider's readings: the newest per account, from whichever machine read it, kept with the pace. Accounts that
// every machine that answered no longer has are let go; those a machine couldn't read now keep their last reading,
// with why in its note.
function merge(env: Db, id: ProviderId, stored: readonly Reading[], asked: Asked, now: number): Merged {
  if ("problem" in asked) {
    return { shown: stored.map((r) => ({ ...r, note: `Couldn't update: ${asked.problem}` })), insert: [], forget: [], noted: [] };
  }
  const responses = asked.responses;
  const failed = new Map<string, string>();
  for (const [machine, said] of Object.entries(responses)) if (!Array.isArray(said)) failed.set(machine, `${machine}: ${cut((said as { error: string }).error)}`);

  const reads: [string, Read][] = [];
  for (const machine of Object.keys(responses).sort()) {
    const said = responses[machine]!;
    if (Array.isArray(said)) for (const read of said as readonly Read[]) if (read.provider === id) reads.push([machine, read]);
  }
  const has = new Map<string, string[]>();
  for (const [machine, read] of reads) has.set(key(read), [...(has.get(key(read)) ?? []), machine]);
  const unread = new Map<string, string>();
  for (const [, read] of reads) if (read.error) unread.set(key(read), cut(read.error));

  // Each account once, a machine that read its windows before one that didn't read it (it's switched off there).
  const candidates = reads
    .filter(([, read]) => !read.error)
    .map((pair, i) => ({ pair, i }))
    .sort((a, b) => Number(!counted(a.pair[1])) - Number(!counted(b.pair[1])) || a.i - b.i)
    .map(({ pair }) => pair);
  const once = new Map<string, [string, Read]>();
  for (const pair of candidates) if (!once.has(key(pair[1]))) once.set(key(pair[1]), pair);

  const results: Reading[] = [...once.values()].map(([machine, read]) => {
    const p = PROVIDERS[id];
    const account = key(read);
    const [session, weekly, monthly] = [read.session ?? {}, read.weekly ?? {}, read.monthly ?? {}];
    const before = previous(env, id, account, now, session.resets_at);
    return {
      provider: id,
      account,
      machine,
      machines: [...new Set(has.get(account) ?? [])].sort(),
      at: now,
      plan: read.plan ?? null,
      active: read.active === true || once.size === 1,
      disabled: read.disabled === true,
      session_used: session.used ?? null,
      session_resets: session.resets_at ?? null,
      weekly_used: weekly.used ?? null,
      weekly_resets: weekly.resets_at ?? null,
      monthly_used: monthly.used ?? null,
      monthly_resets: monthly.resets_at ?? null,
      models: read.models ?? [],
      pace: {
        session: pace(session.used, session.resets_at, p.session, before, now),
        weekly: pace(weekly.used, weekly.resets_at, p.weekly, null, now),
      },
      extra: read.extra && read.extra.limit != null ? (read.extra as { used: number; limit: number }) : null,
      note: read.note ?? null,
    };
  });

  const seen = new Set(results.map((r) => r.account));
  const gone = (r: Reading) => r.machine in responses && !failed.has(r.machine) && !unread.has(r.account);
  const forget = stored.filter((r) => !seen.has(r.account) && gone(r)).map((r) => r.account);

  // One that couldn't be read keeps its last reading, with why; it isn't in use while another one is.
  const inUse = results.some((r) => r.active);
  const noted: Reading[] = [];
  const left = stored
    .filter((r) => !seen.has(r.account) && !gone(r))
    .map((r) => {
      const why = unread.get(r.account) ?? failed.get(r.machine);
      if (!why) return r;
      const updated = { ...r, note: `Couldn't update: ${why}`, active: r.active && !inUse };
      noted.push(updated);
      return updated;
    });

  const order = (r: Reading) => (r.active ? 0 : r.disabled ? 2 : 1);
  const shown = [...results, ...left].sort((a, b) => order(a) - order(b) || (a.weekly_used ?? 0) - (b.weekly_used ?? 0));
  return { shown, insert: results, forget, noted };
}

// ---- The pace ----

// Rounds half away from zero, as Elixir's `round`.
const round = (n: number) => (n < 0 ? -Math.round(-n) : Math.round(n));
const trim = (v: number) => (Math.round(v * 10) / 10).toString();

// Where a window stands against even use: how far ahead or behind, what was expected by now, and whether it lasts to
// reset, which needs two readings ten minutes apart in the same window to say how fast it goes.
function pace(
  used: number | null | undefined,
  resets: number | null | undefined,
  minutes: number,
  before: { at: number; used: number | null } | null,
  now: number,
): Pace | null {
  if (used == null || resets == null) return null;
  const window = minutes * 60_000;
  const start = resets - window;
  const expected = Math.min(100, Math.max(0, ((now - start) / window) * 100));
  const delta = round((used - expected) * 10) / 10;
  const exp = round(expected);
  if (used >= 100) return { summary: `Out now | Expected ${exp}% used | Back at reset`, will_last: false, delta };
  if (Math.abs(delta) < 3) return { summary: `On pace | Expected ${exp}% used | Lasts until reset`, will_last: true, delta };
  const apart = before !== null && before.at > start && before.used !== null && now - before.at > 10 * 60_000;
  const burn = apart ? (used - before.used!) / (now - before.at) : 0;
  let tail: string;
  let willLast: boolean | null;
  if (burn > 0) {
    const eta = (100 - used) / burn;
    [tail, willLast] = now + eta >= resets ? ["Lasts until reset", true] : [emptyIn(eta), false];
  } else if (delta > 0 && !apart) [tail, willLast] = ["Ahead of even pace", null];
  else [tail, willLast] = ["Lasts until reset", delta <= 0 ? true : null];
  const head = delta > 0 ? `${trim(delta)}% in deficit` : `${trim(-delta)}% in reserve`;
  return { summary: `${head} | Expected ${exp}% used | ${tail}`, will_last: willLast, delta };
}

function emptyIn(eta: number): string {
  const mins = Math.max(0, round(eta / 60_000));
  if (mins < 120) return `Projected empty in ${mins} min`;
  if (mins < 2880) return `Projected empty in ${Math.floor(mins / 60)}h ${mins % 60}m`;
  return `Runs out in ${round(mins / 1440)}d`;
}

// ---- What it says ----

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10));

// Which pool to spend, from Claude's per-model windows.
function steer(models: readonly ModelWindow[]): string {
  const used = (word: string) => models.find((m) => (m.name ?? "").toLowerCase().includes(word))?.used ?? null;
  const [opus, sonnet] = [used("opus"), used("sonnet")];
  const head = [opus !== null && `Opus ${fmt(opus)}% used`, sonnet !== null && `Sonnet ${fmt(sonnet)}% used`].filter(Boolean).join(" · ");
  if (opus === null && sonnet === null) return "";
  if ((opus ?? 0) >= 85 && (sonnet ?? 0) >= 85) return `${head} — Haiku edits, Sonnet thinking, no Opus`;
  if ((opus ?? 0) >= 85) return `${head} — Sonnet or Haiku; Opus review-only`;
  if ((sonnet ?? 0) >= 85) return `${head} — Opus or Haiku; spare Sonnet`;
  return `${head} — any model fine`;
}

function ago(at: number, now: number): string {
  const m = Math.max(0, round((now - at) / 60_000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  if (round(m / 60) < 24) return `${round(m / 60)} h ago`;
  return `${round(m / 1440)} d ago`;
}

// Why a plan needs looking at: out now, or running out before it resets.
function alarm(p: Reading) {
  const windows = [
    ["Session", p.session_used, p.session_resets, p.pace.session],
    ["Weekly", p.weekly_used, p.weekly_resets, p.pace.weekly],
    ["Monthly", p.monthly_used, p.monthly_resets, null],
  ] as const;
  for (const [label, used, at] of windows) if (used !== null && used >= 100) return { tone: "danger", text: `${label} is out`, resets_at: at };
  for (const [label, , , pace] of windows) {
    if (pace && pace.will_last === false) {
      const when = /(?:Projected empty|Runs out) in (.+)$/.exec(pace.summary)?.[1];
      return { tone: "warn", text: when ? `${label} runs out in ${when}, before it resets` : `${label} runs out before it resets` };
    }
  }
  return null;
}

const meter = (used: number | null, resets: number | null, pace: Pace | null) => ({
  used,
  left: used === null ? null : 100 - used,
  resets_at: resets,
  pace: pace ? pace.summary : null,
  will_last: pace ? pace.will_last : null,
});

function json(p: Reading, now: number) {
  return {
    id: p.provider,
    title: PROVIDERS[p.provider].title,
    account: p.account !== "" ? p.account : null,
    active: p.active,
    disabled: p.disabled,
    alarm: alarm(p),
    plan: p.plan,
    machines: p.machines,
    updated_ago: ago(p.at, now),
    outdated: now - p.at > FRESH,
    note: p.note,
    session: meter(p.session_used, p.session_resets, p.pace.session),
    weekly: meter(p.weekly_used, p.weekly_resets, p.pace.weekly),
    monthly: p.monthly_used !== null ? meter(p.monthly_used, p.monthly_resets, null) : null,
    models: p.models.map((m) => ({ name: m.name, used: m.used, left: m.used == null ? null : 100 - m.used, resets_at: m.resets_at })),
    extra: p.extra,
    steer: steer(p.models),
  };
}

// ---- Tools ----

const percent = { type: ["number", "null"], description: "Percent" } as const;
// One window of a plan: how much of it is used and left, when it resets, and its pace.
const window_: ObjectSchema = {
  type: "object",
  properties: {
    used: percent,
    left: percent,
    resets_at: { type: ["integer", "null"], description: "When it resets, in milliseconds since 1970" },
    pace: { type: ["string", "null"], description: "In the provider's words: a deficit or a reserve against even use, what was expected by now, and whether it lasts" },
    will_last: { type: ["boolean", "null"], description: "Whether the pace lasts until it resets" },
  },
};

const plan: ObjectSchema = {
  type: "object",
  properties: {
    id: { type: "string", enum: ORDER },
    title: { type: "string" },
    account: { type: ["string", "null"] },
    active: { type: "boolean", description: "Whether it's the account in use" },
    disabled: { type: "boolean" },
    alarm: {
      description: "Why it needs looking at: out now, or running out before it resets",
      anyOf: [
        {
          type: "object",
          properties: {
            tone: { type: "string", enum: ["danger", "warn"] },
            text: { type: "string" },
            resets_at: { type: ["integer", "null"], description: "When an exhausted window resets, in milliseconds since 1970" },
          },
        },
        { type: "null" },
      ],
    },
    plan: { type: ["string", "null"] },
    machines: { type: "array", items: { type: "string" }, description: "Where it's signed in" },
    updated_ago: { type: "string", description: "How long ago it was read, like 3 min ago" },
    outdated: { type: "boolean", description: "Whether that's more than 5 minutes" },
    note: { type: ["string", "null"] },
    session: window_,
    weekly: window_,
    monthly: { anyOf: [window_, { type: "null" }] },
    models: {
      type: "array",
      description: "Per-model windows, where the plan has them",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          used: percent,
          left: percent,
          resets_at: { type: ["integer", "null"], description: "When it resets, in milliseconds since 1970" },
        },
      },
    },
    extra: {
      description: "Extra usage this month, in US dollars",
      anyOf: [{ type: "object", properties: { used: { type: "number" }, limit: { type: "number" } } }, { type: "null" }],
    },
    steer: { type: "string", description: "Which pool to spend, from Claude's per-model windows" },
  },
  required: ["id", "title", "active", "disabled", "machines", "updated_ago", "outdated", "session", "weekly", "models", "steer"],
};

/** Every provider's readings as they are now: the devices asked again once none of what they read is fresh. */
async function readings(env: Env<"DB" | "DEVICES">, ids: readonly ProviderId[], device: string | undefined, now: number, force: boolean) {
  const stored = new Map(ids.map((id) => [id, latest(env, id)]));
  // The devices are asked again once none of what they read is fresh: one asking reads every provider, so a provider
  // with no account (Codex, for someone without it), which never has a reading, isn't asked about on every call.
  const stale = force || ![...stored.values()].flat().some((r) => now - r.at < FRESH);
  if (!stale) return { merged: ids.map((id): Merged => ({ shown: stored.get(id)!, insert: [], forget: [], noted: [] })), asked: null };
  const asked = await ask(env, device);
  return { merged: ids.map((id) => merge(env, id, stored.get(id)!, asked, now)), asked };
}

export const status = query({
  description:
    "Every AI plan's limits (or one provider's), each Claude account apart: what's left, the pace, and whether it lasts to reset, in the providers' own words, plus which pool to spend. Fresh when older than 5 minutes, else the last read with its age.",
  args: {
    type: "object",
    properties: {
      provider: { type: "string", enum: ["all", ...ORDER], description: "all (the default) or one" },
      device: { type: "string", description: "one machine to read, by name; omit for every machine's" },
    },
  },
  returns: {
    type: "object",
    properties: {
      at: { type: "integer", description: "When, in milliseconds since 1970" },
      problem: { type: ["string", "null"], description: "Why no device's plans could be read, if none could" },
      providers: { type: "array", description: "Each plan, by provider then account, the one in use first", items: plan },
    },
    required: ["at", "problem", "providers"],
  },
  async handler(args, env: Env<"DB" | "DEVICES">) {
    const now = Date.now();
    const ids = args.provider === undefined || args.provider === "all" ? ORDER : [args.provider];
    const { merged, asked } = await readings(env, ids, args.device, now, false);
    const all = merged.flatMap((m) => m.shown);
    const problem = all.length === 0 && asked && "problem" in asked ? asked.problem : null;
    return { at: now, problem, providers: all.map((p) => json(p, now)) };
  },
});

// Fresh readings every five minutes, so the pace has readings far enough apart to say when a window runs out.
export const keep = schedule({
  cron: "*/5 * * * *",
  description: "Reads every device's AI plans again and keeps what they say",
  async handler(env: Env<"DB" | "DEVICES">, ctx: CallContext) {
    const now = Date.now();
    const { merged } = await readings(env, ORDER, undefined, now, true);
    env.DB.sql.exec("delete from readings where at < ?", now - KEEP);
    for (const id of ORDER) {
      const m = merged[ORDER.indexOf(id)]!;
      for (const account of m.forget) env.DB.sql.exec("delete from readings where provider = ? and account = ?", id, account);
      for (const r of m.insert) {
        env.DB.sql.exec(
          `insert into readings (${columns}) values (${columns.split(",").map(() => "?").join(", ")})`,
          r.provider, r.account, r.machine, JSON.stringify(r.machines), r.at, r.plan, r.active ? 1 : 0, r.disabled ? 1 : 0,
          r.session_used, r.session_resets, r.weekly_used, r.weekly_resets, r.monthly_used, r.monthly_resets,
          JSON.stringify(r.models), JSON.stringify(r.pace), r.extra ? JSON.stringify(r.extra) : null, r.note,
        );
      }
      for (const r of m.noted) {
        env.DB.sql.exec(
          "update readings set note = ?, active = ? where provider = ? and account = ? and at = ?",
          r.note, r.active ? 1 : 0, id, r.account, r.at,
        );
      }
    }
    ctx.changed(["status"]);
  },
});

export const app = defineApp({
  name: "ai-usage",
  title: "AI Usage",
  subtitle: "What's left of your AI plans",
  about: "See what's left of each AI plan, like Claude and Codex, and whether it lasts until it resets.",
  category: "AI",
  icon: "client/icon.svg",
  migrations: [
    `create table readings (
      provider text not null, account text not null, machine text not null, machines text not null,
      at integer not null, plan text, active integer not null, disabled integer not null,
      session_used real, session_resets integer, weekly_used real, weekly_resets integer,
      monthly_used real, monthly_resets integer, models text not null, pace text not null, extra text, note text
    )`,
    "create index readings_newest on readings (provider, account, at)",
  ],
});
