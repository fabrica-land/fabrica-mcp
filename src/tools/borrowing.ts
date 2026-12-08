import { getToken, propertyLookupError } from "../clients/graphql.js";
import { LENDING_POOL_NAME, describeAppraisalBlock, formatLoanProvider, formatUsdc6, formatUsdcCeiling } from "../labels.js";
import { estimateFields, formatDurationDays, formatRawTokenAmount, formatTokenAmount, formatUnixTime, shortenAddress } from "../format.js";
import { describePoolOracle, zeroCapacityReasons } from "./valuation.js";
import { bindingConstraint, collateralPriceUsd, describeAppraisalDerivation, raiseLevers } from "./borrow-limits.js";
import { z } from "zod";
import { type ArgsOf, propertyRefInputs } from "./inputs.js";
import type { AccountAuth } from "../auth/token.js";
import { readAsViewer } from "./personal-view.js";

/** Pool loan amounts are raw USDC units (6 decimals). */
const POOL_CURRENCY_DECIMALS = 6;

export const getBorrowQuoteInput = {
  ...propertyRefInputs,
  amountUsd: z.number().positive().optional().describe("A loan amount in USD to test: toRaise then says what collateral price the pool's highest loan-to-value needs for it, and how much more pool liquidity it needs"),
};
export type GetBorrowQuoteArgs = ArgsOf<typeof getBorrowQuoteInput>;

