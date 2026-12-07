import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { appMetrics, errorCode } from '../src/shared/appMetrics';
import * as email from '../src/shared/email';
import { AppError } from '../src/shared/errors';

const recorded = vi.hoisted(() => [] as Array<{ name: string; value: number; attrs: Record<string, unknown> }>);
const mockEnv = vi.hoisted(() => ({
    resendApiKey: '' as string | undefined,
    resendFrom: '' as string | undefined,
    smtpHost: '' as string | undefined,
    smtpFrom: '' as string | undefined,
    smtpPort: 587,
    smtpSecure: false,
    smtpUser: undefined,
    smtpPass: undefined,
}));
const sendMail = vi.hoisted(() => vi.fn());

vi.mock('@moooni/node', () => ({
    default: {
        counter: (name: string) => ({
            add: (value = 1, attrs: Record<string, unknown> = {}) => recorded.push({ name, value, attrs }),
        }),
    },
}));
vi.mock('../src/config/env', () => ({ env: mockEnv }));
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail }) } }));


const invite = () =>
    email.sendInviteEmail({
        to: 'someone@example.com',
        storeName: 'Store',
        role: 'CASHIER',
        inviteLink: 'https://app.example.com/invite/x',
        expiresAt: new Date(),
    });

beforeEach(() => {
    recorded.length = 0;
    Object.assign(mockEnv, { resendApiKey: '', resendFrom: '', smtpHost: '', smtpFrom: '' });
    sendMail.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

describe('appMetrics', () => {
    it('records sales with low-cardinality attributes only', () => {
        appMetrics.saleCompleted({ paymentMethod: 'CASH', orderType: 'DINE_IN', channel: null });
        appMetrics.saleCompleted({ paymentMethod: 'GCASH', orderType: 'TAKEOUT', channel: 'grab' });
        appMetrics.saleVoided({ paymentMethod: 'CARD', channel: null });
        expect(recorded).toEqual([
            { name: 'sales.completed', value: 1, attrs: { payment_method: 'CASH', order_type: 'DINE_IN', channel: 'pos' } },
            { name: 'sales.completed', value: 1, attrs: { payment_method: 'GCASH', order_type: 'TAKEOUT', channel: 'grab' } },
            { name: 'sales.voided', value: 1, attrs: { payment_method: 'CARD', channel: 'pos' } },
        ]);
    });

    it('maps failures to our error codes, grouping validation and unexpected errors', () => {
        expect(errorCode(new AppError('INSUFFICIENT_STOCK', 'x', 400))).toBe('INSUFFICIENT_STOCK');
        expect(errorCode(z.object({ a: z.string() }).safeParse({}).error)).toBe('VALIDATION_ERROR');
        expect(errorCode(new Error('boom'))).toBe('INTERNAL_ERROR');
        appMetrics.saleFinalizeFailed(new AppError('NEGATIVE_STOCK', 'x', 400));
        appMetrics.login('app');
        appMetrics.login('admin', new AppError('INVALID_CREDENTIALS', 'x', 401));
        expect(recorded.map((r) => [r.name, r.attrs])).toEqual([
            ['sales.finalize_failed', { code: 'NEGATIVE_STOCK' }],
            ['auth.login', { portal: 'app', result: 'success' }],
            ['auth.login', { portal: 'admin', result: 'INVALID_CREDENTIALS' }],
        ]);
    });

    it('records the direction and source of stock adjustments', () => {
        appMetrics.stockAdjusted({ source: 'manual', itemType: 'PRODUCT', qtyDelta: -2 });
        appMetrics.stockAdjusted({ source: 'stock_count', itemType: 'INGREDIENT', qtyDelta: 0.5 });
        expect(recorded.map((r) => r.attrs)).toEqual([
            { source: 'manual', item_type: 'PRODUCT', direction: 'decrease' },
            { source: 'stock_count', item_type: 'INGREDIENT', direction: 'increase' },
        ]);
    });
});

describe('email delivery metrics', () => {
    const outcomes = () => recorded.filter((r) => r.name === 'email.send').map((r) => r.attrs);

    it('counts a Resend send', async () => {
        Object.assign(mockEnv, { resendApiKey: 're_x', resendFrom: 'a@example.com' });
        vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
        expect(await invite()).toEqual({ sent: true });
        expect(outcomes()).toEqual([{ kind: 'invite', provider: 'resend', result: 'sent' }]);
    });

    it('counts a Resend failure and the SMTP fallback', async () => {
        Object.assign(mockEnv, { resendApiKey: 're_x', resendFrom: 'a@example.com', smtpHost: 'smtp', smtpFrom: 'a@example.com' });
        vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
        sendMail.mockResolvedValue({});
        expect(await email.sendPasswordResetEmail({ to: 'b@example.com', resetLink: 'https://x', expiresAt: new Date() })).toEqual({
            sent: true,
        });
        expect(sendMail).toHaveBeenCalledOnce();
        expect(outcomes()).toEqual([
            { kind: 'password_reset', provider: 'resend', result: 'failed' },
            { kind: 'password_reset', provider: 'smtp', result: 'sent' },
        ]);
    });

    it('counts an unconfigured mailer and a throwing SMTP server', async () => {
        expect(await invite()).toEqual({ sent: false });
        expect(outcomes()).toEqual([{ kind: 'invite', provider: 'none', result: 'not_configured' }]);

        recorded.length = 0;
        Object.assign(mockEnv, { smtpHost: 'smtp', smtpFrom: 'a@example.com' });
        sendMail.mockRejectedValue(new Error('connection refused'));
        await expect(email.sendVerificationEmail({ to: 'c@example.com', verifyLink: 'https://x' })).rejects.toThrow('connection refused');
        expect(outcomes()).toEqual([{ kind: 'verification', provider: 'smtp', result: 'failed' }]);
    });
});
