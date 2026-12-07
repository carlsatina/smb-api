import { createApp } from './src/app';
import { env } from './src/config/env';
import { flushErrorReporting, initErrorReporting, isErrorReportingEnabled } from './src/shared/errorReporting';

initErrorReporting();

const app = createApp();

app.listen(env.port, () => {
    console.log(`⚡️[server]: Server is running at http://localhost:${env.port}`);
});

// Deploys stop the container with SIGTERM: send queued Moooni events first.
process.once('SIGTERM', () => {
    if (!isErrorReportingEnabled()) {
        process.exit(0);
    }
    void flushErrorReporting().finally(() => process.exit(0));
});
