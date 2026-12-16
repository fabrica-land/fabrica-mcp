// A Void token (recovery status 1) no longer represents its property: no prepare tool builds a
// sign request on it. A minted Void token carries the status in its score; a property being added
// has no score, and its metadata names the Void status instead.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SignContextOrder, SignContextToken } from "../types/index.js";

vi.mock("../clients/graphql.js", () => {
  class FabricaApiError extends Error {
    readonly graphQLErrors: readonly string[];
    constructor(messages: readonly string[]) {
      super(`Fabrica API rejected the query: ${messages.join("; ")}`);
      this.graphQLErrors = messages;
    }
  }
  return {
    FabricaApiError,
    getSignContext: vi.fn(),
    getLoanContext: vi.fn(),
    getTokenPayments: vi.fn(),
    listUnsigned: vi.fn(),
    isTokenNotFound: (e: unknown) => e instanceof FabricaApiError && e.graphQLErrors.some(m => m.includes("No token or premint found")),
  };
});
vi.mock("../clients/account.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../clients/account.js")>();
  return { ...actual, getAccountProfile: vi.fn() };
});
vi.mock("../clients/rpc.js", () => ({ CHAIN_ID: 1, EXPLORER_URL: "https://etherscan.io", getTransaction: vi.fn(), getTransactionReceipt: vi.fn(), getBlockNumber: vi.fn() }));

import { getAccountProfile } from "../clients/account.js";
import { FabricaApiError, getSignContext, listUnsigned } from "../clients/graphql.js";
import type { AccountAuth } from "../auth/token.js";
import { acceptOffer, buy, listForSale, makeOffer } from "../tools/sign-requests.js";
import { transferLand } from "../tools/owner-actions.js";
import { MemoryBackend, setSignRequestStore, SignRequestStore } from "../sign-requests/store.js";

const NOW = Date.parse("2026-12-16T12:00:00Z");
const OWNER = "0x2222222222222222222222222222222222222222";
const BUYER = "0x1111111111111111111111111111111111111111";
const RECIPIENT = "0x4444444444444444444444444444444444444444";
const HASH_A = `0x${"a".repeat(64)}`;
const HASH_B = `0x${"b".repeat(64)}`;
const CONTRACT = "0x5cbeb7A0df7Ed85D82a472FD56d81ed550f3Ea95";
const METADATA_URI = `https://metadata.fabrica.land/ethereum/${CONTRACT}/77`;
const VOID_SCORE = 14242;
const STILL_ADDING = "still being added to Fabrica";

const WRITER: AccountAuth = { token: "t", subject: "s", clientId: "c", scopes: ["profile:read", "portfolio:read", "listing:write"], expiresAt: 4102444800 };

function order(overrides: Partial<SignContextOrder> = {}): SignContextOrder {
  return {
    marketplaceId: HASH_A, side: "buy", status: "active", price: "9000000000", usdPrice: "9000", symbol: "USDC", decimals: 6, feeBps: "100", supply: "1",
    startTime: "2026-12-10T00:00:00Z", endTime: "2027-01-10T00:00:00Z", makerAddress: BUYER, maker: { user: { displayName: "" } },
    restrictedToAddresses: null, disclosurePackage: null, encumbrance: null, signature: "0xsigned", matchTransactionHash: null, ...overrides,
  };
}

function token(overrides: Partial<SignContextToken> = {}): SignContextToken {
  return {
    tokenId: "77", name: "Lot 7, Costilla County", vanityName: null, propertyLink: "https://fabrica.land/property/ethereum/77",
    contractAddress: CONTRACT, network: "ethereum", isPremint: false, claimState: null, supersededByTokenId: null, offRampStatus: null, isBurned: false,
    supply: "1", supplyUnderLoan: "0", estimatedValue: "10000", majorityOwnerAddress: OWNER, score: 74342, majorityOwner: { address: OWNER, displayName: "Land Co", contactable: true },
    operatingAgreementName: null, configurationUrl: null, configuration: null, metadataUri: METADATA_URI,
    balances: [{ balance: "1", holder: { address: OWNER }, owner: { address: OWNER } }],
    marketplaceListings: [order({ side: "sell", marketplaceId: HASH_B, makerAddress: OWNER, usdPrice: "12000", price: "12000000000" })],
    marketplaceBids: [order()],
    ...overrides,
  };
}

