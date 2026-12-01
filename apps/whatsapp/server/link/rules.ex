defmodule WhatsApp.Link.Rules do
  @moduledoc pure: true
  @moduledoc """
  What `WhatsApp.Link` decides, as plain functions of what it holds and what it was told, so they're checked alone
  (`apps/whatsapp/server/checks/owner.exs`): which links a machine starts and stops, and which session kept is the
  newest.

  A link runs only on the machine its row of `links` names, at the `epoch` it started at (`WhatsApp.claim/3`). Each
  machine looks which links are its as it starts, every minute, and a few seconds after one stopped by itself, and
  makes what runs there match: one that's its and doesn't run starts, from its session, and one that runs and isn't
  its stops. So a link moved or signed out while its machine was off or unreachable stops there once it's back, and
  one whose stop was lost on the way starts again.
  """

  # Linking a phone, by the state it's in and what its program says, as `WhatsApp.Link`'s moduledoc says. What isn't
  # here leaves it as it is, as codes that come after it's over.
  @pairing %{
    {"starting", "codes"} => "pairing",
    {"pairing", "codes"} => "pairing",
    {"starting", "paired"} => "linked",
    {"pairing", "paired"} => "linked",
    {"starting", "ran_out"} => "ran_out",
    {"pairing", "ran_out"} => "ran_out",
    {"starting", "fail"} => "failed",
    {"pairing", "fail"} => "failed"
  }

  @doc "The state linking a phone goes to from `state` on `event`, or nil where it stays."
  def pairing(state, event), do: @pairing[{state, event}]

  @doc """
  What a machine makes of its links, by account, given those that run there (`running`) and those its rows say are
  its (`owned`): `{start, stop}`. One waiting to start again doesn't run.
  """
  def reconcile(running, owned), do: {owned -- running, running -- owned}

  @doc """
  What a link does as its program says something of its own: `unlinked` ends it for good (`WhatsApp.ended/4`);
  `replaced` (another copy connected with its keys, which can only be one of these left running somewhere its row no
  longer names, and which stops at its first look) has it keep its session and start again here if it's still its;
  anything else is what it heard.
  """
  def heard("unlinked"), do: :ended
  def heard("replaced"), do: :restart
  def heard(_event), do: :heard

  @magic "WhatsApp session 2\n"

  @doc "A session's blob: which `epoch` kept it, the `times`th time, then the session as sealed."
  def blob(epoch, times, sealed), do: @magic <> <<epoch::64, times::64>> <> sealed

  @doc "A blob's `epoch`, times kept and sealed session. One kept before blobs said is the oldest."
  def kept(@magic <> <<epoch::64, times::64, sealed::binary>>), do: {epoch, times, sealed}
  def kept(sealed), do: {0, 0, sealed}

  @doc "Whether `was`, the blob kept, stays where `blob` comes: it does where it's as new or newer."
  def stays?(was, blob) do
    {epoch, times, _} = kept(was)
    {new_epoch, new_times, _} = kept(blob)
    {epoch, times} >= {new_epoch, new_times}
  end
end
