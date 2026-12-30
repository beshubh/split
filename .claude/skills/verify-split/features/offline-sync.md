# Offline and sync

split works without a connection. Changes made offline are kept on the device, the status shows how many are waiting, and on reconnect each reaches the server exactly once. Other people see them within about 20 seconds.

## Sub-features

- `off-queue` adds, edits and deletes offline; they appear at once, and the status reads `offline · N`.
- `off-reconnect` sends everything once on reconnect, and the status returns to `ok`.
- `off-others` shows the change to another person in the group within 21 s.
- `off-conflict` asks which version to keep when both people edited the same expense (covered by `tests/e2e/sync.spec.ts`).

## How to get to it (user POV)

- Lose the connection (airplane mode) while the app is open, keep using it, then reconnect.

## Driving it with split-verify

Preconditions:

- Baseline, plus two people in one group, with the first person's page loaded online and `idle`.

- **Go offline.** `context.setOffline(true)` on the first person's context.
- **Queue.** `addExpense(page, "450", "firewood")`. `.entry` `firewood` is visible, `.layer.active .status` contains `offline · 1`, and the server (read through the other person's session) has no `firewood`.
- **Reconnect.** `context.setOffline(false)`, then `idle(page)`. The server has exactly one `firewood`.
- **Others.** The other person's `.entry` `firewood` becomes visible within 21 s.
- **Run it.** `split-verify drive offline-sync`. It shots offline queued, back online and the other person, and records the server rows after reconnecting.

## Gotchas

- The dev instance has no service worker, so `goto` or reload while offline fails. Go offline only after the page has loaded. Cold offline launch is covered by `tests/e2e/pwa.prod.spec.ts` on the production preview.
- Read the server through a page whose context is online, not the offline one.
- Other people pick changes up on their next sync, up to about 20 s. Use a 21 s timeout, not the default.
