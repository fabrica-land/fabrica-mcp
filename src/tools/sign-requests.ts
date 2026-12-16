// Write tools as sign requests: make_land_offer, list_land_for_sale, accept_land_offer, buy_land and
// cancel_land_order check the live data, then return a sign request whose link opens the matching
// dialog on fabrica.land, prefilled. The person signs there with their own wallet. The server
// holds no key, signs nothing and submits nothing: it prepares, the person decides.
import { z } from "zod";
import { cancelOrderAs, FabricaApiError, getLoanContext, getSignContext, isTokenNotFound, listUnsigned, type ListedOrder } from "../clients/graphql.js";
import { CHAIN_ID, getBlockTimestamp, getTransaction, getTransactionReceipt } from "../clients/rpc.js";
import { IS_MAINNET, MAINNET_WARNING, NETWORK, NETWORK_LABEL, WEB_BASE } from "../config.js";
import type { LoanContextLoan, LoanContextToken, SignContextOrder, SignContextToken } from "../types/index.js";
import type { AccountWallet } from "../clients/account.js";
import { type AccountAuth, hasScope } from "../auth/token.js";
import {
  getSignRequestStore,
  isExpired,
  newSignRequestId,
  SIGN_REQUEST_TTL_SECONDS,
  type SignRequest,
  type SignRequestWarning,
} from "../sign-requests/store.js";
import { formatTokenAmount, hasEnded, isLiveOrder, relativeExpiry } from "./marketplace.js";
import { type ArgsOf, propertyRefInputs } from "./inputs.js";
import { isOwnerAction, observeOwner, verifyOwnerResult } from "./owner-actions.js";
import { isPoolAction, observePool, verifyPoolResult } from "./pool-lending.js";
import { findDollarPayment, PAY_IN_DOLLARS_LINE, paysInDollars } from "./money.js";
import { VOID_REFUSAL, voidRefusal } from "./scoring.js";

/** Added to a payment note when the API did not return the payment's method or amount to this reader. */
const INCOMPLETE_PAYMENT_LINE = " The API did not return the payment's method or amount to this reader.";

/** Orders are priced in USDC, which Fabrica counts one for one as dollars, with 6 decimals (as the web app builds them). */
const CURRENCY = { symbol: "USDC", decimals: 6 } as const;
/** The web app's defaults: offers last 14 days, listings 180. */
export const OFFER_DAYS = 14;
export const LISTING_DAYS = 180;
/** A price below half or above twice the estimate gets a warning. */
const FAR_BELOW = 0.5;
const FAR_ABOVE = 2;
const DAY_MS = 86_400_000;

export const PREPARED_STATUS = "Prepared, not sent. Nothing happens until the person opens the sign link and signs with their own wallet.";
const PAYLOAD_NOTE = "payload is null: the order is built on the sign page from the person's own session. Signing from a wallet inside the conversation comes later.";

const walletInput = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "A 0x-prefixed Ethereum address").describe("The wallet that will sign (0x address). The sign page only lets this wallet sign.");
const orderHashInput = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "A 0x-prefixed 32-byte order hash").describe("The order's hash: orderId in get_land_order_book");

type Lookup = { token: SignContextToken } | { error: string };

/**
 * Listing a property that is still being added to Fabrica is on on both networks unless
 * FABRICA_LIST_WHILE_ADDING=disabled. The web app's own list-for-sale dialog takes such a property
 * (buyers can send offers at once; the listing becomes buyable once the token is issued), so the
 * sign page handles the request as it does today; this flag only decides whether the tool prepares one.
 */
export function listWhileAddingEnabled(): boolean {
  return process.env.FABRICA_LIST_WHILE_ADDING?.toLowerCase() !== "disabled";
}
export type Prepared = Omit<SignRequest, "id" | "status" | "network" | "chainId" | "payload" | "createdAt" | "expiresAt" | "signLink" | "result"> & {
  link: (id: string) => string;
};
export type Blocked = { error: string; warnings?: SignRequestWarning[]; accountWallets?: string[]; ticks?: { tick: string; ltvPercent: number | null; maxLoanDays: number | null }[] };

/**
 * Who signs: a wallet address the agent gave, or, once the person has signed in with the wallet left
 * out, the connected account's wallets, from which the prepare step picks the one that fits.
 */
export type OwnWallets = { own: readonly AccountWallet[] };
export type Signer = string | OwnWallets;
/** A prepare tool's arguments with the signer in place of the wallet address. */
export type WithSigner<A> = Omit<A, "wallet"> & { wallet: Signer };

/**
 * The signing wallet. A given address is used as is (the checks that follow still apply). From the
 * account, the one wallet that fits is used, with an info line saying so; with none that fits the
 * request is blocked, and with several the agent is asked to have the person choose.
 */
export function pickSigner(signer: Signer, fits: (address: string) => boolean, which: string, none: string): { wallet: string; chosen: SignRequestWarning[] } | Blocked {
  if (typeof signer === "string") return { wallet: signer, chosen: [] };
  const all = signer.own.map(wallet => wallet.address);
  const fitting = signer.own.filter(wallet => fits(wallet.address));
  const [only] = fitting;
  if (fitting.length === 1 && only) {
    const kind = only.kind === "embedded" ? "the wallet Fabrica created for this account" : "a wallet linked to this account";
    return {
      wallet: only.address,
      chosen: [{ level: "info", message: `Signing wallet ${only.address} (${kind}), from the connected account${all.length > 1 ? `: the one that ${which}` : ""}.` }],
    };
  }
  if (fitting.length === 0) {
    return { error: `${all.length === 1 ? `The wallet on the connected account (${shorten(all[0] ?? "")}) does not fit` : `None of the ${all.length} wallets on the connected account (${all.map(shorten).join(", ")}) fits`}: the signing wallet must be one that ${which}; ${none}`, accountWallets: all };
  }
  return { error: `${fitting.length} wallets on the connected account could sign this (each ${which}): ${fitting.map(wallet => wallet.address).join(", ")}. The call runs once wallet names one of them.`, accountWallets: fitting.map(wallet => wallet.address) };
}

export const same = (a: string | null | undefined, b: string | null | undefined): boolean => !!a && !!b && a.toLowerCase() === b.toLowerCase();

export const shorten = (address: string): string => `${address.slice(0, 6)}...${address.slice(-4)}`;

