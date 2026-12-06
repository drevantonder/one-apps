// AGENTS.md: the AGENTS.md and skills every agent tool on every device gets. They're rows of `records` in the network's
// database, oldest first, each a revision; the newest of each says what's current. Each device writes them where its
// agent tools read them (`core/client/src/agent_files.rs`): the One App on a computer, and `one serve run` on a headless
// server, ask `files` every minute.
import { parse } from "yaml";
import { defineApp, mutation, onHook, query, RefusedError, type CallContext, type Env, type ObjectSchema } from "one";

type Kind = "agentsmd" | "skill" | "skill_removed";

interface Revision {
  readonly id: string;
  readonly kind: Kind;
  readonly data: { readonly text?: string; readonly name?: string; readonly files?: { readonly [path: string]: string } };
  readonly time: number;
  readonly by: string | null;
}

type Files = { readonly [path: string]: string };

const skillName = { type: "string", description: "the skill's name, from agents-md_skills, like writing-for-agents" } as const;
const revision = {
  type: "string",
  description: "The new revision's id, for agents-md_restore. Every device's agent tools get it within a minute",
} as const;
const made: ObjectSchema = { type: "object", properties: { id: revision }, required: ["id"] };
const named: ObjectSchema = { type: "object", properties: { name: { type: "string" }, id: revision }, required: ["name", "id"] };

function records(env: Env<"DB">): Revision[] {
  return env.DB.sql
    .exec<{ n: number; kind: Kind; data: string; time: number; by: string | null }>("select n, kind, data, time, by from records order by n")
    .toArray()
    .map((r) => ({ id: String(r.n), kind: r.kind, data: JSON.parse(r.data), time: r.time, by: r.by }));
}

// Keeps a revision, and gives its id.
function keep(env: Env<"DB">, ctx: CallContext, kind: Kind, data: Revision["data"]): string {
  const by = ctx.caller.kind === "person" ? ctx.caller.user : ctx.caller.kind;
  const { n } = env.DB.sql
    .exec<{ n: number }>("insert into records (kind, data, time, by) values (?, ?, ?, ?) returning n", kind, JSON.stringify(data), Date.now(), by)
    .one();
  return String(n);
}

// What's current: AGENTS.md's text, and each skill's files by its name.
function state(all: readonly Revision[]): { text: string; skills: Map<string, Files> } {
  let text = "";
  const skills = new Map<string, Files>();
  for (const { kind, data } of all) {
    if (kind === "agentsmd") text = String(data.text ?? "");
    else if (kind === "skill" && data.name !== undefined && data.files !== undefined) {
      if (invalid(data.name, data.files) === null) skills.set(data.name, data.files);
    } else if (kind === "skill_removed" && data.name !== undefined) skills.delete(data.name);
  }
  return { text, skills };
}

// Whether a skill's file's path leads out of its folder.
const outside = (path: string) => path.startsWith("/") || path.includes("\\") || path.split("/").some((part) => ["", ".", ".."].includes(part));

function invalid(name: string, files: Files): string | null {
  if (!/^[a-z0-9-]+$/.test(name)) return "Not added: skill names are lowercase words joined by -";
  if (typeof files["SKILL.md"] !== "string") return "Not added: a skill needs a SKILL.md";
  const path = Object.keys(files).find(outside);
  return path === undefined ? null : `${path} isn't a path inside the skill`;
}

// A SKILL.md's frontmatter as agent tools read it: YAML between a first line of --- and the next. A string says what's
// wrong with it.
function frontmatter(markdown: string | undefined): { [key: string]: string } | string {
  const lines = (markdown ?? "").split(/\r?\n/);
  if (lines[0] !== "---") return "first line must be ---, starting its frontmatter";
  const end = lines.findIndex((line, i) => i > 0 && line.trimEnd() === "---");
  if (end < 0) return "frontmatter must end with a line of ---";
  let front: unknown;
  try {
    front = parse(lines.slice(1, end).join("\n"));
  } catch {
    return "frontmatter isn't YAML";
  }
  if (typeof front !== "object" || front === null || Array.isArray(front)) return "frontmatter isn't YAML";
  const out: { [key: string]: string } = {};
  for (const [key, value] of Object.entries(front)) if (typeof value === "string" && value.trim() !== "") out[key] = value.trim();
  return out;
}

