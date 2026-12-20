import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        environment: 'node',
        include: ['tests/integration/**/*.test.ts'],
        setupFiles: ['tests/setup/setupEnv.ts'],
        globalSetup: ['tests/setup/globalSetup.ts'],
        pool: 'forks',
        maxWorkers: 1,
        fileParallelism: false,
        sequence: {
            concurrent: false,
        },
        testTimeout: 30000,
    },
});
