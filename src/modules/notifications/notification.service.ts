import { AppError } from '../../shared/errors';
import { notificationRepository } from './notification.repository';

// Every call is limited to stores the user can still open, so alerts from a store
// they've left (or are suspended from) stay unread if they come back.
export const notificationService = {
    list: async (userId: string, limit: number) => {
        const storeIds = await notificationRepository.activeStoreIds(userId);
        const [notifications, unreadCount] = await Promise.all([
            notificationRepository.list(userId, storeIds, limit),
            notificationRepository.countUnread(userId, storeIds),
        ]);
        return { notifications, unreadCount };
    },
    markRead: async (userId: string, notificationId: string) => {
        const storeIds = await notificationRepository.activeStoreIds(userId);
        const result = await notificationRepository.markRead(userId, storeIds, notificationId);
        if (result.count === 0 && !(await notificationRepository.exists(userId, storeIds, notificationId))) {
            throw new AppError('NOT_FOUND', 'Notification not found', 404);
        }
    },
    markAllRead: async (userId: string) => {
        const storeIds = await notificationRepository.activeStoreIds(userId);
        await notificationRepository.markRead(userId, storeIds);
    },
};
