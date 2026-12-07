import { randomUUID } from 'crypto';
import {
    ItemType,
    MovementType,
    OrderType,
    PaymentMethod,
    Prisma,
    ProductType,
    SaleStatus,
} from '@prisma/client';
import prisma from '../../../lib/prisma';
import { AppError } from '../../shared/errors';
import { appMetrics } from '../../shared/appMetrics';
import { parseImportDate } from '../../shared/datetime';
import { saleRepository, type SaleFilters } from './sale.repository';
import { computeChannelPrice, parseChannelPrices, parseSalesChannels } from '../../shared/salesChannels';
import { discountTypeService } from '../discountTypes/discountType.service';
import { maskIdNumber } from '../../shared/maskId';
import {
    applySaleDiscounts,
    type DiscountApplicationInput,
    type DiscountedLine,
    type DiscountTypeConfig,
    type ResolvedApplication,
} from './saleDiscounts';

type SaleItemInput = {
    productId: string;
    qty: number;
    unitPrice: number;
    discount?: number;
    tax?: number;
    discountRef?: string;
};

type MovementDelta = {
    itemType: ItemType;
    itemId: string;
    qtyDelta: number;
};

type RecipeLine = {
    ingredientId: string;
    qtyPerProductUnit: number;
};

type PackagingLine = {
    ingredientId: string;
    qtyPerUnit: number;
};

const normalizeDecimal = (value: Prisma.Decimal | null | undefined) => Number(value ?? 0);

const roundMoney = (value: number) => Number(value.toFixed(2));

const ensureStore = async (storeId: string) => {
    const store = await prisma.store.findFirst({
        where: {
            id: storeId,
            deletedAt: null,
        },
        select: {
            id: true,
            allowNegativeStock: true,
            salesChannels: true,
            defaultTaxRate: true,
        },
    });

    if (!store) {
        throw new AppError('NOT_FOUND', 'Store not found', 404);
    }

    return store;
};

const loadRecipeLines = async (storeId: string, productIds: string[]) => {
    if (productIds.length === 0) {
        return new Map<string, RecipeLine[]>();
    }

    const lines = await prisma.recipeLine.findMany({
        where: {
            recipe: {
                storeId,
                deletedAt: null,
                productId: {
                    in: productIds,
                },
            },
            ingredient: {
                deletedAt: null,
            },
        },
        select: {
            ingredientId: true,
            qtyPerProductUnit: true,
            recipe: {
                select: {
                    productId: true,
                },
            },
        },
    });

    const map = new Map<string, RecipeLine[]>();
    lines.forEach((line) => {
        const productId = line.recipe.productId;
        const existing = map.get(productId) ?? [];
        existing.push({
            ingredientId: line.ingredientId,
            qtyPerProductUnit: normalizeDecimal(line.qtyPerProductUnit),
        });
        map.set(productId, existing);
    });

    return map;
};

const loadPackagingLines = async (storeId: string, productIds: string[]) => {
    if (productIds.length === 0) {
        return new Map<string, PackagingLine[]>();
    }

    const lines = await prisma.productPackaging.findMany({
        where: {
            product: {
                storeId,
                deletedAt: null,
            },
            productId: {
                in: productIds,
            },
            ingredient: {
                deletedAt: null,
            },
        },
        select: {
            productId: true,
            ingredientId: true,
            qtyPerUnit: true,
        },
    });

    const map = new Map<string, PackagingLine[]>();
    lines.forEach((line) => {
        const existing = map.get(line.productId) ?? [];
        existing.push({
            ingredientId: line.ingredientId,
            qtyPerUnit: normalizeDecimal(line.qtyPerUnit),
        });
        map.set(line.productId, existing);
    });

    return map;
};

/**
 * `priced` (from applySaleDiscounts) overrides discount/tax for lines a configured
 * discount touched; `discountIds` maps its application index to the SaleDiscount id.
 */
const calculateSaleItems = (
    items: SaleItemInput[],
    productMap: Map<string, { name: string; basePrice?: number | null }>,
    priced?: { lines: DiscountedLine[]; discountIds: string[] }
) => {
    type SaleItemDraft = Omit<Prisma.SaleItemCreateManyInput, 'saleId'>;
    const saleItems: SaleItemDraft[] = [];
    let subtotal = 0;
    let discountTotal = 0;
    let taxTotal = 0;
    let vatRemovedTotal = 0;
    let vatExemptTotal = 0;

    items.forEach((item, index) => {
        const product = productMap.get(item.productId);
        if (!product) {
            throw new AppError('PRODUCT_NOT_FOUND', 'Product not found', 404);
        }

        const line = priced?.lines[index];
        const qty = item.qty;
        const unitPrice = item.unitPrice;
        const discount = line ? line.discount : item.discount ?? 0;
        const tax = line ? line.tax : item.tax ?? 0;
        const vatRemoved = line?.vatRemoved ?? 0;
        const vatExemptSales = line?.vatExemptSales ?? 0;
        const saleDiscountId =
            line && line.applicationIndex !== null ? priced!.discountIds[line.applicationIndex] : null;

        if (discount < 0 || tax < 0) {
            throw new AppError('INVALID_AMOUNT', 'Discount and tax must be non-negative.', 400);
        }

        const lineSubtotal = roundMoney(qty * unitPrice);
        if (discount > lineSubtotal) {
            throw new AppError('INVALID_DISCOUNT', 'Discount exceeds line subtotal.', 400);
        }

        // Prices are VAT-inclusive: tax is the VAT portion already inside the line, not an extra charge.
        const lineTotal = roundMoney(lineSubtotal - discount);
        if (lineTotal < 0) {
            throw new AppError('INVALID_TOTAL', 'Line total must be non-negative.', 400);
        }
        if (roundMoney(tax) > lineTotal) {
            throw new AppError('INVALID_TAX', 'Tax cannot exceed the line total.', 400);
        }

        subtotal += lineSubtotal;
        discountTotal += discount;
        taxTotal += tax;
        vatRemovedTotal += vatRemoved;
        vatExemptTotal += vatExemptSales;

        saleItems.push({
            productId: item.productId,
            qty: new Prisma.Decimal(qty),
            unitPrice: new Prisma.Decimal(roundMoney(unitPrice)),
            discount: new Prisma.Decimal(roundMoney(discount)),
            tax: new Prisma.Decimal(roundMoney(tax)),
            total: new Prisma.Decimal(lineTotal),
            nameSnapshot: product.name,
            basePrice:
                product.basePrice !== null && product.basePrice !== undefined
                    ? new Prisma.Decimal(roundMoney(product.basePrice))
                    : null,
            saleDiscountId,
            vatRemoved: new Prisma.Decimal(roundMoney(vatRemoved)),
            vatExemptSales: new Prisma.Decimal(roundMoney(vatExemptSales)),
        });
    });

    subtotal = roundMoney(subtotal);
    discountTotal = roundMoney(discountTotal);
    taxTotal = roundMoney(taxTotal);

    const total = roundMoney(subtotal - discountTotal);

    return {
        saleItems,
        totals: {
            subtotal,
            discount: discountTotal,
            tax: taxTotal,
            total,
            vatRemoved: roundMoney(vatRemovedTotal),
            vatExemptSales: roundMoney(vatExemptTotal),
        },
    };
};

type ExistingSaleDiscount = Prisma.SaleDiscountGetPayload<object>;

type PricedDiscounts = {
    lines: DiscountedLine[];
    applications: ResolvedApplication[];
    discountIds: string[];
    existingById: Map<string, ExistingSaleDiscount>;
};

/**
 * Validates and prices the sale's configured discounts. When editing, an entry
 * whose ref is the id of a discount already on the sale (same type) keeps that
 * row's id and snapshot (rate, VAT rule), even if the type changed since.
 */
