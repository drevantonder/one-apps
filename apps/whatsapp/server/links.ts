// What WhatsApp keeps of its links: the rows of `links` (which account is linked, at which `epoch`, how it ended), the
// messages and chats they hear, and each link's session, kept encrypted as a blob of the app's own artifact under a key
// only the Vault's edge holds.
//
// Each link runs on one of its person's devices at a time, the `device` of its row, which `move` changes. A link's `epoch`,
// a fencing token, goes up each time a start of it claims it (`claim`) and as it moves, so a device and an `epoch` are
// one start of it, and whatever a link does to what's kept is done only while the row still says its `epoch` (`rules.ts`). A signed-out account's row stays, as
// `signed_out`, so its `epoch` never goes back. The session's blob says which `epoch` kept it and how many times, and a
// start keeps it again as its own first, so one from a stale start never replaces what a later one carries on from.
import type { SqlStorage } from "one";
import * as rules from "./rules.ts";

export const MIGRATIONS = [
  "create table links (account text primary key, device text not null, state text, epoch integer not null default 0, at integer, live text, link_id text, port integer, rest text not null default '', beat integer not null default 0)",
  `create table chats (
     account text not null, jid text not null, name text not null default '', unread integer not null default 0,
     last integer not null default 0, primary key (account, jid)
   ) without rowid`,
  `create table messages (
     account text not null, chat text not null, id text not null, sender text not null,
     sender_name text not null default '', from_me integer not null, time integer not null, text text not null,
     primary key (account, chat, id)
   )`,
  "create index messages_by_chat on messages (account, chat, time)",
  "create index messages_by_time on messages (account, time)",
  // Linking a phone is in one state at a time on each device, kept once it's over for the screen to say so; `run` says which start of it.
  "create table pairing (device text primary key, run integer not null, state text not null, qr text, text text, code text, account text, why text, link_id text, port integer, rest text not null default '', beat integer not null default 0)",
];

/** What it asks of the platform: the Vault, the app's artifact, and a notification to its person. */
export interface Ports {
  readonly vault: {
    /** Makes the item's AES-256 key, which only the edge holds. */
    keep(item: string): Promise<void>;
    encrypt(item: string, data: Uint8Array, aad: string): Promise<Uint8Array>;
    decrypt(item: string, sealed: Uint8Array, aad: string): Promise<Uint8Array>;
    state(item: string, state: "ready" | "needs_action", message?: string, action?: { label: string; tool: string; inputs: Record<string, string> }): Promise<void>;
    remove(item: string): Promise<void>;
  };
  readonly sessions: {
    read(account: string): Promise<Uint8Array | null>;
    /** Replaces the blob with what `next` makes of it, as a write on the condition it's as it was read: what's kept where `next` says to keep it. */
    update(account: string, next: (was: Uint8Array | null) => Uint8Array): Promise<Uint8Array>;
    remove(account: string): Promise<void>;
  };
  notify(title: string, body: string): Promise<void>;
}

export type Link = {
  readonly account: string;
  readonly device: string;
  readonly state: string | null;
  readonly epoch: number;
  readonly at: number | null;
  readonly live: string | null;
  readonly link_id: string | null;
  readonly port: number | null;
  readonly rest: string;
  readonly beat: number;
};

const item = (account: string) => `WhatsApp +${account}`;
const now = () => Math.floor(Date.now() / 1000);
const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const base64 = (data: Uint8Array) => btoa(String.fromCharCode(...data));

/** The links that aren't signed out. */
export const all = (sql: SqlStorage): Link[] => sql.exec<Link>("select * from links where state is not 'signed_out' order by rowid").toArray();

export class Links {
  private readonly sql: SqlStorage;
  private readonly ports: Ports;
  constructor(sql: SqlStorage, ports: Ports) {
    this.sql = sql;
    this.ports = ports;
  }

  all(): Link[] {
    return all(this.sql);
  }

  /** The links that aren't ended, and run, or should. */
  running(): Link[] {
    return this.sql.exec<Link>("select * from links where state is null order by rowid").toArray();
  }

