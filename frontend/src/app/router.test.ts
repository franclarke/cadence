import { describe, expect, it } from "vitest";

import { matchRoute } from "./router";

const DEFAULT = "ab".repeat(32);

describe("matchRoute", () => {
  it("opens the default batch at the root", () => {
    expect(matchRoute("/", DEFAULT)).toEqual({ name: "batch", batchId: DEFAULT, isDefault: true });
  });

  it("lowercases a batch id from the path", () => {
    expect(matchRoute(`/batch/${"CD".repeat(32)}/`, DEFAULT)).toEqual({ name: "batch", batchId: "cd".repeat(32), isDefault: false });
  });

  it.each(["create", "manage", "audit", "pricing"])("matches /%s, with or without a trailing slash", (name) => {
    expect(matchRoute(`/${name}`, DEFAULT)).toEqual({ name });
    expect(matchRoute(`/${name}/`, DEFAULT)).toEqual({ name });
  });

  it("falls back to not-found", () => {
    expect(matchRoute("/pricing/extra", DEFAULT)).toEqual({ name: "not-found" });
  });
});
