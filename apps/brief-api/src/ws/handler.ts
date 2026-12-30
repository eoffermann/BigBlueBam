import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from '@fastify/websocket';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import Redis from 'ioredis';
import { WS_CLOSE, WS_EARLY_FRAME_LIMIT } from '@bigbluebam/shared';
import { socketPermitted } from '@bigbluebam/permissions';
import { resolveSocketIdentity, startSocketRecheck } from '../lib/socket-identity.js';
import { resolverConfig } from '../plugins/permissions.js';
import { env } from '../env.js';
import {
  loadYjsState,
  debounceYjsUpdate,
  flushAllPendingYjsWrites,
} from '../services/yjs-persistence.service.js';
import { checkDocumentAccessForWs } from './auth.js';
import { nanoid } from 'nanoid';

// ---------------------------------------------------------------------------
// Yjs WebSocket collaboration handler for Brief
//
// Each document is a "room". Clients connect to /ws/<docId> — the shape the
// stock y-websocket provider dials (room name appended to the PATH) — or the
// original /ws?doc=<docId> query form, and exchange Yjs sync + awareness
// messages using y-protocols. Redis PubSub fans out updates across multiple
// brief-api instances.
//
// Message types (first byte):
//   0 = sync protocol
//   1 = awareness protocol
//   2 = auth (server -> client only)
// ---------------------------------------------------------------------------

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
const MSG_AUTH = 2;

// y-protocols/auth message-type-2 payload: 0 = permission-denied. We never
// send an "OK" frame (see the connect handler) — success is the absence of a
// denial. AUTH_DENIED below is the legacy status byte kept for the denial path.
const AUTH_DENIED = 1;

interface ConnectedClient {
  ws: WebSocket;
  userId: string;
  orgId: string;
  docId: string;
  displayName: string;
  canEdit: boolean;
  /** Yjs awareness clientIDs this socket announced — removed on disconnect
   *  so other participants drop the cursor immediately instead of waiting
   *  out the awareness timeout. */
  controlledAwarenessIds: Set<number>;
}

interface DocumentRoom {
  doc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  clients: Set<ConnectedClient>;
  /** Last user to edit, for persistence attribution */
  lastUserId: string | null;
  lastOrgId: string | null;
}

const rooms = new Map<string, DocumentRoom>();
const instanceId = nanoid(12);

let subscriber: Redis | null = null;
let persistenceTimer: ReturnType<typeof setInterval> | null = null;

function getOrCreateRoom(docId: string): DocumentRoom {
  let room = rooms.get(docId);
  if (room) return room;

  const doc = new Y.Doc();
  const awareness = new awarenessProtocol.Awareness(doc);

  room = {
    doc,
    awareness,
    clients: new Set(),
    lastUserId: null,
    lastOrgId: null,
  };

  // When awareness changes, broadcast to all clients in room. The origin
  // (set by applyAwarenessUpdate) tells us which socket announced which
  // awareness clientIDs so the close handler can retract exactly those.
  awareness.on(
    'update',
    (
      { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
      origin: unknown,
    ) => {
      if (origin && typeof origin === 'object' && 'controlledAwarenessIds' in origin) {
        const ids = (origin as ConnectedClient).controlledAwarenessIds;
        for (const id of added.concat(updated)) ids.add(id);
        for (const id of removed) ids.delete(id);
      }
      const changedClients = added.concat(updated, removed);
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MSG_AWARENESS);
      encoding.writeVarUint8Array(
        encoder,
        awarenessProtocol.encodeAwarenessUpdate(awareness, changedClients),
      );
      const message = encoding.toUint8Array(encoder);
      broadcastToRoom(docId, message);
    },
  );

  rooms.set(docId, room);
  return room;
}

function broadcastToRoom(
  docId: string,
  message: Uint8Array,
  excludeWs?: WebSocket,
) {
  const room = rooms.get(docId);
  if (!room) return;
  const buf = Buffer.from(message);
  for (const client of room.clients) {
    if (client.ws !== excludeWs && client.ws.readyState === 1) {
      client.ws.send(buf);
    }
  }
}

function cleanupRoom(docId: string) {
  const room = rooms.get(docId);
  if (!room) return;
  if (room.clients.size > 0) return;

  // Flush Yjs state to DB before dropping the room
  if (room.lastOrgId && room.lastUserId) {
    const state = Y.encodeStateAsUpdate(room.doc);
    debounceYjsUpdate(docId, Buffer.from(state), room.lastOrgId, room.lastUserId, true);
  }

  room.awareness.destroy();
  room.doc.destroy();
  rooms.delete(docId);
}

