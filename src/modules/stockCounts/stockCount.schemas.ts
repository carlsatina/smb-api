import { StockCountCategory } from '@prisma/client';
import { z } from 'zod';

// The round trip rejects dates that match the pattern but don't exist (2026-02-31).
const dateString = z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.')
    .refine((value) => {
        const parsed = new Date(`${value}T00:00:00.000Z`);
        return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
    }, 'Not a real date.');

export const dailyStockQuerySchema = z.object({
    date: dateString.optional(),
    category: z.nativeEnum(StockCountCategory).default(StockCountCategory.RAW_MATERIAL),
});

export const saveStockCountSchema = z.object({
    date: dateString,
    category: z.nativeEnum(StockCountCategory),
    note: z.string().trim().max(500).nullable().optional(),
    counts: z
        .array(
            z.object({
                itemId: z.string().min(1),
                countedQty: z.number().finite().nonnegative(),
            })
        )
        .min(1, 'Count at least one item.')
        .max(500),
});

export const resolveLineSchema = z.object({
    note: z.string().trim().max(500).nullable().optional(),
});

export const discrepancyQuerySchema = z.object({
    from: dateString,
    to: dateString,
});
