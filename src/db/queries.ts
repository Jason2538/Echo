import { and, asc, desc, eq, gt, ilike, inArray, lt, ne, or, sql } from 'drizzle-orm';
import { db } from './index.ts';
import {
  appSettings,
  friends,
  messages,
  pushTokens,
  roomMembers,
  rooms,
  users,
} from './schema.ts';

const OWNER_ADMIN_EMAIL = 'leesj050300@gmail.com';

export class AppError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function wrapDbError(label: string, error: unknown): never {
  if (error instanceof AppError) throw error;
  console.error(`${label}:`, error);
  throw new Error('데이터 처리 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.', { cause: error });
}

export function serializeUser(u: typeof users.$inferSelect) {
  const avatar = u.deleted ? '' : u.avatarUrl || '';
  return {
    userId: String(u.id),
    uid: u.uid,
    email: u.email,
    loginId: u.loginId,
    displayName: u.deleted ? '알 수 없음' : u.displayName,
    avatarFileId: avatar,
    avatarUrl: avatar,
    statusMessage: u.deleted ? '' : u.statusMessage,
    role: u.role,
    deleted: u.deleted,
    createdAt: u.createdAt,
    lastSeenAt: u.lastSeenAt,
  };
}

function deriveLoginId(email: string, uid: string): string {
  const emailLow = email.trim().toLowerCase();
  if (emailLow === OWNER_ADMIN_EMAIL) return 'lsj0503';
  const prefix = emailLow.split('@')[0] || 'user';
  const cleaned = prefix.replace(/[^a-z0-9_]/g, '').slice(0, 14);
  const suffix = uid.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 4);
  const base = cleaned.length >= 4 ? cleaned : `echo_${cleaned || 'u'}`;
  return `${base}_${suffix}`.slice(0, 20);
}

export async function getOrCreateUser(uid: string, email: string, name?: string) {
  try {
    const now = Date.now();
    const cleanEmail = email.trim().toLowerCase();
    const isOwner = cleanEmail === OWNER_ADMIN_EMAIL;
    const defaultLoginId = deriveLoginId(cleanEmail, uid);
    const defaultName = isOwner ? 'ㅇㅅㅈ' : (name?.trim() || cleanEmail.split('@')[0] || 'Echo 사용자').slice(0, 30);
    const defaultRole = isOwner ? 'admin' : 'user';

    const existing = await db.select().from(users).where(eq(users.uid, uid)).limit(1);
    if (existing.length > 0) {
      const [updated] = await db
        .update(users)
        .set({
          email: cleanEmail,
          lastSeenAt: now,
          ...(isOwner && existing[0].role !== 'admin' ? { role: 'admin' } : {}),
        })
        .where(eq(users.id, existing[0].id))
        .returning();
      if (updated.deleted) {
        throw new AppError('ACCOUNT_DELETED', '관리자에 의해 정지된 계정입니다.', 403);
      }
      return updated;
    }

    // Handle potential loginId collision gracefully
    let candidateLoginId = defaultLoginId;
    const dupLogin = await db.select({ id: users.id }).from(users).where(eq(users.loginId, candidateLoginId)).limit(1);
    if (dupLogin.length > 0) {
      candidateLoginId = `${defaultLoginId.slice(0, 14)}_${Math.random().toString(36).slice(2, 6)}`;
    }

    const [created] = await db
      .insert(users)
      .values({
        uid,
        email: cleanEmail,
        loginId: candidateLoginId,
        displayName: defaultName,
        role: defaultRole,
        createdAt: now,
        lastSeenAt: now,
      })
      .onConflictDoUpdate({
        target: users.uid,
        set: { email: cleanEmail, lastSeenAt: now },
      })
      .returning();

    if (created.deleted) {
      throw new AppError('ACCOUNT_DELETED', '관리자에 의해 정지된 계정입니다.', 403);
    }
    return created;
  } catch (error) {
    wrapDbError('getOrCreateUser failed', error);
  }
}

