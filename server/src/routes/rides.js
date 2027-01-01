const express = require('express');
const pool = require('../db');

const router = express.Router();
const { calculateSharedRideFare } = require('../utils/sharedPricing');
/**
 * @swagger
 * tags:
 *   name: Rides
 *   description: Ride history, active rides, and pending ride requests
 */

/**
 * @swagger
 * /api/rides/history/{userId}:
 *   get:
 *     summary: Get user's completed ride history
 *     description: Returns completed rides where the user was either the rider or the driver.
 *     tags: [Rides]
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema:
 *           type: integer
 *         example: 5
 *     responses:
 *       200:
 *         description: List of completed rides.
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 type: object
 *       500:
 *         description: Could not fetch ride history.
 */
router.get('/history/:userId', async (req, res) => {
  const numUserId = Number(req.params.userId);
  if (!Number.isInteger(numUserId)) {
    return res.status(400).json({ error: 'Invalid userId.' });
  }

  try {
    const result = await pool.query(
      `(
         -- 1. Solo / legacy rides (as rider or driver)
         SELECT
           'solo_' || r.id::text AS id,
           COALESCE(r.ride_class, 'Ride') AS ride_class,
           r.pickup_label,
           r.destination_label,
           r.price,
           COALESCE(r.payment_method, 'cash') AS payment_method,
           LOWER(r.status) AS status,
           COALESCE(r.completed_at, r.cancelled_at, r.requested_at) AS ride_date,
           CASE
             WHEN r.ride_options IS NOT NULL AND array_length(r.ride_options, 1) > 0
               THEN r.ride_options
             ELSE ARRAY['no_shared_ride']::text[]
           END AS ride_options,
           u.name AS driver_name,
           dr.rating AS rider_given_rating
         FROM rides r
         LEFT JOIN users u ON u.id = r.driver_id
         LEFT JOIN driver_rating dr ON dr.ride_id = r.id AND dr.rider_id = r.rider_id
         WHERE (r.rider_id = $1 OR r.driver_id = $1)
       )
       UNION ALL
       (
         -- 2. Shared Rides (as a passenger)
         SELECT
           'shared_p_' || p.id::text AS id,
           COALESCE(sr.ride_class, 'Shared Ride') AS ride_class,
           p.pickup_label,
           p.destination_label,
           COALESCE(p.fare, sr.price) AS price,
           'cash' AS payment_method,
           LOWER(p.status) AS status,
           COALESCE(p.completed_at, p.cancelled_at, p.boarded_at, p.accepted_at, sr.created_at) AS ride_date,
           ARRAY['shared_ride']::text[] AS ride_options,
           du.name AS driver_name,
           dr.rating AS rider_given_rating
         FROM shared_ride_participants p
         JOIN shared_rides sr ON sr.id = p.shared_ride_id
         LEFT JOIN users du ON du.id = sr.driver_id
         LEFT JOIN driver_rating dr ON dr.shared_ride_id = sr.id AND dr.rider_id = p.user_id
         WHERE p.user_id = $1
       )
       UNION ALL
       (
         -- 3. Shared Rides (as the driver)
         SELECT
           'shared_d_' || sr.id::text AS id,
           COALESCE(sr.ride_class, 'Shared Ride') AS ride_class,
           sr.pickup_label,
           sr.destination_label,
           sr.price,
           'cash' AS payment_method,
           LOWER(sr.status) AS status,
           COALESCE(sr.completed_at, sr.cancelled_at, sr.departure_time, sr.created_at) AS ride_date,
           ARRAY['shared_ride']::text[] AS ride_options,
           du.name AS driver_name,
           NULL::numeric AS rider_given_rating
         FROM shared_rides sr
         LEFT JOIN users du ON du.id = sr.driver_id
         WHERE sr.driver_id = $1
       )
       ORDER BY ride_date DESC
       LIMIT 100`,
      [numUserId]
    );

    res.json(result.rows);
  } catch (err) {
    console.error('history error:', err);
    res.status(500).json({ error: 'Could not fetch ride history.' });
  }
});
/**
 * @swagger
 * /api/rides/active/{userId}:
 *   get:
 *     summary: Get user's active ride
 *     description: Returns the current in-progress ride for a rider or driver.
 *     tags: [Rides]
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema:
 *           type: integer
 *         example: 5
 *     responses:
 *       200:
 *         description: Active ride found.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *       404:
 *         description: No active ride found.
 *       500:
 *         description: Could not fetch active ride.
 */
router.get('/active/:userId', async (req, res) => {
  const { userId } = req.params;

  try {
    const result = await pool.query(
      `SELECT * FROM rides
       WHERE (rider_id = $1 OR driver_id = $1)
         AND status IN ('accepted', 'driver_arrived', 'in_progress')
       ORDER BY requested_at DESC
       LIMIT 1`,
      [userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        error: 'No active ride.'
      });
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);

    res.status(500).json({
      error: 'Could not fetch active ride.'
    });
  }
});

/**
 * @swagger
 * /api/rides/pending/{driverId}:
 *   get:
 *     summary: Get pending ride requests for a driver
 *     description: Returns ride requests that match the driver's available seating capacity and have not excluded the driver.
 *     tags: [Rides]
 *     parameters:
 *       - in: path
 *         name: driverId
 *         required: true
 *         schema:
 *           type: integer
 *         example: 10
 *     responses:
 *       200:
 *         description: List of pending ride requests.
 *       500:
 *         description: Could not fetch pending requests.
 */
router.get('/pending/:driverId', async (req, res) => {
  const { driverId } = req.params;

  try {
    const driverRes = await pool.query(
      `SELECT seats FROM driver_profiles WHERE user_id = $1`,
      [driverId]
    );

    const seats = driverRes.rows[0]?.seats;

    if (!seats) {
      return res.json([]);
    }

    const result = await pool.query(
      `SELECT r.*, u.name AS rider_name
       FROM rides r
       JOIN users u ON u.id = r.rider_id
       WHERE r.status = 'requested'
         AND r.seats_requested <= $1
         AND r.pickup_label <> ''
         AND r.destination_label <> ''
         AND NOT ($2 = ANY(r.excluded_driver_ids))
       ORDER BY r.requested_at DESC`,
      [seats, Number(driverId)]
    );

    const requests = result.rows.map((row) => ({
      id: String(row.id),
      riderId: row.rider_id,
      riderName: row.rider_name,
      pickup: row.pickup_label,
      destination: row.destination_label,

      pickupCoords: {
        latitude: row.pickup_lat,
        longitude: row.pickup_lng
      },

      destinationCoords: {
        latitude: row.destination_lat,
        longitude: row.destination_lng
      },

      distance: `${row.distance_km} km`,
      time: `${row.duration_minutes} min`,
      price: row.price,
      carType: row.ride_class,
      requestedSeats: row.seats_requested,
      rideCode: row.ride_code,
    }));

    res.json(requests);
  } catch (err) {
    console.error(err);

    res.status(500).json({
      error: 'Could not fetch pending requests.'
    });
  }
});

/**
 * @swagger
 * /api/rides/shared:
 *   get:
 *     summary: Find available shared rides
 *     tags: [Rides]
 */
