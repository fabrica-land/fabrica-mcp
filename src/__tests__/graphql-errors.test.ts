import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { FabricaApiError, getParcelIndex, getToken } from "../clients/graphql.js";
import { poolLendingLiquidity, tokenDetail } from "./fixtures.js";
import { getProperty, getPropertyMap } from "../tools/properties.js";

/** Answer the next fetch with a GraphQL response body under the given HTTP status. */
function stubApi(body: unknown, status = 200): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    })),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("getToken distinguishes a schema error from a missing token", () => {
  it("throws FabricaApiError carrying the API's message when the query is rejected", async () => {
    stubApi({ errors: [{ message: 'Cannot query field "someField" on type "TokenModel".' }] }, 400);
    await expect(getToken({ tokenId: "1" })).rejects.toThrowError(FabricaApiError);
    stubApi({ errors: [{ message: 'Cannot query field "someField" on type "TokenModel".' }] }, 400);
    await expect(getToken({ tokenId: "1" })).rejects.toThrowError(
      'Fabrica API rejected the query: Cannot query field "someField" on type "TokenModel".',
    );
  });
  it("returns null — without throwing — when the token genuinely does not exist", async () => {
    stubApi({ data: { token: null } });
    await expect(getToken({ tokenId: "1" })).resolves.toBeNull();
  });
});

describe("getProperty reports the two cases differently", () => {
  it("surfaces the schema error instead of claiming the property is missing", async () => {
    stubApi({ errors: [{ message: 'Cannot query field "someField" on type "TokenModel".' }] }, 400);
    const result = await getProperty({ tokenId: "9497396897386364623" });
    expect(result).toEqual({
      error: 'Failed to get property: Fabrica API rejected the query: Cannot query field "someField" on type "TokenModel".',
    });
  });
  it("still says not-found when the token genuinely does not exist", async () => {
    stubApi({ data: { token: null } });
    const result = await getProperty({ tokenId: "9497396897386364623" });
    expect(result).toEqual({ error: "No property found with token ID 9497396897386364623" });
  });
});

describe("getPropertyMap degrades on a county-outline failure instead of swallowing it", () => {
  it("still returns the property feature and reports the county failure as a warning", async () => {
    const token = {
      tokenId: "1",
      name: "Test Property",
      acres: "0.5",
      district: "Los Angeles County",
      geoJson: { type: "Polygon", coordinates: [[[0, 0], [0, 1], [1, 1], [0, 0]]] },
      coordinates: { lat: 1, lon: 2 },
      definition: { offchainRegistrar: { propertyId: "06037-018-007" } },
    };
    let call = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      call += 1;
      // First request is GetToken, second is GetCountyBounds — only the latter fails.
      const body = call === 1
        ? { data: { token } }
        : { errors: [{ message: 'Cannot query field "geoJson" on type "CountyBoundsModel".' }] };
      return new Response(JSON.stringify(body), {
        status: call === 1 ? 200 : 400,
        headers: { "content-type": "application/json" },
      });
    }));
    const result = await getPropertyMap({ tokenId: "1", includeCountyBounds: true }) as Record<string, unknown>;
    expect(result.type).toBe("FeatureCollection");
    expect((result.features as unknown[]).length).toBe(1);
    expect(result.warnings).toEqual([
      'County outline for FIPS 06037 unavailable: Fabrica API rejected the query: Cannot query field "geoJson" on type "CountyBoundsModel".',
    ]);
  });
});

describe("getParcelIndex", () => {
  it("leaves out spam and errored tokens, so find_us_parcel never matches one", async () => {
    stubApi({ data: { tokens: [
      { tokenId: "1", name: "SyntaxError: Unexpected token", regionCode: "TX", definition: { offchainRegistrar: { admin: "48231", propertyId: "123" } } },
      { tokenId: "2", name: "Hunt County 5 acres", regionCode: "TX", definition: { offchainRegistrar: { admin: "48231", propertyId: "123" } } },
    ] } });
    expect((await getParcelIndex()).map((token) => token.tokenId)).toEqual(["2"]);
  });
});


