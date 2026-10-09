import { describe, it, expect } from "vitest";
import { generateKeyPair, exportJWK, SignJWT, createLocalJWKSet } from "jose";
import { createJwtVerifier, AuthError } from "../../src/transport/auth.js";

const ISSUER = "https://auth.edufeed.org/realms/edufeed";

async function setup(audience: string | string[] = "mem-mcp") {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  jwk.kid = "test-key";
  jwk.alg = "RS256";
  const getKey = createLocalJWKSet({ keys: [jwk] });
  const verify = createJwtVerifier({ issuer: ISSUER, audience, jwksUri: "unused", getKey });
  const sign = (
    claims: Record<string, unknown>,
    opts: { aud?: string | string[]; iss?: string; expSec?: number } = {}
  ) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setIssuer(opts.iss ?? ISSUER)
      .setAudience(opts.aud ?? "mem-mcp")
      .setIssuedAt()
      .setExpirationTime(`${opts.expSec ?? 3600}s`)
      .setSubject("user-123")
      .sign(privateKey);
  return { verify, sign };
}

describe("createJwtVerifier", () => {
  it("accepts a valid token and parses sub + scopes", async () => {
    const { verify, sign } = await setup();
    const ctx = await verify(await sign({ scope: "mcp:read mcp:extract" }));
    expect(ctx.sub).toBe("user-123");
    expect(ctx.scopes).toEqual(["mcp:read", "mcp:extract"]);
  });

  it("rejects a token with the wrong audience (401)", async () => {
    const { verify, sign } = await setup();
    await expect(verify(await sign({ scope: "mcp:read" }, { aud: "other" }))).rejects.toMatchObject({
      status: 401,
    });
  });

  it("rejects a token with the wrong issuer (401)", async () => {
    const { verify, sign } = await setup();
    await expect(
      verify(await sign({ scope: "mcp:read" }, { iss: "https://evil.example" }))
    ).rejects.toMatchObject({ status: 401 });
  });

  it("rejects an expired token (401)", async () => {
    const { verify, sign } = await setup();
    await expect(verify(await sign({ scope: "mcp:read" }, { expSec: -10 }))).rejects.toBeInstanceOf(
      AuthError
    );
  });

  it("treats a missing scope claim as no scopes", async () => {
    const { verify, sign } = await setup();
    const ctx = await verify(await sign({}));
    expect(ctx.scopes).toEqual([]);
  });

  describe("with an audience list (mem-mcp, amb-mcp)", () => {
    it("accepts aud = amb-mcp (the audience Keycloak's mapper issues today)", async () => {
      const { verify, sign } = await setup(["mem-mcp", "amb-mcp"]);
      await expect(verify(await sign({}, { aud: "amb-mcp" }))).resolves.toMatchObject({ sub: "user-123" });
    });

    it("accepts an aud array containing one configured audience", async () => {
      const { verify, sign } = await setup(["mem-mcp", "amb-mcp"]);
      await expect(verify(await sign({}, { aud: ["account", "amb-mcp"] }))).resolves.toMatchObject({
        sub: "user-123",
      });
    });

    it("rejects an aud matching none of them (401)", async () => {
      const { verify, sign } = await setup(["mem-mcp", "amb-mcp"]);
      await expect(verify(await sign({}, { aud: ["account", "other"] }))).rejects.toMatchObject({
        status: 401,
      });
    });
  });
});