/** A property being added, claimed by its owner: the API serves no score for it. */
const premint = (overrides: Partial<SignContextToken> = {}) => token({ isPremint: true, claimState: "CLAIMED", score: null, ...overrides });

/** The token metadata the API serves, with the recovery status it names (none when `status` is undefined). */
function metadata(status?: string): Response {
  const attributes = status === undefined ? [{ trait_type: "Acres", value: 5 }] : [{ trait_type: "Recovery Status", value: status }];
  return new Response(JSON.stringify({ name: "Lot 7, Costilla County", attributes }), { status: 200, headers: { "content-type": "application/json" } });
}

let store: SignRequestStore;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  store = new SignRequestStore(new MemoryBackend(), "test-secret");
  setSignRequestStore(store);
  vi.spyOn(store, "create");
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(getAccountProfile).mockResolvedValue({ email: "owner@example.com", kycStatus: null, wallets: [{ address: OWNER, kind: "embedded" }] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  setSignRequestStore(null);
});

function expectRefused(result: unknown, text: string | RegExp) {
  expect(result).toHaveProperty("error");
  expect(result).not.toHaveProperty("signRequest");
  expect((result as { error: string }).error).toMatch(text);
  expect(store.create).not.toHaveBeenCalled();
}

function expectIssued(result: unknown) {
  if (!result || typeof result !== "object" || !("signRequest" in result)) throw new Error(JSON.stringify(result));
  expect(store.create).toHaveBeenCalledTimes(1);
}

describe("a Void property being added (score null)", () => {
  it("make_land_offer refuses it as still being added", async () => {
    vi.mocked(getSignContext).mockResolvedValue(premint());
    expectRefused(await makeOffer({ tokenId: "77", amountUsd: 9000, wallet: BUYER }), STILL_ADDING);
  });

  it("accept_land_offer refuses it as still being added", async () => {
    vi.mocked(getSignContext).mockResolvedValue(premint());
    expectRefused(await acceptOffer({ tokenId: "77", orderHash: HASH_A, wallet: OWNER }), STILL_ADDING);
  });

  it("buy_land refuses it as still being added", async () => {
    vi.mocked(getSignContext).mockResolvedValue(premint());
    expectRefused(await buy({ tokenId: "77", orderHash: HASH_B, wallet: BUYER }), STILL_ADDING);
  });

  it("transfer_land refuses it as still being added", async () => {
    vi.mocked(getSignContext).mockResolvedValue(premint());
    expectRefused(await transferLand({ tokenId: "77", recipient: RECIPIENT, wallet: OWNER }), STILL_ADDING);
  });

  it("list_land_for_sale on the sign page refuses it, names Void and issues no sign request", async () => {
    vi.mocked(getSignContext).mockResolvedValue(premint());
    fetchMock.mockResolvedValue(metadata("Void"));
    expectRefused(await listForSale({ tokenId: "77", priceUsd: 25000, wallet: OWNER }), /is Void/);
    expect(fetchMock).toHaveBeenCalledWith(METADATA_URI, expect.anything());
  });

  it("list_land_for_sale with listing:write sends it to the API once, and the API refusal names Void", async () => {
    vi.mocked(getSignContext).mockResolvedValue(premint());
    vi.mocked(listUnsigned).mockRejectedValue(new FabricaApiError(["Token 77 is Void: it no longer represents the property, so it cannot be listed or bid on."]));
    const result = await listForSale({ tokenId: "77", priceUsd: 25000, wallet: OWNER }, WRITER);
    expect(listUnsigned).toHaveBeenCalledTimes(1);
    expect(result).toHaveProperty("error");
    expect((result as { error: string }).error).toMatch(/is Void/);
    expect(store.create).not.toHaveBeenCalled();
  });
});

