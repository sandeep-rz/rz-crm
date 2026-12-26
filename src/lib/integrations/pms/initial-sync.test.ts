import { describe, expect, it } from 'vitest';

import type { PmsProvider, PmsReservationPage } from './provider';
import {
  PMS_INITIAL_SYNC_PAGE_SIZE,
  runInitialPmsPropertySync,
  type InitialSyncCheckpoint,
  type InitialSyncClaim,
  type InitialSyncStore,
} from './initial-sync';
import type {
  PmsContactRecord,
  PmsReservationSyncStore,
} from './reservation-sync';

const claim: InitialSyncClaim = {
  propertyId: 'property-a',
  accountId: 'account-a',
  externalPropertyId: '22008',
  integration: {
    integrationId: 'integration-a',
    accountId: 'account-a',
    provider: 'rukiye_zara',
    externalAccountId: 'pms-account',
  },
};

function reservation(id: string) {
  return {
    externalId: id,
    sourceType: 'bookings' as const,
    externalPropertyId: '22008',
    externalListingId: 'listing',
    reservationCode: id,
    status: 'confirmed' as const,
    providerStatus: 'confirmed',
    checkIn: '2026-10-01',
    checkOut: '2026-10-02',
    guest: { externalId: null, fullName: null, email: null, phone: null },
    occupancy: {
      adults: null,
      children: null,
      infants: null,
      pets: null,
      total: 1,
    },
    channel: { code: 'direct', name: 'Direct' },
    financial: {
      totalAmount: null,
      paidAmount: null,
      balanceDue: null,
      currency: null,
      paymentStatus: null,
    },
    createdAt: null,
    updatedAt: null,
  };
}

class SyncStore implements InitialSyncStore {
  claimResult: InitialSyncClaim | null = claim;
  completed = false;
  sourceWatermark?: string;
  failed: string | null = null;
  checkpoint: InitialSyncCheckpoint | null = null;
  async claimProperty() {
    const result = this.claimResult;
    this.claimResult = null;
    return result
      ? { ...result, checkpoint: result.checkpoint ?? this.checkpoint }
      : null;
  }
  async saveCheckpoint(input: {
    propertyId: string;
    checkpoint: InitialSyncCheckpoint;
    release: boolean;
  }) {
    void input.propertyId;
    void input.release;
    this.checkpoint = input.checkpoint;
  }
  async markCompleted(input: Parameters<InitialSyncStore['markCompleted']>[0]) {
    this.completed = true;
    this.sourceWatermark = input.sourceWatermark;
    this.checkpoint = null;
  }
  async markFailed(input: {
    propertyId: string;
    failedAt: string;
    error: string;
  }) {
    void input.propertyId;
    void input.failedAt;
    this.failed = input.error;
  }
}

class ReservationStore implements PmsReservationSyncStore {
  async findGuestMapping() {
    return null;
  }
  async findContactsByPhone() {
    return [];
  }
  async findContactsByEmail() {
    return [];
  }
  async findContactById() {
    return null;
  }
  async createContact(): Promise<never> {
    throw new Error('No contact should be created for null guest data.');
  }
  async assignPmsGuestTag(): Promise<never> {
    throw new Error('No Guest tag should be assigned for null guest data.');
  }
  async enrichContact(input: { contact: PmsContactRecord }) {
    return input.contact;
  }
  async createGuestMapping(): Promise<never> {
    throw new Error('No mapping should be created for null guest data.');
  }
  async findReservation() {
    return null;
  }
  async saveReservation(
    input: Parameters<PmsReservationSyncStore['saveReservation']>[0]
  ) {
    return { id: input.reservation.externalId, skippedStale: false };
  }
}

function provider(pages: PmsReservationPage[]): PmsProvider {
  let index = 0;
  return {
    provider: 'rukiye_zara',
    async getProperty() {
      throw new Error('not used');
    },
    async getCanonicalReservation() {
      throw new Error('not used');
    },
    async listReservations(input) {
      expect(input.limit).toBe(PMS_INITIAL_SYNC_PAGE_SIZE);
      expect(input.updatedSince).toBeUndefined();
      const page = pages[index++];
      expect(input.cursor ?? null).toBe(
        index === 1 ? null : pages[index - 2].nextCursor
      );
      return page;
    },
  };
}

