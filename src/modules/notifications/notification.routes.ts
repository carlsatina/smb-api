import { Router } from 'express';
import { authMiddleware } from '../../middlewares/auth';
import { listNotifications, markAllNotificationsRead, markNotificationRead } from './notification.controller';

export const notificationRouter = Router();

notificationRouter.use(authMiddleware);

notificationRouter.get('/', listNotifications);
notificationRouter.post('/read-all', markAllNotificationsRead);
notificationRouter.post('/:id/read', markNotificationRead);
