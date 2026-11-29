import { beforeEach, describe, expect, it } from 'vitest';
import { IngredientCategory, MovementType, Role } from '@prisma/client';
import prisma from '../../lib/prisma';
import { toZonedDateString, zonedStartOfDay } from '../../src/shared/datetime';
import { addDays } from '../../src/shared/stockCountMath';
import { createStoreWithOwner, createTestApp, createUser, resetDb } from './helpers';

type Agent = Awaited<ReturnType<typeof createTestApp>>;

const TZ = 'Asia/Manila';
const today = () => toZonedDateString(new Date(), TZ);

const login = async (agent: Agent, email: string, password: string) => {
    const res = await agent.post('/api/v1/auth/login').send({ email, password });
    expect(res.status).toBe(200);
    return res.body.accessToken as string;
};

const createIngredient = (storeId: string, name: string, category: IngredientCategory = IngredientCategory.RAW_MATERIAL, costPerUnit = 10) =>
    prisma.ingredient.create({ data: { storeId, name, unit: 'pc', category, costPerUnit } });

const move = (storeId: string, itemId: string, qty: number, type: MovementType, createdAt?: Date) =>
    prisma.inventoryMovement.create({
        data: { storeId, itemType: 'INGREDIENT', itemId, qtyDelta: qty, type, ...(createdAt ? { createdAt } : {}) },
    });

const stockOf = async (storeId: string, itemId: string) => {
    const result = await prisma.inventoryMovement.aggregate({
        where: { storeId, itemType: 'INGREDIENT', itemId },
        _sum: { qtyDelta: true },
    });
    return Number(result._sum.qtyDelta ?? 0);
};

/** An owner plus a cashier in the same store, both signed in. */
const setup = async () => {
    const owner = await createUser({ fullName: 'Olive Owner' });
    const cashier = await createUser({ fullName: 'Cass Cashier' });
    const store = await createStoreWithOwner(owner.user.id, { timezone: TZ });
    await prisma.storeMember.create({ data: { storeId: store.id, userId: cashier.user.id, role: Role.CASHIER } });
    const agent = await createTestApp();
    const ownerToken = await login(agent, owner.user.email, owner.password);
    const cashierToken = await login(agent, cashier.user.email, cashier.password);
    return { store, agent, owner: owner.user, ownerToken, cashierToken };
};

const saveCount = (agent: Agent, token: string, storeId: string, body: Record<string, unknown>) =>
    agent.put(`/api/v1/stores/${storeId}/stock-counts`).set('Authorization', `Bearer ${token}`).send(body);

const getDaily = (agent: Agent, token: string, storeId: string, date: string, category = 'RAW_MATERIAL') =>
    agent
        .get(`/api/v1/stores/${storeId}/stock-counts/daily`)
        .query({ date, category })
        .set('Authorization', `Bearer ${token}`);

