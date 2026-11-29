import { AiProvider, Prisma, Role, Store, StoreType, SupplyCostBasis } from '@prisma/client';
import prisma from '../../../lib/prisma';
import { AppError } from '../../shared/errors';
import { BILLING_SUSPENDED_MESSAGE, findOverdueByOwner, OverdueMonth } from '../../shared/billingStatus';
import { decryptSecret, encryptSecret } from '../../shared/crypto';
import { listAiModels, testAiConnection } from '../../shared/aiClient';
import { DEFAULT_CATEGORY_OPTIONS, DEFAULT_EXPENSE_CATEGORY_OPTIONS, DEFAULT_UNIT_OPTIONS } from './store.defaults';
import { normalizeSubcategoryOptions, parseSubcategoryOptions, SubcategoryOptions } from '../../shared/subcategories';
import { normalizeSalesChannels, parseSalesChannels, SalesChannel } from '../../shared/salesChannels';
import {
    DEFAULT_ROLE_PERMISSIONS,
    EDITABLE_ROLES,
    EditableRole,
    effectivePermissions,
    overridesFromMatrix,
    parseMemberPermissionOverrides,
    parseRolePermissionOverrides,
    PERMISSIONS,
    PermissionKey,
    permissionMatrix,
} from '../../shared/permissions';

// Maps a raw Store row to a client-safe shape. The encrypted AI API key is never
// exposed — only whether a key is configured and its last 4 characters.
const toStoreDto = (store: Store) => {
    const { aiApiKeyEncrypted, aiApiKeyLast4, ...rest } = store;
    return {
        ...rest,
        lowStockThreshold: Number(store.lowStockThreshold ?? 0),
        countVariancePct: Number(store.countVariancePct ?? 5),
        defaultTaxRate: Number(store.defaultTaxRate ?? 0),
        defaultDiscount: Number(store.defaultDiscount ?? 0),
        subcategoryOptions: parseSubcategoryOptions(store.subcategoryOptions),
        salesChannels: parseSalesChannels(store.salesChannels),
        aiApiKeySet: Boolean(aiApiKeyEncrypted),
        aiApiKeyLast4: aiApiKeyLast4 ?? null,
    };
};

type CreateStoreInput = {
    name: string;
    storeType?: StoreType;
    timezone?: string;
    currency?: string;
    allowNegativeStock?: boolean;
    lowStockThreshold?: number;
    unitOptions?: string[];
    categoryOptions?: string[];
    subcategoryOptions?: SubcategoryOptions;
    expenseCategoryOptions?: string[];
    defaultTaxRate?: number;
    defaultDiscount?: number;
};

type UpdateStoreInput = {
    name?: string;
    storeType?: StoreType;
    timezone?: string;
    currency?: string;
    allowNegativeStock?: boolean;
    lowStockThreshold?: number;
    unitOptions?: string[];
    categoryOptions?: string[];
    subcategoryOptions?: SubcategoryOptions;
    expenseCategoryOptions?: string[];
    defaultTaxRate?: number;
    defaultDiscount?: number;
    cashierSalesHistoryLimit?: number | null;
    paymentMethods?: string[];
    salesChannels?: Array<Omit<SalesChannel, 'key'> & { key?: string | null }>;
    supplyCostBasis?: SupplyCostBasis;
    countVariancePct?: number;
};

const normalizeOptions = (options: string[] | undefined, fallback: string[]) => {
    if (!options) return fallback;
    const normalized: string[] = [];
    options.forEach((option) => {
        const value = option.trim();
        if (!value) return;
        if (normalized.some((entry) => entry.toLowerCase() === value.toLowerCase())) return;
        normalized.push(value);
    });
    return normalized.length > 0 ? normalized : fallback;
};