const priceDiscounts = async (
    storeId: string,
    vatRate: number,
    isChannelSale: boolean,
    items: SaleItemInput[],
    discounts: DiscountApplicationInput[] | undefined,
    existing: ExistingSaleDiscount[] = []
): Promise<PricedDiscounts | undefined> => {
    const hasRefs = items.some((item) => item.discountRef !== undefined);
    if (!discounts?.length) {
        if (hasRefs) {
            throw new AppError('DISCOUNT_REF_NOT_FOUND', 'An item refers to a discount that is not on the sale.', 400);
        }
        return undefined;
    }

    const configs = await discountTypeService.loadConfigs(
        storeId,
        Array.from(new Set(discounts.map((entry) => entry.discountTypeId)))
    );

    const existingById = new Map(existing.map((row) => [row.id, row]));
    discounts = discounts.map((entry) => {
        const kept = existingById.get(entry.ref);
        if (!kept) return entry;
        return {
            ...entry,
            // An editor who only sees masked IDs sends the mask back; keep the real ID.
            holderIdNumber:
                kept.holderIdNumber && entry.holderIdNumber === maskIdNumber(kept.holderIdNumber)
                    ? kept.holderIdNumber
                    : entry.holderIdNumber,
            // A kept Senior/PWD discount stays the ID type it was rung up as.
            holderType: entry.holderType ?? kept.code,
        };
    });
    const keptRefs = new Set<string>();
    const types = new Map<string, DiscountTypeConfig>();
    const appsForPricing = discounts.map((entry) => {
        const current = configs.get(entry.discountTypeId);
        const kept = existingById.get(entry.ref);
        if (!kept || kept.discountTypeId !== entry.discountTypeId || !current) {
            return entry;
        }
        // Price with the snapshot; key it separately so other entries of the type use current settings.
        keptRefs.add(entry.ref);
        const snapshotKey = `snapshot:${entry.ref}`;
        types.set(snapshotKey, {
            ...current,
            code: kept.code,
            name: kept.name,
            method: kept.method,
            value: Number(kept.value),
            removesVat: kept.removesVat,
        });
        return { ...entry, discountTypeId: snapshotKey };
    });
    configs.forEach((config, id) => types.set(id, config));

    const result = applySaleDiscounts({
        lines: items,
        applications: appsForPricing,
        types,
        vatRate,
        isChannelSale,
        existingRefs: keptRefs,
    });

    // Snapshot-keyed entries point back at the real type id.
    result.applications.forEach((app, index) => {
        app.type = { ...app.type, id: discounts[index].discountTypeId };
    });

    return {
        ...result,
        discountIds: result.applications.map((app) => (keptRefs.has(app.ref) ? app.ref : randomUUID())),
        existingById,
    };
};

const saleDiscountRows = (
    storeId: string,
    saleId: string,
    userId: string,
    priced: PricedDiscounts
): Prisma.SaleDiscountCreateManyInput[] =>
    priced.applications.map((app, index) => {
        const id = priced.discountIds[index];
        const kept = priced.existingById.get(id);
        return {
            id,
            storeId,
            saleId,
            discountTypeId: app.type.id,
            scope: app.scope,
            code: app.code,
            name: app.name,
            method: app.type.method,
            value: new Prisma.Decimal(app.type.value),
            removesVat: app.type.removesVat,
            holderName: app.holderName,
            holderIdNumber: app.holderIdNumber,
            dinerCount: app.dinerCount,
            holderCount: app.holderCount,
            amount: new Prisma.Decimal(app.amount),
            vatRemoved: new Prisma.Decimal(app.vatRemoved),
            appliedById: kept?.appliedById ?? userId,
            ...(kept ? { createdAt: kept.createdAt } : {}),
        };
    });

/** Audit-friendly summary; never includes ID numbers. */
const discountAuditSummary = (
    rows: Array<{ code: string; scope: string; amount: Prisma.Decimal | number; vatRemoved: Prisma.Decimal | number; holderName: string | null }>
) =>
    rows.map((row) => ({
        code: row.code,
        scope: row.scope,
        amount: Number(row.amount),
        vatRemoved: Number(row.vatRemoved),
        holderName: row.holderName,
    }));

export { maskIdNumber };

const buildMovementDeltas = (
    items: SaleItemInput[],
    products: Array<{
        id: string;
        type: ProductType;
    }>,
    recipeLinesByProduct: Map<string, RecipeLine[]>,
    direction: 1 | -1,
    orderType: OrderType,
    packagingLinesByProduct: Map<string, PackagingLine[]>
) => {
    const productMap = new Map(products.map((product) => [product.id, product]));
    const deltaMap = new Map<string, MovementDelta>();

    const addDelta = (itemType: ItemType, itemId: string, qtyDelta: number) => {
        const key = `${itemType}:${itemId}`;
        const existing = deltaMap.get(key);
        if (existing) {
            existing.qtyDelta += qtyDelta;
        } else {
            deltaMap.set(key, { itemType, itemId, qtyDelta });
        }
    };

    items.forEach((item) => {
        const product = productMap.get(item.productId);
        if (!product) {
            throw new AppError('PRODUCT_NOT_FOUND', 'Product not found', 404);
        }

        if (orderType === OrderType.TAKEOUT) {
            const packagingLines = packagingLinesByProduct.get(product.id) ?? [];
            packagingLines.forEach((line) => {
                addDelta(
                    ItemType.INGREDIENT,
                    line.ingredientId,
                    direction * -1 * item.qty * line.qtyPerUnit
                );
            });
        }

        if (product.type === ProductType.READY_MADE) {
            addDelta(ItemType.PRODUCT, product.id, direction * -1 * item.qty);
            return;
        }

        const recipeLines = recipeLinesByProduct.get(product.id) ?? [];
        if (recipeLines.length === 0) {
            throw new AppError(
                'RECIPE_LINES_REQUIRED',
                'Recipe products must have at least one recipe line before sale.',
                400
            );
        }

        recipeLines.forEach((line) => {
            addDelta(
                ItemType.INGREDIENT,
                line.ingredientId,
                direction * -1 * item.qty * line.qtyPerProductUnit
            );
        });
    });

    return Array.from(deltaMap.values());
};

const QTY_EPSILON = 0.00005;

/**
 * Net inventory movements needed to move a sale from what it has already
 * consumed (`existing`, summed from its SALE movements) to what the edited
 * items should consume (`next`). Positive = stock returned, negative = more
 * consumed. Zero-net items are dropped.
 */
export const computeEditDeltas = (existing: MovementDelta[], next: MovementDelta[]): MovementDelta[] => {
    const map = new Map<string, MovementDelta>();
    const add = (delta: MovementDelta, sign: 1 | -1) => {
        const key = `${delta.itemType}:${delta.itemId}`;
        const current = map.get(key);
        if (current) {
            current.qtyDelta += sign * delta.qtyDelta;
        } else {
            map.set(key, { itemType: delta.itemType, itemId: delta.itemId, qtyDelta: sign * delta.qtyDelta });
        }
    };
    existing.forEach((delta) => add(delta, -1));
    next.forEach((delta) => add(delta, 1));
    return Array.from(map.values())
        .map((delta) => ({ ...delta, qtyDelta: Number(delta.qtyDelta.toFixed(4)) }))
        .filter((delta) => Math.abs(delta.qtyDelta) >= QTY_EPSILON);
};

const ensureStockAvailable = async (
    storeId: string,
    allowNegativeStock: boolean,
    movementDeltas: MovementDelta[],
    productNames: Map<string, string>,
    ingredientNames: Map<string, string>
) => {
    if (allowNegativeStock) {
        return;
    }

    const productIds = movementDeltas
        .filter((delta) => delta.itemType === ItemType.PRODUCT)
        .map((delta) => delta.itemId);
    const ingredientIds = movementDeltas
        .filter((delta) => delta.itemType === ItemType.INGREDIENT)
        .map((delta) => delta.itemId);

    const [productSums, ingredientSums] = await Promise.all([
        productIds.length
            ? prisma.inventoryMovement.groupBy({
                  by: ['itemId'],
                  where: {
                      storeId,
                      itemType: ItemType.PRODUCT,
                      itemId: { in: productIds },
                  },
                  _sum: { qtyDelta: true },
              })
            : Promise.resolve([]),
        ingredientIds.length
            ? prisma.inventoryMovement.groupBy({
                  by: ['itemId'],
                  where: {
                      storeId,
                      itemType: ItemType.INGREDIENT,
                      itemId: { in: ingredientIds },
                  },
                  _sum: { qtyDelta: true },
              })
            : Promise.resolve([]),
    ]);

    const productStock = new Map(
        productSums.map((row) => [row.itemId, normalizeDecimal(row._sum.qtyDelta)])
    );
    const ingredientStock = new Map(
        ingredientSums.map((row) => [row.itemId, normalizeDecimal(row._sum.qtyDelta)])
    );

    movementDeltas.forEach((delta) => {
        const current =
            delta.itemType === ItemType.PRODUCT
                ? productStock.get(delta.itemId) ?? 0
                : ingredientStock.get(delta.itemId) ?? 0;
        const nextQty = current + delta.qtyDelta;
        if (nextQty < 0) {
            const name =
                delta.itemType === ItemType.PRODUCT
                    ? productNames.get(delta.itemId)
                    : ingredientNames.get(delta.itemId);
            throw new AppError('NEGATIVE_STOCK', 'Stock would go negative for this sale.', 400, {
                itemType: delta.itemType,
                itemId: delta.itemId,
                name,
                currentQty: current,
                requestedDelta: delta.qtyDelta,
            });
        }
    });
};

