import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ORIGIN } from "./helpers";

describe("privacy page", () => {
  it("loads without signing in at /privacy and /privacy/", async () => {
    for (const path of ["/privacy", "/privacy/"]) {
      const r = await exports.default.fetch(`${ORIGIN}${path}`);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toContain("text/html");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      const html = await r.text();
      expect(html).toContain("privacy policy");
      expect(html).toContain("Google account ID, name, and email address");
      expect(html).toContain("not</strong> store your Google profile picture");
      expect(html).toContain("Groups and expenses");
      expect(html).toContain("can see your display name and email address");
      expect(html).toContain("shubh@funlabs.systems");
    }
  });
});
