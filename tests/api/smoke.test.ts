import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";

it("rejects /sync without a session", async () => {
  const res = await exports.default.fetch("http://localhost/api/sync", { method: "POST", body: "{}", headers: { Origin: "http://localhost" } });
  expect(res.status).toBe(401);
});
