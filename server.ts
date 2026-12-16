import 'dotenv/config';
import express, { type Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { requireAuth, type AuthRequest } from './src/middleware/auth.ts';
import {
  AppError,
  addFriendQuery,
  adminUpdateUserQuery,
  createGroupQuery,
  deleteMessageQuery,
  editMessageQuery,
  getAdminOverviewQuery,
  getHistoryQuery,
  getOrCreateUser,
  getRoomMemberIds,
  getUserByLoginOrId,
  inviteToRoomQuery,
  leaveRoomQuery,
  listFriendsQuery,
  listRoomsForUser,
  markReadQuery,
  openDmQuery,
  registerPushTokenQuery,
  removeFriendQuery,
  renameRoomQuery,
  searchMessagesQuery,
  searchUsersQuery,
  sendMessageQuery,
  serializeUser,
  setFriendFlagQuery,
  setInviteCodeQuery,
  setRoomMemberFlagQuery,
  syncQuery,
  toggleReactionQuery,
  unregisterPushTokenQuery,
  updateUserProfile,
} from './src/db/queries.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.text({ type: 'text/plain', limit: '2mb' }));

/* ==================== Real-Time Server-Sent Events Hub (~10ms) ==================== */
const sseClientsByUser = new Map<number, Set<Response>>();

function addSseClient(userId: number, res: Response) {
  let set = sseClientsByUser.get(userId);
  if (!set) {
    set = new Set();
    sseClientsByUser.set(userId, set);
  }
  set.add(res);
}

function removeSseClient(userId: number, res: Response) {
  const set = sseClientsByUser.get(userId);
  if (!set) return;
  set.delete(res);
  if (set.size === 0) sseClientsByUser.delete(userId);
}

function pushEventToUsers(userIds: number[], event: Record<string, unknown>) {
  const frame = `data: ${JSON.stringify(event)}\n\n`;
  for (const uid of userIds) {
    const clients = sseClientsByUser.get(uid);
    if (!clients) continue;
    for (const res of clients) {
      try {
        res.write(frame);
      } catch {
        removeSseClient(uid, res);
      }
    }
  }
}

function broadcastEventToAll(event: Record<string, unknown>) {
  const frame = `data: ${JSON.stringify(event)}\n\n`;
  for (const [uid, clients] of sseClientsByUser.entries()) {
    for (const res of clients) {
      try {
        res.write(frame);
      } catch {
        removeSseClient(uid, res);
      }
    }
  }
}

/* ==================== Health & Public Ping ==================== */
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, status: 'online', serverTime: Date.now() });
});

/* ==================== Authenticated SSE Stream ==================== */
app.get('/api/stream', requireAuth, async (req: AuthRequest, res) => {
  try {
    const uid = req.user!.uid;
    const email = req.user!.email ?? '';
    const name = typeof req.user!.name === 'string' ? req.user!.name : undefined;
    const user = await getOrCreateUser(uid, email, name);

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    addSseClient(user.id, res);
    res.write(`data: ${JSON.stringify({ type: 'connected', userId: String(user.id), at: Date.now() })}\n\n`);

    const hb = setInterval(() => {
      try {
        res.write(`: hb\n\n`);
      } catch {
        clearInterval(hb);
        removeSseClient(user.id, res);
      }
    }, 25000);

    req.on('close', () => {
      clearInterval(hb);
      removeSseClient(user.id, res);
    });
  } catch (error) {
    console.error('SSE stream error:', error);
    if (!res.headersSent) {
      res.status(500).json({ ok: false, error: { code: 'STREAM_ERROR', message: '실시간 스트림 연결에 실패했습니다.' } });
    }
  }
});

