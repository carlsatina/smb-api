import bcrypt from 'bcrypt';
import crypto from 'crypto';
import prisma from '../../lib/prisma';
import { createApp } from '../../src/app';
import request from 'supertest';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { once } from 'events';
import { afterAll } from 'vitest';
import { ProductType, Role } from '@prisma/client';

type CreateUserInput = {
    email?: string;
    password?: string;
    fullName?: string;
};

type CreateStoreInput = {
    name?: string;
    allowNegativeStock?: boolean;
    currency?: string;
    timezone?: string;
};

type CreateProductInput = {
    name?: string;
    type?: ProductType;
    price?: number;
    unit?: string;
};

const uniqueEmail = (prefix: string) =>
    `${prefix}-${crypto.randomUUID().slice(0, 8)}@example.com`;

const openServers = new Set<Server>();

/**
 * An agent for a fresh app instance, served on 127.0.0.1.
 *
 * Supertest's default listens on every interface and then connects to
 * 127.0.0.1. On macOS that random port can also be held on 127.0.0.1 by another
 * app (editors, chat apps…), and the request lands there instead: random 401s,
 * 404s and "socket hang up". Binding to 127.0.0.1 ourselves rules that out.
 */
export const createTestApp = async () => {
    const server = createApp().listen(0, '127.0.0.1');
    openServers.add(server);
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    return request.agent(`http://127.0.0.1:${port}`);
};

afterAll(async () => {
    await Promise.all(
        [...openServers].map(
            (server) =>
                new Promise<void>((resolve) => {
                    server.closeAllConnections();
                    server.close(() => resolve());
                })
        )
    );
    openServers.clear();
});

export const resetDb = async () => {
    await prisma.notification.deleteMany();
    await prisma.stockCountLine.deleteMany();
    await prisma.stockCount.deleteMany();
    await prisma.saleItem.deleteMany();
    await prisma.saleDiscount.deleteMany();
    await prisma.discountType.deleteMany();
    await prisma.purchaseReceiptItem.deleteMany();
    await prisma.purchaseOrderItem.deleteMany();
    await prisma.recipeLine.deleteMany();
    await prisma.productPackaging.deleteMany();
    await prisma.inventoryMovement.deleteMany();
    await prisma.sale.deleteMany();
    await prisma.purchaseReceipt.deleteMany();
    await prisma.purchaseOrder.deleteMany();
    await prisma.recipe.deleteMany();
    await prisma.product.deleteMany();
    await prisma.ingredient.deleteMany();
    await prisma.supplier.deleteMany();
    await prisma.auditLog.deleteMany();
    await prisma.expense.deleteMany();
    await prisma.dailySalesCashierEntry.deleteMany();
    await prisma.dailySalesEntry.deleteMany();
    await prisma.dailySalesGoal.deleteMany();
    await prisma.billingStatement.deleteMany();
    await prisma.userFeature.deleteMany();
    await prisma.storeInvite.deleteMany();
    await prisma.mcpToken.deleteMany();
    await prisma.storeMember.deleteMany();
    await prisma.store.deleteMany();
    await prisma.emailVerificationToken.deleteMany();
    await prisma.passwordResetToken.deleteMany();
    await prisma.refreshToken.deleteMany();
    await prisma.user.deleteMany();
};

export const createUser = async (input: CreateUserInput = {}) => {
    const password = input.password ?? 'password123';
    const email = input.email ?? uniqueEmail('user');
    const passwordHash = await bcrypt.hash(password, 10);

    const user = await prisma.user.create({
        data: {
            email,
            passwordHash,
            fullName: input.fullName ?? 'Test User',
        },
    });

    return { user, password };
};

export const createStoreWithOwner = async (
    userId: string,
    input: CreateStoreInput = {},
    role: Role = Role.OWNER
) => {
    const store = await prisma.store.create({
        data: {
            name: input.name ?? 'Test Store',
            timezone: input.timezone ?? 'Asia/Manila',
            currency: input.currency ?? 'PHP',
            allowNegativeStock: input.allowNegativeStock ?? true,
            lowStockThreshold: 0,
            unitOptions: ['pc'],
            categoryOptions: ['General'],
        },
    });

    await prisma.storeMember.create({
        data: {
            storeId: store.id,
            userId,
            role,
        },
    });

    return store;
};

export const createProduct = async (storeId: string, input: CreateProductInput = {}) => {
    return prisma.product.create({
        data: {
            storeId,
            name: input.name ?? 'Test Product',
            type: input.type ?? ProductType.READY_MADE,
            price: input.price ?? 10,
            unit: input.unit ?? 'pc',
        },
    });
};

export const createSupplier = async (storeId: string, name?: string) => {
    return prisma.supplier.create({
        data: {
            storeId,
            name: name ?? 'Test Supplier',
        },
    });
};
