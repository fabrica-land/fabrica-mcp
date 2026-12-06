import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../clients/graphql.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../clients/graphql.js")>(),
  getToken: vi.fn(),
  getTokenValuation: vi.fn(),
  getSignedValuations: vi.fn(),
  getScoreRecord: vi.fn(),
}));

import { getScoreRecord, getSignedValuations, getToken, getTokenValuation } from "../clients/graphql.js";
import { getProperty } from "../tools/properties.js";
import { getValuation } from "../tools/valuation.js";
import { tokenDetail, valuationPricing, valuationToken } from "./fixtures.js";

const cases = [
  { label: "numeric zero", value: 0, expected: "Not available" },
  { label: "decimal zero", value: "0.00", expected: "Not available" },
  { label: "null", value: null, expected: "Not available" },
  { label: "missing field", value: undefined, expected: "Not available" },
  { label: "empty", value: "", expected: "Not available" },
  { label: "non-numeric", value: "unknown", expected: "Not available" },
  { label: "partially numeric", value: "123unknown", expected: "Not available" },
  { label: "normal value", value: "3960000.00", expected: "$3,960,000" },
  { label: "formatted zero", value: "$0", expected: "Not available" },
  { label: "formatted value", value: "$3,960,000", expected: "$3,960,000" },
];

/** Model absent or malformed API fields at runtime without weakening fixture types. */
function apiField(target: object, field: string, value: unknown) {
  if (value === undefined) Reflect.deleteProperty(target, field);
  else Reflect.set(target, field, value);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getScoreRecord).mockResolvedValue(null);
  vi.mocked(getSignedValuations).mockResolvedValue(null);
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected external request in fixture-only spec"); }));
});
afterEach(() => vi.unstubAllGlobals());

describe("individual valuation availability", () => {
  it.each(cases)("get_land_property: $label", async ({ value, expected }) => {
    const pricing = valuationPricing();
    const token = tokenDetail({ pricing: [pricing] });
    apiField(token, "cardDisplayValuation", value);
    apiField(pricing, "value", value);
    vi.mocked(getToken).mockResolvedValue(token);
    const result = await getProperty({ tokenId: token.tokenId });
    expect(result).toHaveProperty("valuation.displayValuation", expected);
    expect(result).toHaveProperty("valuation.pricing.0.value", expected);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(cases)("get_land_valuation: $label", async ({ value, expected }) => {
    const source = valuationPricing();
    const assessor = valuationPricing({ source: "regrid-county-assessor", scope: "land" });
    const token = valuationToken({ pricing: [source, assessor] });
    apiField(token, "cardDisplayValuation", value);
    apiField(source, "value", value);
    apiField(assessor, "value", value);
    vi.mocked(getTokenValuation).mockResolvedValue(token);
    const result = await getValuation({ tokenId: token.tokenId });
    expect(result).toHaveProperty("cardDisplayValuation", expected);
    expect(result).toHaveProperty("sources.0.value", expected);
    expect(result).toHaveProperty("assessor.land", expected);
    expect(fetch).not.toHaveBeenCalled();
  });
});
