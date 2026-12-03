defmodule Messenger do
  @moduledoc """
  Messenger: the user's Facebook Messenger, read and sent through messenger.com in a Chrome browser. Each account is
  a Chrome profile of its person's (Personal, Work) signed in to messenger.com, which Chrome Profiles keeps in their
  Vault as it keeps every site's, so nothing of the sign-in is kept here: this app's rows only say which profiles are
  its accounts, and why one needs signing in again.

  A command opens a browser on the account's profile as it was last saved (`chrome-profiles`' `open`, a throwaway
  that's never saved back: it only reads), and reads or acts in messenger.com's page as Chrome's tools do, running
  `server/page.js`'s functions in it and clicking and typing as a person does. The browser stays open for the next
  command, and Chrome stops it once nobody has used it for a while. Where it runs is Chrome's choice: hidden on its
  person's computer where the One App is open, or a network server's.
  """
  @behaviour OneCore.App
  alias OneCore.Call

  @home "https://www.messenger.com/"
  @search ~s([role="combobox"][aria-label="Search Messenger"])
  @opened ~s([data-one="chat"])
  @picked ~s([data-one="tag"])
  @write ~s([role="textbox"][aria-label^="Write to"])

  # An account is a row, kept while it's signed in: `why` is set while it needs signing in again.
  @schema [
    "create table accounts (name text primary key, why text, at integer not null)",
    "alter table accounts add column server text",
    "alter table accounts add column gen integer not null default 0",
    "alter table accounts add column signed_out integer not null default 0",
    "alter table accounts rename column gen to epoch",
    "alter table accounts drop column server",
    "alter table accounts drop column epoch",
    "alter table accounts drop column signed_out"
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
      "database" => "to keep which of your Chrome profiles are Messenger accounts",
      "chrome" => "to read Messenger in a browser",
      "chrome-profiles" => "to keep your Messenger sign-in as your Chrome profiles are kept"
    }
  end

  # It has no screen: an account is a Chrome profile, which the Vault lists and signs in.
  @impl true
  def icon, do: "icon.png"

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
        name: "chats",
        task_support: :optional,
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
        task_support: :optional,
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
        task_support: :optional,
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
        task_support: :optional,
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
        task_support: :optional,
        description:
          "For the user: opens a Chrome profile's browser at messenger.com for them to sign in there themselves, under this call and in Vault on any of their devices, where they tap Save once their chats show; never sign in for them. The account is the profile's name, made if there's none. Signs the first account in again when none is given. Tell them, and notifications_send reaches their devices.",
        inputs: %{
          type: "object",
          properties: %{account: %{type: "string", description: "a name for the account, like Personal or Work, which is its Chrome profile's"}}
        },
        outputs: %{
          type: "object",
          properties: %{
            account: %{type: "string", description: "The account they sign in as"},
            then: %{type: "string", description: "What to tell them"}
          },
          required: ["account", "then"]
        }
      },
      %{
        name: "sign_out",
        description:
          "Stop reading an account: it's no longer one here. Its Chrome profile stays, with whatever else is signed in on it, so the user signs Messenger out in it, or removes the profile in Chrome Profiles, if they want it gone.",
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

  def call("chats", inputs, call) do
    browse(call, inputs, fn session ->
      %{"chats" => chats} = page(call, session, "chats", %{"unread" => inputs["unread"] == true})
      %{chats: chats}
    end)
  end

  def call("read", %{"chat" => chat}, _call) when chat in [nil, ""], do: raise("which chat?")

  def call("read", inputs, call) do
    browse(call, inputs, fn session ->
      chat = opened(call, session, inputs["chat"])
      %{"messages" => messages} = page(call, session, "messages")
      read = %{chat: chat["chat"], messages: messages}

      # Opening a chat marks it read: one that was unread is marked unread again, on the list.
      read =
        if chat["unread"] do
          try do
            navigate(call, session)
            page(call, session, "markUnread", %{"chat" => chat["chat"]})
            Map.put(read, :unread_again, true)
          rescue
            error -> Map.merge(read, %{unread_again: false, why: "Couldn't mark it unread again: " <> first_line(Exception.message(error))})
          end
        else
          read
        end

      if messages == [], do: raise("no messages showed in #{chat["chat"]}#{if read[:why], do: ". " <> read[:why]}")
      read
    end)
  end

  def call("search", %{"query" => query}, _call) when query in [nil, ""], do: raise("what to search for?")

  def call("search", %{"query" => query} = inputs, call) do
    browse(call, inputs, fn session ->
      page(call, session, "chats", %{})
      type(call, session, @search, query)
      tagged = page(call, session, "tag", %{"label" => "Search messages for #{query}"})
      if tagged["none"], do: raise("Messenger's search didn't show its results")
      chrome(call, "click", %{"session" => session, "target" => @picked})
      page(call, session, "matches")
    end)
  end

  def call("send", %{"chat" => chat, "text" => text}, _call) when chat in [nil, ""] or text in [nil, ""],
    do: raise("chat and text are required")

  # Sends to a recent chat, or else to the one person Messenger suggests whose name is exactly `chat`. Anything less
  # certain is refused, so a message never goes to the wrong person.
  def call("send", %{"chat" => chat, "text" => text} = inputs, call) do
    browse(call, inputs, fn session ->
      found = page(call, session, "find", %{"chat" => chat})

      name =
        case found do
          %{"chat" => name} ->
            chrome(call, "click", %{"session" => session, "target" => @opened})
            name

          %{"refused" => why} ->
            raise why

          %{"none" => _} ->
            type(call, session, @search, chat)
            chrome(call, "wait_for", %{"session" => session, "time" => 0.5})

            case page(call, session, "tag", %{"label" => String.trim(chat), "exact" => true}) do
              %{"done" => true} ->
                chrome(call, "click", %{"session" => session, "target" => @picked})
                String.trim(chat)

              %{"refused" => why} ->
                raise why

              %{"none" => true} ->
                raise "no chat or person called exactly #{inspect(chat)}: messenger_chats lists recent chats; anyone else by the name Messenger shows for them"
            end
        end

      chrome(call, "click", %{"session" => session, "target" => @write})
      chrome(call, "type", %{"session" => session, "target" => @write, "text" => text, "slowly" => true, "submit" => true})
      sent!(call, session, name, text)
      %{to: name}
    end)
  end

  def call("sign_in", inputs, call) do
    account =
      case String.trim(inputs["account"] || "") do
        "" -> transaction(call, &(List.first(query(&1, "select name from accounts order by rowid")) || %{"name" => "Personal"}))["name"]
        name -> name
      end

    profiles = Call.tool(call, "chrome-profiles", "list", %{})["profiles"]
    if not Enum.any?(profiles, &(&1["profile"] == account)), do: Call.tool(call, "chrome-profiles", "create", %{"name" => account})
    updating = Call.tool(call, "chrome-profiles", "update", %{"profile" => account, "url" => @home})

    # It needs signing in until their chats show, as a read finds.
    transaction(call, fn db ->
      query(
        db,
        "insert into accounts (name, why, at) values (?, ?, ?) on conflict (name) do update set why = excluded.why",
        [account, "Not signed in yet: sign in in its window, then tap Save", System.os_time(:second)]
      )
    end)

    %{account: account, then: updating["then"]}
  end

  def call("sign_out", %{"account" => want}, call) do
    account = transaction(call, &account!(&1, want))
    transaction(call, &query(&1, "delete from accounts where name = ?", [account]))

    try do
      Call.tool(call, "chrome", "close", %{"session" => session(account)})
    rescue
      _ -> :not_open
    end

    %{account: account}
  end

  # It's sent once the chat list says so.
  defp sent!(call, session, name, text, tries \\ 20)
  defp sent!(_call, _session, name, _text, 0), do: raise("typed the message to #{name}, but it didn't show as sent")

  defp sent!(call, session, name, text, tries) do
    words = &(&1 |> String.split() |> Enum.join(" "))
    navigate(call, session)
    %{"chats" => chats} = page(call, session, "chats", %{})

    if Enum.any?(chats, &(&1["chat"] == name and words.(&1["last"]) == "You: " <> words.(text))) do
      :sent
    else
      chrome(call, "wait_for", %{"session" => session, "time" => 0.5})
      sent!(call, session, name, text, tries - 1)
    end
  end

  defp accounts(call) do
    for a <- transaction(call, &query(&1, "select * from accounts order by rowid")) do
      if a["why"], do: %{account: a["name"], ok: false, why: a["why"]}, else: %{account: a["name"], ok: true}
    end
  end

  # Runs `run` with the account's browser, open on its profile at messenger.com. One that Messenger signed out is kept
  # as needing signing in, its person is told, and the call fails saying so.
  defp browse(call, inputs, run) do
    account = transaction(call, &account!(&1, inputs["account"]))
    session = session(account)

    Call.tool(call, "chrome-profiles", "open", %{
      "profile" => account,
      "session" => session,
      "description" => "Reading Messenger",
      "url" => @home,
      "save" => false
    })

    navigate(call, session)

    try do
      answer = run.(session)
      transaction(call, &query(&1, "update accounts set why = null where name = ?", [account]))
      answer
    catch
      :signed_out ->
        newly =
          transaction(
            call,
            &query(&1, "update accounts set why = ? where name = ? and why is null returning name", ["Messenger signed it out: sign in again", account])
          )

        if newly != [] do
          Call.tool(call, "notifications", "send", %{
            "title" => "Messenger signed #{account} out",
            "text" => "Its messages stop until you sign in again: ask your AI to sign Messenger in.",
            "app" => "vault"
          })
        end

        raise "Messenger isn't signed in on #{account}: messenger_sign_in signs it in again"
    end
  end

  # The recent chat `want` names, opened, or the reason it can't be.
  defp opened(call, session, want) do
    case page(call, session, "find", %{"chat" => want}) do
      %{"chat" => _} = chat ->
        chrome(call, "click", %{"session" => session, "target" => @opened})
        chat

      %{"refused" => why} ->
        raise why

      %{"none" => chats} ->
        raise "no recent chat called #{inspect(want)}; recent chats: #{Enum.join(chats, "; ")}"
    end
  end

  # Runs one of `server/page.js`'s functions in the page, and gives what it read. A page that asks to sign in throws
  # :signed_out, which `browse` answers.
  defp page(call, session, name, arg \\ %{}) do
    script = OneCore.App.file(__MODULE__, "server/page.js")
    function = "async () => (#{script})[#{JSON.encode!(name)}](#{JSON.encode!(arg)})"
    %{"text" => text} = chrome(call, "evaluate", %{"session" => session, "function" => function})

    case Regex.run(~r/### Result\n(.*?)\n### Ran Playwright code/s, text) do
      [_, json] ->
        case JSON.decode!(json) do
          %{"signed_out" => true} -> throw(:signed_out)
          answer -> answer
        end

      nil ->
        raise first_line(text |> String.split("### Error\n") |> List.last())
    end
  end

  defp type(call, session, target, text),
    do: chrome(call, "type", %{"session" => session, "target" => target, "text" => text})

  defp navigate(call, session), do: chrome(call, "navigate", %{"session" => session, "url" => @home})
  defp chrome(call, tool, inputs), do: Call.tool(call, "chrome", tool, inputs)

  defp first_line(text), do: text |> String.trim() |> String.split("\n") |> hd()

  defp session(account), do: "messenger-" <> (account |> String.downcase() |> String.replace(~r/[^a-z0-9]+/, "-") |> String.trim("-"))

  defp account!(db, want) do
    names = for %{"name" => n} <- query(db, "select name from accounts order by rowid"), do: n

    cond do
      names == [] ->
        raise "Messenger isn't signed in yet: messenger_sign_in opens a browser to sign in at"

      want in [nil, ""] ->
        hd(names)

      true ->
        Enum.find(names, &(String.downcase(&1) == String.downcase(want))) ||
          raise("No Messenger account called #{want}: it's #{Enum.join(names, ", ")}")
    end
  end

  defp transaction(call, fun) do
    database = Call.app(call, "database")
    database.transaction(call, @schema, &fun.({database, &1}))
  end

  defp query({database, db}, sql, values \\ []), do: database.query(db, sql, values)
end
