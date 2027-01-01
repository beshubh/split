/** Groups and people: create, rename, archive, leave, invite codes, add/remove/rejoin. */
import { expect, test } from "./fixtures";
import { active, addExpense, btn, groupWith, inviteCode, join, newGroup, serverGroup, signIn, startExpense, waitIdle } from "./helpers";

test("create a group in another currency", async ({ page }) => {
  await signIn(page, "asha");
  await btn(page, "+ new group").click();
  await page.fill("#gname", "nyc");
  await page.locator(".pick", { hasText: "usd" }).click();
  await btn(page, "create").click();
  await page.waitForURL(/\/g\/[0-9a-f-]{36}$/);
  const gid = page.url().split("/g/")[1]!;
  await expect(active(page).locator(".top h1")).toHaveText("nyc");
  await addExpense(page, "12.5", "bagels");
  await expect(page.locator(".entry", { hasText: "bagels" })).toContainText("$12.50");
  await waitIdle(page);
  const g = await serverGroup(page, gid);
  expect(g?.group.currency).toBe("USD");
  expect(g?.expenses[0]?.amount).toBe(1250);
  await page.goto("/");
  await expect(page.locator(".row", { hasText: "nyc" })).toBeVisible();
});

test("rename a group: everyone sees the new name", async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  await signIn(a, "asha");
  const gid = await newGroup(a, "trip");
  const code = await inviteCode(a, gid);
  const b = await (await browser.newContext()).newPage();
  await signIn(b, "bo");
  await join(b, code);

  await a.goto(`/g/${gid}/info`);
  await btn(a, "rename").click();
  await a.getByLabel("group name").fill("goa 2027");
  await btn(a, "save").click();
  const name = a.locator(".mrow", { hasText: "rename" });
  await expect(name).toContainText("goa 2027");
  await waitIdle(a);
  await a.reload();
  await expect(name).toContainText("goa 2027");
  // Bo's open group screen picks it up within a poll.
  await expect(active(b).locator(".top h1")).toHaveText("goa 2027", { timeout: 25_000 });
});

test("archive and unarchive a group", async ({ page }) => {
  await signIn(page, "asha");
  const gid = await newGroup(page, "old trip");
  await page.goto(`/g/${gid}/info`);
  await btn(page, "archive").click();
  await expect(btn(page, "unarchive")).toBeVisible();
  await waitIdle(page);
  await page.goto("/");
  await expect(page.locator(".row", { hasText: "old trip" })).toHaveCount(0);
  await page.locator(".pick", { hasText: "archived (1)" }).click();
  await expect(page.locator(".row", { hasText: "old trip" })).toBeVisible();
  expect((await serverGroup(page, gid))?.group.archived_at).not.toBeNull();
  await page.locator(".row", { hasText: "old trip" }).click();
  await expect(active(page).locator("main")).toContainText("archived");
  await page.goto(`/g/${gid}/info`);
  await btn(page, "unarchive").click();
  await waitIdle(page);
  await page.goto("/");
  await expect(page.locator(".row", { hasText: "old trip" })).toBeVisible();
  expect((await serverGroup(page, gid))?.group.archived_at).toBeNull();
});

test("leave a group once settled; not before", async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  await signIn(a, "asha");
  const gid = await newGroup(a, "flat");
  const code = await inviteCode(a, gid);
  const b = await (await browser.newContext()).newPage();
  await signIn(b, "bo");
  await join(b, code);

  // Asha pays for both: Bo owes, so Bo can't leave yet.
  await a.goto(`/g/${gid}`);
  // Adding before her device knows bo joined would split it without bo.
  await expect(a.locator(".tags-ppl")).toContainText("bo");
  await addExpense(a, "100", "milk");
  await waitIdle(a);
  await b.reload();
  await expect(b.locator(".hero")).toContainText("you owe");
  await b.goto(`/g/${gid}/info`);
  // Tapping leave says why not, and offers the way out.
  await btn(b, "leave group").click();
  await expect(b.locator(".leave-why")).toContainText("you owe ₹50.00 in flat. settle up before you leave.");
  await expect(b.locator(".leave-why .btn", { hasText: "settle up" })).toHaveAttribute("href", `/g/${gid}/settle`);

  // Bo pays back, then leaves.
  await b.goto(`/g/${gid}/settle`);
  await b.locator("a.row").first().click();
  await btn(b, "record payment").click();
  await waitIdle(b);
  await b.goto(`/g/${gid}/info`);
  // Square now: the first tap asks, the second leaves.
  await btn(b, "leave group").click();
  await expect(b).toHaveURL(new RegExp(`/g/${gid}/info$`));
  await btn(b, "yes, leave flat").click();
  await expect(b).toHaveURL(/\/$/);
  await expect(b.locator(".row", { hasText: "flat" })).toHaveCount(0);
  await waitIdle(b);
  await b.reload();
  await expect(b.locator(".row", { hasText: "flat" })).toHaveCount(0);
  const g = await serverGroup(a, gid);
  expect(g?.members.find((m) => m.name === "bo")?.removed_at).not.toBeNull();
});

