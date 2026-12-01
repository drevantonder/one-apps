defmodule Messenger.Browser.Rules do
  @moduledoc pure: true
  @moduledoc """
  What `Messenger.Browser` and `Messenger` decide of an account's session, as plain functions, so they're checked alone
  (`apps/messenger/server/checks/owner.exs`): whether a browser open on a machine still serves its account, and which
  session kept is the newest.
  """

  @doc """
  Whether an account's browser open at `open` (nil where none is) serves a command for the account at `epoch`, as its row
  said: one opened at an earlier `epoch`, before another machine took it over, is opened again from what's kept.
  """
  def serves?(open, epoch), do: open != nil and open == epoch

  @magic "Messenger session 2\n"

  @doc "A session's blob: which `epoch` kept it, then the session as sealed."
  def blob(epoch, sealed), do: @magic <> <<epoch::64>> <> sealed

  @doc "A blob's `epoch` and sealed session. One kept before blobs said is the oldest."
  def kept(@magic <> <<epoch::64, sealed::binary>>), do: {epoch, sealed}
  def kept(sealed), do: {0, sealed}

  @doc "Whether `was`, the blob kept, stays where `blob` comes: it does where it's as new or newer."
  def stays?(was, blob), do: elem(kept(was), 0) >= elem(kept(blob), 0)
end