/* ==================== Unified High-Speed Echo API ==================== */
app.post('/api/echo', async (req: AuthRequest, res, next) => {
  let body: Record<string, unknown> = {};
  if (typeof req.body === 'string') {
    try {
      body = JSON.parse(req.body || '{}');
    } catch {
      res.status(400).json({ ok: false, error: { code: 'INVALID_JSON', message: 'JSON 형식이 올바르지 않습니다.' } });
      return;
    }
  } else if (req.body && typeof req.body === 'object') {
    body = req.body as Record<string, unknown>;
  }

  req.body = body;
  const action = String(body.action || '').trim();
  if (action === 'ping') {
    res.json({
      ok: true,
      data: {
        status: 'ok',
        version: '3.0',
        adminSupported: true,
        pushDelaySupported: true,
        configured: true,
        pushConfigured: true,
        serverTime: Date.now(),
      },
    });
    return;
  }

  return requireAuth(req, res, next);
}, async (req: AuthRequest, res) => {
  const p = (req.body || {}) as Record<string, unknown>;
  const action = String(p.action || '').trim();

  try {
    const uid = req.user!.uid;
    const email = req.user!.email ?? '';
    const name = typeof req.user!.name === 'string' ? req.user!.name : undefined;
    const me = await getOrCreateUser(uid, email, name);

    switch (action) {
      case 'me': {
        res.json({ ok: true, data: { user: serializeUser(me) } });
        return;
      }
      case 'updateProfile': {
        const user = await updateUserProfile(me.id, {
          displayName: p.displayName !== undefined ? String(p.displayName) : undefined,
          statusMessage: p.statusMessage !== undefined ? String(p.statusMessage) : undefined,
          avatarFileId: p.avatarFileId !== undefined ? String(p.avatarFileId) : undefined,
        });
        res.json({ ok: true, data: { user } });
        return;
      }
      case 'searchUser': {
        const users = await searchUsersQuery(String(p.query || p.loginId || ''));
        res.json({ ok: true, data: { users } });
        return;
      }
      case 'getUser': {
        const u = await getUserByLoginOrId(String(p.userId || p.loginId || ''));
        res.json({ ok: true, data: { user: u ? serializeUser(u) : null } });
        return;
      }
      case 'listFriends': {
        const list = await listFriendsQuery(me.id);
        res.json({ ok: true, data: { friends: list } });
        return;
      }
      case 'addFriend': {
        const added = await addFriendQuery(me.id, String(p.loginId || p.userId || ''));
        res.json({ ok: true, data: { friend: added } });
        return;
      }
      case 'removeFriend': {
        const data = await removeFriendQuery(me.id, Number(p.friendId || p.targetUserId));
        res.json({ ok: true, data });
        return;
      }
      case 'setFavorite': {
        const data = await setFriendFlagQuery(me.id, Number(p.friendId || p.targetUserId), {
          favorite: Boolean(p.favorite),
        });
        res.json({ ok: true, data });
        return;
      }
      case 'blockUser': {
        const data = await setFriendFlagQuery(me.id, Number(p.friendId || p.targetUserId), {
          blocked: Boolean(p.blocked),
        });
        res.json({ ok: true, data });
        return;
      }
      case 'listRooms': {
        const rooms = await listRoomsForUser(me.id);
        res.json({ ok: true, data: { rooms, userVer: Date.now() } });
        return;
      }
      case 'openDm': {
        const targetId = Number(p.targetUserId);
        const data = await openDmQuery(me.id, targetId);
        pushEventToUsers([targetId], { type: 'rooms_changed', roomId: data.roomId, at: Date.now() });
        res.json({ ok: true, data });
        return;
      }
      case 'createGroup': {
        const memberIds = Array.isArray(p.memberIds) ? p.memberIds.map((x) => Number(x)) : [];
        const data = await createGroupQuery(me.id, String(p.title || ''), memberIds);
        pushEventToUsers(data.memberIds, { type: 'rooms_changed', roomId: data.roomId, at: Date.now() });
        res.json({ ok: true, data: { roomId: data.roomId } });
        return;
      }
      case 'invite': {
        const roomId = Number(p.roomId);
        const targetIds = Array.isArray(p.userIds) ? p.userIds.map((x) => Number(x)) : [Number(p.targetUserId)];
        const data = await inviteToRoomQuery(me.id, roomId, targetIds);
        pushEventToUsers(targetIds, { type: 'rooms_changed', roomId: String(roomId), at: Date.now() });
        res.json({ ok: true, data });
        return;
      }
      case 'leaveRoom': {
        const data = await leaveRoomQuery(me.id, Number(p.roomId));
        res.json({ ok: true, data });
        return;
      }
      case 'renameRoom': {
        const roomId = Number(p.roomId);
        const data = await renameRoomQuery(me.id, roomId, String(p.title || ''));
        const members = await getRoomMemberIds(roomId);
        pushEventToUsers(members, { type: 'rooms_changed', roomId: String(roomId), at: Date.now() });
        res.json({ ok: true, data });
        return;
      }
      case 'setMute': {
        const data = await setRoomMemberFlagQuery(me.id, Number(p.roomId), { muted: Boolean(p.muted) });
        res.json({ ok: true, data });
        return;
      }
      case 'setPin': {
        const data = await setRoomMemberFlagQuery(me.id, Number(p.roomId), { pinned: Boolean(p.pinned) });
        res.json({ ok: true, data });
        return;
      }
      case 'send': {
        const roomId = Number(p.roomId);
        const data = await sendMessageQuery(me.id, {
          roomId,
          type: p.type ? String(p.type) : 'text',
          text: p.text ? String(p.text) : '',
          clientMsgId: p.clientMsgId ? String(p.clientMsgId) : '',
          replyToSeq: p.replyToSeq ? Number(p.replyToSeq) : null,
          fileMeta: p.fileMeta && typeof p.fileMeta === 'object' ? (p.fileMeta as Record<string, unknown>) : null,
        });
        const memberIds = await getRoomMemberIds(roomId);
        pushEventToUsers(memberIds, {
          type: 'message',
          roomId: String(roomId),
          message: data.message,
          at: Date.now(),
        });
        res.json({ ok: true, data });
        return;
      }
      case 'history': {
        const data = await getHistoryQuery(me.id, Number(p.roomId), {
          beforeSeq: p.beforeSeq ? Number(p.beforeSeq) : undefined,
          limit: p.limit ? Number(p.limit) : 50,
        });
        res.json({ ok: true, data });
        return;
      }
      case 'editMessage': {
        const roomId = Number(p.roomId);
        const data = await editMessageQuery(me.id, roomId, Number(p.seq), String(p.text || ''));
        const memberIds = await getRoomMemberIds(roomId);
        pushEventToUsers(memberIds, { type: 'message_updated', roomId: String(roomId), message: data.message, at: Date.now() });
        res.json({ ok: true, data });
        return;
      }
      case 'deleteMessage': {
        const roomId = Number(p.roomId);
        const data = await deleteMessageQuery(me.id, roomId, Number(p.seq));
        const memberIds = await getRoomMemberIds(roomId);
        pushEventToUsers(memberIds, { type: 'message_updated', roomId: String(roomId), message: data.message, at: Date.now() });
        res.json({ ok: true, data });
        return;
      }
      case 'react': {
        const roomId = Number(p.roomId);
        const data = await toggleReactionQuery(me.id, roomId, Number(p.seq), String(p.emoji || ''));
        const memberIds = await getRoomMemberIds(roomId);
        pushEventToUsers(memberIds, { type: 'message_updated', roomId: String(roomId), message: data.message, at: Date.now() });
        res.json({ ok: true, data });
        return;
      }
      case 'searchMessages': {
        const list = await searchMessagesQuery(me.id, Number(p.roomId), String(p.query || ''));
        res.json({ ok: true, data: { messages: list } });
        return;
      }
      case 'markRead': {
        const roomId = Number(p.roomId);
        const seq = Number(p.seq || 0);
        const data = await markReadQuery(me.id, roomId, seq);
        const memberIds = await getRoomMemberIds(roomId);
        pushEventToUsers(memberIds, {
          type: 'read',
          roomId: String(roomId),
          userId: String(me.id),
          seq,
          at: Date.now(),
        });
        res.json({ ok: true, data });
        return;
      }
      case 'typing': {
        const roomId = Number(p.roomId);
        const memberIds = await getRoomMemberIds(roomId);
        pushEventToUsers(
          memberIds.filter((id) => id !== me.id),
          {
            type: 'typing',
            roomId: String(roomId),
            userId: String(me.id),
            displayName: me.displayName,
            isTyping: Boolean(p.isTyping),
            at: Date.now(),
          },
        );
        res.json({ ok: true, data: { ok: true } });
        return;
      }
      case 'sync': {
        const openRoomId = p.openRoomId ? Number(p.openRoomId) : null;
        const lastSeq = Number(p.lastSeq || 0);
        const data = await syncQuery(me.id, { openRoomId, lastSeq });
        res.json({ ok: true, data });
        return;
      }
      case 'storageInfo': {
        res.json({ ok: true, data: { usedBytes: 0, limitBytes: 15 * 1024 * 1024 * 1024 } });
        return;
      }
      case 'registerPushToken': {
        const data = await registerPushTokenQuery(
          me.id,
          String(p.fcmToken || ''),
          String(p.platform || 'web'),
          String(p.userAgent || ''),
        );
        res.json({ ok: true, data });
        return;
      }
      case 'unregisterPushToken': {
        const data = await unregisterPushTokenQuery(me.id, p.fcmToken ? String(p.fcmToken) : undefined);
        res.json({ ok: true, data });
        return;
      }
      case 'testPush': {
        pushEventToUsers([me.id], {
          type: 'broadcast',
          title: 'Echo 테스트 알림',
          body: '실시간 알림이 정상적으로 도착했습니다!',
          at: Date.now(),
        });
        res.json({ ok: true, data: { sent: 1, total: 1 } });
        return;
      }
      case 'logout':
      case 'logoutAll': {
        res.json({ ok: true, data: { loggedOut: true } });
        return;
      }
      case 'adminOverview': {
        const data = await getAdminOverviewQuery(me);
        res.json({ ok: true, data });
        return;
      }
      case 'adminUpdateUser': {
        const updated = await adminUpdateUserQuery(me, {
          targetUserId: Number(p.targetUserId),
          loginId: p.loginId !== undefined ? String(p.loginId) : undefined,
          displayName: p.displayName !== undefined ? String(p.displayName) : undefined,
          role: p.role !== undefined ? String(p.role) : undefined,
          deleted: typeof p.deleted === 'boolean' ? p.deleted : undefined,
        });
        pushEventToUsers([Number(p.targetUserId)], {
          type: 'account_updated',
          user: updated,
          at: Date.now(),
        });
        res.json({ ok: true, data: { user: updated } });
        return;
      }
      case 'adminSetInviteCode': {
        const data = await setInviteCodeQuery(me, String(p.inviteCode || ''));
        res.json({ ok: true, data });
        return;
      }
      case 'adminBroadcastPush': {
        if (me.role !== 'admin') throw new AppError('ADMIN_REQUIRED', '관리자 권한이 필요합니다.', 403);
        const title = String(p.title || 'Echo 공지사항').trim().slice(0, 60);
        const body = String(p.body || '').trim().slice(0, 240);
        if (!body) throw new AppError('INVALID_INPUT', '공지 내용을 입력해 주세요.');
        broadcastEventToAll({ type: 'broadcast', title, body, at: Date.now() });
        res.json({ ok: true, data: { sent: sseClientsByUser.size, total: sseClientsByUser.size } });
        return;
      }
      default: {
        res.status(400).json({ ok: false, error: { code: 'UNKNOWN_ACTION', message: `알 수 없는 요청입니다: ${action}` } });
        return;
      }
    }
  } catch (error: unknown) {
    if (error instanceof AppError) {
      res.status(error.status).json({ ok: false, error: { code: error.code, message: error.message } });
      return;
    }
    console.error(`API action "${action}" failed:`, error);
    const message = error instanceof Error ? error.message : '요청 처리 중 오류가 발생했습니다.';
    res.status(500).json({ ok: false, error: { code: 'SERVER_ERROR', message } });
  }
});

async function startServer() {
  const isProd = process.env['NODE_ENV'] === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = Number(process.env['PORT'] || 3000);
  app.listen(port, '0.0.0.0', () => {
    console.log(`Echo server running on http://0.0.0.0:${port}`);
  });
}

startServer();