// Agent tools load a skill by its frontmatter's name and description.
function unintroduced(name: string, files: Files): string | null {
  const example = `---\nname: ${name}\ndescription: what it's for, and when to use it\n---`;
  const front = frontmatter(files["SKILL.md"]);
  if (typeof front === "string") return `Not added: SKILL.md's ${front}:\n${example}`;
  if (front.name === name && front.description !== undefined) return null;
  if (front.name !== undefined && front.description !== undefined) return `Not added: SKILL.md's frontmatter names it ${front.name}, not ${name}: they must be the same`;
  if (front.name !== undefined) return `Not added: SKILL.md's frontmatter has no description, which says what it's for and when to use it:\n${example}`;
  return `Not added: SKILL.md's frontmatter has no name; it starts:\n${example}`;
}

function skillFiles(skills: Map<string, Files>, name: string): Files {
  const files = skills.get(name);
  if (files) return files;
  throw new RefusedError(
    `No skill ${name}: ` + (skills.size === 0 ? "there are none yet; agents-md_skill_set adds one" : `there's ${[...skills.keys()].join(", ")}`),
  );
}

const lines = (text: string) => (text === "" ? [] : text.split("\n"));

function firstChange(before: string, now: string): string {
  const [a, b] = [lines(before), lines(now)];
  let same = 0;
  while (same < a.length && same < b.length && a[same] === b[same]) same++;
  if (same < b.length) return `+ ${b[same]!.slice(0, 100)}`;
  if (same < a.length) return `- ${a[same]!.slice(0, 100)}`;
  return "no change";
}

function history(all: readonly Revision[], skill: string | undefined) {
  const shown: { record: Revision; now: string | null }[] = [];
  for (const record of all) {
    if (skill === undefined && record.kind === "agentsmd") shown.push({ record, now: String(record.data.text ?? "") });
    else if (skill !== undefined && record.kind === "skill" && record.data.name === skill) {
      const files = Object.entries(record.data.files ?? {}).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
      shown.push({ record, now: files.map(([path, text]) => `--- ${path}\n${text}\n`).join("") });
    } else if (skill !== undefined && record.kind === "skill_removed" && record.data.name === skill) shown.push({ record, now: null });
  }
  let before = "";
  const revisions = shown.map(({ record, now }) => {
    const revision = {
      id: record.id,
      time: new Date(record.time).toISOString(),
      by: record.by,
      size: new TextEncoder().encode(now ?? "").length,
      change: now === null ? "removed" : firstChange(before, now),
    };
    before = now ?? "";
    return revision;
  });
  return revisions.reverse();
}

// The files as JSON with each object's keys in order, so what's the same hashes the same.
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.entries(value).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export const get = query({
  description:
    "The AGENTS.md every agent tool on every device gets: written to ~/.agents/AGENTS.md and symlinked for Claude Code (CLAUDE.md), Codex, OpenCode, Amp, Antigravity and fx. Read it before agents-md_set, which replaces all of it.",
  args: { type: "object", properties: {} },
  returns: { type: "object", properties: { text: { type: "string", description: "The whole AGENTS.md, as markdown" } }, required: ["text"] },
  handler: (_args, env: Env<"DB">) => ({ text: state(records(env)).text }),
});