export async function updateUserProfile(
  userId: number,
  patch: { displayName?: string; statusMessage?: string; avatarFileId?: string; avatarUrl?: string },
) {
  try {
    const updates: Partial<typeof users.$inferInsert> = { lastSeenAt: Date.now() };
    if (patch.displayName !== undefined) {
      const next = String(patch.displayName).trim();
      if (!next || next.length > 30) throw new AppError('INVALID_NAME', '표시 이름은 1~30자로 입력해 주세요.');
      updates.displayName = next;
    }
    if (patch.statusMessage !== undefined) {
      updates.statusMessage = String(patch.statusMessage).trim().slice(0, 80);
    }
    const nextAvatar = patch.avatarUrl !== undefined ? patch.avatarUrl : patch.avatarFileId;
    if (nextAvatar !== undefined) {
      const cleanAvatar = String(nextAvatar).trim();
      if (cleanAvatar.length > 180000) {
        throw new AppError('AVATAR_TOO_LARGE', '프로필 이미지 크기가 너무 큽니다. 더 작은 이미지를 선택해 주세요.');
      }
      if (
        cleanAvatar &&
        !cleanAvatar.startsWith('/api/files/') &&
        !cleanAvatar.startsWith('data:image/') &&
        !cleanAvatar.startsWith('https://')
      ) {
        throw new AppError('INVALID_AVATAR', '지원하지 않는 프로필 이미지 형식입니다.');
      }
      updates.avatarUrl = cleanAvatar;
    }
    const [updated] = await db.update(users).set(updates).where(eq(users.id, userId)).returning();
    if (!updated) throw new AppError('USER_NOT_FOUND', '사용자를 찾을 수 없습니다.', 404);
    return serializeUser(updated);
  } catch (error) {
    wrapDbError('updateUserProfile failed', error);
  }
}

export async function searchUsersQuery(query: string) {
  try {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const pattern = `%${q}%`;
    const rows = await db
      .select()
      .from(users)
      .where(
        and(
          eq(users.deleted, false),
          or(ilike(users.loginId, pattern), ilike(users.displayName, pattern), ilike(users.email, pattern)),
        ),
      )
      .limit(20);
    return rows.map(serializeUser);
  } catch (error) {
    wrapDbError('searchUsersQuery failed', error);
  }
}

export async function getUserByLoginOrId(idOrLogin: string) {
  try {
    const clean = idOrLogin.trim().toLowerCase();
    const numId = /^\d+$/.test(clean) ? Number(clean) : -1;
    const rows = await db
      .select()
      .from(users)
      .where(numId > 0 ? or(eq(users.id, numId), eq(users.loginId, clean)) : eq(users.loginId, clean))
      .limit(1);
    return rows[0] || null;
  } catch (error) {
    wrapDbError('getUserByLoginOrId failed', error);
  }
}

export async function listFriendsQuery(userId: number) {
  try {
    const rows = await db
      .select({
        favorite: friends.favorite,
        blocked: friends.blocked,
        friend: users,
      })
      .from(friends)
      .innerJoin(users, eq(friends.friendId, users.id))
      .where(and(eq(friends.userId, userId), eq(users.deleted, false)))
      .orderBy(desc(friends.favorite), asc(users.displayName));

    return rows.map((r) => ({
      ...serializeUser(r.friend),
      favorite: r.favorite,
      blocked: r.blocked,
    }));
  } catch (error) {
    wrapDbError('listFriendsQuery failed', error);
  }
}

export async function addFriendQuery(userId: number, targetLoginIdOrId: string) {
  try {
    const target = await getUserByLoginOrId(targetLoginIdOrId);
    if (!target || target.deleted) throw new AppError('USER_NOT_FOUND', '해당 아이디의 회원을 찾을 수 없습니다.', 404);
    if (target.id === userId) throw new AppError('SELF_FRIEND', '본인은 친구로 추가할 수 없습니다.');

    const now = Date.now();
    await db
      .insert(friends)
      .values({ userId, friendId: target.id, createdAt: now })
      .onConflictDoNothing();
    await db
      .insert(friends)
      .values({ userId: target.id, friendId: userId, createdAt: now })
      .onConflictDoNothing();

    return serializeUser(target);
  } catch (error) {
    wrapDbError('addFriendQuery failed', error);
  }
}

export async function removeFriendQuery(userId: number, friendUserId: number) {
  try {
    await db
      .delete(friends)
      .where(and(eq(friends.userId, userId), eq(friends.friendId, friendUserId)));
    return { removed: true };
  } catch (error) {
    wrapDbError('removeFriendQuery failed', error);
  }
}

