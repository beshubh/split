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
      // Emails: what's sent, how to stop them, and who delivers them.
      expect(html).toContain("Email preference");
      expect(html).toContain("at most once every 15 minutes");
      expect(html).toContain('<a href="/me">/me</a>');
      expect(html).toContain("one-click unsubscribe link");
      expect(html).toContain("<strong>Resend</strong>");
      expect(html).toContain('<meta name="description" content="Privacy policy for split." />');
      // Connected (MCP) apps: what's kept, and how it goes away. Google's tokens still never are.
      expect(html).toContain("Google's OAuth access/refresh tokens, ever");
      expect(html).toContain("hashed (SHA-256) OAuth access and refresh tokens");
      expect(html).toContain("until you disconnect the app under connected apps");
      expect(html).toContain("removed from the allowlist, which disconnects every app");
    }
  });
});
