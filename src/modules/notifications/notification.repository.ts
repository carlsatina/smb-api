import prisma from '../../../lib/prisma';

export const notificationRepository = {
    /** Stores the user can still open: notifications from stores they've left or been suspended from stay hidden. */
    activeStoreIds: async (userId: string) => {
        const memberships = await prisma.storeMember.findMany({
            where: { userId, deletedAt: null, suspendedAt: null, store: { deletedAt: null } },
            select: { storeId: true },
        });
        return memberships.map((membership) => membership.storeId);
    },
    list: (userId: string, storeIds: string[], limit: number) =>
        prisma.notification.findMany({
            where: { userId, storeId: { in: storeIds } },
            orderBy: { createdAt: 'desc' },
            take: limit,
            include: { store: { select: { id: true, name: true } } },
        }),
    countUnread: (userId: string, storeIds: string[]) =>
        prisma.notification.count({ where: { userId, storeId: { in: storeIds }, readAt: null } }),
    markRead: (userId: string, storeIds: string[], notificationId?: string) =>
        prisma.notification.updateMany({
            where: { userId, storeId: { in: storeIds }, readAt: null, ...(notificationId ? { id: notificationId } : {}) },
            data: { readAt: new Date() },
        }),
    exists: (userId: string, storeIds: string[], notificationId: string) =>
        prisma.notification.count({ where: { id: notificationId, userId, storeId: { in: storeIds } } }),
};