export function usd(amount: number): string {
  return `$${amount.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

/** Dollars to raw USDC units, rounded to the cent: 250000 → "250000000000". */
export function usdToRaw(amountUsd: number): string {
  const cents = BigInt(Math.round(amountUsd * 100));
  return (cents * 10n ** BigInt(CURRENCY.decimals - 2)).toString();
}

/**
 * The Soil sign-link route: {web}/property/{network}/{tokenId}?action=…&<plain params>&request={id}.
 * The plain params alone prefill the dialog; request adds the agent banner and the wallet check.
 */
export function signLink(tokenId: string, params: Record<string, string>, id: string): string {
  const url = new URL(`${WEB_BASE}/property/${NETWORK}/${encodeURIComponent(tokenId)}`);
  for (const [key, value] of Object.entries({ ...params, request: id })) url.searchParams.set(key, value);
  return url.toString();
}

/**
 * The property a prepare tool acts on. A property still being added (its token not issued yet) is
 * refused unless the caller allows it (`whileAdding`), and then only once it has an owner on record.
 */
export async function lookup(tokenId: string | undefined, slug: string | undefined, options: { whileAdding?: boolean } = {}): Promise<Lookup> {
  if (!tokenId && !slug) return { error: "Either tokenId or slug is required" };
  const name = tokenId ? `token ID ${tokenId}` : `slug ${slug}`;
  let token: SignContextToken;
  try {
    token = await getSignContext({ tokenId, slug });
  } catch (e) {
    if (isTokenNotFound(e)) return { error: `No property found with ${name}` };
    return { error: `Failed to load the property: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (token.isPremint && token.supersededByTokenId) {
    return { error: `Token ${token.tokenId} was the record of this property before its token was issued; it has been replaced by token ${token.supersededByTokenId}. Prepare the action on ${token.supersededByTokenId}.` };
  }
  if (token.isPremint && !options.whileAdding) return { error: "This property is still being added to Fabrica (its token is not issued yet). Sign requests cover live properties only for now; offers on it are made on its property page." };
  if (token.isPremint && token.claimState === "UNCLAIMED") return { error: "This property is being added to Fabrica but nobody has claimed it yet, so it has no owner who could list it. Its owner claims it on its property page first." };
  if (token.isBurned) return { error: "This property's token has been retired: it is no longer on Fabrica, so it cannot be bought, sold or offered on." };
  if (token.offRampStatus) return { error: "This property is being removed from Fabrica, so marketplace actions are closed on it." };
  return { token };
}

/** The wallet holds the token, directly or as the beneficial owner of a token held by a loan. */
export function holds(token: SignContextToken, wallet: string): boolean {
  if (same(token.majorityOwnerAddress, wallet)) return true;
  return (token.balances ?? []).some(b => BigInt(/^\d+$/.test(b.balance) ? b.balance : "0") > 0n && (same(b.holder.address, wallet) || same(b.owner.address, wallet)));
}

function underLoan(token: SignContextToken): boolean {
  return Number.parseInt(token.supplyUnderLoan || "0", 10) > 0;
}

function priceWarning(amountUsd: number, token: SignContextToken, what: string): SignRequestWarning[] {
  const estimate = Number.parseFloat(token.estimatedValue);
  if (!Number.isFinite(estimate) || estimate <= 0) return [];
  const ratio = amountUsd / estimate;
  if (ratio < FAR_BELOW) return [{ level: "warning", message: `The ${what} of ${usd(amountUsd)} is ${Math.floor((1 - ratio) * 100)}% below Fabrica's estimate of ${usd(estimate)}.` }];
  if (ratio > FAR_ABOVE) return [{ level: "warning", message: `The ${what} of ${usd(amountUsd)} is ${Math.round(ratio * 100 - 100)}% above Fabrica's estimate of ${usd(estimate)}.` }];
  return [];
}

function liveOrders(orders: SignContextOrder[] | null, now: number): SignContextOrder[] {
  return (orders ?? []).filter(order => isLiveOrder(order, now));
}

function findOrder(token: SignContextToken, hash: string): SignContextOrder | null {
  return [...(token.marketplaceListings ?? []), ...(token.marketplaceBids ?? [])].find(order => same(order.marketplaceId, hash)) ?? null;
}

export function propertyOf(token: SignContextToken): SignRequest["property"] {
  return { tokenId: token.tokenId, contractAddress: token.contractAddress, name: token.name ?? token.vanityName ?? null, link: token.propertyLink };
}

export function label(token: SignContextToken): string {
  return `${token.name ?? token.vanityName ?? "the property"} (token ${token.tokenId})`;
}

function orderPrice(order: SignContextOrder): string {
  const dollars = Number.parseFloat(order.usdPrice ?? "");
  return Number.isFinite(dollars) ? usd(dollars) : formatTokenAmount(order.price, order.decimals, order.symbol);
}

function expiringSoon(order: SignContextOrder, now: number): SignRequestWarning[] {
  const end = order.endTime ? Date.parse(order.endTime) : Number.NaN;
  if (Number.isNaN(end) || end - now > DAY_MS) return [];
  return [{ level: "warning", message: `This order expires ${relativeExpiry(order.endTime, now)}; sign before then.` }];
}

/** Where the same action can be taken by hand: the property page, or the pool page. */
function pageFallback(prepared: Pick<SignRequest, "property" | "pool">) {
  return prepared.pool
    ? { where: "the pool page", link: { poolLink: prepared.pool.link } }
    : { where: "the property page", link: { propertyLink: prepared.property?.link ?? WEB_BASE } };
}

/** What get_sign_request points to once a request is signed. */
function signedPointer(record: SignRequest): string {
  if (isPoolAction(record)) return "the pool page (pool.link) shows the position";
  if (isOwnerAction(record)) return "get_land_property shows the property";
  return isLoanAction(record) ? "get_loan_against_land shows the loan" : "get_land_order_book shows the order";
}

/** Store the request and shape the tool's answer. */
export async function issue(prepared: Prepared | Blocked) {
  if ("error" in prepared) return prepared;
  const fallback = pageFallback(prepared);
  const store = getSignRequestStore();
  if (!store) return { error: `Sign requests are not configured on this server yet. The same action can be taken on ${fallback.where}.`, ...fallback.link };
  const id = newSignRequestId();
  const now = Date.now();
  const { link, ...fields } = prepared;
  const record: SignRequest = {
    ...fields,
    id,
    status: "pending",
    network: NETWORK,
    chainId: CHAIN_ID,
    signLink: link(id),
    payload: null,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + SIGN_REQUEST_TTL_SECONDS * 1000).toISOString(),
  };
  try {
    await store.create(record);
  } catch (e) {
    return { error: `Could not save the sign request: ${e instanceof Error ? e.message : String(e)}. The same action can be taken on ${fallback.where}.`, ...fallback.link };
  }
  return {
    ...(MAINNET_WARNING ? { legalNotice: MAINNET_WARNING } : {}),
    network: NETWORK_LABEL,
    status: PREPARED_STATUS,
    signRequest: {
      id: record.id,
      action: record.action,
      kind: record.kind,
      summary: record.summary,
      signLink: record.signLink,
      wallet: record.wallet,
      payload: record.payload,
      payloadNote: PAYLOAD_NOTE,
      expiresAt: record.expiresAt,
      warnings: record.warnings,
    },
    nextSteps: [
      `The person opens signLink in a browser, signs in to ${new URL(WEB_BASE).host} with wallet ${record.wallet}, reviews the dialog and signs. The link stays open for ${SIGN_REQUEST_TTL_SECONDS / 60} minutes (until ${record.expiresAt}).`,
      `get_sign_request with id ${record.id} says whether it was signed; ${signedPointer(record)} once it is.`,
    ],
  };
}

// --- make_land_offer ---

export const makeOfferInput = {
  ...propertyRefInputs,
  amountUsd: z.number().min(1).max(1_000_000_000).describe("Offer amount in US dollars, paid in USDC (one USDC counts as one dollar)"),
  expiresDays: z.number().int().min(1).max(180).optional().describe(`Days the offer stays open (default ${OFFER_DAYS})`),
  wallet: walletInput,
};
export type MakeOfferArgs = ArgsOf<typeof makeOfferInput>;

