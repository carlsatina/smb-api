import { Response } from 'express';
import { AuthRequest } from '../../middlewares/auth';
import { asyncHandler } from '../../shared/asyncHandler';
import { AppError } from '../../shared/errors';
import { listNotificationsQuerySchema } from './notification.schemas';
import { notificationService } from './notification.service';

const userIdOf = (req: AuthRequest) => {
    const userId = req.user?.sub;
    if (!userId) throw new AppError('UNAUTHORIZED', 'Not signed in', 401);
    return userId;
};

export const listNotifications = asyncHandler(async (req: AuthRequest, res: Response) => {
    const { limit } = listNotificationsQuerySchema.parse(req.query);
    res.status(200).json(await notificationService.list(userIdOf(req), limit));
});

export const markNotificationRead = asyncHandler(async (req: AuthRequest, res: Response) => {
    await notificationService.markRead(userIdOf(req), req.params.id);
    res.status(204).end();
});

export const markAllNotificationsRead = asyncHandler(async (req: AuthRequest, res: Response) => {
    await notificationService.markAllRead(userIdOf(req));
    res.status(204).end();
});
