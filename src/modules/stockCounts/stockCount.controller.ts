import { Response } from 'express';
import { asyncHandler } from '../../shared/asyncHandler';
import { AppError } from '../../shared/errors';
import { AuthRequest } from '../../middlewares/auth';
import { hasPermission } from '../../middlewares/requirePermission';
import {
    dailyStockQuerySchema,
    discrepancyQuerySchema,
    resolveLineSchema,
    saveStockCountSchema,
} from './stockCount.schemas';
import { stockCountService } from './stockCount.service';

const requireStoreId = (req: AuthRequest) => {
    const storeId = req.params.storeId;
    if (!storeId) throw new AppError('STORE_REQUIRED', 'Store is required', 400);
    return storeId;
};

const requireUserId = (req: AuthRequest) => {
    const userId = req.user?.sub;
    if (!userId) throw new AppError('UNAUTHORIZED', 'Not signed in', 401);
    return userId;
};

export const getDailyStock = asyncHandler(async (req: AuthRequest, res: Response) => {
    const storeId = requireStoreId(req);
    const query = dailyStockQuerySchema.parse(req.query);
    const result = await stockCountService.getDaily(storeId, query, hasPermission(req, 'inventory.manage'));
    res.status(200).json(result);
});

export const saveStockCount = asyncHandler(async (req: AuthRequest, res: Response) => {
    const storeId = requireStoreId(req);
    const userId = requireUserId(req);
    const payload = saveStockCountSchema.parse(req.body);
    const canManage = hasPermission(req, 'inventory.manage');
    await stockCountService.saveCount(storeId, userId, payload, canManage);
    // Same shape as GET, so counters still only get the blind sheet back.
    const result = await stockCountService.getDaily(
        storeId,
        { date: payload.date, category: payload.category },
        canManage
    );
    res.status(200).json(result);
});

export const adjustStockCountLine = asyncHandler(async (req: AuthRequest, res: Response) => {
    const storeId = requireStoreId(req);
    const userId = requireUserId(req);
    const payload = resolveLineSchema.parse(req.body ?? {});
    const result = await stockCountService.adjustLine(storeId, userId, req.params.lineId, payload.note);
    res.status(200).json(result);
});

export const dismissStockCountLine = asyncHandler(async (req: AuthRequest, res: Response) => {
    const storeId = requireStoreId(req);
    const userId = requireUserId(req);
    const payload = resolveLineSchema.parse(req.body ?? {});
    const result = await stockCountService.dismissLine(storeId, userId, req.params.lineId, payload.note);
    res.status(200).json(result);
});

export const getCountDiscrepancies = asyncHandler(async (req: AuthRequest, res: Response) => {
    const storeId = requireStoreId(req);
    const query = discrepancyQuerySchema.parse(req.query);
    const result = await stockCountService.getDiscrepancies(storeId, query);
    res.status(200).json(result);
});