router.get('/shared', async (req, res) => {
  try {
    const {
      riderId,
      pickupLat,
      pickupLng,
      destinationLat,
      destinationLng,
      distanceKm,
      seatsRequested
    } = req.query;

    const pickupLatitude = Number(pickupLat);
    const pickupLongitude = Number(pickupLng);
    const destinationLatitude = Number(destinationLat);
    const destinationLongitude = Number(destinationLng);
    const requestedDistance = Number(distanceKm);
    const requestedSeats = Number(seatsRequested);

    if (
      !Number.isFinite(pickupLatitude) ||
      !Number.isFinite(pickupLongitude) ||
      !Number.isFinite(destinationLatitude) ||
      !Number.isFinite(destinationLongitude) ||
      !Number.isFinite(requestedDistance) ||
      !Number.isInteger(requestedSeats) ||
      requestedSeats <= 0
    ) {
      return res.status(400).json({
        error: 'Invalid pickup, destination, distance, or seats.'
      });
    }

    const currentUserId = Number(riderId);
    if (!Number.isInteger(currentUserId)) {
      return res.status(400).json({
        error: 'riderId is required'
      });
    }

    const DISTANCE_TOLERANCE = 0.25;

    const result = await pool.query(
      `
      SELECT
          r.id,
          r.rider_id,
          r.driver_id,
          r.ride_class,
          r.pickup_label,
          r.pickup_lat,
          r.pickup_lng,
          r.destination_label,
          r.destination_lat,
          r.destination_lng,
          r.distance_km,
          r.duration_minutes,
          r.price,
          r.seats_requested,
          r.ride_code,
          r.status,
          r.requested_at,
          r.accepted_at,
          u.name AS rider_name,
          dp.seats AS driver_total_seats,
          du.name AS driver_name,
          (
              dp.seats 
              - 1
              - COALESCE(
                  (
                      SELECT SUM(rp.seats_requested)
                      FROM ride_participants rp
                      WHERE rp.ride_id = r.id
                        AND rp.role = 'rider'
                        AND rp.status = 'active'
                  ),
                  0
              )
          ) AS available_seats,
          (
              SELECT COALESCE(
                  json_agg(
                      json_build_object(
                          'id', u2.id,
                          'name', u2.name,
                          'role', 'Passenger',
                          'seatsRequested', rp.seats_requested
                      )
                  ),
                  '[]'::json
              )
              FROM ride_participants rp
              JOIN users u2
                  ON u2.id = rp.user_id
              WHERE rp.ride_id = r.id
                AND rp.role = 'rider'
                AND rp.status = 'active'
          ) AS occupants
      FROM rides r
      LEFT JOIN users u
          ON u.id = r.rider_id
      INNER JOIN driver_profiles dp
          ON dp.user_id = r.driver_id
      LEFT JOIN users du
          ON du.id = r.driver_id
      WHERE
          'shared_ride' = ANY(r.ride_options)
          AND r.driver_id IS NOT NULL
          AND r.status IN ('accepted', 'driver_arrived', 'in_progress')
          AND (
              dp.seats 
              - 1
              - COALESCE(
                  (
                      SELECT SUM(rp.seats_requested)
                      FROM ride_participants rp
                      WHERE rp.ride_id = r.id
                        AND rp.role = 'rider'
                        AND rp.status = 'active'
                  ),
                  0
              )
          ) >= $1
          AND r.rider_id <> $4
          AND r.distance_km BETWEEN
              ($2::numeric * (1 - $3::numeric))
              AND
              ($2::numeric * (1 + $3::numeric))
      ORDER BY
          ABS(r.distance_km - $2::numeric) ASC,
          r.requested_at ASC
      `,
      [requestedSeats, requestedDistance, DISTANCE_TOLERANCE, currentUserId]
    );

    const rides = result.rows.map((row) => ({
      id: String(row.id),
      routeFrom: row.pickup_label,
      routeTo: row.destination_label,
      leavingInMinutes: 0,
      carName: row.ride_class,
      ac: true,
      driverName: row.driver_name || 'Driver',
      driverRating: 0,
      seats: {
        filled: Number(row.driver_total_seats) - Number(row.available_seats),
        total: Number(row.driver_total_seats),
      },
      pricePerRider: Number(row.price),
      stops: [],
      occupants: row.occupants,
      availableSeats: Number(row.available_seats),
      distanceKm: Number(row.distance_km),
      durationMinutes: Number(row.duration_minutes),
      pickup: {
        label: row.pickup_label,
        latitude: Number(row.pickup_lat),
        longitude: Number(row.pickup_lng)
      },
      destination: {
        label: row.destination_label,
        latitude: Number(row.destination_lat),
        longitude: Number(row.destination_lng)
      },
      rideCode: row.ride_code,
      driverId: row.driver_id,
      status: row.status
    }));

    return res.json(rides);
  } catch (err) {
    console.error('Shared rides error:', err);
    return res.status(500).json({
      error: 'Could not find shared rides.'
    });
  }
});

/**
 * POST /api/rides/:rideId/join-request
 */
