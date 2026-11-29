import cors from 'cors';
import express from 'express';
import { env } from './config/env';
import prisma from '../lib/prisma';
import { requestId } from './middlewares/requestId';
import { requestLogger } from './middlewares/requestLogger';
import { securityHeaders } from './middlewares/securityHeaders';
import { captureHealthCheck } from './shared/errorReporting';
import { aiRouter } from './modules/ai/ai.routes';
import { auditLogRouter } from './modules/auditLogs/auditLog.routes';
import { dailySalesRouter } from './modules/dailySales/dailySales.routes';
import { scheduleRouter } from './modules/schedules/schedule.routes';
import { expenseRouter } from './modules/expenses/expense.routes';
import { adminRouter } from './modules/admin/admin.routes';
import { authRouter } from './modules/auth/auth.routes';
import { getMetricsSnapshot } from './shared/metrics';
import { ingredientRouter } from './modules/ingredients/ingredient.routes';
import { inventoryRouter } from './modules/inventory/inventory.routes';
import { dailyInventoryRouter } from './modules/dailyInventory/dailyInventory.routes';
import { productRouter } from './modules/products/product.routes';
import { productPackagingRouter } from './modules/productPackaging/productPackaging.routes';
import { purchaseOrderRouter } from './modules/purchaseOrders/purchaseOrder.routes';
import { recipeRouter } from './modules/recipes/recipe.routes';
import { reportsRouter } from './modules/reports/reports.routes';
import { saleRouter } from './modules/sales/sale.routes';
import { discountTypeRouter } from './modules/discountTypes/discountType.routes';
import { storeInviteRouter, storeMemberRouter } from './modules/storeMembers/storeMember.routes';
import { storeRouter } from './modules/stores/store.routes';
import { supplierRouter } from './modules/suppliers/supplier.routes';
import { mcpRouter } from './modules/mcp/mcp.routes';
import { mcpTokenRouter } from './modules/mcpTokens/mcpToken.routes';
import { notificationRouter } from './modules/notifications/notification.routes';
import { stockCountRouter } from './modules/stockCounts/stockCount.routes';
import { errorHandler } from './middlewares/errorHandler';

export const createApp = () => {
    const app = express();

    // Makes req.ip the real client address behind Dokploy's Traefik instead of
    // the proxy's (or a client-supplied X-Forwarded-For value). Every per-IP
    // rate limit depends on this.
    app.set('trust proxy', env.trustProxyHops);

    app.use(securityHeaders);
    app.use(
        cors({
            origin: (origin, callback) => {
                if (!origin) {
                    return callback(null, true);
                }
                if (!env.corsOrigins.length) {
                    return callback(null, true);
                }
                return callback(null, env.corsOrigins.includes(origin));
            },
            credentials: true,
            exposedHeaders: ['Content-Disposition'],
        })
    );
    app.use(requestId);
    app.use(requestLogger);
    app.use(express.json({ limit: '1mb' }));

    app.get('/health', async (req, res) => {
        const start = Date.now();
        let dbHealthy = true;
        try {
            await prisma.$queryRaw`SELECT 1`;
        } catch (error) {
            dbHealthy = false;
        }
        captureHealthCheck(dbHealthy ? 'ok' : 'error', Date.now() - start);
        res.status(dbHealthy ? 200 : 503).json({
            status: dbHealthy ? 'ok' : 'degraded',
            db: dbHealthy ? 'ok' : 'error',
            uptime: process.uptime(),
            timestamp: new Date().toISOString(),
        });
    });

    // Operational metrics for correlating a load test's client-side latency
    // with what the server was actually doing. Route timings, event-loop lag,
    // memory and CPU.
    //
    // Disabled unless METRICS_TOKEN is set, and requires it on every request:
    // route names, traffic volumes and error rates are useful to an attacker
    // profiling the service, so this is opt-in rather than opt-out. With no
    // token configured the path 404s like any other unknown route, which does
    // not reveal that the feature exists.
    app.get('/metrics', (req, res) => {
        const expected = process.env.METRICS_TOKEN?.trim();
        if (!expected) {
            res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
            return;
        }

        const provided = req.header('x-metrics-token')?.trim();
        if (provided !== expected) {
            res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
            return;
        }

        const limit = Number(req.query.limit) || 25;
        res.status(200).json(getMetricsSnapshot(limit));
    });

    app.use('/api/v1/auth', authRouter);
    app.use('/api/v1/admin', adminRouter);
    app.use('/api/v1/mcp-tokens', mcpTokenRouter);
    app.use('/api/v1/notifications', notificationRouter);
    app.use('/api/v1/stores', storeRouter);
    app.use('/api/v1/stores/:storeId/products', productRouter);
    app.use('/api/v1/stores/:storeId/ingredients', ingredientRouter);
    app.use('/api/v1/stores/:storeId/products/:productId/recipe-lines', recipeRouter);
    app.use('/api/v1/stores/:storeId/products/:productId/packaging', productPackagingRouter);
    app.use('/api/v1/stores/:storeId/inventory/daily-reports', dailyInventoryRouter);
    app.use('/api/v1/stores/:storeId/inventory', inventoryRouter);
    app.use('/api/v1/stores/:storeId/stock-counts', stockCountRouter);
    app.use('/api/v1/stores/:storeId/sales', saleRouter);
    app.use('/api/v1/stores/:storeId/discount-types', discountTypeRouter);
    app.use('/api/v1/stores/:storeId/reports', reportsRouter);
    app.use('/api/v1/stores/:storeId/purchase-orders', purchaseOrderRouter);
    app.use('/api/v1/stores/:storeId/suppliers', supplierRouter);
    app.use('/api/v1/stores/:storeId/audit-logs', auditLogRouter);
    app.use('/api/v1/stores/:storeId/members', storeMemberRouter);
    app.use('/api/v1/stores/:storeId/invites', storeInviteRouter);
    app.use('/api/v1/stores/:storeId/daily-sales', dailySalesRouter);
    app.use('/api/v1/stores/:storeId/schedule', scheduleRouter);
    app.use('/api/v1/stores/:storeId/expenses', expenseRouter);
    app.use('/api/v1/stores/:storeId/ai', aiRouter);

    // MCP server for AI apps (Claude, ChatGPT, Cursor), authenticated by store MCP tokens.
    app.use('/mcp', mcpRouter);

    app.use(errorHandler);

    return app;
};
