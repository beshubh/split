/** Email digests: what each event says, escaping, grouping and subjects, and signed unsubscribe links. */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { uuidv7 } from "../../shared/id";
import {
  APP_URL,
  amountText,
  type DigestItem,
  digestSubject,
  escapeHtml,
  type ExpensePayload,
  itemLine,
  parseItem,
  renderDigest,
  renderInvite,
  signUnsubscribe,
  unsubscribePage,
  unsubscribeUrl,
  verifyUnsubscribe,
} from "../../worker/email";

const G1 = "00000000-0000-7000-8000-000000000001";
const G2 = "00000000-0000-7000-8000-000000000002";
const UNSUB = `${APP_URL}/unsubscribe?u=x&sig=y`;

const payload = (over: Partial<ExpensePayload>): ExpensePayload => ({
  actor: "asha", group: "goa trip", currency: "INR", description: "dinner", amount: 90000, paid: 0, owed: 30000,
  orig_currency: null, orig_amount: null, from: null, to: null, third_party: 0, ...over,
});
const expense = (over: Partial<ExpensePayload> = {}, at = 1, group_id = G1): DigestItem => ({ kind: "expense.create", group_id, created_at: at, p: payload(over) });
const settlement = (over: Partial<ExpensePayload> = {}, at = 1): DigestItem => ({
  kind: "settlement.create",
  group_id: G1,
  created_at: at,
  p: payload({ description: "", amount: 50000, from: "asha", to: "bo", ...over }),
});
const added = (at = 1, group_id = G1, group = "goa trip"): DigestItem => ({ kind: "member.add", group_id, created_at: at, p: { actor: "asha", group } });

describe("what each event says", () => {
  it("an expense: who added what, the total, and the recipient's own share", () => {
    expect(itemLine(expense())).toBe('asha added "dinner" · ₹900.00 · your share ₹300.00');
    expect(itemLine(expense({ paid: 90000, owed: 30000 }))).toBe('asha added "dinner" · ₹900.00 · you paid ₹900.00 · your share ₹300.00');
    expect(itemLine(expense({ paid: 90000, owed: 0 }))).toBe('asha added "dinner" · ₹900.00 · you paid ₹900.00');
    expect(itemLine(expense({ description: "  " }))).toBe("asha added an expense · ₹900.00 · your share ₹300.00");
  });

  it("an expense paid in another currency shows both amounts, each in its own format", () => {
    const fx = expense({ amount: 500000, owed: 250000, orig_currency: "EUR", orig_amount: 5000 });
    expect(itemLine(fx)).toBe('asha added "dinner" · ₹5,000.00 (€50.00) · your share ₹2,500.00');
    expect(amountText({ amount: 440000, currency: "INR", orig_currency: "JPY", orig_amount: 8000 })).toBe("₹4,400.00 (¥8,000)");
    expect(amountText({ amount: 1234, currency: "USD", orig_currency: null, orig_amount: null })).toBe("$12.34");
  });

  it("a settlement, from the recipient's side, noting who recorded it if it was someone else", () => {
    expect(itemLine(settlement({ paid: 0, owed: 50000 }))).toBe("asha paid you ₹500.00");
    expect(itemLine(settlement({ paid: 50000, owed: 0, from: "you", to: "asha" }))).toBe("you paid asha ₹500.00");
    expect(itemLine(settlement({ paid: 0, owed: 50000, actor: "kabir", third_party: 1 }))).toBe("asha paid you ₹500.00 (recorded by kabir)");
  });

  it("being added to a group", () => {
    expect(itemLine(added())).toBe("asha added you to goa trip");
  });
});

