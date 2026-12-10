import { describe, expect, test } from "bun:test";
import { parseRenderedHeader } from "./status-liveness-check.ts";

/**
 * XOS-456. The icon/name split must happen on a grapheme cluster. Every case
 * below with a VS16 was BROKEN in production: the base char became the icon and
 * the orphaned U+FE0F stayed glued to the front of the name.
 */
describe("persona lead splits on a grapheme, not a code point", () => {
  const cases: Array<[string, string, string]> = [
    // [header lead, expected icon, expected name]
    ["🏗️ Architecture (Dean)", "🏗️", "Architecture (Dean)"],   // U+1F3D7 + VS16 — the live bug
    ["✍️ Writing (Orwell)", "✍️", "Writing (Orwell)"],          // U+270D  + VS16
    ["⚖️ Legal (Ginsburg)", "⚖️", "Legal (Ginsburg)"],          // U+2696  + VS16
    ["📦 Product (Doshi)", "📦", "Product (Doshi)"],             // single code point
    ["🎯 Positioning (Jobs)", "🎯", "Positioning (Jobs)"],
    ["⚡ Productivity (Ferriss)", "⚡", "Productivity (Ferriss)"],
    ["🔥 Mindset (Storey)", "🔥", "Mindset (Storey)"],
  ];

  for (const [lead, icon, name] of cases) {
    test(`${lead} -> icon=${icon}`, () => {
      const h = parseRenderedHeader(`${lead} · 90% · Cal: 95%`);
      expect(h?.personaIcon).toBe(icon);
      expect(h?.persona).toBe(name);
    });
  }

  test("no orphaned variation selector ever reaches the persona name", () => {
    for (const [lead] of cases) {
      const h = parseRenderedHeader(`${lead} · 90% · Cal: 95%`);
      expect(h?.persona ?? "").not.toContain("️");
    }
  });

  test("a ZWJ sequence stays one icon", () => {
    const h = parseRenderedHeader("👨‍💻 Engineering · 90% · Cal: 95%");
    expect(h?.personaIcon).toBe("👨‍💻");
    expect(h?.persona).toBe("Engineering");
  });
});
