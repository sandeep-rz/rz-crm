import { afterEach, expect, it, vi } from 'vitest';
import {
  cancelPaymentRequest,
  listPaymentConfigurations,
  sendPaymentRequest,
} from './meta-api';

afterEach(() => vi.unstubAllGlobals());

const target = {
  phoneNumberId: 'phone',
  accessToken: 'secret',
  to: '919876543210',
  bodyText: 'Pay for Garden Room',
};
function stubMeta(body: unknown = { messages: [{ id: 'm1' }] }) {
  const fetch = vi.fn(
    async (_url: string, _init: { body: string }) =>
      new Response(JSON.stringify(body))
  );
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

it('asks for the exact amount, with our reference as the Razorpay receipt', async () => {
  const fetch = stubMeta();
  await sendPaymentRequest({
    ...target,
    payment: {
      configuration: 'RZ_Razorpay',
      reference: 'DW-1',
      item: 'Advance for your stay',
      amountPaise: 294050,
      expiresAt: '2027-01-01T10:15:00.000Z',
      seller: { name: 'Hill House', city: 'Manali', postal_code: '175131' },
    },
  });
  const { interactive } = JSON.parse(fetch.mock.calls[0][1].body);
  const amount = { value: 294050, offset: 100 };
  expect(interactive).toMatchObject({
    type: 'order_details',
    action: {
      name: 'review_and_pay',
      parameters: {
        reference_id: 'DW-1',
        currency: 'INR',
        total_amount: amount,
        payment_settings: [
          {
            type: 'payment_gateway',
            payment_gateway: {
              type: 'razorpay',
              configuration_name: 'RZ_Razorpay',
              razorpay: { receipt: 'DW-1' },
            },
          },
        ],
        order: {
          status: 'pending',
          expiration: { timestamp: '1798798500' },
          subtotal: amount,
          items: [{ amount, quantity: 1 }],
        },
      },
    },
  });
});

it('cancels a request by its reference', async () => {
  const fetch = stubMeta();
  await cancelPaymentRequest({ ...target, reference: 'DW-1' });
  expect(
    JSON.parse(fetch.mock.calls[0][1].body).interactive.action
  ).toMatchObject({
    name: 'review_order',
    parameters: { reference_id: 'DW-1', order: { status: 'canceled' } },
  });
});

it('lists configurations and which ones are active', async () => {
  stubMeta({
    data: [
      {
        payment_configurations: [
          {
            configuration_name: 'RZ_Razorpay',
            provider_name: 'RazorPay',
            provider_mid: 'acc_1',
            status: 'Active',
          },
          {
            configuration_name: 'New',
            provider_name: 'razorpay',
            status: 'Needs_Testing',
          },
        ],
      },
    ],
  });
  expect(
    await listPaymentConfigurations({ wabaId: 'w', accessToken: 's' })
  ).toEqual([
    {
      name: 'RZ_Razorpay',
      provider: 'razorpay',
      merchantId: 'acc_1',
      active: true,
    },
    { name: 'New', provider: 'razorpay', merchantId: null, active: false },
  ]);
});
