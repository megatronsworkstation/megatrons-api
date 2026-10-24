import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));
vi.mock('../src/modules/notifications/service.js', () => ({ drainNotifications: vi.fn() }));
import { waitUntil } from '@vercel/functions';
import { env } from '../src/config/env.js';
import { scheduleNotifications } from '../src/modules/notifications/background.js';
import { drainNotifications } from '../src/modules/notifications/service.js';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(drainNotifications).mockResolvedValue({
    notificationsSent: 1,
    notificationsFailed: 0,
    notificationsDeferred: false,
  });
});
afterEach(() => {
  env.NODE_ENV = 'test';
  env.PLUNK_API_KEY = undefined;
});
describe('outbox background dispatch', () => {
  it('defers to cron when unconfigured and keeps test requests deterministic', () => {
    env.NODE_ENV = 'development';
    env.PLUNK_API_KEY = undefined;
    scheduleNotifications();
    env.NODE_ENV = 'test';
    env.PLUNK_API_KEY = 'sk_local';
    scheduleNotifications();
    expect(drainNotifications).not.toHaveBeenCalled();
  });
  it('registers a configured non-test drain with the serverless lifetime', async () => {
    env.NODE_ENV = 'production';
    env.PLUNK_API_KEY = 'sk_local';
    scheduleNotifications();
    expect(drainNotifications).toHaveBeenCalledOnce();
    expect(waitUntil).toHaveBeenCalledOnce();
    await vi.mocked(waitUntil).mock.calls[0]![0];
  });
  it('leaves the durable queue recoverable when a drain fails', async () => {
    env.NODE_ENV = 'development';
    env.PLUNK_API_KEY = 'sk_local';
    vi.mocked(drainNotifications).mockRejectedValue(new Error('database unavailable'));
    scheduleNotifications();
    await expect(vi.mocked(waitUntil).mock.calls[0]![0]).resolves.toBeUndefined();
  });
});
