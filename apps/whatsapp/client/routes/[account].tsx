import type { RouteSectionProps } from "one";
import Account from "../account.tsx";

export const description = "One linked WhatsApp account: whether it's connected, and signing out of it";
export const args = {
  type: "object",
  required: ["account"],
  properties: { account: { type: "string", description: "Its number, +61..., as whatsapp_accounts lists them" } },
} as const;

export default function Page(props: RouteSectionProps<typeof args>) {
  return <Account item={props.params.account} />;
}
