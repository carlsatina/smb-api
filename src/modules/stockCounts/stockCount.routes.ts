import { Router } from 'express';
import { authMiddleware } from '../../middlewares/auth';
import { requirePermission } from '../../middlewares/requirePermission';
import {
    adjustStockCountLine,
    dismissStockCountLine,
    getDailyStock,
    saveStockCount,
} from './stockCount.controller';

export const stockCountRouter = Router({ mergeParams: true });

stockCountRouter.use(authMiddleware);

// Counting is its own permission so cashiers can count without being able to adjust
// stock. Only inventory.manage sees system figures and reconciles discrepancies.
stockCountRouter.get('/daily', requirePermission('inventory.count', 'inventory.manage'), getDailyStock);
stockCountRouter.put('/', requirePermission('inventory.count', 'inventory.manage'), saveStockCount);
stockCountRouter.post('/lines/:lineId/adjust', requirePermission('inventory.manage'), adjustStockCountLine);
stockCountRouter.post('/lines/:lineId/dismiss', requirePermission('inventory.manage'), dismissStockCountLine);
