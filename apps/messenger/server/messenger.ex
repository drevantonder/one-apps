defmodule Messenger do
  @moduledoc """
  Messenger: the user's Facebook Messenger, read and sent through messenger.com in a browser that the service
  `Messenger.Browser` holds on a machine of theirs. Each account is a sign-in to messenger.com, named by its person
  (Personal, Work).

  An account's session, its browser's cookies, local storage and IndexedDB, never touches a disk: it's kept as the
  blob `sessions/<account>` of this app's own artifact, encrypted with AES-256-GCM under a key that is the
  Vault item `Messenger <account>`, and only a server chosen to open its person's Vault opens it. Which accounts
  there are, and why one needs signing in again, are rows of this app's database.

  An account's browser is open on one machine at a time, the one its row names (`server`): its commands go there, and
  only where that machine doesn't answer does another open it, which makes it that one's. Its `epoch`, a fencing
  token, goes up each time a machine opens it (`claim/3`), and its session is kept only while the row still names that
  machine at that `epoch`, so a browser that was taken over, or an account signed out, keeps nothing; the blob says
  which `epoch` kept it (`Messenger.Browser.Rules.stays?/2`), so one from a stale owner never replaces a newer. A
  signed-out account's row stays, as `signed_out`, so its `epoch` never goes back.
  """
  @behaviour OneCore.App
  alias Messenger.Browser

  @schema [
    "create table accounts (name text primary key, why text, at integer not null)",
    "alter table accounts add column server text",
    "alter table accounts add column gen integer not null default 0",
    "alter table accounts add column signed_out integer not null default 0",
    "alter table accounts rename column gen to epoch"
  ]

  @account %{
    type: "string",
    description: "which account, by the name it was signed in as, as messenger_accounts lists them; default the first"
  }
  @chat "the chat: its name as messenger_chats gives it, or a part of it only one recent chat has"
  @time %{type: "string", description: "As Messenger shows it, like 11:02 AM or Mon"}

  @impl true
  def requires do
    %{
      "core" => ">= 0.34.593",
      "database" => "to keep your messages",
      "vault" => "to keep your Messenger sign-in"
    }
  end

  # Its page signs an account in, as sign_in's own: it's under Accounts in the Vault, not an app on a page.
  @impl true
  def icon, do: "icon.png"

  # Each account is an item in its person's Vault, "Messenger <account>", which the Vault lists under Accounts.
  @impl true
  def hooks, do: ["vault.types"]

  @impl true
  def hook("vault.types", _about, _call),
    do: [%{name: "Messenger account", section: "Accounts", prefix: "Messenger ", create: %{page: "client/sign-in.html"}}]

  @impl true
  def tools do
    [
      %{
        name: "accounts",
        read_only: true,
        description:
          "The Messenger accounts signed in, the default first, with why one needs signing in again. Give account to the others to pick one.",
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          properties: %{
            accounts: %{
              type: "array",
              items: %{
                type: "object",
                properties: %{
                  account: %{type: "string"},
                  ok: %{type: "boolean", description: "False when it needs signing in again"},
                  why: %{type: "string", description: "Why it needs signing in again"}
                },
                required: ["account", "ok"]
              }
            }
          },
          required: ["accounts"]
        }
      },
      %{
        name: "account",
        read_only: true,
        ui: "client/sign-in.html",
        path: "{account}",
        runtime_version: 5,
        description:
          "One Messenger account, by its name as `accounts` lists it: whether it needs signing in again, and why. It's the Vault's screen of it, where it's signed out of; null once it's gone.",
        inputs: %{
          type: "object",
          required: ["account"],
          properties: %{account: %{type: "string", description: "the account's name"}}
        },
        outputs: %{
          type: "object",
          properties: %{
            account: %{
              type: ["object", "null"],
              properties: %{
                account: %{type: "string"},
                ok: %{type: "boolean", description: "False when it needs signing in again"},
                why: %{type: "string", description: "Why it needs signing in again"}
              }
            }
          },
          required: ["account"]
        }
      },
      %{
        name: "devices",
        read_only: true,
        description: "Your devices that run Messenger's browser, by name: where an account can be signed in.",
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          properties: %{devices: %{type: "array", items: %{type: ["string", "null"]}}},
          required: ["devices"]
        }
      },
      %{
        name: "chats",
        read_only: true,
        description:
          "The recent Messenger chats messenger.com shows, newest first, to see what's new or unread, or find a chat to read, each with its last message. Older chats aren't reached. Takes some seconds: a browser reads it.",
        inputs: %{
          type: "object",
          properties: %{account: @account, unread: %{type: "boolean", description: "only chats with unread messages"}}
        },
        outputs: %{
          type: "object",
          properties: %{
            chats: %{
              type: "array",
              items: %{
                type: "object",
                properties: %{
                  chat: %{type: "string", description: "Its name"},
                  unread: %{type: "boolean"},
                  time: @time,
                  last: %{type: "string", description: "Its last message, as the list shows it"}
                },
                required: ["chat", "unread", "time", "last"]
              }
            }
          },
          required: ["chats"]
        }
      },
      %{
        name: "read",
        description:
          "A recent chat's latest messages, as messenger.com shows them when it opens, newest last. Opening a chat marks it read, so one that was unread is marked unread again afterwards, but the sender may see it as seen.",
        inputs: %{
          type: "object",
          required: ["chat"],
          properties: %{account: @account, chat: %{type: "string", description: @chat}}
        },
        outputs: %{
          type: "object",
          properties: %{
            chat: %{type: "string", description: "The chat's name"},
            messages: %{
              type: "array",
              items: %{
                type: "object",
                properties: %{time: @time, sender: %{type: "string", description: "Who sent it, or You"}, text: %{type: "string"}},
                required: ["time", "sender", "text"]
              }
            },
            unread_again: %{type: "boolean", description: "For a chat that was unread: whether it was marked unread again"},
            why: %{type: "string", description: "Why it couldn't be"}
          },
          required: ["chat", "messages"]
        }
      },
      %{
        name: "search",
        read_only: true,
        description:
          "Messages containing some words, across every chat, as Messenger's search finds them: to find something said when you don't know which chat. Each chat with the message where it has one match, or how many, for messenger_read.",
        inputs: %{
          type: "object",
          required: ["query"],
          properties: %{
            account: @account,
            query: %{type: "string", description: "words to find, as you'd type them in Messenger's search"}
          }
        },
        outputs: %{
          type: "object",
          properties: %{
            matches: %{
              type: "array",
              items: %{
                type: "object",
                properties: %{
                  chat: %{type: "string"},
                  count: %{type: "integer", description: "How many of its messages match"},
                  time: @time,
                  text: %{type: "string", description: "The message, where only one matches"}
                },
                required: ["chat", "count"]
              }
            }
          },
          required: ["matches"]
        }
      },
      %{
        name: "send",
        description:
          "Send a Messenger message, as the user, to a recent chat or to someone by their exact name. It sends a real message to a real person and can't be taken back: only what the user asked to send, to whom they asked. Says to whom it went.",
        inputs: %{
          type: "object",
          required: ["chat", "text"],
          properties: %{
            account: @account,
            chat: %{type: "string", description: @chat <> "; or anyone else by their exact name, as Messenger shows it"},
            text: %{type: "string", description: "the message, exactly as the user approved it"}
          }
        },
        outputs: %{
          type: "object",
          properties: %{to: %{type: "string", description: "The chat it went to, by its name"}},
          required: ["to"]
        }
      },
      %{
        name: "sign_in",
        ui: "client/sign-in.html",
        runtime_version: 5,
        description:
          "For the user: opens a browser window on one of their devices at messenger.com, for them to sign in there themselves; never sign in for them. It's kept once their chats show. Signs the first account in again when none is given.",
        inputs: %{
          type: "object",
          properties: %{
            account: %{type: "string", description: "a name for the account, like Personal or Work"},
            device: %{
              type: "string",
              description:
                "the device whose screen they'll sign in at, by name, as messenger_devices lists them; default the first"
            }
          }
        },
        outputs: %{
          type: "object",
          properties: %{
            account: %{type: "string", description: "The account they sign in as"},
            device: %{type: ["string", "null"], description: "Where the window opened, at messenger.com"}
          },
          required: ["account", "device"]
        }
      },
      %{
        name: "signing_in",
        read_only: true,
        description:
          "Where signing an account in that sign_in started is, for the screen: opening (the window starting), waiting (for the user to sign in there), signed_in, closed (they closed the window first), timed_out (after 15 minutes), failed (with why), or none (not started on that device since its browser last started).",
        inputs: %{
          type: "object",
          required: ["account"],
          properties: %{
            account: %{type: "string", description: "the account's name, as sign_in took it"},
            device: %{type: "string", description: "the device sign_in opened the window on, by name; default the first"}
          }
        },
        outputs: %{
          type: "object",
          properties: %{
            state: %{type: "string", enum: ~w(none opening waiting signed_in closed timed_out failed)},
            why: %{type: ["string", "null"], description: "Why it failed"}
          },
          required: ["state"]
        }
      },
      %{
        name: "sign_out",
        description:
          "Stop reading an account: its session is deleted here. Messenger itself isn't told, so the user signs that browser out in Facebook's settings if they want it gone there too.",
        inputs: %{
          type: "object",
          required: ["account"],
          properties: %{account: %{type: "string", description: "the account's name, as messenger_accounts lists them"}}
        },
        outputs: %{type: "object", properties: %{account: %{type: "string"}}, required: ["account"]}
      }
    ]
  end

  @impl true
  def call("accounts", _inputs, call), do: %{accounts: accounts(call)}

  def call("account", %{"account" => account}, call),
    do: %{account: Enum.find(accounts(call), &(&1.account == account))}

  def call("devices", _inputs, call),
    do: %{devices: Enum.map(OneCore.Service.servers(call, Browser), &OneCore.Service.name/1)}

  def call("chats", inputs, call), do: browse(call, inputs, %{"do" => "chats", "unread" => inputs["unread"] == true})
  def call("read", inputs, call), do: browse(call, inputs, %{"do" => "read", "chat" => inputs["chat"]})
  def call("search", inputs, call), do: browse(call, inputs, %{"do" => "search", "query" => inputs["query"]})

  def call("send", inputs, call),
    do: browse(call, inputs, %{"do" => "send", "chat" => inputs["chat"], "text" => inputs["text"]})

  def call("sign_in", inputs, call) do
    account =
      case String.trim(inputs["account"] || "") do
        "" ->
          transaction(
            call,
            &(List.first(query(&1, "select name from accounts where signed_out = 0 order by rowid")) || %{"name" => "Personal"})
          )["name"]

        name ->
          name
      end

    server = device(call, inputs["device"])
    response = OneCore.Service.call(call, Browser, :sign_in, [call.subject, account], server)
    if response["error"], do: raise(response["error"])

    %{account: account, device: OneCore.Service.name(server)}
  end

  def call("signing_in", %{"account" => account} = inputs, call) do
    OneCore.Service.call(call, Browser, :signing_in, [call.subject, account], device(call, inputs["device"]))
  end

  def call("sign_out", %{"account" => want}, call) do
    account = transaction(call, &account!(&1, want))

    # Signed out first, so no machine opens it again and no stale owner keeps anything, then each browser
    # open is closed and what was kept for it deleted.
    transaction(call, &query(&1, "update accounts set signed_out = 1, server = null where name = ?", [account]))

    for server <- OneCore.Service.servers(call, Browser) do
      try do
        OneCore.Service.call(call, Browser, :close, [account], server)
      rescue
        _ -> :not_up
      end
    end

    OneCore.Call.app(call, "vault").remove(call, item(account))
    OneCore.Artifact.remove(call.own, "sessions/#{account}")
    %{account: account}
  end

  defp accounts(call) do
    for a <- transaction(call, &query(&1, "select * from accounts where signed_out = 0 order by rowid")) do
      if a["why"],
        do: %{account: a["name"], ok: false, why: a["why"]},
        else: %{account: a["name"], ok: true}
    end
  end

  # Runs a command of the browser's on an account. One that Messenger signed out is kept as needing signing in, and
  # the call fails saying so.
  defp browse(call, inputs, command) do
    {account, owner} =
      transaction(call, fn db ->
        account = account!(db, inputs["account"])
        {account, hd(query(db, "select server, epoch from accounts where name = ?", [account]))}
      end)

    case run(call, [owner["server"] | running!(call) -- [owner["server"]]], [call.subject, account, command, owner["epoch"]]) do
      %{"ok" => response} ->
        back = transaction(call, &query(&1, "update accounts set why = null where name = ? and why is not null returning name", [account]))
        if back != [], do: OneCore.Call.app(call, "vault").state(call, item(account), :ready)
        response

      # Messenger signed it out: no messages are read or sent until its person signs in again, so its item says so
      # in the Vault, with Sign In, and they're notified, once.
      %{"code" => "signed_out", "error" => why} ->
        newly =
          transaction(
            call,
            &query(&1, "update accounts set why = ? where name = ? and why is null returning name", ["Messenger signed it out: sign in again", account])
          )

        if newly != [] do
          OneCore.Call.app(call, "vault").state(call, item(account), :needs_action, "Messenger signed it out", %{
            label: "Sign In",
            tool: "account",
            inputs: %{account: account}
          })

          OneCore.Call.tool(call, "notifications", "send", %{
            "title" => "Messenger signed #{account} out",
            "text" => "Its messages stop until you sign in again, in Vault.",
            "app" => "vault"
          })
        end

        raise why

      %{"error" => why} ->
        raise why
    end
  end

  # Runs a command on the first of `servers` that answers: the account's own machine first, and another only where it
  # doesn't, which then opens it as its own.
  defp run(call, [nil | servers], arguments), do: run(call, servers, arguments)
  defp run(call, [server], arguments), do: OneCore.Service.call(call, Browser, :run, arguments, server)

  defp run(call, [server | servers], arguments) do
    OneCore.Service.call(call, Browser, :run, arguments, server)
  rescue
    _not_answering -> run(call, servers, arguments)
  end

  @doc false
  # Something about signing in changed: every app watching is told. For `Messenger.Browser`.
  def changed(call), do: OneCore.Call.changed(call)

  @doc false
  # Opens `account`'s browser on `server`, which makes it that machine's: its `epoch` goes up, and it's given with the
  # session to open from, nil where there's none. For `Messenger.Browser`.
  def claim(call, account, server) do
    claimed =
      transaction(
        call,
        &query(&1, "update accounts set server = ?, epoch = epoch + 1 where name = ? and signed_out = 0 returning epoch", [server, account])
      )

    case claimed do
      [] -> raise "Messenger isn't signed in as #{account}: messenger_sign_in signs it in"
      [%{"epoch" => epoch}] -> %{epoch: epoch, session: session(call, account)}
    end
  end

  # An account's session, to open its browser from, or nil when there's none.
  defp session(call, account) do
    key = Base.decode64!(OneCore.Call.app(call, "vault").value(call, item(account), "key"))

    case OneCore.Artifact.read(call.own, "sessions/#{account}") do
      {:ok, blob, _tag} ->
        {_epoch, <<iv::binary-12, tag::binary-16, sealed::binary>>} = Browser.Rules.kept(blob)
        :crypto.crypto_one_time_aead(:aes_256_gcm, key, iv, sealed, account, tag, false)
        |> then(&if(&1 == :error, do: nil, else: &1))

      :absent ->
        nil
    end
  end

  @doc false
  # Keeps an account's session, encrypted under its key in the Vault, while its browser on `server` is still the one
  # opened at `epoch`: false where it isn't, or a later opening kept one, and the session kept is left as it is where it's
  # newer. Signing in makes the account `server`'s, with a new key, and is kept whatever was. For `Messenger.Browser`.
  def store_session(call, account, server, nil, data) do
    vault = OneCore.Call.app(call, "vault")
    epoch = transaction(call, &((query(&1, "select epoch from accounts where name = ?", [account]) |> Enum.map(fn a -> a["epoch"] end) |> Enum.max(fn -> 0 end)) + 1))
    key = :crypto.strong_rand_bytes(32)
    vault.keep(call, item(account), %{"key" => Base.encode64(key)})
    seal(call, account, key, epoch, data)

    signed_in =
      transaction(call, fn db ->
        query(
          db,
          "insert into accounts (name, at, server, epoch) values (?, ?, ?, ?) on conflict (name) do update set why = null, signed_out = 0, at = excluded.at, server = excluded.server, epoch = excluded.epoch where accounts.epoch = excluded.epoch - 1 returning epoch",
          [account, System.os_time(:second), server, epoch]
        )
      end)

    if signed_in == [], do: raise("#{account} was opened elsewhere as it was signed in here: sign in again")
    vault.state(call, item(account), :ready)
    true
  end

  def store_session(call, account, server, epoch, data) do
    owner =
      transaction(
        call,
        &query(&1, "select 1 from accounts where name = ? and server = ? and epoch = ? and signed_out = 0", [account, server, epoch])
      )

    owner != [] and seal(call, account, Base.decode64!(OneCore.Call.app(call, "vault").value(call, item(account), "key")), epoch, data)
  end

  # The session encrypted, written where what's kept isn't as new (`Messenger.Browser.Rules.stays?/2`): false where a
  # later opening of it kept one, so this one isn't its browser now.
  defp seal(call, account, key, epoch, data) do
    iv = :crypto.strong_rand_bytes(12)
    {sealed, tag} = :crypto.crypto_one_time_aead(:aes_256_gcm, key, iv, data, account, true)
    blob = Browser.Rules.blob(epoch, iv <> tag <> sealed)
    kept = OneCore.Artifact.update(call.own, "sessions/#{account}", &if(&1 && Browser.Rules.stays?(&1, blob), do: &1, else: blob))
    elem(Browser.Rules.kept(kept), 0) == epoch
  end

  defp account!(db, want) do
    names = for %{"name" => n} <- query(db, "select name from accounts where signed_out = 0 order by rowid"), do: n

    cond do
      names == [] ->
        raise "Messenger isn't signed in yet: messenger_sign_in opens a window to sign in at"

      want in [nil, ""] ->
        hd(names)

      true ->
        Enum.find(names, &(String.downcase(&1) == String.downcase(want))) ||
          raise("No Messenger account called #{want}: it's #{Enum.join(names, ", ")}")
    end
  end

  # The servers that run the browser. A command goes to this one if it does, else the first that's up.
  defp running!(call) do
    with [] <- OneCore.Service.servers(call, Browser),
         do:
           raise(
             "Messenger's browser isn't on any of your devices yet: install_service --app messenger --service Messenger.Browser runs it on one."
           )
  end

  defp device(call, name) do
    servers = running!(call)

    if name in [nil, ""],
      do: hd(servers),
      else:
        Enum.find(servers, &(String.downcase(OneCore.Service.name(&1) || "") == String.downcase(name))) ||
          raise(
            "No device called #{name} runs Messenger's browser. It's on #{Enum.map_join(servers, ", ", &OneCore.Service.name/1)}."
          )
  end

  defp item(account), do: "Messenger #{account}"

  defp transaction(call, fun) do
    database = OneCore.Call.app(call, "database")
    database.transaction(call, @schema, &fun.({database, &1}))
  end

  defp query({database, db}, sql, values \\ []), do: database.query(db, sql, values)
end
