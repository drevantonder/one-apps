// What runs in messenger.com's page, as `Messenger` has Chrome's `evaluate` run one of these by name. Messenger has no
// API for personal accounts, and its chats are end-to-end encrypted, so its own site is the way in. What it shows is
// read from the page by the roles and names Messenger gives its parts, which is what a screen reader reads: the chat
// list's rows each have a "More options for <name>" button; a conversation's messages are "Enter, Message sent
// <time> by <sender>: <text>"; the search box is "Search Messenger".
//
// A function answers `{ signed_out: true }` where the page asks to sign in, `{ refused }` where the caller is to
// change what it asked, and otherwise what it read. Where it must be clicked or typed in, it marks the element with
// `data-one`, for Chrome's own click and typing, as a person's.
({
  MENU: "More options for ",

  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),

  signedOut: () => !!document.querySelector('input[type="password"], [name="pass"]') || location.pathname.startsWith("/login"),

  // Waits for what `read` reads to be there, as a page loads: what it read, or null once the page asks to sign in.
  async until(read, tries = 40) {
    let got
    for (let n = 0; n < tries; n++) {
      if (this.signedOut()) return null
      got = read.call(this)
      if (got.length) return got
      await this.sleep(250)
    }
    return got
  },

  rows() {
    return [...document.querySelectorAll('[role="row"]')].flatMap((row, index) => {
      const menu = row.querySelector(`[aria-label^="${this.MENU}"]`)
      if (!menu) return []
      const name = menu.getAttribute("aria-label").slice(this.MENU.length)
      const abbr = row.querySelector("abbr")
      const time = abbr ? abbr.getAttribute("aria-label") || abbr.textContent.trim() : ""
      const texts = []
      const walk = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
      while (walk.nextNode()) {
        const text = walk.currentNode.textContent.trim()
        if (text && !walk.currentNode.parentElement.closest("abbr, [aria-hidden='true']")) texts.push(text)
      }
      const unread = texts.includes("Unread message:")
      const shown = texts.filter((t) => t !== "Unread message:" && t !== "Active now" && !/^Active \d.* ago$/.test(t) && t !== "·")
      const last = shown[0] === name ? shown.slice(1) : shown
      return [{ chat: name, unread, time, last: last.join(" "), index, row }]
    })
  },

  async chats({ unread }) {
    const found = await this.until(this.rows)
    if (!found) return { signed_out: true }
    if (!found.length) throw new Error("Messenger's chat list didn't show")
    return { chats: found.filter((c) => !unread || c.unread).map(({ row, index, ...c }) => c) }
  },

  // The chat `want` names, among the recent ones: its name exactly, or a part only one has.
  pick(found, want) {
    const w = want.trim().toLowerCase()
    const exact = found.find((c) => c.chat.toLowerCase() === w)
    if (exact) return { chat: exact }
    const partial = found.filter((c) => c.chat.toLowerCase().includes(w))
    if (partial.length === 1) return { chat: partial[0] }
    if (partial.length) return { refused: `${JSON.stringify(want)} matches several chats: ${partial.map((c) => c.chat).join("; ")}. Give more of the name` }
    return { none: found.map((c) => c.chat) }
  },

  // Marks the link of the recent chat `want` for Chrome to click, or says there's none.
  async find({ chat }) {
    const found = await this.until(this.rows)
    if (!found) return { signed_out: true }
    const picked = this.pick(found, chat)
    if (!picked.chat) return picked
    picked.chat.row.querySelector('[role="link"], a').setAttribute("data-one", "chat")
    return { chat: picked.chat.chat, unread: picked.chat.unread }
  },

  // A message's label: `Enter, Message sent <time> by <sender>[: <text>]`, its time the shortest that fits.
  message(label) {
    const rest = label.slice("Enter, Message sent ".length)
    for (let i = rest.indexOf(" by "); i >= 0; i = rest.indexOf(" by ", i + 1)) {
      if (i === 0) continue
      const after = rest.slice(i + 4)
      const k = after.indexOf(":")
      if (k < 0 && after) return { time: rest.slice(0, i), sender: after, text: "(attachment)" }
      if (k > 0 && after.slice(k).startsWith(": ")) return { time: rest.slice(0, i), sender: after.slice(0, k), text: after.slice(k + 2).trim() || "(attachment)" }
    }
    return null
  },

  async messages() {
    const labels = await this.until(() => [...document.querySelectorAll('[aria-label^="Enter, Message sent "]')].map((m) => m.getAttribute("aria-label")))
    if (!labels) return { signed_out: true }
    return { messages: labels.map((l) => this.message(l)).filter(Boolean) }
  },

  // Its menu's button shows only under a pointer, so it's pressed as an event, as a screen reader does.
  async markUnread({ chat }) {
    const press = (element) => element.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    const found = await this.until(this.rows)
    if (!found) return { signed_out: true }
    press(found.find((c) => c.chat === chat).row.querySelector(`[aria-label="${this.MENU}${chat}"]`))
    for (let n = 0; n < 20; n++) {
      const item = [...document.querySelectorAll('[role="menuitem"]')].find((e) => e.textContent.trim() === "Mark as unread")
      if (item) return { done: press(item) }
      await this.sleep(250)
    }
    throw new Error("its menu didn't show Mark as unread")
  },

  // Marks the element named `label`, a link in the search's results, for Chrome to click.
  async tag({ label, exact }) {
    for (let n = 0; n < 20; n++) {
      if (this.signedOut()) return { signed_out: true }
      const links = [...document.querySelectorAll('[role="link"], a')].filter((e) => {
        const name = (e.getAttribute("aria-label") || e.textContent).trim()
        return exact ? name === label : name.startsWith(label)
      })
      if (links.length === 1) {
        links[0].setAttribute("data-one", "tag")
        return { done: true }
      }
      if (links.length > 1 && exact) return { refused: `several people are called ${JSON.stringify(label)}` }
      await this.sleep(250)
    }
    return { none: true }
  },

  async matches() {
    const found = await this.until(() =>
      [...document.querySelectorAll('[role="row"]')].flatMap((row) => {
        if (row.querySelector(`[aria-label^="${this.MENU}"]`)) return []
        const texts = [...row.querySelectorAll("span, div")].filter((e) => !e.children.length).map((e) => e.textContent.trim()).filter(Boolean)
        if (!texts.length) return []
        const abbr = row.querySelector("abbr")
        return [{ chat: texts[0], rest: texts.slice(1).filter((t) => t !== abbr?.textContent.trim()).join(" "), time: abbr ? abbr.getAttribute("aria-label") || abbr.textContent.trim() : "" }]
      }),
      20,
    )
    if (!found) return { signed_out: true }
    return {
      matches: found.map((m) => {
        const count = m.rest.match(/^(\d+) matched messages?$/)
        return count ? { chat: m.chat, count: Number(count[1]) } : { chat: m.chat, count: 1, time: m.time, text: m.rest }
      }),
    }
  },
})
