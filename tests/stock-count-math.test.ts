import { describe, expect, it } from 'vitest';
import { MovementType, StockCountCategory } from '@prisma/client';
import { addDays, bucketMovements, isCountFlagged, resolveThreshold } from '../src/shared/stockCountMath';

const flag = (newVariance: number, baselineQty: number, thresholdPct = 5, thresholdMinQty = 0, category: StockCountCategory = StockCountCategory.RAW_MATERIAL) =>
    isCountFlagged({ category, newVariance, baselineQty, thresholdPct, thresholdMinQty });

describe('isCountFlagged', () => {
    it('flags a gap above the percentage when there is no minimum', () => {
        expect(flag(-4, 50)).toBe(true); // 8% > 5%
        expect(flag(-2, 50)).toBe(false); // 4%
        expect(flag(-2.5, 50)).toBe(false); // exactly 5% is within tolerance
    });

    it('flags surpluses as well as shortfalls', () => {
        expect(flag(4, 50)).toBe(true);
    });

    it('needs both the percentage and the minimum quantity to be exceeded', () => {
        expect(flag(-1, 4, 5, 2)).toBe(false); // 25%, but only 1 unit
        expect(flag(-3, 4, 5, 2)).toBe(true);
        expect(flag(-3, 1000, 5, 2)).toBe(false); // 3 units, but 0.3%
    });

    it('never flags a zero gap, and any gap when nothing was expected', () => {
        expect(flag(0, 0)).toBe(false);
        expect(flag(1, 0)).toBe(true);
    });

    it('never flags supplies', () => {
        expect(flag(-40, 50, 5, 0, StockCountCategory.SUPPLY)).toBe(false);
    });
});

describe('resolveThreshold', () => {
    it('prefers the item override and defaults the minimum to 0', () => {
        expect(resolveThreshold(5, null, null)).toEqual({ thresholdPct: 5, thresholdMinQty: 0 });
        expect(resolveThreshold(5, 10, 3)).toEqual({ thresholdPct: 10, thresholdMinQty: 3 });
        expect(resolveThreshold(5, 0, null)).toEqual({ thresholdPct: 0, thresholdMinQty: 0 });
    });
});

describe('bucketMovements', () => {
    it('splits deliveries, usage (net of refunds) and other movements', () => {
        expect(
            bucketMovements([
                { type: MovementType.PURCHASE_RECEIPT, qty: 20 },
                { type: MovementType.TRANSFER_IN, qty: 5 },
                { type: MovementType.SALE, qty: -12 },
                { type: MovementType.REFUND, qty: 2 },
                { type: MovementType.WASTE, qty: -1 },
                { type: MovementType.STOCK_ADJUSTMENT, qty: -3 },
                { type: MovementType.TRANSFER_OUT, qty: -4 },
            ])
        ).toEqual({ deliveredQty: 25, usedQty: 11, otherQty: -7 });
    });
});

describe('addDays', () => {
    it('crosses month and year ends', () => {
        expect(addDays('2026-11-30', 1)).toBe('2026-12-01');
        expect(addDays('2027-01-01', -1)).toBe('2026-12-31');
    });
});
