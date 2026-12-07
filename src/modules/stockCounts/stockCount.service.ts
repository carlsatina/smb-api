import {
    IngredientCategory,
    ItemType,
    MovementType,
    Prisma,
    ProductType,
    Role,
    StockCountCategory,
    StockCountLineStatus,
} from '@prisma/client';
import prisma from '../../../lib/prisma';
import { AppError } from '../../shared/errors';
import { appMetrics } from '../../shared/appMetrics';
import { toZonedDateString, zonedStartOfDay } from '../../shared/datetime';
import {
    effectivePermissions,
    parseMemberPermissionOverrides,
    parseRolePermissionOverrides,
} from '../../shared/permissions';
import {
    addDays,
    bucketMovements,
    isCountFlagged,
    resolveThreshold,
    roundQty,
} from '../../shared/stockCountMath';

/** Movements posted when a count is reconciled. Left out of "since last count" sums. */
export const STOCK_COUNT_REFERENCE = 'STOCK_COUNT';
export const STOCK_COUNT_NOTIFICATION = 'STOCK_COUNT_DISCREPANCY';

type Client = Prisma.TransactionClient | typeof prisma;

type CountItem = {
    itemType: ItemType;
    itemId: string;
    name: string;
    unit: string;
    active: boolean;
    unitCost: number | null;
    countVariancePct: number | null;
    countVarianceMinQty: number | null;
};

const num = (value: Prisma.Decimal | number | null | undefined) => (value == null ? 0 : Number(value));
const numOrNull = (value: Prisma.Decimal | null | undefined) => (value == null ? null : Number(value));

const CATEGORY_LABELS: Record<StockCountCategory, string> = {
    RAW_MATERIAL: 'Ingredients',
    PACKAGING: 'Packaging',
    SUPPLY: 'Supplies',
    PRODUCT: 'Products',
};

const itemTypeFor = (category: StockCountCategory) =>
    category === StockCountCategory.PRODUCT ? ItemType.PRODUCT : ItemType.INGREDIENT;

const toDbDate = (date: string) => new Date(`${date}T00:00:00.000Z`);
const fromDbDate = (date: Date) => date.toISOString().slice(0, 10);

const loadStore = async (storeId: string) => {
    const store = await prisma.store.findFirst({
        where: { id: storeId, deletedAt: null },
        select: { id: true, name: true, timezone: true, currency: true, countVariancePct: true, rolePermissions: true },
    });
    if (!store) throw new AppError('NOT_FOUND', 'Store not found', 404);
    return { ...store, timezone: store.timezone || 'Asia/Manila' };
};

/** The store's items for one count category. Inactive items only show up when asked for by id. */
const loadItems = async (
    storeId: string,
    category: StockCountCategory,
    options: { itemIds?: string[]; includeIds?: string[] } = {}
): Promise<CountItem[]> => {
    const idFilter = options.itemIds
        ? { id: { in: options.itemIds } }
        : { OR: [{ active: true }, { id: { in: options.includeIds ?? [] } }] };

    if (category === StockCountCategory.PRODUCT) {
        const products = await prisma.product.findMany({
            where: { storeId, deletedAt: null, type: ProductType.READY_MADE, ...idFilter },
            orderBy: { name: 'asc' },
        });
        return products.map((product) => ({
            itemType: ItemType.PRODUCT,
            itemId: product.id,
            name: product.name,
            unit: product.unit,
            active: product.active,
            unitCost: numOrNull(product.cost),
            countVariancePct: numOrNull(product.countVariancePct),
            countVarianceMinQty: numOrNull(product.countVarianceMinQty),
        }));
    }

    const ingredients = await prisma.ingredient.findMany({
        where: { storeId, deletedAt: null, category: category as IngredientCategory, ...idFilter },
        orderBy: { name: 'asc' },
    });
    return ingredients.map((ingredient) => ({
        itemType: ItemType.INGREDIENT,
        itemId: ingredient.id,
        name: ingredient.name,
        unit: ingredient.unit,
        active: ingredient.active,
        unitCost: num(ingredient.costPerUnit),
        countVariancePct: numOrNull(ingredient.countVariancePct),
        countVarianceMinQty: numOrNull(ingredient.countVarianceMinQty),
    }));
};

