import { Response } from 'express';
import { Role } from '@prisma/client';
import { AuthRequest } from '../../middlewares/auth';
import { asyncHandler } from '../../shared/asyncHandler';
import { AppError } from '../../shared/errors';
import { appMetrics } from '../../shared/appMetrics';
import { saleBulkDeleteSchema, saleDeleteSchema, saleExportQuerySchema, saleFinalizeSchema, saleListQuerySchema, saleUpdateSchema } from './sale.schemas';
import { saleService } from './sale.service';
import { hasPermission } from '../../middlewares/requirePermission';

// Full Senior/PWD ID numbers only with "See discount holder IDs"; others see the last 4.
const detailOptions = (req: AuthRequest) => ({ revealHolderIds: hasPermission(req, 'discounts.viewHolders') });
import { escapeCsvValue, parseCSV } from '../../shared/csv';

export const listSales = asyncHandler(async (req: AuthRequest, res: Response) => {
    const storeId = req.params.storeId;
    if (!storeId) {
        throw new AppError('STORE_REQUIRED', 'Store is required', 400);
    }

    const query = saleListQuerySchema.parse(req.query);
    const data = await saleService.list(
        storeId,
        {
            status: query.status,
            from: query.from,
            to: query.to,
            cashierId: query.cashierId,
            paymentMethod: query.paymentMethod,
            productId: query.productId,
            channel: query.channel,
        },
        query.page,
        query.pageSize
    );
    res.status(200).json(data);
});

export const getSale = asyncHandler(async (req: AuthRequest, res: Response) => {
    const storeId = req.params.storeId;
    const saleId = req.params.saleId;
    if (!storeId || !saleId) {
        throw new AppError('BAD_REQUEST', 'Store and sale are required', 400);
    }

    const sale = await saleService.get(storeId, saleId, detailOptions(req));
    res.status(200).json({ sale });
});

export const finalizeSale = asyncHandler(async (req: AuthRequest, res: Response) => {
    const storeId = req.params.storeId;
    const userId = req.user?.sub;
    if (!storeId || !userId) {
        throw new AppError('UNAUTHORIZED', 'Missing store or user context', 401);
    }

    let sale;
    try {
        const payload = saleFinalizeSchema.parse(req.body);
        if (payload.customDate && req.storeRole !== Role.OWNER && !req.user?.isSuperAdmin) {
            throw new AppError('FORBIDDEN', 'Only store owners can customize the sale date.', 403);
        }
        sale = await saleService.finalize(storeId, userId, payload, detailOptions(req));
    } catch (error) {
        appMetrics.saleFinalizeFailed(error);
        throw error;
    }
    res.status(201).json({ sale });
});

export const exportSales = asyncHandler(async (req: AuthRequest, res: Response) => {
    const storeId = req.params.storeId;
    if (!storeId) throw new AppError('STORE_REQUIRED', 'Store is required', 400);

    const query = saleExportQuerySchema.parse(req.query);
    const filters = {
        status: query.status,
        from: query.from,
        to: query.to,
        cashierId: query.cashierId,
        paymentMethod: query.paymentMethod,
        productId: query.productId,
        channel: query.channel,
    };

    const pageSize = 100;
    let page = 1;
    let total = 0;
    let fetchedSales = 0;
    let lastBatchCount = 0;
    const rows: Array<Array<string | number | null | undefined>> = [
        [
            'Sale ID',
            'Date',
            'Status',
            'Staff',
            'Payment Mode',
            'Channel',
            'Order Type',
            'Product Name',
            'Quantity',
            'Unit Price',
            'Line Discount',
            'Line Tax',
            'Line Total',
            'Sale Discount',
            'Sale Tax',
            'Sale Total',
        ],
    ];

    do {
        const data = await saleService.list(storeId, filters, page, pageSize);
        total = data.total;
        lastBatchCount = data.sales.length;
        fetchedSales += lastBatchCount;
        data.sales.forEach((sale) => {
            const saleId = sale.receiptNumber ?? sale.id;
            const date = sale.createdAt instanceof Date ? sale.createdAt.toISOString() : sale.createdAt;
            const staff = sale.cashier?.fullName || sale.cashier?.email || '';
            const channel = sale.channel ?? '';

            if (sale.items.length === 0) {
                rows.push([
                    saleId,
                    date,
                    sale.status,
                    staff,
                    sale.paymentMethod,
                    channel,
                    sale.orderType,
                    '',
                    0,
                    0,
                    0,
                    0,
                    0,
                    sale.discount,
                    sale.tax,
                    sale.total,
                ]);
                return;
            }

            sale.items.forEach((item, index) => {
                rows.push([
                    saleId,
                    date,
                    sale.status,
                    staff,
                    sale.paymentMethod,
                    channel,
                    sale.orderType,
                    item.name,
                    item.qty,
                    item.unitPrice,
                    item.discount,
                    item.tax,
                    item.total,
                    index === 0 ? sale.discount : 0,
                    index === 0 ? sale.tax : 0,
                    index === 0 ? sale.total : 0,
                ]);
            });
        });
        page++;
    } while (fetchedSales < total && lastBatchCount > 0);

    const csv = rows.map((row) => row.map(escapeCsvValue).join(',')).join('\n');
    const filename = `sales-${storeId}-${new Date().toISOString().slice(0, 10)}.csv`;
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.status(200).send(csv);
});

