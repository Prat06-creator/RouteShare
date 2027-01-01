// server/src/utils/sharedPricing.js
const VEHICLE_COST_PER_KM = {
  'Go Mini': 11.0,
  'Go Sedan': 14.5,
  'Go SUV': 20.0,
  'Go XL': 24.0,
  'Shared Ride': 12.0,
};

const TIME_COST_PER_MIN = 1.25;
const MIN_SHARED_FARE = 40;

/**
 * Segment-wise dynamic cost-sharing calculator.
 * - distanceKm: passenger's actual travelled distance
 * - durationMinutes: passenger's estimated journey time
 * - sharedSegments: optional array [{ km, passengerCount }]
 * - tolls: optional tolls/extra expenses split across sharing riders
 */
function calculateSharedRideFare({
  distanceKm,
  durationMinutes = 0,
  vehicleClass = 'Shared Ride',
  sharedSegments = null,
  passengerCountOnRide = 1,
  tolls = 0,
}) {
  const costPerKm = VEHICLE_COST_PER_KM[vehicleClass] ?? VEHICLE_COST_PER_KM['Shared Ride'];
  const safeDist = Math.max(0, Number(distanceKm) || 0);
  const safeDur = Math.max(0, Number(durationMinutes) || 0);
  const safeTolls = Math.max(0, Number(tolls) || 0);
  const count = Math.max(1, Number(passengerCountOnRide) || 1);

  let distanceCost = 0;

  if (Array.isArray(sharedSegments) && sharedSegments.length > 0) {
    // Split each segment strictly among passengers sharing that segment
    distanceCost = sharedSegments.reduce((sum, seg) => {
      const segKm = Math.max(0, Number(seg.km) || 0);
      const segSharers = Math.max(1, Number(seg.passengerCount) || 1);
      return sum + (segKm * costPerKm) / segSharers;
    }, 0);
  } else {
    distanceCost = (safeDist * costPerKm) / count;
  }

  const timeCost = (safeDur * TIME_COST_PER_MIN) / count;
  const tollShare = safeTolls / count;

  return Math.max(MIN_SHARED_FARE, Math.round(distanceCost + timeCost + tollShare));
}

module.exports = { calculateSharedRideFare, MIN_SHARED_FARE };