describe("subjects", () => {
  it("names the one event, then the group, then just counts", () => {
    expect(digestSubject([expense()])).toBe('split: asha added "dinner" in goa trip');
    expect(digestSubject([settlement({ owed: 50000 })])).toBe("split: asha paid you ₹500.00 in goa trip");
    expect(digestSubject([added()])).toBe("split: asha added you to goa trip");
    expect(digestSubject([expense(), expense({}, 2), added(3)])).toBe("split: 3 updates in goa trip");
    expect(digestSubject([expense(), expense({}, 2, G2), added(3), added(4, G2)])).toBe("split: 4 new updates");
  });

  it("is always one line, whatever was typed", () => {
    expect(digestSubject([expense({ description: "a\r\nBcc: x@y.z\nb", actor: "as\nha" })])).toBe('split: as ha added "a Bcc: x@y.z b" in goa trip');
  });
});

describe("the digest", () => {
  it("groups by group in the order things happened, oldest first, with links", () => {
    const e = renderDigest({ email: "bo@x.test" }, [expense({ description: "later" }, 5), added(1, G2, "flat"), expense({ description: "first" }, 2)], UNSUB);
    expect(e.to).toBe("bo@x.test");
    expect(e.subject).toBe("split: 3 new updates");
    const goa = e.text.indexOf("goa trip");
    const flat = e.text.indexOf("flat");
    expect(flat).toBeGreaterThanOrEqual(0);
    expect(flat).toBeLessThan(goa);
    expect(e.text.indexOf('"first"')).toBeLessThan(e.text.indexOf('"later"'));
    for (const body of [e.text, e.html]) {
      expect(body).toContain(`${APP_URL}/g/${G1}`);
      expect(body).toContain(`${APP_URL}/g/${G2}`);
      expect(body).toContain(`${APP_URL}/me`);
    }
    expect(e.text).toContain(`unsubscribe: ${UNSUB}`);
    expect(e.html).toContain(`href="${escapeHtml(UNSUB)}"`);
    expect(e.headers).toEqual({ "List-Unsubscribe": `<${UNSUB}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
  });

  it("shows the group's newest name", () => {
    const e = renderDigest({ email: "bo@x.test" }, [expense({ group: "goa" }, 1), expense({ group: "goa 2026" }, 2)], UNSUB);
    expect(e.subject).toBe("split: 2 updates in goa 2026");
    expect(e.text.startsWith("goa 2026\n")).toBe(true);
  });

  it("caps a long digest with a count of the rest", () => {
    const many = Array.from({ length: 45 }, (_, i) => expense({ description: `e${i}` }, i, i % 2 ? G1 : G2));
    const e = renderDigest({ email: "bo@x.test" }, many, UNSUB);
    expect(e.text.match(/ added "/g)).toHaveLength(30);
    expect(e.text).toContain("and 15 more");
    expect(e.html).toContain("and 15 more");
  });

  it("escapes everything people typed in the HTML, and keeps the text as typed", () => {
    const evil = `<script>alert("x")</script> & 'q'`;
    const e = renderDigest({ email: "bo@x.test" }, [expense({ description: evil, actor: "<b>asha</b>", group: `"><img src=x>` })], UNSUB);
    expect(e.html).not.toMatch(/<script|<img|<b>asha/);
    expect(e.html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;q&#39;");
    expect(e.html).toContain("&quot;&gt;&lt;img src=x&gt;");
    expect(e.text).toContain(evil);
  });

  it("escapeHtml leaves no markup-significant character, for any input", () => {
    fc.assert(
      fc.property(fc.string(), (s) => {
        const out = escapeHtml(s);
        expect(out).not.toMatch(/[<>"']/);
        expect(out.replace(/&(amp|lt|gt|quot|#39);/g, "")).not.toContain("&");
      }),
    );
  });

  it("the invite names who sent it, links to split, and is escaped", () => {
    const e = renderInvite("new@x.test", { name: "<i>shubh</i>", email: "shubh@funlabs.systems" });
    expect(e.subject).toBe("split: <i>shubh</i> invited you");
    expect(e.text).toContain("<i>shubh</i> (shubh@funlabs.systems) invited you");
    expect(e.text).toContain(APP_URL);
    expect(e.html).toContain("&lt;i&gt;shubh&lt;/i&gt;");
    expect(e.html).not.toContain("<i>");
  });
});

describe("queued rows", () => {
  const row = (kind: string, payload: unknown) => ({ kind, group_id: G1, created_at: 7, payload: typeof payload === "string" ? payload : JSON.stringify(payload) });

  it("parses well-formed payloads", () => {
    expect(parseItem(row("member.add", { actor: "asha", group: "goa" }))).toEqual({ kind: "member.add", group_id: G1, created_at: 7, p: { actor: "asha", group: "goa" } });
    const it = expense();
    expect(parseItem(row("expense.create", it.p))).toEqual({ ...it, created_at: 7 });
    expect(parseItem(row("settlement.create", settlement().p))?.kind).toBe("settlement.create");
  });

  it("refuses anything malformed", () => {
    const p = expense().p;
    for (const bad of [
      row("member.add", "{nope"),
      row("member.add", null),
      row("member.add", { actor: 1, group: "g" }),
      row("other.kind", p),
      row("expense.create", { ...p, amount: "900" }),
      row("expense.create", { ...p, owed: 1.5 }),
      row("expense.create", { ...p, orig_amount: "5" }),
      row("expense.create", { ...p, currency: undefined }),
    ]) {
      expect(parseItem(bad), bad.payload).toBeNull();
    }
  });
});

describe("signed unsubscribe links", () => {
  const secret = "test-secret";

  it("verifies its own signature, for that user and that secret only", async () => {
    const u = uuidv7();
    const sig = await signUnsubscribe(secret, u);
    expect(sig).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await signUnsubscribe(secret, u)).toBe(sig);
    expect(await verifyUnsubscribe(secret, u, sig)).toBe(true);
    expect(await verifyUnsubscribe(secret, uuidv7(), sig)).toBe(false);
    expect(await verifyUnsubscribe("other-secret", u, sig)).toBe(false);
    expect(await verifyUnsubscribe("", u, sig)).toBe(false);
    expect(await verifyUnsubscribe(undefined, u, sig)).toBe(false);
  });

  it("is HMAC-SHA256 over the user id, keyed with a domain-separated secret (a known answer)", async () => {
    // createHmac("sha256", "split-unsub-v1:test-secret").update(u).digest("base64url"), from Node.
    const u = "00000000-0000-7000-8000-000000000042";
    expect(await signUnsubscribe(secret, u)).toBe("5MbLbu7cMqjgPSX953uCkgc8jOfd_jb3gyESjykH4GA");
  });

  it("refuses tampered, truncated and garbage signatures", async () => {
    const u = uuidv7();
    const sig = await signUnsubscribe(secret, u);
    const flipped = (sig[0] === "A" ? "B" : "A") + sig.slice(1);
    for (const bad of [flipped, sig.slice(0, 42), `${sig}A`, "", "!".repeat(43), `${sig.slice(0, 42)}=`]) {
      expect(await verifyUnsubscribe(secret, u, bad), bad).toBe(false);
    }
  });

  it("won't sign without a secret", async () => {
    await expect(signUnsubscribe("", uuidv7())).rejects.toThrow();
  });

  it("builds the link on split's own domain", async () => {
    const u = uuidv7();
    const url = new URL(await unsubscribeUrl(secret, u));
    expect(url.origin + url.pathname).toBe(`${APP_URL}/unsubscribe`);
    expect(url.searchParams.get("u")).toBe(u);
    expect(await verifyUnsubscribe(secret, u, url.searchParams.get("sig")!)).toBe(true);
  });

  it("the confirm page posts the link's values back, escaped", () => {
    const html = unsubscribePage("confirm", `a"><script>`, "s'g");
    expect(html).toContain('<form method="post" action="/unsubscribe">');
    expect(html).toContain('value="a&quot;&gt;&lt;script&gt;"');
    expect(html).toContain('value="s&#39;g"');
    expect(html).toContain('name="robots" content="noindex"');
  });
});