/** `as`: the connected person once the person has signed in; the capacity is then read for them. */
export async function getBorrowQuote(args: GetBorrowQuoteArgs, as?: AccountAuth) {
  const { tokenId, slug, amountUsd } = args;
  if (!tokenId && !slug) {
    return { error: "Either tokenId or slug is required" };
  }
  try {
    const { value: token, view } = await readAsViewer(as, (viewer) => getToken({ tokenId, slug }, { poolOracle: true, as: viewer }));
    if (!token) {
      return { error: `No property found with ${tokenId ? `token ID ${tokenId}` : `slug ${slug}`}` };
    }
    const pool = token.poolLendingLiquidity;
    const activeLoans = token.loans?.filter(l => l.loanStatus === "Active") ?? [];
    const hasActiveLoan = activeLoans.length > 0 || parseInt(token.supplyUnderLoan || "0") > 0;
    const result: Record<string, unknown> = {
      tokenId: token.tokenId,
      name: token.name ?? token.vanityName,
      ...estimateFields(token.estimatedValue, token.pricing),
      hasActiveLoan,
      ...(view ? { viewer: view } : {}),
    };
    if (hasActiveLoan) {
      result.currentLoans = activeLoans.map(l => ({
        loanId: l.loanId,
        provider: formatLoanProvider(l.loanProvider),
        principal: formatTokenAmount(l.principalScaled, l.currencySymbol),
        apr: l.aprPercent !== null ? `${l.aprPercent.toFixed(1)}%` : null,
        maturityDate: l.maturityDate,
        borrower: shortenAddress(l.borrower?.address),
      }));
    }
    if (!pool) {
      const reason = `${LENDING_POOL_NAME} liquidity is not available right now. Try again for a live borrowing estimate.`;
      return { ...result, lendingPool: { name: LENDING_POOL_NAME, available: false, maxBorrow: null, reason }, summary: reason };
    }
    // Rounded down to whole USDC, the amount the text and the card show, so a ceiling under 1 USDC
    // reads as no capacity rather than "Up to 0 USDC".
    const capacity = Math.floor(Number.parseFloat(pool.maxPrincipalScaled));
    const hasCapacity = pool !== null && pool !== undefined && Number.isFinite(capacity) && capacity > 0;
    if (pool && hasCapacity) {
      result.lendingPool = {
        name: LENDING_POOL_NAME,
        available: true,
        // maxPrincipalScaled is whole USDC; maxPrincipalUsdc is raw 6-decimal units.
        maxBorrow: formatUsdcCeiling(pool.maxPrincipalScaled),
        durations: (pool.durations ?? []).map(d => formatDurationDays(d)),
        hasExistingLoan: pool.activeLoan !== null,
        ...(pool.activeLoan ? {
          existingLoan: {
            principal: formatRawTokenAmount(pool.activeLoan.principal, POOL_CURRENCY_DECIMALS, "USDC"),
            repayment: formatRawTokenAmount(pool.activeLoan.repayment, POOL_CURRENCY_DECIMALS, "USDC"),
            duration: formatDurationDays(pool.activeLoan.duration),
            maturity: formatUnixTime(pool.activeLoan.maturity),
          },
        } : {}),
        raw: {
          maxPrincipalUsdc: pool.maxPrincipalUsdc,
          durationsSeconds: pool.durations ?? [],
          ...(pool.activeLoan ? {
            existingLoan: {
              principal: pool.activeLoan.principal,
              repayment: pool.activeLoan.repayment,
              durationSeconds: pool.activeLoan.duration,
              maturityUnix: pool.activeLoan.maturity,
            },
          } : {}),
        },
      };
    } else {
      const reasons = zeroCapacityReasons(pool);
      result.lendingPool = {
        name: LENDING_POOL_NAME,
        available: false,
        reason: pool
          ? `The ${LENDING_POOL_NAME} currently shows no borrowing capacity for this property`
          : `No ${LENDING_POOL_NAME} liquidity available for this property`,
        ...(pool ? { reasons: reasons.length > 0 ? reasons : ["The API reports no borrowing capacity and states no specific reason."] } : {}),
      };
    }
    const appraisalBlock = describeAppraisalBlock(pool?.appraisalBlockReason);
    if (appraisalBlock) result.appraisalBlock = appraisalBlock;
    if (pool) {
      const oracleReasons = zeroCapacityReasons(pool).filter(r => r !== appraisalBlock);
      result.limits = bindingConstraint({
        maxBorrowUsd: hasCapacity ? capacity : 0,
        hasActiveLoan: hasActiveLoan || pool.activeLoan !== null,
        taxBlocked: appraisalBlock !== null,
        oracleReasons,
        pools: pool.pools ?? [],
      });
    }
    const toRaise = raiseLevers({
      maxBorrowUsd: hasCapacity ? capacity : 0,
      hasActiveLoan: hasActiveLoan || (pool?.activeLoan ?? null) !== null,
      isPremint: token.isPremint,
      appraisalBlockReason: pool?.appraisalBlockReason,
      checks: token.scoringCheckResults ?? [],
      pricing: token.pricing,
      pools: pool?.pools ?? [],
      amountUsd,
    });
    if (toRaise.length > 0) result.toRaise = toRaise;
    if (pool?.pools && pool.pools.length > 0) {
      result.oracle = pool.pools.map(p => {
        // Only a signed quote is the API's appraisal; an onchain oracle price comes from the aggregator.
        const appraisal = p.pricing === "SignedQuote" && formatUsdc6(p.oracleValuation?.quote.price) !== null ? describeAppraisalDerivation(collateralPriceUsd(p), token.pricing) : null;
        return { ...describePoolOracle(p), ...(appraisal ? { appraisal } : {}) };
      });
    }
    result.summary = hasActiveLoan
      ? "This property already has an active loan. Additional borrowing may be limited."
      : pool && hasCapacity
        ? `Up to ${formatUsdcCeiling(pool.maxPrincipalScaled)} advertised by the ${LENDING_POOL_NAME}${result.limits && typeof result.limits === "object" && "limitedBy" in result.limits && result.limits.limitedBy === "pool_liquidity" ? ", which is all the pool has free to lend right now, not a verdict on the property's value" : ""}. This is an estimate; the amount and rate are set by a live quote when borrowing.`
        : "No borrowing options currently available for this property.";
    return result;
  } catch (e) {
    return { error: propertyLookupError(e, { tokenId, slug }, "get borrow quote") };
  }
}
