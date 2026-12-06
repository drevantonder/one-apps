// Messenger: the user's Facebook Messenger, read and sent through messenger.com in a Chrome browser. Each account is a
// Chrome profile of its person's (Personal, Work) signed in to messenger.com, which Chrome Profiles keeps in their Vault
// as it keeps every site's, so nothing of the sign-in is kept here: this app's rows only say which profiles are its
// accounts, and why one needs signing in again.
//
// A command opens a browser on the account's profile as it was last saved (`chrome-profiles`' `open`, a throwaway that's
// never saved back: it only reads), and reads or acts in messenger.com's page as Chrome's tools do, running
// `server/page.js`'s functions in it and clicking and typing as a person does. The browser stays open for the next
// command, and Chrome stops it once nobody has used it for a while. Where it runs is Chrome's choice: hidden on its
// person's computer where the One App is open, or a network server's.
import { defineApp, mutation, RefusedError, type Env, type JsonObject, query } from "one";

export const app = defineApp({
  name: "messenger",
  title: "Messenger",
  subtitle: "Your Messenger chats",
  about: "Your AI reads and searches your Facebook Messenger chats, and sends a message when you ask.",
  category: "Connectors",
  icon: "icon.png",
  requires: {
    chrome: "to read Messenger in a browser",
    "chrome-profiles": "to keep your Messenger sign-in as your Chrome profiles are kept",
    notifications: "to tell you when Messenger signs an account out",
  },
  // An account is a row, kept while it's signed in: `why` is set while it needs signing in again.
  migrations: ["create table accounts (name text primary key, why text, at integer not null)"],
});

const HOME = "https://www.messenger.com/";
const SEARCH = '[role="combobox"][aria-label="Search Messenger"]';
const OPENED = '[data-one="chat"]';
const PICKED = '[data-one="tag"]';
const WRITE = '[role="textbox"][aria-label^="Write to"]';

type Dependencies = Env<"DB" | "APPS" | "ASSETS" | "NOTIFY">;
type Json = { [key: string]: any };

const ACCOUNT = {
  type: "string",
  description: "which account, by the name it was signed in as, as messenger_accounts lists them; default the first",
} as const;
const CHAT = "the chat: its name as messenger_chats gives it, or a part of it only one recent chat has";
const TIME = { type: "string", description: "As Messenger shows it, like 11:02 AM or Mon" } as const;

// ---- The accounts ----

function names(env: Env<"DB">): string[] {
  return env.DB.sql.exec<{ name: string }>("select name from accounts order by rowid").toArray().map((r) => r.name);
}

function account(env: Env<"DB">, want: string | undefined): string {
  const all = names(env);
  if (all.length === 0) throw new RefusedError("Messenger isn't signed in yet: messenger_sign_in opens a browser to sign in at");
  if (!want) return all[0]!;
  const found = all.find((name) => name.toLowerCase() === want.toLowerCase());
  if (!found) throw new RefusedError(`No Messenger account called ${want}: it's ${all.join(", ")}`);
  return found;
}

const session = (name: string) => "messenger-" + name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

const firstLine = (text: string) => text.trim().split("\n")[0]!;

// ---- The browser ----

class SignedOut extends Error {}

const chrome = (env: Env<"APPS">, tool: string, args: JsonObject) => env.APPS.call<{ text: string }>("chrome", tool, args);

// Runs one of `server/page.js`'s functions in the page, and gives what it read. A page that asks to sign in throws
// `SignedOut`, which `browse` answers.
async function page(env: Env<"APPS" | "ASSETS">, browser: string, name: string, arg: JsonObject = {}): Promise<Json> {
  const script = await (await env.ASSETS.fetch("server/page.js")).text();
  const run = `async () => (${script})[${JSON.stringify(name)}](${JSON.stringify(arg)})`;
  const { text } = await chrome(env, "evaluate", { session: browser, function: run });
  const result = /### Result\n(.*?)\n### Ran Playwright code/s.exec(text);
  if (!result) throw new Error(firstLine(text.split("### Error\n").pop()!));
  const answer = JSON.parse(result[1]!) as Json;
  if (answer.signed_out === true) throw new SignedOut();
  return answer;
}

