import { relations } from 'drizzle-orm';
import {
  bigint,
  boolean,
  index,
  integer,
  pgTable,
  serial,
  text,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  loginId: text('login_id').notNull().unique(),
  displayName: text('display_name').notNull(),
  avatarUrl: text('avatar_url').notNull().default(''),
  statusMessage: text('status_message').notNull().default(''),
  role: text('role').notNull().default('user'),
  deleted: boolean('deleted').notNull().default(false),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  lastSeenAt: bigint('last_seen_at', { mode: 'number' }).notNull(),
});

export const friends = pgTable(
  'friends',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    friendId: integer('friend_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    favorite: boolean('favorite').notNull().default(false),
    blocked: boolean('blocked').notNull().default(false),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  },
  (table) => [uniqueIndex('friends_user_friend_uidx').on(table.userId, table.friendId)],
);

export const rooms = pgTable('rooms', {
  id: serial('id').primaryKey(),
  roomKey: text('room_key').notNull().unique(),
  type: text('type').notNull().default('dm'),
  title: text('title').notNull().default(''),
  avatarUrl: text('avatar_url').notNull().default(''),
  createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  lastMessageAt: bigint('last_message_at', { mode: 'number' }).notNull(),
  lastMessagePreview: text('last_message_preview').notNull().default(''),
  lastSeq: integer('last_seq').notNull().default(0),
});

export const roomMembers = pgTable(
  'room_members',
  {
    id: serial('id').primaryKey(),
    roomId: integer('room_id')
      .references(() => rooms.id, { onDelete: 'cascade' })
      .notNull(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    role: text('role').notNull().default('member'),
    joinedAt: bigint('joined_at', { mode: 'number' }).notNull(),
    lastReadSeq: integer('last_read_seq').notNull().default(0),
    muted: boolean('muted').notNull().default(false),
    pinned: boolean('pinned').notNull().default(false),
  },
  (table) => [
    uniqueIndex('room_members_room_user_uidx').on(table.roomId, table.userId),
    index('room_members_user_idx').on(table.userId),
  ],
);

export const messages = pgTable(
  'messages',
  {
    id: serial('id').primaryKey(),
    roomId: integer('room_id')
      .references(() => rooms.id, { onDelete: 'cascade' })
      .notNull(),
    seq: integer('seq').notNull(),
    senderId: integer('sender_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    type: text('type').notNull().default('text'),
    text: text('text').notNull().default(''),
    fileJson: text('file_json').notNull().default(''),
    replyToSeq: integer('reply_to_seq'),
    reactionsJson: text('reactions_json').notNull().default('[]'),
    clientMsgId: text('client_msg_id').notNull().default(''),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    editedAt: bigint('edited_at', { mode: 'number' }),
    deleted: boolean('deleted').notNull().default(false),
  },
  (table) => [
    index('messages_room_seq_idx').on(table.roomId, table.seq),
    index('messages_room_client_idx').on(table.roomId, table.clientMsgId),
  ],
);

export const pushTokens = pgTable('push_tokens', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  fcmToken: text('fcm_token').notNull().unique(),
  platform: text('platform').notNull().default('web'),
  userAgent: text('user_agent').notNull().default(''),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

export const appSettings = pgTable('app_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull().default(''),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

export const usersRelations = relations(users, ({ many }) => ({
  memberships: many(roomMembers),
  sentMessages: many(messages),
  pushTokens: many(pushTokens),
}));

export const roomsRelations = relations(rooms, ({ many }) => ({
  members: many(roomMembers),
  messages: many(messages),
}));

export const roomMembersRelations = relations(roomMembers, ({ one }) => ({
  room: one(rooms, { fields: [roomMembers.roomId], references: [rooms.id] }),
  user: one(users, { fields: [roomMembers.userId], references: [users.id] }),
}));

export const messagesRelations = relations(messages, ({ one }) => ({
  room: one(rooms, { fields: [messages.roomId], references: [rooms.id] }),
  sender: one(users, { fields: [messages.senderId], references: [users.id] }),
}));