export const importSales = asyncHandler(async (req: AuthRequest & { file?: Express.Multer.File }, res: Response) => {
    const storeId = req.params.storeId;
    const importerId = req.user?.sub;
    if (!storeId) throw new AppError('STORE_REQUIRED', 'Store is required', 400);
    if (!importerId) throw new AppError('UNAUTHORIZED', 'Authentication required', 401);
    if (!req.file) throw new AppError('FILE_REQUIRED', 'CSV file is required', 400);

    const text = req.file.buffer.toString('utf-8');
    const rows = parseCSV(text);
    if (rows.length < 2) throw new AppError('EMPTY_FILE', 'CSV file has no data rows', 400);

    const headers = rows[0].map((h) => h.trim().toLowerCase().replace(/[_\s]/g, ''));
    const col = (...names: string[]) => {
        for (const name of names) {
            const idx = headers.indexOf(name);
            if (idx !== -1) return idx;
        }
        return -1;
    };

    const REQUIRED = ['saleid', 'date', 'productname', 'quantity', 'unitprice'];
    const missing = REQUIRED.filter((h) => col(h) === -1);
    if (missing.length > 0) {
        throw new AppError('INVALID_HEADERS', `CSV missing required columns: ${missing.join(', ')}`, 400);
    }

    const paymentCol = col('paymentmode', 'paymentmethod');
    const staffCol = col('staff', 'cashier');
    const channelCol = col('channel');
    const orderTypeCol = col('ordertype');
    const statusCol = col('status');
    const saleDiscountCol = col('salediscount', 'seniordiscount', 'discount');
    const saleTaxCol = col('saletax', 'tax');
    const lineDiscountCol = col('linediscount');
    const lineTaxCol = col('linetax');
    const lineTotalCol = col('linetotal');

    const rawRows = rows.slice(1).map((r) => {
        const qty = Number(r[col('quantity')]?.trim());
        const unitPrice = Number(r[col('unitprice')]?.trim());
        const lineDiscount = lineDiscountCol !== -1 ? (Number(r[lineDiscountCol]?.trim()) || 0) : 0;
        const lineTax = lineTaxCol !== -1 ? (Number(r[lineTaxCol]?.trim()) || 0) : 0;
        const lineTotal =
            lineTotalCol !== -1
                ? Number(r[lineTotalCol]?.trim())
                : unitPrice * qty - lineDiscount;

        return {
            saleId: r[col('saleid')]?.trim() ?? '',
            date: r[col('date')]?.trim() ?? '',
            status: statusCol !== -1 ? (r[statusCol]?.trim() ?? '') : '',
            paymentMode: paymentCol !== -1 ? (r[paymentCol]?.trim() ?? '') : '',
            channel: channelCol !== -1 ? (r[channelCol]?.trim() ?? '') : '',
            orderType: orderTypeCol !== -1 ? (r[orderTypeCol]?.trim() ?? '') : '',
            staff: staffCol !== -1 ? (r[staffCol]?.trim() ?? '') : '',
            seniorDiscount: saleDiscountCol !== -1 ? (Number(r[saleDiscountCol]?.trim()) || 0) : 0,
            saleTax: saleTaxCol !== -1 ? (Number(r[saleTaxCol]?.trim()) || 0) : 0,
            productName: r[col('productname')]?.trim() ?? '',
            qty,
            unitPrice,
            lineDiscount,
            lineTax,
            lineTotal,
        };
    }).filter((r) => r.saleId);

    const result = await saleService.importSales(storeId, importerId, rawRows);
    res.status(200).json(result);
});

export const updateSale = asyncHandler(async (req: AuthRequest, res: Response) => {
    const storeId = req.params.storeId;
    const saleId = req.params.saleId;
    const userId = req.user?.sub;

    if (!storeId || !saleId || !userId) {
        throw new AppError('BAD_REQUEST', 'Store, sale, and user are required', 400);
    }

    const payload = saleUpdateSchema.parse(req.body);
    const sale = await saleService.update(storeId, userId, saleId, payload, detailOptions(req));
    res.status(200).json({ sale });
});

export const voidSale = asyncHandler(async (req: AuthRequest, res: Response) => {
    const storeId = req.params.storeId;
    const saleId = req.params.saleId;
    const userId = req.user?.sub;

    if (!storeId || !saleId || !userId) {
        throw new AppError('BAD_REQUEST', 'Store, sale, and user are required', 400);
    }

    const sale = await saleService.voidSale(storeId, userId, saleId, detailOptions(req));
    res.status(200).json({ sale });
});

export const deleteSale = asyncHandler(async (req: AuthRequest, res: Response) => {
    const storeId = req.params.storeId;
    const saleId = req.params.saleId;
    const userId = req.user?.sub;
    if (!storeId || !saleId || !userId) {
        throw new AppError('BAD_REQUEST', 'Store, sale, and user are required', 400);
    }
    const { reason } = saleDeleteSchema.parse(req.body ?? {});
    const result = await saleService.deleteSale(storeId, userId, saleId, reason);
    res.status(200).json(result);
});

export const deleteFilteredSales = asyncHandler(async (req: AuthRequest, res: Response) => {
    const storeId = req.params.storeId;
    const userId = req.user?.sub;
    if (!storeId || !userId) {
        throw new AppError('BAD_REQUEST', 'Store and user are required', 400);
    }
    const { confirm: _confirm, expectedCount, filterSummary, reason, ...filters } = saleBulkDeleteSchema.parse(
        req.body ?? {}
    );
    const result = await saleService.deleteFilteredSales(storeId, userId, filters, {
        expectedCount,
        filterSummary,
        reason,
    });
    res.status(200).json(result);
});
