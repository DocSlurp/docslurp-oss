import { describe, expect, it } from "vitest";
import { updateOrganizationSchema } from "../organization-management.js";
import { createOrganizationSchema } from "../project.js";

describe("organization slug validation", () => {
  it.each([
    "1312a152-4c48-477b-ba02-69ef6f8f640d",
    " 1312a152-4c48-477b-ba02-69ef6f8f640d ",
    "00000000-0000-0000-0000-000000000000",
    "ffffffff-ffff-ffff-ffff-ffffffffffff",
  ])("reserves ID-shaped slugs on create and update (%j)", slug => {
    expect(createOrganizationSchema.safeParse({ name: "Team", slug }).success).toBe(false);
    expect(updateOrganizationSchema.safeParse({ slug }).success).toBe(false);
  });

  it("preserves ordinary slugs and allows clearing a slug", () => {
    expect(createOrganizationSchema.parse({ name: "Team", slug: " team-01 " }).slug).toBe("team-01");
    expect(updateOrganizationSchema.parse({ slug: " team-01 " }).slug).toBe("team-01");
    expect(updateOrganizationSchema.parse({ slug: null }).slug).toBeNull();
  });
});