export async function prepareOffer({ tokenId, slug, amountUsd, expiresDays, wallet: signer }: WithSigner<MakeOfferArgs>): Promise<Prepared | Blocked> {
  const found = await lookup(tokenId, slug);
  if ("error" in found) return found;
  const { token } = found;
  const voidBlock = voidRefusal(token.score);
  if (voidBlock) return voidBlock;
  const picked = pickSigner(signer, address => !holds(token, address), `does not already hold ${label(token)}`, "a wallet that holds the property cannot make an offer on it.");
  if ("error" in picked) return picked;
  const { wallet } = picked;
  if (holds(token, wallet)) return { error: `Wallet ${shorten(wallet)} already holds ${label(token)}, so it cannot make an offer on it.` };
  const now = Date.now();
  const days = expiresDays ?? OFFER_DAYS;
  const warnings: SignRequestWarning[] = [...picked.chosen, ...priceWarning(amountUsd, token, "offer")];
  const lowest = liveOrders(token.marketplaceListings, now)
    .filter(order => Number.parseFloat(order.usdPrice ?? "") <= amountUsd)
    .sort((a, b) => Number.parseFloat(a.usdPrice ?? "") - Number.parseFloat(b.usdPrice ?? ""))[0];
  if (lowest) warnings.push({ level: "info", message: `It is listed for ${orderPrice(lowest)}, at or below this offer: buy_land (order ${lowest.marketplaceId}) takes the listing as is.` });
  if (underLoan(token)) warnings.push({ level: "info", message: "The property is collateral for an active loan; if the owner accepts, the loan is paid off from the sale at settlement." });
  return {
    action: "make_land_offer",
    kind: "typedData",
    wallet,
    property: propertyOf(token),
    order: { side: "buy", priceUsd: String(amountUsd), price: usdToRaw(amountUsd), symbol: CURRENCY.symbol, decimals: CURRENCY.decimals, durationDays: days, supply: "1" },
    summary: [
      `Offer ${usd(amountUsd)} (${formatTokenAmount(usdToRaw(amountUsd), CURRENCY.decimals, CURRENCY.symbol)}) for ${label(token)} on ${NETWORK_LABEL}.`,
      `The offer stays open for ${days} day${days === 1 ? "" : "s"} unless canceled.`,
      "Signing creates the offer; no money moves unless the owner accepts it. The digital dollars stay in the wallet until then.",
      "If the wallet has not yet allowed the marketplace to use its USDC, the sign page asks for that approval first.",
    ],
    warnings,
    link: id => signLink(token.tokenId, { action: "offer", amount: String(amountUsd), expires: String(days) }, id),
  };
}

// --- list_land_for_sale ---

export const listForSaleInput = {
  ...propertyRefInputs,
  priceUsd: z.number().min(1).max(1_000_000_000).describe("Asking price in US dollars, paid in USDC"),
  expiresDays: z.number().int().min(1).max(365).optional().describe(`Days the listing stays open (default ${LISTING_DAYS})`),
  wallet: walletInput,
};
export type ListForSaleArgs = ArgsOf<typeof listForSaleInput>;

/** The consent line for listing:write on the Fabrica sign-in page, named when a connection lacks it. */
export const LISTING_GRANT = "Prepare listings for you to review and confirm, and take your listings and offers off the market";

type ListingChecked = { token: SignContextToken; wallet: string; warnings: SignRequestWarning[] };

/** The checks every listing goes through, sign page or not: the property, the wallet that holds it, the price against the estimate and the order book. */
async function checkListing({ tokenId, slug, priceUsd, wallet: signer }: WithSigner<ListForSaleArgs>): Promise<ListingChecked | Blocked> {
  const found = await lookup(tokenId, slug, { whileAdding: listWhileAddingEnabled() });
  if ("error" in found) return found;
  const { token } = found;
  const voidBlock = voidRefusal(token.score);
  if (voidBlock) return voidBlock;
  const picked = pickSigner(signer, address => holds(token, address), `holds ${label(token)}`, "only its owner can list it for sale.");
  if ("error" in picked) return picked;
  const { wallet } = picked;
  if (!holds(token, wallet)) return { error: `Wallet ${shorten(wallet)} does not hold ${label(token)}; only its owner can list it for sale.` };
  const now = Date.now();
  const warnings: SignRequestWarning[] = [...picked.chosen, ...priceWarning(priceUsd, token, "price")];
  const own = liveOrders(token.marketplaceListings, now).filter(order => same(order.makerAddress, wallet));
  for (const order of own) warnings.push({ level: "warning", message: `This wallet already lists it for ${orderPrice(order)} (order ${order.marketplaceId}); cancel_land_order removes that listing.` });
  const best = liveOrders(token.marketplaceBids, now)
    .filter(order => Number.parseFloat(order.usdPrice ?? "") >= priceUsd)
    .sort((a, b) => Number.parseFloat(b.usdPrice ?? "") - Number.parseFloat(a.usdPrice ?? ""))[0];
  if (best) warnings.push({ level: "info", message: `There is an offer of ${orderPrice(best)}, at or above this price: accept_land_offer (order ${best.marketplaceId}) takes it.` });
  if (underLoan(token)) warnings.push({ level: "warning", message: "The property is collateral for an active loan: the sale pays the loan off first, so the price has to cover the payoff, and the listing can only be bought once the payoff is approved." });
  return { token, wallet, warnings };
}

const METADATA_TIMEOUT_MS = 5_000;

/**
 * A property being added has no score, so its Void status shows only in the token metadata the API
 * serves ("Recovery Status": "Void"). Unreadable metadata refuses nothing: the API checks again at submit.
 */
async function premintVoidRefusal(token: SignContextToken): Promise<Blocked | null> {
  if (!token.metadataUri) return null;
  try {
    const response = await fetch(token.metadataUri, { signal: AbortSignal.timeout(METADATA_TIMEOUT_MS), headers: { Accept: "application/json" } });
    if (!response.ok) return null;
    const { attributes } = (await response.json()) as { attributes?: unknown };
    const recovery = Array.isArray(attributes) ? attributes.find(a => a?.trait_type === "Recovery Status") : undefined;
    return recovery?.value === "Void" ? { error: VOID_REFUSAL } : null;
  } catch {
    return null;
  }
}

/** The sign-page listing: the person signs the order on fabrica.land. */
function buildListing({ token, wallet, warnings }: ListingChecked, { priceUsd, expiresDays }: Pick<ListForSaleArgs, "priceUsd" | "expiresDays">): Prepared {
  const days = expiresDays ?? LISTING_DAYS;
  if (token.isPremint) warnings = [...warnings, { level: "info", message: "This property is still being added to Fabrica: the listing goes on the marketplace now and buyers can send offers, but nobody can buy at this price, and no offer can be accepted, until its token is issued. get_adding_status says what is left to do." }];
  return {
    action: "list_land_for_sale",
    kind: "typedData",
    wallet,
    property: propertyOf(token),
    order: { side: "sell", priceUsd: String(priceUsd), price: usdToRaw(priceUsd), symbol: CURRENCY.symbol, decimals: CURRENCY.decimals, durationDays: days, supply: "1" },
    summary: [
      `List ${label(token)} for sale at ${usd(priceUsd)} (${formatTokenAmount(usdToRaw(priceUsd), CURRENCY.decimals, CURRENCY.symbol)}) on ${NETWORK_LABEL}.`,
      token.isPremint
        ? `The listing stays open for ${days} day${days === 1 ? "" : "s"} unless canceled. Buyers can send offers now; once the property is set up, its owner can accept one or let buyers buy at this price.`
        : `The listing stays open for ${days} day${days === 1 ? "" : "s"} unless canceled. Anyone can buy at this price while it is open.`,
      "The marketplace fee is shown on the sign page before signing and is taken from the proceeds.",
      "If the wallet has not yet allowed the marketplace to transfer its Fabrica tokens, the sign page asks for that approval first.",
      ...(IS_MAINNET ? ["A sale transfers the beneficial interest in the trust that holds the land and can trigger tax events."] : []),
    ],
    warnings,
    link: id => signLink(token.tokenId, { action: "list", price: String(priceUsd), expires: String(days) }, id),
  };
}

