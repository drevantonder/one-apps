---
name: stay-awake
description: Read when the user wants a Mac kept online with its lid shut, or asks why one went to sleep.
metadata:
  title: "Stay Awake"
  subtitle: "Keep a Mac online"
  about: "Keeps a Mac awake while it's plugged in, even with its lid shut, so your other devices and your AI can reach it. On battery it sleeps as usual."
  category: Devices
---

A Mac with Stay Awake on doesn't sleep while it's plugged in, even with its lid shut, so your other devices and
their agents can reach it; on battery it sleeps as usual. `set` turns it on or off for a Mac, and `status` says
whether it's keeping that Mac awake now. `macs` lists your Macs with the One App open. Give `device`, a Mac's name, to
choose one; without it, it's the first.

What holds a Mac awake is a launchd agent of its own, `app.theone.stay-awake`, there for as long as Stay Awake is on:
so the Mac stays awake, and reachable, while the One App restarts or updates. Turning it off removes the agent.

A Mac has Stay Awake while the One App is open there, which runs what it asks as the Mac's person.
