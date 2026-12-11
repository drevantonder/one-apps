// iMessage: the user's Messages on their Mac, through the One App there. Its helper is a small app of its own, built and signed with
// a Developer ID by `tooling/mac-helper` from `server/bin/helper/`, which the One App on the Mac runs as an MCP server
// over stdio (`env.MCP`), fetched from where `server/checksums.json` names its build. Each of its tools is a function of
// the helper's. A Mac's person allows that helper alone, under its own name.
import { defineApp, mutation, query, RefusedError, type Env, type JsonObject, type JsonValue, type ObjectSchema } from "one";
import build from "./checksums.json" with { type: "json" };

export const app = defineApp({
  name: "imessage",
  title: "iMessage",
  subtitle: "Your Mac's texts",
  about: "Your AI reads and searches your iMessages and texts, and sends one when you ask, through your Mac.",
  category: "Connectors",
  icon: "icon.png",
});

const HELPER = {
  ...build["server/bin/helper/macos-aarch64"],
  program: "iMessage for the One App.app/Contents/MacOS/helper",
};

// ---- On the Mac ----

/** Asks the helper for `tool`: its answer, or a refusal saying what it said. */
export const helper = mutation({
  internal: true,
  placement: "device",
  args: { type: "object", required: ["tool", "arguments"], properties: { tool: { type: "string" }, arguments: { type: "object" } } },
  handler: (args, env: Env<"MCP">) => env.MCP.call(HELPER, args.tool, args.arguments as JsonObject),
});

// ---- On the server ----

// The helper's answer, from the caller's first Mac that has the One App open.
async function ask(env: Env<"DEVICES">, tool: string, args: JsonObject): Promise<JsonValue> {
  const mac = (await env.DEVICES.list()).find((d) => d.online && d.os === "macos");
  if (!mac) throw new RefusedError("None of your Macs has the One App open: iMessage is reached through it.");
  return env.DEVICES.call(mac.id, "helper", { tool, arguments: args });
}

const chatText =
  "the chat: its name as imessage_chats gives it, a part of the name only one chat has, or its id; or a phone number with its country code (+61 400 000 000) or an email address";
const since = {
  type: "string",
  description:
    "only messages after this: an ISO 8601 date (2026-11-01) or date-time (2026-11-01T09:00), in the Mac's time zone without an offset",
} as const;
const limit = { type: "integer", description: "at most this many; default 30" } as const;
const message: ObjectSchema = {
  type: "object",
  properties: {
    time: { type: "string", description: "ISO 8601, in the Mac's time zone" },
    from: { type: "string", description: "The sender's name from Contacts, or their number, or me for the user" },
    text: { type: "string" },
    attachments: { type: "array", items: { type: "string" }, description: "The files' names" },
    chat: { type: "string", description: "With search: its chat's name" },
  },
  required: ["time", "from"],
};
const messages: ObjectSchema = { type: "object", properties: { messages: { type: "array", items: message } }, required: ["messages"] };

export const chats = query({
  description:
    "Recent chats and texts, most recent first, to see what's new or unread, or find a chat to read, each with its last message. Page back with skip.",
  args: {
    type: "object",
    properties: {
      unread: { type: "boolean", description: "only chats with unread messages" },
      limit,
      skip: { type: "integer", description: "leave out this many of the most recent, to page back: 30 for the second page of 30" },
    },
  },
  returns: {
    type: "object",
    properties: {
      chats: {
        type: "array",
        items: {
          type: "object",
          properties: {
            chat: { type: "string", description: "Its name" },
            id: { type: "string", description: "For imessage_read" },
            with: { type: "array", items: { type: "string" }, description: "The people in a group" },
            last: { type: "string", description: "When its last message came, in ISO 8601" },
            from: { type: "string", description: "Who sent its last message, or me" },
            text: { type: "string", description: "Its last message" },
            unread: { type: "integer", description: "How many are unread, if any" },
          },
          required: ["chat", "id", "last"],
        },
      },
    },
    required: ["chats"],
  },
  handler: async (args, env: Env<"DEVICES">) => ({ chats: await ask(env, "chats", args) }),
});

