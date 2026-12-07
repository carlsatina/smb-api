import Monitor from '@moooni/node';
import { ZodError } from 'zod';
import { AppError } from './errors';

// Business metrics for the Moooni Metrics page, sent by @moooni/node every 60s
// (no-ops unless Moooni is configured, see errorReporting.ts).
//
// Attributes must stay a small, fixed set of values: every distinct
// combination is its own series. Never put store ids, user ids, emails,
// receipt numbers or amounts in them; per-store detail belongs in reports.

const salesCompleted = Monitor.counter('sales.completed', { unit: '{sale}' });
const salesVoided = Monitor.counter('sales.voided', { unit: '{sale}' });
const salesFinalizeFailed = Monitor.counter('sales.finalize_failed', { unit: '{sale}' });
const stockAdjustments = Monitor.counter('inventory.adjustments', { unit: '{adjustment}' });
const logins = Monitor.counter('auth.login', { unit: '{login}' });
const emails = Monitor.counter('email.send', { unit: '{email}' });

export type EmailKind = 'invite' | 'password_reset' | 'billing' | 'verification';
export type EmailProvider = 'resend' | 'smtp' | 'none';
export type EmailResult = 'sent' | 'failed' | 'not_configured';

/** The error code of a failure, kept to codes we define (validation and unexpected errors are grouped). */
export const errorCode = (error: unknown): string => {
    if (error instanceof AppError) return error.code;
    if (error instanceof ZodError) return 'VALIDATION_ERROR';
    return 'INTERNAL_ERROR';
};

export const appMetrics = {
    saleCompleted: (sale: { paymentMethod: string; orderType: string; channel?: string | null }) =>
        salesCompleted.add(1, {
            payment_method: sale.paymentMethod,
            order_type: sale.orderType,
            channel: sale.channel ?? 'pos',
        }),

    saleVoided: (sale: { paymentMethod: string; channel?: string | null }) =>
        salesVoided.add(1, { payment_method: sale.paymentMethod, channel: sale.channel ?? 'pos' }),

    /** A checkout that did not go through: lost revenue that never shows up as a server error. */
    saleFinalizeFailed: (error: unknown) => salesFinalizeFailed.add(1, { code: errorCode(error) }),

    stockAdjusted: (adjustment: { source: 'manual' | 'stock_count'; itemType: string; qtyDelta: number }) =>
        stockAdjustments.add(1, {
            source: adjustment.source,
            item_type: adjustment.itemType,
            direction: adjustment.qtyDelta < 0 ? 'decrease' : 'increase',
        }),

    /** `result` is `success` or the error code (INVALID_CREDENTIALS, NOT_ADMIN, …). */
    login: (portal: 'app' | 'admin', error?: unknown) =>
        logins.add(1, { portal, result: error === undefined ? 'success' : errorCode(error) }),

    email: (kind: EmailKind, provider: EmailProvider, result: EmailResult) => emails.add(1, { kind, provider, result }),
};