describe('daily stock counts', () => {
    beforeEach(async () => {
        await resetDb();
    });

    it('gives counters a blind sheet, never changes stock, and alerts owners on a discrepancy', async () => {
        const { store, agent, ownerToken, cashierToken } = await setup();
        const cheese = await createIngredient(store.id, 'Cheese');
        await move(store.id, cheese.id, 50, MovementType.PURCHASE_RECEIPT);

        const blind = await getDaily(agent, cashierToken, store.id, today());
        expect(blind.status).toBe(200);
        expect(blind.body.canSeeSystem).toBe(false);
        expect(blind.body.items[0]).toEqual({
            itemType: 'INGREDIENT',
            itemId: cheese.id,
            name: 'Cheese',
            unit: 'pc',
            countedQty: null,
            locked: false,
        });

        const saved = await saveCount(agent, cashierToken, store.id, {
            date: today(),
            category: 'RAW_MATERIAL',
            counts: [{ itemId: cheese.id, countedQty: 46 }],
        });
        expect(saved.status).toBe(200);
        expect(saved.body.items[0]).not.toHaveProperty('line');
        expect(saved.body.items[0].countedQty).toBe(46);
        expect(await stockOf(store.id, cheese.id)).toBe(50);

        const full = await getDaily(agent, ownerToken, store.id, today());
        const line = full.body.items[0].line;
        expect(line).toMatchObject({ expectedQty: 50, countedQty: 46, variance: -4, newVariance: -4, flagged: true, status: 'OPEN' });
        expect(full.body.items[0]).toMatchObject({ startQty: 0, deliveredQty: 50, usedQty: 0, endQty: 50 });
        expect(full.body.summary).toMatchObject({ counted: 1, flagged: 1, open: 1, shortValue: 40 });

        const notes = await agent.get('/api/v1/notifications').set('Authorization', `Bearer ${ownerToken}`);
        expect(notes.body.unreadCount).toBe(1);
        expect(notes.body.notifications[0].body).toContain('Cheese');
        expect(notes.body.notifications[0].link).toContain('/inventory/daily-stock');

        // The person who counted isn't notified about their own count.
        const cashierNotes = await agent.get('/api/v1/notifications').set('Authorization', `Bearer ${cashierToken}`);
        expect(cashierNotes.body.unreadCount).toBe(0);
    });

    it('does not flag gaps within the threshold, or supplies at all', async () => {
        const { store, agent, ownerToken, cashierToken } = await setup();
        const flour = await createIngredient(store.id, 'Flour');
        const gloves = await createIngredient(store.id, 'Gloves', IngredientCategory.SUPPLY);
        await move(store.id, flour.id, 100, MovementType.PURCHASE_RECEIPT);
        await move(store.id, gloves.id, 100, MovementType.PURCHASE_RECEIPT);

        await saveCount(agent, cashierToken, store.id, { date: today(), category: 'RAW_MATERIAL', counts: [{ itemId: flour.id, countedQty: 96 }] });
        await saveCount(agent, cashierToken, store.id, { date: today(), category: 'SUPPLY', counts: [{ itemId: gloves.id, countedQty: 40 }] });

        const flourDay = await getDaily(agent, ownerToken, store.id, today());
        expect(flourDay.body.items[0].line.flagged).toBe(false);
        const supplyDay = await getDaily(agent, ownerToken, store.id, today(), 'SUPPLY');
        expect(supplyDay.body.items[0].line).toMatchObject({ newVariance: -60, flagged: false });

        const notes = await agent.get('/api/v1/notifications').set('Authorization', `Bearer ${ownerToken}`);
        expect(notes.body.unreadCount).toBe(0);
    });

    it('uses the per-item threshold over the store default', async () => {
        const { store, agent, ownerToken, cashierToken } = await setup();
        const cups = await createIngredient(store.id, 'Cups', IngredientCategory.PACKAGING);
        await prisma.ingredient.update({ where: { id: cups.id }, data: { countVariancePct: 20, countVarianceMinQty: 2 } });
        await move(store.id, cups.id, 10, MovementType.PURCHASE_RECEIPT);

        await saveCount(agent, cashierToken, store.id, { date: today(), category: 'PACKAGING', counts: [{ itemId: cups.id, countedQty: 9 }] });
        const day = await getDaily(agent, ownerToken, store.id, today(), 'PACKAGING');
        expect(day.body.items[0].line).toMatchObject({ newVariance: -1, flagged: false, thresholdPct: 20, thresholdMinQty: 2 });
    });

    it('compares against the last count, so an unreconciled gap is not flagged again', async () => {
        const { store, agent, ownerToken, cashierToken } = await setup();
        const cheese = await createIngredient(store.id, 'Cheese');
        const yesterday = addDays(today(), -1);
        const yesterdayNoon = new Date(zonedStartOfDay(yesterday, TZ).getTime() + 12 * 3600_000);
        await move(store.id, cheese.id, 80, MovementType.PURCHASE_RECEIPT, new Date(yesterdayNoon.getTime() - 3600_000));
        await move(store.id, cheese.id, -30, MovementType.SALE, yesterdayNoon);

        const first = await saveCount(agent, cashierToken, store.id, { date: yesterday, category: 'RAW_MATERIAL', counts: [{ itemId: cheese.id, countedQty: 46 }] });
        expect(first.status).toBe(200);

        await move(store.id, cheese.id, -10, MovementType.SALE);
        await saveCount(agent, cashierToken, store.id, { date: today(), category: 'RAW_MATERIAL', counts: [{ itemId: cheese.id, countedQty: 36 }] });

        const day = await getDaily(agent, ownerToken, store.id, today());
        expect(day.body.items[0].startQty).toBe(50);
        expect(day.body.items[0].line).toMatchObject({ expectedQty: 40, variance: -4, baselineQty: 36, newVariance: 0, flagged: false });

        const notes = await agent.get('/api/v1/notifications').set('Authorization', `Bearer ${ownerToken}`);
        expect(notes.body.unreadCount).toBe(1); // only yesterday's
    });

    it('lets inventory.manage adjust stock from the latest count and covers earlier gaps', async () => {
        const { store, agent, ownerToken, cashierToken } = await setup();
        const cheese = await createIngredient(store.id, 'Cheese');
        const yesterday = addDays(today(), -1);
        await move(store.id, cheese.id, 50, MovementType.PURCHASE_RECEIPT, new Date(zonedStartOfDay(yesterday, TZ).getTime() + 3600_000));
        await saveCount(agent, cashierToken, store.id, { date: yesterday, category: 'RAW_MATERIAL', counts: [{ itemId: cheese.id, countedQty: 46 }] });
        await saveCount(agent, cashierToken, store.id, { date: today(), category: 'RAW_MATERIAL', counts: [{ itemId: cheese.id, countedQty: 44 }] });

        const before = await getDaily(agent, ownerToken, store.id, yesterday);
        const oldLine = before.body.items[0].line;
        expect(oldLine.superseded).toBe(true);
        const stale = await agent
            .post(`/api/v1/stores/${store.id}/stock-counts/lines/${oldLine.id}/adjust`)
            .set('Authorization', `Bearer ${ownerToken}`)
            .send({});
        expect(stale.status).toBe(409);
        expect(stale.body.error?.code).toBe('SUPERSEDED');

        const latest = (await getDaily(agent, ownerToken, store.id, today())).body.items[0].line;
        const denied = await agent
            .post(`/api/v1/stores/${store.id}/stock-counts/lines/${latest.id}/adjust`)
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({});
        expect(denied.status).toBe(403);

        const adjusted = await agent
            .post(`/api/v1/stores/${store.id}/stock-counts/lines/${latest.id}/adjust`)
            .set('Authorization', `Bearer ${ownerToken}`)
            .send({ note: 'Confirmed with staff' });
        expect(adjusted.status).toBe(200);
        expect(adjusted.body.qtyDelta).toBe(-6);
        expect(await stockOf(store.id, cheese.id)).toBe(44);

        const movement = await prisma.inventoryMovement.findUnique({ where: { id: adjusted.body.movementId } });
        expect(movement).toMatchObject({ type: MovementType.STOCK_ADJUSTMENT, referenceType: 'STOCK_COUNT' });

        const after = await getDaily(agent, ownerToken, store.id, yesterday);
        expect(after.body.items[0].line.status).toBe('ADJUSTED');

        const notes = await agent.get('/api/v1/notifications').set('Authorization', `Bearer ${ownerToken}`);
        expect(notes.body.unreadCount).toBe(0);

        const recount = await saveCount(agent, cashierToken, store.id, { date: today(), category: 'RAW_MATERIAL', counts: [{ itemId: cheese.id, countedQty: 40 }] });
        expect(recount.status).toBe(409);
        expect(recount.body.error?.code).toBe('LINE_RESOLVED');

        // Re-sending the same figure for the adjusted item is fine (nothing changes).
        const same = await saveCount(agent, cashierToken, store.id, { date: today(), category: 'RAW_MATERIAL', counts: [{ itemId: cheese.id, countedQty: 44 }] });
        expect(same.status).toBe(200);
    });

    it('posts an adjustment once even when Adjust is sent twice at the same time', async () => {
        const { store, agent, ownerToken, cashierToken } = await setup();
        const cheese = await createIngredient(store.id, 'Cheese');
        await move(store.id, cheese.id, 50, MovementType.PURCHASE_RECEIPT);
        await saveCount(agent, cashierToken, store.id, { date: today(), category: 'RAW_MATERIAL', counts: [{ itemId: cheese.id, countedQty: 45 }] });
        const line = (await getDaily(agent, ownerToken, store.id, today())).body.items[0].line;

        const send = () =>
            agent.post(`/api/v1/stores/${store.id}/stock-counts/lines/${line.id}/adjust`).set('Authorization', `Bearer ${ownerToken}`).send({});
        const results = await Promise.all([send(), send()]);
        expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
        expect(await stockOf(store.id, cheese.id)).toBe(45);
    });

    it('does not ask again for a correction already posted when an earlier day is counted later', async () => {
        const { store, agent, ownerToken } = await setup();
        const cheese = await createIngredient(store.id, 'Cheese');
        const dayOne = addDays(today(), -2);
        const dayTwo = addDays(today(), -1);
        await move(store.id, cheese.id, 50, MovementType.PURCHASE_RECEIPT, new Date(zonedStartOfDay(dayOne, TZ).getTime() + 3600_000));

        await saveCount(agent, ownerToken, store.id, { date: dayOne, category: 'RAW_MATERIAL', counts: [{ itemId: cheese.id, countedQty: 45 }] });
        const first = (await getDaily(agent, ownerToken, store.id, dayOne)).body.items[0].line;
        await agent.post(`/api/v1/stores/${store.id}/stock-counts/lines/${first.id}/adjust`).set('Authorization', `Bearer ${ownerToken}`).send({});
        expect(await stockOf(store.id, cheese.id)).toBe(45);

        // Day two is counted afterwards and matches the shelf: no gap left to adjust.
        await saveCount(agent, ownerToken, store.id, { date: dayTwo, category: 'RAW_MATERIAL', counts: [{ itemId: cheese.id, countedQty: 45 }] });
        const second = (await getDaily(agent, ownerToken, store.id, dayTwo)).body.items[0].line;
        expect(second).toMatchObject({ expectedQty: 45, variance: 0, newVariance: 0, flagged: false });
    });

    it('merges a recount: other items and dismissed lines stay', async () => {
        const { store, agent, ownerToken, cashierToken } = await setup();
        const cheese = await createIngredient(store.id, 'Cheese');
        const flour = await createIngredient(store.id, 'Flour');
        await move(store.id, cheese.id, 50, MovementType.PURCHASE_RECEIPT);
        await move(store.id, flour.id, 100, MovementType.PURCHASE_RECEIPT);
        await saveCount(agent, cashierToken, store.id, {
            date: today(),
            category: 'RAW_MATERIAL',
            counts: [{ itemId: cheese.id, countedQty: 40 }, { itemId: flour.id, countedQty: 100 }],
        });
        const cheeseLine = (await getDaily(agent, ownerToken, store.id, today())).body.items.find((item: { itemId: string }) => item.itemId === cheese.id).line;
        await agent.post(`/api/v1/stores/${store.id}/stock-counts/lines/${cheeseLine.id}/dismiss`).set('Authorization', `Bearer ${ownerToken}`).send({ note: 'Back shelf' });

        const recount = await saveCount(agent, cashierToken, store.id, { date: today(), category: 'RAW_MATERIAL', counts: [{ itemId: flour.id, countedQty: 98 }] });
        expect(recount.status).toBe(200);
        const day = await getDaily(agent, ownerToken, store.id, today());
        const byId = Object.fromEntries(day.body.items.map((item: { itemId: string }) => [item.itemId, item]));
        expect(byId[cheese.id].line).toMatchObject({ status: 'DISMISSED', resolutionNote: 'Back shelf', countedQty: 40 });
        expect(byId[flour.id].line).toMatchObject({ countedQty: 98, variance: -2 });

        const changeDismissed = await saveCount(agent, cashierToken, store.id, { date: today(), category: 'RAW_MATERIAL', counts: [{ itemId: cheese.id, countedQty: 41 }] });
        expect(changeDismissed.status).toBe(409);
    });

    it('saves one count when two people save the first count at the same time', async () => {
        const { store, agent, ownerToken, cashierToken } = await setup();
        const cheese = await createIngredient(store.id, 'Cheese');
        const body = { date: today(), category: 'RAW_MATERIAL', counts: [{ itemId: cheese.id, countedQty: 5 }] };
        const results = await Promise.all([saveCount(agent, cashierToken, store.id, body), saveCount(agent, ownerToken, store.id, body)]);
        expect(results.map((res) => res.status)).toEqual([200, 200]);
        expect(await prisma.stockCount.count({ where: { storeId: store.id } })).toBe(1);
    });

    it('rejects dates that do not exist', async () => {
        const { store, agent, ownerToken } = await setup();
        const res = await getDaily(agent, ownerToken, store.id, '2026-02-31');
        expect(res.status).toBe(400);
    });

    it('dismissing a miscount leaves stock alone and skips it as the next baseline', async () => {
        const { store, agent, ownerToken, cashierToken } = await setup();
        const cheese = await createIngredient(store.id, 'Cheese');
        const yesterday = addDays(today(), -1);
        await move(store.id, cheese.id, 50, MovementType.PURCHASE_RECEIPT, new Date(zonedStartOfDay(yesterday, TZ).getTime() + 3600_000));
        await saveCount(agent, cashierToken, store.id, { date: yesterday, category: 'RAW_MATERIAL', counts: [{ itemId: cheese.id, countedQty: 30 }] });

        const line = (await getDaily(agent, ownerToken, store.id, yesterday)).body.items[0].line;
        const dismissed = await agent
            .post(`/api/v1/stores/${store.id}/stock-counts/lines/${line.id}/dismiss`)
            .set('Authorization', `Bearer ${ownerToken}`)
            .send({ note: 'Missed the back shelf' });
        expect(dismissed.status).toBe(200);
        expect(await stockOf(store.id, cheese.id)).toBe(50);

        await saveCount(agent, cashierToken, store.id, { date: today(), category: 'RAW_MATERIAL', counts: [{ itemId: cheese.id, countedQty: 50 }] });
        const day = await getDaily(agent, ownerToken, store.id, today());
        expect(day.body.items[0].line).toMatchObject({ baselineQty: 50, newVariance: 0, flagged: false });
    });

    it('limits counters to today and yesterday, and refuses future days', async () => {
        const { store, agent, ownerToken, cashierToken } = await setup();
        const cheese = await createIngredient(store.id, 'Cheese');
        const body = (date: string) => ({ date, category: 'RAW_MATERIAL', counts: [{ itemId: cheese.id, countedQty: 1 }] });

        expect((await saveCount(agent, cashierToken, store.id, body(addDays(today(), -3)))).status).toBe(403);
        expect((await saveCount(agent, ownerToken, store.id, body(addDays(today(), -3)))).status).toBe(200);
        expect((await saveCount(agent, ownerToken, store.id, body(addDays(today(), 1)))).status).toBe(400);
    });

    it('refuses items outside the category', async () => {
        const { store, agent, cashierToken } = await setup();
        const gloves = await createIngredient(store.id, 'Gloves', IngredientCategory.SUPPLY);
        const res = await saveCount(agent, cashierToken, store.id, { date: today(), category: 'RAW_MATERIAL', counts: [{ itemId: gloves.id, countedQty: 1 }] });
        expect(res.status).toBe(404);
    });

    it('reports flagged counts over a date range', async () => {
        const { store, agent, ownerToken, cashierToken } = await setup();
        const cheese = await createIngredient(store.id, 'Cheese', IngredientCategory.RAW_MATERIAL, 25);
        await move(store.id, cheese.id, 50, MovementType.PURCHASE_RECEIPT);
        await saveCount(agent, cashierToken, store.id, { date: today(), category: 'RAW_MATERIAL', counts: [{ itemId: cheese.id, countedQty: 46 }] });

        const res = await agent
            .get(`/api/v1/stores/${store.id}/reports/count-discrepancies`)
            .query({ from: addDays(today(), -7), to: today() })
            .set('Authorization', `Bearer ${ownerToken}`);
        expect(res.status).toBe(200);
        expect(res.body.summary).toMatchObject({ flagged: 1, open: 1, shortValue: 100 });
        expect(res.body.items[0]).toMatchObject({ name: 'Cheese', timesFlagged: 1, netQty: -4, netValue: -100 });
    });
});
