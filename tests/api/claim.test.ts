import { expect, it } from "vitest";
import { balances } from "../../shared/balances";
import { addExpense, addName, expenseBody, joinGroup, newGroup, syncAll, user } from "./helpers";

it("a claimed name keeps its earlier expenses and balance", async () => {
  const asha = await user("asha");
  const g = await newGroup(asha);
  const rahulName = await addName(asha, g.id, "Rahul");
  await addExpense(asha, g.id, expenseBody(g.my_member_id, [g.my_member_id, rahulName], 1200));
  await addExpense(asha, g.id, expenseBody(rahulName, [g.my_member_id, rahulName], 300));
  const before = balances((await syncAll(asha)).groups[0]!.expenses);
  expect(before[rahulName]).toBe(-600 + 150);

  const rahul = await user("rahul");
  const mid = await joinGroup(rahul, g, rahulName);
  expect(mid).toBe(rahulName);

  const s = await syncAll(rahul);
  const d = s.groups[0]!;
  expect(d.group.my_member_id).toBe(rahulName);
  expect(d.members.find((m) => m.id === rahulName)!.user_id).toBe(rahul.userId);
  expect(d.expenses.length).toBe(2);
  expect(balances(d.expenses)).toEqual(before);
});
