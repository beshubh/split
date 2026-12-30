export interface Payment {
  from: string;
  to: string;
  amount: number;
}

/**
 * Greedy settlement: the largest debtor pays the largest creditor until everyone is square.
 * Ties go by member id. Each step clears at least one person, so at most n-1 payments.
 */
export function simplify(bal: Record<string, number>): Payment[] {
  const debt = new Map<string, number>();
  const credit = new Map<string, number>();
  for (const [id, v] of Object.entries(bal)) {
    if (v < 0) debt.set(id, -v);
    else if (v > 0) credit.set(id, v);
  }
  const pick = (m: Map<string, number>) => {
    let best: string | null = null;
    let bv = 0;
    for (const [id, v] of m) if (v > bv || (v === bv && best !== null && id < best)) [best, bv] = [id, v];
    return best;
  };
  const out: Payment[] = [];
  for (;;) {
    const d = pick(debt);
    const c = pick(credit);
    if (d === null || c === null) break;
    const dv = debt.get(d)!;
    const cv = credit.get(c)!;
    const amount = Math.min(dv, cv);
    out.push({ from: d, to: c, amount });
    if (dv === amount) debt.delete(d);
    else debt.set(d, dv - amount);
    if (cv === amount) credit.delete(c);
    else credit.set(c, cv - amount);
  }
  return out;
}