const mapSaleSummary = (
    sale: Prisma.SaleGetPayload<{
        include: {
            cashier: { select: { id: true; fullName: true; email: true } };
            items: {
                select: {
                    id: true;
                    nameSnapshot: true;
                    qty: true;
                    unitPrice: true;
                    discount: true;
                    tax: true;
                    total: true;
                    saleDiscountId: true;
                };
            };
            discounts: {
                select: {
                    id: true;
                    code: true;
                    name: true;
                    scope: true;
                    holderName: true;
                    dinerCount: true;
                    holderCount: true;
                    amount: true;
                    vatRemoved: true;
                };
            };
            _count: { select: { items: true } };
        };
    }>
) => ({
    id: sale.id,
    receiptNumber: sale.receiptNumber,
    status: sale.status,
    subtotal: normalizeDecimal(sale.subtotal),
    discount: normalizeDecimal(sale.discount),
    tax: normalizeDecimal(sale.tax),
    total: normalizeDecimal(sale.total),
    paymentMethod: sale.paymentMethod,
    orderType: sale.orderType,
    channel: sale.channel,
    createdAt: sale.createdAt,
    finalizedAt: sale.finalizedAt,
    voidedAt: sale.voidedAt,
    editedAt: sale.editedAt,
    itemCount: sale._count.items,
    cashier: sale.cashier,
    vatRemoved: normalizeDecimal(sale.vatRemoved),
    discounts: (sale.discounts ?? []).map((row) => ({
        id: row.id,
        code: row.code,
        name: row.name,
        scope: row.scope,
        holderName: row.holderName,
        dinerCount: row.dinerCount,
        holderCount: row.holderCount,
        amount: normalizeDecimal(row.amount),
        vatRemoved: normalizeDecimal(row.vatRemoved),
    })),
    items: sale.items.map((item) => ({
        id: item.id,
        name: item.nameSnapshot,
        qty: normalizeDecimal(item.qty),
        unitPrice: normalizeDecimal(item.unitPrice),
        discount: normalizeDecimal(item.discount),
        tax: normalizeDecimal(item.tax),
        total: normalizeDecimal(item.total),
        discountRef: item.saleDiscountId ?? undefined,
    })),
});

type SaleDetailOptions = {
    /** Full holder ID numbers; otherwise masked to the last 4 characters. */
    revealHolderIds?: boolean;
};

const mapSaleDetail = (
    sale: Prisma.SaleGetPayload<{
        include: {
            cashier: { select: { id: true; fullName: true; email: true } };
            discounts: true;
            items: {
                include: {
                    product: { select: { id: true; name: true; sku: true; unit: true; type: true } };
                };
            };
        };
    }>,
    options: SaleDetailOptions = {}
) => ({
    id: sale.id,
    receiptNumber: sale.receiptNumber,
    status: sale.status,
    subtotal: normalizeDecimal(sale.subtotal),
    discount: normalizeDecimal(sale.discount),
    tax: normalizeDecimal(sale.tax),
    total: normalizeDecimal(sale.total),
    vatRemoved: normalizeDecimal(sale.vatRemoved),
    vatExemptSales: normalizeDecimal(sale.vatExemptSales),
    paymentMethod: sale.paymentMethod,
    orderType: sale.orderType,
    channel: sale.channel,
    createdAt: sale.createdAt,
    finalizedAt: sale.finalizedAt,
    voidedAt: sale.voidedAt,
    editedAt: sale.editedAt,
    cashier: sale.cashier,
    // `ref` is what items' discountRef points at; send it back unchanged when editing.
    discounts: (sale.discounts ?? []).map((row) => ({
        id: row.id,
        ref: row.id,
        discountTypeId: row.discountTypeId,
        scope: row.scope,
        code: row.code,
        name: row.name,
        method: row.method,
        value: normalizeDecimal(row.value),
        removesVat: row.removesVat,
        holderName: row.holderName,
        holderIdNumber: options.revealHolderIds ? row.holderIdNumber : maskIdNumber(row.holderIdNumber),
        dinerCount: row.dinerCount,
        holderCount: row.holderCount,
        amount: normalizeDecimal(row.amount),
        vatRemoved: normalizeDecimal(row.vatRemoved),
        appliedById: row.appliedById,
        createdAt: row.createdAt,
    })),
    items: sale.items.map((item) => ({
        id: item.id,
        productId: item.productId,
        name: item.nameSnapshot,
        qty: normalizeDecimal(item.qty),
        unitPrice: normalizeDecimal(item.unitPrice),
        basePrice: item.basePrice !== null ? normalizeDecimal(item.basePrice) : null,
        discount: normalizeDecimal(item.discount),
        tax: normalizeDecimal(item.tax),
        total: normalizeDecimal(item.total),
        discountRef: item.saleDiscountId ?? undefined,
        vatRemoved: normalizeDecimal(item.vatRemoved),
        vatExemptSales: normalizeDecimal(item.vatExemptSales),
        product: item.product
            ? {
                  id: item.product.id,
                  name: item.product.name,
                  sku: item.product.sku,
                  unit: item.product.unit,
                  type: item.product.type,
              }
            : null,
    })),
});

// Receipt numbers are unique per store including deleted sales, so the next
// number must look past soft-deleted ones too.
const getNextReceiptNumber = async (tx: Prisma.TransactionClient, storeId: string) => {
    const result = await tx.sale.aggregate({
        where: {
            storeId,
        },
        _max: {
            receiptNumber: true,
        },
    });

    return (result._max.receiptNumber ?? 0) + 1;
};

