# What WhatsApp's links rely on from outside their own code, each with the doc that states it, beside the
# database's (the One App's `apps/database/server/checks/assumptions.exs`) and the bucket's (its
# `core/server/checks/assumptions.exs`). `owner.exs` keeps to these and nothing more; anything not here is the
# environment's nondeterministic choice, and the code has to be right without it.
[
  %{
    id: "database-transaction",
    says:
      "A transaction's function runs against the database as it is, and what it wrote is kept whole or not at all; " <>
        "one asked `latest: true` reads the database as it was after it was asked.",
    doc: "the One App's apps/database/server/database.ex (`Database.transaction/4`), checked by apps/database/server/checks/lease.exs",
    rules_out: "a link's row changed in part; not a stale read deciding which links a machine starts or stops"
  },
  %{
    id: "conditional-writes",
    says: "A write on the condition that the blob is as it was read lands only if it still is (ETags, as R2 and S3 do).",
    doc: "https://developers.cloudflare.com/r2/api/s3/api/, the One App's core/server/checks/assumptions.exs",
    rules_out: "a session written over one kept meanwhile, whose `epoch` and times are newer (`OneCore.Artifact.update/3`)"
  },
  %{
    id: "service-calls",
    says:
      "A call of a machine's service from the app is one message across the internet: it may be lost on its way or its " <>
        "answer lost after it ran, and a machine that's off or unreachable doesn't answer; a service's own calls are " <>
        "handled one at a time, in the order they came (a GenServer's mailbox).",
    doc: "https://www.erlang.org/doc/system/ref_man_processes.html#signals, https://hexdocs.pm/elixir/GenServer.html",
    rules_out: "nothing about a call that wasn't answered: `move` goes on without the old machine, which stops it at its next look"
  },
  %{
    id: "whatsmeow-stream-replaced",
    says:
      "A link connecting with the same keys as one already connected disconnects the other, which hears StreamReplaced " <>
        "and doesn't connect again by itself.",
    doc: "https://pkg.go.dev/go.mau.fi/whatsmeow/types/events#StreamReplaced, https://pkg.go.dev/go.mau.fi/whatsmeow#Client.EnableAutoReconnect",
    rules_out:
      "nothing about which of two copies stays connected, nor how long both are: a copy whose row moved on stops at its " <>
        "first keep or look, and a replaced one that's still its row's starts again"
  },
  %{
    id: "whatsmeow-logged-out",
    says: "A link whose phone unlinked it hears LoggedOut, and its keys are no use after.",
    doc: "https://pkg.go.dev/go.mau.fi/whatsmeow/types/events#LoggedOut",
    rules_out: "a link unlinked that keeps running"
  }
  # Not assumed, so the environment's nondeterministic choice: that whatsmeow carries on rightly from a session older
  # than the last one it held (one kept up to five minutes before its machine went down), and how WhatsApp's servers
  # queue messages for a linked device while it isn't connected. WhatsApp's multi-device protocol isn't published.
]