export const storeService = {
    listStores: async (userId: string) => {
        const memberships = await prisma.storeMember.findMany({
            where: {
                userId,
                deletedAt: null,
                // A suspended member is refused at every store route, so listing
                // the store would only offer them a door that does not open.
                suspendedAt: null,
                store: {
                    deletedAt: null,
                },
            },
            include: {
                store: true,
            },
            orderBy: {
                createdAt: 'desc',
            },
        });

        // Billing status per store comes from its billed (earliest) owner.
        const billedOwners = await prisma.storeMember.findMany({
            where: {
                storeId: { in: memberships.map((m) => m.store.id) },
                role: Role.OWNER,
                deletedAt: null,
            },
            orderBy: { createdAt: 'asc' },
            select: { storeId: true, userId: true, user: { select: { billingSuspendedAt: true } } },
        });
        const ownerByStore = new Map<string, (typeof billedOwners)[number]>();
        for (const row of billedOwners) {
            if (!ownerByStore.has(row.storeId)) ownerByStore.set(row.storeId, row);
        }
        const overdueByOwner = await findOverdueByOwner([...new Set(billedOwners.map((o) => o.userId))]);

        return memberships.map((membership) => {
            const billedOwner = ownerByStore.get(membership.store.id);
            // Amounts owed are only shown to people who manage the account.
            const seesBilling = membership.role === Role.OWNER || membership.role === Role.ADMIN;
            const overdue: OverdueMonth[] = billedOwner ? overdueByOwner.get(billedOwner.userId) ?? [] : [];
            return {
                id: membership.store.id,
                name: membership.store.name,
                storeType: membership.store.storeType,
                timezone: membership.store.timezone,
                currency: membership.store.currency,
                allowNegativeStock: membership.store.allowNegativeStock,
                lowStockThreshold: Number(membership.store.lowStockThreshold ?? 0),
                unitOptions: membership.store.unitOptions,
                categoryOptions: membership.store.categoryOptions,
                subcategoryOptions: parseSubcategoryOptions(membership.store.subcategoryOptions),
                salesChannels: parseSalesChannels(membership.store.salesChannels),
                expenseCategoryOptions: membership.store.expenseCategoryOptions,
                supplyCostBasis: membership.store.supplyCostBasis,
                countVariancePct: Number(membership.store.countVariancePct ?? 5),
                defaultTaxRate: Number(membership.store.defaultTaxRate ?? 0),
                defaultDiscount: Number(membership.store.defaultDiscount ?? 0),
                cashierSalesHistoryLimit: membership.store.cashierSalesHistoryLimit ?? null,
                paymentMethods: membership.store.paymentMethods,
                aiProvider: membership.store.aiProvider ?? null,
                aiModel: membership.store.aiModel ?? null,
                aiApiKeySet: Boolean(membership.store.aiApiKeyEncrypted),
                aiApiKeyLast4: membership.store.aiApiKeyLast4 ?? null,
                role: membership.role,
                permissions: effectivePermissions(
                    membership.role,
                    parseRolePermissionOverrides(membership.store.rolePermissions),
                    parseMemberPermissionOverrides(membership.permissionOverrides)
                ),
                billingSuspended: Boolean(billedOwner?.user.billingSuspendedAt),
                billingOverdue: seesBilling ? overdue : [],
            };
        });
    },
    createStore: async (userId: string, input: CreateStoreInput) => {
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { emailVerifiedAt: true, billingSuspendedAt: true },
        });

        if (!user) {
            throw new AppError('NOT_FOUND', 'User not found', 404);
        }

        if (!user.emailVerifiedAt) {
            throw new AppError('EMAIL_NOT_VERIFIED', 'Verify your email to create a store.', 403);
        }
        if (user.billingSuspendedAt) {
            throw new AppError('BILLING_SUSPENDED', BILLING_SUSPENDED_MESSAGE, 402);
        }

        const memberships = await prisma.storeMember.findMany({
            where: {
                userId,
                deletedAt: null,
            },
            select: {
                role: true,
            },
        });

        const hasOwnerRole = memberships.some((membership) => membership.role === Role.OWNER);
        if (memberships.length > 0 && !hasOwnerRole) {
            throw new AppError('OWNER_REQUIRED', 'Only owners can create new stores.', 403);
        }

        return prisma.$transaction(async (tx) => {
            const store = await tx.store.create({
                data: {
                    name: input.name,
                    storeType: input.storeType ?? StoreType.RETAIL,
                    timezone: input.timezone ?? 'Asia/Manila',
                    currency: input.currency ?? 'PHP',
                    allowNegativeStock: input.allowNegativeStock ?? false,
                    lowStockThreshold: input.lowStockThreshold ?? 0,
                    unitOptions: normalizeOptions(input.unitOptions, DEFAULT_UNIT_OPTIONS),
                    categoryOptions: normalizeOptions(input.categoryOptions, DEFAULT_CATEGORY_OPTIONS),
                    subcategoryOptions: normalizeSubcategoryOptions(
                        input.subcategoryOptions ?? {},
                        normalizeOptions(input.categoryOptions, DEFAULT_CATEGORY_OPTIONS)
                    ),
                    expenseCategoryOptions: normalizeOptions(input.expenseCategoryOptions, DEFAULT_EXPENSE_CATEGORY_OPTIONS),
                    defaultTaxRate: input.defaultTaxRate ?? 0,
                    defaultDiscount: input.defaultDiscount ?? 0,
                },
            });

            await tx.storeMember.create({
                data: {
                    storeId: store.id,
                    userId,
                    role: Role.OWNER,
                },
            });

            return toStoreDto(store);
        });
    },
    updateStore: async (storeId: string, input: UpdateStoreInput, actorId?: string) => {
        const existing = await prisma.store.findFirst({
            where: {
                id: storeId,
                deletedAt: null,
            },
        });

        if (!existing) {
            return null;
        }

        const data: Prisma.StoreUpdateInput = {};
        if (input.name !== undefined) {
            data.name = input.name;
        }
        if (input.storeType !== undefined) {
            data.storeType = input.storeType;
        }
        if (input.timezone !== undefined) {
            data.timezone = input.timezone;
        }
        if (input.currency !== undefined) {
            data.currency = input.currency;
        }
        if (input.allowNegativeStock !== undefined) {
            data.allowNegativeStock = input.allowNegativeStock;
        }
        // Changing how supplies hit net profit rewrites past report figures, so it is audited.
        const supplyCostBasisChanged =
            input.supplyCostBasis !== undefined && input.supplyCostBasis !== existing.supplyCostBasis;
        if (supplyCostBasisChanged) {
            data.supplyCostBasis = input.supplyCostBasis;
        }
        if (input.lowStockThreshold !== undefined) {
            data.lowStockThreshold = input.lowStockThreshold;
        }
        if (input.countVariancePct !== undefined) {
            data.countVariancePct = input.countVariancePct;
        }
        if (input.unitOptions !== undefined) {
            data.unitOptions = normalizeOptions(input.unitOptions, DEFAULT_UNIT_OPTIONS);
        }
        if (input.categoryOptions !== undefined) {
            data.categoryOptions = normalizeOptions(input.categoryOptions, DEFAULT_CATEGORY_OPTIONS);
        }
        if (input.subcategoryOptions !== undefined || input.categoryOptions !== undefined) {
            // Subcategories live under a category; removing a category drops its list.
            const categories =
                (data.categoryOptions as string[] | undefined) ??
                normalizeOptions(existing.categoryOptions, DEFAULT_CATEGORY_OPTIONS);
            data.subcategoryOptions = normalizeSubcategoryOptions(
                input.subcategoryOptions ?? parseSubcategoryOptions(existing.subcategoryOptions),
                categories
            );
        }
        if (input.expenseCategoryOptions !== undefined) {
            data.expenseCategoryOptions = normalizeOptions(input.expenseCategoryOptions, DEFAULT_EXPENSE_CATEGORY_OPTIONS);
        }
        if (input.defaultTaxRate !== undefined) {
            data.defaultTaxRate = input.defaultTaxRate;
        }
        if (input.defaultDiscount !== undefined) {
            data.defaultDiscount = input.defaultDiscount;
        }
        if (input.cashierSalesHistoryLimit !== undefined) {
            data.cashierSalesHistoryLimit = input.cashierSalesHistoryLimit;
        }
        if (input.paymentMethods !== undefined) {
            data.paymentMethods = input.paymentMethods;
        }
        if (input.salesChannels !== undefined) {
            data.salesChannels = normalizeSalesChannels(
                input.salesChannels,
                parseSalesChannels(existing.salesChannels)
            ) as Prisma.InputJsonValue;
        }

        const updated = await prisma.$transaction(async (tx) => {
            const store = await tx.store.update({
                where: { id: storeId },
                data,
            });
            if (supplyCostBasisChanged && actorId) {
                await tx.auditLog.create({
                    data: {
                        store: { connect: { id: storeId } },
                        actor: { connect: { id: actorId } },
                        action: 'SUPPLY_COST_BASIS_UPDATED',
                        entityType: 'Store',
                        entityId: storeId,
                        meta: { from: existing.supplyCostBasis, to: input.supplyCostBasis } as Prisma.InputJsonValue,
                    },
                });
            }
            return store;
        });
        return toStoreDto(updated);
    },
    getRolePermissions: async (storeId: string) => {
        const store = await prisma.store.findFirst({
            where: { id: storeId, deletedAt: null },
            select: { rolePermissions: true },
        });
        if (!store) {
            throw new AppError('NOT_FOUND', 'Store not found', 404);
        }
        const overrides = parseRolePermissionOverrides(store.rolePermissions);
        const customMemberCount = await prisma.storeMember.count({
            where: {
                storeId,
                deletedAt: null,
                role: { not: Role.OWNER },
                NOT: { permissionOverrides: { equals: {} } },
            },
        });
        return {
            customMemberCount,
            permissions: PERMISSIONS,
            roles: EDITABLE_ROLES,
            defaults: DEFAULT_ROLE_PERMISSIONS,
            matrix: permissionMatrix(overrides),
            isCustomized: Object.keys(overrides).length > 0,
        };
    },
    updateRolePermissions: async (
        storeId: string,
        actorId: string,
        matrix: Partial<Record<EditableRole, PermissionKey[]>>
    ) => {
        const store = await prisma.store.findFirst({
            where: { id: storeId, deletedAt: null },
            select: { rolePermissions: true },
        });
        if (!store) {
            throw new AppError('NOT_FOUND', 'Store not found', 404);
        }

        const currentOverrides = parseRolePermissionOverrides(store.rolePermissions);
        const before = permissionMatrix(currentOverrides);
        const nextOverrides = overridesFromMatrix(matrix, currentOverrides);
        const after = permissionMatrix(nextOverrides);

        const changes = EDITABLE_ROLES.flatMap((role) =>
            PERMISSIONS.flatMap(({ key }) => {
                const had = before[role].includes(key);
                const has = after[role].includes(key);
                return had === has ? [] : [{ role, permission: key, granted: has }];
            })
        );

        if (changes.length) {
            await prisma.$transaction(async (tx) => {
                await tx.store.update({
                    where: { id: storeId },
                    data: { rolePermissions: nextOverrides as Prisma.InputJsonValue },
                });
                await tx.auditLog.create({
                    data: {
                        store: { connect: { id: storeId } },
                        actor: { connect: { id: actorId } },
                        action: 'ROLE_PERMISSIONS_UPDATED',
                        entityType: 'Store',
                        entityId: storeId,
                        meta: { changes } as Prisma.InputJsonValue,
                    },
                });
            });
        }

        return storeService.getRolePermissions(storeId);
    },
    updateAiSettings: async (
        storeId: string,
        input: { aiProvider?: AiProvider | null; aiModel?: string | null; aiApiKey?: string | null }
    ) => {
        const existing = await prisma.store.findFirst({
            where: { id: storeId, deletedAt: null },
        });
        if (!existing) {
            return null;
        }

        const data: Prisma.StoreUpdateInput = {};
        if (input.aiProvider !== undefined) {
            data.aiProvider = input.aiProvider;
        }
        if (input.aiModel !== undefined) {
            const trimmed = input.aiModel?.trim();
            data.aiModel = trimmed ? trimmed : null;
        }
        // Write-only key: a provided non-empty value replaces it; empty/null clears
        // it; omitting the field entirely leaves the stored key untouched.
        if (input.aiApiKey !== undefined) {
            const key = input.aiApiKey?.trim();
            if (key) {
                data.aiApiKeyEncrypted = encryptSecret(key);
                data.aiApiKeyLast4 = key.slice(-4);
            } else {
                data.aiApiKeyEncrypted = null;
                data.aiApiKeyLast4 = null;
            }
        }

        const updated = await prisma.store.update({
            where: { id: storeId },
            data,
        });
        return toStoreDto(updated);
    },
    testAiConnection: async (storeId: string) => {
        const store = await prisma.store.findFirst({
            where: { id: storeId, deletedAt: null },
            select: { aiProvider: true, aiModel: true, aiApiKeyEncrypted: true },
        });
        if (!store) {
            throw new AppError('NOT_FOUND', 'Store not found', 404);
        }
        if (!store.aiProvider) {
            throw new AppError('AI_NOT_CONFIGURED', 'Select an AI provider before testing the connection.', 400);
        }
        if (!store.aiApiKeyEncrypted) {
            throw new AppError('AI_KEY_MISSING', 'Save an API key before testing the connection.', 400);
        }
        const apiKey = decryptSecret(store.aiApiKeyEncrypted);
        if (!apiKey) {
            throw new AppError('AI_KEY_UNREADABLE', 'The stored API key could not be decrypted. Re-enter and save it.', 400);
        }

        return testAiConnection(store.aiProvider, apiKey, store.aiModel);
    },
    listAiModels: async (storeId: string) => {
        const store = await prisma.store.findFirst({
            where: { id: storeId, deletedAt: null },
            select: { aiProvider: true, aiApiKeyEncrypted: true },
        });
        if (!store) {
            throw new AppError('NOT_FOUND', 'Store not found', 404);
        }
        if (!store.aiProvider) {
            throw new AppError('AI_NOT_CONFIGURED', 'Select an AI provider first.', 400);
        }
        if (!store.aiApiKeyEncrypted) {
            throw new AppError('AI_KEY_MISSING', 'Save an API key first.', 400);
        }
        const apiKey = decryptSecret(store.aiApiKeyEncrypted);
        if (!apiKey) {
            throw new AppError('AI_KEY_UNREADABLE', 'The stored API key could not be decrypted. Re-enter and save it.', 400);
        }

        return listAiModels(store.aiProvider, apiKey);
    },
    deleteStore: async (storeId: string) => {
        const existing = await prisma.store.findFirst({
            where: {
                id: storeId,
                deletedAt: null,
            },
        });

        if (!existing) {
            return null;
        }

        const now = new Date();
        await prisma.$transaction(async (tx) => {
            await tx.store.update({
                where: { id: storeId },
                data: { deletedAt: now },
            });

            await tx.storeMember.updateMany({
                where: {
                    storeId,
                    deletedAt: null,
                },
                data: {
                    deletedAt: now,
                },
            });
        });

        return existing;
    },
};