const navigate = (env: Env<"APPS">, browser: string) => chrome(env, "navigate", { session: browser, url: HOME });
const type = (env: Env<"APPS">, browser: string, target: string, text: string) => chrome(env, "type", { session: browser, target, text });

// Runs `run` with the account's browser, open on its profile at messenger.com. One that Messenger signed out is kept as
// needing signing in, its person is told, and the call fails saying so.
async function browse<T>(env: Dependencies, want: string | undefined, run: (browser: string) => Promise<T>): Promise<T> {
  const name = account(env, want);
  const browser = session(name);
  await env.APPS.call("chrome-profiles", "open", { profile: name, session: browser, description: "Reading Messenger", url: HOME, save: false });
  await navigate(env, browser);
  try {
    const answer = await run(browser);
    env.DB.sql.exec("update accounts set why = null where name = ?", name);
    return answer;
  } catch (problem) {
    if (!(problem instanceof SignedOut)) throw problem;
    const newly = env.DB.sql.exec("update accounts set why = ? where name = ? and why is null returning name", "Messenger signed it out: sign in again", name).toArray();
    if (newly.length > 0) {
      await env.NOTIFY.send({
        title: `Messenger signed ${name} out`,
        body: "Its messages stop until you sign in again: ask your AI to sign Messenger in.",
      });
    }
    throw new RefusedError(`Messenger isn't signed in on ${name}: messenger_sign_in signs it in again`);
  }
}

// The recent chat `want` names, opened, or the reason it can't be.
async function opened(env: Env<"APPS" | "ASSETS">, browser: string, want: string): Promise<Json> {
  const found = await page(env, browser, "find", { chat: want });
  if (found.chat !== undefined) {
    await chrome(env, "click", { session: browser, target: OPENED });
    return found;
  }
  if (found.refused !== undefined) throw new RefusedError(found.refused);
  throw new RefusedError(`no recent chat called ${JSON.stringify(want)}; recent chats: ${(found.none as string[]).join("; ")}`);
}

// It's sent once the chat list says so.
async function sent(env: Env<"APPS" | "ASSETS">, browser: string, name: string, text: string): Promise<void> {
  const words = (s: string) => s.split(/\s+/).filter(Boolean).join(" ");
  for (let tries = 20; tries > 0; tries--) {
    await navigate(env, browser);
    const { chats } = (await page(env, browser, "chats", {})) as { chats: { chat: string; last: string }[] };
    if (chats.some((c) => c.chat === name && words(c.last) === `You: ${words(text)}`)) return;
    await chrome(env, "wait_for", { session: browser, time: 0.5 });
  }
  throw new Error(`typed the message to ${name}, but it didn't show as sent`);
}

// ---- Tools ----

export const accounts = query({
  description: "The Messenger accounts signed in, the default first, with why one needs signing in again. Give account to the others to pick one.",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      accounts: {
        type: "array",
        items: {
          type: "object",
          properties: {
            account: { type: "string" },
            ok: { type: "boolean", description: "False when it needs signing in again" },
            why: { type: "string", description: "Why it needs signing in again" },
          },
          required: ["account", "ok"],
        },
      },
    },
    required: ["accounts"],
  },
  handler: (_args, env: Env<"DB">) => ({
    accounts: env.DB.sql
      .exec<{ name: string; why: string | null }>("select name, why from accounts order by rowid")
      .toArray()
      .map((a) => (a.why ? { account: a.name, ok: false, why: a.why } : { account: a.name, ok: true })),
  }),
});

export const chats = mutation({
  taskSupport: "optional",
  description:
    "The recent Messenger chats messenger.com shows, newest first, to see what's new or unread, or find a chat to read, each with its last message. Older chats aren't reached. Takes some seconds: a browser reads it.",
  args: { type: "object", properties: { account: ACCOUNT, unread: { type: "boolean", description: "only chats with unread messages" } } },
  returns: {
    type: "object",
    properties: {
      chats: {
        type: "array",
        items: {
          type: "object",
          properties: {
            chat: { type: "string", description: "Its name" },
            unread: { type: "boolean" },
            time: TIME,
            last: { type: "string", description: "Its last message, as the list shows it" },
          },
          required: ["chat", "unread", "time", "last"],
        },
      },
    },
    required: ["chats"],
  },
  handler: (args, env: Dependencies) =>
    browse(env, args.account, async (browser) => {
      const { chats } = await page(env, browser, "chats", { unread: args.unread === true });
      return { chats };
    }),
});