export async function prepareListing(args: WithSigner<ListForSaleArgs>): Promise<Prepared | Blocked> {
  const checked = await checkListing(args);
  return "error" in checked ? checked : buildListing(checked, args);
}

/** A dollar amount as the API takes it: whole dollars, or cents. */
function apiPrice(priceUsd: number): string {
  return Number.isInteger(priceUsd) ? String(priceUsd) : priceUsd.toFixed(2);
}

/** What a listing made or taken down in the API looks like in a tool answer. */
export function listedOrder(order: ListedOrder) {
  return {
    orderHash: order.marketplaceId,
    status: order.status,
    priceUsd: order.usdPrice,
    price: formatTokenAmount(order.price, order.decimals, order.symbol),
    wallet: order.makerAddress,
    endTime: order.endTime,
    confirmed: order.signature !== null,
  };
}

/** The API's refusal, in the tool's answer; anything else is a server failure and is thrown. */
function refused(error: unknown, what: string): Blocked {
  if (error instanceof FabricaApiError) return { error: `Fabrica did not ${what}: ${error.graphQLErrors.join("; ")}` };
  throw error;
}

/**
 * A property still being added, listed in the API as the connected person: no signing now. The API
 * makes the listing with the person's wallet that holds the property as maker and no signature; the
 * owner confirms it on the property page later, and buyers can send offers meanwhile.
 */
async function listNow({ token, wallet, warnings }: ListingChecked, { priceUsd, expiresDays }: Pick<ListForSaleArgs, "priceUsd" | "expiresDays">, account: AccountAuth) {
  let order: ListedOrder;
  try {
    order = await listUnsigned(account, { tokenId: token.tokenId, priceUsd: apiPrice(priceUsd) });
  } catch (error) {
    return refused(error, "list it");
  }
  const notes = [...warnings];
  if (expiresDays !== undefined) notes.push({ level: "info", message: "expiresDays does not apply to a listing made this way: it stays open until the owner confirms it, takes it down, or ten years pass." });
  if (!same(order.makerAddress, wallet)) notes.push({ level: "info", message: `The listing is under wallet ${order.makerAddress}, the account's wallet that holds the property.` });
  return {
    ...(MAINNET_WARNING ? { legalNotice: MAINNET_WARNING } : {}),
    network: NETWORK_LABEL,
    status: `Listed. ${label(token)} is on the marketplace at ${usd(priceUsd)}, under the owner's name, with nothing signed yet.`,
    listing: listedOrder(order),
    property: propertyOf(token),
    warnings: notes,
    nextSteps: [
      `Buyers can send offers now (get_my_offers lists them), but nobody can buy at this price, and no offer can be accepted, until the property is set up and the owner confirms the listing on its property page${token.propertyLink ? ` (${token.propertyLink})` : ""}, signed in with wallet ${order.makerAddress}. get_adding_status says what is left to do.`,
      `cancel_land_order with orderHash ${order.marketplaceId} takes the listing down; until it is confirmed, that needs no signing either.`,
    ],
  };
}

/**
 * list_land_for_sale. A live property is always listed through the sign page. A property still being
 * added is listed in the API when the person is signed in with the listing grant, and through the
 * sign page otherwise, with a note saying what the grant would change.
 */
export async function listForSale(args: WithSigner<ListForSaleArgs>, account?: AccountAuth) {
  const checked = await checkListing(args);
  if ("error" in checked) return checked;
  if (checked.token.isPremint) {
    if (account && hasScope(account, "listing:write")) return listNow(checked, args, account);
    const voidBlock = await premintVoidRefusal(checked.token);
    if (voidBlock) return voidBlock;
    if (account) checked.warnings.push({ level: "info", message: `This connection was not granted "${LISTING_GRANT}", so the listing goes through the sign page. Reconnect Fabrica and approve it, and list_land_for_sale puts a property being added on the marketplace directly, with nothing to sign until the owner confirms the listing.` });
  }
  return issue(buildListing(checked, args));
}

// --- accept_land_offer, buy_land, cancel_land_order ---

export const orderActionInput = {
  ...propertyRefInputs,
  orderHash: orderHashInput,
  wallet: walletInput,
};
export type OrderActionArgs = ArgsOf<typeof orderActionInput>;

async function loadOrder({ tokenId, slug, orderHash }: WithSigner<OrderActionArgs>, options: { whileAdding?: boolean } = {}): Promise<{ token: SignContextToken; order: SignContextOrder } | { error: string }> {
  const found = await lookup(tokenId, slug, options);
  if ("error" in found) return found;
  const order = findOrder(found.token, orderHash);
  if (!order) return { error: `No order ${orderHash} on ${label(found.token)}. get_land_order_book lists its orders and their orderId.` };
  return { token: found.token, order };
}

export async function prepareAccept(args: WithSigner<OrderActionArgs>): Promise<Prepared | Blocked> {
  const loaded = await loadOrder(args);
  if ("error" in loaded) return loaded;
  const { token, order } = loaded;
  const voidBlock = voidRefusal(token.score);
  if (voidBlock) return voidBlock;
  const now = Date.now();
  if (order.side !== "buy") return { error: `Order ${args.orderHash} is a listing, not an offer; buy_land takes a listing.` };
  if (!isLiveOrder(order, now)) return { error: `The offer ${args.orderHash} is no longer open (${order.status}${order.endTime && Date.parse(order.endTime) < now ? `, expired ${relativeExpiry(order.endTime, now)}` : ""}).` };
  const picked = pickSigner(args.wallet, address => holds(token, address), `holds ${label(token)}`, "only its owner can accept an offer on it.");
  if ("error" in picked) return picked;
  const { wallet } = picked;
  if (!holds(token, wallet)) return { error: `Wallet ${shorten(wallet)} does not hold ${label(token)}; only its owner can accept an offer on it.` };
  const dollars = Number.parseFloat(order.usdPrice ?? "");
  const warnings: SignRequestWarning[] = [...picked.chosen, ...expiringSoon(order, now), ...(Number.isFinite(dollars) ? priceWarning(dollars, token, "offer") : [])];
  if (underLoan(token)) warnings.push({ level: "warning", message: "The property is collateral for an active loan: the sale pays the loan off first and the rest comes to the seller." });
  return {
    action: "accept_land_offer",
    kind: "typedData",
    wallet,
    property: propertyOf(token),
    orderHash: order.marketplaceId,
    summary: [
      `Accept the offer of ${orderPrice(order)} from ${shorten(order.makerAddress)} for ${label(token)} on ${NETWORK_LABEL}.`,
      "Signing sells the property: the token goes to the buyer and the USDC, less the marketplace fee shown on the sign page, comes to this wallet when the sale settles onchain.",
      "If the wallet has not yet allowed the marketplace to transfer its Fabrica tokens, the sign page asks for that approval first.",
      ...(IS_MAINNET ? ["A sale transfers the beneficial interest in the trust that holds the land and can trigger tax events."] : []),
    ],
    warnings,
    link: id => signLink(token.tokenId, { action: "accept", order: order.marketplaceId }, id),
  };
}