export async function setFriendFlagQuery(
  userId: number,
  friendUserId: number,
  patch: { favorite?: boolean; blocked?: boolean },
) {
  try {
    const updates: Partial<typeof friends.$inferInsert> = {};
    if (typeof patch.favorite === 'boolean') updates.favorite = patch.favorite;
    if (typeof patch.blocked === 'boolean') updates.blocked = patch.blocked;
    await db
      .update(friends)
      .set(updates)
      .where(and(eq(friends.userId, userId), eq(friends.friendId, friendUserId)));
    return { updated: true };
  } catch (error) {
    wrapDbError('setFriendFlagQuery failed', error);
  }
}

export async function listRoomsForUser(userId: number) {
  try {
    const myMemberships = await db
      .select({
        room: rooms,
        membership: roomMembers,
      })
      .from(roomMembers)
      .innerJoin(rooms, eq(roomMembers.roomId, rooms.id))
      .where(eq(roomMembers.userId, userId))
      .orderBy(desc(roomMembers.pinned), desc(rooms.lastMessageAt));

    if (myMemberships.length === 0) return [];

    const roomIds = myMemberships.map((m) => m.room.id);
    const allMembers = await db
      .select({
        roomId: roomMembers.roomId,
        lastReadSeq: roomMembers.lastReadSeq,
        memberRole: roomMembers.role,
        user: users,
      })
      .from(roomMembers)
      .innerJoin(users, eq(roomMembers.userId, users.id))
      .where(inArray(roomMembers.roomId, roomIds));

    const membersByRoom = new Map<number, Array<ReturnType<typeof serializeUser> & { lastReadSeq: number }>>();
    for (const row of allMembers) {
      const arr = membersByRoom.get(row.roomId) || [];
      arr.push({
        ...serializeUser(row.user),
        lastReadSeq: row.lastReadSeq,
      });
      membersByRoom.set(row.roomId, arr);
    }

    return myMemberships.map(({ room, membership }) => {
      const mems = membersByRoom.get(room.id) || [];
      const other = room.type === 'dm' ? mems.find((m) => Number(m.userId) !== userId) || mems[0] : null;
      const title = room.type === 'dm' ? other?.displayName || '대화방' : room.title || '그룹 채팅';
      const unreadCount = Math.max(0, room.lastSeq - membership.lastReadSeq);
      return {
        roomId: String(room.id),
        type: room.type,
        title,
        avatarFileId: room.avatarUrl,
        createdAt: room.createdAt,
        lastMessageAt: room.lastMessageAt,
        lastMessagePreview: room.lastMessagePreview,
        lastSeq: room.lastSeq,
        lastReadSeq: membership.lastReadSeq,
        unreadCount,
        muted: membership.muted,
        pinned: membership.pinned,
        members: mems,
      };
    });
  } catch (error) {
    wrapDbError('listRoomsForUser failed', error);
  }
}

export async function openDmQuery(userId: number, targetUserId: number) {
  try {
    if (userId === targetUserId) throw new AppError('INVALID_TARGET', '본인과 1:1 대화를 열 수 없습니다.');
    const targetRows = await db.select().from(users).where(eq(users.id, targetUserId)).limit(1);
    if (!targetRows[0] || targetRows[0].deleted) {
      throw new AppError('USER_NOT_FOUND', '대상 회원을 찾을 수 없습니다.', 404);
    }

    const pair = [userId, targetUserId].sort((a, b) => a - b);
    const roomKey = `dm:${pair[0]}:${pair[1]}`;
    const now = Date.now();

    const existing = await db.select().from(rooms).where(eq(rooms.roomKey, roomKey)).limit(1);
    let roomId: number;
    if (existing.length > 0) {
      roomId = existing[0].id;
    } else {
      const [created] = await db
        .insert(rooms)
        .values({
          roomKey,
          type: 'dm',
          title: '',
          createdBy: userId,
          createdAt: now,
          lastMessageAt: now,
          lastMessagePreview: '',
          lastSeq: 0,
        })
        .onConflictDoUpdate({ target: rooms.roomKey, set: { lastMessageAt: now } })
        .returning();
      roomId = created.id;
    }

    await db
      .insert(roomMembers)
      .values([
        { roomId, userId, role: 'member', joinedAt: now },
        { roomId, userId: targetUserId, role: 'member', joinedAt: now },
      ])
      .onConflictDoNothing();

    return { roomId: String(roomId) };
  } catch (error) {
    wrapDbError('openDmQuery failed', error);
  }
}

