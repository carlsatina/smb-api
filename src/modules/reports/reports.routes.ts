import { Router } from 'express';
import { authMiddleware } from '../../middlewares/auth';
import { requirePermission } from '../../middlewares/requirePermission';
import {
    exportDiscountBook,
    getDiscountBook,
    getEmployeeSales,
    getExpenseSummary,
    getIngredientUsage,
    getLowStock,
    getPaymentMethodBreakdown,
    getSalesByChannel,
    getProductMargins,
    getProductsSold,
    getProfitSummary,
    getPurchaseSpend,
    getSupplyUsage,
    getSalesByDay,
    getSalesByHour,
    getSalesSummary,
    getTopProducts,
} from './reports.controller';
import { getCountDiscrepancies } from '../stockCounts/stockCount.controller';

export const reportsRouter = Router({ mergeParams: true });


reportsRouter.use(authMiddleware);

reportsRouter.get('/sales-summary', requirePermission('reports.view'), getSalesSummary);
reportsRouter.get('/sales-by-day', requirePermission('reports.view'), getSalesByDay);
reportsRouter.get('/sales-by-hour', requirePermission('reports.view'), getSalesByHour);
reportsRouter.get('/top-products', requirePermission('reports.view'), getTopProducts);
reportsRouter.get('/products-sold', requirePermission('reports.view'), getProductsSold);
reportsRouter.get('/low-stock', requirePermission('reports.view'), getLowStock);
reportsRouter.get('/ingredient-usage', requirePermission('reports.view'), getIngredientUsage);
reportsRouter.get('/supply-usage', requirePermission('reports.view'), getSupplyUsage);
reportsRouter.get('/count-discrepancies', requirePermission('reports.view', 'inventory.manage'), getCountDiscrepancies);
reportsRouter.get('/purchase-spend', requirePermission('reports.view'), getPurchaseSpend);
reportsRouter.get('/product-margins', requirePermission('reports.view'), getProductMargins);
reportsRouter.get('/profit-summary', requirePermission('reports.view'), getProfitSummary);
reportsRouter.get('/expense-summary', requirePermission('reports.view'), getExpenseSummary);
reportsRouter.get('/payment-methods', requirePermission('reports.view'), getPaymentMethodBreakdown);
reportsRouter.get('/sales-by-channel', requirePermission('reports.view'), getSalesByChannel);
reportsRouter.get('/employee-sales', requirePermission('reports.view'), getEmployeeSales);
// Senior/PWD sales book: report viewers see masked IDs; "See discount holder IDs" shows them in full.
reportsRouter.get('/discount-book', requirePermission('reports.view', 'discounts.viewHolders'), getDiscountBook);
reportsRouter.get('/discount-book/export', requirePermission('reports.view', 'discounts.viewHolders'), exportDiscountBook);
