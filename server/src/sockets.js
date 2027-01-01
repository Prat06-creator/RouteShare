const pool = require('./db');

// In-memory map: userId -> socketId
const onlineDrivers = new Map();

// Ephemeral in-memory map for legacy solo-ride join requests
const joinRequests = new Map();
const { emitRideActivityMessage } = require('./utils/chatEvents');
async function getActiveRiderIds(rideId) {
  const { rows } = await pool.query(
    `SELECT user_id FROM ride_participants
     WHERE ride_id = $1 AND role = 'rider' AND status = 'active'`,
    [rideId]
  );
  return rows.map((r) => String(r.user_id));
}

async function getRideForJoinRequest(rideId) {
  const { rows } = await pool.query(
    `SELECT r.id, r.driver_id, r.price, r.ride_code,
            dp.vehicle_model, dp.vehicle_number, dp.seats AS car_seats
     FROM rides r
     JOIN driver_profiles dp ON dp.user_id = r.driver_id
     WHERE r.id = $1
       AND r.status IN ('accepted', 'driver_arrived', 'in_progress')`,
    [rideId]
  );
  return rows[0] || null;
}

function initSockets(io) {
  async function notifyRideRiders(rideId, fallbackRiderId, event, payload) {
    let riderIds = [];
    try {
      riderIds = await getActiveRiderIds(rideId);
    } catch (err) {
      console.error(`notifyRideRiders: failed to load participants for ride ${rideId}`, err);
    }
    const targets = riderIds.length > 0 ? riderIds : [String(fallbackRiderId)].filter(Boolean);
    targets.forEach((id) => io.to(`rider_${id}`).emit(event, payload));
  }

  // Sweep stale 'requested' solo rides every 2 minutes
  setInterval(async () => {
    try {
      await pool.query(
        `UPDATE rides SET status = 'expired', cancelled_at = now()
         WHERE status = 'requested' AND requested_at < now() - interval '10 minutes'`
      );
    } catch (err) {
      console.error('stale-request sweep error:', err);
    }
  }, 2 * 60 * 1000);

  io.on('connection', (socket) => {
    console.log('Socket connected:', socket.id);

    // Driver goes online
    socket.on('driver_online', ({ userId }) => {
      console.log('DRIVER ONLINE:', userId);
      onlineDrivers.set(String(userId), socket.id);
      socket.data.userId = userId;
      socket.data.role = 'driver';
    });

    // Rider joins their own room
    socket.on('rider_online', ({ riderId }) => {
      socket.join(`rider_${riderId}`);
      socket.data.userId = riderId;
      socket.data.role = 'rider';
    });

    // Rider confirms a solo ride
    socket.on('request_ride', async (payload) => {
      const {
        riderId,
        riderName,
        pickup,
        destination,
        distanceKm,
        durationMinutes,
        price,
        carSeats,
        rideName,
        riderCount,
        paymentMethod = 'cash',
        rideOptions = [],
        excludeDriverId = null,
      } = payload;

      if (!pickup?.label || !destination?.label || !pickup?.latitude || !destination?.latitude) {
        socket.emit('request_error', { message: 'Missing pickup or destination — please try again.' });
        return;
      }

      const rideCode = `ROUTE${Math.floor(10 + Math.random() * 90)}`;

      try {
        const onlineIds = Array.from(onlineDrivers.keys());

        if (onlineIds.length === 0) {
          await pool.query(
            `INSERT INTO rides
              (rider_id, ride_class, pickup_label, pickup_lat, pickup_lng,
               destination_label, destination_lat, destination_lng,
               distance_km, duration_minutes, price, seats_requested, ride_code, status,
               ride_options, payment_method)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'no_driver',$14,$15)`,
            [
              riderId, rideName, pickup.label, pickup.latitude, pickup.longitude,
              destination.label, destination.latitude, destination.longitude,
              distanceKm, durationMinutes, price, riderCount, rideCode,
              rideOptions, paymentMethod,
            ]
          );
          socket.emit('request_sent', { requestId: null, notifiedDrivers: 0 });
          return;
        }

        const matches = await pool.query(
          `SELECT user_id, seats FROM driver_profiles
           WHERE seats = $1 AND user_id = ANY($2::int[])`,
          [carSeats, onlineIds.map(Number)]
        );

        const eligibleDrivers = excludeDriverId
          ? matches.rows.filter((d) => String(d.user_id) !== String(excludeDriverId))
          : matches.rows;

        const excludedIds = excludeDriverId ? [Number(excludeDriverId)] : [];

        const inserted = await pool.query(
          `INSERT INTO rides
            (rider_id, ride_class, pickup_label, pickup_lat, pickup_lng,
             destination_label, destination_lat, destination_lng,
             distance_km, duration_minutes, price, seats_requested, ride_code, status,
             ride_options, payment_method, excluded_driver_ids)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'requested',$14,$15,$16)
           ON CONFLICT (rider_id)
             WHERE status = 'requested'
           DO NOTHING
           RETURNING id`,
          [
            riderId, rideName, pickup.label, pickup.latitude, pickup.longitude,
            destination.label, destination.latitude, destination.longitude,
            distanceKm, durationMinutes, price, riderCount, rideCode,
            rideOptions, paymentMethod, excludedIds,
          ]
        );

        let requestId;
        let isNewRow = true;
        if (inserted.rowCount > 0) {
          requestId = String(inserted.rows[0].id);
        } else {
          isNewRow = false;
          const existing = await pool.query(
            `SELECT id FROM rides WHERE rider_id = $1 AND status = 'requested'
             ORDER BY requested_at DESC LIMIT 1`,
            [riderId]
          );
          requestId = String(existing.rows[0]?.id ?? '');
        }

        if (isNewRow) {
          eligibleDrivers.forEach((driver) => {
            const socketId = onlineDrivers.get(String(driver.user_id));
            if (!socketId) return;
            io.to(socketId).emit('incoming_request', {
              id: requestId,
              riderId,
              riderName,
              pickup: pickup.label,
              destination: destination.label,
              pickupCoords: { latitude: pickup.latitude, longitude: pickup.longitude },
              destinationCoords: { latitude: destination.latitude, longitude: destination.longitude },
              distance: `${distanceKm} km`,
              time: `${durationMinutes} min`,
              price,
              carType: rideName,
              requestedSeats: riderCount,
              rideCode,
            });
          });
        }

        socket.emit('request_sent', { requestId, notifiedDrivers: isNewRow ? eligibleDrivers.length : onlineDrivers.size });
      } catch (err) {
        console.error('request_ride error:', err);
        socket.emit('request_error', { message: 'Could not send ride request.' });
      }
    });

    // Driver accepts a solo ride
    socket.on(
      'accept_ride',
      async ({ requestId, driverUserId, driver: clientDriver }, callback) => {
        const numDriverId = Number(driverUserId);
        const numRequestId = Number(requestId);

        if (!numDriverId || Number.isNaN(numDriverId)) {
          return callback?.({ ok: false, error: 'Missing driver id — please refresh and try again.' });
        }

        const client = await pool.connect();
        try {
          await client.query('BEGIN');

          const updated = await client.query(
            `UPDATE rides
             SET driver_id = $1, status = 'accepted', accepted_at = now()
             WHERE id = $2 AND status = 'requested'
             RETURNING id, rider_id, driver_id, seats_requested, ride_code, ride_options`,
            [numDriverId, numRequestId]
          );

          if (updated.rowCount === 0) {
            await client.query('ROLLBACK');
            socket.emit('ride_unavailable', { requestId });
            return callback?.({ ok: false, error: 'This ride was already taken.' });
          }

          const ride = updated.rows[0];
          const isSharedRide =
            Array.isArray(ride.ride_options) && ride.ride_options.includes('shared_ride');

          if (isSharedRide) {
            await client.query(
              `INSERT INTO ride_participants (ride_id, user_id, role, seats_requested, status)
               VALUES ($1, $2, 'driver', 1, 'active')
               ON CONFLICT (ride_id, user_id)
               DO UPDATE SET role = 'driver', seats_requested = 1, status = 'active'`,
              [ride.id, numDriverId]
            );

            await client.query(
              `INSERT INTO ride_participants (ride_id, user_id, role, seats_requested, status)
               VALUES ($1, $2, 'rider', $3, 'active')
               ON CONFLICT (ride_id, user_id)
               DO UPDATE SET role = 'rider', seats_requested = EXCLUDED.seats_requested, status = 'active'`,
              [ride.id, ride.rider_id, ride.seats_requested || 1]
            );
          }

          await client.query('COMMIT');

          const driverInfo = await pool.query(
            `SELECT dp.*, u.name
             FROM driver_profiles dp
             JOIN users u ON u.id = dp.user_id
             WHERE dp.user_id = $1`,
            [numDriverId]
          );
          const driver = driverInfo.rows[0] || clientDriver;

          io.to(`rider_${ride.rider_id}`).emit('ride_accepted', {
            requestId,
            driver,
            rideCode: ride.ride_code,
          });

          onlineDrivers.forEach((socketId, uid) => {
            if (String(uid) !== String(numDriverId)) {
              io.to(socketId).emit('request_taken', { id: requestId });
            }
          });

          callback?.({ ok: true, rideCode: ride.ride_code });
        } catch (err) {
          await client.query('ROLLBACK');
          console.error('accept_ride error:', err);
          callback?.({ ok: false, error: 'Server error.' });
        } finally {
          client.release();
        }
      }
    );

    socket.on('ride_reached_pickup', async ({ requestId, driverUserId }, callback) => {
      try {
        const updated = await pool.query(
          `UPDATE rides SET status = 'driver_arrived', pickup_reached_at = now()
           WHERE id = $1 AND driver_id = $2
           RETURNING id`,
          [requestId, driverUserId]
        );
        if (updated.rowCount === 0) {
          return callback?.({ ok: false, error: 'Ride not found for this driver.' });
        }
        callback?.({ ok: true });
      } catch (err) {
        console.error('ride_reached_pickup error:', err);
        callback?.({ ok: false, error: 'Server error.' });
      }
    });

    socket.on('ride_code_verified', async ({ requestId, driverUserId }, callback) => {
      const numDriverId = Number(driverUserId);
      const numRequestId = Number(requestId);
      if (!numDriverId || Number.isNaN(numDriverId)) {
        return callback?.({ ok: false, error: 'Missing driver id — please refresh and try again.' });
      }
      try {
        const updated = await pool.query(
          `UPDATE rides SET status = 'in_progress', started_at = now()
           WHERE id = $1 AND driver_id = $2
           RETURNING id, rider_id`,
          [numRequestId, numDriverId]
        );
        if (updated.rowCount === 0) {
          return callback?.({ ok: false, error: 'Ride not found for this driver.' });
        }
        const riderId = updated.rows[0]?.rider_id;
        if (riderId) {
          await notifyRideRiders(numRequestId, riderId, 'ride_started', { requestId: numRequestId, riderId });
        }
        callback?.({ ok: true });
      } catch (err) {
        console.error('ride_code_verified error:', err);
        callback?.({ ok: false, error: 'Server error.' });
      }
    });

    // Legacy solo-ride join request flow
    socket.on('send_join_request', async ({ rideId, riderId, riderName, pickup, destination, seatsRequested }, callback) => {
      const numRideId = Number(rideId);
      if (!numRideId || Number.isNaN(numRideId) || !riderId) {
        return callback?.({ ok: false, error: 'Missing rideId or riderId.' });
      }

      try {
        const ride = await getRideForJoinRequest(numRideId);
        if (!ride) {
          return callback?.({ ok: false, error: 'This ride is no longer accepting riders.' });
        }

        const riderIds = await getActiveRiderIds(numRideId);
        if (riderIds.includes(String(riderId))) {
          return callback?.({ ok: false, error: 'You are already in this ride.' });
        }

        const seats = Number(seatsRequested) || 1;
        const status = riderIds.length > 0 ? 'pending_passengers' : 'waiting_driver';

        const result = await pool.query(
          `INSERT INTO ride_join_requests (ride_id, rider_id, seats_requested, status)
           VALUES ($1, $2, $3, $4)
           RETURNING id`,
          [numRideId, Number(riderId), seats, status]
        );
        const joinRequestId = result.rows[0].id;

        if (status === 'pending_passengers') {
          for (const passengerId of riderIds) {
            await pool.query(
              `INSERT INTO ride_join_request_approvals (request_id, passenger_id, status)
               VALUES ($1, $2, 'pending')`,
              [joinRequestId, Number(passengerId)]
            );
          }
        }

        joinRequests.set(String(joinRequestId), {
          rideId: numRideId,
          requesterRiderId: Number(riderId),
          requesterName: riderName || 'A rider',
          pickup,
          destination,
          seatsRequested: seats,
          status,
          awaitingRiderIds: status === 'pending_passengers' ? riderIds.map(String) : [],
        });

        if (status === 'pending_passengers') {
          const payload = {
            joinRequestId,
            rideId: numRideId,
            requesterName: riderName || 'A rider',
            pickup,
            destination,
            seatsRequested: seats,
          };
          riderIds.forEach((id) => io.to(`rider_${id}`).emit('join_request_pending', payload));
        } else {
          const driverSocketId = onlineDrivers.get(String(ride.driver_id));
          if (driverSocketId) {
            io.to(driverSocketId).emit('join_request_incoming', {
              joinRequestId,
              rideId: numRideId,
              requesterName: riderName || 'A rider',
              pickup,
              destination,
              seatsRequested: seats,
              price: ride.price,
            });
          }
        }

        callback?.({ ok: true, status, joinRequestId });
      } catch (err) {
        console.error('send_join_request error:', err);
        callback?.({ ok: false, error: 'Server error.' });
      }
    });

    socket.on('join_request_rider_decision', async ({ joinRequestId, riderId, decision }, callback) => {
      const record = joinRequests.get(String(joinRequestId));
      if (!record || record.status !== 'pending_passengers') {
        return callback?.({ ok: false, error: 'This request is no longer active.' });
      }

      try {
        await pool.query(
          `UPDATE ride_join_request_approvals
           SET status = $1, responded_at = NOW()
           WHERE request_id = $2 AND passenger_id = $3`,
          [decision === 'allow' ? 'approved' : 'rejected', Number(joinRequestId), Number(riderId)]
        );

        if (decision === 'deny') {
          await pool.query(`UPDATE ride_join_requests SET status = 'rejected' WHERE id = $1`, [Number(joinRequestId)]);
          joinRequests.delete(String(joinRequestId));
          io.to(`rider_${record.requesterRiderId}`).emit('join_request_result', {
            joinRequestId,
            status: 'denied',
            deniedBy: 'rider',
          });
          return callback?.({ ok: true });
        }

        record.awaitingRiderIds = record.awaitingRiderIds.filter((id) => String(id) !== String(riderId));
        if (record.awaitingRiderIds.length > 0) {
          return callback?.({ ok: true, status: 'waiting_passengers' });
        }

        record.status = 'waiting_driver';
        await pool.query(`UPDATE ride_join_requests SET status = 'waiting_driver' WHERE id = $1`, [Number(joinRequestId)]);

        const ride = await getRideForJoinRequest(record.rideId);
        if (!ride) return callback?.({ ok: false, error: 'Ride not found.' });

        const driverSocketId = onlineDrivers.get(String(ride.driver_id));
        if (driverSocketId) {
          io.to(driverSocketId).emit('join_request_incoming', {
            joinRequestId,
            rideId: record.rideId,
            requesterName: record.requesterName,
            pickup: record.pickup,
            destination: record.destination,
            seatsRequested: record.seatsRequested,
            price: ride.price,
          });
        }

        callback?.({ ok: true, status: 'waiting_driver' });
      } catch (err) {
        console.error('join_request_rider_decision error:', err);
        callback?.({ ok: false, error: 'Server error.' });
      }
    });

    socket.on('join_request_driver_decision', async ({ joinRequestId, decision }, callback) => {
      const record = joinRequests.get(String(joinRequestId));
      if (!record || record.status !== 'waiting_driver') {
        return callback?.({ ok: false, error: 'This request is no longer active.' });
      }

      try {
        if (decision === 'deny') {
          await pool.query(`UPDATE ride_join_requests SET status = 'rejected' WHERE id = $1`, [Number(joinRequestId)]);
          joinRequests.delete(String(joinRequestId));
          io.to(`rider_${record.requesterRiderId}`).emit('join_request_result', {
            joinRequestId,
            status: 'denied',
            deniedBy: 'driver',
          });
          return callback?.({ ok: true, status: 'rejected' });
        }

        await pool.query(`UPDATE ride_join_requests SET status = 'approved' WHERE id = $1`, [Number(joinRequestId)]);
        await pool.query(
          `INSERT INTO ride_participants (ride_id, user_id, role, seats_requested, status)
           VALUES ($1, $2, 'rider', $3, 'active')
           ON CONFLICT (ride_id, user_id)
           DO UPDATE SET status = 'active', seats_requested = EXCLUDED.seats_requested`,
          [record.rideId, record.requesterRiderId, record.seatsRequested]
        );

        joinRequests.delete(String(joinRequestId));
        const ride = await getRideForJoinRequest(record.rideId);

        io.to(`rider_${record.requesterRiderId}`).emit('join_request_result', {
          joinRequestId,
          status: 'approved',
          requestId: record.rideId,
          rideCode: ride?.ride_code,
          vehicleModel: ride?.vehicle_model,
          vehicleNumber: ride?.vehicle_number,
        });

        callback?.({ ok: true, status: 'approved' });
      } catch (err) {
        console.error('join_request_driver_decision error:', err);
        callback?.({ ok: false, error: 'Server error.' });
      }
    });

    socket.on('cancel_ride', async ({ requestId, driverUserId, riderId }, callback) => {
      const numDriverId = Number(driverUserId);
      const numRequestId = Number(requestId);
      if (!numDriverId || Number.isNaN(numDriverId)) {
        return callback?.({ ok: false, error: 'Missing driver id — please refresh and try again.' });
      }
      try {
        const updated = await pool.query(
          `UPDATE rides SET status = 'cancelled', cancelled_at = now(), cancelled_by = 'driver'
           WHERE id = $1 AND driver_id = $2 AND status IN ('accepted','driver_arrived')
           RETURNING id, pickup_label, pickup_lat, pickup_lng,
                     destination_label, destination_lat, destination_lng,
                     distance_km, duration_minutes, ride_class, seats_requested,
                     ride_options, payment_method`,
          [numRequestId, numDriverId]
        );
        if (updated.rowCount === 0) {
          return callback?.({ ok: false, error: 'Ride not found for this driver.' });
        }
        const r = updated.rows[0];
        if (riderId) {
          await notifyRideRiders(numRequestId, riderId, 'ride_cancelled', {
            requestId,
            cancelledByDriverId: numDriverId,
            ride: {
              pickup: { label: r.pickup_label, latitude: r.pickup_lat, longitude: r.pickup_lng },
              destination: { label: r.destination_label, latitude: r.destination_lat, longitude: r.destination_lng },
              distanceKm: r.distance_km,
              durationMinutes: r.duration_minutes,
              rideName: r.ride_class,
              riderCount: r.seats_requested,
              rideOptions: r.ride_options,
              paymentMethod: r.payment_method,
            },
          });
        }
        callback?.({ ok: true });
      } catch (err) {
        console.error('cancel_ride error:', err);
        callback?.({ ok: false, error: 'Server error.' });
      }
    });

    socket.on('cancel_ride_request', async ({ requestId }) => {
      const numRequestId = Number(requestId);
      if (!numRequestId || Number.isNaN(numRequestId)) return;
      try {
        const updated = await pool.query(
          `UPDATE rides SET status = 'cancelled', cancelled_at = now(), cancelled_by = 'rider'
           WHERE id = $1 AND status = 'requested'
           RETURNING id`,
          [numRequestId]
        );
        if (updated.rowCount > 0) {
          onlineDrivers.forEach((socketId) => {
            io.to(socketId).emit('request_taken', { id: requestId });
          });
        }
      } catch (err) {
        console.error('cancel_ride_request error:', err);
      }
    });

    socket.on('ride_completed', async ({ requestId, driverUserId, riderId }, callback) => {
      const numDriverId = Number(driverUserId);
      const numRequestId = Number(requestId);
      if (!numDriverId || Number.isNaN(numDriverId)) {
        return callback?.({ ok: false, error: 'Missing driver id — please refresh and try again.' });
      }
      try {
        const updated = await pool.query(
          `UPDATE rides SET status = 'completed', completed_at = now()
           WHERE id = $1 AND driver_id = $2
           RETURNING rider_id`,
          [numRequestId, numDriverId]
        );
        if (updated.rowCount === 0) {
          return callback?.({ ok: false, error: 'Ride not found for this driver.' });
        }
        const finalRiderId = updated.rows[0]?.rider_id ?? riderId;
        if (finalRiderId) {
          await notifyRideRiders(numRequestId, finalRiderId, 'ride_completed', { requestId, riderId: finalRiderId });
        }
        callback?.({ ok: true });
      } catch (err) {
        console.error('ride_completed error:', err);
        callback?.({ ok: false, error: 'Server error.' });
      }
    });

    socket.on('send_message', ({ requestId, riderId, driverId, sender, text }) => {
      const trimmed = String(text ?? '').trim();
      if (!trimmed) return;
      const message = {
        id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        requestId,
        sender,
        text: trimmed,
      };
      if (sender === 'rider') {
        const driverSocketId = onlineDrivers.get(String(driverId));
        if (driverSocketId) io.to(driverSocketId).emit('receive_message', message);
      } else {
        io.to(`rider_${riderId}`).emit('receive_message', message);
      }
    });

    // Global chat notifications
    socket.on('user_online', ({ userId }) => {
      if (!userId) return;
      socket.join(`user_${userId}`);
      socket.data.userId = String(userId);
    });

    socket.on('chat_message_notification', async ({ conversationId, senderId, messageId, messageType, message }) => {
      if (!conversationId || !senderId) return;
      try {
        const { rows } = await pool.query(
          `SELECT cp.user_id, u.name AS sender_name
           FROM conversation_participants cp
           JOIN users u ON u.id = $2
           WHERE cp.conversation_id = $1 AND cp.user_id <> $2 AND cp.active = true`,
          [conversationId, senderId]
        );

        const payload = {
          conversationId: String(conversationId),
          messageId: messageId ? String(messageId) : null,
          senderId: String(senderId),
          senderName: rows[0]?.sender_name || 'Rider',
          messageType: messageType || 'text',
          message: message || '',
        };

        for (const row of rows) {
          io.to(`user_${row.user_id}`).emit('chat_message_notification', payload);
        }
      } catch (err) {
        console.error('chat_message_notification error:', err);
      }
    });

    // -----------------------------------------------------------------------
    // Driver-initiated shared_rides: First-rider & group approval workflow
    // -----------------------------------------------------------------------
    socket.on(
      'shared_ride_join_request',
      async ({ sharedRideId, riderId, riderName, pickup, destination, seatsRequested = 1 }, callback) => {
        const rideId = Number(sharedRideId);
        const numRiderId = Number(riderId);
        const seats = Number(seatsRequested) || 1;

        if (!rideId || !numRiderId || !pickup?.label || !destination?.label) {
          return callback?.({ ok: false, error: 'Missing required join request fields.' });
        }

        const client = await pool.connect();
        try {
          await client.query('BEGIN');

          const rideRes = await client.query(
            `SELECT id, driver_id, available_seats, status
             FROM shared_rides
             WHERE id = $1
             FOR UPDATE`,
            [rideId]
          );

          if (rideRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return callback?.({ ok: false, error: 'Shared ride not found.' });
          }

          const ride = rideRes.rows[0];
          if (!['ACTIVE', 'in_progress'].includes(ride.status)) {
            await client.query('ROLLBACK');
            return callback?.({ ok: false, error: 'This ride is no longer accepting requests.' });
          }
          if (Number(ride.driver_id) === numRiderId) {
            await client.query('ROLLBACK');
            return callback?.({ ok: false, error: 'You cannot join your own ride.' });
          }
          if (Number(ride.available_seats) < seats) {
            await client.query('ROLLBACK');
            return callback?.({ ok: false, error: 'Not enough seats remaining.' });
          }

          const onboardRes = await client.query(
            `SELECT user_id FROM shared_ride_participants
             WHERE shared_ride_id = $1 AND UPPER(status) = 'BOARDED' AND user_id <> $2`,
            [rideId, numRiderId]
          );
          const onboardRiderIds = onboardRes.rows.map((r) => Number(r.user_id));

          const initialStatus = onboardRiderIds.length === 0 ? 'waiting_driver' : 'pending_passengers';

          const reqInsert = await client.query(
            `INSERT INTO shared_ride_join_requests
              (shared_ride_id, rider_id, seats_requested,
               pickup_label, pickup_lat, pickup_lng,
               destination_label, destination_lat, destination_lng, status)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
             RETURNING id`,
            [
              rideId,
              numRiderId,
              seats,
              pickup.label,
              Number(pickup.latitude),
              Number(pickup.longitude),
              destination.label,
              Number(destination.latitude),
              Number(destination.longitude),
              initialStatus,
            ]
          );
          const joinRequestId = reqInsert.rows[0].id;

          await client.query(
            `INSERT INTO shared_ride_join_approvals (join_request_id, approver_id, approver_role, status)
             VALUES ($1, $2, 'driver', 'pending')`,
            [joinRequestId, ride.driver_id]
          );

          for (const pid of onboardRiderIds) {
            await client.query(
              `INSERT INTO shared_ride_join_approvals (join_request_id, approver_id, approver_role, status)
               VALUES ($1, $2, 'passenger', 'pending')`,
              [joinRequestId, pid]
            );
          }

          await client.query('COMMIT');

          const payload = {
            joinRequestId,
            sharedRideId: rideId,
            riderId: numRiderId,
            requesterName: riderName || 'A rider',
            pickup: pickup.label,
            destination: destination.label,
            seatsRequested: seats,
            requiresGroupApproval: onboardRiderIds.length > 0,
          };

          const driverSocketId = onlineDrivers.get(String(ride.driver_id));
          if (driverSocketId) {
            io.to(driverSocketId).emit('shared_join_request_incoming', payload);
          }

          onboardRiderIds.forEach((pid) => {
            io.to(`rider_${pid}`).emit('shared_join_request_pending', payload);
          });

          return callback?.({ ok: true, joinRequestId, status: initialStatus });
        } catch (err) {
          await client.query('ROLLBACK');
          if (err.code === '23505') {
            return callback?.({ ok: false, error: 'You already have a pending request for this ride.' });
          }
          console.error('shared_ride_join_request error:', err);
          return callback?.({ ok: false, error: 'Could not submit join request.' });
        } finally {
          client.release();
        }
      }
    );

    socket.on(
      'shared_ride_join_respond',
      async ({ joinRequestId, approverId, decision }, callback) => {
        const reqId = Number(joinRequestId);
        const numApproverId = Number(approverId);
        const normalized = decision === 'allow' || decision === 'approved' ? 'approved' : 'rejected';

        if (!reqId || !numApproverId) {
          return callback?.({ ok: false, error: 'Invalid joinRequestId or approverId.' });
        }

        const client = await pool.connect();
        try {
          await client.query('BEGIN');

          const jrRes = await client.query(
            `SELECT jr.*, sr.driver_id, sr.available_seats
             FROM shared_ride_join_requests jr
             JOIN shared_rides sr ON sr.id = jr.shared_ride_id
             WHERE jr.id = $1
             FOR UPDATE OF jr, sr`,
            [reqId]
          );

          if (jrRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return callback?.({ ok: false, error: 'Join request not found.' });
          }

          const jr = jrRes.rows[0];
          if (!['pending_passengers', 'waiting_driver'].includes(jr.status)) {
            await client.query('ROLLBACK');
            return callback?.({ ok: false, error: 'This request is already closed.' });
          }

          const appRes = await client.query(
            `SELECT * FROM shared_ride_join_approvals
             WHERE join_request_id = $1 AND approver_id = $2
             FOR UPDATE`,
            [reqId, numApproverId]
          );

          if (appRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return callback?.({ ok: false, error: 'You are not authorized to respond to this request.' });
          }
          if (appRes.rows[0].status !== 'pending') {
            await client.query('ROLLBACK');
            return callback?.({ ok: false, error: 'You have already submitted your response.' });
          }

          await client.query(
            `UPDATE shared_ride_join_approvals
             SET status = $1, responded_at = NOW()
             WHERE id = $2`,
            [normalized, appRes.rows[0].id]
          );

          if (normalized === 'rejected') {
            await client.query(
              `UPDATE shared_ride_join_requests
               SET status = 'rejected', responded_at = NOW()
               WHERE id = $1`,
              [reqId]
            );
            await client.query('COMMIT');

            io.to(`rider_${jr.rider_id}`).emit('shared_join_request_result', {
              joinRequestId: reqId,
              sharedRideId: jr.shared_ride_id,
              status: 'rejected',
              rejectedBy: appRes.rows[0].approver_role,
            });
            io.emit('shared_join_request_closed', { joinRequestId: reqId });
            return callback?.({ ok: true, status: 'rejected' });
          }

          const pendingRes = await client.query(
            `SELECT COUNT(*)::int AS cnt
             FROM shared_ride_join_approvals
             WHERE join_request_id = $1 AND status = 'pending'`,
            [reqId]
          );
          if (pendingRes.rows[0].cnt > 0) {
            await client.query('COMMIT');
            return callback?.({ ok: true, status: jr.status, pendingCount: pendingRes.rows[0].cnt });
          }

          if (Number(jr.available_seats) < Number(jr.seats_requested)) {
            await client.query(
              `UPDATE shared_ride_join_requests
               SET status = 'rejected', responded_at = NOW()
               WHERE id = $1`,
              [reqId]
            );
            await client.query('COMMIT');
            io.to(`rider_${jr.rider_id}`).emit('shared_join_request_result', {
              joinRequestId: reqId,
              sharedRideId: jr.shared_ride_id,
              status: 'rejected',
              rejectedBy: 'no_seats',
            });
            return callback?.({ ok: false, error: 'No seats remaining.' });
          }
          
          if (jr.request_type === 'ROUTE_EXTENSION') {
  const srRes = await client.query(
    `SELECT pickup_lat, pickup_lng FROM shared_rides WHERE id = $1`,
    [jr.shared_ride_id]
  );
  const start = srRes.rows[0];
  let newCoords = jr.extended_route_coords || [];

  // Fallback server-side OSRM recalculation from A -> D
  if (!Array.isArray(newCoords) || newCoords.length < 2) {
    try {
      const osrmUrl =
        `https://router.project-osrm.org/route/v1/driving/` +
        `${start.pickup_lng},${start.pickup_lat};${jr.destination_lng},${jr.destination_lat}` +
        `?overview=full&geometries=geojson`;
      const osrmRes = await fetch(osrmUrl);
      const osrmData = await osrmRes.json();
      const raw = osrmData?.routes?.[0]?.geometry?.coordinates;
      if (Array.isArray(raw) && raw.length > 0) {
        newCoords = raw.map(([lng, lat]) => ({ latitude: lat, longitude: lng }));
      }
    } catch (e) {
      console.error('OSRM route extension recalc failed:', e);
    }
  }

  await client.query(
    `UPDATE shared_rides
     SET destination_label = $1,
         destination_lat = $2,
         destination_lng = $3,
         route_coords = $4::jsonb
     WHERE id = $5`,
    [
      jr.destination_label,
      jr.destination_lat,
      jr.destination_lng,
      JSON.stringify(newCoords),
      jr.shared_ride_id,
    ]
  );
}

          const passengerRideCode = `ROUTE${Math.floor(10 + Math.random() * 90)}`;
          await client.query(
            `INSERT INTO shared_ride_participants
              (shared_ride_id, user_id, seats_requested,
               pickup_label, pickup_lat, pickup_lng,
               destination_label, destination_lat, destination_lng,
               status, ride_code, code_used)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'ACCEPTED',$10,false)
             ON CONFLICT (shared_ride_id, user_id)
             DO UPDATE SET
               status = 'ACCEPTED',
               seats_requested = EXCLUDED.seats_requested,
               ride_code = EXCLUDED.ride_code,
               code_used = false,
               accepted_at = now(),
               pickup_reached_at = NULL,
               boarded_at = NULL,
               destination_reached_at = NULL,
               completed_at = NULL`,
            [
              jr.shared_ride_id,
              jr.rider_id,
              jr.seats_requested,
              jr.pickup_label,
              jr.pickup_lat,
              jr.pickup_lng,
              jr.destination_label,
              jr.destination_lat,
              jr.destination_lng,
              passengerRideCode,
            ]
          );

          await client.query(
            `UPDATE shared_ride_join_requests
             SET status = 'approved', responded_at = NOW()
             WHERE id = $1`,
            [reqId]
          );

          await client.query('COMMIT');

          const driverProfileRes = await pool.query(
            `SELECT vehicle_model, vehicle_number
             FROM driver_profiles
             WHERE user_id = $1`,
            [jr.driver_id]
          );
          const dp = driverProfileRes.rows[0] || {};

          io.to(`rider_${jr.rider_id}`).emit('shared_join_request_result', {
            joinRequestId: reqId,
            sharedRideId: jr.shared_ride_id,
            requestId: jr.shared_ride_id,
            status: 'approved',
            rideCode: passengerRideCode,
            vehicleModel: dp.vehicle_model || '',
            vehicleNumber: dp.vehicle_number || '',
          });
          io.emit('shared_ride_updated', { sharedRideId: jr.shared_ride_id });

          return callback?.({ ok: true, status: 'approved' });
        } catch (err) {
          await client.query('ROLLBACK');
          console.error('shared_ride_join_respond error:', err);
          return callback?.({ ok: false, error: 'Could not process approval.' });
        } finally {
          client.release();
        }
      }
    );

    // -----------------------------------------------------------------------
    // Individual passenger verification & drop-off lifecycle
    // -----------------------------------------------------------------------
    socket.on(
      'shared_passenger_reached_pickup',
      async ({ sharedRideId, riderId, driverUserId }, callback) => {
        const rideId = Number(sharedRideId);
        const numRiderId = Number(riderId);
        const numDriverId = Number(driverUserId);

        try {
          const updated = await pool.query(
            `UPDATE shared_ride_participants p
             SET status = 'BOARDING_VERIFICATION_PENDING',
                 pickup_reached_at = now()
             FROM shared_rides sr
             WHERE p.shared_ride_id = sr.id
               AND p.shared_ride_id = $1
               AND p.user_id = $2
               AND sr.driver_id = $3
               AND UPPER(p.status) = 'ACCEPTED'
             RETURNING p.user_id, p.status, p.ride_code`,
            [rideId, numRiderId, numDriverId]
          );

          if (updated.rowCount === 0) {
            return callback?.({ ok: false, error: 'Passenger not eligible or unauthorized.' });
          }

          const row = updated.rows[0];
          io.to(`rider_${numRiderId}`).emit('shared_passenger_status_updated', {
            sharedRideId: rideId,
            riderId: numRiderId,
            status: row.status,
            rideCode: row.ride_code,
          });
          io.emit('shared_ride_updated', { sharedRideId: rideId });
          callback?.({ ok: true, status: row.status });
        } catch (err) {
          console.error('shared_passenger_reached_pickup error:', err);
          callback?.({ ok: false, error: 'Server error.' });
        }
      }
    );

    socket.on(
      'shared_passenger_verify_code',
      async ({ sharedRideId, riderId, driverUserId, code }, callback) => {
        const rideId = Number(sharedRideId);
        const numRiderId = Number(riderId);
        const numDriverId = Number(driverUserId);
        const entered = String(code || '').trim().toUpperCase();

        if (!entered) {
          return callback?.({ ok: false, error: 'Please enter the ride code.' });
        }

        const client = await pool.connect();
        try {
          await client.query('BEGIN');

          const res = await client.query(
            `SELECT p.id, p.ride_code, p.code_used, p.status, sr.driver_id
             FROM shared_ride_participants p
             JOIN shared_rides sr ON sr.id = p.shared_ride_id
             WHERE p.shared_ride_id = $1 AND p.user_id = $2
             FOR UPDATE OF p`,
            [rideId, numRiderId]
          );

          if (res.rows.length === 0) {
            await client.query('ROLLBACK');
            return callback?.({ ok: false, error: 'Passenger record not found.' });
          }

          const p = res.rows[0];
          if (Number(p.driver_id) !== numDriverId) {
            await client.query('ROLLBACK');
            return callback?.({ ok: false, error: 'Not authorized for this ride.' });
          }
          if (p.code_used) {
            await client.query('ROLLBACK');
            return callback?.({ ok: false, error: 'This ride code has already been used.' });
          }
          if (!['DRIVER_REACHED_PICKUP', 'BOARDING_VERIFICATION_PENDING', 'ACCEPTED'].includes(String(p.status).toUpperCase())) {
            await client.query('ROLLBACK');
            return callback?.({ ok: false, error: 'Passenger is not waiting for boarding verification.' });
          }
          if (String(p.ride_code || '').trim().toUpperCase() !== entered) {
            await client.query('ROLLBACK');
            return callback?.({ ok: false, error: "That code doesn't match this rider's code." });
          }

          await client.query(
            `UPDATE shared_ride_participants
             SET status = 'BOARDED',
                 code_used = true,
                 boarded_at = now()
             WHERE id = $1`,
            [p.id]
          );

          await client.query('COMMIT');
          await client.query('COMMIT');

await emitRideActivityMessage(io, {
  rideType: 'SHARED',
  rideId,
  eventId: `shared_${rideId}_boarded_${numRiderId}`,
  label: `Passenger boarded successfully.`,
  participantIds: [numDriverId, numRiderId],
});
          io.to(`rider_${numRiderId}`).emit('shared_passenger_status_updated', {
            sharedRideId: rideId,
            riderId: numRiderId,
            status: 'BOARDED',
          });
          io.emit('shared_ride_updated', { sharedRideId: rideId });
          callback?.({ ok: true, status: 'BOARDED' });
        } catch (err) {
          await client.query('ROLLBACK');
          console.error('shared_passenger_verify_code error:', err);
          callback?.({ ok: false, error: 'Server error.' });
        } finally {
          client.release();
        }
      }
    );

    socket.on(
      'shared_passenger_reached_destination',
      async ({ sharedRideId, riderId, driverUserId }, callback) => {
        const rideId = Number(sharedRideId);
        const numRiderId = Number(riderId);
        const numDriverId = Number(driverUserId);

        try {
          const updated = await pool.query(
            `UPDATE shared_ride_participants p
             SET status = 'DRIVER_REACHED_DESTINATION',
                 destination_reached_at = now()
             FROM shared_rides sr
             WHERE p.shared_ride_id = sr.id
               AND p.shared_ride_id = $1
               AND p.user_id = $2
               AND sr.driver_id = $3
               AND UPPER(p.status) = 'BOARDED'
             RETURNING p.user_id, p.status`,
            [rideId, numRiderId, numDriverId]
          );

          if (updated.rowCount === 0) {
            return callback?.({ ok: false, error: 'Passenger is not currently boarded.' });
          }

          io.to(`rider_${numRiderId}`).emit('shared_passenger_status_updated', {
            sharedRideId: rideId,
            riderId: numRiderId,
            status: 'DRIVER_REACHED_DESTINATION',
          });
          io.emit('shared_ride_updated', { sharedRideId: rideId });
          callback?.({ ok: true, status: 'DRIVER_REACHED_DESTINATION' });
        } catch (err) {
          console.error('shared_passenger_reached_destination error:', err);
          callback?.({ ok: false, error: 'Server error.' });
        }
      }
    );

    socket.on(
      'shared_passenger_complete',
      async ({ sharedRideId, riderId, driverUserId }, callback) => {
        const rideId = Number(sharedRideId);
        const numRiderId = Number(riderId);
        const numDriverId = Number(driverUserId);

        const client = await pool.connect();
        try {
          await client.query('BEGIN');

          const updated = await client.query(
            `UPDATE shared_ride_participants p
             SET status = 'COMPLETED',
                 destination_reached_at = COALESCE(destination_reached_at, now()),
                 completed_at = now()
             FROM shared_rides sr
             WHERE p.shared_ride_id = sr.id
               AND p.shared_ride_id = $1
               AND p.user_id = $2
               AND sr.driver_id = $3
               AND UPPER(p.status) IN ('BOARDED', 'DRIVER_REACHED_DESTINATION')
             RETURNING p.seats_requested`,
            [rideId, numRiderId, numDriverId]
          );

          if (updated.rowCount === 0) {
            await client.query('ROLLBACK');
            return callback?.({ ok: false, error: 'Passenger cannot be completed right now.' });
          }

          const seatsFreed = Number(updated.rows[0].seats_requested) || 1;

          await client.query(
            `UPDATE shared_rides
             SET available_seats = LEAST(total_seats, available_seats + $1)
             WHERE id = $2`,
            [seatsFreed, rideId]
          );
          const remainingRes = await client.query(
            `SELECT
               (SELECT COUNT(*)::int FROM shared_ride_participants
                WHERE shared_ride_id = $1
                  AND UPPER(status) NOT IN ('COMPLETED', 'CANCELLED', 'REJECTED')) AS active_passengers,
               (SELECT COUNT(*)::int FROM shared_ride_join_requests
                WHERE shared_ride_id = $1
                  AND status IN ('pending_passengers', 'waiting_driver')) AS pending_requests`,
            [rideId]
          );

          const { active_passengers, pending_requests } = remainingRes.rows[0];
          const rideEnded = active_passengers === 0 && pending_requests === 0;

          if (rideEnded) {
            await client.query(
              `UPDATE shared_rides
               SET status = 'COMPLETED',
                    completed_at = now()
               WHERE id = $1`,
              [rideId]
            );
          }
          await client.query('COMMIT');

          io.to(`rider_${numRiderId}`).emit('shared_passenger_status_updated', {
            sharedRideId: rideId,
            riderId: numRiderId,
            status: 'COMPLETED',
          });
          io.emit('shared_ride_updated', { sharedRideId: rideId });
          callback?.({ ok: true, status: 'COMPLETED', seatsFreed });
        } catch (err) {
          await client.query('ROLLBACK');
          console.error('shared_passenger_complete error:', err);
          callback?.({ ok: false, error: 'Server error.' });
        } finally {
          client.release();
        }
      }
    );
// Driver cancels a shared ride before any passenger has boarded
socket.on('cancel_shared_ride', async ({ sharedRideId, driverUserId }, callback) => {
  const rideId = Number(sharedRideId);
  const numDriverId = Number(driverUserId);

  if (!rideId || !numDriverId) {
    return callback?.({ ok: false, error: 'Missing sharedRideId or driverUserId.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Prevent cancelling if any passenger has already boarded
    const boardedRes = await client.query(
      `SELECT COUNT(*)::int AS cnt
       FROM shared_ride_participants
       WHERE shared_ride_id = $1 AND UPPER(status) = 'BOARDED'`,
      [rideId]
    );

    if (boardedRes.rows[0].cnt > 0) {
      await client.query('ROLLBACK');
      return callback?.({ ok: false, error: 'Cannot cancel after a passenger has boarded.' });
    }

    const updated = await client.query(
      `UPDATE shared_rides
       SET status = 'CANCELLED',
           cancelled_at = now()
       WHERE id = $1
         AND driver_id = $2
         AND status IN ('ACTIVE', 'in_progress')
       RETURNING id`,
      [rideId, numDriverId]
    );

    if (updated.rowCount === 0) {
      await client.query('ROLLBACK');
      return callback?.({ ok: false, error: 'Active shared ride not found for this driver.' });
    }

    // Cancel any waiting/accepted participants and close pending join requests
    const affectedRidersRes = await client.query(
      `UPDATE shared_ride_participants
       SET status = 'CANCELLED',
           cancelled_at = now()
       WHERE shared_ride_id = $1
         AND UPPER(status) NOT IN ('COMPLETED', 'CANCELLED', 'REJECTED')
       RETURNING user_id`,
      [rideId]
    );

    await client.query(
      `UPDATE shared_ride_join_requests
       SET status = 'cancelled',
           responded_at = now()
       WHERE shared_ride_id = $1
         AND status IN ('pending_passengers', 'waiting_driver')`,
      [rideId]
    );

    await client.query('COMMIT');

    // Notify affected riders and refresh dashboards
    affectedRidersRes.rows.forEach(({ user_id }) => {
      io.to(`rider_${user_id}`).emit('shared_passenger_status_updated', {
        sharedRideId: rideId,
        riderId: Number(user_id),
        status: 'CANCELLED',
      });
    });
    io.emit('shared_ride_updated', { sharedRideId: rideId, rideCancelled: true });

    return callback?.({ ok: true, status: 'CANCELLED' });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('cancel_shared_ride error:', err);
    return callback?.({ ok: false, error: 'Could not cancel shared ride.' });
  } finally {
    client.release();
  }
});
// ---------------------------------------------------------------------------
// Driver accepts or declines a RIDER-initiated shared ride
// ---------------------------------------------------------------------------
socket.on(
  'rider_shared_ride_driver_respond',
  async ({ sharedRideId, driverUserId, decision }, callback) => {
    const rideId = Number(sharedRideId);
    const numDriverId = Number(driverUserId);
    if (!rideId || !numDriverId) {
      return callback?.({ ok: false, error: 'Missing sharedRideId or driverUserId.' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const rideRes = await client.query(
        `SELECT * FROM shared_rides
         WHERE id = $1 AND ride_started_by = 'RIDER' AND status = 'PENDING_DRIVER_APPROVAL'
         FOR UPDATE`,
        [rideId]
      );

      if (rideRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return callback?.({ ok: false, error: 'This shared ride request is no longer available.' });
      }

      const ride = rideRes.rows[0];

      if (decision === 'decline') {
        await client.query(
          `UPDATE shared_rides SET status = 'DECLINED', cancelled_at = now() WHERE id = $1`,
          [rideId]
        );
        await client.query(
          `UPDATE shared_ride_participants SET status = 'REJECTED', cancelled_at = now()
           WHERE shared_ride_id = $1`,
          [rideId]
        );
        await client.query('COMMIT');
        await client.query('COMMIT');

await emitRideActivityMessage(io, {
  rideType: 'SHARED',
  rideId: ride.id,
  eventId: `shared_${ride.id}_driver_accepted_${numDriverId}`,
  label: `Driver accepted shared ride #${ride.id}.`,
  participantIds: [numDriverId, ride.initiator_user_id],
});
        io.to(`rider_${ride.initiator_user_id}`).emit('rider_shared_ride_result', {
          sharedRideId: rideId,
          status: 'DECLINED',
        });
        io.emit('rider_shared_ride_closed', { sharedRideId: rideId });
        return callback?.({ ok: true, status: 'DECLINED' });
      }

      // Driver accepts: assign driver, activate ride, transition initiating rider to ACCEPTED
      await client.query(
        `UPDATE shared_rides
         SET driver_id = $1,
             status = 'ACTIVE'
         WHERE id = $2`,
        [numDriverId, rideId]
      );

      const pRes = await client.query(
        `UPDATE shared_ride_participants
         SET status = 'ACCEPTED', accepted_at = now()
         WHERE shared_ride_id = $1 AND user_id = $2
         RETURNING ride_code`,
        [rideId, ride.initiator_user_id]
      );

      await client.query('COMMIT');

      const dpRes = await pool.query(
  `SELECT dp.vehicle_model, dp.vehicle_number, dp.seats, u.name
   FROM driver_profiles dp
   JOIN users u ON u.id = dp.user_id
   WHERE dp.user_id = $1`,
  [numDriverId]
);
      const dp = dpRes.rows[0] || {};

      io.to(`rider_${ride.initiator_user_id}`).emit('rider_shared_ride_result', {
        sharedRideId: rideId,
        status: 'ACTIVE',
        driverId: numDriverId,
        driverName: dp.name,
        driverSeats: dp.seats || ride.total_seats,
        vehicleModel: dp.vehicle_model || '',
        vehicleNumber: dp.vehicle_number || '',
        price: Number(ride.price),
        rideCode: pRes.rows[0]?.ride_code || ride.ride_code,
      });
      io.emit('rider_shared_ride_closed', { sharedRideId: rideId });
      io.emit('shared_ride_updated', { sharedRideId: rideId });

      return callback?.({ ok: true, status: 'ACTIVE' });
    } catch (err) {
      await client.query('ROLLBACK');
      console.error('rider_shared_ride_driver_respond error:', err);
      return callback?.({ ok: false, error: 'Could not process driver response.' });
    } finally {
      client.release();
    }
  }
);
socket.on('cancel_rider_shared_ride', async ({ sharedRideId, riderId }, callback) => {
  const rideId = Number(sharedRideId);
  const numRiderId = Number(riderId);
  if (!rideId || !numRiderId) {
    return callback?.({ ok: false, error: 'Missing sharedRideId or riderId.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updated = await client.query(
      `UPDATE shared_rides
       SET status = 'CANCELLED', cancelled_at = now()
       WHERE id = $1
         AND initiator_user_id = $2
         AND ride_started_by = 'RIDER'
         AND status = 'PENDING_DRIVER_APPROVAL'
       RETURNING id`,
      [rideId, numRiderId]
    );
    if (updated.rowCount === 0) {
      await client.query('ROLLBACK');
      return callback?.({ ok: false, error: 'Request is no longer pending.' });
    }
    await client.query(
      `UPDATE shared_ride_participants
       SET status = 'CANCELLED', cancelled_at = now()
       WHERE shared_ride_id = $1`,
      [rideId]
    );
    await client.query('COMMIT');
    io.emit('rider_shared_ride_closed', { sharedRideId: rideId });
    return callback?.({ ok: true, status: 'CANCELLED' });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('cancel_rider_shared_ride error:', err);
    return callback?.({ ok: false, error: 'Could not cancel request.' });
  } finally {
    client.release();
  }
});
    socket.on('disconnect', () => {
      if (socket.data.role === 'driver' && socket.data.userId) {
        onlineDrivers.delete(String(socket.data.userId));
      }
    });

  });
}

module.exports = initSockets;