export const read = mutation({
  taskSupport: "optional",
  description:
    "A recent chat's latest messages, as messenger.com shows them when it opens, newest last. Opening a chat marks it read, so one that was unread is marked unread again afterwards, but the sender may see it as seen.",
  args: { type: "object", required: ["chat"], properties: { account: ACCOUNT, chat: { type: "string", description: CHAT } } },
  returns: {
    type: "object",
    properties: {
      chat: { type: "string", description: "The chat's name" },
      messages: {
        type: "array",
        items: {
          type: "object",
          properties: { time: TIME, sender: { type: "string", description: "Who sent it, or You" }, text: { type: "string" } },
          required: ["time", "sender", "text"],
        },
      },
      unread_again: { type: "boolean", description: "For a chat that was unread: whether it was marked unread again" },
      why: { type: "string", description: "Why it couldn't be" },
    },
    required: ["chat", "messages"],
  },
  handler: (args, env: Dependencies) => {
    if (!args.chat) throw new RefusedError("which chat?");
    return browse(env, args.account, async (browser) => {
      const chat = await opened(env, browser, args.chat);
      const { messages } = await page(env, browser, "messages");
      const out: Json = { chat: chat.chat, messages };
      // Opening a chat marks it read: one that was unread is marked unread again, on the list.
      if (chat.unread) {
        try {
          await navigate(env, browser);
          await page(env, browser, "markUnread", { chat: chat.chat });
          out.unread_again = true;
        } catch (problem) {
          if (problem instanceof SignedOut) throw problem;
          out.unread_again = false;
          out.why = `Couldn't mark it unread again: ${firstLine(problem instanceof Error ? problem.message : String(problem))}`;
        }
      }
      if ((messages as unknown[]).length === 0) throw new Error(`no messages showed in ${chat.chat}${out.why ? ". " + out.why : ""}`);
      return out as JsonObject;
    });
  },
});

export const search = mutation({
  taskSupport: "optional",
  description:
    "Messages containing some words, across every chat, as Messenger's search finds them: to find something said when you don't know which chat. Each chat with the message where it has one match, or how many, for messenger_read.",
  args: {
    type: "object",
    required: ["query"],
    properties: { account: ACCOUNT, query: { type: "string", description: "words to find, as you'd type them in Messenger's search" } },
  },
  returns: {
    type: "object",
    properties: {
      matches: {
        type: "array",
        items: {
          type: "object",
          properties: {
            chat: { type: "string" },
            count: { type: "integer", description: "How many of its messages match" },
            time: TIME,
            text: { type: "string", description: "The message, where only one matches" },
          },
          required: ["chat", "count"],
        },
      },
    },
    required: ["matches"],
  },
  handler: (args, env: Dependencies) => {
    if (!args.query) throw new RefusedError("what to search for?");
    return browse(env, args.account, async (browser) => {
      await page(env, browser, "chats", {});
      await type(env, browser, SEARCH, args.query);
      const tagged = await page(env, browser, "tag", { label: `Search messages for ${args.query}` });
      if (tagged.none) throw new Error("Messenger's search didn't show its results");
      await chrome(env, "click", { session: browser, target: PICKED });
      return (await page(env, browser, "matches")) as JsonObject;
    });
  },
});

