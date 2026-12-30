# Multi-currency

An expense can be paid in any of 163 currencies and is converted into the group's currency. The person sees the converted total and the rate, can override either (for example with the total from a card statement), and can type an exact split in the currency they paid in. Everyone sees what was paid and what it counts as, and balances stay in the group's currency.

## Sub-features

- `fx-pick` opens the currency from the symbol beside the amount, searchable by code or name.
- `fx-convert` shows the converted total and `1 EUR = ₹…` for the expense's date.
- `fx-override` takes a typed rate or a typed group-currency total, and recomputes the other.
- `fx-exact` takes exact split amounts in the paid currency; they must add up to what was paid, and save shows the group-currency total.
- `fx-other` shows another person `€50.00 (₹4,520.00)` and a balance in rupees.
- `fx-refill` brings back the currency, amount, override and split on reopen.
- `fx-offline` converts with the rates already on the device while offline.

## How to get to it (user POV)

- `+ add expense` in a group, then tap the currency key beside the amount.
- Tap `edit` on the conversion line for the rate or total.
- Tap a foreign ledger row to edit it.

## Driving it with split-verify

Preconditions:

- Baseline, plus a group in INR with two signed-in people (one invites, one joins).
- Rates are available: either `OXR_APP_ID` in `.dev.vars` with internet (doctor says "live"), or no app id (the fixed dev table).

- **Pick.** Fill `#amt` `50`, tap role button `paid in INR: change currency`, fill label `search currencies` with `euro`, tap the first role `option` `EUR`. The button now reads `€` and is named `paid in EUR: change currency`.
- **Convert.** `.fx-line` shows `1 EUR = ₹<rate>`, and `.fx-line b` equals `formatMoney(convertMinor(5000, "EUR", "INR", rate), "INR")`.
- **Override.** Tap `.tok[data-part=fx]`, fill `#fx-total` `4520`. `.fx-line b` reads `₹4,520.00` and the line reads `1 EUR = ₹90.40`.
- **Exact in euros.** `openPart(page, "split")`, tap `.pick` `exact`, fill `exact for you` `30` and `exact for bo` `20`. Save reads `save ₹4,520.00`.
- **Saved.** `.entry` `dinner` contains `€50.00 (₹4,520.00)`. The server expense has `amount 452000, orig_currency "EUR", orig_amount 5000, fx_rate 90.4`, and shares equal `convertSplit(452000, {me: 3000, bo: 2000})`.
- **Other person.** Bo's `.entry` shows `€50.00 (₹4,520.00)`, and `.hero` shows what bo owes in rupees.
- **Refill.** Reopening shows `#amt` `50`, `.fx-line b` `₹4,520.00`, and `exact for you` `30`.
- **Run it.** `split-verify drive multi-currency`. It shots the picker, converted, override and split, ledger, the other person and refilled, and records the server expense.

## Gotchas

- With live rates, never hard-code the day's rate. Read it from `.fx-line`, or override it as the journey does.
- Yen and other 0-decimal currencies reject `80.5`; 3-decimal ones (KWD) take `12.345`.
- The conversion line only appears when the currency differs from the group's. Picking the group's currency removes it.
- Settlements are always in the group's currency, so there is no currency key on the payment sheet.
- Offline conversion needs the latest rates on the device first: load any page online and wait for `idle`.
- `fx-offline` isn't in the journey yet. `tests/e2e/fx.spec.ts` covers it on the e2e server.