const sumStock = async (
    client: Client,
    storeId: string,
    itemType: ItemType,
    itemIds: string[],
    createdAt: Prisma.DateTimeFilter
) => {
    if (itemIds.length === 0) return new Map<string, number>();
    const rows = await client.inventoryMovement.groupBy({
        by: ['itemId'],
        where: { storeId, itemType, itemId: { in: itemIds }, createdAt },
        _sum: { qtyDelta: true },
    });
    return new Map(rows.map((row) => [row.itemId, num(row._sum.qtyDelta)]));
};

/** Today in the store's timezone, the day's bounds, and the instant a count on that day is taken at. */
const resolveDay = (date: string, timezone: string, now = new Date()) => {
    const today = toZonedDateString(now, timezone);
    const dayStart = zonedStartOfDay(date, timezone);
    const dayEnd = zonedStartOfDay(addDays(date, 1), timezone);
    const lastInstant = new Date(dayEnd.getTime() - 1);
    const countedAt = date === today ? now : lastInstant;
    return { today, dayStart, dayEnd, countedAt, isFuture: date > today };
};

/**
 * For each item, what the last count says should be on the shelf now: that
 * count's figure plus every movement since, except reconciliation adjustments
 * (those correct the system, not the shelf). Dismissed counts are skipped — the
 * person reconciling said they were miscounts. Items never counted before fall
 * back to system stock.
 */
const computeBaselines = async (
    tx: Client,
    storeId: string,
    itemType: ItemType,
    itemIds: string[],
    countedAt: Date,
    excludeCountId: string | null
) => {
    const previous = await tx.stockCountLine.findMany({
        where: {
            storeId,
            itemType,
            itemId: { in: itemIds },
            status: { not: StockCountLineStatus.DISMISSED },
            countedAt: { lt: countedAt },
            ...(excludeCountId ? { countId: { not: excludeCountId } } : {}),
        },
        orderBy: { countedAt: 'desc' },
        select: { itemId: true, countedQty: true, countedAt: true },
    });

    const latestByItem = new Map<string, { countedQty: number; countedAt: Date }>();
    previous.forEach((line) => {
        if (!latestByItem.has(line.itemId)) {
            latestByItem.set(line.itemId, { countedQty: num(line.countedQty), countedAt: line.countedAt });
        }
    });

    // Lines saved together share a timestamp, so this is one query per earlier save.
    const itemsBySince = new Map<number, string[]>();
    latestByItem.forEach((value, itemId) => {
        const key = value.countedAt.getTime();
        itemsBySince.set(key, [...(itemsBySince.get(key) ?? []), itemId]);
    });

    const baselines = new Map<string, number>();
    for (const [since, ids] of itemsBySince) {
        const rows = await tx.inventoryMovement.groupBy({
            by: ['itemId'],
            where: {
                storeId,
                itemType,
                itemId: { in: ids },
                createdAt: { gt: new Date(since), lte: countedAt },
                // `not` alone would also drop rows with no reference type.
                OR: [{ referenceType: null }, { referenceType: { not: STOCK_COUNT_REFERENCE } }],
            },
            _sum: { qtyDelta: true },
        });
        const moved = new Map(rows.map((row) => [row.itemId, num(row._sum.qtyDelta)]));
        ids.forEach((itemId) => {
            baselines.set(itemId, roundQty(latestByItem.get(itemId)!.countedQty + (moved.get(itemId) ?? 0)));
        });
    }
    return baselines;
};

/**
 * Reconciliation adjustments posted after `countedAt` that correct gaps measured
 * at or before it. They belong to the stock at `countedAt` even though they were
 * posted later, so a count saved for an earlier day doesn't ask for the same
 * correction twice. Corrections from later counts are left out.
 */