  /** Says a link of this `epoch` is up and what it says of itself, where it still is this one's: false where it isn't. */
  beat(account: string, epoch: number, live?: string): boolean {
    return this.sql.exec("update links set beat = ?, live = coalesce(?, live) where account = ? and epoch = ? and state is null returning account", now(), live ?? null, account, epoch).toArray().length > 0;
  }

  /** Starts `account`'s link as a new `epoch` on its device, given with the session to carry on from, kept again as this start's, or null where it's ended. */
  async claim(account: string): Promise<{ epoch: number; device: string; session: string; replaces: string | null } | null> {
    const replaces = this.sql.exec<{ link_id: string | null }>("select link_id from links where account = ? and state is null", account).toArray()[0]?.link_id ?? null;
    const claimed = this.sql.exec<{ epoch: number; device: string }>("update links set epoch = epoch + 1, live = 'connecting', link_id = null, port = null, rest = '', beat = ? where account = ? and state is null returning epoch, device", now(), account).toArray();
    if (claimed.length === 0) return null;
    const { epoch, device } = claimed[0]!;
    const stored = await this.ports.sessions.read(account);
    if (!stored) throw new Error(`+${account} has no session kept: link it again`);
    const data = await this.ports.vault.decrypt(item(account), rules.kept(stored).sealed, account);
    await this.seal(account, epoch, 0, data);
    return { epoch, device, session: base64(data), replaces };
  }

  /**
   * Keeps a link's session, as its program sent it out for the `times`th time since it started, encrypted under its key
   * in the Vault, while the link is still at `epoch`: false where it isn't, or a later start of it kept one, and the
   * session kept is left as it is where it's newer. A link just linked has no `epoch` yet: it gets its key, its blob and
   * then its row here, and its `epoch`, which it's given.
   */
  async storeSession(account: string, device: string, epoch: number | null, times: number | null, data: string): Promise<number | boolean> {
    if (epoch !== null) {
      const own = this.sql.exec("select 1 from links where account = ? and device = ? and epoch = ? and state is null", account, device, epoch).toArray();
      if (own.length === 0) return false;
      // Where the link stops, its session is kept as the one after the last this start kept.
      const was = times === null ? await this.ports.sessions.read(account) : null;
      return await this.seal(account, epoch, times ?? (was ? rules.kept(was).times + 1 : 1), bytes(data));
    }
    const rows = this.sql.exec<{ state: string | null; epoch: number }>("select state, epoch from links where account = ?", account).toArray();
    if (rows[0] && rows[0].state === null) throw new Error(`+${account} is linked already: whatsapp_move moves it`);
    const next = (rows[0]?.epoch ?? 0) + 1;
    await this.ports.vault.keep(item(account));
    await this.seal(account, next, 1, bytes(data));
    const linked = this.sql
      .exec(
        "insert into links (account, device, state, epoch, at, live, beat) values (?, ?, null, ?, ?, 'connected', ?) on conflict (account) do update set device = excluded.device, state = null, epoch = excluded.epoch, at = excluded.at, live = 'connected', beat = excluded.beat where links.epoch = excluded.epoch - 1 returning epoch",
        account,
        device,
        next,
        now(),
        now(),
      )
      .toArray();
    if (linked.length === 0) throw new Error(`+${account} was linked elsewhere as it was linked here`);
    // A link that's new is ready, whatever its account needed of its person before.
    await this.ports.vault.state(item(account), "ready");
    return next;
  }

  // The session encrypted, written where what's kept isn't as new (`rules.stays`): false where a later start of it kept
  // one, so this one isn't its link now.
  private async seal(account: string, epoch: number, times: number, data: Uint8Array): Promise<boolean> {
    const sealed = await this.ports.vault.encrypt(item(account), data, account);
    const next = rules.blob(epoch, times, sealed);
    const stored = await this.ports.sessions.update(account, (was) => (was && rules.stays(was, next) ? was : next));
    return rules.kept(stored).epoch === epoch;
  }