// What a device writes (`core/client/src/agent_files.rs`), with the hash of it, and only that where the device has it.
export const files = query({
  description:
    "AGENTS.md and every skill's files, as each device writes them where its agent tools read them: a device asks every minute, giving `have`, the `hash` of what it has, so it's answered only what's changed.",
  args: { type: "object", properties: { have: { type: "string", description: "the hash of the files the device has" } } },
  returns: {
    type: "object",
    properties: {
      hash: { type: "string" },
      text: { type: "string", description: "AGENTS.md. Absent, with the rest, where `have` is the hash" },
      skills: {
        type: "object",
        additionalProperties: { type: "object", additionalProperties: { type: "string" } },
        description: "Each skill's files' text by their paths, by its name",
      },
      revisions: { type: "array", items: { type: "string" }, description: "Every text AGENTS.md has had" },
    },
    required: ["hash"],
  },
  handler: async (args, env: Env<"DB">) => {
    const all = records(env);
    const { text, skills } = state(all);
    const current = {
      text,
      skills: Object.fromEntries(skills),
      revisions: all.filter((r) => r.kind === "agentsmd").map((r) => String(r.data.text ?? "")),
    };
    const hash = await sha256(stable(current));
    return args.have === hash ? { hash } : { ...current, hash };
  },
});

const HEADER =
  "<!-- AGENTS.md in the One App keeps this the same on every device: change it with agents-md_set (`one agents-md set`), and add a skill for every agent with agents-md_skill_set. Edited here, it stays on this device and stops updating for every tool linked to it. -->";
const SKILL_MARKER =
  "This skill is kept the same on every device. Change it with agents-md_skill_set; delete this file to take the folder over.\n";
const underComment = (text: string) =>
  text.startsWith("<!--") && text.includes("-->") ? text.slice(text.indexOf("-->") + 3).trim() : text.trim();

export const agentFiles = onHook({
  hook: "agent_files",
  handler(_about, env: Env<"DB">) {
    const all = records(env);
    const { text, skills } = state(all);
    return {
      files: text
        ? [
            {
              path: ".agents/AGENTS.md",
              content: `${HEADER}\n\n${underComment(text)}\n`,
              revisions: all.filter((r) => r.kind === "agentsmd").map((r) => String(r.data.text ?? "")),
              links: [
                "$CODEX_HOME/AGENTS.md",
                ".config/amp/AGENTS.md",
                ".config/opencode/AGENTS.md",
                "$CLAUDE_CONFIG_DIR/CLAUDE.md",
                ".fx/AGENTS.md",
                ".gemini/AGENTS.md",
              ],
            },
          ]
        : [],
      skills: {
        mark: ".synced-one-agents",
        marker: SKILL_MARKER,
        match: "exists",
        takeover: [".synced-one"],
        roots: ["claude", "agents", "gemini"],
        skills: Object.fromEntries(skills),
      },
    };
  },
});

export const set = mutation({
  description:
    "Replace the AGENTS.md (CLAUDE.md) every agent tool on every device gets, its instructions: all of it, so start from agents-md_get's text. agents-md_history keeps the old one.",
  args: { type: "object", properties: { text: { type: "string", description: "the whole new AGENTS.md, as markdown" } }, required: ["text"] },
  returns: made,
  handler: (args, env: Env<"DB">, ctx) => ({ id: keep(env, ctx, "agentsmd", { text: args.text }) }),
});

export const skills = query({
  description: "Every skill on every device: its name and description. agents-md_skill reads one's files.",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      skills: {
        type: "array",
        items: { type: "object", properties: { name: { type: "string" }, description: { type: "string" } }, required: ["name", "description"] },
      },
    },
    required: ["skills"],
  },
  handler: (_args, env: Env<"DB">) => ({
    skills: [...state(records(env)).skills].map(([name, files]) => {
      const front = frontmatter(files["SKILL.md"]);
      return { name, description: (typeof front === "object" && front.description) || "" };
    }),
  }),
});

export const skill = query({
  description: "One skill's files, each one's text by its path in the skill.",
  args: { type: "object", properties: { name: skillName }, required: ["name"] },
  returns: {
    type: "object",
    properties: {
      name: { type: "string" },
      files: { type: "object", additionalProperties: { type: "string" }, description: "Each file's text, by its path" },
    },
    required: ["name", "files"],
  },
  handler: (args, env: Env<"DB">) => ({ name: args.name, files: skillFiles(state(records(env)).skills, args.name) }),
});