export async function prepareBuy(args: WithSigner<OrderActionArgs>): Promise<Prepared | Blocked> {
  const loaded = await loadOrder(args);
  if ("error" in loaded) return loaded;
  const { token, order } = loaded;
  const voidBlock = voidRefusal(token.score);
  if (voidBlock) return voidBlock;
  const now = Date.now();
  if (order.side !== "sell") return { error: `Order ${args.orderHash} is an offer, not a listing; accept_land_offer takes an offer.` };
  if (!isLiveOrder(order, now)) return { error: `The listing ${args.orderHash} is no longer open (${order.status}).` };
  if (order.encumbrance && !order.encumbrance.buyable) {
    return { error: `This listing cannot be bought right now: the property is collateral for a loan and the payoff is not ready (${order.encumbrance.blockReason ?? "unknown reason"}). get_land_order_book explains each listing's state.` };
  }
  const reserved = order.restrictedToAddresses?.length ? order.restrictedToAddresses : null;
  const mayBuy = (address: string) => !same(order.makerAddress, address) && (!reserved || reserved.some(r => same(r, address)));
  const picked = pickSigner(args.wallet, mayBuy, reserved ? `the listing is reserved for and did not make it` : "did not make the listing", reserved ? `this listing is reserved for ${reserved.map(shorten).join(", ")}.` : "a seller cannot buy their own listing.");
  if ("error" in picked) return picked;
  const { wallet } = picked;
  if (same(order.makerAddress, wallet)) return { error: "This wallet made the listing; it cannot buy its own listing." };
  if (reserved && !reserved.some(address => same(address, wallet))) {
    return { error: `This listing is reserved for ${reserved.map(shorten).join(", ")}; wallet ${shorten(wallet)} cannot buy it.` };
  }
  const warnings: SignRequestWarning[] = [...picked.chosen, ...expiringSoon(order, now)];
  const dollars = Number.parseFloat(order.usdPrice ?? "");
  if (Number.isFinite(dollars)) warnings.push(...priceWarning(dollars, token, "price"));
  if (order.disclosurePackage?.length) warnings.push({ level: "info", message: `The seller attached ${order.disclosurePackage.length} disclosure document${order.disclosurePackage.length === 1 ? "" : "s"}; the sign page shows them before buying: ${order.disclosurePackage.map(d => d.name).join(", ")}.` });
  if (order.encumbrance) warnings.push({ level: "info", message: "The property is collateral for a loan that the purchase pays off at settlement; the buyer receives it free of the loan." });
  warnings.push({ level: "info", message: PAY_IN_DOLLARS_LINE });
  return {
    action: "buy_land",
    kind: "transaction",
    wallet,
    property: propertyOf(token),
    orderHash: order.marketplaceId,
    summary: [
      `Buy ${label(token)} for ${orderPrice(order)} on ${NETWORK_LABEL}, from ${shorten(order.makerAddress)}.`,
      "Signing sends an onchain transaction from this wallet: the USDC goes to the seller and the token comes to this wallet. The wallet pays the network fee.",
      "If the wallet has not yet allowed the marketplace to use its USDC, the sign page asks for that approval first.",
      ...(IS_MAINNET ? ["The buyer becomes the holder of the beneficial interest in the trust that holds the land, with the obligations tied to it (property taxes among them)."] : []),
    ],
    warnings,
    link: id => signLink(token.tokenId, { action: "buy", order: order.marketplaceId }, id),
  };
}

type CancelChecked = { token: SignContextToken; order: SignContextOrder; wallet: string; chosen: SignRequestWarning[] };

/** The checks every cancellation goes through: the order is open, and the wallet made it. */
async function checkCancel(args: WithSigner<OrderActionArgs>): Promise<CancelChecked | Blocked> {
  // A listing on a property still being added can be canceled; buying it or accepting on it cannot.
  const loaded = await loadOrder(args, { whileAdding: true });
  if ("error" in loaded) return loaded;
  const { token, order } = loaded;
  if (!isLiveOrder(order, Date.now()) || order.status === "pending") return { error: `Order ${args.orderHash} is no longer open (${order.status}${hasEnded(order.endTime, Date.now()) ? ", past its end time" : ""}), so there is nothing to cancel.` };
  const picked = pickSigner(args.wallet, address => same(order.makerAddress, address), `made this ${order.side === "sell" ? "listing" : "offer"}`, `order ${args.orderHash} was made by ${shorten(order.makerAddress)}, and only its maker can cancel it.`);
  if ("error" in picked) return picked;
  const { wallet } = picked;
  if (!same(order.makerAddress, wallet)) return { error: `Order ${args.orderHash} was made by ${shorten(order.makerAddress)}; only its maker can cancel it.` };
  return { token, order, wallet, chosen: picked.chosen };
}

function buildCancel({ token, order, wallet, chosen }: CancelChecked): Prepared {
  const what = order.side === "sell" ? "listing" : "offer";
  return {
    action: "cancel_land_order",
    kind: "offchain",
    wallet,
    property: propertyOf(token),
    orderHash: order.marketplaceId,
    summary: [
      `Cancel the ${what} of ${orderPrice(order)} on ${label(token)}.`,
      `Confirming on the sign page (signed in with this wallet) takes the ${what} off the marketplace. No transaction and no network fee.`,
    ],
    warnings: chosen,
    link: id => signLink(token.tokenId, { action: "cancel", order: order.marketplaceId }, id),
  };
}

export async function prepareCancel(args: WithSigner<OrderActionArgs>): Promise<Prepared | Blocked> {
  const checked = await checkCancel(args);
  return "error" in checked ? checked : buildCancel(checked);
}

/** A listing the owner has not confirmed yet (no signature): it exists only in the API, so the API takes it down. */
export function isUnconfirmed(order: Pick<SignContextOrder, "signature">): boolean {
  return order.signature === null || order.signature === undefined;
}

/**
 * cancel_land_order. A listing or offer the person signed is canceled through the sign page. A
 * listing the owner has not confirmed yet is taken down in the API as the connected person
 * (listing:write); without that grant the answer says so, since the sign page cannot take it down.
 */
