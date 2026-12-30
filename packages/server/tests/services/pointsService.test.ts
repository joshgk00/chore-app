import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDb, seedTestData } from '../db-helpers.js';
import { createPointsService, type PointsService } from '../../src/services/pointsService.js';
import { createActivityService, type ActivityService } from '../../src/services/activityService.js';
import { seedRewardData, seedPointsLedger } from '../helpers/seed-rewards.js';

let db: Database.Database;
let service: PointsService;
let activityService: ActivityService;

beforeEach(async () => {
  db = createTestDb();
  await seedTestData(db);
  seedRewardData(db);
  activityService = createActivityService(db);
  service = createPointsService(db, activityService);
});

afterEach(() => {
  vi.useRealTimers();
  db.close();
});

describe('pointsService', () => {
  describe('getBalance', () => {
    it('returns zeros with empty ledger', () => {
      const balance = service.getBalance();

      expect(balance).toEqual({ total: 0, reserved: 0, available: 0 });
    });

    it('after positive ledger entry shows correct total', () => {
      seedPointsLedger(db, 50);

      const balance = service.getBalance();

      expect(balance.total).toBe(50);
      expect(balance.available).toBe(50);
      expect(balance.reserved).toBe(0);
    });

    it('with pending reward request shows correct reserved and available', () => {
      seedPointsLedger(db, 100);

      db.prepare(
        `INSERT INTO reward_requests (reward_id, reward_name_snapshot, cost_snapshot, local_date, status, idempotency_key)
         VALUES (?, ?, ?, ?, 'pending', ?)`,
      ).run(1, 'Extra Screen Time', 20, '2026-03-15', 'points-test-key');

      const balance = service.getBalance();

      expect(balance.total).toBe(100);
      expect(balance.reserved).toBe(20);
      expect(balance.available).toBe(80);
    });

    it('available = total - reserved with mixed ledger entries', () => {
      seedPointsLedger(db, 75);
      seedPointsLedger(db, 25);

      db.prepare(
        `INSERT INTO reward_requests (reward_id, reward_name_snapshot, cost_snapshot, local_date, status, idempotency_key)
         VALUES (?, ?, ?, ?, 'pending', ?)`,
      ).run(1, 'Extra Screen Time', 20, '2026-03-15', 'key-1');

      db.prepare(
        `INSERT INTO reward_requests (reward_id, reward_name_snapshot, cost_snapshot, local_date, status, idempotency_key)
         VALUES (?, ?, ?, ?, 'pending', ?)`,
      ).run(2, 'Movie Night Pick', 50, '2026-03-15', 'key-2');

      const balance = service.getBalance();

      expect(balance.total).toBe(100);
      expect(balance.reserved).toBe(70);
      expect(balance.available).toBe(30);
    });

    it('canceled requests are not counted as reserved', () => {
      seedPointsLedger(db, 100);

      db.prepare(
        `INSERT INTO reward_requests (reward_id, reward_name_snapshot, cost_snapshot, local_date, status, idempotency_key)
         VALUES (?, ?, ?, ?, 'canceled', ?)`,
      ).run(1, 'Extra Screen Time', 20, '2026-03-15', 'canceled-key');

      const balance = service.getBalance();

      expect(balance.reserved).toBe(0);
      expect(balance.available).toBe(100);
    });
  });

  describe('getLedgerFiltered', () => {
    it('returns entries in descending date order', () => {
      seedPointsLedger(db, 10);
      seedPointsLedger(db, 20);
      seedPointsLedger(db, 30);

      const entries = service.getLedgerFiltered({ limit: 10, offset: 0 });

      expect(entries).toHaveLength(3);
      expect(entries[0].amount).toBe(30);
      expect(entries[2].amount).toBe(10);
    });

    it('pagination with limit/offset works', () => {
      for (let i = 1; i <= 5; i++) {
        seedPointsLedger(db, i * 10);
      }

      const page1 = service.getLedgerFiltered({ limit: 2, offset: 0 });
      const page2 = service.getLedgerFiltered({ limit: 2, offset: 2 });

      expect(page1).toHaveLength(2);
      expect(page2).toHaveLength(2);
      expect(page1[0].amount).toBe(50);
      expect(page2[0].amount).toBe(30);
    });

    it('returns correct fields', () => {
      seedPointsLedger(db, 42);

      const entries = service.getLedgerFiltered({ limit: 10, offset: 0 });

      expect(entries).toHaveLength(1);
      expect(entries[0].entryType).toBe('manual');
      expect(entries[0].amount).toBe(42);
      expect(entries[0].note).toBe('Test points');
      expect(entries[0]).toHaveProperty('createdAt');
    });

    it('caps limit at 100', () => {
      for (let i = 0; i < 5; i++) {
        seedPointsLedger(db, i);
      }

      const entries = service.getLedgerFiltered({ limit: 200, offset: 0 });

      expect(entries).toHaveLength(5);
    });
  });

  describe('getTodayActivity', () => {
    it('returns empty array when no entries exist', () => {
      const result = service.getTodayActivity('UTC');
      expect(result).toEqual([]);
    });

    it('only needs a balance when there are entries today', () => {
      const insert = db.prepare(
        `INSERT INTO points_ledger (entry_type, amount, created_at)
         VALUES ('manual', 10, datetime('now', 'start of day', ?))`,
      );
      insert.run('-12 hours');
      db.aggregate('sum', {
        start: 0,
        step: (total: number, amount: number) => total + amount,
        result: () => { throw new Error('balance unavailable'); },
      });

      expect(service.getTodayActivity('UTC')).toEqual([]);

      insert.run('+12 hours');
      expect(() => service.getTodayActivity('UTC')).toThrow('balance unavailable');
    });

    it('returns today entries in descending order with correct running balances', () => {
      seedPointsLedger(db, 10);
      seedPointsLedger(db, 5);

      const result = service.getTodayActivity('UTC');

      expect(result).toHaveLength(2);
      expect(result[0].amount).toBe(5);
      expect(result[0].balanceBefore).toBe(10);
      expect(result[0].balanceAfter).toBe(15);
      expect(result[1].amount).toBe(10);
      expect(result[1].balanceBefore).toBe(0);
      expect(result[1].balanceAfter).toBe(10);
    });

    it('includes historical balance in starting total', () => {
      // Insert an entry with yesterday's date
      db.prepare(
        `INSERT INTO points_ledger (entry_type, amount, note, created_at)
         VALUES ('manual', 100, 'Yesterday points', datetime('now', '-1 day'))`,
      ).run();

      seedPointsLedger(db, 20);

      const result = service.getTodayActivity('UTC');

      expect(result).toHaveLength(1);
      expect(result[0].amount).toBe(20);
      expect(result[0].balanceBefore).toBe(100);
      expect(result[0].balanceAfter).toBe(120);
    });

    it.each([
      ['UTC', '2026-01-11T16:40:37.108Z', '2026-01-11 00:00:00'],
      ['America/New_York', '2026-03-08T16:40:00Z', '2026-03-08 05:00:00'],
      ['America/New_York', '2026-11-01T16:40:00Z', '2026-11-01 04:00:00'],
      ['America/Santiago', '2026-09-06T16:40:00Z', '2026-09-06 04:00:00'],
      ['America/Havana', '2026-11-01T16:40:00Z', '2026-11-01 04:00:00'],
      ['Asia/Kathmandu', '2026-01-11T16:40:00Z', '2026-01-10 18:15:00'],
    ])('includes the first second of the day in %s at %s', (timezone, now, start) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(now));
      const insert = db.prepare(
        `INSERT INTO points_ledger (entry_type, amount, created_at) VALUES ('manual', ?, datetime(?, ?))`,
      );
      insert.run(1, start, '-1 second');
      insert.run(2, start, '+0 seconds');
      insert.run(3, start, '+20 seconds');

      expect(service.getTodayActivity(timezone).map(row => row.amount)).toEqual([3, 2]);
    });

    it('updates the cutoff when the household timezone or date changes', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-11T23:59:59Z'));
      db.prepare(
        "INSERT INTO points_ledger (entry_type, amount, created_at) VALUES ('manual', 5, '2026-01-11 02:00:00')",
      ).run();

      expect(service.getTodayActivity('America/New_York')).toEqual([]);
      expect(service.getTodayActivity('UTC')).toHaveLength(1);
      vi.setSystemTime(new Date('2026-01-12T00:00:00Z'));
      expect(service.getTodayActivity('UTC')).toEqual([]);
    });

    it('uses note as description with fallback to entry_type', () => {
      seedPointsLedger(db, 10);

      db.prepare(
        `INSERT INTO points_ledger (entry_type, amount, note) VALUES ('chore', 5, NULL)`,
      ).run();

      const result = service.getTodayActivity('UTC');

      expect(result[0].description).toBe('chore');
      expect(result[1].description).toBe('Test points');
    });

    it('maps entryType correctly', () => {
      db.prepare(
        `INSERT INTO points_ledger (entry_type, amount, note) VALUES ('routine', 10, 'Completed: Morning Routine')`,
      ).run();

      const result = service.getTodayActivity('UTC');

      expect(result[0].entryType).toBe('routine');
    });
  });

  describe('createAdjustment', () => {
    it('positive adjustment increases total', () => {
      seedPointsLedger(db, 50);

      service.createAdjustment(25, 'Bonus points');

      const balance = service.getBalance();
      expect(balance.total).toBe(75);
    });

    it('negative adjustment decreases total', () => {
      seedPointsLedger(db, 100);

      service.createAdjustment(-30, 'Point correction');

      const balance = service.getBalance();
      expect(balance.total).toBe(70);
    });

    it('returns created LedgerEntry with entry_type manual', () => {
      const entry = service.createAdjustment(10, 'Test adjustment');

      expect(entry.entryType).toBe('manual');
      expect(entry.amount).toBe(10);
      expect(entry.note).toBe('Test adjustment');
      expect(entry.referenceTable).toBeNull();
      expect(entry.referenceId).toBeNull();
      expect(entry).toHaveProperty('id');
      expect(entry).toHaveProperty('createdAt');
    });

    it('throws ValidationError when note is empty', () => {
      expect(() => service.createAdjustment(10, '')).toThrow('note is required');
    });

    it('throws ValidationError when note is only whitespace', () => {
      expect(() => service.createAdjustment(10, '   ')).toThrow('note is required');
    });

    it('throws ValidationError when note exceeds 500 chars', () => {
      expect(() => service.createAdjustment(10, 'a'.repeat(501))).toThrow(
        'note must be 500 characters or fewer',
      );
    });

    it('throws ValidationError when amount is 0', () => {
      expect(() => service.createAdjustment(0, 'Zero adjustment')).toThrow(
        'amount must be a non-zero integer',
      );
    });

    it('throws ValidationError when amount is not integer', () => {
      expect(() => service.createAdjustment(1.5, 'Fractional amount')).toThrow(
        'amount must be a non-zero integer',
      );
    });

    it('negative adjustment can make available_points negative', () => {
      service.createAdjustment(-50, 'Overdraft correction');

      const balance = service.getBalance();
      expect(balance.total).toBe(-50);
      expect(balance.available).toBe(-50);
    });

    it('records activity event', () => {
      service.createAdjustment(15, 'Reward bonus');

      const events = activityService.getRecentActivity(1);
      expect(events).toHaveLength(1);
      expect(events[0].eventType).toBe('manual_adjustment');
      expect(events[0].entityType).toBe('points_ledger');
      expect(events[0].summary).toContain('+15');
      expect(events[0].summary).toContain('Reward bonus');
    });
  });
});