export const saleService = {
    list: async (
        storeId: string,
        filters: {
            status?: SaleStatus;
            from?: Date;
            to?: Date;
            cashierId?: string;
            paymentMethod?: PaymentMethod;
            productId?: string;
            channel?: string;
        },
        page: number,
        pageSize: number
    ) => {
        const skip = (page - 1) * pageSize;
        const saleFilters = { storeId, ...filters };
        const [total, sales] = await Promise.all([
            saleRepository.countSales(saleFilters),
            saleRepository.listSales(saleFilters, skip, pageSize),
        ]);

        return {
            sales: sales.map(mapSaleSummary),
            total,
            page,
            pageSize,
        };
    },
    get: async (storeId: string, saleId: string, options: SaleDetailOptions = {}) => {
        const sale = await saleRepository.getById(storeId, saleId);
        if (!sale) {
            throw new AppError('NOT_FOUND', 'Sale not found', 404);
        }

        return mapSaleDetail(sale, options);
    },
    finalize: async (
        storeId: string,
        userId: string,
        payload: {
            items: SaleItemInput[];
            paymentMethod: PaymentMethod;
            orderType: OrderType;
            customDate?: Date;
            channel?: string | null;
            discounts?: DiscountApplicationInput[];
        },
        options: SaleDetailOptions = {}
    ) => {
        if (!payload.items.length) {
            throw new AppError('INVALID_ITEMS', 'Sale must include at least one item.', 400);
        }

        const store = await ensureStore(storeId);

        // Channel sales (e.g. Grab) are priced here, not by the client.
        const channel = payload.channel
            ? parseSalesChannels(store.salesChannels).find((entry) => entry.key === payload.channel && entry.active)
            : undefined;
        if (payload.channel && !channel) {
            throw new AppError('INVALID_CHANNEL', 'That sales channel is not available.', 400);
        }
        if (channel?.alwaysTakeout) {
            payload = { ...payload, orderType: OrderType.TAKEOUT };
        }
        const uniqueProductIds = Array.from(new Set(payload.items.map((item) => item.productId)));

        const products = await prisma.product.findMany({
            where: {
                storeId,
                deletedAt: null,
                id: { in: uniqueProductIds },
            },
            select: {
                id: true,
                name: true,
                type: true,
                active: true,
                cost: true,
                price: true,
                channelPrices: true,
                unavailableChannels: true,
            },
        });

        if (products.length !== uniqueProductIds.length) {
            throw new AppError('PRODUCT_NOT_FOUND', 'One or more products are missing.', 404);
        }

        const inactiveProduct = products.find((product) => !product.active);
        if (inactiveProduct) {
            throw new AppError('PRODUCT_INACTIVE', 'Inactive products cannot be sold.', 400);
        }

        if (channel) {
            const notOnChannel = products.find((product) => product.unavailableChannels.includes(channel.key));
            if (notOnChannel) {
                throw new AppError(
                    'PRODUCT_NOT_ON_CHANNEL',
                    `${notOnChannel.name} isn't sold on ${channel.name}.`,
                    400,
                    { productId: notOnChannel.id, channel: channel.key }
                );
            }
            const byId = new Map(products.map((product) => [product.id, product]));
            payload = {
                ...payload,
                items: payload.items.map((item) => {
                    const product = byId.get(item.productId)!;
                    const unitPrice = computeChannelPrice(
                        normalizeDecimal(product.price),
                        channel,
                        parseChannelPrices(product.channelPrices)[channel.key]
                    );
                    // Keep the client's discount within the server-priced line.
                    const lineSubtotal = roundMoney(item.qty * unitPrice);
                    return { ...item, unitPrice, discount: Math.min(item.discount ?? 0, lineSubtotal) };
                }),
            };
        }

        const productMap = new Map(products.map((product) => [product.id, product]));
        const recipeProductIds = products
            .filter((product) => product.type === ProductType.RECIPE)
            .map((product) => product.id);

        const recipeLinesByProduct = await loadRecipeLines(storeId, recipeProductIds);

        recipeProductIds.forEach((productId) => {
            const lines = recipeLinesByProduct.get(productId) ?? [];
            if (lines.length === 0) {
                throw new AppError(
                    'RECIPE_LINES_REQUIRED',
                    'Recipe products must have at least one recipe line before sale.',
                    400
                );
            }
        });

        const packagingLinesByProduct =
            payload.orderType === OrderType.TAKEOUT
                ? await loadPackagingLines(storeId, uniqueProductIds)
                : new Map<string, PackagingLine[]>();

        const pricedDiscounts = await priceDiscounts(
            storeId,
            normalizeDecimal(store.defaultTaxRate),
            Boolean(channel),
            payload.items,
            payload.discounts
        );

        const { saleItems, totals } = calculateSaleItems(
            payload.items,
            new Map(products.map((p) => [p.id, { name: p.name, basePrice: normalizeDecimal(p.price) }])),
            pricedDiscounts
        );

        const movementDeltas = buildMovementDeltas(
            payload.items,
            products.map((product) => ({ id: product.id, type: product.type })),
            recipeLinesByProduct,
            1,
            payload.orderType,
            packagingLinesByProduct
        );

        const ingredientIds = movementDeltas
            .filter((delta) => delta.itemType === ItemType.INGREDIENT)
            .map((delta) => delta.itemId);
        const ingredients = ingredientIds.length
            ? await prisma.ingredient.findMany({
                  where: {
                      id: { in: ingredientIds },
                      storeId,
                      deletedAt: null,
                  },
                  select: {
                      id: true,
                      name: true,
                      costPerUnit: true,
                  },
              })
            : [];

        if (ingredientIds.length && ingredients.length !== new Set(ingredientIds).size) {
            throw new AppError('INGREDIENT_NOT_FOUND', 'One or more ingredients are missing.', 404);
        }

        const productNames = new Map(products.map((product) => [product.id, product.name]));
        const ingredientNames = new Map(ingredients.map((ingredient) => [ingredient.id, ingredient.name]));

        await ensureStockAvailable(storeId, store.allowNegativeStock, movementDeltas, productNames, ingredientNames);

        const productCostMap = new Map(
            products.map((product) => [product.id, product.cost ? normalizeDecimal(product.cost) : null])
        );
        const ingredientCostMap = new Map(
            ingredients.map((ingredient) => [ingredient.id, normalizeDecimal(ingredient.costPerUnit)])
        );

        const effectiveDate = payload.customDate ?? new Date();

        const sale = await prisma.$transaction(async (tx) => {
            const receiptNumber = await getNextReceiptNumber(tx, storeId);

            const created = await tx.sale.create({
                data: {
                    storeId,
                    cashierId: userId,
                    status: SaleStatus.FINALIZED,
                    receiptNumber,
                    subtotal: new Prisma.Decimal(totals.subtotal),
                    discount: new Prisma.Decimal(totals.discount),
                    tax: new Prisma.Decimal(totals.tax),
                    total: new Prisma.Decimal(totals.total),
                    vatRemoved: new Prisma.Decimal(totals.vatRemoved),
                    vatExemptSales: new Prisma.Decimal(totals.vatExemptSales),
                    paymentMethod: payload.paymentMethod,
                    orderType: payload.orderType,
                    channel: channel?.key ?? null,
                    finalizedAt: effectiveDate,
                    createdAt: effectiveDate,
                },
            });

            if (pricedDiscounts) {
                await tx.saleDiscount.createMany({
                    data: saleDiscountRows(storeId, created.id, userId, pricedDiscounts).map((row) => ({
                        ...row,
                        createdAt: effectiveDate,
                    })),
                });
            }

            await tx.saleItem.createMany({
                data: saleItems.map((item) => ({
                    ...item,
                    saleId: created.id,
                })),
            });

            if (movementDeltas.length) {
                await tx.inventoryMovement.createMany({
                    data: movementDeltas.map((delta) => ({
                        storeId,
                        itemType: delta.itemType,
                        itemId: delta.itemId,
                        qtyDelta: new Prisma.Decimal(delta.qtyDelta),
                        unitCost:
                            delta.itemType === ItemType.PRODUCT
                                ? productCostMap.get(delta.itemId) !== null
                                    ? new Prisma.Decimal(productCostMap.get(delta.itemId) ?? 0)
                                    : null
                                : new Prisma.Decimal(ingredientCostMap.get(delta.itemId) ?? 0),
                        type: MovementType.SALE,
                        referenceType: 'SALE',
                        referenceId: created.id,
                        createdById: userId,
                        createdAt: effectiveDate,
                    })),
                });
            }

            return created;
        });
        appMetrics.saleCompleted(sale);

        const finalized = await saleRepository.getById(storeId, sale.id);
        if (!finalized) {
            throw new AppError('NOT_FOUND', 'Sale not found', 404);
        }

        return mapSaleDetail(finalized, options);
    },
    update: async (
        storeId: string,
        userId: string,
        saleId: string,
        payload: {
            items: SaleItemInput[];
            paymentMethod: PaymentMethod;
            orderType: OrderType;
            discounts?: DiscountApplicationInput[];
        },
        options: SaleDetailOptions = {}
    ) => {
        if (!payload.items.length) {
            throw new AppError('INVALID_ITEMS', 'Sale must include at least one item.', 400);
        }

        const sale = await saleRepository.getById(storeId, saleId);
        if (!sale) {
            throw new AppError('NOT_FOUND', 'Sale not found', 404);
        }
        if (sale.status !== SaleStatus.FINALIZED || sale.voidedAt) {
            throw new AppError('INVALID_STATUS', 'Only finalized sales can be edited.', 400);
        }

        // An editor that doesn't know about discounts would silently drop them (and the holder records).
        const existingDiscounts = sale.discounts ?? [];
        if (existingDiscounts.length && payload.discounts === undefined) {
            throw new AppError(
                'DISCOUNTS_REQUIRED',
                'This sale has discounts; send them with the edit so they are kept.',
                409
            );
        }

        const store = await ensureStore(storeId);
        const uniqueProductIds = Array.from(new Set(payload.items.map((item) => item.productId)));

        const products = await prisma.product.findMany({
            where: {
                storeId,
                deletedAt: null,
                id: { in: uniqueProductIds },
            },
            select: {
                id: true,
                name: true,
                type: true,
                active: true,
                cost: true,
                price: true,
                channelPrices: true,
                unavailableChannels: true,
            },
        });

        if (products.length !== uniqueProductIds.length) {
            throw new AppError('PRODUCT_NOT_FOUND', 'One or more products are missing.', 404);
        }

        // Products already on the sale may have been deactivated since; keep them editable.
        const originalProductIds = new Set(sale.items.map((item) => item.productId));
        const inactiveProduct = products.find((product) => !product.active && !originalProductIds.has(product.id));
        if (inactiveProduct) {
            throw new AppError('PRODUCT_INACTIVE', 'Inactive products cannot be added to a sale.', 400);
        }

        // Lines already on the sale keep the price they were sold at and their
        // original store price, so edits don't rewrite the markup history.
        const originalLines = new Map<string, { unitPrice: number; basePrice: number | null }>();
        sale.items.forEach((item) => {
            if (!originalLines.has(item.productId)) {
                originalLines.set(item.productId, {
                    unitPrice: normalizeDecimal(item.unitPrice),
                    basePrice: item.basePrice !== null ? normalizeDecimal(item.basePrice) : null,
                });
            }
        });

        // Channel (e.g. Grab) sales are priced by the server, as at checkout.
        const channel = sale.channel
            ? parseSalesChannels(store.salesChannels).find((entry) => entry.key === sale.channel)
            : undefined;
        if (channel) {
            const byId = new Map(products.map((product) => [product.id, product]));
            payload = {
                ...payload,
                orderType: channel.alwaysTakeout ? OrderType.TAKEOUT : payload.orderType,
                items: payload.items.map((item) => {
                    const product = byId.get(item.productId)!;
                    const original = originalLines.get(item.productId);
                    const unitPrice = original
                        ? original.unitPrice
                        : computeChannelPrice(
                              normalizeDecimal(product.price),
                              channel,
                              parseChannelPrices(product.channelPrices)[channel.key]
                          );
                    const lineSubtotal = roundMoney(item.qty * unitPrice);
                    return { ...item, unitPrice, discount: Math.min(item.discount ?? 0, lineSubtotal) };
                }),
            };
        }

        // Items added to a channel sale must be sold on that channel.
        const offChannel = sale.channel
            ? products.find(
                  (product) =>
                      !originalProductIds.has(product.id) && product.unavailableChannels.includes(sale.channel as string)
              )
            : undefined;
        if (offChannel) {
            throw new AppError('PRODUCT_NOT_ON_CHANNEL', `${offChannel.name} isn't sold on this sale's channel.`, 400);
        }

        const recipeProductIds = products
            .filter((product) => product.type === ProductType.RECIPE)
            .map((product) => product.id);
        const recipeLinesByProduct = await loadRecipeLines(storeId, recipeProductIds);

        const packagingLinesByProduct =
            payload.orderType === OrderType.TAKEOUT
                ? await loadPackagingLines(storeId, uniqueProductIds)
                : new Map<string, PackagingLine[]>();

        const pricedDiscounts = await priceDiscounts(
            storeId,
            normalizeDecimal(store.defaultTaxRate),
            Boolean(sale.channel),
            payload.items,
            payload.discounts,
            existingDiscounts
        );
        const discountRowsToCreate = pricedDiscounts
            ? saleDiscountRows(storeId, saleId, userId, pricedDiscounts)
            : [];

        const { saleItems, totals } = calculateSaleItems(
            payload.items,
            new Map(
                products.map((p) => [
                    p.id,
                    { name: p.name, basePrice: originalLines.get(p.id)?.basePrice ?? normalizeDecimal(p.price) },
                ])
            ),
            pricedDiscounts
        );

        const nextDeltas = buildMovementDeltas(
            payload.items,
            products.map((product) => ({ id: product.id, type: product.type })),
            recipeLinesByProduct,
            1,
            payload.orderType,
            packagingLinesByProduct
        );

        // What this sale has actually consumed so far (original SALE + any prior edits),
        // rather than recomputing from today's recipes.
        const existingRows = await prisma.inventoryMovement.groupBy({
            by: ['itemType', 'itemId'],
            where: {
                storeId,
                referenceId: saleId,
                type: MovementType.SALE,
            },
            _sum: { qtyDelta: true },
        });
        const existingDeltas: MovementDelta[] = existingRows.map((row) => ({
            itemType: row.itemType,
            itemId: row.itemId,
            qtyDelta: normalizeDecimal(row._sum.qtyDelta),
        }));

        const netDeltas = computeEditDeltas(existingDeltas, nextDeltas);

        const netIngredientIds = netDeltas
            .filter((delta) => delta.itemType === ItemType.INGREDIENT)
            .map((delta) => delta.itemId);
        const netProductIds = netDeltas
            .filter((delta) => delta.itemType === ItemType.PRODUCT)
            .map((delta) => delta.itemId);

        const [ingredients, movementProducts] = await Promise.all([
            netIngredientIds.length
                ? prisma.ingredient.findMany({
                      where: { id: { in: netIngredientIds }, storeId },
                      select: { id: true, name: true, costPerUnit: true },
                  })
                : Promise.resolve([]),
            netProductIds.length
                ? prisma.product.findMany({
                      where: { id: { in: netProductIds }, storeId },
                      select: { id: true, name: true, cost: true },
                  })
                : Promise.resolve([]),
        ]);

        const productNames = new Map(movementProducts.map((product) => [product.id, product.name]));
        const ingredientNames = new Map(ingredients.map((ingredient) => [ingredient.id, ingredient.name]));

        // Only additional consumption can push stock negative.
        await ensureStockAvailable(
            storeId,
            store.allowNegativeStock,
            netDeltas.filter((delta) => delta.qtyDelta < 0),
            productNames,
            ingredientNames
        );

        const productCostMap = new Map(
            movementProducts.map((product) => [product.id, product.cost ? normalizeDecimal(product.cost) : null])
        );
        const ingredientCostMap = new Map(
            ingredients.map((ingredient) => [ingredient.id, normalizeDecimal(ingredient.costPerUnit)])
        );

        const before = {
            subtotal: normalizeDecimal(sale.subtotal),
            discount: normalizeDecimal(sale.discount),
            tax: normalizeDecimal(sale.tax),
            total: normalizeDecimal(sale.total),
            paymentMethod: sale.paymentMethod,
            orderType: sale.orderType,
            channel: sale.channel,
            discounts: discountAuditSummary(existingDiscounts),
            items: sale.items.map((item) => ({
                productId: item.productId,
                name: item.nameSnapshot,
                qty: normalizeDecimal(item.qty),
                unitPrice: normalizeDecimal(item.unitPrice),
                total: normalizeDecimal(item.total),
            })),
        };

        await prisma.$transaction(async (tx) => {
            const updateResult = await tx.sale.updateMany({
                where: {
                    id: saleId,
                    storeId,
                    status: SaleStatus.FINALIZED,
                    voidedAt: null,
                    deletedAt: null,
                },
                data: {
                    subtotal: new Prisma.Decimal(totals.subtotal),
                    discount: new Prisma.Decimal(totals.discount),
                    tax: new Prisma.Decimal(totals.tax),
                    total: new Prisma.Decimal(totals.total),
                    vatRemoved: new Prisma.Decimal(totals.vatRemoved),
                    vatExemptSales: new Prisma.Decimal(totals.vatExemptSales),
                    paymentMethod: payload.paymentMethod,
                    orderType: payload.orderType,
                    editedAt: new Date(),
                },
            });

            if (updateResult.count === 0) {
                throw new AppError('INVALID_STATUS', 'Sale was voided or removed before it could be edited.', 409);
            }

            await tx.saleItem.deleteMany({ where: { saleId } });
            if (existingDiscounts.length) {
                await tx.saleDiscount.deleteMany({ where: { saleId } });
            }
            if (discountRowsToCreate.length) {
                await tx.saleDiscount.createMany({ data: discountRowsToCreate });
            }
            await tx.saleItem.createMany({
                data: saleItems.map((item) => ({ ...item, saleId })),
            });

            if (netDeltas.length) {
                await tx.inventoryMovement.createMany({
                    data: netDeltas.map((delta) => ({
                        storeId,
                        itemType: delta.itemType,
                        itemId: delta.itemId,
                        qtyDelta: new Prisma.Decimal(delta.qtyDelta),
                        unitCost:
                            delta.itemType === ItemType.PRODUCT
                                ? productCostMap.get(delta.itemId) != null
                                    ? new Prisma.Decimal(productCostMap.get(delta.itemId) ?? 0)
                                    : null
                                : new Prisma.Decimal(ingredientCostMap.get(delta.itemId) ?? 0),
                        // Typed SALE so stock and usage reports net correctly; dated with
                        // the sale so day-bucketed reports stay on the original day.
                        type: MovementType.SALE,
                        referenceType: 'SALE_EDIT',
                        referenceId: saleId,
                        createdById: userId,
                        createdAt: sale.createdAt,
                    })),
                });
            }

            await tx.auditLog.create({
                data: {
                    store: { connect: { id: storeId } },
                    actor: { connect: { id: userId } },
                    action: 'SALE_EDITED',
                    entityType: 'Sale',
                    entityId: saleId,
                    meta: {
                        receiptNumber: sale.receiptNumber,
                        before,
                        after: {
                            ...totals,
                            paymentMethod: payload.paymentMethod,
                            orderType: payload.orderType,
                            discounts: discountAuditSummary(
                                discountRowsToCreate.map((row) => ({
                                    code: row.code,
                                    scope: row.scope,
                                    amount: Number(row.amount),
                                    vatRemoved: Number(row.vatRemoved),
                                    holderName: row.holderName ?? null,
                                }))
                            ),
                            items: saleItems.map((item) => ({
                                productId: item.productId,
                                name: item.nameSnapshot,
                                qty: Number(item.qty),
                                unitPrice: Number(item.unitPrice),
                                total: Number(item.total),
                            })),
                        },
                    },
                },
            });
        });

        const updated = await saleRepository.getById(storeId, saleId);
        if (!updated) {
            throw new AppError('NOT_FOUND', 'Sale not found', 404);
        }

        return mapSaleDetail(updated, options);
    },
    /**
     * Owner-only soft delete. A still-finalized sale gives back exactly what it
     * consumed (typed SALE, dated with the sale, so usage reports net out); a
     * voided sale already returned its stock. Always audited with a snapshot.
     */
    deleteSale: async (storeId: string, userId: string, saleId: string, reason?: string | null) => {
        const sale = await saleRepository.getById(storeId, saleId);
        if (!sale) {
            throw new AppError('NOT_FOUND', 'Sale not found', 404);
        }

        const returnsStock = sale.status === SaleStatus.FINALIZED && !sale.voidedAt;
        let reversal: MovementDelta[] = [];
        if (returnsStock) {
            const consumed = await prisma.inventoryMovement.groupBy({
                by: ['itemType', 'itemId'],
                where: { storeId, referenceId: saleId, type: MovementType.SALE },
                _sum: { qtyDelta: true },
            });
            reversal = consumed
                .map((row) => ({
                    itemType: row.itemType,
                    itemId: row.itemId,
                    qtyDelta: Number((-normalizeDecimal(row._sum.qtyDelta)).toFixed(4)),
                }))
                .filter((delta) => Math.abs(delta.qtyDelta) >= QTY_EPSILON);
        }

        const productIds = reversal.filter((d) => d.itemType === ItemType.PRODUCT).map((d) => d.itemId);
        const ingredientIds = reversal.filter((d) => d.itemType === ItemType.INGREDIENT).map((d) => d.itemId);
        const [products, ingredients] = await Promise.all([
            productIds.length
                ? prisma.product.findMany({ where: { id: { in: productIds }, storeId }, select: { id: true, cost: true } })
                : Promise.resolve([]),
            ingredientIds.length
                ? prisma.ingredient.findMany({
                      where: { id: { in: ingredientIds }, storeId },
                      select: { id: true, costPerUnit: true },
                  })
                : Promise.resolve([]),
        ]);
        const productCost = new Map(products.map((p) => [p.id, p.cost !== null ? normalizeDecimal(p.cost) : null]));
        const ingredientCost = new Map(ingredients.map((i) => [i.id, normalizeDecimal(i.costPerUnit)]));

        const receiptLabel = sale.receiptNumber ? `Receipt #${sale.receiptNumber}` : `Sale ${sale.id.slice(-8)}`;

        await prisma.$transaction(async (tx) => {
            const result = await tx.sale.updateMany({
                where: { id: saleId, storeId, deletedAt: null },
                data: { deletedAt: new Date() },
            });
            if (result.count === 0) {
                throw new AppError('NOT_FOUND', 'Sale not found', 404);
            }

            if (reversal.length) {
                await tx.inventoryMovement.createMany({
                    data: reversal.map((delta) => ({
                        storeId,
                        itemType: delta.itemType,
                        itemId: delta.itemId,
                        qtyDelta: new Prisma.Decimal(delta.qtyDelta),
                        unitCost:
                            delta.itemType === ItemType.PRODUCT
                                ? productCost.get(delta.itemId) != null
                                    ? new Prisma.Decimal(productCost.get(delta.itemId) ?? 0)
                                    : null
                                : new Prisma.Decimal(ingredientCost.get(delta.itemId) ?? 0),
                        type: MovementType.SALE,
                        referenceType: 'SALE_DELETE',
                        referenceId: saleId,
                        createdById: userId,
                        createdAt: sale.createdAt,
                    })),
                });
            }

            await tx.auditLog.create({
                data: {
                    store: { connect: { id: storeId } },
                    actor: { connect: { id: userId } },
                    action: 'SALE_DELETED',
                    entityType: 'Sale',
                    entityId: saleId,
                    meta: {
                        itemName: receiptLabel,
                        receiptNumber: sale.receiptNumber,
                        reason: reason?.trim() || null,
                        status: sale.status,
                        saleDate: sale.createdAt.toISOString(),
                        cashier: sale.cashier?.fullName || sale.cashier?.email || null,
                        paymentMethod: sale.paymentMethod,
                        orderType: sale.orderType,
                        channel: sale.channel,
                        subtotal: normalizeDecimal(sale.subtotal),
                        discount: normalizeDecimal(sale.discount),
                        tax: normalizeDecimal(sale.tax),
                        total: normalizeDecimal(sale.total),
                        stockReturned: reversal.length > 0,
                        items: sale.items.map((item) => ({
                            itemName: item.nameSnapshot,
                            qty: normalizeDecimal(item.qty),
                            unitPrice: normalizeDecimal(item.unitPrice),
                            total: normalizeDecimal(item.total),
                        })),
                    } as Prisma.InputJsonValue,
                },
            });
        });

        return { id: saleId, receiptNumber: sale.receiptNumber, stockReturned: reversal.length > 0 };
    },
    /**
     * Owner-only bulk delete of the sales matching the list filters, with the
     * same stock rules as deleteSale (finalized sales give back what they
     * consumed, dated with each sale; voided ones already did). The caller
     * passes the count it showed the owner; if the match differs (new sales,
     * someone else's edits) nothing is deleted. One audit entry summarises it.
     */
    deleteFilteredSales: async (
        storeId: string,
        userId: string,
        filters: Omit<SaleFilters, 'storeId'>,
        options: { expectedCount: number; filterSummary?: string | null; reason?: string | null }
    ) => {
        const sales = await saleRepository.listForBulkDelete({ ...filters, storeId });
        if (sales.length !== options.expectedCount) {
            throw new AppError(
                'SALES_CHANGED',
                `These filters now match ${sales.length} sale${sales.length === 1 ? '' : 's'}, not ${options.expectedCount}. Refresh the list and try again.`,
                409
            );
        }
        const reason = options.reason;

        const returning = sales.filter((sale) => sale.status === SaleStatus.FINALIZED && !sale.voidedAt);
        const saleDate = new Map(returning.map((sale) => [sale.id, sale.createdAt]));

        type Reversal = MovementDelta & { saleId: string };
        const reversal: Reversal[] = [];
        const CHUNK = 5000;
        for (let i = 0; i < returning.length; i += CHUNK) {
            const ids = returning.slice(i, i + CHUNK).map((sale) => sale.id);
            const consumed = await prisma.inventoryMovement.groupBy({
                by: ['referenceId', 'itemType', 'itemId'],
                where: { storeId, referenceId: { in: ids }, type: MovementType.SALE },
                _sum: { qtyDelta: true },
            });
            for (const row of consumed) {
                const qtyDelta = Number((-normalizeDecimal(row._sum.qtyDelta)).toFixed(4));
                if (!row.referenceId || Math.abs(qtyDelta) < QTY_EPSILON) continue;
                reversal.push({ saleId: row.referenceId, itemType: row.itemType, itemId: row.itemId, qtyDelta });
            }
        }

        const productIds = [...new Set(reversal.filter((d) => d.itemType === ItemType.PRODUCT).map((d) => d.itemId))];
        const ingredientIds = [
            ...new Set(reversal.filter((d) => d.itemType === ItemType.INGREDIENT).map((d) => d.itemId)),
        ];
        const [products, ingredients] = await Promise.all([
            productIds.length
                ? prisma.product.findMany({ where: { id: { in: productIds }, storeId }, select: { id: true, cost: true } })
                : Promise.resolve([]),
            ingredientIds.length
                ? prisma.ingredient.findMany({
                      where: { id: { in: ingredientIds }, storeId },
                      select: { id: true, costPerUnit: true },
                  })
                : Promise.resolve([]),
        ]);
        const productCost = new Map(products.map((p) => [p.id, p.cost !== null ? normalizeDecimal(p.cost) : null]));
        const ingredientCost = new Map(ingredients.map((i) => [i.id, normalizeDecimal(i.costPerUnit)]));

        const saleIds = sales.map((sale) => sale.id);
        const voidedCount = sales.filter((sale) => sale.voidedAt || sale.status === SaleStatus.VOIDED).length;
        const finalizedTotal = returning.reduce((sum, sale) => sum + normalizeDecimal(sale.total), 0);

        await prisma.$transaction(
            async (tx) => {
                const result = await tx.sale.updateMany({
                    where: { id: { in: saleIds }, storeId, deletedAt: null },
                    data: { deletedAt: new Date() },
                });
                // Someone deleted or changed a sale meanwhile; roll back rather than
                // return stock for a sale that's already been handled.
                if (result.count !== saleIds.length) {
                    throw new AppError('CONFLICT', 'Sales changed while deleting. Please try again.', 409);
                }

                if (reversal.length) {
                    await tx.inventoryMovement.createMany({
                        data: reversal.map((delta) => ({
                            storeId,
                            itemType: delta.itemType,
                            itemId: delta.itemId,
                            qtyDelta: new Prisma.Decimal(delta.qtyDelta),
                            unitCost:
                                delta.itemType === ItemType.PRODUCT
                                    ? productCost.get(delta.itemId) != null
                                        ? new Prisma.Decimal(productCost.get(delta.itemId) ?? 0)
                                        : null
                                    : new Prisma.Decimal(ingredientCost.get(delta.itemId) ?? 0),
                            type: MovementType.SALE,
                            referenceType: 'SALE_DELETE',
                            referenceId: delta.saleId,
                            createdById: userId,
                            createdAt: saleDate.get(delta.saleId) ?? new Date(),
                        })),
                    });
                }

                await tx.auditLog.create({
                    data: {
                        store: { connect: { id: storeId } },
                        actor: { connect: { id: userId } },
                        action: 'SALES_BULK_DELETED',
                        entityType: 'Store',
                        entityId: storeId,
                        meta: {
                            itemName: `${sales.length} sale${sales.length === 1 ? '' : 's'}${
                                options.filterSummary?.trim() ? ` · ${options.filterSummary.trim()}` : ''
                            }`,
                            reason: reason?.trim() || null,
                            filters: {
                                status: filters.status ?? null,
                                from: filters.from?.toISOString() ?? null,
                                to: filters.to?.toISOString() ?? null,
                                cashierId: filters.cashierId ?? null,
                                paymentMethod: filters.paymentMethod ?? null,
                                productId: filters.productId ?? null,
                                channel: filters.channel ?? null,
                            },
                            deletedCount: sales.length,
                            finalizedCount: returning.length,
                            voidedCount,
                            finalizedTotal: Number(finalizedTotal.toFixed(2)),
                            firstSaleDate: sales[0].createdAt.toISOString(),
                            lastSaleDate: sales[sales.length - 1].createdAt.toISOString(),
                            stockReturned: reversal.length > 0,
                        } as Prisma.InputJsonValue,
                    },
                });
            },
            { timeout: 60_000 }
        );

        return { deletedCount: sales.length, stockReturned: reversal.length > 0 };
    },
    voidSale: async (storeId: string, userId: string, saleId: string, options: SaleDetailOptions = {}) => {
        const sale = await saleRepository.getById(storeId, saleId);
        if (!sale) {
            throw new AppError('NOT_FOUND', 'Sale not found', 404);
        }

        if (sale.status !== SaleStatus.FINALIZED) {
            throw new AppError('INVALID_STATUS', 'Only finalized sales can be voided.', 400);
        }

        if (sale.voidedAt) {
            throw new AppError('ALREADY_VOIDED', 'Sale has already been voided.', 409);
        }

        const items = sale.items.map((item) => ({
            productId: item.productId,
            qty: normalizeDecimal(item.qty),
            unitPrice: normalizeDecimal(item.unitPrice),
            discount: normalizeDecimal(item.discount),
            tax: normalizeDecimal(item.tax),
        }));

        const products = await prisma.product.findMany({
            where: {
                storeId,
                deletedAt: null,
                id: { in: sale.items.map((item) => item.productId) },
            },
            select: {
                id: true,
                type: true,
                name: true,
                cost: true,
            },
        });

        const recipeProductIds = products
            .filter((product) => product.type === ProductType.RECIPE)
            .map((product) => product.id);

        const recipeLinesByProduct = await loadRecipeLines(storeId, recipeProductIds);

        const packagingLinesByProduct =
            sale.orderType === OrderType.TAKEOUT
                ? await loadPackagingLines(storeId, products.map((product) => product.id))
                : new Map<string, PackagingLine[]>();

        const movementDeltas = buildMovementDeltas(
            items,
            products.map((product) => ({ id: product.id, type: product.type })),
            recipeLinesByProduct,
            -1,
            sale.orderType,
            packagingLinesByProduct
        );

        const ingredientIds = movementDeltas
            .filter((delta) => delta.itemType === ItemType.INGREDIENT)
            .map((delta) => delta.itemId);
        const ingredients = ingredientIds.length
            ? await prisma.ingredient.findMany({
                  where: {
                      id: { in: ingredientIds },
                      storeId,
                      deletedAt: null,
                  },
                  select: {
                      id: true,
                      costPerUnit: true,
                  },
              })
            : [];

        const productCostMap = new Map(
            products.map((product) => [product.id, product.cost ? normalizeDecimal(product.cost) : null])
        );
        const ingredientCostMap = new Map(
            ingredients.map((ingredient) => [ingredient.id, normalizeDecimal(ingredient.costPerUnit)])
        );

        await prisma.$transaction(async (tx) => {
            const updateResult = await tx.sale.updateMany({
                where: {
                    id: saleId,
                    storeId,
                    deletedAt: null,
                },
                data: {
                    status: SaleStatus.VOIDED,
                    voidedAt: new Date(),
                },
            });

            if (updateResult.count === 0) {
                throw new AppError('NOT_FOUND', 'Sale not found', 404);
            }

            if (movementDeltas.length) {
                await tx.inventoryMovement.createMany({
                    data: movementDeltas.map((delta) => ({
                        storeId,
                        itemType: delta.itemType,
                        itemId: delta.itemId,
                        qtyDelta: new Prisma.Decimal(delta.qtyDelta),
                        unitCost:
                            delta.itemType === ItemType.PRODUCT
                                ? productCostMap.get(delta.itemId) !== null
                                    ? new Prisma.Decimal(productCostMap.get(delta.itemId) ?? 0)
                                    : null
                                : new Prisma.Decimal(ingredientCostMap.get(delta.itemId) ?? 0),
                        type: MovementType.VOID,
                        referenceType: 'SALE_VOID',
                        referenceId: saleId,
                        createdById: userId,
                    })),
                });
            }
        });
        appMetrics.saleVoided(sale);

        const updated = await saleRepository.getById(storeId, saleId);
        if (!updated) {
            throw new AppError('NOT_FOUND', 'Sale not found', 404);
        }

        return mapSaleDetail(updated, options);
    },

    importSales: async (
        storeId: string,
        importerId: string,
        rawRows: Array<{
            saleId: string;
            date: string;
            status?: string;
            paymentMode: string;
            channel?: string;
            orderType?: string;
            staff: string;
            seniorDiscount: number;
            saleTax?: number;
            productName: string;
            qty: number;
            unitPrice: number;
            lineDiscount?: number;
            lineTax?: number;
            lineTotal: number;
        }>
    ) => {
        const PAYMENT_MODE_MAP: Record<string, PaymentMethod> = {
            cash: PaymentMethod.CASH,
            card: PaymentMethod.CARD,
            'credit card': PaymentMethod.CARD,
            'debit card': PaymentMethod.CARD,
            gcash: PaymentMethod.GCASH,
            maya: PaymentMethod.MAYA,
            paymaya: PaymentMethod.MAYA,
            transfer: PaymentMethod.TRANSFER,
            'bank transfer': PaymentMethod.TRANSFER,
        };

        const ORDER_TYPE_MAP: Record<string, OrderType> = {
            dine_in: OrderType.DINE_IN,
            'dine in': OrderType.DINE_IN,
            dinein: OrderType.DINE_IN,
            takeout: OrderType.TAKEOUT,
            'take out': OrderType.TAKEOUT,
            take_out: OrderType.TAKEOUT,
        };

        const store = await prisma.store.findFirst({
            where: { id: storeId, deletedAt: null },
            select: { timezone: true },
        });
        if (!store) {
            throw new AppError('NOT_FOUND', 'Store not found', 404);
        }
        const timeZone = store.timezone || 'Asia/Manila';

        const storeProducts = await prisma.product.findMany({
            where: { storeId, deletedAt: null },
            select: { id: true, name: true },
        });
        const productByName = new Map(storeProducts.map((p) => [p.name.toLowerCase().trim(), p]));

        const storeMembers = await prisma.storeMember.findMany({
            where: { storeId },
            select: { userId: true, user: { select: { fullName: true, email: true } } },
        });
        const cashierByName = new Map(
            storeMembers.flatMap((m) => {
                const entries: [string, string][] = [];
                if (m.user.fullName) entries.push([m.user.fullName.toLowerCase().trim(), m.userId]);
                if (m.user.email) entries.push([m.user.email.toLowerCase().trim(), m.userId]);
                return entries;
            })
        );

        type ImportGroup = {
            date: Date;
            status: SaleStatus;
            paymentMethod: PaymentMethod;
            channel: string | null;
            orderType: OrderType;
            cashierId: string;
            discount: number;
            tax: number;
            items: {
                productId: string;
                name: string;
                qty: number;
                unitPrice: number;
                discount: number;
                tax: number;
                lineTotal: number;
            }[];
        };

        const groups = new Map<string, ImportGroup>();
        const failedSaleIds = new Set<string>();
        const errors: Array<{ saleId: string; message: string }> = [];

        for (const row of rawRows) {
            const { saleId } = row;
            if (failedSaleIds.has(saleId)) continue;

            if (!row.productName) {
                failedSaleIds.add(saleId);
                groups.delete(saleId);
                errors.push({ saleId, message: 'Skipped: product name is blank in this row' });
                continue;
            }

            const product = productByName.get(row.productName.toLowerCase().trim());
            if (!product) {
                failedSaleIds.add(saleId);
                groups.delete(saleId);
                errors.push({ saleId, message: `Product not found in this store: "${row.productName}"` });
                continue;
            }

            if (!groups.has(saleId)) {
                const paymentMethod = PAYMENT_MODE_MAP[row.paymentMode.toLowerCase().trim()] ?? PaymentMethod.OTHER;
                const parsedDate = parseImportDate(row.date, timeZone);
                const cashierId = (row.staff ? cashierByName.get(row.staff.toLowerCase().trim()) : undefined) ?? importerId;
                const rawChannel = row.channel?.trim() ?? '';
                const channel = rawChannel && rawChannel.toLowerCase() !== 'walk-in' ? rawChannel : null;
                const rawOrderType = row.orderType?.toLowerCase().trim() ?? '';
                const orderType = ORDER_TYPE_MAP[rawOrderType] ?? (channel ? OrderType.TAKEOUT : OrderType.DINE_IN);
                const rawStatus = row.status?.toUpperCase().trim() ?? '';
                const status = rawStatus === SaleStatus.VOIDED ? SaleStatus.VOIDED : SaleStatus.FINALIZED;
                groups.set(saleId, {
                    date: parsedDate ?? new Date(),
                    status,
                    paymentMethod,
                    channel,
                    orderType,
                    cashierId,
                    discount: row.seniorDiscount ?? 0,
                    tax: row.saleTax ?? 0,
                    items: [],
                });
            }

            groups.get(saleId)!.items.push({
                productId: product.id,
                name: product.name,
                qty: row.qty,
                unitPrice: row.unitPrice,
                discount: row.lineDiscount ?? 0,
                tax: row.lineTax ?? 0,
                lineTotal: row.lineTotal,
            });
        }

        let imported = 0;

        const CHUNK_SIZE = 200;
        const groupEntries = Array.from(groups.entries());

        for (let i = 0; i < groupEntries.length; i += CHUNK_SIZE) {
            const chunk = groupEntries.slice(i, i + CHUNK_SIZE);

            try {
                await prisma.$transaction(async (tx) => {
                    const maxResult = await tx.sale.aggregate({
                        where: { storeId },
                        _max: { receiptNumber: true },
                    });
                    let nextReceipt = (maxResult._max.receiptNumber ?? 0) + 1;

                    const saleBatch: Prisma.SaleCreateManyInput[] = [];
                    const itemBatch: Prisma.SaleItemCreateManyInput[] = [];

                    for (const [, sale] of chunk) {
                        const id = randomUUID();
                        const subtotal = roundMoney(sale.items.reduce((sum, i) => sum + roundMoney(i.qty * i.unitPrice), 0));
                        const lineDiscountSum = roundMoney(sale.items.reduce((sum, i) => sum + roundMoney(i.discount), 0));
                        const discount = roundMoney(sale.discount > 0 ? sale.discount : lineDiscountSum);
                        const lineTaxSum = roundMoney(sale.items.reduce((sum, i) => sum + roundMoney(i.tax), 0));
                        const tax = roundMoney(sale.tax > 0 ? sale.tax : lineTaxSum);
                        const total = roundMoney(subtotal - discount);

                        saleBatch.push({
                            id,
                            storeId,
                            cashierId: sale.cashierId,
                            status: sale.status,
                            receiptNumber: nextReceipt++,
                            subtotal: new Prisma.Decimal(subtotal),
                            discount: new Prisma.Decimal(discount),
                            tax: new Prisma.Decimal(tax),
                            total: new Prisma.Decimal(total),
                            paymentMethod: sale.paymentMethod,
                            orderType: sale.orderType,
                            channel: sale.channel,
                            createdAt: sale.date,
                            finalizedAt: sale.date,
                            voidedAt: sale.status === SaleStatus.VOIDED ? sale.date : null,
                        });

                        for (const item of sale.items) {
                            itemBatch.push({
                                saleId: id,
                                productId: item.productId,
                                nameSnapshot: item.name,
                                qty: new Prisma.Decimal(item.qty),
                                unitPrice: new Prisma.Decimal(roundMoney(item.unitPrice)),
                                discount: new Prisma.Decimal(roundMoney(item.discount)),
                                tax: new Prisma.Decimal(roundMoney(item.tax)),
                                total: new Prisma.Decimal(roundMoney(item.lineTotal)),
                            });
                        }
                    }

                    await tx.sale.createMany({ data: saleBatch });
                    await tx.saleItem.createMany({ data: itemBatch });
                });

                imported += chunk.length;
            } catch (err: any) {
                for (const [extSaleId] of chunk) {
                    errors.push({ saleId: extSaleId, message: err.message ?? 'Chunk import failed' });
                }
            }
        }

        return { imported, failed: failedSaleIds.size + (groups.size - imported), errors };
    },
};