  /**
   * A link unlinked from the phone, or by WhatsApp, whose session is then no use, while it's at `epoch`. An account
   * unlinked gets no messages until its person links it again, so its item says so in the Vault, with Sign In, and
   * they're notified: what it kept stays, to carry on from.
   */
  async ended(account: string, epoch: number): Promise<void> {
    const ended = this.sql.exec("update links set state = 'unlinked', at = ?, live = null where account = ? and epoch = ? and state is null returning account", now(), account, epoch).toArray();
    if (ended.length === 0) return;
    await this.ports.sessions.remove(account);
    await this.ports.vault.state(item(account), "needs_action", "Unlinked on your phone", { label: "Sign In", tool: "account", inputs: { account: `+${account}` } });
    await this.ports.notify(`WhatsApp +${account} was unlinked`, "Its messages stop until you link it again, in Vault.");
  }

  /** Signed out first, so no stale start keeps anything again, then what was kept for it is deleted. False where it started again as it was signed out. */
  async signedOut(account: string, epoch: number): Promise<boolean> {
    const done = this.sql.exec("update links set state = 'signed_out', at = ?, live = null where account = ? and epoch = ? returning epoch", now(), account, epoch).toArray();
    if (done.length === 0) return false;
    await this.ports.vault.remove(item(account));
    await this.ports.sessions.remove(account);
    for (const table of ["messages", "chats"]) this.sql.exec(`delete from ${table} where account = ?`, account);
    return true;
  }

  /**
   * Moves a link, as it is at `epoch`, to `device`: a new `epoch`, so what the device it was on does or says after changes
   * nothing, and the link it moves to starts from its beat, as soon as it's looked for. False where the link changed
   * meanwhile, so it didn't move.
   */
  move(account: string, epoch: number, device: string): boolean {
    return this.sql.exec("update links set device = ?, state = null, epoch = epoch + 1, at = ?, live = 'connecting', link_id = null, port = null, rest = '', beat = 0 where account = ? and epoch = ? returning epoch", device, now(), account, epoch).toArray().length > 0;
  }

  /** What a link heard: messages, chats, names, reads and edits, kept as rows. */
  store(account: string, event: { [key: string]: any }): void {
    const sql = this.sql;
    const inserted = (m: any) =>
      sql.exec(
        "insert or ignore into messages (account, chat, id, sender, sender_name, from_me, time, text) values (?, ?, ?, ?, ?, ?, ?, ?) returning id",
        account, m.chat, m.id, m.sender, m.sender_name ?? "", m.from_me === true ? 1 : 0, m.time, m.text,
      ).toArray().length > 0;
    const keepChat = (jid: string, name: string, unread: number, last: number, rest: string) =>
      sql.exec(`insert into chats (account, jid, name, unread, last) values (?, ?, ?, ?, ?) on conflict (account, jid) do update set ${rest}`, account, jid, name, unread, last);
    if (event.event === "messages") {
      for (const m of event.messages as any[]) {
        if (!inserted(m)) continue;
        const unread = m.from_me ? "0" : "unread + 1";
        keepChat(m.chat, m.chat_name ?? "", m.from_me ? 0 : 1, m.time, `last = max(last, excluded.last), unread = ${unread}, name = case when excluded.name = '' then name else excluded.name end`);
      }
    } else if (event.event === "history") {
      for (const c of (event.chats ?? []) as any[]) {
        keepChat(c.jid, c.name ?? "", c.unread ?? 0, c.last ?? 0, "name = case when excluded.name = '' then name else excluded.name end, unread = excluded.unread, last = max(last, excluded.last)");
      }
      for (const m of (event.messages ?? []) as any[]) inserted(m);
    } else if (event.event === "unread") {
      sql.exec("update chats set unread = ? where account = ? and jid = ?", event.unread, account, event.jid);
    } else if (event.event === "edit") {
      sql.exec("update messages set text = ? where account = ? and chat = ? and id = ?", event.text, account, event.chat, event.id);
    } else if (event.event === "name") {
      sql.exec("insert into chats (account, jid, name) values (?, ?, ?) on conflict (account, jid) do update set name = excluded.name", account, event.jid, event.name);
    }
  }
}
