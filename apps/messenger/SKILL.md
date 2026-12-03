---
name: messenger
description: Read before reading, searching or sending the user's Facebook Messenger messages, or signing Messenger in.
metadata:
  title: "Messenger"
  subtitle: "Your Messenger chats"
  about: "Your AI reads and searches your Facebook Messenger chats, and sends a message when you ask."
  category: Connectors
---

Messenger is the user's Facebook Messenger, read through messenger.com in a Chrome browser (Chrome's skill). Each
account is a Chrome profile of theirs (Personal, Work: Chrome Profiles' skill) signed in to messenger.com, named as
`accounts` lists them; the other tools take `account`, the first by default. Each takes some seconds: a browser does
the reading, hidden on the user's computer where the One App is open, or on a network server, and it stays open for
the next call.

- `chats` lists recent chats, `read` reads one, `search` finds messages. Opening a chat marks it read, so `read`
  marks an unread one unread again, though the sender may see it as seen.
- `send` sends a real message to a real person, and can't be taken back: only when the user asked, with the exact
  text they approved.
- If Messenger signed an account out, the tools say so. `sign_in` opens that profile's browser at messenger.com
  (making the profile if there's none), under the call and in Vault on any of their devices, where they sign in
  themselves and tap Save once their chats show; never sign in for them. Tell them, and `notifications_send` reaches
  their devices. Once it's saved, the next read opens from it.
- `sign_out` stops reading an account. Its profile stays, with whatever else is signed in on it.
