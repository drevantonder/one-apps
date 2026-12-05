// Agent Memory: OptMem (github.com/VictorTaelin/OptMem) as an app. One log of one-line memories, kept forever, and a
// binary tree of one-line summaries over it, which the agents write when a note asks. Its tools are memo's commands,
// and work as they do there.
//
// A memory is a row of `log`, whose id is its place, from 0, and a summary a row of `tree`: block
// `[k * size, (k + 1) * size)` of the log. Each level of the tree is a dense prefix, so its row count says how far it
// got. The memory is the network's: every agent's in it.
import { defineApp, mutation, query, RefusedError, type Env, type ObjectSchema } from "one";

// The memory context: how many lines wake gives (about 8k tokens).
const WAKE_LINES = 96;
// The longest one memory may be, in bytes.
const ENTRY = 280;
// A wake part's or recall's largest size, in bytes, and a part's most lines, so no harness cuts it.
const PART_BYTES = 20_000;
const PART_LINES = 500;
// Blocks up to this many memories compress from the log itself; bigger ones from their halves.
const RAW_MAX = 16;

type Db = Env<"DB">;
type Block = readonly [lo: number, hi: number];

/** A line of the memory: a memory (one apart, with its `id` and `date`), or the summary of a block (`text` null until written). */
interface Line {
  readonly lo: number;
  readonly hi: number;
  readonly id?: number;
  readonly date?: string;
  readonly text: string | null;
}

interface Memory {
  readonly id: number;
  readonly date: string;
  readonly text: string;
}

const bytes = (text: string) => new TextEncoder().encode(text).length;

const blockArg = { type: "string", description: "a block id, as wake or a nap prompt gives it, like 16-31" } as const;
// One line of the memory: a memory (`hi` one past `lo`, with its `id` and `date`), or the summary of a block.
const line: ObjectSchema = {
  type: "object",
  properties: {
    lo: { type: "integer", description: "The first memory it covers" },
    hi: { type: "integer", description: "One past the last memory it covers" },
    id: { type: "integer", description: "A memory's id" },
    date: { type: "string", description: "A memory's day, YYYY-MM-DD" },
    text: { type: ["string", "null"], description: "The memory, or the summary: null for one not written yet" },
  },
  required: ["lo", "hi", "text"],
};
const nap = { type: ["string", "null"], description: "The next compression to do before your next action, as a prompt, or null if there's none" } as const;

// ---- The store ----

const count = (env: Db) => env.DB.sql.exec<{ n: number }>("select count(*) as n from log").one().n;

const slice = (env: Db, lo: number, hi: number): Memory[] =>
  env.DB.sql.exec<{ id: number; date: string; text: string }>("select id, date, text from log where id >= ? and id < ? order by id", lo, hi).toArray();

function summary(env: Db, lo: number, hi: number): string | null {
  const row = env.DB.sql.exec<{ text: string }>("select text from tree where size = ? and k = ?", hi - lo, Math.floor(lo / (hi - lo))).toArray()[0];
  return row ? row.text : null;
}

// How many blocks each level holds.
const levels = (env: Db): Map<number, number> =>
  new Map(env.DB.sql.exec<{ size: number; n: number }>("select size, count(*) as n from tree group by size").toArray().map((r) => [r.size, r.n]));

// Blocks that can be built and haven't been, smallest first.
function pending(env: Db, t: number, limit: number): Block[] {
  const have = levels(env);
  const out: Block[] = [];
  for (let size = 2; size <= t && out.length < limit; size *= 2) {
    for (let k = have.get(size) ?? 0; k <= Math.floor(t / size) - 1 && out.length < limit; k++) out.push([k * size, (k + 1) * size]);
  }
  return out;
}

function pendingCount(env: Db, t: number): number {
  const have = levels(env);
  let sum = 0;
  for (let size = 2; size <= t; size *= 2) sum += Math.max(0, Math.floor(t / size) - (have.get(size) ?? 0));
  return sum;
}

// ---- Blocks, as memo's ----