router.post('/:rideId/join-request', async (req, res) => {
  const { rideId } = req.params;
  const { riderId, seatsRequested } = req.body;

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const rideIdNumber = Number(rideId);
    const riderIdNumber = Number(riderId);
    const seatsRequestedNumber = Number(seatsRequested);

    if (
      !Number.isInteger(rideIdNumber) ||
      !Number.isInteger(riderIdNumber) ||
      !Number.isInteger(seatsRequestedNumber) ||
      seatsRequestedNumber <= 0
    ) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Invalid rideId or riderId.' });
    }

    const rideResult = await client.query(
      `SELECT r.id, r.driver_id, r.status, r.ride_options
       FROM rides r
       WHERE r.id = $1
       FOR UPDATE`,
      [rideIdNumber]
    );

    if (rideResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Ride not found.' });
    }

    const ride = rideResult.rows[0];
    const capacityResult = await client.query(
      `SELECT
          dp.seats AS total_seats,
          COALESCE(
            SUM(rp.seats_requested)
            FILTER (WHERE rp.role = 'rider' AND rp.status = 'active'),
            0
          ) AS occupied_seats
       FROM driver_profiles dp
       LEFT JOIN ride_participants rp ON rp.ride_id = $1
       WHERE dp.user_id = $2
       GROUP BY dp.seats`,
      [rideIdNumber, ride.driver_id]
    );

    if (capacityResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Driver seat information not found.' });
    }

    const totalSeats = Number(capacityResult.rows[0].total_seats);
    const occupiedSeats = Number(capacityResult.rows[0].occupied_seats);
    const availableSeats = totalSeats - occupiedSeats;

    if (availableSeats < seatsRequestedNumber) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: 'Not enough seats available in this shared ride.',
        availableSeats,
        seatsRequested: seatsRequestedNumber
      });
    }

    if (!ride.ride_options || !ride.ride_options.includes('shared_ride')) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'This is not a shared ride.' });
    }

    if (!['accepted', 'driver_arrived', 'in_progress'].includes(ride.status)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'This ride is no longer accepting passengers.' });
    }

    if (Number(ride.driver_id) === riderIdNumber) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Driver cannot join their own ride.' });
    }

    const participantResult = await client.query(
      `SELECT id
       FROM ride_participants
       WHERE ride_id = $1 AND user_id = $2 AND role = 'rider' AND status = 'active'`,
      [rideIdNumber, riderIdNumber]
    );

    if (participantResult.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'You are already a passenger in this ride.' });
    }

    const existingRequestResult = await client.query(
      `SELECT id, status
       FROM ride_join_requests
       WHERE ride_id = $1 AND rider_id = $2`,
      [rideIdNumber, riderIdNumber]
    );

    if (existingRequestResult.rows.length > 0) {
      const existingRequest = existingRequestResult.rows[0];
      if (['pending_passengers', 'waiting_driver'].includes(existingRequest.status)) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'You already have a pending join request.',
          requestId: existingRequest.id,
          status: existingRequest.status
        });
      }
      if (existingRequest.status === 'approved') {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Your request has already been approved.' });
      }
    }

    const passengersResult = await client.query(
      `SELECT user_id
       FROM ride_participants
       WHERE ride_id = $1 AND role = 'rider' AND status = 'active' AND user_id <> $2`,
      [rideIdNumber, riderIdNumber]
    );

    const passengers = passengersResult.rows;
    const initialStatus = passengers.length === 0 ? 'waiting_driver' : 'pending_passengers';

    const requestResult = await client.query(
      `INSERT INTO ride_join_requests (ride_id, rider_id, seats_requested, status)
       VALUES ($1, $2, $3, $4)
       RETURNING id, ride_id, rider_id, status, requested_at`,
      [rideIdNumber, riderIdNumber, seatsRequestedNumber, initialStatus]
    );

    const request = requestResult.rows[0];

    for (const passenger of passengers) {
      await client.query(
        `INSERT INTO ride_join_request_approvals (request_id, passenger_id)
         VALUES ($1, $2)`,
        [request.id, passenger.user_id]
      );
    }

    await client.query('COMMIT');

    return res.status(201).json({
      message:
        passengers.length === 0
          ? 'Join request sent to driver.'
          : 'Join request sent to all passengers for approval.',
      requestId: request.id,
      rideId: request.ride_id,
      riderId: request.rider_id,
      seatsRequested: request.seats_requested,
      status: request.status,
      passengerApprovalsRequired: passengers.length
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Join request error:', err);
    return res.status(500).json({ error: 'Could not create join request.' });
  } finally {
    client.release();
  }
});

/**
 * POST /api/rides/join-requests/:requestId/passenger-response
 */
