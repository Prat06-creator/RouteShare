const express = require('express');
const pool = require('../db');

const router = express.Router();

// ---------------------------------------------------------------------------
// Debug helper: list users
// ---------------------------------------------------------------------------
router.get('/debug/users', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT id, name, email
      FROM users
      ORDER BY id ASC;
    `);
    res.json(result.rows);
  } catch (error) {
    console.error('Get users error:', error);
    res.status(500).json({ error: 'Could not fetch users', details: error.message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/chat/inbox/:userId?filter=all|active|past
// Returns all real conversations for the authenticated user
// ---------------------------------------------------------------------------
router.get('/inbox/:userId', async (req, res) => {
  const numUserId = Number(req.params.userId);
  const filter = String(req.query.filter || 'all').toLowerCase();

  if (!Number.isInteger(numUserId) || numUserId <= 0) {
    return res.status(400).json({ error: 'Invalid userId.' });
  }

  try {
    const result = await pool.query(
      `SELECT
          c.id AS conversation_id,
          c.ride_type,
          c.is_group,
          c.title,
          c.ride_id,
          c.shared_ride_id,
          c.updated_at,
          cp.muted,
          cp.last_read_at,
          lm.id AS last_message_id,
          lm.message_type AS last_message_type,
          lm.content AS last_message_content,
          lm.created_at AS last_message_at,
          (SELECT COUNT(*)::int FROM messages m
           WHERE m.conversation_id = c.id
             AND m.sender_id IS DISTINCT FROM $1
             AND (cp.last_read_at IS NULL OR m.created_at > cp.last_read_at)) AS unread_count,
          COALESCE(sr.status, r.status, 'completed') AS ride_status,
          COALESCE(sr.pickup_label, r.pickup_label) AS pickup_label,
          COALESCE(sr.destination_label, r.destination_label) AS destination_label,
          COALESCE(sr.price, r.price) AS fare,
          COALESCE(sr.created_at, r.requested_at) AS ride_date,
          COALESCE(sr.driver_id, r.driver_id) AS driver_id,
          du.name AS driver_name,
          other_u.id AS other_user_id,
          other_u.name AS other_user_name,
          (SELECT COUNT(*)::int FROM conversation_participants p2
           WHERE p2.conversation_id = c.id AND p2.active = true) AS participant_count
       FROM conversations c
       JOIN conversation_participants cp
         ON cp.conversation_id = c.id AND cp.user_id = $1 AND cp.hidden_at IS NULL
       LEFT JOIN LATERAL (
         SELECT id, message_type, content, created_at
         FROM messages
         WHERE conversation_id = c.id
         ORDER BY created_at DESC, id DESC
         LIMIT 1
       ) lm ON true
       LEFT JOIN shared_rides sr ON sr.id = c.shared_ride_id
       LEFT JOIN rides r ON r.id = c.ride_id
       LEFT JOIN users du ON du.id = COALESCE(sr.driver_id, r.driver_id)
       LEFT JOIN LATERAL (
         SELECT u.id, u.name
         FROM conversation_participants op
         JOIN users u ON u.id = op.user_id
         WHERE op.conversation_id = c.id AND op.user_id <> $1
         LIMIT 1
       ) other_u ON true
       ORDER BY COALESCE(lm.created_at, c.updated_at) DESC`,
      [numUserId]
    );

    const activeStatuses = new Set([
      'active',
      'in_progress',
      'accepted',
      'driver_arrived',
      'requested',
      'pending_driver_approval',
      'boarding_verification_pending',
      'boarded',
    ]);

    const rows = result.rows.filter((row) => {
      const st = String(row.ride_status || '').toLowerCase();
      const isActive = activeStatuses.has(st);
      if (filter === 'active') return isActive;
      if (filter === 'past') return !isActive;
      return true;
    });

    res.json({ conversations: rows });
  } catch (err) {
    console.error('chat inbox error:', err);
    res.status(500).json({ error: 'Could not load conversations.' });
  }
});

// ---------------------------------------------------------------------------
// GET /api/chat/ride/:rideId
// Get or create a conversation for a legacy solo ride
// ---------------------------------------------------------------------------
router.get('/ride/:rideId', async (req, res) => {
  const rideId = Number(req.params.rideId);
  if (!Number.isInteger(rideId) || rideId <= 0) {
    return res.status(400).json({ error: 'Invalid rideId.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const rideResult = await client.query(
      `SELECT id, driver_id, rider_id, status FROM rides WHERE id = $1`,
      [rideId]
    );
    if (rideResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Ride not found.' });
    }
    const ride = rideResult.rows[0];

    let convRes = await client.query(
      `SELECT * FROM conversations WHERE ride_id = $1 AND ride_type = 'SOLO' LIMIT 1`,
      [rideId]
    );

    let conversation;
    if (convRes.rows.length === 0) {
      const inserted = await client.query(
        `INSERT INTO conversations (ride_type, ride_id, is_group, title, updated_at)
         VALUES ('SOLO', $1, false, $2, now())
         RETURNING *`,
        [rideId, `Ride #${rideId}`]
      );
      conversation = inserted.rows[0];
    } else {
      conversation = convRes.rows[0];
    }

    const participantIds = [ride.rider_id, ride.driver_id].filter(Boolean);
    for (const uid of participantIds) {
      await client.query(
        `INSERT INTO conversation_participants (conversation_id, user_id, role, active)
         VALUES ($1, $2, $3, true)
         ON CONFLICT (conversation_id, user_id)
         DO UPDATE SET active = true, left_at = NULL`,
        [conversation.id, Number(uid), uid === ride.driver_id ? 'driver' : 'rider']
      );
    }

    const participantsResult = await client.query(
      `SELECT cp.user_id, u.name, u.email, cp.role, cp.joined_at, cp.left_at, cp.active
       FROM conversation_participants cp
       JOIN users u ON u.id = cp.user_id
       WHERE cp.conversation_id = $1 AND cp.active = true
       ORDER BY cp.joined_at ASC`,
      [conversation.id]
    );

    await client.query('COMMIT');
    res.json({
      success: true,
      conversation,
      participants: participantsResult.rows,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Get/create ride chat error:', err);
    res.status(500).json({ error: 'Could not create or fetch ride chat.' });
  } finally {
    client.release();
  }
});

