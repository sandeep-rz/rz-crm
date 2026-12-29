import { expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ handle: vi.fn(), rpc: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({ rpc: h.rpc }),
}));
vi.mock('@/lib/ai/booking-agent/payments', () => ({
  handlePaymentStatus: h.handle,
  createPaymentDesk: vi.fn(),
  closeUnpaid: vi.fn(),
}));

import { processWebhook } from './webhook-processor';

it('keeps payment updates away from message delivery statuses', async () => {
  const status = {
    id: 'wamid.1',
    type: 'payment',
    status: 'captured',
    timestamp: '1',
    recipient_id: '91',
    payment: { reference_id: 'DW-1' },
  };
  await processWebhook(
    {
      entry: [
        {
          id: 'waba',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { display_phone_number: '1', phone_number_id: 'pn' },
                statuses: [status],
              },
            },
          ],
        },
      ],
    },
    { id: 1, lease: 'l' }
  );
  expect(h.handle).toHaveBeenCalledWith(expect.anything(), 'pn', status);
  expect(h.rpc).not.toHaveBeenCalled();
});
