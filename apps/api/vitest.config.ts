import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globalSetup: ['./tests/global-setup.ts'],
    setupFiles: ['./tests/setup.ts'],
    fileParallelism: false,
    sequence: { concurrent: false },
    testTimeout: 30_000,
    hookTimeout: 180_000,
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://exam:exam@127.0.0.1:55433/exam_test',
      AUTO_MIGRATE: 'false',
      DEADLINE_SCAN: 'false',
      WORKER_INLINE: 'false',
      AI_PROVIDER: 'mock',
      SESSION_SECRET: 'test-session-secret',
      APP_ENCRYPTION_KEY: 'test-app-encryption-key-32-bytes!',
      STORAGE_DRIVER: 'local',
      STORAGE_LOCAL_DIR: './storage-test',
      CHROMIUM_PATH: process.env.CHROMIUM_PATH ?? '/opt/google/chrome/chrome',
    },
  },
});
