# What Messenger's browsers rely on from outside their own code, each with the doc that states it, beside the
# database's (the One App's `apps/database/server/checks/assumptions.exs`) and the bucket's (its
# `core/server/checks/assumptions.exs`). `owner.exs` keeps to these and nothing more; anything not here is the
# environment's nondeterministic choice, and the code has to be right without it.
[
  %{
    id: "database-transaction",
    says: "A transaction's function runs against the database as it is, and what it wrote is kept whole or not at all.",
    doc: "the One App's apps/database/server/database.ex (`Database.transaction/4`), checked by apps/database/server/checks/lease.exs",
    rules_out: "an account's row changed in part"
  },
  %{
    id: "conditional-writes",
    says: "A write on the condition that the blob is as it was read lands only if it still is (ETags, as R2 and S3 do).",
    doc: "https://developers.cloudflare.com/r2/api/s3/api/, the One App's core/server/checks/assumptions.exs",
    rules_out: "a session written over one kept meanwhile by a later opening (`OneCore.Artifact.update/3`)"
  },
  %{
    id: "service-calls",
    says:
      "A call of a machine's service from the app is one message across the internet: it may be lost on its way or its " <>
        "answer lost after it ran, and a machine that's off or unreachable doesn't answer; a service's own calls are " <>
        "handled one at a time, in the order they came (a GenServer's mailbox).",
    doc: "https://www.erlang.org/doc/system/ref_man_processes.html#signals, https://hexdocs.pm/elixir/GenServer.html",
    rules_out: "nothing about a call that wasn't answered: the next machine opens the account as its own"
  },
  %{
    id: "playwright-contexts",
    says:
      "A browser context shares no cookies or cache with another, is opened from a storage state, and gives its own " <>
        "cookies, local storage and, asked, IndexedDB as one.",
    doc: "https://playwright.dev/docs/api/class-browser#browser-new-context, https://playwright.dev/docs/api/class-browsercontext#browser-context-storage-state",
    rules_out: "two accounts' browsers mixing"
  }
  # Not assumed, so the environment's nondeterministic choice: what Messenger does with one sign-in's cookies used from
  # two browsers at once (a machine that didn't answer, still open, beside the one that took over), and how long its
  # cookies last.
]
