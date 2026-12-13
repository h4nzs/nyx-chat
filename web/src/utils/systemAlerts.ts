import { useSystemStore } from '../store/systemStore';
import { useConversationStore } from '../store/conversation';
import { useMessageStore } from '../store/message';
import { asUserId, asConversationId, asMessageId, type Message, type ConversationUi, type User } from '@nyx/shared';

export async function processSystemAlert(user: User) {
  if (!user || !user.systemAlert) return;

  const alert = user.systemAlert;

  if (alert.type === 'subscription_expiring') {
    const todayStr = new Date().toDateString();
    
    const dismissedKey = `nyx_dismissed_${alert.type}`;
    const lastDismissed = localStorage.getItem(dismissedKey);

    if (lastDismissed !== todayStr) {
      useSystemStore.getState().setBanner({
        active: true,
        type: 'warning',
        message: `NYX Pro expires in ${alert.daysLeft} days. Renew now to maintain priority relay and E2EE storage.`,
        alertType: alert.type,
        actionText: 'Renew Now',
        actionLink: '/settings'
      });
    }

    const conversationStore = useConversationStore.getState();
    const messageStore = useMessageStore.getState();

    const SYSTEM_CONV_ID = asConversationId('nyx_system_bot');
    const SYSTEM_USER_ID = asUserId('nyx_system_id');

    const existing = conversationStore.conversations.find(c => c.id === SYSTEM_CONV_ID);
    
    if (!existing) {
      const virtualConv: ConversationUi = {
        id: SYSTEM_CONV_ID,
        isGroup: false,
        participants: [
          { 
            id: SYSTEM_USER_ID, 
            username: 'nyx_billing', 
            name: 'NYX Billing',
            role: 'ADMIN'
          }
        ],
        updatedAt: new Date().toISOString(),
        unreadCount: 1,
        lastMessage: null,
        encryptionMode: 'SENDER_KEY'
      };

      await conversationStore.addOrUpdateConversation(virtualConv);
    }

    const content = `⚠️ **Subscription Expiring Soon**\n\nYour NYX Pro subscription will expire in **${alert.daysLeft} days**. \n\nPlease renew your plan to keep your E2EE storage active and maintain priority relay access.\n\n[Renew NYX Pro now →](/settings)`;
    
    const messages = messageStore.messages[SYSTEM_CONV_ID] || [];
    
    const alreadyExists = messages.some(m => m.content === content);

    if (!alreadyExists) {
      const systemMessage: Message = {
        id: asMessageId(`sys_${alert.type}_${alert.daysLeft}_${todayStr}`),
        conversationId: SYSTEM_CONV_ID,
        senderId: SYSTEM_USER_ID,
        content: content,
        type: 'SYSTEM',
        createdAt: new Date().toISOString(),
        status: 'SENT'
      };

      const { shadowVault } = await import('@lib/shadowVaultDb');
      await shadowVault.upsertMessages([systemMessage]);

      await messageStore.addIncomingMessage(SYSTEM_CONV_ID, systemMessage);
    }
  }
}