export async function cancelOrder(args: WithSigner<OrderActionArgs>, account?: AccountAuth) {
  const checked = await checkCancel(args);
  if ("error" in checked) return checked;
  if (!isUnconfirmed(checked.order)) return issue(buildCancel(checked));
  const { token, order, chosen } = checked;
  if (!account) return { error: `This listing has not been confirmed by its owner yet, so it is taken down in the owner's account, not on the sign page: sign in to Fabrica in this client with "${LISTING_GRANT}" granted and call cancel_land_order again, or take it down on the property page.`, propertyLink: token.propertyLink };
  if (!hasScope(account, "listing:write")) return { error: `This listing has not been confirmed by its owner yet, so it is taken down in the owner's account, not on the sign page. This connection was not granted "${LISTING_GRANT}": reconnect Fabrica and approve it, then call cancel_land_order again, or take it down on the property page.`, propertyLink: token.propertyLink };
  let canceled: ListedOrder;
  try {
    canceled = await cancelOrderAs(account, order.marketplaceId);
  } catch (error) {
    return refused(error, "take the listing down");
  }
  return {
    network: NETWORK_LABEL,
    status: `Taken down. The listing of ${orderPrice(order)} on ${label(token)} is off the marketplace. Nothing was signed and no transaction was sent.`,
    listing: listedOrder(canceled),
    property: propertyOf(token),
    warnings: chosen,
    nextSteps: ["get_land_order_book shows the property's listings and offers; list_land_for_sale lists it again."],
  };
}

export const makeOffer = async (args: WithSigner<MakeOfferArgs>) => issue(await prepareOffer(args));
export const acceptOffer = async (args: WithSigner<OrderActionArgs>) => issue(await prepareAccept(args));
export const buy = async (args: WithSigner<OrderActionArgs>) => issue(await prepareBuy(args));

// --- results: what the sign page reports, and what the order book shows ---

/** Seconds resolution: the API's order start times carry no milliseconds. */
function createdSecond(record: SignRequest): number {
  return Math.floor(Date.parse(record.createdAt) / 1000) * 1000;
}

/** The order this request asked for: from the wallet, on the requested side and price, started after the request. */
function isRequestedOrder(record: SignRequest, order: SignContextOrder): boolean {
  if (!record.order) return false;
  return order.side === record.order.side && same(order.makerAddress, record.wallet) && order.price === record.order.price && Date.parse(order.startTime) >= createdSecond(record);
}

/** The order that accepting an offer creates: the wallet's sell order reserved for the offer's maker, made after the request. */
function isAcceptingOrder(record: SignRequest, token: SignContextToken, order: SignContextOrder): boolean {
  const offer = record.orderHash ? findOrder(token, record.orderHash) : null;
  return !!offer && order.side === "sell" && same(order.makerAddress, record.wallet) && Date.parse(order.startTime) >= createdSecond(record)
    && (order.restrictedToAddresses ?? []).some(address => same(address, offer.makerAddress));
}

/** TransferSingle(address,address,address,uint256,uint256) */
const TRANSFER_SINGLE = "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62";

/**
 * Whether the receipt moves the whole listing into the request's wallet: TransferSingle events on the
 * property's contract and token that, net of any moved back out in the same transaction, bring the
 * wallet at least the listing's supply. A zero or partial transfer does not count.
 *
 * It does not prove the transaction filled this particular order. Callers only pass the hash the order
 * book records as this listing's fill (verifyResult checks the match first, observe needs a filled
 * order with that hash), so a delivery in that transaction is taken as the purchase.
 */
function deliversTo(record: SignRequest, logs: ReadonlyArray<{ address: string; topics?: string[]; data?: string }>, supply: string | null | undefined): boolean {
  const tokenId = record.property?.tokenId;
  const contract = record.property?.contractAddress;
  if (!tokenId || !contract) return false;
  let expected: bigint;
  let id: bigint;
  try {
    expected = BigInt(supply ?? "1");
    id = BigInt(tokenId);
  } catch {
    return false;
  }
  if (expected < 1n) return false;
  let received = 0n;
  for (const log of logs) {
    const topics = log.topics ?? [];
    const data = log.data ?? "";
    if (!same(log.address, contract) || topics[0]?.toLowerCase() !== TRANSFER_SINGLE || !topics[2] || !topics[3]) continue;
    if (!/^0x[0-9a-fA-F]{128}$/.test(data)) continue;
    if (BigInt(`0x${data.slice(2, 66)}`) !== id) continue;
    const value = BigInt(`0x${data.slice(66, 130)}`);
    if (same(`0x${topics[3].slice(-40)}`, record.wallet)) received += value;
    if (same(`0x${topics[2].slice(-40)}`, record.wallet)) received -= value;
  }
  return received >= expected;
}

/**
 * A transaction that succeeded and, for a purchase, was the buyer's: sent by the request's wallet,
 * or, for a purchase paid in dollars (sent by the card or bank payment's processor), one that
 * delivers the whole listing to the request's wallet.
 */
async function transactionFills(record: SignRequest, hash: string, supply?: string | null): Promise<boolean> {
  const [transaction, receipt] = await Promise.all([getTransaction(hash), getTransactionReceipt(hash)]);
  if (!transaction || receipt?.status !== "0x1") return false;
  return record.action !== "buy_land" || same(transaction.from, record.wallet) || deliversTo(record, receipt.logs ?? [], supply);
}

/**
 * What the order book says happened to a request, or null when it shows nothing yet. Offers and
 * listings: a live order from the wallet at the requested price, started after the request.
 * Cancel: the named order is canceled. Buy: the listing was filled by a transaction from this
 * wallet. Accept: the offer was filled by a successful transaction.
 */
export async function observe(record: SignRequest, token: SignContextToken): Promise<{ orderHash: string; transactionHash?: string } | null> {
  const now = Date.now();
  if (record.action === "make_land_offer" || record.action === "list_land_for_sale") {
    const orders = record.action === "make_land_offer" ? token.marketplaceBids : token.marketplaceListings;
    const match = liveOrders(orders, now).find(order => isRequestedOrder(record, order));
    return match ? { orderHash: match.marketplaceId } : null;
  }
  if (!record.orderHash) return null;
  const order = findOrder(token, record.orderHash);
  if (!order) return null;
  if (record.action === "cancel_land_order") return order.status === "canceled" ? { orderHash: order.marketplaceId } : null;
  if (order.status !== "filled" || !order.matchTransactionHash) return null;
  return await transactionFills(record, order.matchTransactionHash, order.supply) ? { orderHash: order.marketplaceId, transactionHash: order.matchTransactionHash } : null;
}

const LOAN_ACTIONS: ReadonlySet<SignRequest["action"]> = new Set(["borrow_against_land", "repay_loan_against_land", "repay_land_loan"]);

/** Borrow and repay are loans, not orders: they complete when the token's loans show them. */
export function isLoanAction(record: SignRequest): boolean {
  return LOAN_ACTIONS.has(record.action);
}

/** A pool loan on the terms the request asked for: the principal to the cent and the loan length. */
function hasRequestedTerms(record: SignRequest, loan: LoanContextLoan): boolean {
  if (loan.loanProvider !== "PoolLending") return false;
  const { amountUsd, durationDays } = record.loan ?? {};
  if (amountUsd !== undefined && Math.abs(Number(loan.principalScaled) - amountUsd) >= 0.005) return false;
  return durationDays === undefined || Number(loan.durationSeconds) === durationDays * 86_400;
}

/**
 * The loan a borrow or repay request is about, once the token's loans show it done. Borrow: an active
 * pool loan to this wallet on the requested terms, started after the request. Repay: the named loan, repaid.
 */
