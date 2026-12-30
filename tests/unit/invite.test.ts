import { describe, expect, it } from "vitest";
import { formatInvite, normalizeInvite } from "../../shared/invite";

describe("normalizeInvite", () => {
  it("accepts the code in any case, with or without the dash, with lookalike letters", () => {
    for (const v of ["ABCDE-FGHJK", "abcde-fghjk", "abcdefghjk", " abcde fghjk "]) expect(normalizeInvite(v)).toBe("ABCDEFGHJK");
    expect(normalizeInvite("O0IL1-ABCDE")).toBe("00111ABCDE");
  });

  it("accepts a pasted invite link", () => {
    for (const v of [
      "https://split.funlabs.systems/join/ABCDE-FGHJK",
      "http://localhost:5173/join/abcdefghjk",
      "split.funlabs.systems/join/ABCDE-FGHJK/",
      "https://split.funlabs.systems/join/ABCDE-FGHJK?utm=x#y",
      "join \"goa\" on split. https://split.funlabs.systems/join/ABCDE-FGHJK",
    ])
      expect(normalizeInvite(v), v).toBe("ABCDEFGHJK");
  });

  it("rejects what isn't a code", () => {
    for (const v of ["", "ABCDE", "ABCDE-FGHJKX", "https://split.funlabs.systems/", "https://split.funlabs.systems/g/ABCDE-FGHJK", "UUUUU-UUUUU"]) expect(normalizeInvite(v), v).toBeNull();
  });

  it("formats as XXXXX-XXXXX", () => {
    expect(formatInvite("ABCDEFGHJK")).toBe("ABCDE-FGHJK");
  });
});