export async function createGroupQuery(userId: number, title: string, memberUserIds: number[]) {
  try {
    const cleanTitle = title.trim().slice(0, 50);
    if (!cleanTitle) throw new AppError('INVALID_TITLE', '그룹방 이름을 입력해 주세요.');

    const uniqueIds = Array.from(new Set([userId, ...memberUserIds.filter((n) => Number.isFinite(n) && n > 0)]));
    const now = Date.now();
    const roomKey = `grp:${now}:${Math.random().toString(36).slice(2, 8)}`;

    const [created] = await db
      .insert(rooms)
      .values({
        roomKey,
        type: 'group',
        title: cleanTitle,
        createdBy: userId,
        createdAt: now,
        lastMessageAt: now,
        lastMessagePreview: '그룹 채팅방이 생성되었습니다.',
        lastSeq: 0,
      })
      .returning();

    await db
      .insert(roomMembers)
      .values(
        uniqueIds.map((uid) => ({
          roomId: created.id,
          userId: uid,
          role: uid === userId ? 'owner' : 'member',
          joinedAt: now,
        })),
      )
      .onConflictDoNothing();

    return { roomId: String(created.id), memberIds: uniqueIds };
  } catch (error) {
    wrapDbError('createGroupQuery failed', error);
  }
}

export async function ensureRoomMember(roomId: number, userId: number) {
  const rows = await db
    .select()
    .from(roomMembers)
    .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, userId)))
    .limit(1);
  if (rows.length === 0) {
    throw new AppError('FORBIDDEN', '이 채팅방에 접근 권한이 없습니다.', 403);
  }
  return rows[0];
}

export async function getRoomMemberIds(roomId: number): Promise<number[]> {
  const rows = await db
    .select({ userId: roomMembers.userId })
    .from(roomMembers)
    .where(eq(roomMembers.roomId, roomId));
  return rows.map((r) => r.userId);
}

export async function inviteToRoomQuery(userId: number, roomId: number, targetUserIds: number[]) {
  try {
    await ensureRoomMember(roomId, userId);
    const now = Date.now();
    const cleanIds = targetUserIds.filter((n) => Number.isFinite(n) && n > 0);
    if (cleanIds.length > 0) {
      await db
        .insert(roomMembers)
        .values(cleanIds.map((uid) => ({ roomId, userId: uid, role: 'member', joinedAt: now })))
        .onConflictDoNothing();
    }
    return { invited: cleanIds.length };
  } catch (error) {
    wrapDbError('inviteToRoomQuery failed', error);
  }
}

export async function leaveRoomQuery(userId: number, roomId: number) {
  try {
    await db
      .delete(roomMembers)
      .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, userId)));
    return { left: true };
  } catch (error) {
    wrapDbError('leaveRoomQuery failed', error);
  }
}

export async function renameRoomQuery(userId: number, roomId: number, title: string) {
  try {
    await ensureRoomMember(roomId, userId);
    const clean = title.trim().slice(0, 50);
    if (!clean) throw new AppError('INVALID_TITLE', '방 이름을 입력해 주세요.');
    await db.update(rooms).set({ title: clean }).where(eq(rooms.id, roomId));
    return { title: clean };
  } catch (error) {
    wrapDbError('renameRoomQuery failed', error);
  }
}

export async function setRoomMemberFlagQuery(
  userId: number,
  roomId: number,
  patch: { muted?: boolean; pinned?: boolean },
) {
  try {
    await ensureRoomMember(roomId, userId);
    const updates: Partial<typeof roomMembers.$inferInsert> = {};
    if (typeof patch.muted === 'boolean') updates.muted = patch.muted;
    if (typeof patch.pinned === 'boolean') updates.pinned = patch.pinned;
    await db
      .update(roomMembers)
      .set(updates)
      .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, userId)));
    return { updated: true };
  } catch (error) {
    wrapDbError('setRoomMemberFlagQuery failed', error);
  }
}