function findLoan(record: SignRequest, token: LoanContextToken): LoanContextLoan | null {
  const loans = token.loans ?? [];
  if (record.action === "borrow_against_land") {
    return loans.find(l => l.loanStatus === "Active" && same(l.borrower.address, record.wallet) && Date.parse(l.startTime) >= createdSecond(record) && hasRequestedTerms(record, l)) ?? null;
  }
  if (record.action === "repay_loan_against_land" || record.action === "repay_land_loan") {
    const loan = loans.find(l => l.loanId === record.loan?.loanId);
    return loan?.loanStatus === "Repaid" ? loan : null;
  }
  return null;
}

/** What the token's loans say happened to a borrow or repay request, or null when they show nothing yet. */
export function observeLoan(record: SignRequest, token: LoanContextToken): { loanId: string } | null {
  const loan = findLoan(record, token);
  return loan ? { loanId: loan.loanId } : null;
}

/**
 * A borrow or repay result holds when the transaction succeeded, was sent by the request's wallet after
 * the request was made, touched the loan's contract, and the token's loans show the request done.
 */
async function verifyLoanResult(record: SignRequest, result: SignResult): Promise<{ ok: true; loanId: string } | { ok: false; reason: string }> {
  if (!("transactionHash" in result)) return { ok: false, reason: `A ${record.action} sign request completes with a transaction, not an order hash.` };
  const [transaction, receipt] = await Promise.all([getTransaction(result.transactionHash), getTransactionReceipt(result.transactionHash)]);
  if (!transaction || receipt?.status !== "0x1" || !same(transaction.from, record.wallet)) return { ok: false, reason: "The transaction did not succeed, or was not sent by the request's wallet." };
  const minedAt = await getBlockTimestamp(receipt.blockNumber);
  if (minedAt === null || minedAt < createdSecond(record)) return { ok: false, reason: "The transaction was mined before this sign request was made." };
  if (!record.property) return { ok: false, reason: "The sign request names no property." };
  const loan = findLoan(record, await getLoanContext({ tokenId: record.property.tokenId }));
  if (!loan) return { ok: false, reason: "The property's loans do not show this request as done (yet)." };
  const topics = loanIdTopics(loan.loanId);
  const namesLoan = (receipt.logs ?? []).some(log => same(log.address, loan.loanContract) && (log.topics ?? []).some(topic => topics.includes(topic.toLowerCase())));
  return namesLoan ? { ok: true, loanId: loan.loanId } : { ok: false, reason: "The transaction did not originate or repay this loan." };
}

/**
 * The pool's LoanOriginated and LoanRepaid events index the loan receipt hash. The API reports that
 * hash as a decimal loan id read in the opposite byte order, so match either order.
 */
function loanIdTopics(loanId: string): string[] {
  let hex: string;
  try {
    hex = BigInt(loanId).toString(16).padStart(64, "0");
  } catch {
    return [];
  }
  if (hex.length !== 64) return [];
  const reversed = hex.match(/../g)!.reverse().join("");
  return [`0x${hex}`, `0x${reversed}`];
}

export const signResultSchema = z.union([
  z.object({ orderHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) }).strict(),
  z.object({ transactionHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) }).strict(),
]);
export type SignResult = z.infer<typeof signResultSchema>;

/**
 * Check a result the sign page reports against the API and the chain; a reason when it does not hold.
 * A transaction counts only when it is the one that filled the request's order and it succeeded.
 */
export async function verifyResult(record: SignRequest, result: SignResult): Promise<{ ok: true; loanId?: string } | { ok: false; reason: string }> {
  if (isPoolAction(record)) {
    if (!("transactionHash" in result)) return { ok: false, reason: `A ${record.action} sign request completes with a transaction, not an order hash.` };
    return verifyPoolResult(record, result.transactionHash);
  }
  if (!record.property) return { ok: false, reason: "The sign request names no property." };
  if (isLoanAction(record)) return verifyLoanResult(record, result);
  if (isOwnerAction(record)) return verifyOwnerResult(record, result);
  const token = await getSignContext({ tokenId: record.property.tokenId });
  if ("transactionHash" in result) {
    if (record.action !== "buy_land" && record.action !== "accept_land_offer") return { ok: false, reason: `A ${record.action} sign request completes with an order hash, not a transaction.` };
    const order = record.orderHash ? findOrder(token, record.orderHash) : null;
    if (!order || order.status !== "filled" || !same(order.matchTransactionHash, result.transactionHash)) return { ok: false, reason: "The order book does not show this transaction filling the request's order (yet)." };
    return await transactionFills(record, result.transactionHash, order.supply) ? { ok: true } : { ok: false, reason: "The transaction did not succeed, or was not sent by the request's wallet." };
  }
  const order = findOrder(token, result.orderHash);
  if (!order) return { ok: false, reason: "No order with that hash on this property." };
  const named = same(order.marketplaceId, record.orderHash);
  const holds = (() => {
    switch (record.action) {
      case "make_land_offer":
      case "list_land_for_sale": return isRequestedOrder(record, order);
      case "accept_land_offer": return isAcceptingOrder(record, token, order);
      case "buy_land": return false;
      case "cancel_land_order": return named && order.status === "canceled";
      default: return false;
    }
  })();
  return holds ? { ok: true } : { ok: false, reason: `The order does not show this ${record.action} as done.` };
}

// --- get_sign_request ---

export const getSignRequestInput = {
  id: z.string().describe("The sign request id (sr_...) a prepare tool returned"),
};
export type GetSignRequestArgs = ArgsOf<typeof getSignRequestInput>;

