---
name: device-load
description: Read when the user asks how busy their devices are, or before giving a device heavy work, to pick one with room for a desktop, a model or a build.
metadata:
  title: "Device Load"
  subtitle: "How busy your devices are"
  about: "See each device's memory, CPU, GPU and disk at a glance, with a widget for your Home Screen. Your AI uses it to pick a device with room for heavy work."
  category: Devices
---

Device Load reports how busy each device is, shown as the Device Load app and its Home Screen widget. `now` asks
each online computer for its live metrics (memory, CPU and GPU over the last two minutes, disk, and hosted containers)
and lists offline computers with when they were last seen from presence. Use it before giving a device heavy work to
pick one with room to spare. `now` also reports charger state for devices that publish `device.power` events or call
`power`.

Each computer measures itself through its built-in `load_now` tool while the One App (or `one` daemon on Linux) is
running. Only the caller's own devices are listed.