// ---------------------------------------------------------------------------
// GET /api/chat/:conversationId/messages
// Fetch all messages (including system activity cards via LEFT JOIN)
// ---------------------------------------------------------------------------
router.get('/:conversationId/messages', async (req, res) => {
  const convId = Number(req.params.conversationId);
  if (!Number.isInteger(convId) || convId <= 0) {
    return res.status(400).json({ error: 'Invalid conversationId.' });
  }

  try {
    const convCheck = await pool.query(
      `SELECT id, ride_type, ride_id, shared_ride_id, is_group, title, created_at, updated_at
       FROM conversations
       WHERE id = $1`,
      [convId]
    );

    if (convCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Conversation not found.' });
    }

    const result = await pool.query(
      `SELECT
         m.id,
         m.conversation_id,
         m.sender_id,
         COALESCE(u.name, 'RouteShare') AS sender_name,
         m.message_type,
         m.content,
         m.file_url,
         m.event_id,
         m.metadata,
         m.read_at,
         m.created_at
       FROM messages m
       LEFT JOIN users u ON u.id = m.sender_id
       WHERE m.conversation_id = $1
       ORDER BY m.created_at ASC, m.id ASC`,
      [convId]
    );

    res.json({
      success: true,
      conversation: convCheck.rows[0],
      messages: result.rows,
    });
  } catch (err) {
    console.error('Fetch messages error:', err);
    res.status(500).json({ error: 'Could not load messages.' });
  }
});