function serializeMessage(
  m: typeof messages.$inferSelect,
  sender?: typeof users.$inferSelect | null,
) {
  let reactions: Array<{ emoji: string; userId: string }> = [];
  try {
    const parsed = JSON.parse(m.reactionsJson || '[]');
    if (Array.isArray(parsed)) reactions = parsed;
  } catch {}

  let fileMeta: Record<string, unknown> | null = null;
  if (m.fileJson) {
    try {
      fileMeta = JSON.parse(m.fileJson);
    } catch {}
  }

  return {
    messageId: String(m.id),
    roomId: String(m.roomId),
    seq: m.seq,
    senderId: String(m.senderId),
    senderName: sender ? (sender.deleted ? '알 수 없음' : sender.displayName) : '사용자',
    senderAvatar: sender && !sender.deleted ? sender.avatarUrl || '' : '',
    type: m.type,
    text: m.deleted ? '삭제된 메시지입니다.' : m.text,
    fileId: String(fileMeta?.fileId || ''),
    fileUrl: String(fileMeta?.fileUrl || ''),
    fileName: String(fileMeta?.fileName || ''),
    fileSize: Number(fileMeta?.fileSize || 0),
    mimeType: String(fileMeta?.mimeType || ''),
    replyToSeq: m.replyToSeq ?? null,
    reactions,
    clientMsgId: m.clientMsgId || '',
    createdAt: m.createdAt,
    editedAt: m.editedAt ?? null,
    deleted: m.deleted,
    deletedAt: m.deleted ? m.editedAt || m.createdAt : null,
  };
}

export async function sendMessageQuery(
  userId: number,
  params: {
    roomId: number;
    type?: string;
    text?: string;
    clientMsgId?: string;
    replyToSeq?: number | null;
    fileMeta?: Record<string, unknown> | null;
  },
) {
  try {
    await ensureRoomMember(params.roomId, userId);
    const type = String(params.type || 'text').slice(0, 20);
    const text = String(params.text || '').slice(0, 4000);
    const clientMsgId = String(params.clientMsgId || '').slice(0, 120);
    if (type === 'text' && !text.trim()) {
      throw new AppError('EMPTY_MESSAGE', '메시지 내용을 입력해 주세요.');
    }

    // Deduplicate by clientMsgId
    if (clientMsgId) {
      const dup = await db
        .select({ msg: messages, sender: users })
        .from(messages)
        .innerJoin(users, eq(messages.senderId, users.id))
        .where(and(eq(messages.roomId, params.roomId), eq(messages.clientMsgId, clientMsgId)))
        .limit(1);
      if (dup.length > 0) {
        return { message: serializeMessage(dup[0].msg, dup[0].sender), duplicate: true };
      }
    }

    const now = Date.now();
    const preview = text.trim() ? text.trim().slice(0, 80) : String(params.fileMeta?.fileName || '파일 첨부');

    const [updatedRoom] = await db
      .update(rooms)
      .set({
        lastSeq: sql`${rooms.lastSeq} + 1`,
        lastMessageAt: now,
        lastMessagePreview: preview,
      })
      .where(eq(rooms.id, params.roomId))
      .returning();

    if (!updatedRoom) throw new AppError('ROOM_NOT_FOUND', '채팅방을 찾을 수 없습니다.', 404);

    const [inserted] = await db
      .insert(messages)
      .values({
        roomId: params.roomId,
        seq: updatedRoom.lastSeq,
        senderId: userId,
        type,
        text,
        fileJson: params.fileMeta ? JSON.stringify(params.fileMeta) : '',
        replyToSeq: params.replyToSeq ?? null,
        reactionsJson: '[]',
        clientMsgId,
        createdAt: now,
      })
      .returning();

    await db
      .update(roomMembers)
      .set({ lastReadSeq: updatedRoom.lastSeq })
      .where(and(eq(roomMembers.roomId, params.roomId), eq(roomMembers.userId, userId)));

    const [sender] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    return {
      message: serializeMessage(inserted, sender),
      roomVer: now,
      duplicate: false,
    };
  } catch (error) {
    wrapDbError('sendMessageQuery failed', error);
  }
}

