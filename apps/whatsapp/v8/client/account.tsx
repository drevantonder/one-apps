// A linked WhatsApp account, as the Vault draws it beside its list (the item type `vault.types` gives): what's wrong with
// it, if anything, and Sign Out.
import { createProjection, Errored, Loading, Match, refresh, Show, Switch } from "solid-js"
import { Button, changed, confirm, Empty, leave, Problem, Screen, Spinner, Status, toast, List, Row } from "ui"
import { account as read, sign_out } from "../server/index.ts"

/** A linked account, as `account` answers it. */
interface Account {
  account: string
  ok: boolean
  state: "connecting" | "connected" | "disconnected" | "restarting" | "unlinked"
  why?: string
  since?: number
}

// A time arrives as an instant and is said in this device's own time zone and language.
const since = (at: number) => new Date(at).toLocaleString(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })

export default function WhatsAppAccount(props: { item: string }) {
  const state = createProjection(async () => ((await read({ account: props.item })) as { account: Account | null }))
  changed(() => refresh(state))
  const signOut = async (account: Account) => {
    const sure = await confirm({
      heading: `Sign out of ${account.account}?`,
      text: "It's unlinked from the phone, and its messages kept here are deleted. Linking again needs the phone.",
      action: "Sign Out",
      destructive: true,
    })
    if (!sure) return
    try {
      await sign_out({ account: account.account })
      leave()
    } catch (error) {
      toast(error as Error)
    }
  }
  return (
    <Screen heading={props.item} back onBack={leave}>
      <Errored fallback={(error, reset) => <Problem heading="Couldn't reach WhatsApp" text={error() as Error} action={<Button variant="outline" onPress={reset}>Try Again</Button>} />}>
        <Loading fallback={<Spinner delay />}>
          <Show when={state.account} fallback={<Empty>This account isn't linked any more.</Empty>}>
            {(account) => (
              <>
                <Switch>
                  <Match when={account().state === "connecting"}>
                    <Status heading="Connecting…" />
                  </Match>
                  <Match when={account().state === "restarting"}>
                    <Status heading="Starting again…" text="Its link stopped." />
                  </Match>
                  <Match when={account().state === "disconnected"}>
                    <Status heading="Reconnecting…" />
                  </Match>
                  <Match when={account().state !== "connected"}>
                    <Problem warn heading="Not connected" text={`${(account().why ?? "").replace(/^./, (c) => c.toUpperCase())}.${account().since ? ` Since ${since(account().since!)}.` : ""}`} />
                  </Match>
                </Switch>
                <List>
                  <Row heading="Sign Out" destructive onPress={() => signOut(account())} />
                </List>
              </>
            )}
          </Show>
        </Loading>
      </Errored>
    </Screen>
  )
}
