import { describe, expect, it } from "vitest";
import { publicValidationIssue } from "../api-error.js";
import { updateOrganizationSchema } from "../organization-management.js";
import { createOrganizationSchema } from "../project.js";

describe("organization slug validation", () => {
  it.each([
    "1312a152-4c48-477b-ba02-69ef6f8f640d",
    " 1312a152-4c48-477b-ba02-69ef6f8f640d ",
    "00000000-0000-0000-0000-000000000000",
    "ffffffff-ffff-ffff-ffff-ffffffffffff",
  ])("reserves ID-shaped slugs on create and update (%j)", slug => {
    for (const result of [createOrganizationSchema.safeParse({ name: "Team", slug }), updateOrganizationSchema.safeParse({ slug })]) {
      expect(result.success).toBe(false);
      const issue = result.error?.issues.find(issue => issue.code === "custom");
      const publicIssue = publicValidationIssue(issue);
      expect(publicIssue).toMatchObject({ path: "slug", code: "reserved_slug" });
      expect(publicValidationIssue(publicIssue)).toEqual(publicIssue);
    }
  });

  it("preserves ordinary slugs and allows clearing a slug", () => {
    expect(createOrganizationSchema.parse({ name: "Team", slug: " team-01 " }).slug).toBe("team-01");
    expect(updateOrganizationSchema.parse({ slug: " team-01 " }).slug).toBe("team-01");
    expect(updateOrganizationSchema.parse({ slug: null }).slug).toBeNull();
  });
});
