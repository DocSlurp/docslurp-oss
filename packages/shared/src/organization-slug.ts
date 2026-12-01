import { z } from "zod";
import { isUuidShaped } from "./uuid-shape.js";

export const RESERVED_ORGANIZATION_SLUG = "reserved_slug";
export const RESERVED_ORGANIZATION_SLUG_MESSAGE = "Organization slugs cannot look like organization IDs.";

export const organizationSlugSchema = z.string().trim().min(2).max(120)
  .regex(/^[a-z0-9-]+$/)
  .refine(value => !isUuidShaped(value), {
    message: RESERVED_ORGANIZATION_SLUG_MESSAGE,
    params: { reason: RESERVED_ORGANIZATION_SLUG },
  });