/** `account`: the connected person, when signed in. With portfolio:read, a dollar payment is read as them. */
export async function getSignRequest({ id }: GetSignRequestArgs, account?: AccountAuth) {
  const store = getSignRequestStore();
  if (!store) return { error: "Sign requests are not configured on this server yet." };
  let record: SignRequest | null;
  try {
    record = await store.get(id);
  } catch (e) {
    return { error: `Could not read the sign request: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!record) return { error: `No sign request ${id}: the id is unknown. get_land_order_book shows what was signed.` };
  const expired = record.status === "pending" && isExpired(record);
  // An expired link can no longer be signed, so nothing that happens after it is this request's,
  // except a purchase or payoff paid in dollars on the sign page: that payment clears days after
  // the link expires. A purchase is followed while the record is kept: its listing fills once, and
  // only a delivery of the whole listing to this wallet completes it, which holds even when a bank
  // transfer has settled (and left the payment list) before anyone asked. A payoff is followed only
  // once its payment was seen, so an expired one cannot take a loan a later request pays off.
  const followsPayment = paysInDollars(record.action);
  const paymentReader = account && hasScope(account, "portfolio:read") ? account : undefined;
  let payment = record.status === "pending" && followsPayment ? await findDollarPayment(record, paymentReader).catch(() => null) : null;
  if (payment && !payment.failed && !record.paymentSeenAt) record = await store.markPaymentSeen(record).catch(() => record as SignRequest);
  const followsPastExpiry = record.action === "buy_land" || !!record.paymentSeenAt;
  if (record.status === "pending" && (!expired || followsPastExpiry)) {
    try {
      if (isPoolAction(record)) {
        const transactionHash = await observePool(record);
        if (transactionHash) record = await store.complete(record, { transactionHash });
      } else if (record.property && isOwnerAction(record)) {
        if (observeOwner(record, await getSignContext({ tokenId: record.property.tokenId }))) record = await store.complete(record, {});
      } else if (record.property) {
        const tokenId = record.property.tokenId;
        const seen = isLoanAction(record)
          ? observeLoan(record, await getLoanContext({ tokenId }))
          : await observe(record, await getSignContext({ tokenId }));
        if (seen && (!("loanId" in seen) || await store.claimLoan(record, seen.loanId))) record = await store.complete(record, seen);
      }
    } catch {
      // The order book check is best effort; the stored state still answers.
    }
  }
  // Still pending: a card, bank transfer or wire payment the person started on the sign page.
  if (record.status !== "pending") payment = null;
  const clearing = !!payment && !payment.failed;
  // A payment an earlier lookup saw, which this lookup cannot read (hidden from this reader, or the
  // API did not answer), may still be clearing: its state is unknown, not unsigned.
  const unreadPaymentSeenAt = record.status === "pending" && !payment ? record.paymentSeenAt : undefined;
  const paidFor = record.action === "buy_land" ? "purchase" : "payoff";
  return {
    network: NETWORK_LABEL,
    id: record.id,
    status: record.status === "completed" ? "completed" : clearing ? "payment_clearing" : unreadPaymentSeenAt ? "payment_unknown" : expired ? "expired" : record.status,
    action: record.action,
    ...(record.property ? { property: record.property } : {}),
    ...(record.pool ? { pool: { address: record.pool.address, tick: record.pool.tick, amountUsd: record.pool.amountUsd, wholePosition: record.pool.wholePosition, link: record.pool.link } } : {}),
    wallet: record.wallet,
    summary: record.summary,
    signLink: record.signLink,
    expiresAt: record.expiresAt,
    ...(record.result ? { result: record.result } : {}),
    ...(payment ? { payment } : {}),
    note: record.status === "completed"
      ? isPoolAction(record)
        ? "Signed. The pool shows the deposit or the withdrawal request; the pool page (pool.link) shows the position and any withdrawal waiting in the queue."
        : isOwnerAction(record)
          ? "Signed. get_land_property shows the property as it is now."
        : isLoanAction(record)
        ? "Signed. get_loan_against_land shows the loan's state and payoff."
        : "Signed. get_land_order_book shows the order; a transaction hash can be followed with get_transaction_status."
      : payment
        ? payment.failed
          ? `The ${payment.method ?? "dollar"} payment${payment.totalUsd ? ` of ${payment.totalUsd}` : ""} did not go through (${payment.stage}). Nothing was bought or paid off; ${expired ? "prepare a new request to try again" : "the sign link is still open to try again"}.${payment.incomplete ? INCOMPLETE_PAYMENT_LINE : ""}`
          : `Paid ${payment.method ? `by ${payment.method}` : "in dollars"}${payment.totalUsd ? `, ${payment.totalUsd}` : ""}: ${payment.stage}${payment.expectedBy ? `, expected by ${payment.expectedBy.slice(0, 10)}` : ""}. The ${paidFor} completes once the payment clears; get_sign_request shows it then.${payment.incomplete ? INCOMPLETE_PAYMENT_LINE : ""}`
      : unreadPaymentSeenAt
        ? `A dollar payment for this ${paidFor} was seen on ${unreadPaymentSeenAt.slice(0, 10)}, and this lookup cannot read it: it may still be clearing. Signed in with portfolio:read as the paying account, get_sign_request shows its stage; it shows the ${paidFor} once it completes.`
      : expired
        ? `Expired unsigned: links stay open for ${SIGN_REQUEST_TTL_SECONDS / 60} minutes. Prepare a new one to continue.`
        : isPoolAction(record)
          ? "Not signed yet. The person has not finished on the sign page, or the transaction is not mined yet."
          : isOwnerAction(record)
            ? "Not signed yet. The person has not finished on the sign page, or the change has not reached the API yet."
          : isLoanAction(record)
          ? "Not signed yet. The person has not finished on the sign page, or the loan has not reached the API yet."
          : "Not signed yet. The person has not finished on the sign page, or the order has not reached the order book.",
  };
}

// --- the sign page's view (contract agreed with the sign page) ---

type PageAction = "offer" | "list" | "accept" | "buy" | "cancel" | "borrow" | "repay" | "transfer" | "trust" | "describe" | "media" | "deposit" | "withdraw";

const PAGE_ACTIONS: Record<SignRequest["action"], PageAction> = {
  make_land_offer: "offer",
  list_land_for_sale: "list",
  accept_land_offer: "accept",
  buy_land: "buy",
  cancel_land_order: "cancel",
  borrow_against_land: "borrow",
  repay_loan_against_land: "repay",
  repay_land_loan: "repay",
  transfer_land: "transfer",
  update_trust_agreement: "trust",
  update_land_description: "describe",
  update_land_photos: "media",
  deposit_to_lending_pool: "deposit",
  withdraw_from_lending_pool: "withdraw",
};

/**
 * The Soil page action for a record. buy_land links used "accept" before Soil had "buy"; a record
 * made then keeps "accept" so it still matches the link it was sent with. Remove a day after deploy.
 */
function pageAction(record: SignRequest): PageAction {
  if (record.action === "buy_land" && /[?&]action=accept(&|$)/.test(record.signLink)) return "accept";
  return PAGE_ACTIONS[record.action];
}

/** What GET /sign-requests/{id} returns: the sign page's shape, plus the tool name, kind, warnings, status and result. */
export function signPageView(record: SignRequest) {
  const order = record.order;
  const orderExpiry = order ? new Date(Date.parse(record.createdAt) + order.durationDays * DAY_MS).toISOString() : undefined;
  return {
    id: record.id,
    action: pageAction(record),
    tool: record.action,
    kind: record.kind,
    network: record.network,
    chainId: record.chainId,
    ...(record.property ? { tokenId: record.property.tokenId, contractAddress: record.property.contractAddress, propertyName: record.property.name } : {}),
    ...(record.pool ? { poolAddress: record.pool.address } : {}),
    maker: record.wallet,
    params: {
      ...(record.action === "make_land_offer" && order ? { amountUsd: Number(order.priceUsd), expiresAt: orderExpiry, durationDays: order.durationDays } : {}),
      ...(record.action === "list_land_for_sale" && order ? { priceUsd: Number(order.priceUsd), expiresAt: orderExpiry, durationDays: order.durationDays } : {}),
      ...(record.orderHash ? { orderId: record.orderHash } : {}),
      ...(record.loan?.amountUsd !== undefined ? { amountUsd: record.loan.amountUsd } : {}),
      ...(record.loan?.durationDays !== undefined ? { durationDays: record.loan.durationDays } : {}),
      ...(record.loan?.loanId !== undefined ? { loanId: record.loan.loanId } : {}),
      ...(record.owner?.recipient ? { recipient: record.owner.recipient } : {}),
      ...(record.owner?.description !== undefined ? { description: record.owner.description } : {}),
      ...(record.pool ? { tick: record.pool.tick, amountUsd: record.pool.amountUsd, wholePosition: record.pool.wholePosition } : {}),
    },
    summary: record.summary.join(" "),
    summaryLines: record.summary,
    warnings: record.warnings,
    status: record.status,
    ...(record.result ? { result: record.result } : {}),
    signLink: record.signLink,
    payload: record.payload,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
  };
}