const correctionsAfter = async (
    tx: Client,
    storeId: string,
    itemType: ItemType,
    itemIds: string[],
    countedAt: Date
) => {
    const totals = new Map<string, number>();
    const movements = await tx.inventoryMovement.findMany({
        where: {
            storeId,
            itemType,
            itemId: { in: itemIds },
            referenceType: STOCK_COUNT_REFERENCE,
            createdAt: { gt: countedAt },
        },
        select: { itemId: true, qtyDelta: true, referenceId: true },
    });
    if (movements.length === 0) return totals;
    const sources = await tx.stockCountLine.findMany({
        where: { id: { in: movements.map((movement) => movement.referenceId!).filter(Boolean) } },
        select: { id: true, countedAt: true },
    });
    const sourceAt = new Map(sources.map((line) => [line.id, line.countedAt.getTime()]));
    movements.forEach((movement) => {
        const at = movement.referenceId ? sourceAt.get(movement.referenceId) : undefined;
        if (at !== undefined && at <= countedAt.getTime()) {
            totals.set(movement.itemId, (totals.get(movement.itemId) ?? 0) + num(movement.qtyDelta));
        }
    });
    return totals;
};

/** Owners and admins who can reconcile, other than the person who counted. */
const notificationRecipients = async (
    tx: Client,
    storeId: string,
    rolePermissions: Prisma.JsonValue,
    actorId: string
) => {
    const members = await tx.storeMember.findMany({
        where: {
            storeId,
            deletedAt: null,
            suspendedAt: null,
            role: { in: [Role.OWNER, Role.ADMIN] },
            userId: { not: actorId },
        },
        select: { userId: true, role: true, permissionOverrides: true },
    });
    const overrides = parseRolePermissionOverrides(rolePermissions);
    return members
        .filter((member) =>
            effectivePermissions(member.role, overrides, parseMemberPermissionOverrides(member.permissionOverrides)).includes(
                'inventory.manage'
            )
        )
        .map((member) => member.userId);
};

const formatMoney = (value: number, currency: string) => {
    try {
        return new Intl.NumberFormat('en-PH', { style: 'currency', currency }).format(value);
    } catch {
        return value.toFixed(2);
    }
};

const markNotificationsReadIfResolved = async (tx: Client, countId: string) => {
    const open = await tx.stockCountLine.count({
        where: { countId, flagged: true, status: StockCountLineStatus.OPEN },
    });
    if (open === 0) {
        await tx.notification.updateMany({
            where: { referenceId: countId, type: STOCK_COUNT_NOTIFICATION, readAt: null },
            data: { readAt: new Date() },
        });
    }
};

