import { z } from "zod";

// Reserve the whole UUID shape, including values with nonstandard version or variant bits.
const organizationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isOrganizationIdShaped(value: string): boolean {
  return organizationIdPattern.test(value);
}

export const organizationSlugSchema = z.string().trim().min(2).max(120)
  .regex(/^[a-z0-9-]+$/)
  .refine(value => !isOrganizationIdShaped(value), "Organization slugs cannot look like organization IDs");
