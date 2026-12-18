import { describe, expect, it } from "vitest";

import { BETTER_AUTH_CLIENT_IP_HEADER, resolveBetterAuthBaseUrl, createBetterAuthSecurityOptions, sensitiveAccessWindowSeconds } from "../auth-security.js";

describe("email authentication policy", () => {
  it("uses the provider's verified email without requiring another local confirmation", () => {
    expect(createBetterAuthSecurityOptions({}).account.accountLinking).toEqual({
      enabled: true, disableImplicitLinking: false, allowDifferentEmails: false,
      requireLocalEmailVerified: false, trustedProviders: [],
    });
  });
  it.each([{}, { RESEND_API_KEY: "key" }, { EMAIL_FROM: "DocSlurp <auth@example.com>" }, { RESEND_API_KEY: " ", EMAIL_FROM: "sender@example.com" }])("disables registration without a complete sender configuration", env => {
    expect(createBetterAuthSecurityOptions(env).emailAndPassword).toEqual({ enabled: true, disableSignUp: true, requireEmailVerification: true });
  });
  it("requires verification when a sender is configured", () => {
    expect(createBetterAuthSecurityOptions({ RESEND_API_KEY: "key", EMAIL_FROM: "DocSlurp <auth@example.com>" }).emailAndPassword).toEqual({ enabled: true, disableSignUp: false, requireEmailVerification: true });
  });
});

describe("auth cookie names", () => {
  it("uses the __Host- prefix with Secure on an HTTPS origin, so a sibling host cannot plant the cookie", () => {
    const { advanced } = createBetterAuthSecurityOptions({ NODE_ENV: "production", BETTER_AUTH_URL: "https://app.example.com" });
    expect(advanced.cookiePrefix).toBe("__Host-better-auth");
    // Better Auth's secure mode would prepend `__Secure-`, giving `__Secure-__Host-…`, which no browser treats as host-only.
    expect(advanced.useSecureCookies).toBe(false);
    expect(advanced.defaultCookieAttributes).toEqual({ httpOnly: true, sameSite: "lax", secure: true });
    expect(advanced).not.toHaveProperty("crossSubDomainCookies");
  });

  it("keeps the plain name on HTTP, where a browser would refuse a __Host- cookie", () => {
    const { advanced } = createBetterAuthSecurityOptions({ BETTER_AUTH_URL: "http://localhost:4321" });
    expect(advanced.cookiePrefix).toBe("better-auth");
    expect(advanced.defaultCookieAttributes.secure).toBe(false);
  });
});

describe("session revocation", () => {
  it("checks the session row on every request instead of trusting a cached session cookie", () => {
    expect(createBetterAuthSecurityOptions({}).session.cookieCache).toEqual({ enabled: false });
  });

  it("keeps active users signed in for 30 idle days while requiring a fresh session for sensitive changes", () => {
    expect(createBetterAuthSecurityOptions({}).session).toMatchObject({
      expiresIn: 60 * 60 * 24 * 30,
      updateAge: 60 * 60 * 24,
      freshAge: 60 * 60
    });
  });
});

describe("resolveBetterAuthBaseUrl", () => {
  it("prefers the explicit Better Auth URL", () => {
    expect(resolveBetterAuthBaseUrl({
      APP_URL: "https://app.example.com",
      BETTER_AUTH_URL: "https://auth.example.com",
    })).toBe("https://auth.example.com");
  });

  it("rejects localhost callback origins in production", () => {
    expect(() => resolveBetterAuthBaseUrl({
      NODE_ENV: "production",
      APP_URL: "http://localhost:4321",
    })).toThrow();
  });

  it("allows a plain loopback origin in production only with the explicit self-host opt-in", () => {
    const env = { NODE_ENV: "production", APP_URL: "http://localhost:8787" };
    expect(() => resolveBetterAuthBaseUrl(env)).toThrow();
    expect(resolveBetterAuthBaseUrl({ ...env, DOCSLURP_ALLOW_INSECURE_LOCAL_AUTH_ORIGIN: "true" })).toBe("http://localhost:8787");
    expect(() => resolveBetterAuthBaseUrl({ NODE_ENV: "production", APP_URL: "http://example.com", DOCSLURP_ALLOW_INSECURE_LOCAL_AUTH_ORIGIN: "true" })).toThrow();
  });

  it("accepts a public HTTPS app origin in production", () => {
    expect(resolveBetterAuthBaseUrl({
      NODE_ENV: "production",
      APP_URL: "https://docslurp.io",
    })).toBe("https://docslurp.io");
  });
});

describe("auth rate limits", () => {
  it("keys on the app-set client IP header only and stores counters in the database", () => {
    const options = createBetterAuthSecurityOptions({ NODE_ENV: "production", APP_URL: "https://docslurp.io" });
    expect(options.advanced.ipAddress.ipAddressHeaders).toEqual([BETTER_AUTH_CLIENT_IP_HEADER]);
    expect(options.rateLimit).toMatchObject({ enabled: true, storage: "database" });
  });
});

describe("sensitive account verification window", () => {
  it("defaults to ten minutes and reuses the bounded MFA reauth setting", () => {
    expect(sensitiveAccessWindowSeconds({})).toBe(600);
    expect(sensitiveAccessWindowSeconds({ MFA_REAUTH_MAX_AGE_SECONDS: "60" })).toBe(60);
    expect(sensitiveAccessWindowSeconds({ MFA_REAUTH_MAX_AGE_SECONDS: "3600" })).toBe(3600);
    for (const value of ["0", "59", "3601", "Infinity", "secret", "60.5"]) {
      expect(() => sensitiveAccessWindowSeconds({ MFA_REAUTH_MAX_AGE_SECONDS: value })).toThrow();
    }
  });
});
