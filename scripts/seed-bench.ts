/**
 * Writes SQL that seeds one benchmark user, a session, a group with 4 members
 * and 200 expenses of 4 shares each. Local tooling only.
 *   bun scripts/seed-bench.ts <session-token> > /tmp/seed.sql
 */
import { createHash } from "node:crypto";
import { uuidv7 } from "../shared/id";

const token = process.argv[2];
if (!token) throw new Error("usage: seed-bench.ts <session-token>");
const hash = createHash("sha256").update(token).digest("hex");
const now = Date.now();
const q = (s: string) => `'${s.replace(/'/g, "''")}'`;

const userId = "00000000-0000-7000-8000-00000000b001";
const groupId = "00000000-0000-7000-8000-00000000b0a1";
const members = [1, 2, 3, 4].map((i) => `00000000-0000-7000-8000-00000000b0c${i}`);
const out: string[] = [];
out.push(`DELETE FROM expense_shares WHERE group_id = ${q(groupId)};`);
out.push(`DELETE FROM expenses WHERE group_id = ${q(groupId)};`);
out.push(`DELETE FROM activity WHERE group_id = ${q(groupId)};`);
out.push(`DELETE FROM members WHERE group_id = ${q(groupId)};`);
out.push(`DELETE FROM groups WHERE id = ${q(groupId)};`);
out.push(`DELETE FROM sessions WHERE user_id = ${q(userId)};`);
out.push(`DELETE FROM users WHERE id = ${q(userId)};`);
out.push(
  `INSERT INTO users (id, google_sub, email, name, upi_id, created_at) VALUES (${q(userId)}, 'bench-sub', 'bench@example.invalid', 'bench', 'bench@upi', ${now});`,
);
out.push(
  `INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (${q(hash)}, ${q(userId)}, ${now}, ${now + 7 * 864e5});`,
);
out.push(
  `INSERT INTO groups (id, name, currency, invite_code, version, created_by, created_at) VALUES (${q(groupId)}, 'bench trip', 'INR', 'BENCH-0001', 201, ${q(userId)}, ${now});`,
);
members.forEach((m, i) =>
  out.push(
    `INSERT INTO members (id, group_id, user_id, name, created_at) VALUES (${q(m)}, ${q(groupId)}, ${i === 0 ? q(userId) : "NULL"}, ${q(["bench", "asha", "rahul", "meera"][i]!)}, ${now});`,
  ),
);
for (let i = 0; i < 200; i++) {
  const id = uuidv7(now - (200 - i) * 60000);
  const amount = 40000 + i * 137;
  const each = Math.floor(amount / 4);
  const owed = [amount - each * 3, each, each, each];
  const payer = members[i % 4]!;
  const day = `2026-12-${String(1 + (i % 28)).padStart(2, "0")}`;
  out.push(
    `INSERT INTO expenses (id, group_id, kind, description, category, amount, spent_on, split_mode, split_input, created_by, updated_by, created_at, updated_at, version) VALUES (${q(id)}, ${q(groupId)}, 'expense', ${q(`dinner number ${i}`)}, 'food', ${amount}, ${q(day)}, 'equal', '{}', ${q(payer)}, ${q(payer)}, ${now}, ${now}, ${i + 2});`,
  );
  members.forEach((m, j) =>
    out.push(
      `INSERT INTO expense_shares (expense_id, member_id, group_id, paid, owed) VALUES (${q(id)}, ${q(m)}, ${q(groupId)}, ${m === payer ? amount : 0}, ${owed[j]});`,
    ),
  );
}
console.log(out.join("\n"));
