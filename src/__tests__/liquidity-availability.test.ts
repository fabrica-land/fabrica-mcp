import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../clients/graphql.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../clients/graphql.js")>(),
  getToken: vi.fn(),
  getTokenValuation: vi.fn(),
  getSignedValuations: vi.fn(),
}));

import { getSignedValuations, getToken, getTokenValuation } from "../clients/graphql.js";
import { getBorrowQuote } from "../tools/borrowing.js";
import { getValuation } from "../tools/valuation.js";
import { poolLendingLiquidityWithOracle, tokenDetailWithPoolOracle, valuationToken } from "./fixtures.js";

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getSignedValuations).mockResolvedValue(null);
});

describe("nullable lending pool liquidity", () => {
  it.each([null, undefined])("borrowing shows %s as not available without zero-capacity advice", async (liquidity) => {
    const token = tokenDetailWithPoolOracle();
    if (liquidity === undefined) Reflect.deleteProperty(token, "poolLendingLiquidity");
    vi.mocked(getToken).mockResolvedValue(token);
    const result = await getBorrowQuote({ tokenId: token.tokenId, amountUsd: 1000 });
    expect(result).not.toHaveProperty("error");
    expect(result).toHaveProperty("lendingPool.maxBorrow", null);
    expect(result).toHaveProperty("lendingPool.reason", expect.stringMatching(/not available/i));
    expect(result).toHaveProperty("summary", expect.stringMatching(/not available/i));
    expect(result).not.toHaveProperty("limits");
    expect(result).not.toHaveProperty("toRaise");
  });

  it.each([null, undefined])("valuation shows %s as not available", async (liquidity) => {
    const token = valuationToken();
    if (liquidity === undefined) Reflect.deleteProperty(token, "poolLendingLiquidity");
    vi.mocked(getTokenValuation).mockResolvedValue(token);
    const result = await getValuation({ tokenId: token.tokenId });
    expect(result).not.toHaveProperty("error");
    expect(result).toHaveProperty("oracle", null);
    expect(result).toHaveProperty("lendingPoolLiquidityNote", expect.stringMatching(/not available/i));
  });

  it("borrowing preserves numeric liquidity", async () => {
    vi.mocked(getToken).mockResolvedValue(tokenDetailWithPoolOracle({ poolLendingLiquidity: poolLendingLiquidityWithOracle({ maxPrincipalScaled: "2500", maxPrincipalUsdc: "2500000000" }) }));
    const result = await getBorrowQuote({ tokenId: "100" });
    expect(result).toHaveProperty("lendingPool.maxBorrow", "2,500 USDC");
    expect(result).toHaveProperty("summary", expect.stringContaining("Up to 2,500 USDC"));
  });

  it("valuation preserves numeric liquidity", async () => {
    vi.mocked(getTokenValuation).mockResolvedValue(valuationToken({ poolLendingLiquidity: poolLendingLiquidityWithOracle({ maxPrincipalScaled: "2500" }) }));
    const result = await getValuation({ tokenId: "100" });
    expect(result).toHaveProperty("oracle.maxBorrow", "2,500 USDC");
    expect(result).not.toHaveProperty("lendingPoolLiquidityNote");
  });
});
