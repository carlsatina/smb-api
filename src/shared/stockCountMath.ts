import { MovementType, StockCountCategory } from '@prisma/client';

const EPSILON = 1e-9;

export const roundQty = (value: number) => Math.round(value * 10000) / 10000;

/**
 * A count is a discrepancy when the gap that is new since the last count is
 * bigger than BOTH the percentage of what was expected and the item's minimum
 * quantity. Percentage alone flags trivial misses on small numbers (3 of 4 cups
 * is 25%); a quantity alone means nothing across units (5 g vs 5 boxes).
 *
 * Supplies are never flagged: nothing deducts them automatically, so a shortfall
 * is simply what was used.
 */
export const isCountFlagged = (input: {
    category: StockCountCategory;
    newVariance: number;
    baselineQty: number;
    thresholdPct: number;
    thresholdMinQty: number;
}) => {
    if (input.category === StockCountCategory.SUPPLY) return false;
    const gap = Math.abs(input.newVariance);
    if (gap < EPSILON) return false;
    const pctLimit = (Math.abs(input.baselineQty) * input.thresholdPct) / 100;
    return gap > pctLimit + EPSILON && gap > input.thresholdMinQty + EPSILON;
};

/** Effective threshold: the item's override, else the store default; no minimum unless set. */
export const resolveThreshold = (
    storePct: number,
    itemPct: number | null | undefined,
    itemMinQty: number | null | undefined
) => ({
    thresholdPct: itemPct ?? storePct,
    thresholdMinQty: itemMinQty ?? 0,
});

const DELIVERED: MovementType[] = [MovementType.PURCHASE_RECEIPT, MovementType.TRANSFER_IN];
const USED: MovementType[] = [
    MovementType.SALE,
    MovementType.USAGE,
    MovementType.WASTE,
    MovementType.REFUND,
    MovementType.VOID,
];

export type DayBuckets = { deliveredQty: number; usedQty: number; otherQty: number };

/**
 * Splits a day's movements into what came in, what was used (sales net of
 * refunds/voids, logged usage, waste — as a positive number) and everything else
 * (adjustments, transfers out), so start + delivered − used + other = end.
 */
export const bucketMovements = (rows: Array<{ type: MovementType; qty: number }>): DayBuckets => {
    let delivered = 0;
    let used = 0;
    let other = 0;
    rows.forEach((row) => {
        if (DELIVERED.includes(row.type)) delivered += row.qty;
        else if (USED.includes(row.type)) used -= row.qty;
        else other += row.qty;
    });
    return { deliveredQty: roundQty(delivered), usedQty: roundQty(used), otherQty: roundQty(other) };
};

/** YYYY-MM-DD plus `days`, on the calendar (no timezone involved). */
export const addDays = (date: string, days: number) => {
    const [year, month, day] = date.split('-').map(Number);
    return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
};
