import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function configured(network: string, endpoint?: string) {
  vi.resetModules();
  vi.stubEnv("FABRICA_NETWORK", network);
  vi.stubEnv("FABRICA_API_URL", endpoint);
  return import("../config.js");
}

describe("anonymous API network selection", () => {
  it.each([
    ["ethereum", "https://api.fabrica.land/graphql"],
    ["sepolia", "https://api-test.fabrica.land/graphql"],
  ])("selects the %s API without an override", async (network, endpoint) => {
    expect(await configured(network)).toHaveProperty("API_URL", endpoint);
  });

  it.each([
    ["ethereum", "https://api.fabrica.land/graphql"],
    ["sepolia", "https://api-test.fabrica.land/graphql"],
  ])("accepts an explicit matching %s endpoint", async (network, endpoint) => {
    expect(await configured(network, endpoint)).toHaveProperty("API_URL", endpoint);
  });

  it.each([
    ["ethereum", "https://api-test.fabrica.land/graphql"],
    ["sepolia", "https://api.fabrica.land/graphql"],
  ])("refuses an endpoint from the other network on %s", async (network, endpoint) => {
    await expect(configured(network, endpoint)).rejects.toThrow(/FABRICA_API_URL.*FABRICA_NETWORK/);
  });

  it.each(["not a URL", "https://example.invalid/graphql", "https://api-test.fabrica.land/wrong"])(
    "refuses an invalid endpoint without echoing it", async endpoint => {
      await expect(configured("sepolia", endpoint)).rejects.toThrow("FABRICA_API_URL must match FABRICA_NETWORK");
    },
  );

  it("allows a local mock API", async () => {
    const endpoint = "http://127.0.0.1:4242/graphql";
    expect(await configured("ethereum", endpoint)).toHaveProperty("API_URL", endpoint);
  });
});

describe("staging-shaped anonymous reads", () => {
  it.each([
    [14342, "110501.00"],
    [11142, null],
    [64242, "230842.67"],
    [3242, "1000.00"],
  ])("keeps raw score %i from the staging API", async (score, estimatedValue) => {
    await configured("sepolia");
    const request = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: { token: { score, estimatedValue } } }), {
      headers: { "content-type": "application/json" },
    }));
    vi.stubGlobal("fetch", request);
    const { getSignContext } = await import("../clients/graphql.js");
    const result = await getSignContext({ tokenId: "77" });
    expect(result.score).toBe(score);
    expect(result.estimatedValue).toBe(estimatedValue);
    expect(String(request.mock.calls[0]?.[0])).toBe("https://api-test.fabrica.land/graphql");
  });
});
