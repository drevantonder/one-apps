---
name: server-load
description: Read when the user asks how busy their devices are, or before giving a device heavy work, to pick one with room for a desktop, a model or a build.
metadata:
  title: "Device Activity"
  subtitle: "How busy your devices are"
  about: "See each device's memory, CPU, GPU and disk at a glance, with a widget for your Home Screen. Your AI uses it to pick a device with room for heavy work."
  category: Devices
---

Server Load says how busy each device is; people see it as the app Device Activity and its widget. `now` answers
at once with each device's last kept reading (with its timestamp `at`) and refreshes stale meters in the background,
listing every device that's measured, on or not, with its memory (as Activity Monitor counts it on a Mac), CPU, GPU
and disk, its CPU and GPU over the last two minutes, and the containers it hosts. Use it before giving a device heavy
work, to pick the one with most to spare. A device that's off says when it was last seen. `now` also says whether each device that tells it, as an iPhone
does by a Shortcuts automation, is on its charger, and since when (from `device.power` events, or `power`).

Each device measures itself: a computer while the One App is open on it, and a network server always (its `one`),
each answering `load_now`, so there's nothing to install. Only the caller's own devices are listed.