export const read = query({
  description: "One chat's messages and texts, newest last, without marking them read. Page back with skip.",
  args: {
    type: "object",
    required: ["chat"],
    properties: {
      chat: { type: "string", description: chatText },
      since,
      limit,
      skip: { type: "integer", description: "leave out this many of the newest, to read further back: 30 for the 30 before the latest 30" },
    },
  },
  returns: messages,
  handler: async (args, env: Env<"DEVICES">) => ({ messages: await ask(env, "read", args) }),
});

export const search = query({
  description:
    "Messages containing some text, across every chat or in one, newest last: to find something said when you don't know which chat. Each is as imessage_read gives them, with chat, its chat's name. Page back with skip.",
  args: {
    type: "object",
    required: ["query"],
    properties: {
      query: { type: "string", description: "text to look for, any case" },
      chat: { type: "string", description: `only in this chat: ${chatText}` },
      since,
      limit,
      skip: { type: "integer", description: "leave out this many of the newest matches, to page back" },
    },
  },
  returns: messages,
  handler: async (args, env: Env<"DEVICES">) => ({ messages: await ask(env, "search", args) }),
});

export const send = mutation({
  description:
    "Send an iMessage or text from the user's account to a chat, a phone number or an email address. It sends a real message to a real person and can't be taken back: only what the user asked to send, to whom they asked. Says to whom it went.",
  args: {
    type: "object",
    required: ["to", "text"],
    properties: {
      to: {
        type: "string",
        description:
          "a phone number with its country code (+61 400 000 000), an email address, or a chat: its name or id as imessage_chats gives it",
      },
      text: { type: "string", description: "the message, exactly as the user approved it" },
    },
  },
  returns: {
    type: "object",
    properties: { to: { type: "string", description: "The chat it went to, by its name" } },
    required: ["to"],
  },
  // The helper says to whom a message went as a sentence, and stays as it is: a changed helper is a new app to macOS,
  // which asks its person again to let it control Messages.
  handler: async (args, env: Env<"DEVICES">) => {
    const sent = String(await ask(env, "send", args));
    return { to: sent.replace(/^Sent to /, "").replace(/\.$/, "") };
  },
});

export const delete_message = mutation({
  description:
    "Delete one message from the user's Messages on their Mac, as Delete… does in Messages' window. It can't be taken back, and the message is gone from the chat on their Mac: only a message the user asked to delete. It's refused unless exactly one message in the chat says exactly that text (give time as imessage_read gives it where several do), and Messages' window shows only one, so it never deletes another. The window must be open on the Mac, and its person turns on Accessibility for iMessage for the One App in System Settings the first time. With dry_run it finds the message and has Messages ask to delete it, then cancels.",
  args: {
    type: "object",
    required: ["chat", "text"],
    properties: {
      chat: { type: "string", description: chatText },
      text: { type: "string", description: "the message's text, exactly as imessage_read gives it" },
      time: { type: "string", description: "when it came, as imessage_read gives it: needed where several messages in the chat say the same" },
      dry_run: { type: "boolean", description: "only check that it's the one message and Messages offers to delete it; delete nothing" },
    },
  },
  returns: { type: "object", properties: { result: { type: "string", description: "What was done" } }, required: ["result"] },
  handler: async (args, env: Env<"DEVICES">) => ({ result: String(await ask(env, "delete_message", args)) }),
});

export const report_junk = mutation({
  description:
    "Report a chat as junk to Apple and delete it, as Report Junk does in Messages' window. It can't be taken back: only for a chat the user asked to report. Messages offers it only for an iMessage from someone who isn't in Contacts: for a text message (SMS) it's refused, as the carrier takes those, forwarded to 7726. The window must be open on the Mac, and its person turns on Accessibility for iMessage for the One App in System Settings the first time. With dry_run it finds the button and has Messages ask, then cancels.",
  args: {
    type: "object",
    required: ["chat"],
    properties: {
      chat: { type: "string", description: chatText },
      dry_run: { type: "boolean", description: "only check that Messages offers to report it; report nothing" },
    },
  },
  returns: { type: "object", properties: { result: { type: "string", description: "What was done" } }, required: ["result"] },
  handler: async (args, env: Env<"DEVICES">) => ({ result: String(await ask(env, "report_junk", args)) }),
});
