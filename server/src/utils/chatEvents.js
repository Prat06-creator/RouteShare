// server/src/utils/chatEvents.js
const pool = require('../db');

/**
 * Ensures a conversation exists for a shared ride (group chat) or solo ride.
 */
async function ensureRideConversation({ rideType, rideId, title = null, participantIds = [] }) {
  const isShared = rideType === 'SHARED';
  const col = isShared ? 'shared_ride_id' : 'ride_id';

  let convRes = await pool.query(
    `SELECT * FROM conversations WHERE ${col} = $1 AND ride_type = $2 LIMIT 1`,
    [Number(rideId), isShared ? 'SHARED' : 'SOLO']
  );

  let conversation = convRes.rows[0];
  if (!conversation) {
    const inserted = await pool.query(
      `INSERT INTO conversations (${col}, ride_type, is_group, title, updated_at)
       VALUES ($1, $2, $3, $4, now())
       RETURNING *`,
      [Number(rideId), isShared ? 'SHARED' : 'SOLO', isShared, title]
    );
    conversation = inserted.rows[0];
  }

  for (const uid of participantIds) {
    if (!uid) continue;
    await pool.query(
      `INSERT INTO conversation_participants (conversation_id, user_id, active)
       VALUES ($1, $2, true)
       ON CONFLICT (conversation_id, user_id)
       DO UPDATE SET active = true, left_at = NULL`,
      [conversation.id, Number(uid)]
    );
  }

  return conversation;
}

/**
 * Inserts an idempotent system activity card into a conversation and broadcasts it.
 */
async function emitRideActivityMessage(io, {
  rideType,
  rideId,
  eventId,
  label,
  metadata = {},
  participantIds = [],
}) {
  if (!eventId || !label) return null;

  const conversation = await ensureRideConversation({
    rideType,
    rideId,
    title: rideType === 'SHARED' ? `Shared Ride #${rideId}` : `Ride #${rideId}`,
    participantIds,
  });

  const inserted = await pool.query(
    `INSERT INTO messages (conversation_id, sender_id, message_type, content, event_id, metadata)
     VALUES ($1, NULL, 'system', $2, $3, $4::jsonb)
     ON CONFLICT (conversation_id, event_id) WHERE event_id IS NOT NULL
     DO NOTHING
     RETURNING *`,
    [conversation.id, label, String(eventId), JSON.stringify(metadata)]
  );

  if (inserted.rowCount === 0) {
    return null; // Already emitted — idempotent no-op
  }

  const msg = inserted.rows[0];
  await pool.query(`UPDATE conversations SET updated_at = now() WHERE id = $1`, [conversation.id]);

  if (io) {
    const members = await pool.query(
      `SELECT user_id FROM conversation_participants WHERE conversation_id = $1 AND active = true`,
      [conversation.id]
    );
    const payload = {
      conversationId: String(conversation.id),
      message: {
        ...msg,
        sender_name: 'RouteShare',
      },
    };
    members.rows.forEach(({ user_id }) => {
      io.to(`user_${user_id}`).emit('chat_message_received', payload);
      io.to(`rider_${user_id}`).emit('chat_message_received', payload);
    });
  }

  return msg;
}

module.exports = { ensureRideConversation, emitRideActivityMessage };