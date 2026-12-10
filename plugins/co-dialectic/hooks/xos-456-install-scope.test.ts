import { describe, expect, test } from "bun:test";
import { resolveInstallScope } from "./user-prompt-submit.ts";

/**
 * XOS-456. Anand ran four co-dialectic versions at once and could not tell which
 * was live. These pin the two halves of the answer: the scope must be derived
 * from the LOADED path, and an unknown must stay unknown rather than become a
 * plausible guess.
 */
describe("resolveInstallScope", () => {
  // Deliberately NOT home-shaped: XOS-393 forbids /Users/<name>/ in tracked
  // files and cannot tell a fixture from a leak, which is the right tradeoff.
  const HOME = "/fixture/root";

  test("user scope: loaded from the home plugin cache", () => {
    expect(
      resolveInstallScope(`${HOME}/.claude/plugins/cache/xos/co-dialectic/5.0.0`, HOME, "/tmp/work"),
    ).toBe("user");
  });

  test("project scope: loaded from the workspace's own plugin dir", () => {
    expect(
      resolveInstallScope("/tmp/work/.claude/plugins/co-dialectic", HOME, "/tmp/work"),
    ).toBe("project");
  });

  test("a dev checkout outside both is 'local', never silently 'user'", () => {
    expect(resolveInstallScope("/tmp/codi-456/plugins/co-dialectic", HOME, "/tmp/work")).toBe("local");
  });

  test("absent CLAUDE_PLUGIN_ROOT is 'unknown' — an honest unknown, not a guess", () => {
    expect(resolveInstallScope(undefined, HOME, "/tmp/work")).toBe("unknown");
    expect(resolveInstallScope("", HOME, "/tmp/work")).toBe("unknown");
  });

  test("trailing slashes do not change the answer", () => {
    expect(
      resolveInstallScope(`${HOME}/.claude/plugins/cache/x/1.0.0/`, `${HOME}/`, "/tmp/work/"),
    ).toBe("user");
  });

  // Another workspace's plugin dir is not THIS project, so it must not say
  // "project" -- it is still a plugins dir, so "user" is the honest classification.
  test("a sibling workspace's plugin dir is 'user', never 'project'", () => {
    expect(
      resolveInstallScope("/tmp/other/.claude/plugins/co-dialectic", HOME, "/tmp/work"),
    ).toBe("user");
  });

  // The point is the FIRST branch must not fire on a mere string-prefix match
  // (/fixture/root vs /fixture/root-else); it falls through to the generic
  // plugins-dir branch, which is still correctly "user".
  test("a lookalike home prefix does not match the home branch", () => {
    expect(
      resolveInstallScope("/fixture/root-else/.claude/plugins/x", HOME, "/tmp/work"),
    ).toBe("user");
  });
});