export async function getHistoryQuery(
  userId: number,
  roomId: number,
  { beforeSeq, limit = 50 }: { beforeSeq?: number; limit?: number } = {},
) {
  try {
    await ensureRoomMember(roomId, userId);
    const safeLimit = Math.max(1, Math.min(100, Number(limit || 50)));
    const cond = beforeSeq
      ? and(eq(messages.roomId, roomId), lt(messages.seq, beforeSeq))
      : eq(messages.roomId, roomId);

    const rows = await db
      .select({ msg: messages, sender: users })
      .from(messages)
      .innerJoin(users, eq(messages.senderId, users.id))
      .where(cond)
      .orderBy(desc(messages.seq))
      .limit(safeLimit);

    const list = rows.reverse().map((r) => serializeMessage(r.msg, r.sender));
    const reads = await db
      .select({ userId: roomMembers.userId, lastReadSeq: roomMembers.lastReadSeq })
      .from(roomMembers)
      .where(eq(roomMembers.roomId, roomId));

    const memberReads: Record<string, number> = {};
    for (const r of reads) memberReads[String(r.userId)] = r.lastReadSeq;

    return { messages: list, memberReads, hasMore: rows.length === safeLimit };
  } catch (error) {
    wrapDbError('getHistoryQuery failed', error);
  }
}

export async function editMessageQuery(userId: number, roomId: number, seq: number, text: string) {
  try {
    await ensureRoomMember(roomId, userId);
    const clean = text.trim().slice(0, 4000);
    if (!clean) throw new AppError('EMPTY_MESSAGE', '수정할 내용을 입력해 주세요.');
    const now = Date.now();
    const [updated] = await db
      .update(messages)
      .set({ text: clean, editedAt: now })
      .where(and(eq(messages.roomId, roomId), eq(messages.seq, seq), eq(messages.senderId, userId)))
      .returning();
    if (!updated) throw new AppError('NOT_FOUND', '본인의 메시지만 수정할 수 있습니다.', 403);
    const [sender] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    return { message: serializeMessage(updated, sender) };
  } catch (error) {
    wrapDbError('editMessageQuery failed', error);
  }
}

const MESSAGE_DELETE_WINDOW_MS = 10 * 60 * 1000;

export async function deleteMessageQuery(userId: number, roomId: number, seq: number) {
  try {
    await ensureRoomMember(roomId, userId);
    const existing = await db
      .select()
      .from(messages)
      .where(and(eq(messages.roomId, roomId), eq(messages.seq, seq), eq(messages.senderId, userId)))
      .limit(1);
    if (!existing[0]) throw new AppError('NOT_FOUND', '본인의 메시지만 삭제할 수 있습니다.', 403);
    const now = Date.now();
    if (now - Number(existing[0].createdAt || 0) > MESSAGE_DELETE_WINDOW_MS) {
      throw new AppError('DELETE_EXPIRED', '보낸 지 10분이 지난 메시지는 삭제할 수 없습니다.', 400);
    }
    const [updated] = await db
      .update(messages)
      .set({ deleted: true, text: '', fileJson: '', editedAt: now })
      .where(eq(messages.id, existing[0].id))
      .returning();
    const [sender] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    return { message: serializeMessage(updated, sender) };
  } catch (error) {
    wrapDbError('deleteMessageQuery failed', error);
  }
}

export async function toggleReactionQuery(userId: number, roomId: number, seq: number, emoji: string) {
  try {
    await ensureRoomMember(roomId, userId);
    const cleanEmoji = emoji.trim().slice(0, 16);
    if (!cleanEmoji) throw new AppError('INVALID_EMOJI', '이모지가 필요합니다.');

    const rows = await db
      .select()
      .from(messages)
      .where(and(eq(messages.roomId, roomId), eq(messages.seq, seq)))
      .limit(1);
    if (!rows[0]) throw new AppError('NOT_FOUND', '메시지를 찾을 수 없습니다.', 404);

    let list: Array<{ emoji: string; userId: string }> = [];
    try {
      const parsed = JSON.parse(rows[0].reactionsJson || '[]');
      if (Array.isArray(parsed)) list = parsed;
    } catch {}

    const uidStr = String(userId);
    const idx = list.findIndex((r) => r.emoji === cleanEmoji && String(r.userId) === uidStr);
    if (idx >= 0) list.splice(idx, 1);
    else list.push({ emoji: cleanEmoji, userId: uidStr });

    const [updated] = await db
      .update(messages)
      .set({ reactionsJson: JSON.stringify(list) })
      .where(eq(messages.id, rows[0].id))
      .returning();

    const [sender] = await db.select().from(users).where(eq(users.id, updated.senderId)).limit(1);
    return { message: serializeMessage(updated, sender) };
  } catch (error) {
    wrapDbError('toggleReactionQuery failed', error);
  }
}

