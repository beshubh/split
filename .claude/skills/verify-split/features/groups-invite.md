# Groups and invites

A signed-in person creates a group with a name and a currency, then invites others with a link (or a short code). Someone who opens the link joins the group, and both of them see each other in the group's people.

## Sub-features

- `group-create` creates a group with a name and one of the common currencies.
- `group-currency-any` picks any currency through "other…" and the searchable picker.
- `invite-link` shows the group's invite URL in the people page's band.
- `invite-code` reveals the short code behind "show code".
- `join` opens `/join/<code>`, shows "join <group>", and lands in the group.
- `people` lists everyone in the group, including people added by name only.

## How to get to it (user POV)

- Home `/`, then `+ new group`.
- In a group, `people + invite` (route `/g/<id>/info`).
- Open an invite link `/join/<code>` while signed in (or sign in first; the link is kept).

## Driving it with split-verify

Preconditions:

- Baseline from the index. No other data needed.

- **Create.** Tap `+ new group`, fill `#gname`, pick `.pick` `eur`, tap `create`. The URL becomes `/g/<uuid>` and `.layer.active .top h1` shows the name.
- **Any currency.** In the new-group sheet tap `.pick` `other…`, fill `#gcur-q` with `dirham`. Rows `AED` and `MAD` appear; tapping one makes it the selected chip.
- **Invite link.** Tap `people + invite`. `.invite-box .url` shows `localhost:5190/join/<code>`.
- **Code.** Tap `show code`. `.code` shows the code as `XXXXX-…` (a dash after the fifth character).
- **Join.** In a second context, sign in and go to the link's path. `.btn.primary` reads `join <group>`; tap it and the URL becomes `/g/<id>`, with `.tags-ppl` containing the inviter.
- **People.** Reload the first person's people page. `.kv.person` with the joiner's name is visible within 21 s.
- **Run it.** `split-verify drive groups-invite`. It shots home, the new group, the invite, the join screen and people after joining; the invite link is recorded.

## Gotchas

- The invite code appears only after the server issues it. Wait for `.invite-box .url`, not just the page.
- `.invite-box .url` has no scheme. Turn it into a path before `goto`.
- People added by name (`#addname`) are placeholders, not accounts. They show in people but never sign in.
- Group names aren't unique. Suffix them, or a later run can match an older group.