describe('initial PMS property synchronization', () => {
  it('consumes all cursor pages and marks completion', async () => {
    const store = new SyncStore();
    const result = await runInitialPmsPropertySync('property-a', {
      store,
      reservationStore: new ReservationStore(),
      createProvider: () =>
        provider([
          {
            items: [reservation('one')],
            syncWatermark: '2026-09-28T10:00:00Z',
            nextCursor: 'cursor-1',
            hasMore: true,
          },
          {
            items: [reservation('two')],
            nextCursor: null,
            hasMore: false,
            syncWatermark: '2026-09-28T11:00:00Z',
          },
        ]),
    });
    expect(result).toMatchObject({
      status: 'completed',
      reservationsProcessed: 2,
    });
    expect(store.completed).toBe(true);
    expect(store.sourceWatermark).toBe('2026-09-28T10:00:00.000Z');
  });

  it('fails safely when pagination claims more without advancing', async () => {
    const store = new SyncStore();
    const result = await runInitialPmsPropertySync('property-a', {
      store,
      reservationStore: new ReservationStore(),
      createProvider: () =>
        provider([{ items: [], nextCursor: null, hasMore: true }]),
    });
    expect(result.status).toBe('failed');
    expect(store.failed).toMatch(/pagination/);
  });

  it('fails safely on a repeated cursor and allows a forced rerun', async () => {
    const store = new SyncStore();
    const result = await runInitialPmsPropertySync('property-a', {
      store,
      reservationStore: new ReservationStore(),
      createProvider: () =>
        provider([
          { items: [], nextCursor: 'same', hasMore: true },
          { items: [], nextCursor: 'same', hasMore: true },
        ]),
    });
    expect(result.status).toBe('failed');
    store.claimResult = claim;
    const rerun = await runInitialPmsPropertySync('property-a', {
      store,
      force: true,
      reservationStore: new ReservationStore(),
      createProvider: () =>
        provider([{ items: [], nextCursor: null, hasMore: false }]),
    });
    expect(rerun.status).toBe('completed');
  });

  it('does not run a second worker while the property is claimed', async () => {
    const store = new SyncStore();
    store.claimResult = null;
    const result = await runInitialPmsPropertySync('property-a', { store });
    expect(result.status).toBe('already_running');
  });

  it('resumes from the saved cursor across worker slices', async () => {
    const store = new SyncStore();
    const pages = [
      {
        items: [reservation('one')],
        syncWatermark: '2026-09-28T10:00:00Z',
        nextCursor: 'cursor-1',
        hasMore: true,
      },
      {
        items: [reservation('two')],
        nextCursor: null,
        hasMore: false,
        syncWatermark: '2026-09-28T11:00:00Z',
      },
    ];
    const shared = provider(pages);
    const first = await runInitialPmsPropertySync('property-a', {
      store,
      reservationStore: new ReservationStore(),
      createProvider: () => shared,
      maxPages: 1,
    });
    expect(first).toMatchObject({
      status: 'yielded',
      reservationsProcessed: 1,
    });
    expect(store.completed).toBe(false);
    expect(store.checkpoint?.cursor).toBe('cursor-1');
    store.claimResult = { ...claim, checkpoint: store.checkpoint };
    const second = await runInitialPmsPropertySync('property-a', {
      store,
      reservationStore: new ReservationStore(),
      createProvider: () => shared,
    });
    expect(second).toMatchObject({
      status: 'completed',
      reservationsProcessed: 2,
    });
    expect(store.completed).toBe(true);
    expect(store.sourceWatermark).toBe('2026-09-28T10:00:00.000Z');
  });

  it('keeps the cursor after a failed run and resumes from that page', async () => {
    const store = new SyncStore();
    const pages: PmsReservationPage[] = [
      {
        items: [reservation('one')],
        syncWatermark: '2026-09-28T10:00:00Z',
        nextCursor: 'cursor-1',
        hasMore: true,
      },
      {
        items: [reservation('two')],
        nextCursor: null,
        hasMore: false,
        syncWatermark: '2026-09-28T11:00:00Z',
      },
    ];
    let calls = 0;
    const flaky: PmsProvider = {
      provider: 'rukiye_zara',
      async getProperty() {
        throw new Error('not used');
      },
      async getCanonicalReservation() {
        throw new Error('not used');
      },
      async listReservations(input) {
        expect(input.limit).toBe(PMS_INITIAL_SYNC_PAGE_SIZE);
        const call = calls++;
        if (call === 0) {
          expect(input.cursor ?? null).toBeNull();
          return pages[0];
        }
        if (call === 1) throw new Error('upstream timeout');
        expect(input.cursor).toBe('cursor-1');
        return pages[1];
      },
    };
    const failed = await runInitialPmsPropertySync('property-a', {
      store,
      reservationStore: new ReservationStore(),
      createProvider: () => flaky,
    });
    expect(failed.status).toBe('failed');
    expect(store.checkpoint?.cursor).toBe('cursor-1');
    expect(store.checkpoint?.reservationsProcessed).toBe(1);
    store.claimResult = { ...claim, checkpoint: store.checkpoint };
    const resumed = await runInitialPmsPropertySync('property-a', {
      store,
      reservationStore: new ReservationStore(),
      createProvider: () => flaky,
    });
    expect(resumed).toMatchObject({
      status: 'completed',
      reservationsProcessed: 2,
    });
    expect(store.completed).toBe(true);
  });
});