// Tiles [0, t) with aligned power-of-two blocks, keeping a block whole if its size is at most alpha times its age.
function tile(t: number, alpha: number): Block[] {
  let root = 1;
  while (root < t) root *= 2;
  const stack: Block[] = [[0, root]];
  const out: Block[] = [];
  for (let next = stack.shift(); next; next = stack.shift()) {
    const [lo, hi] = next;
    if (lo >= t) continue;
    const size = hi - lo;
    if (size > 1 && (hi > t || size > alpha * (t - lo))) {
      const mid = (lo + hi) / 2;
      stack.unshift([lo, mid], [mid, hi]);
    } else out.push([lo, hi]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

// The blocks wake gives: at most `budget`, finest near t. Detail decays with age, so recent memories stay word for word
// and old ones collapse; if everything fits, nothing is compressed.
function cover(t: number, budget: number): Block[] {
  if (t <= 0) return [];
  if (t <= budget) return Array.from({ length: t }, (_, i) => [i, i + 1] as const);
  let [low, high] = [0, 1];
  for (let i = 0; i < 60; i++) {
    const mid = (low + high) / 2;
    if (tile(t, mid).length > budget) low = mid;
    else high = mid;
  }
  return spend(tile(t, high), budget);
}

// Sizes jump in powers of two, so alpha alone can undershoot: what's left is spent on the present.
function spend(blocks: Block[], budget: number): Block[] {
  let out = blocks;
  while (out.length < budget) {
    const i = out.findLastIndex(([a, z]) => z - a > 1);
    if (i < 0) break;
    const [a, z] = out[i]!;
    out = [...out.slice(0, i), [a, (a + z) / 2], [(a + z) / 2, z], ...out.slice(i + 1)];
  }
  return out;
}

// `<lo>-<hi>` as wake and the nap prompts give it: inclusive at both ends, and a real block, an aligned power of two.
function block(id: string): Block {
  const match = /^(\d+)-(\d+)$/.exec(id.trim());
  if (!match) throw new RefusedError(`'${id}' is not a block id. Copy it from the prompt, like 16-31.`);
  const [lo, hi] = [Number(match[1]), Number(match[2]) + 1];
  const n = hi - lo;
  if (n < 2 || (n & (n - 1)) !== 0 || lo % n !== 0) throw new RefusedError(`${id} is not a block. Copy an id wake gives, like 16-31.`);
  return [lo, hi];
}

function oneLine(text: string): string {
  const trimmed = text.trim();
  const lines = trimmed.split(/\r\n|\r|\n/).length;
  if (trimmed === "") throw new RefusedError("Empty. A memory is one line of text.");
  if (lines > 1) throw new RefusedError(`${lines} lines. A memory is one line: merge them, or note them separately.`);
  if (bytes(trimmed) > ENTRY) {
    throw new RefusedError(`Too long: ${bytes(trimmed)} bytes, limit ${ENTRY}. Accented characters cost 2 bytes. Compress it further.`);
  }
  return trimmed;
}

// The prompt for one compression.
function napPrompt(env: Db, lo: number, hi: number, left: number): string {
  let body: string;
  if (hi - lo <= RAW_MAX) body = slice(env, lo, hi).map((m) => `  ${entry(m)}`).join("\n");
  else {
    const mid = (lo + hi) / 2;
    body = (
      [[lo, mid], [mid, hi]] as const
    )
      .map(([a, b]) => {
        const text = summary(env, a, b);
        if (text === null) throw new Error(`The summary of #${a}-${b - 1} is missing. Run: agent-memory_forget ${a}-${b - 1}`);
        return `  #${a}-${b - 1} ${text}`;
      })
      .join("\n");
  }
  const tail = left === 0 ? "" : left === 1 ? "\n1 compression remains after this one." : `\n${left} compressions remain after this one.`;
  return (
    `Compress memories #${lo}-${hi - 1} into one line of at most ${ENTRY} bytes.\n` +
    `Keep what has lasting effect, drop what does not. Invent nothing.\n\n${body}\n${tail}\n` +
    `Run: agent-memory_nap with block "${lo}-${hi - 1}" and text "<your line>"`
  );
}

function nextNap(env: Db, t: number): string | null {
  const [next] = pending(env, t, 1);
  return next ? napPrompt(env, next[0], next[1], pendingCount(env, t) - 1) : null;
}

// The lines of the memory as of t: a memory, or a summary, which is null until it's written.
function document(env: Db, t: number): Line[] {
  const blocks = cover(t, WAKE_LINES);
  const first = blocks.find(([lo, hi]) => hi - lo === 1)?.[0] ?? t;
  const raw = new Map(slice(env, first, t).map((m) => [m.id, m]));
  const sums = new Map(env.DB.sql.exec<{ size: number; k: number; text: string }>("select size, k, text from tree").toArray().map((r) => [`${r.size}/${r.k}`, r.text]));
  return blocks.map(([lo, hi]) =>
    hi - lo === 1 ? { lo, hi, ...raw.get(lo)! } : { lo, hi, text: sums.get(`${hi - lo}/${Math.floor(lo / (hi - lo))}`) ?? null },
  );
}

const entry = (m: Memory) => `#${m.id} ${m.date} ${m.text}`;

// A line as wake gives it, or null for a summary that isn't written.
function lineText(l: Line): string | null {
  if (l.id !== undefined) return entry(l as Memory);
  return l.text === null ? null : `#${l.lo}-${l.hi - 1} ${l.text}`;
}

function paginate(lines: readonly string[]): string[][] {
  const parts: string[][] = [];
  let part: string[] = [];
  let size = 0;
  for (const text of lines) {
    const n = bytes(text) + 1;
    if (part.length > 0 && (part.length >= PART_LINES || size + n > PART_BYTES)) {
      parts.push(part);
      [part, size] = [[text], n];
    } else {
      part.push(text);
      size += n;
    }
  }
  if (part.length > 0) parts.push(part);
  return parts;
}

function plural(n: number, word: string): string {
  if (n === 1) return `1 ${word}`;
  if (word.endsWith("y")) return `${n} ${word.slice(0, -1)}ies`;
  if (/[shx]$/.test(word)) return `${n} ${word}es`;
  return `${n} ${word}s`;
}

// ---- Tools ----

export const wake = query({
  description:
    "Read your memory: the first call of every session. Recent memories word for word, older ones as summaries, oldest first, in parts that fit any harness: run each part until one says you are awake.",
  args: {
    type: "object",
    properties: {
      part: { type: "integer", description: "which part, from 1; a part that isn't the last says how to read the next" },
      T: { type: "integer", description: "the snapshot a later part reads, as the previous part gives it" },
      format: {
        type: "string",
        enum: ["text", "json"],
        description: "json for the screen: every line as `memory`, a summary not yet written as null; text (the default) to read, in parts",
      },
    },
  },
  returns: {
    type: "object",
    properties: {
      count: { type: "integer", description: "How many memories there are, the snapshot T" },
      part: { type: "integer", description: "Which part this is, from 1" },
      parts: { type: "integer", description: "How many parts there are" },
      lines: { type: "array", items: { type: "string" }, description: "This part's lines, oldest first: #<id> <date> <memory>, or #<lo>-<hi> <summary>" },
      memory: { type: "array", items: line, description: "With format json: every line, oldest first" },
      awake: { type: "boolean", description: "Whether you've read it all" },
      next: { type: ["string", "null"], description: "What to run next, until you're awake" },
      nap,
    },
    required: ["count"],
  },
  handler(args, env: Db) {
    const now = count(env);
    if (args.format === "json") return { count: now, memory: document(env, now) };
    const k = args.part ?? 1;
    const t = args.T ?? now;
    if (t > now) throw new RefusedError(`T=${t}, but the memory holds ${plural(now, "memory")}. Run: agent-memory_wake`);
    if (t === 0) return { count: 0, part: 1, parts: 1, lines: [], awake: true, next: "No memories yet. Record the first with agent-memory_note.", nap: null };
    const lines = document(env, t);
    const missing = lines.find((l) => l.text === null);
    if (missing) {
      const prompt = nextNap(env, t);
      if (prompt === null) throw new Error(`The summary of #${missing.lo}-${missing.hi - 1} is missing. Run: agent-memory_forget ${missing.lo}-${missing.hi - 1}`);
      return {
        count: t,
        lines: [],
        awake: false,
        next:
          `Cannot wake: the memory context needs #${missing.lo}-${missing.hi - 1}, which is not compressed yet. ` +
          `Do the ${plural(pendingCount(env, t), "compression")} nap gives, then run agent-memory_wake again.`,
        nap: prompt,
      };
    }
    // The part asked for, and whether there's more to read.
    const parts = paginate(lines.map((l) => lineText(l)!));
    if (k < 1 || k > parts.length) throw new RefusedError(`No part ${k}: the memory has ${plural(parts.length, "part")}. Run: agent-memory_wake`);
    const awake = k === parts.length;
    return {
      count: t,
      part: k,
      parts: parts.length,
      lines: parts[k - 1]!,
      awake,
      next: awake ? null : `Not awake yet. Run: agent-memory_wake with part ${k + 1} and T ${t}`,
      nap: awake ? nextNap(env, t) : null,
    };
  },
});

export const note = mutation({
  description: `Remember something: record one memory, one line of at most ${ENTRY} bytes, for every agent to recall. If it asks a compression, do it before your next action.`,
  args: {
    type: "object",
    properties: { text: { type: "string", description: `one line, at most ${ENTRY} bytes, like "Sam wants mockups before any UI is built."` } },
    required: ["text"],
  },
  returns: { type: "object", properties: { id: { type: "integer", description: "The memory's id" }, nap }, required: ["id", "nap"] },
  handler(args, env: Db) {
    const text = oneLine(args.text);
    const id = count(env);
    env.DB.sql.exec("insert into log (id, date, text) values (?, ?, ?)", id, new Date().toISOString().slice(0, 10), text);
    return { id, nap: nextNap(env, id + 1) };
  },
});

export const nap_ = mutation({
  name: "nap",
  description: "Do the pending compressions: without block and text, gives the next one; with them, saves that summary and gives the next.",
  args: {
    type: "object",
    properties: { block: blockArg, text: { type: "string", description: `the summary: one line, at most ${ENTRY} bytes` } },
  },
  returns: {
    type: "object",
    properties: {
      saved: { type: ["string", "null"], description: "The block whose summary it saved, if it saved one" },
      nap: { ...nap, description: "The next compression, as a prompt, or null once nothing is left to compress" },
      left: { type: "integer", description: "How many compressions are left, that one among them" },
    },
    required: ["saved", "nap", "left"],
  },
  handler(args, env: Db) {
    const t = count(env);
    if (args.block === undefined && args.text === undefined) return { saved: null, nap: nextNap(env, t), left: pendingCount(env, t) };
    if (args.block === undefined || args.text === undefined) throw new RefusedError("Give both block and text, as the prompt says, or neither for the next compression.");
    const [lo, hi] = block(args.block);
    const [next] = pending(env, t, 1);
    if (!next) return { saved: null, nap: null, left: 0 };
    if (next[0] === lo && next[1] === hi) {
      const size = hi - lo;
      env.DB.sql.exec("insert into tree (size, k, text) values (?, ?, ?)", size, Math.floor(lo / size), oneLine(args.text));
      return { saved: `${lo}-${hi - 1}`, nap: nextNap(env, t), left: pendingCount(env, t) };
    }
    if (summary(env, lo, hi) === null) {
      throw new RefusedError(`Wrong block: ${args.block}. Blocks are built in order; the next is ${next[0]}-${next[1] - 1}. Run: agent-memory_nap`);
    }
    return { saved: null, nap: nextNap(env, t), left: pendingCount(env, t) };
  },
});

export const recall = query({
  description:
    "Search every memory ever recorded, word for word, with a case-insensitive regular expression, to remember what was decided or tried. Gives the newest matches that fit.",
  args: {
    type: "object",
    properties: { pattern: { type: "string", description: "a regular expression, like kitchen|reno or deploy.*failed" } },
    required: ["pattern"],
  },
  returns: {
    type: "object",
    properties: {
      matches: { type: "array", items: { type: "string" }, description: "The newest that fit, oldest first: #<id> <date> <memory>" },
      count: { type: "integer", description: "How many matched: more than are given where a narrower regex is needed" },
    },
    required: ["matches", "count"],
  },
  // One pass, keeping only the newest matches that fit: a vague pattern matches the whole log.
  handler(args, env: Db) {
    let pattern: RegExp;
    try {
      pattern = new RegExp(args.pattern, "iu");
    } catch (why) {
      throw new RefusedError(`bad regex: ${why instanceof Error ? why.message : String(why)}`);
    }
    const tail: string[] = [];
    let [from, hits, size] = [0, 0, 0];
    for (;;) {
      const rows = slice(env, from, from + 4096);
      for (const memory of rows) {
        const text = entry(memory);
        if (!pattern.test(text)) continue;
        hits++;
        tail.push(text);
        size += bytes(text) + 1;
        // Drops the oldest matches kept until what's kept fits a part.
        while (size > PART_BYTES) size -= bytes(tail.shift()!) + 1;
      }
      if (rows.length < 4096) break;
      from += 4096;
    }
    return { matches: tail, count: hits };
  },
});

export const zoom = query({
  description: "Open one node of the memory's tree into its two halves, each a summary or, once single, the memory itself.",
  args: { type: "object", properties: { block: blockArg }, required: ["block"] },
  returns: {
    type: "object",
    properties: { halves: { type: "array", items: line, description: "Its halves that have memories yet" } },
    required: ["halves"],
  },
  handler(args, env: Db) {
    const [lo, hi] = block(args.block);
    const t = count(env);
    if (lo >= t) throw new RefusedError(`#${args.block} is beyond the memory: it holds ${plural(t, "memory")}. Run: agent-memory_wake`);
    const mid = (lo + hi) / 2;
    // A half in the future has no memories yet.
    const halves = ([[lo, mid], [mid, hi]] as const)
      .filter(([a]) => a < t)
      .map(([a, b]): Line => (b - a === 1 ? { lo: a, hi: b, ...slice(env, a, b)[0]! } : { lo: a, hi: b, text: summary(env, a, b) }));
    return { halves };
  },
});

export const forget = mutation({
  description: "Drop a bad summary and every one built on it; agent-memory_nap writes them again. The memories themselves are never touched.",
  args: { type: "object", properties: { block: blockArg }, required: ["block"] },
  returns: {
    type: "object",
    properties: { forgot: { type: "integer", description: "How many summaries it dropped, for agent-memory_nap to write again" } },
    required: ["forgot"],
  },
  handler(args, env: Db) {
    const [lo, hi] = block(args.block);
    const t = count(env);
    const have = levels(env);
    let gone = 0;
    for (let size = hi - lo; size <= t; size *= 2) {
      const k = Math.floor(lo / size);
      env.DB.sql.exec("delete from tree where size = ? and k >= ?", size, k);
      gone += Math.max(0, (have.get(size) ?? 0) - k);
    }
    if (gone === 0) throw new RefusedError(`No summary at ${args.block}.`);
    return { forgot: gone };
  },
});

const realDate = (date: string) => /^\d{4}-\d{2}-\d{2}$/.test(date) && new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date;

export const import_ = mutation({
  name: "import",
  description: "Bulk-load dated memories, to start a memory from older records: lines of 'YYYY-MM-DD <text>', oldest first, none older than the newest memory already here.",
  args: {
    type: "object",
    properties: { text: { type: "string", description: "lines of 'YYYY-MM-DD <text>', like 2026-11-08 Sam wants mockups before any UI is built." } },
    required: ["text"],
  },
  returns: {
    type: "object",
    properties: {
      first: { type: "integer", description: "The first imported memory's id" },
      last: { type: "integer", description: "The last one's" },
      left: { type: "integer", description: "How many compressions are pending: run agent-memory_nap" },
    },
    required: ["first", "last", "left"],
  },
  handler(args, env: Db) {
    const t = count(env);
    let last = t > 0 ? slice(env, t - 1, t)[0]!.date : "0000-00-00";
    const items: { date: string; body: string }[] = [];
    args.text.split("\n").forEach((text, index) => {
      if (text.trim() === "") return;
      const i = index + 1;
      const space = text.indexOf(" ");
      const date = space < 0 ? text : text.slice(0, space);
      const body = space < 0 ? "" : text.slice(space + 1).trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new RefusedError(`line ${i}: expected 'YYYY-MM-DD <text>', got: ${text}`);
      if (!realDate(date)) throw new RefusedError(`line ${i}: ${date} is not a real date.`);
      if (date < last) throw new RefusedError(`line ${i}: date ${date} precedes the previous memory (${last}).`);
      if (body === "" || bytes(body) > ENTRY || body.includes("\r")) throw new RefusedError(`line ${i}: ${bytes(body)} bytes, limit ${ENTRY}.`);
      items.push({ date, body });
      last = date;
    });
    if (items.length === 0) throw new RefusedError("No memories in that text.");
    items.forEach(({ date, body }, i) => env.DB.sql.exec("insert into log (id, date, text) values (?, ?, ?)", t + i, date, body));
    return { first: t, last: t + items.length - 1, left: pendingCount(env, t + items.length) };
  },
});

export const app = defineApp({
  name: "agent-memory",
  title: "Agent Memory",
  subtitle: "One memory for all your AI",
  about: "Your AI remembers who you are, what you decided and what it tried, across every session, device and AI tool you use.",
  category: "AI",
  icon: "client/icon.svg",
  // Its data is the network's: its memory is every agent's in it.
  own: "network",
  migrations: [
    "create table log (id integer primary key, date text not null, text text not null)",
    "create table tree (size integer not null, k integer not null, text text not null, primary key (size, k))",
  ],
});
