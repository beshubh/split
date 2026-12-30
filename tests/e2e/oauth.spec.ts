/** Connecting an MCP app in a real browser: sign-in bounce, consent, the code, and disconnecting it from /me. */
import { createHash, randomBytes } from "node:crypto";
import { expect, type Page, test } from "./fixtures";
import { active, signIn } from "./helpers";

const CALLBACK = "http://127.0.0.1:6274/oauth/callback";

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

async function register(page: Page, name: string): Promise<string> {
  const r = await page.request.post("/oauth/register", { data: { client_name: name, redirect_uris: [CALLBACK] } });
  expect(r.status()).toBe(201);
  return ((await r.json()) as { client_id: string }).client_id;
}

/**
 * The query of the redirect back to the app, caught as the browser requests it (nothing listens
 * there; page.route never sees the target of a redirect, so this watches requests instead).
 */
async function backToApp(page: Page, act: () => Promise<void>): Promise<URLSearchParams> {
  const req = page.waitForRequest((r) => r.url().startsWith(CALLBACK));
  await act();
  const url = (await req).url();
  // Let the failed navigation finish, so it can't cut off the next one.
  await page.waitForURL((u) => u.protocol === "chrome-error:" || u.href.startsWith(CALLBACK));
  return new URL(url).searchParams;
}

const radio = (page: Page, v: string) => page.locator(`input[name="access"][value="${v}"]`);

const authorizeUrl = (clientId: string, challenge: string) =>
  `/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: "S256", state: "xyz", scope: "read_write" })}`;

test("connect an app: sign in, approve, tokens work, then disconnect it on /me", async ({ page }) => {
  const clientId = await register(page, "Claude <test>");
  const { verifier, challenge } = pkce();
  // Not signed in: the login screen, then straight back to the consent page.
  await page.goto(authorizeUrl(clientId, challenge));
  await page.waitForURL(/\/login\?next=%2Foauth%2Fauthorize/);
  await page.getByLabel("dev name").fill("asha");
  await btnText(page, "dev sign in").click();
  await page.waitForURL(/\/oauth\/authorize\?/);
  await expect(page.locator("h1")).toHaveText("connect Claude <test> to your split account?");
  await expect(page.locator("label.opt")).toHaveCount(2);
  await expect(radio(page, "read_write")).toBeChecked();
  const q = await backToApp(page, () => page.locator("button", { hasText: "approve" }).click());
  expect(q.get("state")).toBe("xyz");
  const code = q.get("code")!;
  const t = await page.request.post("/oauth/token", { form: { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: CALLBACK, code_verifier: verifier } });
  expect(t.status()).toBe(200);
  const { access_token, scope } = (await t.json()) as { access_token: string; scope: string };
  expect(scope).toBe("read_write");
  const mcp = (body: unknown) => page.request.post("/mcp", { headers: { Authorization: `Bearer ${access_token}` }, data: body });
  const init = await mcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } } });
  expect(((await init.json()) as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe("split");

  // It's listed on /me, and disconnecting it there ends its access.
  await page.goto("/me");
  const pane = active(page).locator(".pane", { hasText: "connected apps" });
  await expect(pane).toContainText("Claude <test>");
  await expect(pane).toContainText("read & write");
  await pane.getByRole("button", { name: "disconnect Claude <test>" }).click();
  await pane.getByRole("button", { name: "disconnect Claude <test>" }).click();
  await expect(active(page).locator(".pane", { hasText: "connected apps" })).toHaveCount(0);
  expect((await mcp({ jsonrpc: "2.0", id: 2, method: "ping" })).status()).toBe(401);
});

test("deny sends the app away with access_denied; read only can be picked", async ({ page }) => {
  await signIn(page, "bo");
  const clientId = await register(page, "ChatGPT");
  const { challenge, verifier } = pkce();
  await page.goto(authorizeUrl(clientId, challenge));
  const denied = await backToApp(page, () => page.locator("button", { hasText: "deny" }).click());
  expect(denied.get("error")).toBe("access_denied");
  expect(denied.get("code")).toBeNull();

  await page.goto(authorizeUrl(clientId, challenge));
  await radio(page, "read").check();
  const code = (await backToApp(page, () => page.locator("button", { hasText: "approve" }).click())).get("code")!;
  const t = await page.request.post("/oauth/token", { form: { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: CALLBACK, code_verifier: verifier } });
  expect(((await t.json()) as { scope: string }).scope).toBe("read");
  await page.goto("/me");
  await expect(active(page).locator(".pane", { hasText: "connected apps" })).toContainText("read only");
});

test("a bad request gets a page here, never a redirect", async ({ page }) => {
  await signIn(page, "cy");
  const res = await page.goto(`/oauth/authorize?client_id=nope&redirect_uri=${encodeURIComponent("https://evil.example/cb")}`);
  expect(res?.status()).toBe(400);
  await expect(page.locator("h1")).toHaveText("unknown app");
  expect(page.url()).toContain("/oauth/authorize");
});

const btnText = (page: Page, text: string) => page.locator("button", { hasText: text });
