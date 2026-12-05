// Linking a phone to WhatsApp, as WhatsApp Desktop is linked: the form (its number, optional) and then its steps: the QR
// code to scan on the phone, which WhatsApp renews every 20 seconds, and the code to type there for a number.
import { createSignal, Match, onCleanup, Show, Switch } from "solid-js"
import { Button, changed, Empty, Field, Image, Input, leave, Problem, Screen, Section, Steps, styles, Text, tokens, View } from "ui"
import { pairing, sign_in } from "../server/index.ts"
import { own } from "./own.ts"

const look = styles({
  whatsapp: { gap: tokens.grid[6], maxWidth: tokens.length.readable },
  pairing: { gap: tokens.grid[2], alignItems: "flex-start" },
  how: { font: tokens.type.small, color: tokens.colour.secondaryLabel },
  // A QR code is black on white, whatever the scheme, so a phone's camera reads it.
  qr: { width: own.qr, height: own.qr, marginBlock: tokens.grid[2], borderRadius: tokens.radius.medium, backgroundColor: own.paper },
  code: { fontFamily: tokens.font.mono, font: tokens.type.title },
  form: { gap: tokens.grid[4], alignItems: "flex-start" },
  field: { alignSelf: "stretch" },
})

/** Where linking a phone is, as `pairing` answers it: the QR code to scan and one to type for a number while it's pairing. */
interface Pairing {
  state: "none" | "starting" | "pairing" | "linked" | "ran_out" | "failed"
  qr?: string | null
  code?: string | null
  account?: string | null
  why?: string | null
}

/// Linking a phone, in the state it's in: its steps while it starts, the QR code to scan while it's pairing, asked again
/// whenever the server says it changed, and Try Again once the codes ran out or it failed, and Done once it's linked.
function Linking(props: { phone: string }) {
  const [state, setState] = createSignal<Pairing>({ state: "starting" })
  const start = () => {
    setState({ state: "starting" })
    sign_in(props.phone ? { phone: props.phone } : {}).then(
      () => pairing({}).then((now) => setState(now as Pairing)),
      (error) => setState({ state: "failed", why: (error as Error).message }),
    )
  }
  start()
  onCleanup(
    changed(async () => {
      if (!["starting", "pairing"].includes(state().state)) return
      const now = (await pairing({}).catch((): undefined => undefined)) as Pairing | undefined
      // While sign_in is still starting it, the last link's outcome, or none, is still what's there.
      if (!now || (state().state === "starting" && now.state !== "pairing" && now.state !== "linked")) return
      setState(now)
    }),
  )
  const tryAgain = <Button variant="outline" onPress={start}>Try Again</Button>
  return (
    <Section heading="Link a Phone">
      <Switch>
        <Match when={state().state === "starting"}>
          <Steps steps={["Asking WhatsApp for a code", "Scanning it on the phone"]} at={0} />
        </Match>
        <Match when={state().state === "pairing"}>
          <View style={look.pairing}>
            <Text style={look.how}>On the phone, open WhatsApp › Settings › Linked devices › Link a device, and scan this code.</Text>
            <Show when={state().qr}>{(qr) => <Image src={qr()} alt="The QR code to scan" style={look.qr} />}</Show>
            <Show when={state().code}>
              <Text style={look.how}>Or tap Link with phone number instead, and type this code:</Text>
              <Text style={look.code}>{state().code}</Text>
            </Show>
            <Text style={look.how}>Recent chats take a few minutes to arrive.</Text>
          </View>
        </Match>
        <Match when={state().state === "linked"}>
          <Empty action={<Button onPress={leave}>Done</Button>}>{state().account} is linked. Recent chats take a few minutes to arrive.</Empty>
        </Match>
        <Match when={state().state === "ran_out"}>
          <Problem warn heading="The code ran out" text="The phone didn't scan it in time." action={tryAgain} />
        </Match>
        <Match when={state().state === "failed"}>
          <Problem heading="Couldn't link the phone" text={state().why ?? undefined} action={tryAgain} />
        </Match>
        <Match when={state().state === "none"}>
          <Problem warn heading="Linking stopped" text="WhatsApp's link started again." action={tryAgain} />
        </Match>
      </Switch>
    </Section>
  )
}

export default function Link(props: { phone?: string }) {
  const [linking, setLinking] = createSignal<string>()
  // Filled in from the arguments it was opened with, as a `mailto:` link fills an email: nothing links until it's pressed.
  const [phone, setPhone] = createSignal(props.phone ?? "")
  const start = () => setLinking(phone().trim())
  return (
    <Screen heading="WhatsApp" back onBack={leave}>
      <View style={look.whatsapp}>
        <Show when={linking() === undefined} fallback={<Linking phone={linking()!} />}>
          <Section heading="Add Account">
            <View style={look.form}>
              <View style={look.field}>
                <Field label="Phone number" hint="Optional: for a code to type on the phone, when this shows on the phone itself.">
                  <Input value={phone()} onChangeText={setPhone} onSubmitEditing={start} inputMode="tel" autoComplete="tel" placeholder="+61 400 000 000" />
                </Field>
              </View>
              <Button onPress={start}>Link Account</Button>
            </View>
          </Section>
        </Show>
      </View>
    </Screen>
  )
}
