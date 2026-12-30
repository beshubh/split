# Expenses

Anyone in a group records what they paid and how it's split (equally, exact amounts, percent or shares, among some or all people, by any payer, on any day). They can edit or delete it later. Balances and the group's history follow every change.

## Sub-features

- `exp-add` adds an expense split equally among everyone.
- `exp-modes` splits by exact amounts, percent or shares, with a clear error when they don't add up.
- `exp-payer-date` records someone else paying, on another day.
- `exp-edit` reopens an expense filled in, and saves changes.
- `exp-delete` deletes after a second tap (`really delete?`).
- `exp-history` lists added, edited (with the old amount) and deleted in the group's history.

## How to get to it (user POV)

- In a group `/g/<id>`, the bottom `+ add expense` button.
- Tap a ledger row `.entry` to edit; delete from inside the edit sheet.
- History: the group's people page `history >`, or route `/g/<id>/activity`.

## Driving it with split-verify

Preconditions:

- Baseline. A group with at least two people; `groupWith(page, name, ["bo"])` makes one with a placeholder.

- **Add.** Tap `+ add`, fill `#amt` `100` and `#desc` `chai`. Save reads `save ₹100.00`; tap it. `.entry` `chai` shows `you paid ₹100.00` and `.hero` shows `₹50.00`.
- **Split modes.** `openPart(page, "split")`, tap `.pick` `exact`, fill `getByLabel("exact for you")` and similar. A sum that doesn't match shows an error and save does nothing.
- **Edit.** Tap `.entry` `chai`; `#amt` reads `100`. Change it to `160` and save. `.hero` shows `₹80.00`, and the server's expense `amount` is `16000`.
- **Delete.** Reopen, tap `delete` then `really delete?`. The row disappears, `.hero` reads `settled up`, and the server has no live expenses.
- **History.** Go to `/g/<id>/activity`. `main` contains `added "chai"`, `(was ₹100.00)` and `deleted "chai"`.
- **Run it.** `split-verify drive expenses`. It shots the add sheet, after add, after delete and history, and records the edited server row and the activity actions.

## Gotchas

- Read the server only after `idle(page)`. The status says `ok` until a write lands, so it alone isn't proof.
- Amount inputs take plain decimals (`12.5`); the currency's decimals limit them (no decimals for yen).
- Deleting needs the two-tap confirm. The first tap only arms it.
- A deleted expense opened from history is read-only.