router.post('/join-requests/:requestId/passenger-response', async (req, res) => {
  const { requestId } = req.params;
  const { passengerId, decision } = req.body;

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const requestIdNumber = Number(requestId);
    const passengerIdNumber = Number(passengerId);

    if (!Number.isInteger(requestIdNumber) || !Number.isInteger(passengerIdNumber)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Invalid requestId or passengerId.' });
    }

    if (!['approved', 'rejected'].includes(decision)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: "Decision must be either 'approved' or 'rejected'." });
    }

    const requestResult = await client.query(
      `SELECT
          rjr.id, rjr.ride_id, rjr.rider_id, rjr.status, rjr.seats_requested,
          r.driver_id, r.status AS ride_status, r.ride_options
       FROM ride_join_requests rjr
       JOIN rides r ON r.id = rjr.ride_id
       WHERE rjr.id = $1
       FOR UPDATE OF rjr, r`,
      [requestIdNumber]
    );

    if (requestResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Join request not found.' });
    }

    const joinRequest = requestResult.rows[0];
    if (joinRequest.status !== 'pending_passengers') {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: 'This join request is no longer waiting for passenger approval.',
        status: joinRequest.status
      });
    }

    const passengerResult = await client.query(
      `SELECT id
       FROM ride_participants
       WHERE ride_id = $1 AND user_id = $2 AND role = 'rider' AND status = 'active'`,
      [joinRequest.ride_id, passengerIdNumber]
    );

    if (passengerResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'You are not an active passenger in this ride.' });
    }

    const approvalResult = await client.query(
      `SELECT id, status
       FROM ride_join_request_approvals
       WHERE request_id = $1 AND passenger_id = $2
       FOR UPDATE`,
      [requestIdNumber, passengerIdNumber]
    );

    if (approvalResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'You are not required to approve this request.' });
    }

    const approval = approvalResult.rows[0];
    if (approval.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'You have already responded to this join request.',
        status: approval.status
      });
    }

    if (decision === 'rejected') {
      await client.query(
        `UPDATE ride_join_request_approvals
         SET status = 'rejected', responded_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [approval.id]
      );
      await client.query(
        `UPDATE ride_join_requests
         SET status = 'rejected', responded_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [requestIdNumber]
      );
      await client.query('COMMIT');
      return res.status(200).json({
        message: 'Join request rejected.',
        requestId: requestIdNumber,
        status: 'rejected'
      });
    }

    await client.query(
      `UPDATE ride_join_request_approvals
       SET status = 'approved', responded_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [approval.id]
    );

    const pendingResult = await client.query(
      `SELECT COUNT(*)::int AS pending_count
       FROM ride_join_request_approvals
       WHERE request_id = $1 AND status = 'pending'`,
      [requestIdNumber]
    );

    const pendingCount = pendingResult.rows[0].pending_count;
    if (pendingCount === 0) {
      await client.query(
        `UPDATE ride_join_requests SET status = 'waiting_driver' WHERE id = $1`,
        [requestIdNumber]
      );
      await client.query('COMMIT');
      return res.status(200).json({
        message: 'All passengers approved. Join request sent to driver.',
        requestId: requestIdNumber,
        status: 'waiting_driver'
      });
    }

    await client.query('COMMIT');
    return res.status(200).json({
      message: 'Passenger approval recorded. Waiting for other passengers.',
      requestId: requestIdNumber,
      status: 'pending_passengers',
      pendingPassengerApprovals: pendingCount
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Passenger response error:', err);
    return res.status(500).json({ error: 'Could not process passenger response.' });
  } finally {
    client.release();
  }
});

/**
 * GET /api/rides/driver/join-requests/:driverId
 */
router.get('/driver/join-requests/:driverId', async (req, res) => {
  const { driverId } = req.params;

  try {
    const driverIdNumber = Number(driverId);
    if (!Number.isInteger(driverIdNumber)) {
      return res.status(400).json({ error: 'Invalid driverId.' });
    }

    const result = await pool.query(
      `SELECT
          rjr.id AS request_id, rjr.ride_id, rjr.rider_id, rjr.status, rjr.requested_at,
          u.name AS rider_name,
          r.pickup_label, r.destination_label, r.distance_km, r.duration_minutes,
          r.ride_class, r.seats_requested, r.ride_code
       FROM ride_join_requests rjr
       JOIN rides r ON r.id = rjr.ride_id
       JOIN users u ON u.id = rjr.rider_id
       WHERE r.driver_id = $1 AND rjr.status = 'waiting_driver'
       ORDER BY rjr.requested_at ASC`,
      [driverIdNumber]
    );

    const requests = result.rows.map((row) => ({
      requestId: row.request_id,
      rideId: row.ride_id,
      riderId: row.rider_id,
      riderName: row.rider_name,
      status: row.status,
      pickup: row.pickup_label,
      destination: row.destination_label,
      distanceKm: Number(row.distance_km),
      durationMinutes: Number(row.duration_minutes),
      rideClass: row.ride_class,
      seatsRequested: row.seats_requested,
      rideCode: row.ride_code,
      requestedAt: row.requested_at
    }));

    return res.json(requests);
  } catch (err) {
    console.error('Driver join requests error:', err);
    return res.status(500).json({ error: 'Could not fetch driver join requests.' });
  }
});

/**
 * GET /api/rides/passenger/join-requests/:passengerId
 */
router.get('/passenger/join-requests/:passengerId', async (req, res) => {
  const { passengerId } = req.params;
  const { rideId } = req.query;

  try {
    const passengerIdNumber = Number(passengerId);
    const rideIdNumber = Number(rideId);

    if (!Number.isInteger(passengerIdNumber)) {
      return res.status(400).json({ error: 'Invalid passengerId.' });
    }
    if (!Number.isInteger(rideIdNumber)) {
      return res.status(400).json({ error: 'Invalid rideId.' });
    }

    const result = await pool.query(
      `SELECT
          rjr.id AS request_id, rjr.ride_id, rjr.rider_id, rjr.status, rjr.seats_requested, rjr.requested_at,
          requester.name AS rider_name,
          r.pickup_label, r.destination_label, r.pickup_lat, r.pickup_lng, r.destination_lat, r.destination_lng,
          r.distance_km, r.duration_minutes, r.ride_class, r.ride_code,
          driver.id AS driver_id, driver.name AS driver_name,
          rjra.id AS approval_id, rjra.status AS approval_status
       FROM ride_join_request_approvals rjra
       JOIN ride_join_requests rjr ON rjr.id = rjra.request_id
       JOIN rides r ON r.id = rjr.ride_id
       JOIN users requester ON requester.id = rjr.rider_id
       JOIN users driver ON driver.id = r.driver_id
       WHERE rjra.passenger_id = $1
         AND rjra.status = 'pending'
         AND rjr.status = 'pending_passengers'
         AND rjr.ride_id = $2
       ORDER BY rjr.requested_at ASC`,
      [passengerIdNumber, rideIdNumber]
    );

    if (result.rows.length === 0) {
      return res.json(null);
    }

    const row = result.rows[0];
    return res.json({
      requestId: row.request_id,
      rideId: row.ride_id,
      riderId: row.rider_id,
      riderName: row.rider_name,
      passengerId: passengerIdNumber,
      driverId: row.driver_id,
      driverName: row.driver_name,
      status: row.status,
      approvalStatus: row.approval_status,
      pickup: row.pickup_label,
      destination: row.destination_label,
      pickupCoords: { latitude: Number(row.pickup_lat), longitude: Number(row.pickup_lng) },
      destinationCoords: { latitude: Number(row.destination_lat), longitude: Number(row.destination_lng) },
      distanceKm: Number(row.distance_km),
      durationMinutes: Number(row.duration_minutes),
      rideClass: row.ride_class,
      seatsRequested: row.seats_requested,
      rideCode: row.ride_code,
      requestedAt: row.requested_at
    });
  } catch (err) {
    console.error('Passenger join requests error:', err);
    return res.status(500).json({ error: 'Could not fetch passenger join requests.' });
  }
});

/**
 * GET /api/rides/passenger/join-requests/:passengerId/:rideId
 */
router.get('/passenger/join-requests/:passengerId/:rideId', async (req, res) => {
  const { passengerId, rideId } = req.params;

  try {
    const passengerIdNumber = Number(passengerId);
    const rideIdNumber = Number(rideId);

    if (!Number.isInteger(passengerIdNumber)) {
      return res.status(400).json({ error: 'Invalid passengerId.' });
    }
    if (!Number.isInteger(rideIdNumber)) {
      return res.status(400).json({ error: 'Invalid rideId.' });
    }

    const result = await pool.query(
      `SELECT
          rjr.id AS request_id, rjr.ride_id, rjr.rider_id, rjr.status, rjr.seats_requested, rjr.requested_at,
          requester.name AS rider_name,
          r.pickup_label, r.destination_label,
          r.driver_id, driver.name AS driver_name,
          r.distance_km, r.duration_minutes, r.ride_class, r.ride_code,
          rjra.status AS approval_status
       FROM ride_join_request_approvals rjra
       JOIN ride_join_requests rjr ON rjr.id = rjra.request_id
       JOIN rides r ON r.id = rjr.ride_id
       JOIN users requester ON requester.id = rjr.rider_id
       JOIN users driver ON driver.id = r.driver_id
       WHERE rjra.passenger_id = $1
         AND rjra.status = 'pending'
         AND rjr.status = 'pending_passengers'
         AND rjr.ride_id = $2
       ORDER BY rjr.requested_at ASC`,
      [passengerIdNumber, rideIdNumber]
    );

    if (result.rows.length === 0) {
      return res.json(null);
    }

    const row = result.rows[0];
    return res.json({
      requestId: row.request_id,
      rideId: row.ride_id,
      riderId: row.rider_id,
      riderName: row.rider_name,
      passengerId: passengerIdNumber,
      driverId: row.driver_id,
      driverName: row.driver_name,
      status: row.status,
      approvalStatus: row.approval_status,
      pickup: row.pickup_label,
      destination: row.destination_label,
      distanceKm: Number(row.distance_km),
      durationMinutes: Number(row.duration_minutes),
      rideClass: row.ride_class,
      seatsRequested: row.seats_requested,
      rideCode: row.ride_code,
      requestedAt: row.requested_at
    });
  } catch (err) {
    console.error('Passenger join request error:', err);
    return res.status(500).json({ error: 'Could not fetch passenger join request.' });
  }
});

/**
 * POST /api/rides/join-requests/:requestId/driver-response
 */
router.post('/join-requests/:requestId/driver-response', async (req, res) => {
  const { requestId } = req.params;
  const { driverId, decision } = req.body;

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const requestIdNumber = Number(requestId);
    const driverIdNumber = Number(driverId);

    if (!Number.isInteger(requestIdNumber) || !Number.isInteger(driverIdNumber)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Invalid requestId or driverId.' });
    }

    if (!['approved', 'rejected'].includes(decision)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: "Decision must be either 'approved' or 'rejected'." });
    }

    const requestResult = await client.query(
      `SELECT
          rjr.id, rjr.ride_id, rjr.rider_id, rjr.status, rjr.seats_requested,
          r.driver_id, r.status AS ride_status, r.ride_options
       FROM ride_join_requests rjr
       JOIN rides r ON r.id = rjr.ride_id
       WHERE rjr.id = $1
       FOR UPDATE OF rjr, r`,
      [requestIdNumber]
    );

    if (requestResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Join request not found.' });
    }

    const request = requestResult.rows[0];
    if (Number(request.driver_id) !== driverIdNumber) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'You are not the driver of this ride.' });
    }

    if (request.status !== 'waiting_driver') {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: 'This join request is not waiting for driver approval.',
        status: request.status
      });
    }

    if (decision === 'rejected') {
      await client.query(
        `UPDATE ride_join_requests
         SET status = 'rejected', responded_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [requestIdNumber]
      );
      await client.query('COMMIT');
      return res.status(200).json({
        message: 'Join request rejected by driver.',
        requestId: requestIdNumber,
        status: 'rejected'
      });
    }

    await client.query(
      `INSERT INTO ride_participants (ride_id, user_id, role, seats_requested, status)
       VALUES ($1, $2, 'rider', $3, 'active')
       ON CONFLICT (ride_id, user_id)
       DO UPDATE SET status = 'active', seats_requested = EXCLUDED.seats_requested`,
      [request.ride_id, request.rider_id, request.seats_requested]
    );

    await client.query(
      `UPDATE ride_join_requests
       SET status = 'approved', responded_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [requestIdNumber]
    );

    await client.query('COMMIT');

    return res.status(200).json({
      message: 'Rider approved and added to the shared ride.',
      requestId: requestIdNumber,
      rideId: request.ride_id,
      riderId: request.rider_id,
      status: 'approved'
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Driver response error:', err);
    return res.status(500).json({ error: 'Could not process driver response.' });
  } finally {
    client.release();
  }
});

/**
 * POST /api/rides/:rideId/accept
 */
router.post('/:rideId/accept', async (req, res) => {
  const { rideId } = req.params;
  const { driverId } = req.body;

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const rideResult = await client.query(
      `SELECT * FROM rides WHERE id = $1 FOR UPDATE`,
      [Number(rideId)]
    );

    if (rideResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Ride not found.' });
    }

    const ride = rideResult.rows[0];
    if (Number(ride.driver_id) !== Number(driverId)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'You are not the assigned driver for this ride.' });
    }

    if (ride.status !== 'requested') {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: `Ride cannot be accepted because its status is '${ride.status}'.`
      });
    }

    await client.query(`UPDATE rides SET status = 'accepted' WHERE id = $1`, [Number(rideId)]);

    await client.query(
      `INSERT INTO ride_participants (ride_id, user_id, role, seats_requested, status)
       VALUES ($1, $2, 'driver', 0, 'active')
       ON CONFLICT (ride_id, user_id)
       DO UPDATE SET role = 'driver', seats_requested = 0, status = 'active'`,
      [Number(rideId), Number(driverId)]
    );

    await client.query(
      `INSERT INTO ride_participants (ride_id, user_id, role, seats_requested, status)
       VALUES ($1, $2, 'rider', $3, 'active')
       ON CONFLICT (ride_id, user_id)
       DO UPDATE SET role = 'rider', seats_requested = EXCLUDED.seats_requested, status = 'active'`,
      [Number(rideId), Number(ride.rider_id), Number(ride.seats_requested || 1)]
    );

    await client.query('COMMIT');

    return res.json({
      success: true,
      message: 'Ride accepted and participants added.',
      rideId: Number(rideId),
      driverId: Number(driverId),
      riderId: Number(ride.rider_id)
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Accept ride error:', err);
    return res.status(500).json({ error: 'Could not accept ride.' });
  } finally {
    client.release();
  }
});

/**
 * POST /api/rides/driver/start-shared
 * Driver initiates a shared ride stored in the dedicated shared_rides table.
 */
router.post('/driver/start-shared', async (req, res) => {
  const {
    driverId,
    pickup,
    destination,
    availableSeats,
    departureTime,
    distanceKm,
    durationMinutes,
    price,
    routeCoords,
    stoppages,
  } = req.body;

  const numDriverId = Number(driverId);
  const numSeats = Number(availableSeats);

  if (
    !Number.isInteger(numDriverId) ||
    !pickup?.label ||
    !Number.isFinite(Number(pickup.latitude)) ||
    !Number.isFinite(Number(pickup.longitude)) ||
    !destination?.label ||
    !Number.isFinite(Number(destination.latitude)) ||
    !Number.isFinite(Number(destination.longitude)) ||
    !Number.isInteger(numSeats) ||
    numSeats <= 0
  ) {
    return res.status(400).json({
      error: 'Missing or invalid driverId, pickup, destination, or availableSeats.',
    });
  }

  try {
    const driverRes = await pool.query(
      `SELECT dp.user_id, dp.seats, dp.vehicle_model, dp.vehicle_number, u.name
       FROM driver_profiles dp
       JOIN users u ON u.id = dp.user_id
       WHERE dp.user_id = $1`,
      [numDriverId]
    );

    if (driverRes.rows.length === 0) {
      return res.status(404).json({ error: 'Driver profile not found.' });
    }

    const driver = driverRes.rows[0];
    const maxSeats = Number(driver.seats) || 4;
    if (numSeats > maxSeats) {
      return res.status(400).json({
        error: `Available seats (${numSeats}) cannot exceed your vehicle capacity (${maxSeats}).`,
      });
    }

    const rideCode = `ROUTE${Math.floor(10 + Math.random() * 90)}`;
    const safeRoute = Array.isArray(routeCoords) ? routeCoords : [];
    const safeStoppages = Array.isArray(stoppages) ? stoppages : [];
    const safeDistance = Number.isFinite(Number(distanceKm)) ? Number(distanceKm) : 0;
    const safeDuration = Number.isFinite(Number(durationMinutes)) ? Number(durationMinutes) : 0;
    const safePrice = Number.isFinite(Number(price)) ? Number(price) : 0;
    const safeDeparture = departureTime ? new Date(departureTime) : new Date();

    const inserted = await pool.query(
      `INSERT INTO shared_rides (
        driver_id, ride_class,
        pickup_label, pickup_lat, pickup_lng,
        destination_label, destination_lat, destination_lng,
        distance_km, duration_minutes, price,
        total_seats, available_seats,
        departure_time, route_coords, stoppages,
        ride_code, status
      )
      VALUES (
        $1, $2,
        $3, $4, $5,
        $6, $7, $8,
        $9, $10, $11,
        $12, $12,
        $13, $14::jsonb, $15::jsonb,
        $16, 'ACTIVE'
      )
      RETURNING *`,
      [
        numDriverId,
        driver.vehicle_model || 'Shared Ride',
        pickup.label,
        Number(pickup.latitude),
        Number(pickup.longitude),
        destination.label,
        Number(destination.latitude),
        Number(destination.longitude),
        safeDistance,
        safeDuration,
        safePrice,
        numSeats,
        safeDeparture,
        JSON.stringify(safeRoute),
        JSON.stringify(safeStoppages),
        rideCode,
      ]
    );

    const ride = inserted.rows[0];

    return res.status(201).json({
      success: true,
      ride: {
        ...ride,
        driver_name: driver.name,
        vehicle_model: driver.vehicle_model,
        vehicle_number: driver.vehicle_number,
      },
    });
  } catch (err) {
    console.error('start-shared error:', err);
    return res.status(500).json({ error: 'Could not start shared ride.' });
  }
});

/**
 * GET /api/rides/driver/active-shared/:driverId
 * Returns active driver-initiated shared rides with their active passengers JSON array
 * (including individual timestamps & code_used).
 */
router.get('/driver/active-shared/:driverId', async (req, res) => {
  const numDriverId = Number(req.params.driverId);
  if (!Number.isInteger(numDriverId)) {
    return res.status(400).json({ error: 'Invalid driverId.' });
  }

  try {
    const result = await pool.query(
      `SELECT
          sr.*,
          COALESCE(
            (SELECT json_agg(
                json_build_object(
                  'id', p.id,
                  'user_id', p.user_id,
                  'name', u.name,
                  'seats_requested', p.seats_requested,
                  'pickup_label', p.pickup_label,
                  'destination_label', p.destination_label,
                  'status', UPPER(p.status),
                  'accepted_at', p.accepted_at,
                  'pickup_reached_at', p.pickup_reached_at,
                  'boarded_at', p.boarded_at,
                  'destination_reached_at', p.destination_reached_at,
                  'completed_at', p.completed_at,
                  'code_used', p.code_used,
                  'fare', p.fare
                )
                ORDER BY p.accepted_at ASC
              )
             FROM shared_ride_participants p
             JOIN users u ON u.id = p.user_id
             WHERE p.shared_ride_id = sr.id
               AND UPPER(p.status) NOT IN ('COMPLETED', 'CANCELLED', 'REJECTED')),
            '[]'::json
          ) AS passengers
       FROM shared_rides sr
       WHERE sr.driver_id = $1
         AND sr.status IN ('ACTIVE', 'in_progress')
       ORDER BY sr.created_at DESC`,
      [numDriverId]
    );

    return res.json(result.rows);
  } catch (err) {
    console.error('active-shared error:', err);
    return res.status(500).json({ error: 'Could not fetch active shared rides.' });
  }
});

// ---------------------------------------------------------------------------
// Geographical route-matching helpers (Haversine against OSRM route_coords)
// ---------------------------------------------------------------------------
function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h =
    sinLat * sinLat +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * sinLng * sinLng;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function findClosestPointOnRoute(routeCoords, targetLat, targetLng) {
  let minDistanceKm = Infinity;
  let closestIndex = -1;

  for (let i = 0; i < routeCoords.length; i++) {
    const pt = routeCoords[i];
    const lat = Number(pt.latitude);
    const lng = Number(pt.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

    const d = haversineKm(targetLat, targetLng, lat, lng);
    if (d < minDistanceKm) {
      minDistanceKm = d;
      closestIndex = i;
    }
  }

  return { closestIndex, minDistanceKm };
}

/**
 * GET /api/rides/shared-matches
 * Matches rider pickup & destination against active driver-initiated shared_rides
 * using actual route_coords geometry and direction of travel.
 */
router.get('/shared-matches', async (req, res) => {
  try {
    const {
      riderId,
      pickupLat,
      pickupLng,
      destinationLat,
      destinationLng,
      seatsRequested = '1',
      toleranceKm = '1.2',
    } = req.query;

    const pLat = Number(pickupLat);
    const pLng = Number(pickupLng);
    const dLat = Number(destinationLat);
    const dLng = Number(destinationLng);
    const reqSeats = Number(seatsRequested);
    const tolKm = Math.min(5, Math.max(0.2, Number(toleranceKm) || 1.2));
    const currentUserId = riderId ? Number(riderId) : null;

    if (
      !Number.isFinite(pLat) ||
      !Number.isFinite(pLng) ||
      !Number.isFinite(dLat) ||
      !Number.isFinite(dLng) ||
      !Number.isInteger(reqSeats) ||
      reqSeats <= 0
    ) {
      return res.status(400).json({
        error: 'Invalid pickup, destination, or seatsRequested.',
      });
    }

    const result = await pool.query(
      `SELECT
          sr.*,
          u.name AS driver_name,
          dp.vehicle_model,
          dp.vehicle_number,
          dp.vehicle_type,
          COALESCE(
            (SELECT json_agg(
                json_build_object(
                  'id', p.user_id,
                  'name', pu.name,
                  'role', 'Passenger',
                  'status', UPPER(p.status),
                  'seatsRequested', p.seats_requested
                )
              )
             FROM shared_ride_participants p
             JOIN users pu ON pu.id = p.user_id
             WHERE p.shared_ride_id = sr.id
               AND UPPER(p.status) IN ('ACCEPTED', 'BOARDED', 'DRIVER_REACHED_PICKUP', 'BOARDING_VERIFICATION_PENDING')),
            '[]'::json
          ) AS occupants
       FROM shared_rides sr
       JOIN users u ON u.id = sr.driver_id
       LEFT JOIN driver_profiles dp ON dp.user_id = sr.driver_id
       WHERE sr.status IN ('ACTIVE', 'in_progress')
         AND sr.available_seats >= $1
         AND ($2::int IS NULL OR sr.driver_id <> $2::int)
       ORDER BY sr.created_at DESC`,
      [reqSeats, currentUserId]
    );

    const matched = [];

    for (const row of result.rows) {
      const routeCoords = Array.isArray(row.route_coords) ? row.route_coords : [];
      if (routeCoords.length < 2) continue;

      const pickupMatch = findClosestPointOnRoute(routeCoords, pLat, pLng);
      const destMatch = findClosestPointOnRoute(routeCoords, dLat, dLng);

      const pickupOnRoute = pickupMatch.minDistanceKm <= tolKm;
const destOnRoute = destMatch.minDistanceKm <= tolKm;

const isStandardJoin =
  pickupOnRoute &&
  destOnRoute &&
  pickupMatch.closestIndex < destMatch.closestIndex;

// Dynamic Route Extension: B is on A->C, D extends beyond C
const isRouteExtension =
  pickupOnRoute &&
  !destOnRoute;

if (isStandardJoin || isRouteExtension) {
  const stoppages = Array.isArray(row.stoppages) ? row.stoppages : [];
  matched.push({
    id: String(row.id),
    source: 'shared_rides',
    rideStartedBy: row.ride_started_by || 'DRIVER',
    initiatorUserId: row.initiator_user_id,
    routeFrom: row.pickup_label,
    routeTo: row.destination_label,
    carName: row.ride_class || row.vehicle_model || 'Shared Ride',
    vehicleModel: row.vehicle_model || '',
    vehicleNumber: row.vehicle_number || '',
    driverId: row.driver_id,
    driverName: row.driver_name || 'Driver',
    driverRating: 0,
    ac: true,
    seats: {
      filled: Number(row.total_seats) - Number(row.available_seats),
      total: Number(row.total_seats),
    },
    availableSeats: Number(row.available_seats),
    pricePerRider: Number(row.price),
    distanceKm: Number(row.distance_km),
    durationMinutes: Number(row.duration_minutes),
    rideCode: row.ride_code,
    status: row.status,
    departureTime: row.departure_time,
    pickup: {
      label: row.pickup_label,
      latitude: Number(row.pickup_lat),
      longitude: Number(row.pickup_lng),
    },
    destination: {
      label: row.destination_label,
      latitude: Number(row.destination_lat),
      longitude: Number(row.destination_lng),
    },
    stoppages,
    routeCoords,
    occupants: row.occupants || [],
    isRouteExtension,
    requestType: isRouteExtension ? 'ROUTE_EXTENSION' : 'JOIN',
    matchQuality: {
      pickupOffsetKm: Math.round(pickupMatch.minDistanceKm * 100) / 100,
      destOffsetKm: Math.round(destMatch.minDistanceKm * 100) / 100,
    },
  });
}
    }

    matched.sort(
      (a, b) =>
        a.matchQuality.pickupOffsetKm +
        a.matchQuality.destOffsetKm -
        (b.matchQuality.pickupOffsetKm + b.matchQuality.destOffsetKm)
    );

    return res.json(matched);
  } catch (err) {
    console.error('shared-matches error:', err);
    return res.status(500).json({ error: 'Could not find matching shared rides.' });
  }
});

/**
 * POST /api/rides/shared-rides/:rideId/board
 * Driver confirms a previously accepted rider has actually boarded.
 */
router.post('/shared-rides/:rideId/board', async (req, res) => {
  const rideId = Number(req.params.rideId);
  const { driverId, riderId } = req.body;

  try {
    const rideCheck = await pool.query(
      `SELECT id FROM shared_rides WHERE id = $1 AND driver_id = $2`,
      [rideId, Number(driverId)]
    );
    if (rideCheck.rows.length === 0) {
      return res.status(403).json({ error: 'Not authorized to update boarding for this ride.' });
    }

    const updated = await pool.query(
      `UPDATE shared_ride_participants
       SET status = 'BOARDED', boarded_at = NOW()
       WHERE shared_ride_id = $1
         AND user_id = $2
         AND UPPER(status) IN ('ACCEPTED', 'BOARDING_VERIFICATION_PENDING')
       RETURNING *`,
      [rideId, Number(riderId)]
    );

    if (updated.rowCount === 0) {
      return res.status(404).json({ error: 'Accepted rider not found for this ride.' });
    }

    return res.json({ success: true, participant: updated.rows[0] });
  } catch (err) {
    console.error('board error:', err);
    return res.status(500).json({ error: 'Could not confirm boarding.' });
  }
});
router.get('/history/:userId', async (req, res) => {
  const { userId } = req.params;
  const numUserId = Number(userId);

  try {
    const result = await pool.query(
      `(
         -- 1. Existing No Shared Ride / legacy rides
         SELECT
           'solo_' || r.id::text AS id,
           r.ride_class,
           r.pickup_label,
           r.destination_label,
           r.price,
           r.payment_method,
           r.status,
           r.requested_at AS ride_date,
           r.ride_options,
           u.name AS driver_name,
           dr.rating AS rider_given_rating
         FROM rides r
         LEFT JOIN users u ON u.id = r.driver_id
         LEFT JOIN driver_rating dr ON dr.ride_id = r.id
         WHERE (r.rider_id = $1 OR r.driver_id = $1)
           AND r.status IN ('completed', 'cancelled')
       )
       UNION ALL
       (
         -- 2. Shared Rides (as a passenger)
         SELECT
           'shared_p_' || p.id::text AS id,
           COALESCE(sr.ride_class, 'Shared Ride') AS ride_class,
           p.pickup_label,
           p.destination_label,
           sr.price,
           'cash' AS payment_method,
           LOWER(p.status) AS status,
           COALESCE(p.completed_at, p.cancelled_at, p.accepted_at, sr.created_at) AS ride_date,
           ARRAY['shared_ride']::text[] AS ride_options,
           du.name AS driver_name,
           NULL::numeric AS rider_given_rating
         FROM shared_ride_participants p
         JOIN shared_rides sr ON sr.id = p.shared_ride_id
         LEFT JOIN users du ON du.id = sr.driver_id
         WHERE p.user_id = $1
           AND UPPER(p.status) IN ('COMPLETED', 'CANCELLED')
       )
       UNION ALL
       (
         -- 3. Shared Rides (as the driver)
         SELECT
           'shared_d_' || sr.id::text AS id,
           COALESCE(sr.ride_class, 'Shared Ride') AS ride_class,
           sr.pickup_label,
           sr.destination_label,
           sr.price,
           'cash' AS payment_method,
           LOWER(sr.status) AS status,
           COALESCE(sr.completed_at, sr.cancelled_at, sr.departure_time, sr.created_at) AS ride_date,
           ARRAY['shared_ride']::text[] AS ride_options,
           du.name AS driver_name,
           NULL::numeric AS rider_given_rating
         FROM shared_rides sr
         LEFT JOIN users du ON du.id = sr.driver_id
         WHERE sr.driver_id = $1
           AND UPPER(sr.status) IN ('COMPLETED', 'CANCELLED')
       )
       ORDER BY ride_date DESC
       LIMIT 50`,
      [numUserId]
    );

    res.json(result.rows);
  } catch (err) {
    console.error('history error:', err);
    res.status(500).json({ error: 'Could not fetch ride history.' });
  }
});
// ---------------------------------------------------------------------------
// POST /api/rides/rider/start-shared
// Rider initiates a shared ride -> status = PENDING_DRIVER_APPROVAL
// ---------------------------------------------------------------------------
router.post('/rider/start-shared', async (req, res) => {
  const {
    riderId,
    pickup,
    destination,
    seatsRequested = 1,
    totalSeats = 4,
    price,
    distanceKm,
    durationMinutes,
    routeCoords,
    stoppages,
  } = req.body;

  const numRiderId = Number(riderId);
  const reqSeats = Number(seatsRequested) || 1;
  const carSeats = Math.max(reqSeats, Number(totalSeats) || 4);
  const calculatedFare = calculateSharedRideFare({
    distanceKm: Number(distanceKm) || 0,
    durationMinutes: Number(durationMinutes) || 0,
    vehicleClass: 'Shared Ride',
    passengerCountOnRide: 1,
  });

  if (!Number.isInteger(numRiderId) || !pickup?.label || !destination?.label) {
    return res.status(400).json({ error: 'Missing or invalid rider-initiated ride details.' });
  }

  if (
    !Number.isInteger(numRiderId) ||
    !pickup?.label ||
    !destination?.label 
  ) {
    return res.status(400).json({ error: 'Missing or invalid rider-initiated ride details.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const rideCode = `ROUTE${Math.floor(10 + Math.random() * 90)}`;
    const passengerCode = `ROUTE${Math.floor(10 + Math.random() * 90)}`;

    const inserted = await client.query(
      `INSERT INTO shared_rides (
        driver_id, initiator_user_id, ride_started_by, ride_class,
        pickup_label, pickup_lat, pickup_lng,
        original_pickup_label,
        destination_label, destination_lat, destination_lng,
        original_destination_label,
        distance_km, duration_minutes, price,
        total_seats, available_seats,
        route_coords, stoppages, ride_code, status
      )
      VALUES (
        NULL, $1, 'RIDER', 'Shared Ride',
        $2, $3, $4,
        $2,
        $5, $6, $7,
        $5,
        $8, $9, $10,
        $11, $12,
        $13::jsonb, $14::jsonb, $15, 'PENDING_DRIVER_APPROVAL'
      )
      RETURNING *`,
      [
        numRiderId,
        pickup.label,
        Number(pickup.latitude),
        Number(pickup.longitude),
        destination.label,
        Number(destination.latitude),
        Number(destination.longitude),
        Number(distanceKm) || 0,
        Number(durationMinutes) || 0,
        calculatedFare,
        carSeats,
        Math.max(0, carSeats - reqSeats),
        JSON.stringify(Array.isArray(routeCoords) ? routeCoords : []),
        JSON.stringify(Array.isArray(stoppages) ? stoppages : []),
        rideCode,
      ]
    );

    const ride = inserted.rows[0];

    // Add initiating rider as the first participant with their own unique ride_code
    await client.query(
      `INSERT INTO shared_ride_participants (
        shared_ride_id, user_id, seats_requested,
        pickup_label, pickup_lat, pickup_lng,
        destination_label, destination_lat, destination_lng,
        status, ride_code, code_used, fare
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING_DRIVER_APPROVAL', $10, false, $11)`,
      [
        ride.id,
        numRiderId,
        reqSeats,
        pickup.label,
        Number(pickup.latitude),
        Number(pickup.longitude),
        destination.label,
        Number(destination.latitude),
        Number(destination.longitude),
        passengerCode,
        calculatedFare
      ]
    );

    await client.query('COMMIT');

    // Fetch initiating rider's name for real-time driver broadcast
    const userRes = await pool.query(`SELECT name FROM users WHERE id = $1`, [numRiderId]);
    const riderName = userRes.rows[0]?.name || 'Rider';

    const io = req.app.get('io');
    if (io) {
      io.emit('rider_shared_ride_pending', {
        id: String(ride.id),
        sharedRideId: ride.id,
        rideStartedBy: 'RIDER',
        initiatorUserId: numRiderId,
        riderName,
        pickup: ride.pickup_label,
        destination: ride.destination_label,
        price: Number(ride.price),
        distanceKm: Number(ride.distance_km),
        durationMinutes: Number(ride.duration_minutes),
        seatsRequested: reqSeats,
      });
    }

    return res.status(201).json({ success: true, ride, passengerRideCode: passengerCode });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('rider/start-shared error:', err);
    return res.status(500).json({ error: 'Could not create rider-initiated shared ride.' });
  } finally {
    client.release();
  }
});