async function loadDocIntoRoom(room: DocumentRoom, docId: string, orgId: string): Promise<void> {
  const persisted = await loadYjsState(docId, orgId);
  if (persisted?.state) {
    Y.applyUpdate(room.doc, persisted.state);
  }
}

function sendSyncStep1(client: ConnectedClient, room: DocumentRoom) {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MSG_SYNC);
  syncProtocol.writeSyncStep1(encoder, room.doc);
  client.ws.send(Buffer.from(encoding.toUint8Array(encoder)));
}

function sendAuthMessage(ws: WebSocket, status: number) {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MSG_AUTH);
  encoding.writeVarUint(encoder, status);
  ws.send(Buffer.from(encoding.toUint8Array(encoder)));
}

export default async function websocketHandler(fastify: FastifyInstance) {
  // Redis subscriber for cross-instance sync
  subscriber = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: 3,
    lazyConnect: true,
  });
  await subscriber.connect();
  await subscriber.subscribe('brief:yjs');

  subscriber.on('message', (_channel: string, raw: string) => {
    try {
      const parsed = JSON.parse(raw);
      if (parsed._instanceId === instanceId) return;

      const { docId, update, type } = parsed;
      const room = rooms.get(docId);
      if (!room) return;

      if (type === 'sync') {
        const updateBuf = Buffer.from(update, 'base64');
        Y.applyUpdate(room.doc, updateBuf);
        // Broadcast to local clients
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, MSG_SYNC);
        syncProtocol.writeUpdate(encoder, updateBuf);
        broadcastToRoom(docId, encoding.toUint8Array(encoder));
      } else if (type === 'awareness') {
        const updateBuf = Buffer.from(update, 'base64');
        awarenessProtocol.applyAwarenessUpdate(room.awareness, updateBuf, null);
      }
    } catch {
      fastify.log.error('Failed to parse brief:yjs PubSub message');
    }
  });

  // Periodic persistence: flush dirty rooms every 30 seconds
  persistenceTimer = setInterval(() => {
    for (const [docId, room] of rooms) {
      if (room.lastOrgId && room.lastUserId) {
        const state = Y.encodeStateAsUpdate(room.doc);
        debounceYjsUpdate(docId, Buffer.from(state), room.lastOrgId, room.lastUserId);
      }
    }
  }, 30_000);

  fastify.addHook('onClose', async () => {
    if (persistenceTimer) {
      clearInterval(persistenceTimer);
      persistenceTimer = null;
    }
    // Flush all pending writes
    await flushAllPendingYjsWrites();
    // Clean up all rooms
    for (const [docId] of rooms) {
      cleanupRoom(docId);
    }
    if (subscriber) {
      await subscriber.quit();
      subscriber = null;
    }
  });

  const connectionHandler = async (socket: WebSocket, request: FastifyRequest) => {
    // Frames can arrive while the async auth/load below runs (the y-websocket
    // client sends its sync-step-1 on open). Hold them (bounded) and handle
    // them in order once the room is joined.
    const early: (Buffer | string)[] = [];
    let onFrame: ((raw: Buffer | string) => Promise<void>) | null = null;
    socket.on('message', (raw: Buffer | string) => {
      if (onFrame) {
        void onFrame(raw);
      } else if (early.length < WS_EARLY_FRAME_LIMIT) {
        early.push(raw);
      } else {
        // More frames than a client sends before it is ready: refuse the
        // socket rather than drop them silently.
        early.length = 0;
        socket.close(WS_CLOSE.RATE_LIMITED, 'Rate limit exceeded');
      }
    });
    // Set once the identity is known (startSocketRecheck); stopped on close.
    let stopRecheck: () => void = () => {};
    socket.on('close', () => stopRecheck());
    socket.on('error', () => stopRecheck());

    // Cookie session or device (bbs_) token, with the REST org order:
    // X-Org-Id, then the session's active org (switch-org), then the default.
    const identity = await resolveSocketIdentity(request);
    if (!identity.ok) {
      sendAuthMessage(socket, AUTH_DENIED);
      socket.close(identity.code, identity.reason);
      return;
    }
    // The client may have gone while auth ran; its close event has fired.
    if (socket.readyState !== socket.OPEN) return;
    const { userId, orgId, displayName } = identity;

    // Same gate as GET /documents/:id: an org viewer or higher in every
    // enforcement mode (requireOrgRole('viewer')), and the document read
    // permission (requireCan('brief.document.get')). Refused: 4003.
    const permitted = await socketPermitted(
      socket,
      resolverConfig(),
      {
        user_id: userId,
        org_id: orgId,
        permission_id: 'brief.document.get',
        route_path: '/ws',
        source: 'brief-api',
        min_role: 'viewer',
        role: identity.role,
        is_superuser: identity.isSuperuser,
      },
      () => sendAuthMessage(socket, AUTH_DENIED),
    );
    if (!permitted || socket.readyState !== socket.OPEN) return;

    // A device-token socket re-validates its session, membership and role
    // every DEVICE_SOCKET_RECHECK_MS (lib/socket-identity.ts).
    stopRecheck = startSocketRecheck(socket, request, identity, fastify.log);

    // Document id: y-websocket appends the room name to the PATH
    // (/ws/<docId>) — that is what the Brief client actually dials. The
    // ?doc= query form is the original contract, kept for back-compat.
    const params = request.params as { docId?: string };
    const url = new URL(request.url, `http://${request.hostname}`);
    const docId = params.docId ?? url.searchParams.get('doc');
    if (!docId) {
      sendAuthMessage(socket, AUTH_DENIED);
      socket.close(4002, 'Missing doc parameter');
      return;
    }

    // Check document access. identity.role is the user's role in orgId (the
    // org-scope permission-group membership, as in the auth plugin).
    const access = await checkDocumentAccessForWs(
      docId,
      userId,
      orgId,
      identity.role,
      identity.isSuperuser,
    );

    if (!access.hasAccess) {
      sendAuthMessage(socket, AUTH_DENIED);
      socket.close(4003, 'No access to this document');
      return;
    }

    // Auth OK — deliberately send NOTHING. The y-websocket client has no
    // "auth OK" message type: in y-protocols/auth, message-type-2 means
    // permission-DENIED, and the standard client treats the *absence* of such
    // a frame as success. Sending [MSG_AUTH, 0] here was decoded by the client
    // as "permission denied, now read the reason string" — but there was no
    // reason, so lib0's decoder threw "Unexpected end of array" uncaught in
    // onmessage on every single connect/reconnect, flooding window.onerror
    // telemetry. The sync-step-1 sent just below is what actually confirms the
    // connection. (Denials still work: they socket.close() with a 40xx code.)

    const client: ConnectedClient = {
      ws: socket,
      userId,
      orgId,
      docId,
      displayName,
      canEdit: access.canEdit,
      controlledAwarenessIds: new Set(),
    };

    const room = getOrCreateRoom(docId);

    // Load persisted state if this is the first client
    if (room.clients.size === 0) {
      await loadDocIntoRoom(room, docId, orgId);
    }

    // The client may have gone during the access check or the load. Its
    // close event has already fired, so it must not join the room (it would
    // stay there for good and keep the room from being cleaned up).
    if (socket.readyState !== socket.OPEN) {
      if (room.clients.size === 0) setTimeout(() => cleanupRoom(docId), 5_000);
      return;
    }

    room.clients.add(client);
    room.lastOrgId = orgId;

    // Send sync step 1 to kick off the Yjs sync handshake
    sendSyncStep1(client, room);

    // Send current awareness states
    const awarenessStates = awarenessProtocol.encodeAwarenessUpdate(
      room.awareness,
      Array.from(room.awareness.getStates().keys()),
    );
    const awarenessEncoder = encoding.createEncoder();
    encoding.writeVarUint(awarenessEncoder, MSG_AWARENESS);
    encoding.writeVarUint8Array(awarenessEncoder, awarenessStates);
    socket.send(Buffer.from(encoding.toUint8Array(awarenessEncoder)));

    const handleFrame = async (raw: Buffer | string) => {
      try {
        const data = raw instanceof Buffer ? new Uint8Array(raw) : new Uint8Array(Buffer.from(raw));
        const decoder = decoding.createDecoder(data);
        const messageType = decoding.readVarUint(decoder);

        switch (messageType) {
          case MSG_SYNC: {
            // Read-only clients (viewers, no edit grant) may request state
            // (sync step 1) but never mutate the shared doc — drop their
            // step-2/update frames before they apply.
            const syncStart = decoder.pos;
            const syncSubType = decoding.readVarUint(decoder);
            if (!client.canEdit && syncSubType !== syncProtocol.messageYjsSyncStep1) {
              break;
            }
            decoder.pos = syncStart;
            const encoder = encoding.createEncoder();
            encoding.writeVarUint(encoder, MSG_SYNC);
            const syncMessageType = syncProtocol.readSyncMessage(
              decoder,
              encoder,
              room.doc,
              null,
            );

            // If there's something to reply (sync step 2), send it back
            if (encoding.length(encoder) > 1) {
              socket.send(Buffer.from(encoding.toUint8Array(encoder)));
            }

            // If the message was an update (step 2 or update), broadcast + publish
            if (syncMessageType === syncProtocol.messageYjsSyncStep2 ||
                syncMessageType === syncProtocol.messageYjsUpdate) {
              // Re-encode as update message for other clients
              const updateEncoder = encoding.createEncoder();
              encoding.writeVarUint(updateEncoder, MSG_SYNC);
              syncProtocol.writeUpdate(updateEncoder, Y.encodeStateAsUpdate(room.doc));
              const updateMsg = encoding.toUint8Array(updateEncoder);
              broadcastToRoom(docId, updateMsg, socket);

              // Track last editor for persistence attribution
              room.lastUserId = client.userId;
              room.lastOrgId = client.orgId;

              // Publish to Redis for cross-instance sync
              const stateUpdate = Y.encodeStateAsUpdate(room.doc);
              try {
                await fastify.redis.publish(
                  'brief:yjs',
                  JSON.stringify({
                    _instanceId: instanceId,
                    docId,
                    type: 'sync',
                    update: Buffer.from(stateUpdate).toString('base64'),
                  }),
                );
              } catch {
                fastify.log.warn('Failed to publish brief:yjs sync event');
              }
            }
            break;
          }

          case MSG_AWARENESS: {
            const update = decoding.readVarUint8Array(decoder);
            awarenessProtocol.applyAwarenessUpdate(room.awareness, update, client);

            // Broadcast awareness to other local clients
            const encoder = encoding.createEncoder();
            encoding.writeVarUint(encoder, MSG_AWARENESS);
            encoding.writeVarUint8Array(encoder, update);
            broadcastToRoom(docId, encoding.toUint8Array(encoder), socket);

            // Publish to Redis
            try {
              await fastify.redis.publish(
                'brief:yjs',
                JSON.stringify({
                  _instanceId: instanceId,
                  docId,
                  type: 'awareness',
                  update: Buffer.from(update).toString('base64'),
                }),
              );
            } catch {
              fastify.log.warn('Failed to publish brief:yjs awareness event');
            }
            break;
          }

          default:
            break;
        }
      } catch (err) {
        fastify.log.warn({ err }, 'Invalid Brief WebSocket message');
      }
    };

    socket.on('close', () => {
      room.clients.delete(client);
      // Retract THIS client's awareness entries (their cursor). The room
      // listener broadcasts the removal locally; mirror it to Redis so
      // viewers on other instances drop the ghost cursor immediately too.
      const controlled = Array.from(client.controlledAwarenessIds);
      if (controlled.length > 0) {
        awarenessProtocol.removeAwarenessStates(room.awareness, controlled, null);
        const removal = awarenessProtocol.encodeAwarenessUpdate(room.awareness, controlled);
        fastify.redis
          .publish(
            'brief:yjs',
            JSON.stringify({
              _instanceId: instanceId,
              docId,
              type: 'awareness',
              update: Buffer.from(removal).toString('base64'),
            }),
          )
          .catch(() => {
            /* best effort — awareness timeout is the fallback */
          });
      }

      // Clean up empty rooms after a short delay
      if (room.clients.size === 0) {
        setTimeout(() => cleanupRoom(docId), 5_000);
      }
    });

    socket.on('error', () => {
      room.clients.delete(client);
      if (room.clients.size === 0) {
        setTimeout(() => cleanupRoom(docId), 5_000);
      }
    });

    // Frames that arrived during auth/load, in order. Frames arriving
    // meanwhile keep queuing until the queue is drained; only then go live.
    while (early.length > 0) {
      const raw = early.shift();
      if (raw !== undefined) await handleFrame(raw);
    }
    onFrame = handleFrame;
  };

  // Both URL shapes hit the same handler: /ws/<docId> is what the stock
  // y-websocket provider sends (room appended to the path); /ws?doc= is
  // the original contract this server shipped with.
  fastify.get('/ws', { websocket: true }, connectionHandler);
  fastify.get('/ws/:docId', { websocket: true }, connectionHandler);
}
