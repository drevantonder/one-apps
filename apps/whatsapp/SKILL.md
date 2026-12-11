---
name: whatsapp
description: Read before reading, searching or sending the user's WhatsApp messages, or linking a WhatsApp account.
metadata:
  title: "WhatsApp"
  subtitle: "Your WhatsApp chats"
  about: "Your AI reads and searches your WhatsApp chats, and sends a message when you ask. Link your phone to one of your devices, as you would WhatsApp Desktop."
  category: Connectors
---

WhatsApp is the user's WhatsApp accounts, each a phone linked as WhatsApp Desktop is linked, held on one of their
devices. `accounts` lists them; the other tools take `account`, the first by default.

- `chats` lists recent chats, `read` reads one, newest last, and `search` finds messages in every chat or one.
  Each pages back with `limit` and `skip`. They read what the link has kept, so they answer even when the device
  holding it is off. Reading never tells WhatsApp a message was read.
- `send` sends a real message to a real person, and can't be taken back: send only what the user asked to send, to
  whom they asked, with the exact text they approved. It needs the device holding the link to be up.
- `sign_in` links an account: it gives a QR code for the user to scan on their phone (WhatsApp > Settings > Linked
  devices > Link a device), or with `phone`, a code to type there instead. The user does this; never pretend to.
  `pairing` then says whether it linked, or the codes ran out first. Chats arrive over the next few minutes.
- `delete_message` deletes one message from the user's own WhatsApp (Delete for me), named by the `id` that `read` and
  `search` give: from their phone and linked devices, and from what's kept here, and it can't be taken back. WhatsApp's
  linked-device protocol has no report, so a message can't be reported as junk from here: the user does it on the phone.
- `status` says whether each account is connected, and why not. `move` moves a link to another device that runs
  WhatsApp (`devices` lists them) without linking again, even when the one it's on is off. `sign_out` unlinks one
  and deletes its messages: only when the user asks.

A server runs WhatsApp once its service is installed there: `install_service --app whatsapp --service
WhatsApp.Link --server <key>`. The link runs in the app's container, which needs Podman there, so a server that's
always on is the place for it. The link's session is kept encrypted under a key in the user's Vault, so only a server
that opens their Vault (Sign In & Security says which) holds a link.
