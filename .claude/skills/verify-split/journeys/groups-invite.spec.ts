/** Feature: groups and invites. Create a group, invite by link, a second person joins, both appear in people. */
import { expect, test } from "../../../../tests/e2e/fixtures";
import { active, btn, joinBtn, signIn } from "../../../../tests/e2e/helpers";
import { record, shot } from "./proof";

test("groups: create, invite link, join, people", async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  await signIn(a, "asha");
  const name = `goa ${Date.now()}`;
  await shot(a, "home-empty");
  await btn(a, "+ new group").click();
  await a.fill("#gname", name);
  await a.locator(".pick", { hasText: "eur" }).click();
  await btn(a, "create").click();
  await a.waitForURL(/\/g\/[0-9a-f-]{36}$/);
  const gid = a.url().split("/g/")[1]!;
  await expect(active(a).locator(".top h1")).toHaveText(name);
  await shot(a, "new-group");

  await btn(a, "people + invite").click();
  await a.waitForURL(new RegExp(`/g/${gid}/info$`));
  const link = a.locator(".invite-box .url");
  await expect(link).toBeVisible({ timeout: 20_000 });
  const url = (await link.innerText()).trim();
  record("invite-link", url);
  await shot(a, "invite");

  const b = await (await browser.newContext()).newPage();
  await signIn(b, "bo");
  await b.goto(new URL(url.startsWith("http") ? url : `http://${url}`).pathname);
  await expect(joinBtn(b)).toHaveText(`join ${name}`);
  await shot(b, "join-screen");
  await joinBtn(b).click();
  await b.waitForURL(new RegExp(`/g/${gid}$`));
  await expect(b.locator(".tags-ppl")).toContainText("asha");

  await a.reload();
  await expect(a.locator(".kv.person", { hasText: "bo" })).toBeVisible({ timeout: 21_000 });
  await shot(a, "people-after-join");
});