test("people: add by name, remove when settled, keep when not", async ({ page }) => {
  await signIn(page, "asha");
  const gid = await groupWith(page, "flat", ["rahul", "meera"]);
  await page.goto(`/g/${gid}/info`);
  await expect(page.locator(".kv", { hasText: "rahul" })).toContainText("not joined");
  await expect(page.locator("main")).toContainText("people (3)");
  // Rahul owes something: no remove button for him. Meera is settled: removable.
  await page.goto(`/g/${gid}`);
  await startExpense(page, "300", "pizza");
  await page.locator(".split-grid .check", { hasText: "meera" }).click();
  await btn(page, "save").click();
  await page.goto(`/g/${gid}/info`);
  await expect(page.getByRole("button", { name: "remove rahul" })).toHaveCount(0);
  // × asks first ("remove?"), the second tap removes.
  const remove = page.getByRole("button", { name: "remove meera" });
  await remove.click();
  await expect(remove).toHaveText("remove?");
  await remove.click();
  await expect(page.locator(".kv", { hasText: "meera" })).toHaveCount(0);
  await waitIdle(page);
  const g = await serverGroup(page, gid);
  expect(g?.members.find((m) => m.name === "meera")?.removed_at).not.toBeNull();
  expect(g?.members.find((m) => m.name === "rahul")?.removed_at).toBeNull();
});

test("leave and rejoin: the same member comes back, with their history", async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  await signIn(a, "asha");
  const gid = await newGroup(a, "trip");
  const code = await inviteCode(a, gid);
  const b = await (await browser.newContext()).newPage();
  await signIn(b, "bo");
  await join(b, code);
  // Bo's own expense, just for Bo: settled, but in the history.
  await startExpense(b, "50", "bo's snack");
  await b.locator(".split-grid .check", { hasText: "asha" }).click();
  await btn(b, "save").click();
  await waitIdle(b);
  const before = (await serverGroup(b, gid))!.members.find((m) => m.name === "bo")!.id;

  await b.goto(`/g/${gid}/info`);
  await btn(b, "leave group").click();
  await btn(b, "yes, leave").click();
  await waitIdle(b);
  await join(b, code);
  await expect(b.locator(".entry", { hasText: "bo's snack" })).toBeVisible();
  await expect(b.locator(".entry", { hasText: "bo's snack" })).toContainText("you paid");
  const after = (await serverGroup(b, gid))!.members.find((m) => m.name === "bo")!;
  expect(after.id).toBe(before);
  expect(after.removed_at).toBeNull();
});

test("new invite code: shown at once, old one dead, new one works", async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  await signIn(a, "asha");
  const gid = await newGroup(a, "trip");
  const old = await inviteCode(a, gid);
  await btn(a, "new code").click();
  await waitIdle(a);
  const fresh = await inviteCode(a, gid);
  expect(fresh).not.toBe(old);
  const b = await (await browser.newContext()).newPage();
  await signIn(b, "bo");
  await b.goto(`/join/${old}`);
  await expect(b.locator(".err")).toContainText("no group has that code");
  await join(b, fresh);
  await expect(active(b).locator(".top h1")).toHaveText("trip");
});

test("adding by name suggests names from your other groups", async ({ page }) => {
  // Unique names: the dev database is shared by every run.
  const tag = Date.now().toString(36).slice(-5);
  // The underscore keeps the tag from running into the name: "meera" + "h…" would contain "rah".
  const [rahul, meera] = [`rahul_${tag}`, `meera_${tag}`];
  await signIn(page, "asha");
  const flat = await newGroup(page, "flat");
  await page.goto(`/g/${flat}/info`);
  for (const name of [rahul, meera]) {
    await page.fill("#addname", name);
    await btn(page, "add").click();
    await expect(page.locator(".kv", { hasText: name })).toBeVisible();
  }
  // Your only group: no names to suggest.
  await expect(page.locator(".suggest")).toHaveCount(0);
  await waitIdle(page);

  await page.goto("/");
  const trip = await newGroup(page, "trip");
  await page.goto(`/g/${trip}/info`);
  const chips = page.locator(".suggest .pick");
  await expect(chips).toHaveText([`+ ${meera}`, `+ ${rahul}`]);
  // Typing narrows it: names starting with the text before names containing it.
  await page.fill("#addname", "ra");
  await expect(chips).toHaveText([`+ ${rahul}`, `+ ${meera}`]);
  await page.fill("#addname", "rah");
  await expect(chips).toHaveText([`+ ${rahul}`]);
  await page.getByRole("button", { name: `add ${rahul}` }).click();
  await expect(page.locator(".kv", { hasText: rahul })).toContainText("not joined");
  await expect(page.locator("#addname")).toHaveValue("");
  await expect(chips).toHaveText([`+ ${meera}`]);
  await waitIdle(page);
  const m = (await serverGroup(page, trip))!.members.find((x) => x.name === rahul);
  expect(m?.user_id).toBeNull();
});
