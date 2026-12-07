import type { RequestHandler } from 'express';
import Monitor from '@moooni/node';
import { env } from '../config/env';

// Moooni (https://carlsatina.github.io/moooni/docs/) receives errors, warn/error
// logs, process metrics and optional request traces. Everything here is a no-op
// unless MOOONI_ENDPOINT and MOOONI_KEY are set. Uptime of /health is checked by
// a Moooni uptime monitor, so the API does not push health check-ins itself.

type ErrorContext = {
    requestId?: string;
    method?: string;
    path?: string;
    userId?: string | null;
    storeId?: string | null;
};

type LogSeverity = 'INFO' | 'WARN' | 'ERROR';

let initialized = false;

export const isErrorReportingEnabled = () => initialized;

export const initErrorReporting = () => {
    if (initialized) {
        return;
    }
    const { endpoint, apiKey } = env.moooni;
    if (!endpoint || !apiKey) {
        return;
    }

    const client = Monitor.init({
        endpoint,
        apiKey,
        service: env.moooni.service,
        environment: env.nodeEnv,
        release: env.release,
        minLogSeverity: env.moooni.minLogSeverity,
        tracesSampleRate: Number.isFinite(env.moooni.tracesSampleRate) ? env.moooni.tracesSampleRate : 0,
    });
    initialized = client !== null;
};

// Opens a Moooni request scope (request id, trace id, breadcrumbs, optional
// transaction). Must run after the requestId middleware so both share one id.
export const errorReportingRequestHandler = (): RequestHandler => {
    if (!initialized) {
        return (_req, _res, next) => next();
    }
    return Monitor.expressRequestHandler() as unknown as RequestHandler;
};

export const captureException = (error: unknown, context?: ErrorContext) => {
    if (!initialized) {
        return;
    }
    if (context?.userId) {
        Monitor.setUser(context.userId);
    }
    const tags: Record<string, unknown> = {};
    if (context?.storeId) {
        tags.store_id = context.storeId;
    }
    if (context?.path) {
        tags['http.path'] = context.path;
    }
    Monitor.captureException(error, { tags, handled: false });
};

export const forwardLog = (severity: LogSeverity, message: string, meta: Record<string, unknown>) => {
    if (!initialized) {
        return;
    }
    Monitor.log(severity, message, meta);
};

export const flushErrorReporting = (timeoutMs = 2000) => (initialized ? Monitor.flush(timeoutMs) : Promise.resolve(true));