export const stockCountService = {
    /**
     * One day of one category. People without inventory.manage get a blind sheet:
     * item names, units and what they counted — never system figures, so a count
     * can't be copied from the screen.
     */
    getDaily: async (storeId: string, query: { date?: string; category: StockCountCategory }, canSeeSystem: boolean) => {
        const store = await loadStore(storeId);
        const now = new Date();
        const date = query.date ?? toZonedDateString(now, store.timezone);
        const { today, dayStart, dayEnd, isFuture } = resolveDay(date, store.timezone, now);
        if (isFuture) throw new AppError('INVALID_DATE', 'You can’t view a day that hasn’t happened yet.', 400);

        const itemType = itemTypeFor(query.category);
        const count = await prisma.stockCount.findUnique({
            where: { storeId_date_category: { storeId, date: toDbDate(date), category: query.category } },
            include: {
                countedBy: { select: { id: true, fullName: true, email: true } },
                lines: { include: { resolvedBy: { select: { id: true, fullName: true, email: true } } } },
            },
        });
        const lineByItem = new Map((count?.lines ?? []).map((line) => [line.itemId, line]));
        const items = await loadItems(storeId, query.category, { includeIds: [...lineByItem.keys()] });
        const storePct = num(store.countVariancePct);

        const countSummary = count
            ? {
                  id: count.id,
                  countedAt: count.countedAt,
                  updatedAt: count.updatedAt,
                  note: count.note,
                  countedBy: count.countedBy,
              }
            : null;

        if (!canSeeSystem) {
            return {
                date,
                today,
                category: query.category,
                canSeeSystem: false,
                count: countSummary,
                items: items.map((item) => ({
                    itemType: item.itemType,
                    itemId: item.itemId,
                    name: item.name,
                    unit: item.unit,
                    countedQty: lineByItem.has(item.itemId) ? num(lineByItem.get(item.itemId)!.countedQty) : null,
                    // Reconciled items can't be recounted; counters only need to know that much.
                    locked: lineByItem.get(item.itemId)?.status !== undefined && lineByItem.get(item.itemId)!.status !== StockCountLineStatus.OPEN,
                })),
            };
        }

        const itemIds = items.map((item) => item.itemId);
        const periodEnd = new Date(Math.min(now.getTime(), dayEnd.getTime() - 1));
        const [startMap, dayRows, laterLines] = await Promise.all([
            sumStock(prisma, storeId, itemType, itemIds, { lt: dayStart }),
            itemIds.length
                ? prisma.inventoryMovement.groupBy({
                      by: ['itemId', 'type'],
                      where: { storeId, itemType, itemId: { in: itemIds }, createdAt: { gte: dayStart, lte: periodEnd } },
                      _sum: { qtyDelta: true },
                  })
                : Promise.resolve([]),
            count && count.lines.length
                ? prisma.stockCountLine.findMany({
                      where: {
                          storeId,
                          itemType,
                          itemId: { in: [...lineByItem.keys()] },
                          countedAt: { gt: new Date(Math.min(...count.lines.map((line) => line.countedAt.getTime()))) },
                          status: { not: StockCountLineStatus.DISMISSED },
                          countId: { not: count.id },
                      },
                      select: { itemId: true, countedAt: true },
                  })
                : Promise.resolve([]),
        ]);
        const supersededItems = new Set(
            laterLines
                .filter((later) => later.countedAt > lineByItem.get(later.itemId)!.countedAt)
                .map((later) => later.itemId)
        );
        const rowsByItem = new Map<string, Array<{ type: MovementType; qty: number }>>();
        dayRows.forEach((row) => {
            rowsByItem.set(row.itemId, [...(rowsByItem.get(row.itemId) ?? []), { type: row.type, qty: num(row._sum.qtyDelta) }]);
        });

        let shortValue = 0;
        let surplusValue = 0;
        let flaggedCount = 0;
        let openCount = 0;
        const rows = items.map((item) => {
            const startQty = roundQty(startMap.get(item.itemId) ?? 0);
            const buckets = bucketMovements(rowsByItem.get(item.itemId) ?? []);
            const endQty = roundQty(startQty + buckets.deliveredQty - buckets.usedQty + buckets.otherQty);
            const line = lineByItem.get(item.itemId);
            const threshold = resolveThreshold(storePct, item.countVariancePct, item.countVarianceMinQty);
            let lineDto = null;
            if (line) {
                const newVariance = num(line.newVariance);
                const value = roundQty(newVariance * num(line.unitCost));
                if (line.flagged) {
                    flaggedCount += 1;
                    if (line.status === StockCountLineStatus.OPEN) openCount += 1;
                    if (value < 0) shortValue += -value;
                    else surplusValue += value;
                }
                lineDto = {
                    id: line.id,
                    expectedQty: num(line.expectedQty),
                    countedQty: num(line.countedQty),
                    variance: num(line.variance),
                    baselineQty: num(line.baselineQty),
                    newVariance,
                    value,
                    unitCost: numOrNull(line.unitCost),
                    thresholdPct: num(line.thresholdPct),
                    thresholdMinQty: num(line.thresholdMinQty),
                    flagged: line.flagged,
                    status: line.status,
                    resolvedBy: line.resolvedBy,
                    resolvedAt: line.resolvedAt,
                    resolutionNote: line.resolutionNote,
                    superseded: supersededItems.has(item.itemId),
                };
            }
            return {
                itemType: item.itemType,
                itemId: item.itemId,
                name: item.name,
                unit: item.unit,
                active: item.active,
                unitCost: item.unitCost,
                countedQty: line ? num(line.countedQty) : null,
                startQty,
                ...buckets,
                endQty,
                thresholdPct: threshold.thresholdPct,
                thresholdMinQty: threshold.thresholdMinQty,
                line: lineDto,
            };
        });

        return {
            date,
            today,
            category: query.category,
            canSeeSystem: true,
            thresholdPct: storePct,
            count: countSummary,
            summary: {
                counted: count?.lines.length ?? 0,
                flagged: flaggedCount,
                open: openCount,
                shortValue: roundQty(shortValue),
                surplusValue: roundQty(surplusValue),
            },
            items: rows,
        };
    },

    /**
     * Saves (or replaces) the day's count for a category. Never touches stock.
     * Flags discrepancies and notifies owners/admins who can reconcile them.
     */
    saveCount: async (
        storeId: string,
        userId: string,
        input: { date: string; category: StockCountCategory; note?: string | null; counts: Array<{ itemId: string; countedQty: number }> },
        canManage: boolean
    ) => {
        const store = await loadStore(storeId);
        const now = new Date();
        const { today, countedAt, isFuture } = resolveDay(input.date, store.timezone, now);
        if (isFuture) throw new AppError('INVALID_DATE', 'You can’t count a day that hasn’t happened yet.', 400);
        // Closing can run past midnight, so counters get yesterday too; older days need inventory.manage.
        if (!canManage && input.date < addDays(today, -1)) {
            throw new AppError('INVALID_DATE', 'You can only count today or yesterday.', 403);
        }

        const itemIds = input.counts.map((entry) => entry.itemId);
        if (new Set(itemIds).size !== itemIds.length) {
            throw new AppError('DUPLICATE_ITEM', 'Each item can only appear once.', 400);
        }
        const items = await loadItems(storeId, input.category, { itemIds });
        if (items.length !== itemIds.length) {
            throw new AppError('NOT_FOUND', `One or more items aren’t in ${CATEGORY_LABELS[input.category]}.`, 404);
        }
        const itemById = new Map(items.map((item) => [item.itemId, item]));
        const itemType = itemTypeFor(input.category);
        const storePct = num(store.countVariancePct);

        const save = () =>
            prisma.$transaction(async (tx) => {
                // Upsert so two people saving the first count at once both land on one count.
                const count = await tx.stockCount.upsert({
                    where: { storeId_date_category: { storeId, date: toDbDate(input.date), category: input.category } },
                    create: {
                        storeId,
                        date: toDbDate(input.date),
                        category: input.category,
                        countedAt,
                        countedById: userId,
                        note: input.note ?? null,
                    },
                    update: { countedAt, countedById: userId, note: input.note ?? null },
                });
                const existingLines = await tx.stockCountLine.findMany({
                    where: { countId: count.id, itemId: { in: itemIds } },
                    select: { id: true, itemId: true, itemName: true, countedQty: true, status: true },
                });
                const existingByItem = new Map(existingLines.map((line) => [line.itemId, line]));

                // A recount replaces only the items it includes. Unchanged figures keep their
                // line (and its snapshot); a reconciled line can't be changed.
                const toWrite = input.counts.filter((entry) => {
                    const line = existingByItem.get(entry.itemId);
                    if (!line) return true;
                    const unchanged = num(line.countedQty) === roundQty(entry.countedQty);
                    if (line.status !== StockCountLineStatus.OPEN) {
                        if (unchanged) return false;
                        const how = line.status === StockCountLineStatus.ADJUSTED ? 'adjusted' : 'dismissed';
                        throw new AppError(
                            'LINE_RESOLVED',
                            `${line.itemName} was already ${how} from this count, so it can’t be recounted.`,
                            409
                        );
                    }
                    return !unchanged;
                });
                const writeIds = toWrite.map((entry) => entry.itemId);

                const [systemMap, corrections, baselines] = await Promise.all([
                    sumStock(tx, storeId, itemType, writeIds, { lte: countedAt }),
                    correctionsAfter(tx, storeId, itemType, writeIds, countedAt),
                    computeBaselines(tx, storeId, itemType, writeIds, countedAt, count.id),
                ]);

                const lines = toWrite.map((entry) => {
                    const item = itemById.get(entry.itemId)!;
                    const expectedQty = roundQty((systemMap.get(entry.itemId) ?? 0) + (corrections.get(entry.itemId) ?? 0));
                    const countedQty = roundQty(entry.countedQty);
                    const baselineQty = baselines.get(entry.itemId) ?? expectedQty;
                    const newVariance = roundQty(countedQty - baselineQty);
                    const threshold = resolveThreshold(storePct, item.countVariancePct, item.countVarianceMinQty);
                    return {
                        storeId,
                        itemType,
                        itemId: item.itemId,
                        itemName: item.name,
                        unit: item.unit,
                        countedAt,
                        expectedQty: new Prisma.Decimal(expectedQty),
                        countedQty: new Prisma.Decimal(countedQty),
                        variance: new Prisma.Decimal(roundQty(countedQty - expectedQty)),
                        baselineQty: new Prisma.Decimal(baselineQty),
                        newVariance: new Prisma.Decimal(newVariance),
                        unitCost: item.unitCost == null ? null : new Prisma.Decimal(item.unitCost),
                        thresholdPct: new Prisma.Decimal(threshold.thresholdPct),
                        thresholdMinQty: new Prisma.Decimal(threshold.thresholdMinQty),
                        flagged: isCountFlagged({ category: input.category, newVariance, baselineQty, ...threshold }),
                    };
                });

                if (lines.length > 0) {
                    await tx.stockCountLine.deleteMany({ where: { countId: count.id, itemId: { in: writeIds } } });
                    await tx.stockCountLine.createMany({ data: lines.map((line) => ({ ...line, countId: count.id })) });
                }

                const newlyFlagged = lines.filter((line) => line.flagged);
                await tx.auditLog.create({
                    data: {
                        storeId,
                        actorId: userId,
                        action: existingLines.length ? 'STOCK_COUNT_UPDATED' : 'STOCK_COUNT_SAVED',
                        entityType: 'StockCount',
                        entityId: count.id,
                        meta: {
                            date: input.date,
                            category: input.category,
                            items: lines.length,
                            flagged: newlyFlagged.map((line) => ({
                                itemId: line.itemId,
                                itemName: line.itemName,
                                newVariance: Number(line.newVariance),
                            })),
                        } as Prisma.InputJsonValue,
                    },
                });

                if (newlyFlagged.length === 0) {
                    // Recounting a flagged item back into line can clear the count's alert.
                    await markNotificationsReadIfResolved(tx, count.id);
                } else {
                    // One alert per count, rewritten to cover every open discrepancy in it.
                    const open = await tx.stockCountLine.findMany({
                        where: { countId: count.id, flagged: true, status: StockCountLineStatus.OPEN },
                        select: { itemName: true, newVariance: true, unitCost: true },
                        orderBy: { itemName: 'asc' },
                    });
                    await tx.notification.deleteMany({ where: { referenceId: count.id, type: STOCK_COUNT_NOTIFICATION } });
                    const recipients = await notificationRecipients(tx, storeId, store.rolePermissions, userId);
                    if (recipients.length > 0) {
                        const counter = await tx.user.findUnique({ where: { id: userId }, select: { fullName: true, email: true } });
                        const short = open.reduce((total, line) => total + Math.min(num(line.newVariance) * num(line.unitCost), 0), 0);
                        const names = open.slice(0, 3).map((line) => line.itemName).join(', ');
                        const more = open.length > 3 ? ` and ${open.length - 3} more` : '';
                        const body =
                            `${open.length} ${open.length === 1 ? 'item is' : 'items are'} off in the ${CATEGORY_LABELS[input.category]} count for ${input.date}: ${names}${more}.` +
                            (short < 0 ? ` About ${formatMoney(-short, store.currency)} short.` : '') +
                            ` Counted by ${counter?.fullName || counter?.email || 'staff'}.`;
                        await tx.notification.createMany({
                            data: recipients.map((recipientId) => ({
                                userId: recipientId,
                                storeId,
                                type: STOCK_COUNT_NOTIFICATION,
                                title: `Stock count discrepancy · ${store.name}`,
                                body,
                                link: `/stores/${storeId}/inventory/daily-stock?date=${input.date}&category=${input.category}`,
                                referenceId: count.id,
                            })),
                        });
                    }
                }

                return { countId: count.id, saved: lines.length };
            });

        try {
            return await save();
        } catch (error) {
            // A concurrent first save can still lose the race on the unique index; the retry updates instead.
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return save();
            throw error;
        }
    },

    /**
     * Brings system stock in line with a count: posts the count's gap (counted −
     * expected at the time it was taken) as a movement. Only the item's latest
     * count can be adjusted; earlier open gaps for the item are covered by it.
     */
    adjustLine: async (storeId: string, userId: string, lineId: string, note?: string | null) => {
        const line = await prisma.stockCountLine.findFirst({
            where: { id: lineId, storeId },
            include: { count: { select: { id: true, date: true, category: true } } },
        });
        if (!line) throw new AppError('NOT_FOUND', 'Count line not found', 404);
        if (line.status !== StockCountLineStatus.OPEN) {
            throw new AppError('ALREADY_RESOLVED', 'This count was already reconciled.', 409);
        }
        const variance = num(line.variance);
        if (variance === 0) throw new AppError('NO_CHANGE', 'This count matches system stock.', 400);

        const date = fromDbDate(line.count.date);
        const result = await prisma.$transaction(async (tx) => {
            // Claim the line first: a double click or two managers at once must not post twice.
            const claimed = await tx.stockCountLine.updateMany({
                where: { id: line.id, status: StockCountLineStatus.OPEN },
                data: { status: StockCountLineStatus.ADJUSTED },
            });
            if (claimed.count === 0) throw new AppError('ALREADY_RESOLVED', 'This count was already reconciled.', 409);

            const later = await tx.stockCountLine.findFirst({
                where: {
                    storeId,
                    itemType: line.itemType,
                    itemId: line.itemId,
                    status: { not: StockCountLineStatus.DISMISSED },
                    countedAt: { gt: line.countedAt },
                },
                select: { id: true },
            });
            if (later) {
                throw new AppError('SUPERSEDED', 'This item was counted again later. Adjust from the latest count.', 409);
            }

            const isSupplyUse = line.count.category === StockCountCategory.SUPPLY && variance < 0;
            const movement = await tx.inventoryMovement.create({
                data: {
                    storeId,
                    itemType: line.itemType,
                    itemId: line.itemId,
                    qtyDelta: new Prisma.Decimal(variance),
                    unitCost: line.unitCost,
                    type: isSupplyUse ? MovementType.USAGE : MovementType.STOCK_ADJUSTMENT,
                    referenceType: STOCK_COUNT_REFERENCE,
                    referenceId: line.id,
                    note: note ? `Daily count ${date}: ${note}` : `Daily count ${date}`,
                    createdById: userId,
                },
            });
            const resolvedAt = new Date();
            await tx.stockCountLine.update({
                where: { id: line.id },
                data: {
                    status: StockCountLineStatus.ADJUSTED,
                    resolvedById: userId,
                    resolvedAt,
                    resolutionNote: note ?? null,
                    adjustmentMovementId: movement.id,
                },
            });
            // The latest count's gap already includes any earlier unreconciled gap for the item.
            const covered = await tx.stockCountLine.findMany({
                where: {
                    storeId,
                    itemType: line.itemType,
                    itemId: line.itemId,
                    status: StockCountLineStatus.OPEN,
                    countedAt: { lt: line.countedAt },
                },
                select: { id: true, countId: true },
            });
            if (covered.length > 0) {
                await tx.stockCountLine.updateMany({
                    where: { id: { in: covered.map((row) => row.id) } },
                    data: {
                        status: StockCountLineStatus.ADJUSTED,
                        resolvedById: userId,
                        resolvedAt,
                        resolutionNote: `Covered by the ${date} count adjustment`,
                    },
                });
            }
            await tx.auditLog.create({
                data: {
                    storeId,
                    actorId: userId,
                    action: 'STOCK_COUNT_ADJUSTED',
                    entityType: 'StockCountLine',
                    entityId: line.id,
                    meta: {
                        date,
                        itemType: line.itemType,
                        itemId: line.itemId,
                        itemName: line.itemName,
                        qtyDelta: variance,
                        movementId: movement.id,
                        coveredLines: covered.length,
                        note: note ?? null,
                    } as Prisma.InputJsonValue,
                },
            });
            for (const countId of new Set([line.countId, ...covered.map((row) => row.countId)])) {
                await markNotificationsReadIfResolved(tx, countId);
            }
            return { lineId: line.id, movementId: movement.id, qtyDelta: variance };
        });
        // Supplies counted lower are usage (normal consumption), not a stock correction.
        if (!(line.count.category === StockCountCategory.SUPPLY && variance < 0)) {
            appMetrics.stockAdjusted({ source: 'stock_count', itemType: line.itemType, qtyDelta: variance });
        }
        return result;
    },

    /** Marks a count line as a miscount: stock stays, and later counts compare against the count before it. */
    dismissLine: async (storeId: string, userId: string, lineId: string, note?: string | null) => {
        const line = await prisma.stockCountLine.findFirst({
            where: { id: lineId, storeId },
            include: { count: { select: { date: true } } },
        });
        if (!line) throw new AppError('NOT_FOUND', 'Count line not found', 404);
        if (line.status !== StockCountLineStatus.OPEN) {
            throw new AppError('ALREADY_RESOLVED', 'This count was already reconciled.', 409);
        }
        return prisma.$transaction(async (tx) => {
            const claimed = await tx.stockCountLine.updateMany({
                where: { id: line.id, status: StockCountLineStatus.OPEN },
                data: {
                    status: StockCountLineStatus.DISMISSED,
                    resolvedById: userId,
                    resolvedAt: new Date(),
                    resolutionNote: note ?? null,
                },
            });
            if (claimed.count === 0) throw new AppError('ALREADY_RESOLVED', 'This count was already reconciled.', 409);
            await tx.auditLog.create({
                data: {
                    storeId,
                    actorId: userId,
                    action: 'STOCK_COUNT_DISMISSED',
                    entityType: 'StockCountLine',
                    entityId: line.id,
                    meta: {
                        date: fromDbDate(line.count.date),
                        itemId: line.itemId,
                        itemName: line.itemName,
                        newVariance: num(line.newVariance),
                        note: note ?? null,
                    } as Prisma.InputJsonValue,
                },
            });
            await markNotificationsReadIfResolved(tx, line.countId);
            return { lineId: line.id };
        });
    },

    /** Flagged counts over a date range, for Reports → Inventory. */
    getDiscrepancies: async (storeId: string, range: { from: string; to: string }) => {
        if (range.from > range.to) throw new AppError('INVALID_RANGE', 'Start date must be before end date.', 400);
        const lines = await prisma.stockCountLine.findMany({
            where: {
                storeId,
                flagged: true,
                count: { date: { gte: toDbDate(range.from), lte: toDbDate(range.to) } },
            },
            include: { count: { select: { date: true, category: true } } },
            orderBy: { count: { date: 'desc' } },
        });

        type ItemRow = {
            itemType: ItemType;
            itemId: string;
            name: string;
            unit: string;
            category: StockCountCategory;
            timesFlagged: number;
            netQty: number;
            netValue: number;
            lastDate: string;
        };
        const byItem = new Map<string, ItemRow>();
        let shortValue = 0;
        let surplusValue = 0;
        let open = 0;
        lines.forEach((line) => {
            const qty = num(line.newVariance);
            const value = qty * num(line.unitCost);
            if (value < 0) shortValue += -value;
            else surplusValue += value;
            if (line.status === StockCountLineStatus.OPEN) open += 1;
            const key = `${line.itemType}:${line.itemId}`;
            const row = byItem.get(key) ?? {
                itemType: line.itemType,
                itemId: line.itemId,
                name: line.itemName,
                unit: line.unit,
                category: line.count.category,
                timesFlagged: 0,
                netQty: 0,
                netValue: 0,
                lastDate: fromDbDate(line.count.date),
            };
            row.timesFlagged += 1;
            row.netQty = roundQty(row.netQty + qty);
            row.netValue = roundQty(row.netValue + value);
            byItem.set(key, row);
        });

        return {
            from: range.from,
            to: range.to,
            summary: {
                flagged: lines.length,
                open,
                shortValue: roundQty(shortValue),
                surplusValue: roundQty(surplusValue),
            },
            items: [...byItem.values()].sort((a, b) => Math.abs(b.netValue) - Math.abs(a.netValue)).slice(0, 20),
        };
    },
};
