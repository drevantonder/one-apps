import type { RouteSectionProps } from "one";
import Link from "../link.tsx";

export const description = "Link a WhatsApp account: its QR code to scan on the phone, and given the phone's number, a code to type there instead";
export const args = {
  type: "object",
  properties: { phone: { type: "string", description: "the account's number with its country code, like +61 400 000 000, for a code to type on the phone" } },
} as const;

export default function Page(props: RouteSectionProps<typeof args>) {
  return <Link phone={props.params.phone} />;
}
