---
name: agents-md
description: Read before reading or changing the instructions (AGENTS.md, CLAUDE.md) or skills every agent on every device gets.
metadata:
  title: "Agent Instructions"
  subtitle: "Rules for your AI"
  about: "The instructions and skills every AI tool on every device follows, like Claude Code and Codex, written in one place. Every change is kept, so you can go back."
  category: AI
---

`get` and `set` read and replace the AGENTS.md every agent tool on every device gets (written to
`~/.agents/AGENTS.md` and symlinked for Claude Code, Codex, Amp, OpenCode, Antigravity and fx). Skills live in every
agent tool's skills folder: `skills` lists them, `skill` reads one, `skill_set` adds or replaces one (all its files),
`skill_remove` removes one. `history` lists AGENTS.md's revisions (or a skill's), and `restore` brings an old one
back. Check with the person before `set`, `skill_remove` and `restore`, which change every agent's instructions at
once.

A device gets them without installing anything: the One App on a computer, and `one serve run` on a headless server,
ask for them every minute and write them into the home folder of the user it runs as. A file edited on the device is
left as it is.