export const skill_set = mutation({
  description:
    "Add or replace a skill on every device: all of its files, SKILL.md among them, starting with frontmatter giving its name and description (what it's for, and when to use it).",
  args: {
    type: "object",
    properties: {
      name: { type: "string", description: "the skill's folder name: lowercase words joined by -, like writing-for-agents" },
      files: {
        type: "object",
        additionalProperties: { type: "string" },
        description:
          'each file\'s path within the skill → its text, like { "SKILL.md": "---\\nname: writing-for-agents\\ndescription: ...\\n---\\n..." }',
      },
    },
    required: ["name", "files"],
  },
  returns: named,
  handler: (args, env: Env<"DB">, ctx) => {
    const files = args.files as Files;
    const why = invalid(args.name, files) ?? unintroduced(args.name, files);
    if (why !== null) throw new RefusedError(why);
    return { name: args.name, id: keep(env, ctx, "skill", { name: args.name, files }) };
  },
});

export const skill_remove = mutation({
  description: "Remove a skill from every device. agents-md_history with its name, then agents-md_restore, brings it back.",
  args: { type: "object", properties: { name: skillName }, required: ["name"] },
  returns: named,
  handler: (args, env: Env<"DB">, ctx) => {
    skillFiles(state(records(env)).skills, args.name);
    return { name: args.name, id: keep(env, ctx, "skill_removed", { name: args.name }) };
  },
});

export const history_ = query({
  name: "history",
  description:
    "Every revision of AGENTS.md, or of a skill if given its name, newest first: each one's id (for agents-md_restore), when (ISO 8601), who made it, its size and its first changed line.",
  args: {
    type: "object",
    properties: { name: { type: "string", description: "a skill's name, from agents-md_skills, like writing-for-agents; omit for AGENTS.md" } },
  },
  returns: {
    type: "object",
    properties: {
      revisions: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "For agents-md_restore" },
            time: { type: "string", description: "When, in ISO 8601" },
            by: { type: ["string", "null"], description: "Who made it" },
            size: { type: "integer", description: "In bytes" },
            change: { type: "string", description: "Its first changed line, + added or - taken out, or removed" },
          },
          required: ["id", "time", "by", "size", "change"],
        },
      },
    },
    required: ["revisions"],
  },
  handler: (args, env: Env<"DB">) => ({ revisions: history(records(env), args.name) }),
});

export const restore = mutation({
  description:
    "Make an older revision of AGENTS.md or a skill the current one again, on every device. The one it replaces stays in agents-md_history.",
  args: { type: "object", properties: { id: { type: "string", description: "the revision's id, from agents-md_history" } }, required: ["id"] },
  returns: {
    type: "object",
    properties: { id: revision, name: { type: ["string", "null"], description: "The skill it restored, or null for AGENTS.md" } },
    required: ["id", "name"],
  },
  handler: (args, env: Env<"DB">, ctx) => {
    const found = records(env).find((r) => r.id === args.id);
    if (!found) throw new RefusedError(`No revision ${args.id}: ids come from agents-md_history`);
    if (found.kind === "agentsmd") return { id: keep(env, ctx, "agentsmd", found.data), name: null };
    if (found.kind === "skill" && found.data.name !== undefined && found.data.files !== undefined) {
      const why = invalid(found.data.name, found.data.files);
      if (why !== null) throw new RefusedError(why);
      return { id: keep(env, ctx, "skill", found.data), name: found.data.name };
    }
    throw new RefusedError(`${args.id} isn't a revision of AGENTS.md or a skill`);
  },
});

export const app = defineApp({
  name: "agents-md",
  title: "Agent Instructions",
  subtitle: "Rules for your AI",
  about:
    "The instructions and skills every AI tool on every device follows, like Claude Code and Codex, written in one place. Every change is kept, so you can go back.",
  category: "AI",
  icon: "icon.svg",
  // Its data is the network's: its instructions and skills reach every agent in it.
  own: "network",
  migrations: ["create table records (n integer primary key, kind text not null, data text not null, time integer not null, by text)"],
});
