# Settle up

When someone owes money in a group, settle up suggests who pays whom and how much. Recording a payment, the suggested one or a custom partial one, brings balances to zero, and it shows in the ledger as a settlement.

## Sub-features

- `settle-suggest` lists `you → bo ₹300.00`-style suggestions.
- `settle-record` records the suggested payment, after which everyone is settled up.
- `settle-custom` records a partial payment, with a `full ₹…` quick-fill chip.
- `settle-upi` offers a UPI round trip when the payee has a UPI id (`/me`).

## How to get to it (user POV)

- In a group with a balance, `settle up` in the balance band, or route `/g/<id>/settle`.
- `record another payment` on the settle page for a custom amount.

## Driving it with split-verify

Preconditions:

- Baseline, plus two signed-in people in one group where one owes the other. In the journey, bo pays ₹600 split equally, so asha owes ₹300.

- **Owing.** Asha's `.hero` contains `you owe`.
- **Suggest.** Tap `settle up`. `a.row` `you → bo` contains `₹300.00`.
- **Record.** Tap that row: `#pay-amt` is `300`. Tap `record payment`. `.hero` reads `settled up`, and the server nets both people to `0`.
- **Custom.** On `/g/<id>/settle`, tap `record another payment`: `#pay-amt` is pre-filled and `.sheet .pick` `full ₹300.00` is on. Typing `100` turns the chip off.
- **Run it.** `split-verify drive settle-up`. It shots owing, the suggestions and settled, and records each person's net on the server.

## Gotchas

- The suggestion appears only after the other person's expense has synced. Wait for `.hero` `you owe` first.
- The UPI path opens a `upi://` link, which a desktop browser can't follow. It's tested in `tests/e2e/settle.spec.ts` without leaving the page.