// ---------------------------------------------------------------------------
// POST /api/chat/:conversationId/messages
// Send a persistent message
// ---------------------------------------------------------------------------
router.post('/:conversationId/messages', async (req, res) => {
  const convId = Number(req.params.conversationId);
  const { senderId, messageType = 'text', content, fileUrl = null } = req.body;
  const senderIdNumber = Number(senderId);

  if (!Number.isInteger(convId) || convId <= 0) {
    return res.status(400).json({ error: 'Invalid conversationId.' });
  }
  if (!Number.isInteger(senderIdNumber) || senderIdNumber <= 0) {
    return res.status(400).json({ error: 'Invalid senderId.' });
  }

  const allowedTypes = ['text', 'image', 'location', 'file', 'audio'];
  if (!allowedTypes.includes(messageType)) {
    return res.status(400).json({ error: 'Invalid messageType.' });
  }

  const cleanContent = typeof content === 'string' ? content.trim() : null;
  if (messageType === 'text' && !cleanContent) {
    return res.status(400).json({ error: 'Text message cannot be empty.' });
  }
  if (messageType !== 'text' && !cleanContent && !fileUrl) {
    return res.status(400).json({ error: 'Message must contain content or fileUrl.' });
  }

  try {
    const convCheck = await pool.query(`SELECT id FROM conversations WHERE id = $1`, [convId]);
    if (convCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Conversation not found.' });
    }

    const result = await pool.query(
      `INSERT INTO messages (conversation_id, sender_id, message_type, content, file_url)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, conversation_id, sender_id, message_type, content, file_url, event_id, metadata, read_at, created_at`,
      [convId, senderIdNumber, messageType, cleanContent, fileUrl]
    );

    await pool.query(`UPDATE conversations SET updated_at = now() WHERE id = $1`, [convId]);

    const senderRes = await pool.query(`SELECT name FROM users WHERE id = $1`, [senderIdNumber]);

    res.status(201).json({
      success: true,
      message: {
        ...result.rows[0],
        sender_name: senderRes.rows[0]?.name || 'User',
      },
    });
  } catch (err) {
    console.error('Send message error:', err);
    res.status(500).json({ error: 'Could not send message.' });
  }
});

// ---------------------------------------------------------------------------
// POST /api/chat/:conversationId/read
// ---------------------------------------------------------------------------
router.post('/:conversationId/read', async (req, res) => {
  const convId = Number(req.params.conversationId);
  const numUserId = Number(req.body.userId);
  if (!Number.isInteger(convId) || !Number.isInteger(numUserId)) {
    return res.status(400).json({ error: 'Invalid conversationId or userId.' });
  }

  try {
    await pool.query(
      `UPDATE conversation_participants
       SET last_read_at = now()
       WHERE conversation_id = $1 AND user_id = $2`,
      [convId, numUserId]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('Mark read error:', err);
    res.status(500).json({ error: 'Could not mark conversation as read.' });
  }
});

// ---------------------------------------------------------------------------
// POST /api/chat/:conversationId/mute
// ---------------------------------------------------------------------------
router.post('/:conversationId/mute', async (req, res) => {
  const convId = Number(req.params.conversationId);
  const { userId, muted } = req.body;
  if (!Number.isInteger(convId) || !Number.isInteger(Number(userId))) {
    return res.status(400).json({ error: 'Invalid conversationId or userId.' });
  }

  try {
    await pool.query(
      `UPDATE conversation_participants
       SET muted = $1
       WHERE conversation_id = $2 AND user_id = $3`,
      [Boolean(muted), convId, Number(userId)]
    );
    res.json({ ok: true, muted: Boolean(muted) });
  } catch (err) {
    console.error('Mute error:', err);
    res.status(500).json({ error: 'Could not update mute status.' });
  }
});

// ---------------------------------------------------------------------------
// POST /api/chat/block
// ---------------------------------------------------------------------------
router.post('/block', async (req, res) => {
  const { blockerId, blockedId } = req.body;
  if (!Number.isInteger(Number(blockerId)) || !Number.isInteger(Number(blockedId))) {
    return res.status(400).json({ error: 'Invalid user IDs.' });
  }

  try {
    await pool.query(
      `INSERT INTO user_blocks (blocker_id, blocked_id)
       VALUES ($1, $2)
       ON CONFLICT (blocker_id, blocked_id) DO NOTHING`,
      [Number(blockerId), Number(blockedId)]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('Block user error:', err);
    res.status(500).json({ error: 'Could not block user.' });
  }
});

// ---------------------------------------------------------------------------
// POST /api/chat/report
// ---------------------------------------------------------------------------
router.post('/report', async (req, res) => {
  const { reporterId, reportedUserId, conversationId, reason } = req.body;
  if (!Number.isInteger(Number(reporterId)) || !Number.isInteger(Number(reportedUserId))) {
    return res.status(400).json({ error: 'Invalid user IDs.' });
  }

  try {
    await pool.query(
      `INSERT INTO user_reports (reporter_id, reported_user_id, conversation_id, reason)
       VALUES ($1, $2, $3, $4)`,
      [
        Number(reporterId),
        Number(reportedUserId),
        conversationId ? Number(conversationId) : null,
        String(reason || 'User report'),
      ]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('Report user error:', err);
    res.status(500).json({ error: 'Could not submit report.' });
  }
});

module.exports = router;