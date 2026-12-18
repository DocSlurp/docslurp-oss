import { describe, expect, it } from "vitest";
import { publicApiErrorEnvelope, publicValidationIssue } from "../api-error.js";
import { updateOrganizationSchema } from "../organization-management.js";
import { createOrganizationSchema } from "../project.js";
import { isProjectUuid, parseProjectInput, projectSlugProblem, slugifyProjectName } from "../project-slug.js";

describe("project slugs", () => {
  it("slugifies names into URL-safe words and enforces max length", () => {
    expect(slugifyProjectName("  Légal Contracts — 2026! ")).toBe("legal-contracts-2026");
    expect(slugifyProjectName("Le\u0301gal \ufb01les \uff21\uff11")).toBe("legal-files-a1");
    expect(slugifyProjectName("--Ünïcödé   Ñame__2026--")).toBe("unicode-name-2026");
    expect(slugifyProjectName("a".repeat(70) + " b")).toHaveLength(63);
    expect(slugifyProjectName(`${"a".repeat(62)} b`)).toBe("a".repeat(62));
  });

  it("rejects reserved, UUID-shaped and malformed slugs", () => {
    expect(projectSlugProblem("amber-falcon-ridge")).toBeNull();
    for (const slug of ["default", "board", "invites", "Amber-Falcon", "a--b", "ab"]) {
      expect(projectSlugProblem(slug)).not.toBeNull();
    }
    const uuid = "4f9b2c1e-1d2a-4c3b-8e7f-0a1b2c3d4e5f";
    expect(isProjectUuid(uuid)).toBe(true);
    expect(projectSlugProblem(uuid)).not.toBeNull();
  });
});

describe("parseProjectInput", () => {
  const uuid = "4f9b2c1e-1d2a-4c3b-8e7f-0a1b2c3d4e5f";

  it("treats omitted, blank and the default alias as the default project", () => {
    for (const value of [undefined, null, "", "   ", "default", " Default "]) {
      expect(parseProjectInput(value)).toEqual({ kind: "default" });
    }
  });

  it("recognizes project UUIDs", () => {
    expect(parseProjectInput(` ${uuid.toUpperCase()} `)).toEqual({ kind: "id", id: uuid });
  });

  it("matches names and slugs by their slug", () => {
    expect(parseProjectInput("legal-contracts")).toEqual({ kind: "slug", slug: "legal-contracts", name: "legal-contracts" });
    expect(parseProjectInput("Legal Contracts")).toEqual({ kind: "slug", slug: "legal-contracts", name: "Legal Contracts" });
    expect(parseProjectInput("  Légal—Contracts!! ")).toEqual({ kind: "slug", slug: "legal-contracts", name: "Légal—Contracts!!" });
  });

  it("rejects input with nothing left after slugifying", () => {
    expect(parseProjectInput("!!!")).toMatchObject({ kind: "invalid", input: "!!!" });
    expect(parseProjectInput("——")).toMatchObject({ kind: "invalid" });
  });

  it("project_not_found envelope names the slug it looked for and drops unsafe slug details", () => {
    const named = publicApiErrorEnvelope({ error: { code: "project_not_found", message: "x", details: { projectSlug: "legal-contracts" } } }, 404);
    expect(named?.error.message).toContain('"legal-contracts"');
    expect(named?.error.details).toEqual({ projectSlug: "legal-contracts" });
    const unsafe = publicApiErrorEnvelope({ error: { code: "project_not_found", message: "x", details: { projectSlug: "<script>" } } }, 404);
    expect(unsafe?.error.details).toBeUndefined();
    expect(unsafe?.error.message).not.toContain("<script>");
  });
});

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