export async function searchMessagesQuery(userId: number, roomId: number, query: string) {
  try {
    await ensureRoomMember(roomId, userId);
    const q = query.trim();
    if (!q) return [];
    const rows = await db
      .select({ msg: messages, sender: users })
      .from(messages)
      .innerJoin(users, eq(messages.senderId, users.id))
      .where(and(eq(messages.roomId, roomId), eq(messages.deleted, false), ilike(messages.text, `%${q}%`)))
      .orderBy(desc(messages.seq))
      .limit(40);
    return rows.map((r) => serializeMessage(r.msg, r.sender));
  } catch (error) {
    wrapDbError('searchMessagesQuery failed', error);
  }
}

export async function markReadQuery(userId: number, roomId: number, seq: number) {
  try {
    await ensureRoomMember(roomId, userId);
    await db
      .update(roomMembers)
      .set({ lastReadSeq: sql`GREATEST(${roomMembers.lastReadSeq}, ${seq})` })
      .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, userId)));
    return { seq };
  } catch (error) {
    wrapDbError('markReadQuery failed', error);
  }
}

export async function syncQuery(
  userId: number,
  { openRoomId, lastSeq = 0 }: { openRoomId?: number | null; lastSeq?: number },
) {
  try {
    const roomsList = await listRoomsForUser(userId);
    let newMessages: ReturnType<typeof serializeMessage>[] = [];
    let memberReads: Record<string, number> = {};

    if (openRoomId) {
      const mem = await db
        .select()
        .from(roomMembers)
        .where(and(eq(roomMembers.roomId, openRoomId), eq(roomMembers.userId, userId)))
        .limit(1);
      if (mem.length > 0) {
        const rows = await db
          .select({ msg: messages, sender: users })
          .from(messages)
          .innerJoin(users, eq(messages.senderId, users.id))
          .where(and(eq(messages.roomId, openRoomId), gt(messages.seq, lastSeq)))
          .orderBy(asc(messages.seq))
          .limit(80);
        newMessages = rows.map((r) => serializeMessage(r.msg, r.sender));

        const reads = await db
          .select({ userId: roomMembers.userId, lastReadSeq: roomMembers.lastReadSeq })
          .from(roomMembers)
          .where(eq(roomMembers.roomId, openRoomId));
        for (const r of reads) memberReads[String(r.userId)] = r.lastReadSeq;
      }
    }

    return {
      changed: newMessages.length > 0 || roomsList.length > 0,
      userVer: Date.now(),
      roomVer: Date.now(),
      rooms: roomsList,
      newMessages,
      memberReads,
      typingUsers: [],
    };
  } catch (error) {
    wrapDbError('syncQuery failed', error);
  }
}

export async function registerPushTokenQuery(
  userId: number,
  fcmToken: string,
  platform: string,
  userAgent: string,
) {
  try {
    const now = Date.now();
    await db
      .insert(pushTokens)
      .values({ userId, fcmToken, platform: platform.slice(0, 30), userAgent: userAgent.slice(0, 180), updatedAt: now })
      .onConflictDoUpdate({
        target: pushTokens.fcmToken,
        set: { userId, platform: platform.slice(0, 30), userAgent: userAgent.slice(0, 180), updatedAt: now },
      });
    return { registered: true };
  } catch (error) {
    wrapDbError('registerPushTokenQuery failed', error);
  }
}

export async function unregisterPushTokenQuery(userId: number, fcmToken?: string) {
  try {
    if (fcmToken) {
      await db
        .delete(pushTokens)
        .where(and(eq(pushTokens.userId, userId), eq(pushTokens.fcmToken, fcmToken)));
    } else {
      await db.delete(pushTokens).where(eq(pushTokens.userId, userId));
    }
    return { unregistered: true };
  } catch (error) {
    wrapDbError('unregisterPushTokenQuery failed', error);
  }
}