// ---------------------------------------------------------------------------
// GET /api/rides/driver/pending-rider-shared
// Lists rider-initiated shared rides awaiting driver acceptance
// ---------------------------------------------------------------------------
router.get('/driver/pending-rider-shared', async (_req, res) => {
  try {
    const result = await pool.query(
      `SELECT
          sr.*,
          u.name AS initiator_name,
          COALESCE(
            (SELECT SUM(seats_requested)::int
             FROM shared_ride_participants p
             WHERE p.shared_ride_id = sr.id
               AND UPPER(p.status) NOT IN ('CANCELLED', 'REJECTED', 'COMPLETED')),
            1
          ) AS rider_count
       FROM shared_rides sr
       JOIN users u ON u.id = sr.initiator_user_id
       WHERE sr.ride_started_by = 'RIDER'
         AND sr.status = 'PENDING_DRIVER_APPROVAL'
       ORDER BY sr.created_at DESC`
    );

    return res.json(result.rows);
  } catch (err) {
    console.error('pending-rider-shared error:', err);
    return res.status(500).json({ error: 'Could not fetch pending rider shared rides.' });
  }
});
// GET /api/rides/active/:userId
// Returns the authenticated rider's single active passenger journey (SHARED or SOLO)
router.get('/active/:userId', async (req, res) => {
  const numUserId = Number(req.params.userId);
  if (!Number.isInteger(numUserId) || numUserId <= 0) {
    return res.status(400).json({ error: 'Invalid userId.' });
  }

  try {
    // 1. Check active SHARED ride for THIS specific passenger first
    const sharedRes = await pool.query(
      `SELECT
          'SHARED' AS ride_type,
          sr.id AS ride_id,
          p.id AS participant_id,
          p.user_id AS rider_id,
          p.status AS passenger_status,
          sr.status AS vehicle_status,
          sr.ride_code,
          p.ride_code AS passenger_ride_code,
          p.pickup_label,
          p.destination_label,
          p.pickup_lat,
          p.pickup_lng,
          p.destination_lat AS dest_lat,
          p.destination_lng AS dest_lng,
          COALESCE(p.fare, sr.price) AS fare,
          sr.total_seats,
          sr.available_seats,
          sr.driver_id,
          du.name AS driver_name,
          d.vehicle_model,
          d.vehicle_number,
          COALESCE(p.accepted_at, sr.created_at) AS started_at
       FROM shared_ride_participants p
       JOIN shared_rides sr ON sr.id = p.shared_ride_id
       LEFT JOIN users du ON du.id = sr.driver_id
       LEFT JOIN driver_details d ON d.user_id = sr.driver_id
       WHERE p.user_id = $1
         AND UPPER(p.status) IN (
           'ACCEPTED',
           'DRIVER_REACHED_PICKUP',
           'BOARDING_VERIFICATION_PENDING',
           'BOARDED',
           'DRIVER_REACHED_DESTINATION'
         )
         AND UPPER(sr.status) NOT IN ('CANCELLED', 'COMPLETED')
       ORDER BY p.updated_at DESC NULLS LAST, sr.created_at DESC
       LIMIT 1`,
      [numUserId]
    );

    if (sharedRes.rows.length > 0) {
      return res.json({ activeRide: sharedRes.rows[0] });
    }

    // 2. Otherwise check active SOLO (No Shared Ride) for this rider
    const soloRes = await pool.query(
      `SELECT
          'SOLO' AS ride_type,
          r.id AS ride_id,
          NULL::int AS participant_id,
          r.rider_id,
          UPPER(r.status) AS passenger_status,
          UPPER(r.status) AS vehicle_status,
          r.ride_code,
          r.ride_code AS passenger_ride_code,
          r.pickup_label,
          r.destination_label,
          r.pickup_lat,
          r.pickup_lng,
          r.destination_lat AS dest_lat,
          r.destination_lng AS dest_lng,
          r.price AS fare,
          r.ride_class,
          r.driver_id,
          du.name AS driver_name,
          d.vehicle_model,
          d.vehicle_number,
          r.requested_at AS started_at
       FROM rides r
       LEFT JOIN users du ON du.id = r.driver_id
       LEFT JOIN driver_details d ON d.user_id = r.driver_id
       WHERE r.rider_id = $1
         AND LOWER(r.status) IN ('accepted', 'driver_arrived', 'in_progress', 'started')
       ORDER BY r.requested_at DESC
       LIMIT 1`,
      [numUserId]
    );

    if (soloRes.rows.length > 0) {
      return res.json({ activeRide: soloRes.rows[0] });
    }

    return res.status(404).json({ activeRide: null, error: 'No active ride.' });
  } catch (err) {
    console.error('Active ride lookup error:', err);
    return res.status(500).json({ error: 'Could not check active ride.' });
  }
});
module.exports = router;