describe("property nullable-field GraphQL responses", () => {
  const unavailable = "Lending pool liquidity is temporarily unavailable.";
  const upstreamMessage = "upstream lending computation failed";
  const liquidityError = { message: upstreamMessage, path: ["token", "poolLendingLiquidity"] };
  const auth = () => ({ token: crypto.randomUUID(), subject: "test", clientId: "test", scopes: ["portfolio:read"], expiresAt: 4102444800 });
  it("AC1 returns partial token with blank liquidity and a fixed field note", async () => {
    stubApi({ data: { token: tokenDetail() }, errors: [liquidityError] });
    const result = await getProperty({ tokenId: "12345" });
    expect(result).toMatchObject({ tokenId: "12345", name: "Test Ranch", lending: {
      lendingPoolLiquidity: null, lendingPoolLiquidityNote: unavailable,
    } });
    expect(JSON.stringify(result)).not.toContain(upstreamMessage);
    expect(JSON.stringify(result)).not.toContain('"maxPrincipal":"$0"');
  });
  it("returns the personalized partial token without exposing the API message", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    stubApi({ data: { token: tokenDetail({ isPremint: true }) }, errors: [liquidityError] });
    const result = await getProperty({ tokenId: "12345" }, auth());
    expect(result).toMatchObject({ tokenId: "12345", lending: {
      lendingPoolLiquidity: null, lendingPoolLiquidityNote: unavailable,
    }, viewer: { personalized: true } });
    expect(JSON.stringify(result)).not.toContain(upstreamMessage);
    expect(log).toHaveBeenCalledWith("Fabrica API lending pool liquidity failed:", [upstreamMessage]);
    expect(fetch).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });
  it("R1 preserves signed-in HTTP-200 not-found and follows the successor as viewer", async () => {
    const tokenReads: { tokenId: string; personalized: boolean }[] = [];
    const operation = z.object({ query: z.string(), variables: z.object({ tokenId: z.string() }) });
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (_input, init) => {
      if (!init?.body) return new Response(null, { status: 404 });
      const { query, variables } = operation.parse(JSON.parse(String(init.body)));
      if (query.includes("GetPremintSuccessor")) {
        return new Response(JSON.stringify({ data: { premintSuccessor: { tokenId: "222" } } }), {
          headers: { "content-type": "application/json" },
        });
      }
      tokenReads.push({ tokenId: variables.tokenId, personalized: new Headers(init.headers).has("Authorization") });
      const body = variables.tokenId === "111"
        ? { data: null, errors: [{ message: "No token or premint found for token with ID 111 on any network", path: ["token"] }] }
        : { data: { token: tokenDetail({ tokenId: "222" }) } };
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    }));
    const result = await getProperty({ tokenId: "111" }, auth());
    expect(result).toMatchObject({ tokenId: "222", lifecycle: { replacesTokenId: "111" }, viewer: { personalized: true } });
    expect(tokenReads).toEqual([{ tokenId: "111", personalized: true }, { tokenId: "222", personalized: true }]);
    expect(JSON.stringify(result)).not.toContain("could not be reached");
  });
  it("keeps other token readers strict on the same partial response", async () => {
    stubApi({ data: { token: tokenDetail() }, errors: [liquidityError] });
    await expect(getToken({ tokenId: "12345" })).rejects.toThrowError(FabricaApiError);
  });
  it("rejects an error when the liquidity field is not null", async () => {
    stubApi({ data: { token: tokenDetail({ poolLendingLiquidity: poolLendingLiquidity() }) }, errors: [liquidityError] });
    expect(await getProperty({ tokenId: "12345" })).toHaveProperty("error");
  });
  it.each([200, 503])("AC2 errors without data still fail at HTTP %s", async (status) => {
    stubApi({ errors: [liquidityError] }, status);
    expect(await getProperty({ tokenId: "12345" })).toEqual({
      error: `Failed to get property: Fabrica API rejected the query: ${upstreamMessage}`,
    });
  });
  it.each([false, true])("AC4 null without error stays blank, premint=%s", async (isPremint) => {
    stubApi({ data: { token: tokenDetail({ isPremint }) } });
    const result = await getProperty({ tokenId: "12345" });
    expect(result).toMatchObject({ tokenId: "12345", lending: { lendingPoolLiquidity: null } });
    expect(JSON.stringify(result)).not.toContain("lendingPoolLiquidityNote");
    expect(JSON.stringify(result)).not.toContain('"maxPrincipal":"$0"');
  });
  it.each([
    { message: upstreamMessage },
    { message: upstreamMessage, path: ["token", "name"] },
    { message: upstreamMessage, path: ["token", "poolLendingLiquidity", "maxPrincipalScaled"] },
  ])("rejects errors outside the approved nullable field: %j", async (error) => {
    stubApi({ data: { token: tokenDetail() }, errors: [liquidityError, error] });
    expect(await getProperty({ tokenId: "12345" })).toHaveProperty("error");
  });
});
