// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

export type Branded<T, Brand> = T & { readonly __brand: Brand };

export type UserId = Branded<string, 'UserId'>;
export type ConversationId = Branded<string, 'ConversationId'>;
export type MessageId = Branded<string, 'MessageId'>;
export type StoryId = Branded<string, 'StoryId'>;
/** Per-group sender pseudonym: opaque, unlinkable to accounts server-side. */
export type Pseudonym = Branded<string, 'Pseudonym'>;
/** Per-(group, member) delivery token: membership proof without identity. */
export type DeliveryToken = Branded<string, 'DeliveryToken'>;

export const asUserId = (id: string): UserId => id as unknown as UserId;
export const asConversationId = (id: string): ConversationId => id as unknown as ConversationId;
export const asMessageId = (id: string): MessageId => id as unknown as MessageId;
export const asStoryId = (id: string): StoryId => id as unknown as StoryId;
export const asPseudonym = (id: string): Pseudonym => id as unknown as Pseudonym;
export const asDeliveryToken = (id: string): DeliveryToken => id as unknown as DeliveryToken;