describe("a Void minted token (recovery digit 1 in its score)", () => {
  const voidToken = () => token({ score: VOID_SCORE });

  it("make_land_offer refuses it and names Void", async () => {
    vi.mocked(getSignContext).mockResolvedValue(voidToken());
    expectRefused(await makeOffer({ tokenId: "77", amountUsd: 9000, wallet: BUYER }), /is Void/);
  });

  it("list_land_for_sale refuses it and names Void", async () => {
    vi.mocked(getSignContext).mockResolvedValue(voidToken());
    expectRefused(await listForSale({ tokenId: "77", priceUsd: 25000, wallet: OWNER }), /is Void/);
  });

  it("accept_land_offer refuses it and names Void", async () => {
    vi.mocked(getSignContext).mockResolvedValue(voidToken());
    expectRefused(await acceptOffer({ tokenId: "77", orderHash: HASH_A, wallet: OWNER }), /is Void/);
  });

  it("buy_land refuses it and names Void", async () => {
    vi.mocked(getSignContext).mockResolvedValue(voidToken());
    expectRefused(await buy({ tokenId: "77", orderHash: HASH_B, wallet: BUYER }), /is Void/);
  });

  it("transfer_land refuses it and names Void", async () => {
    vi.mocked(getSignContext).mockResolvedValue(voidToken());
    expectRefused(await transferLand({ tokenId: "77", recipient: RECIPIENT, wallet: OWNER }), /is Void/);
  });
});

describe("Void staging order shapes", () => {
  it.each([14342, 11142])("refuses buy and accept before a missing order at score %i", async score => {
    vi.mocked(getSignContext).mockResolvedValue(token({ score, marketplaceListings: [], marketplaceBids: [] }));
    expectRefused(await buy({ tokenId: "77", orderHash: HASH_B, wallet: BUYER }), /is Void/);
    expectRefused(await acceptOffer({ tokenId: "77", orderHash: HASH_A, wallet: OWNER }), /is Void/);
  });

  it("names Void before lifecycle and signer restrictions", async () => {
    vi.mocked(getSignContext).mockResolvedValue(token({ score: 14342, isBurned: true, supplyUnderLoan: "1" }));
    expectRefused(await makeOffer({ tokenId: "77", amountUsd: 9000, wallet: BUYER }), /is Void/);
    expectRefused(await listForSale({ tokenId: "77", priceUsd: 25000, wallet: OWNER }), /is Void/);
    expectRefused(await transferLand({ tokenId: "77", recipient: RECIPIENT, wallet: BUYER }), /is Void/);
  });

  it("names Void before inspecting filled and canceled orders", async () => {
    vi.mocked(getSignContext).mockResolvedValue(token({
      score: 14342,
      marketplaceListings: [order({ side: "sell", marketplaceId: HASH_B, status: "filled" })],
      marketplaceBids: [order({ status: "canceled" })],
    }));
    expectRefused(await buy({ tokenId: "77", orderHash: HASH_B, wallet: BUYER }), /is Void/);
    expectRefused(await acceptOffer({ tokenId: "77", orderHash: HASH_A, wallet: OWNER }), /is Void/);
  });
});

describe("list_land_for_sale on the sign page keeps today's behaviour for a property being added that is not Void", () => {
  it.each([
    ["status 0 (the metadata names no recovery status)", () => metadata()],
    ["status 6 (the API shows a property being added as Normal unless it is Void)", () => metadata("Normal")],
  ])("%s: issues the sign request", async (_name, response) => {
    vi.mocked(getSignContext).mockResolvedValue(premint());
    fetchMock.mockResolvedValue(response());
    expectIssued(await listForSale({ tokenId: "77", priceUsd: 25000, wallet: OWNER }));
  });

  it("missing status (no metadata link): issues the sign request without reading metadata", async () => {
    vi.mocked(getSignContext).mockResolvedValue(premint({ metadataUri: null }));
    expectIssued(await listForSale({ tokenId: "77", priceUsd: 25000, wallet: OWNER }));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("metadata unavailable: issues the sign request (the API still checks at submit)", async () => {
    vi.mocked(getSignContext).mockResolvedValue(premint());
    fetchMock.mockResolvedValue(new Response("upstream error", { status: 502 }));
    expectIssued(await listForSale({ tokenId: "77", priceUsd: 25000, wallet: OWNER }));
  });

  it("a minted Normal token: issues the sign request without reading metadata", async () => {
    vi.mocked(getSignContext).mockResolvedValue(token());
    expectIssued(await listForSale({ tokenId: "77", priceUsd: 25000, wallet: OWNER }));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
