import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../clients/graphql.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../clients/graphql.js")>(),
  getTokenValuation: vi.fn(),
  getToken: vi.fn(),
  getSignedValuations: vi.fn(),
}));

import { getSignedValuations, getTokenValuation, getToken } from "../clients/graphql.js";
import { formatUsdc6 } from "../labels.js";
import { getValuation } from "../tools/valuation.js";
import { getBorrowQuote } from "../tools/borrowing.js";
import { tokenDetailWithPoolOracle, oraclePool, poolLendingLiquidityWithOracle, valuationPricing, valuationToken } from "./fixtures.js";

const QUOTE_POOL_ADDRESS = "0x842Ffbf1AD5314503904626122376f71603A3Cf9";

function makePanel(price: string | null, signature: string | null = "0xsig", reason?: string) {
  return {
    networkName: "ethereum",
    asOf: "2026-12-06T00:00:00.000Z",
    valuations: [
      {
        source: "All Fabrica Properties",
        version: "1.0",
        signer: "0xC888",
        signature,
        quote: price === null ? null : { price, currency: "0xA0b8", timestamp: 1796560000, duration: 1200 },
        ...(reason ? { reason } : {}),
      },
    ],
  };
}

function makePool(price: string | null, signature: string | null = "0xsig") {
  return oraclePool({
    address: QUOTE_POOL_ADDRESS,
    pricing: "SignedQuote",
    oracleValuation: price === null ? null : {
      quote: { price, currency: "0xA0b8", timestamp: 1796560000, duration: 1200 },
      signature,
    },
    onchainPrice: null,
    oracleFeed: null,
    onchainValuation: null,
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected external request in fixture-only spec"); }));
});
afterEach(() => vi.unstubAllGlobals());

describe("loan quote availability and lower-of display", () => {
  it("(i) shows the Prycd quote when no stored AVM is present", async () => {
    vi.mocked(getTokenValuation).mockResolvedValue(valuationToken({
      tokenId: "101",
      estimatedValue: "100000.00",
      cardDisplayValuation: "100000.00",
      pricing: [valuationPricing({ source: "prycd", scope: "land", value: "100000.00", confidence: "80.000" })],
      poolLendingLiquidity: poolLendingLiquidityWithOracle({
        maxPrincipalScaled: "40000",
        maxPrincipalUsdc: "40000000000",
        pools: [makePool("80000000000")],
      }),
    }));
    vi.mocked(getSignedValuations).mockResolvedValue(makePanel("80000000000"));
    const result = await getValuation({ tokenId: "101" });
    expect(result).toMatchObject({
      signedValuations: { entries: [{ price: "$80,000.00", signed: true }] },
      oracle: { pools: [{ quotePrice: "$80,000.00", signed: true }] },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("(ii) shows the lower of stored AVM and Prycd when both are present", async () => {
    vi.mocked(getTokenValuation).mockResolvedValue(valuationToken({
      tokenId: "102",
      estimatedValue: "60000.00",
      cardDisplayValuation: "60000.00",
      pricing: [
        valuationPricing({ source: "fabrica-avm", scope: "land", value: "60000.00", confidence: "80.000" }),
        valuationPricing({ source: "prycd", scope: "land", value: "100000.00", confidence: "80.000" }),
      ],
      poolLendingLiquidity: poolLendingLiquidityWithOracle({
        maxPrincipalScaled: "24000",
        maxPrincipalUsdc: "24000000000",
        pools: [makePool("48000000000")],
      }),
    }));
    vi.mocked(getSignedValuations).mockResolvedValue(makePanel("48000000000"));
    const result = await getValuation({ tokenId: "102" });
    expect(result).toMatchObject({
      signedValuations: { entries: [{ price: "$48,000.00", signed: true }] },
      oracle: { pools: [{ quotePrice: "$48,000.00", signed: true }] },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("(iii) shows no value (never $0.00 or 0) when API emits a zero-priced quote with no AVM and no Prycd", async () => {
    vi.mocked(getTokenValuation).mockResolvedValue(valuationToken({
      tokenId: "103",
      estimatedValue: "0.00",
      cardDisplayValuation: "0.00",
      pricing: [],
      poolLendingLiquidity: poolLendingLiquidityWithOracle({
        maxPrincipalScaled: "0",
        maxPrincipalUsdc: "0",
        pools: [makePool("0")],
      }),
    }));
    vi.mocked(getSignedValuations).mockResolvedValue(makePanel("0"));
    const result = await getValuation({ tokenId: "103" });
    expect(result).toMatchObject({
      signedValuations: { entries: [{ price: null, quotedAt: null, validForSeconds: null, signed: false }] },
      oracle: { pools: [{ quotePrice: null, quotedAt: null, signed: false }] },
    });
    const text = JSON.stringify(result);
    expect(text).not.toContain("$0.00");
    expect(text).not.toContain("quote is zero");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("(iii-b) shows no value and keeps a no-capacity explanation when API omits the quote (null)", async () => {
    vi.mocked(getTokenValuation).mockResolvedValue(valuationToken({
      tokenId: "104",
      estimatedValue: "0.00",
      cardDisplayValuation: "0.00",
      pricing: [],
      poolLendingLiquidity: poolLendingLiquidityWithOracle({
        maxPrincipalScaled: "0",
        maxPrincipalUsdc: "0",
        pools: [makePool(null, null)],
      }),
    }));
    vi.mocked(getSignedValuations).mockResolvedValue(makePanel(null, null, "valuation_unavailable"));
    const result = await getValuation({ tokenId: "104" });
    expect(result).toMatchObject({
      signedValuations: { entries: [{ price: null, signed: false, reason: "This source could not produce a valuation." }] },
      oracle: {
        pools: [{ quotePrice: null, signed: false }],
        noCapacityReasons: [expect.stringContaining("no valid valuation")],
      },
    });
    expect(JSON.stringify(result)).not.toContain("$0.00");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("formatUsdc6 returns null for zero, negative, sub-cent and missing amounts", () => {
    expect(formatUsdc6("0")).toBeNull();
    expect(formatUsdc6("-5000000")).toBeNull();
    expect(formatUsdc6("1")).toBeNull();
    expect(formatUsdc6(null)).toBeNull();
    expect(formatUsdc6(undefined)).toBeNull();
    expect(formatUsdc6("80000000000")).toBe("$80,000.00");
  });

  it("shows no loan quote value when the tax gate fires", async () => {
    vi.mocked(getTokenValuation).mockResolvedValue(valuationToken({
      tokenId: "105",
      pricing: [valuationPricing({ source: "prycd", scope: "land", value: "100000.00", confidence: "80.000" })],
      poolLendingLiquidity: poolLendingLiquidityWithOracle({
        appraisalBlockReason: "TAX_STATUS_UNKNOWN",
        maxPrincipalScaled: "0",
        maxPrincipalUsdc: "0",
        pools: [makePool("0", null)],
      }),
    }));
    vi.mocked(getSignedValuations).mockResolvedValue(makePanel("0", null));
    const result = await getValuation({ tokenId: "105" });
    expect(result).toMatchObject({
      signedValuations: { entries: [{ price: null, quotedAt: null, validForSeconds: null, signed: false }] },
      oracle: { pools: [{ quotePrice: null, quotedAt: null, signed: false }] },
    });
    expect(JSON.stringify(result)).not.toContain("$0.00");
    expect(fetch).not.toHaveBeenCalled();
  });

});

// A hidden quote must not leave an appraisal explanation beside its null price.
describe("rounded-away loan quote appraisals", () => {
  it.each(["1", "4999"])("omits the valuation appraisal for %s micro-USDC", async (price) => {
    vi.mocked(getTokenValuation).mockResolvedValue(valuationToken({
      pricing: [valuationPricing({ source: "prycd", scope: "land", value: "100000.00", confidence: "80.000" })],
      poolLendingLiquidity: poolLendingLiquidityWithOracle({ pools: [makePool(price)] }),
    }));
    vi.mocked(getSignedValuations).mockResolvedValue(makePanel(price));
    const result = await getValuation({ tokenId: "101" });
    expect(result).toMatchObject({ oracle: { pools: [{ quotePrice: null }] } });
    expect(JSON.stringify(result)).not.toContain('"appraisal":');
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each(["1", "4999"])("omits the borrowing appraisal for %s micro-USDC", async (price) => {
    vi.mocked(getToken).mockResolvedValue(tokenDetailWithPoolOracle({
      pricing: [valuationPricing({ source: "prycd", scope: "land", value: "100000.00", confidence: "80.000" })],
      poolLendingLiquidity: poolLendingLiquidityWithOracle({ pools: [makePool(price)] }),
    }));
    const result = await getBorrowQuote({ tokenId: "101" });
    expect(result).toMatchObject({ oracle: [{ quotePrice: null }] });
    expect(JSON.stringify(result)).not.toContain('"appraisal":');
    expect(fetch).not.toHaveBeenCalled();
  });
});
