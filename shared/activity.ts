/** One line for an activity entry, after the actor's name: "added "dinner" ₹900.00". */
import type { Activity } from "./api";
import { formatMoney } from "./money";

export function describeActivity(a: Activity, name: (id: string) => string, cur: string): string {
  type Money = { description?: string; amount?: number; orig_currency?: string; orig_amount?: number };
  let d: { after?: Money; before?: Money; name?: string; member_id?: string } = {};
  try {
    d = JSON.parse(a.detail);
  } catch {
    // Keep going with nothing.
  }
  const what = d.after ?? d.before;
  const show = (m: Money) =>
    m.orig_currency && m.orig_amount ? `${formatMoney(m.orig_amount, m.orig_currency)} (${formatMoney(m.amount!, cur)})` : formatMoney(m.amount!, cur);
  const money = what?.amount ? ` ${show(what)}` : "";
  const label = what?.description ? ` "${what.description}"` : "";
  switch (a.action) {
    case "expense.create":
      return `added${label}${money}`;
    case "expense.update": {
      const changed = d.before?.amount !== d.after?.amount || d.before?.orig_amount !== d.after?.orig_amount || d.before?.orig_currency !== d.after?.orig_currency;
      const was = d.before?.amount && d.after?.amount && changed ? ` (was ${show(d.before)})` : "";
      return `edited${label}${money}${was}`;
    }
    case "expense.delete":
      return `deleted${label}${money}`;
    case "settlement.create":
      return `recorded a payment${money}`;
    case "settlement.update":
      return `edited a payment${money}`;
    case "settlement.delete":
      return `deleted a payment${money}`;
    case "member.add":
      return `added ${d.name ?? "someone"}`;
    case "member.remove":
      return `removed ${name(d.member_id ?? "")}`;
    case "member.join":
      return "joined";
    case "member.claim":
      return "joined and claimed their name";
    case "group.create":
      return "started the group";
    case "group.update":
      return "changed the group";
    case "invite.rotate":
      return "made a new invite code";
    default:
      return a.action;
  }
}
