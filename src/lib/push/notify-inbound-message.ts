import {
  buildNotificationContent,
  pickContactDisplayName,
  type NotifiableMessage,
} from '@/lib/notifications/message-notify';
import { sendWebPushToAccount } from '@/lib/push/send';

export async function notifyInboundMessagePush(input: {
  accountId: string;
  conversationId: string;
  contact: {
    name?: string | null;
    wa_username?: string | null;
    phone?: string | null;
  } | null;
  message: NotifiableMessage;
}): Promise<void> {
  try {
    if (input.message.sender_type !== 'customer') return;
    const { title, body } = buildNotificationContent(
      input.message,
      pickContactDisplayName(input.contact)
    );
    await sendWebPushToAccount(input.accountId, {
      title,
      body: body || title,
      conversationId: input.conversationId,
      tag: input.conversationId,
    });
  } catch (err) {
    console.error('[web-push] inbound notify failed:', err);
  }
}