// Sends to a recent chat, or else to the one person Messenger suggests whose name is exactly `chat`. Anything less
// certain is refused, so a message never goes to the wrong person.
export const send = mutation({
  taskSupport: "optional",
  description:
    "Send a Messenger message, as the user, to a recent chat or to someone by their exact name. It sends a real message to a real person and can't be taken back: only what the user asked to send, to whom they asked. Says to whom it went.",
  args: {
    type: "object",
    required: ["chat", "text"],
    properties: {
      account: ACCOUNT,
      chat: { type: "string", description: CHAT + "; or anyone else by their exact name, as Messenger shows it" },
      text: { type: "string", description: "the message, exactly as the user approved it" },
    },
  },
  returns: { type: "object", properties: { to: { type: "string", description: "The chat it went to, by its name" } }, required: ["to"] },
  handler: (args, env: Dependencies) => {
    if (!args.chat || !args.text) throw new RefusedError("chat and text are required");
    return browse(env, args.account, async (browser) => {
      const found = await page(env, browser, "find", { chat: args.chat });
      let name: string;
      if (found.chat !== undefined) {
        await chrome(env, "click", { session: browser, target: OPENED });
        name = found.chat;
      } else if (found.refused !== undefined) {
        throw new RefusedError(found.refused);
      } else {
        await type(env, browser, SEARCH, args.chat);
        await chrome(env, "wait_for", { session: browser, time: 0.5 });
        const tagged = await page(env, browser, "tag", { label: args.chat.trim(), exact: true });
        if (tagged.refused !== undefined) throw new RefusedError(tagged.refused);
        if (tagged.done !== true) {
          throw new RefusedError(
            `no chat or person called exactly ${JSON.stringify(args.chat)}: messenger_chats lists recent chats; anyone else by the name Messenger shows for them`,
          );
        }
        await chrome(env, "click", { session: browser, target: PICKED });
        name = args.chat.trim();
      }
      await chrome(env, "click", { session: browser, target: WRITE });
      await chrome(env, "type", { session: browser, target: WRITE, text: args.text, slowly: true, submit: true });
      await sent(env, browser, name, args.text);
      return { to: name };
    });
  },
});

export const sign_in = mutation({
  taskSupport: "optional",
  description:
    "For the user: opens a Chrome profile's browser at messenger.com for them to sign in there themselves, under this call and in Vault on any of their devices, where they tap Save once their chats show; never sign in for them. The account is the profile's name, made if there's none. Signs the first account in again when none is given. Tell them, and notifications_send reaches their devices.",
  args: {
    type: "object",
    properties: { account: { type: "string", description: "a name for the account, like Personal or Work, which is its Chrome profile's" } },
  },
  returns: {
    type: "object",
    properties: {
      account: { type: "string", description: "The account they sign in as" },
      then: { type: "string", description: "What to tell them" },
    },
    required: ["account", "then"],
  },
  handler: async (args, env: Dependencies) => {
    const name = args.account?.trim() || names(env)[0] || "Personal";
    const { profiles } = await env.APPS.call<{ profiles: { profile: string }[] }>("chrome-profiles", "list");
    if (!profiles.some((p) => p.profile === name)) await env.APPS.call("chrome-profiles", "create", { name });
    const updating = await env.APPS.call<{ then: string }>("chrome-profiles", "update", { profile: name, url: HOME });
    // It needs signing in until their chats show, as a read finds.
    env.DB.sql.exec(
      "insert into accounts (name, why, at) values (?, ?, ?) on conflict (name) do update set why = excluded.why",
      name,
      "Not signed in yet: sign in in its window, then tap Save",
      Math.floor(Date.now() / 1000),
    );
    return { account: name, then: updating.then };
  },
});

export const sign_out = mutation({
  description:
    "Stop reading an account: it's no longer one here. Its Chrome profile stays, with whatever else is signed in on it, so the user signs Messenger out in it, or removes the profile in Chrome Profiles, if they want it gone.",
  args: {
    type: "object",
    required: ["account"],
    properties: { account: { type: "string", description: "the account's name, as messenger_accounts lists them" } },
  },
  returns: { type: "object", properties: { account: { type: "string" } }, required: ["account"] },
  handler: async (args, env: Dependencies) => {
    const name = account(env, args.account);
    env.DB.sql.exec("delete from accounts where name = ?", name);
    // Its browser may not be open.
    await env.APPS.call("chrome", "close", { session: session(name) }).catch(() => undefined);
    return { account: name };
  },
});
