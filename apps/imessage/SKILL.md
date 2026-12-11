---
name: imessage
description: Read when the user asks about their iMessages or texts, or wants one sent, through their Mac.
metadata:
  title: "iMessage"
  subtitle: "Your Mac's texts"
  about: "Your AI reads and searches your iMessages and texts, and sends one when you ask, through your Mac."
  category: Connectors
---

iMessage is the user's Messages on their Mac, iMessage and SMS. `chats` lists recent chats; `read` reads one,
newest last; `search` finds messages. Each list pages back with `limit` and `skip`. Reading never marks a message
read. A message shows who it's from by their name in Contacts once Contacts is allowed, and by their number until
then.

`send` sends a real message to a real person, which can't be taken back: send only what the user asked to send, to
whom they asked, and show them the exact text first.

It reaches the Mac through the One App open there, which runs a small app of this one's, iMessage for
the One App;
reading needs Full Disk Access, which macOS never asks for: until the Mac's person turns it on for iMessage for the
One App in System Settings → Privacy & Security → Full Disk Access, a tool says so, with the link that opens it there
and where the app is. macOS asks on the Mac's screen to let it use Contacts the
first time it reads, and to let it control Messages the first time it sends. Only the Mac's person can answer these.

`delete_message` deletes one message and `report_junk` reports a chat to Apple as junk and deletes it. Both can't be
taken back, so only for what the user asked, and both have `dry_run` to check first. They work in Messages' own
window on the Mac, which must be open there, and macOS asks its person once to turn on Accessibility for iMessage for
the One App (System Settings → Privacy & Security → Accessibility). Messages offers Report Junk only for an iMessage from
someone who isn't in Contacts; a text message (SMS) can't be reported to Apple, so `report_junk` refuses it (the
carrier takes those, forwarded to 7726), but `delete_message` deletes it.
