/** Adding someone who's on the app straight to a group: their account, no invite link. */
import { expect, type Page, test } from "./fixtures";
import { addExpense, newGroup, serverGroup, signIn, waitIdle } from "./helpers";

const emailOf = (p: Page) => p.evaluate(() => fetch("/api/me").then((r) => r.json()).then((m: { email: string; id: string }) => m));

test("add someone on the app by name or email; they get the group without a link; bring them back after they leave", async ({ browser }) => {
  // Someone on the app who shares no group with asha. A unique name: the dev database is shared.
  const tag = Date.now().toString(36).slice(-6);
  const zoyaName = `zoya${tag}`;
  const b = await (await browser.newContext()).newPage();
  await signIn(b, zoyaName);
  const zoya = await emailOf(b);

  const a = await (await browser.newContext()).newPage();
  await signIn(a, "asha");
  const gid = await newGroup(a, `trip ${tag}`);
  await a.goto(`/g/${gid}/info`);

  const pick = a.locator(".person-pick", { hasText: zoya.email });
  // By name (the whole name: the dev database has many zoyas from earlier runs).
  await a.fill("#addname", zoyaName);
  await expect(pick).toBeVisible();
  await expect(pick).toContainText(zoyaName);
  // By email too: a part only her email has ("-<timestamp>-<n>@", not in her name).
  await a.fill("#addname", zoya.email.slice(zoyaName.length, zoya.email.indexOf("@") + 1));
  await expect(pick).toBeVisible();
  await pick.click();
  await expect(a.locator("#addname")).toHaveValue("");
  const row = a.locator(".kv", { hasText: zoyaName });
  await expect(row).toBeVisible();
  await expect(row).not.toContainText("not joined");
  // Already in: no longer offered.
  await a.fill("#addname", zoyaName);
  await expect(pick).toHaveCount(0);
  await a.fill("#addname", "");
  await waitIdle(a);
  const first = (await serverGroup(a, gid))!.members.find((m) => m.user_id === zoya.id)!;
  expect(first.removed_at).toBeNull();

  // Zoya sees the group without any invite.
  await b.goto("/");
  await expect(b.locator(".row", { hasText: `trip ${tag}` })).toBeVisible();

  // She leaves.
  await b.goto(`/g/${gid}/info`);
  await b.locator(".mrow", { hasText: "leave group" }).click();
  await b.locator(".mrow", { hasText: "yes, leave" }).click();
  await expect(b).toHaveURL(/\/$/);
  await waitIdle(b);

  // Asha adds her again: the same member row comes back.
  await a.reload();
  await expect(row).toHaveCount(0);
  await a.fill("#addname", zoyaName);
  await pick.click();
  await expect(row).toBeVisible();
  await waitIdle(a);
  const members = (await serverGroup(a, gid))!.members.filter((m) => m.user_id === zoya.id);
  expect(members).toHaveLength(1);
  expect(members[0]).toMatchObject({ id: first.id, removed_at: null });
  await b.goto("/");
  await expect(b.locator(".row", { hasText: `trip ${tag}` })).toBeVisible();
});

test("added offline before the device knew they'd left: the server's older row replaces the stand-in, expenses too", async ({ browser }) => {
  const tag = Date.now().toString(36).slice(-6);
  const kaiName = `kai${tag}`;
  const b = await (await browser.newContext()).newPage();
  await signIn(b, kaiName);
  const kai = await emailOf(b);

  const actx = await browser.newContext();
  const a = await actx.newPage();
  await signIn(a, "asha");
  const gid = await newGroup(a, `flat ${tag}`);
  // Asha's device learns who's on the app, and the group's code; then goes offline.
  await a.goto(`/g/${gid}/info`);
  await a.fill("#addname", kaiName);
  await expect(a.locator(".person-pick", { hasText: kai.email })).toBeVisible();
  await a.fill("#addname", "");
  await waitIdle(a);
  const code = (await serverGroup(a, gid))!.group.invite_code;
  await actx.setOffline(true);

  // Meanwhile Kai joins with the code and leaves again: Asha's device never hears of it.
  const j = await b.evaluate(
    async ({ code }) => {
      const post = (path: string, body: unknown) =>
        fetch(`/api${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
      const id = () => crypto.randomUUID();
      return post(`/invites/${code}/join`, { mutation_id: id(), member_id: id(), claim: null });
    },
    { code },
  );
  const old = (j as { member_id: string }).member_id;
  await b.evaluate(
    ({ gid, old }) =>
      fetch(`/api/groups/${gid}/members/${old}`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mutation_id: crypto.randomUUID() }) }),
    { gid, old },
  );

  // Offline, Asha adds Kai (a stand-in id) and an expense split with him.
  await a.fill("#addname", kaiName);
  await a.locator(".person-pick", { hasText: kai.email }).click();
  await expect(a.locator(".kv", { hasText: kaiName })).not.toContainText("not joined");
  // In-app navigation: a page load can't work offline on the dev server.
  await a.locator(".band-nav .btn").first().click();
  await expect(a).toHaveURL(new RegExp(`/g/${gid}$`));
  await addExpense(a, "200", "groceries");

  // Back online: both reach the server, on Kai's old row.
  await actx.setOffline(false);
  await waitIdle(a);
  await expect(a.locator(".hero")).toContainText("owes you", { timeout: 20_000 });
  const g = (await serverGroup(a, gid))!;
  const rows = g.members.filter((m) => m.user_id === kai.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ id: old, removed_at: null });
  const groceries = g.expenses.find((e) => e.description === "groceries")!;
  expect(groceries.shares.map((s) => s.member_id)).toContain(old);
  // The stand-in is gone from Asha's device too.
  await a.goto(`/g/${gid}/info`);
  await expect(a.locator(".kv", { hasText: kaiName })).toHaveCount(1);
});