/* ==================== Admin Queries ==================== */

export async function getAdminOverviewQuery(adminUser: typeof users.$inferSelect) {
  try {
    if (adminUser.role !== 'admin') throw new AppError('ADMIN_REQUIRED', '관리자 권한이 필요합니다.', 403);
    const [allUsers, roomCountRows, msgCountRows, pushCountRows, inviteRows] = await Promise.all([
      db.select().from(users).orderBy(desc(users.lastSeenAt)),
      db.select({ count: sql<number>`count(*)::int` }).from(rooms),
      db.select({ count: sql<number>`count(*)::int` }).from(messages),
      db.select({ count: sql<number>`count(*)::int` }).from(pushTokens),
      db.select().from(appSettings).where(eq(appSettings.key, 'invite_code')).limit(1),
    ]);

    return {
      stats: {
        totalUsers: allUsers.length,
        activeUsers: allUsers.filter((u) => !u.deleted).length,
        roomsCount: roomCountRows[0]?.count ?? 0,
        messagesCount: msgCountRows[0]?.count ?? 0,
        pushDevicesCount: pushCountRows[0]?.count ?? 0,
      },
      inviteCode: inviteRows[0]?.value || '',
      users: allUsers.map((u) => ({
        userId: String(u.id),
        loginId: u.loginId,
        displayName: u.displayName,
        email: u.email,
        statusMessage: u.statusMessage,
        createdAt: u.createdAt,
        lastSeenAt: u.lastSeenAt,
        deleted: u.deleted,
        role: u.role,
      })),
    };
  } catch (error) {
    wrapDbError('getAdminOverviewQuery failed', error);
  }
}

export async function adminUpdateUserQuery(
  adminUser: typeof users.$inferSelect,
  params: { targetUserId: number; loginId?: string; displayName?: string; role?: string; deleted?: boolean },
) {
  try {
    if (adminUser.role !== 'admin') throw new AppError('ADMIN_REQUIRED', '관리자 권한이 필요합니다.', 403);
    const updates: Partial<typeof users.$inferInsert> = {};

    if (params.loginId !== undefined) {
      const nextId = params.loginId.trim().toLowerCase();
      if (!/^[a-z0-9_]{4,20}$/.test(nextId)) {
        throw new AppError('INVALID_ID', '아이디는 영문 소문자·숫자·_ 4~20자여야 합니다.');
      }
      const dup = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.loginId, nextId), ne(users.id, params.targetUserId)))
        .limit(1);
      if (dup.length > 0) throw new AppError('DUPLICATE_ID', '이미 사용 중인 아이디입니다.');
      updates.loginId = nextId;
    }

    if (params.displayName !== undefined) {
      const nextName = params.displayName.trim();
      if (!nextName || nextName.length > 30) throw new AppError('INVALID_NAME', '이름은 1~30자로 입력해 주세요.');
      updates.displayName = nextName;
    }

    if (params.role !== undefined) {
      updates.role = params.role === 'admin' ? 'admin' : 'user';
    }

    if (typeof params.deleted === 'boolean') {
      updates.deleted = params.deleted;
    }

    const [updated] = await db
      .update(users)
      .set(updates)
      .where(eq(users.id, params.targetUserId))
      .returning();

    if (!updated) throw new AppError('USER_NOT_FOUND', '대상 회원을 찾을 수 없습니다.', 404);
    return serializeUser(updated);
  } catch (error) {
    wrapDbError('adminUpdateUserQuery failed', error);
  }
}

export async function setInviteCodeQuery(adminUser: typeof users.$inferSelect, inviteCode: string) {
  try {
    if (adminUser.role !== 'admin') throw new AppError('ADMIN_REQUIRED', '관리자 권한이 필요합니다.', 403);
    const clean = inviteCode.trim().slice(0, 60);
    const now = Date.now();
    await db
      .insert(appSettings)
      .values({ key: 'invite_code', value: clean, updatedAt: now })
      .onConflictDoUpdate({ target: appSettings.key, set: { value: clean, updatedAt: now } });
    return { inviteCode: clean };
  } catch (error) {
    wrapDbError('setInviteCodeQuery failed', error);
  }
}
