import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ScrollView,
  StyleSheet,
  Platform,
  ActivityIndicator,
  Alert,
  useWindowDimensions,
} from 'react-native';
import { useRouter, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as Location from 'expo-location';
import AsyncStorage from '../components/lib/storage';
import { API_URL } from '../components/config';
import Loader from '../components/Rider/Rides/Loader';
import { getSocket } from '../components/lib/socket';
const COLORS = {
  bgApp: '#F4F5F7',
  brand: '#FF6659',
  brandDark: '#E9564A',
  brandTint: '#FFEDEC',
  text: '#1A1B1F',
  textMuted: '#6B7280',
  textFaint: '#9CA3AF',
  white: '#FFFFFF',
  border: '#E7E8EC',
  pickupDot: '#2ECC71',
  stopDot: '#3B82F6',
  destDot: '#FF5A52',
};

const radius = { sm: 8, md: 12, lg: 16, xl: 20, pill: 999 };

let MapView: any = null;
let Marker: any = null;
let Polyline: any = null;
let PROVIDER_GOOGLE: any = undefined;

if (Platform.OS !== 'web') {
  try {
    const Maps = require('react-native-maps');
    MapView = Maps.default;
    Marker = Maps.Marker;
    Polyline = Maps.Polyline;
    PROVIDER_GOOGLE = Maps.PROVIDER_GOOGLE;
  } catch {
    // react-native-maps not installed
  }
}

type Place = { label: string; sublabel: string; latitude: number; longitude: number };
type Coord = { latitude: number; longitude: number };
type Stoppage = { id: string; label: string; latitude: number; longitude: number; order: number };

function notify(title: string, message: string) {
  if (Platform.OS === 'web') window.alert(`${title}\n\n${message}`);
  else Alert.alert(title, message);
}

function haversineKm(a: Coord, b: Coord): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(b.latitude - a.latitude);
  const dLng = toRad(b.longitude - a.longitude);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h =
    sinLat * sinLat +
    Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * sinLng * sinLng;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function reverseGeocodeLabel(lat: number, lng: number): Promise<string> {
  try {
    if (Platform.OS === 'web') {
      const res = await fetch(
        `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=16&addressdetails=1`
      );
      const data = await res.json();
      const addr = data?.address || {};
      return (
        addr.neighbourhood ||
        addr.suburb ||
        addr.quarter ||
        addr.village ||
        addr.town ||
        addr.city_district ||
        addr.road ||
        data?.name ||
        data?.display_name?.split(',')[0] ||
        `${lat.toFixed(4)}, ${lng.toFixed(4)}`
      );
    }
    const [place] = await Location.reverseGeocodeAsync({ latitude: lat, longitude: lng });
    if (place) {
      return (
        place.district ||
        place.subregion ||
        place.name ||
        place.street ||
        place.city ||
        `${lat.toFixed(4)}, ${lng.toFixed(4)}`
      );
    }
  } catch {
    // ignore transient lookup failures
  }
  return '';
}

/**
 * Samples evenly spaced checkpoints by real road distance along routeCoords,
 * reverse-geocodes each one, and deduplicates consecutive identical localities.
 */
async function extractMajorStoppages(
  pickup: Place,
  destination: Place,
  routeCoords: Coord[]
): Promise<Stoppage[]> {
  const startLabel = pickup.label.split(',')[0].trim();
  const destLabel = destination.label.split(',')[0].trim();

  const stops: Stoppage[] = [
    {
      id: `pickup-${Date.now()}`,
      label: startLabel,
      latitude: pickup.latitude,
      longitude: pickup.longitude,
      order: 0,
    },
  ];

  if (routeCoords.length >= 2) {
    let totalKm = 0;
    const cumulativeKm: number[] = [0];
    for (let i = 1; i < routeCoords.length; i++) {
      totalKm += haversineKm(routeCoords[i - 1], routeCoords[i]);
      cumulativeKm.push(totalKm);
    }

    const targetStops = Math.min(8, Math.max(3, Math.floor(totalKm / 1.5)));
    const intervalKm = totalKm / (targetStops + 1);

    const seen = new Set<string>([startLabel.toLowerCase()]);
    const destKey = destLabel.toLowerCase();

    let nextMarkKm = intervalKm;
    for (let i = 1; i < routeCoords.length - 1 && nextMarkKm < totalKm - 0.4; i++) {
      if (cumulativeKm[i] < nextMarkKm) continue;

      const pt = routeCoords[i];
      const name = (await reverseGeocodeLabel(pt.latitude, pt.longitude)).trim();
      const key = name.toLowerCase();

      if (key && key !== destKey && !seen.has(key)) {
        seen.add(key);
        stops.push({
          id: `stop-${i}-${Date.now()}`,
          label: name,
          latitude: pt.latitude,
          longitude: pt.longitude,
          order: stops.length,
        });
      }

      nextMarkKm += intervalKm;
      if (Platform.OS === 'web') await sleep(250);
    }
  }

  stops.push({
    id: `dest-${Date.now()}`,
    label: destLabel,
    latitude: destination.latitude,
    longitude: destination.longitude,
    order: stops.length,
  });

  return stops;
}

function reindex(list: Stoppage[]): Stoppage[] {
  return list.map((s, idx) => ({ ...s, order: idx }));
}

function LocationSearchInput({
  placeholder,
  value,
  dotColor,
  active,
  onFocus,
  onSelect,
  onPinPress,
  onClear,
}: {
  placeholder: string;
  value: string;
  dotColor: string;
  active: boolean;
  onFocus: () => void;
  onSelect: (p: Place) => void;
  onPinPress: () => void;
  onClear: () => void;
}) {
  const [text, setText] = useState(value);
  const [results, setResults] = useState<Place[]>([]);
  const [loading, setLoading] = useState(false);
  const timer = useRef<any>(null);

  useEffect(() => setText(value), [value]);

  const search = (q: string) => {
    setText(q);
    if (timer.current) clearTimeout(timer.current);
    if (q.trim().length < 3) {
      setResults([]);
      return;
    }
    timer.current = setTimeout(async () => {
      setLoading(true);
      try {
        const res = await fetch(
          `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(q)}&limit=6&addressdetails=1`
        );
        const json = await res.json();
        setResults(
          json.map((item: any) => ({
            label: item.display_name,
            sublabel: item.display_name.split(',')[0],
            latitude: parseFloat(item.lat),
            longitude: parseFloat(item.lon),
          }))
        );
      } catch {
        setResults([]);
      } finally {
        setLoading(false);
      }
    }, 350);
  };

  return (
    <View>
      <View style={[styles.inputRow, active && styles.inputRowActive]}>
        <View style={[styles.dot, { backgroundColor: dotColor }]} />
        <TextInput
          value={text}
          onChangeText={search}
          onFocus={onFocus}
          placeholder={placeholder}
          placeholderTextColor={COLORS.textFaint}
          style={styles.input}
        />
        {loading && <ActivityIndicator size="small" color={COLORS.brand} />}
        <TouchableOpacity onPress={onPinPress} style={styles.iconBtn}>
          <Ionicons name="navigate-outline" size={16} color={active ? COLORS.brand : COLORS.textMuted} />
        </TouchableOpacity>
        {!!text && (
          <TouchableOpacity
            onPress={() => {
              setText('');
              setResults([]);
              onClear();
            }}
            style={styles.iconBtn}
          >
            <Ionicons name="close" size={16} color={COLORS.textMuted} />
          </TouchableOpacity>
        )}
      </View>

      {results.length > 0 && (
        <View style={styles.dropdown}>
          {results.map((r, i) => (
            <TouchableOpacity
              key={i}
              style={styles.suggestionRow}
              onPress={() => {
                onSelect(r);
                setText(r.label);
                setResults([]);
              }}
            >
              <Ionicons name="location-outline" size={15} color={COLORS.textMuted} />
              <View style={{ flex: 1, marginLeft: 8 }}>
                <Text style={styles.suggestionTitle} numberOfLines={1}>{r.sublabel}</Text>
                <Text style={styles.suggestionSub} numberOfLines={1}>{r.label}</Text>
              </View>
            </TouchableOpacity>
          ))}
        </View>
      )}
    </View>
  );
}

export default function StartSharedRide() {
  const params = useLocalSearchParams<{
  mode?: string | string[];
  pickupLabel?: string | string[];
  pickupLat?: string | string[];
  pickupLng?: string | string[];
  destLabel?: string | string[];
  destLat?: string | string[];
  destLng?: string | string[];
  seatsRequested?: string | string[];
}>();

const single = (v?: string | string[]) => (Array.isArray(v) ? v[0] : v) ?? '';
const isRiderMode = single(params.mode) === 'rider';

const initialPickup: Place | null =
  single(params.pickupLabel) && single(params.pickupLat) && single(params.pickupLng)
    ? {
        label: single(params.pickupLabel),
        sublabel: single(params.pickupLabel).split(',')[0],
        latitude: Number(single(params.pickupLat)),
        longitude: Number(single(params.pickupLng)),
      }
    : null;

const initialDest: Place | null =
  single(params.destLabel) && single(params.destLat) && single(params.destLng)
    ? {
        label: single(params.destLabel),
        sublabel: single(params.destLabel).split(',')[0],
        latitude: Number(single(params.destLat)),
        longitude: Number(single(params.destLng)),
      }
    : null;
  const router = useRouter();
  const { width } = useWindowDimensions();
  const isWide = width >= 980;

  const [driverId, setDriverId] = useState<string | null>(null);
  const [maxSeats, setMaxSeats] = useState(4);
  const [availableSeats, setAvailableSeats] = useState(1);
  const [departureTime, setDepartureTime] = useState('');

  const [pickup, setPickup] = useState<Place | null>(initialPickup);
const [destination, setDestination] = useState<Place | null>(initialDest);
  const [activeField, setActiveField] = useState<'pickup' | 'destination' | 'add_stop' | null>(null);

  const [routeCoords, setRouteCoords] = useState<Coord[]>([]);
  const [distanceKm, setDistanceKm] = useState(0);
  const [durationMinutes, setDurationMinutes] = useState(0);
  const [stoppages, setStoppages] = useState<Stoppage[]>([]);
  const [calculating, setCalculating] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // Add / inline-edit stoppage UI state
  const [addingStop, setAddingStop] = useState(false);
  const [editingStopId, setEditingStopId] = useState<string | null>(null);
  const [editingLabel, setEditingLabel] = useState('');
  
  const [waitingRideId, setWaitingRideId] = useState<string | null>(null);
  const [waitingRideCode, setWaitingRideCode] = useState<string>('');
  const [rejectedMsg, setRejectedMsg] = useState<string | null>(null);
  const sharedRidePrice =
  distanceKm > 0
    ? Math.max(40, Math.round(distanceKm * 12 + durationMinutes * 1.25))
    : 0;
  // Load authenticated driver ID & vehicle capacity
  useEffect(() => {
    (async () => {
      const uid = await AsyncStorage.getItem('userId');
      if (!uid) return;
      setDriverId(uid);
      if (isRiderMode) return;
      try {
        const res = await fetch(`${API_URL}/driver/driver-details/${uid}`);
        const data = await res.json();
        if (res.ok && data?.seats) {
          const cap = Number(data.seats);
          setMaxSeats(cap);
          setAvailableSeats(Math.min(Math.max(1, cap - 1), cap));
        }
      } catch (err) {
        console.error('Failed to load driver details', err);
      }
    })();
  }, [isRiderMode]);

    const goBackToDashboard = () => {
  if (router.canGoBack()) {
    router.back();
  } else {
    router.replace('/driverDashboard'); // replace with your actual driver dashboard route path
  }
};
  /** Fetches an OSRM route passing through an ordered list of waypoints. */
  const fetchRouteThroughWaypoints = useCallback(async (waypoints: Coord[]) => {
    if (waypoints.length < 2) return null;
    const coordParam = waypoints.map((w) => `${w.longitude},${w.latitude}`).join(';');
    const url = `https://router.project-osrm.org/route/v1/driving/${coordParam}?overview=full&geometries=geojson`;
    const res = await fetch(url);
    const data = await res.json();
    const route = data?.routes?.[0];
    if (!route) return null;
    const coords: Coord[] = (route.geometry?.coordinates || []).map(([lng, lat]: [number, number]) => ({
      latitude: lat,
      longitude: lng,
    }));
    return {
      coords,
      distanceKm: Math.round((route.distance / 1000) * 10) / 10,
      durationMinutes: Math.round((route.duration / 60) * 2.5),
    };
  }, []);
  useEffect(() => {
  if (!isRiderMode || !waitingRideId || !driverId) return;

  const socket = getSocket();
  const join = () => socket.emit('rider_online', { riderId: driverId });
  if (socket.connected) join();
  else socket.once('connect', join);

  const handleResult = (payload: any) => {
    if (String(payload?.sharedRideId) !== String(waitingRideId)) return;

    if (payload.status === 'ACTIVE') {
      router.replace({
        pathname: '/confirmPage',
        params: {
          rideType: 'SHARED',
          requestId: String(payload.sharedRideId),
          rideId: String(payload.sharedRideId),
          rideName: 'Shared Ride',
          price: String(payload.price ?? sharedRidePrice),
          distanceKm: String(distanceKm),
          durationMinutes: String(durationMinutes),
          seats: String(single(params.seatsRequested) || '1'),
          driverId: String(payload.driverId || ''),
          driverName: payload.driverName || 'Driver',
          vehicleModel: payload.vehicleModel || '',
          vehicleNumber: payload.vehicleNumber || '',
          driverSeats: String(payload.driverSeats || maxSeats),
          pickup: pickup?.label || '',
          destination: destination?.label || '',
          pickupLat: String(pickup?.latitude || ''),
          pickupLng: String(pickup?.longitude || ''),
          destLat: String(destination?.latitude || ''),
          destLng: String(destination?.longitude || ''),
          rideCode: payload.rideCode || waitingRideCode,
        },
      });
    } else if (payload.status === 'DECLINED' || payload.status === 'EXPIRED') {
      setWaitingRideId(null);
      setRejectedMsg(
        payload.status === 'DECLINED'
          ? 'The driver declined your shared ride request.'
          : 'Your request expired with no driver available.'
      );
    }
  };

  socket.on('rider_shared_ride_result', handleResult);
  return () => {
    socket.off('rider_shared_ride_result', handleResult);
  };
}, [
  isRiderMode,
  waitingRideId,
  driverId,
  pickup,
  destination,
  distanceKm,
  durationMinutes,
  maxSeats,
  waitingRideCode,
  sharedRidePrice,
  router,
]);
  // Re-run OSRM route whenever the user manually modifies/reorders/adds/removes stoppages
  const syncRouteWithStoppages = useCallback(
    async (updatedStops: Stoppage[]) => {
      if (updatedStops.length < 2) return;
      setCalculating(true);
      try {
        const result = await fetchRouteThroughWaypoints(updatedStops);
        if (result) {
          setRouteCoords(result.coords);
          setDistanceKm(result.distanceKm);
          setDurationMinutes(result.durationMinutes);
        }
      } catch (err) {
        console.error('Failed to recalculate route through stoppages', err);
      } finally {
        setCalculating(false);
      }
    },
    [fetchRouteThroughWaypoints]
  );

  // Initial route calculation + auto-detect major stoppages when pickup & destination change
  useEffect(() => {
    if (!pickup || !destination) {
      setRouteCoords([]);
      setStoppages([]);
      setDistanceKm(0);
      setDurationMinutes(0);
      return;
    }

    let cancelled = false;
    (async () => {
      setCalculating(true);
      try {
        const result = await fetchRouteThroughWaypoints([pickup, destination]);
        if (!result || cancelled) return;

        setRouteCoords(result.coords);
        setDistanceKm(result.distanceKm);
        setDurationMinutes(result.durationMinutes);

        const extracted = await extractMajorStoppages(pickup, destination, result.coords);
        if (!cancelled) setStoppages(extracted);
      } catch (err) {
        console.error('Route calculation failed', err);
        if (!cancelled) {
          setRouteCoords([]);
          setStoppages(
            reindex([
              { id: `pickup-${Date.now()}`, label: pickup.label.split(',')[0], latitude: pickup.latitude, longitude: pickup.longitude, order: 0 },
              { id: `dest-${Date.now()}`, label: destination.label.split(',')[0], latitude: destination.latitude, longitude: destination.longitude, order: 1 },
            ])
          );
        }
      } finally {
        if (!cancelled) setCalculating(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [pickup?.latitude, pickup?.longitude, destination?.latitude, destination?.longitude, fetchRouteThroughWaypoints]);

  // Add a new intermediate stoppage right before the destination
  const appendStoppage = useCallback(
    async (place: Place) => {
      const shortLabel = (place.sublabel || place.label.split(',')[0]).trim();
      const newStop: Stoppage = {
        id: `manual-${Date.now()}`,
        label: shortLabel,
        latitude: place.latitude,
        longitude: place.longitude,
        order: 0,
      };

      const next = reindex(
        stoppages.length >= 2
          ? [...stoppages.slice(0, -1), newStop, stoppages[stoppages.length - 1]]
          : [...stoppages, newStop]
      );

      setStoppages(next);
      setAddingStop(false);
      setActiveField(null);
      await syncRouteWithStoppages(next);
    },
    [stoppages, syncRouteWithStoppages]
  );

  // Remove an intermediate stoppage
  const removeStoppage = useCallback(
    async (id: string) => {
      const next = reindex(stoppages.filter((s) => s.id !== id));
      setStoppages(next);
      await syncRouteWithStoppages(next);
    },
    [stoppages, syncRouteWithStoppages]
  );

  // Move an intermediate stoppage up or down
  const moveStoppage = useCallback(
    async (index: number, direction: -1 | 1) => {
      const target = index + direction;
      // Keep pickup (index 0) and destination (last index) anchored
      if (target <= 0 || target >= stoppages.length - 1) return;
      const copy = [...stoppages];
      [copy[index], copy[target]] = [copy[target], copy[index]];
      const next = reindex(copy);
      setStoppages(next);
      await syncRouteWithStoppages(next);
    },
    [stoppages, syncRouteWithStoppages]
  );

  // Save inline label edit
  const saveStoppageLabel = (id: string) => {
    const trimmed = editingLabel.trim();
    if (trimmed) {
      setStoppages((prev) => prev.map((s) => (s.id === id ? { ...s, label: trimmed } : s)));
    }
    setEditingStopId(null);
    setEditingLabel('');
  };

  const handleMapPick = useCallback(
    async (lat: number, lng: number) => {
      if (!activeField) return;
      const label = (await reverseGeocodeLabel(lat, lng)) || `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
      const place: Place = { label, sublabel: label, latitude: lat, longitude: lng };
      if (activeField === 'pickup') {
        setPickup(place);
        setActiveField(null);
      } else if (activeField === 'destination') {
        setDestination(place);
        setActiveField(null);
      } else if (activeField === 'add_stop') {
        await appendStoppage(place);
      }
    },
    [activeField, appendStoppage]
  );

  // Listen for Leaflet map clicks on web
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const handler = (e: MessageEvent) => {
      if (e.data?.type === 'map-click' && activeField) {
        handleMapPick(e.data.lat, e.data.lng);
      }
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, [activeField, handleMapPick]);

  const handleConfirm = async () => {
  if (!driverId) return notify('Not logged in', 'Could not identify your account.');
  if (!pickup || !destination) return notify('Missing locations', 'Select both pickup and destination.');

  setSubmitting(true);
  try {
    const endpoint = isRiderMode
      ? `${API_URL}/rides/rider/start-shared`
      : `${API_URL}/rides/driver/start-shared`;

    const body = isRiderMode
      ? {
          riderId: Number(driverId),
          pickup: { label: pickup.label, latitude: pickup.latitude, longitude: pickup.longitude },
          destination: { label: destination.label, latitude: destination.latitude, longitude: destination.longitude },
          seatsRequested: Number(single(params.seatsRequested)) || 1,
          totalSeats: maxSeats,
          distanceKm,
          durationMinutes,
          price: Math.max(40, Math.round(40 + distanceKm * 12)),
          routeCoords,
          stoppages: stoppages.map(({ label, latitude, longitude, order }) => ({
            label,
            latitude,
            longitude,
            order,
          })),
        }
      : {
          driverId: Number(driverId),
          pickup: { label: pickup.label, latitude: pickup.latitude, longitude: pickup.longitude },
          destination: { label: destination.label, latitude: destination.latitude, longitude: destination.longitude },
          availableSeats,
          departureTime: departureTime.trim() || null,
          distanceKm,
          durationMinutes,
          price: Math.max(40, Math.round(40 + distanceKm * 12)),
          routeCoords,
          stoppages: stoppages.map(({ label, latitude, longitude, order }) => ({
            label,
            latitude,
            longitude,
            order,
          })),
        };

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error || 'Could not start shared ride.');

    if (isRiderMode) {
  setRejectedMsg(null);
  setWaitingRideId(String(data.ride.id));
  setWaitingRideCode(data.passengerRideCode || data.ride.ride_code || '');
} else {
  notify('Shared ride started', 'Your ride is now ACTIVE and discoverable by riders.');
  goBackToDashboard();
}
  } catch (err: any) {
    notify('Error', err?.message || 'Could not start shared ride.');
  } finally {
    setSubmitting(false);
  }
};

  const centerLat = pickup?.latitude ?? destination?.latitude ?? 22.5726;
  const centerLng = pickup?.longitude ?? destination?.longitude ?? 88.3639;

  // Build Leaflet markers for every stoppage so map and list stay 1:1 synchronized
  const webStopMarkers = stoppages
    .map((s, idx) => {
      const isFirst = idx === 0;
      const isLast = idx === stoppages.length - 1;
      const color = isFirst ? COLORS.pickupDot : isLast ? COLORS.destDot : COLORS.stopDot;
      const safeLabel = s.label.replace(/'/g, "\\'");
      return `L.marker([${s.latitude}, ${s.longitude}], {icon: pin('${color}', '${isFirst ? 'S' : isLast ? 'D' : idx}')}).bindTooltip('${safeLabel}', {direction:'top'}).addTo(map);`;
    })
    .join('\n');
    if (isRiderMode && waitingRideId) {
  return (
    <View style={[styles.root, { justifyContent: 'center', padding: 20 }]}>
      <Loader
        title="Shared Ride"
        message="Finding a driver for your shared ride..."
        subMessage="Waiting for an eligible driver to accept. You'll be redirected automatically."
        onComplete={() => {}}
        onCancel={() => {
          getSocket().emit(
            'cancel_rider_shared_ride',
            { sharedRideId: Number(waitingRideId), riderId: Number(driverId) },
            () => {
              setWaitingRideId(null);
              router.replace('/shareRide');
            }
          );
        }}
      />
    </View>
  );
}
  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <TouchableOpacity onPress={goBackToDashboard} style={styles.backBtn}>
          <Ionicons name="arrow-back" size={22} color={COLORS.text} />
        </TouchableOpacity>
        <View>
          <Text style={styles.title}>Start a Shared Ride</Text>
          <Text style={styles.subtitle}>Set your route, edit or add stoppages, and confirm</Text>
        </View>
      </View>

      <ScrollView contentContainerStyle={[styles.content, isWide && styles.contentWide]}>
        <View style={[styles.card, isWide && { width: 440 }]}>
          <LocationSearchInput
            placeholder="Starting / pickup location"
            value={pickup?.label ?? ''}
            dotColor={COLORS.pickupDot}
            active={activeField === 'pickup'}
            onFocus={() => setActiveField('pickup')}
            onSelect={(p) => { setPickup(p); setActiveField(null); }}
            onPinPress={() => setActiveField(activeField === 'pickup' ? null : 'pickup')}
            onClear={() => setPickup(null)}
          />
          <View style={{ height: 10 }} />
          <LocationSearchInput
            placeholder="Final destination"
            value={destination?.label ?? ''}
            dotColor={COLORS.destDot}
            active={activeField === 'destination'}
            onFocus={() => setActiveField('destination')}
            onSelect={(p) => { setDestination(p); setActiveField(null); }}
            onPinPress={() => setActiveField(activeField === 'destination' ? null : 'destination')}
            onClear={() => setDestination(null)}
          />

          <Text style={styles.label}>Available Seats (max {maxSeats})</Text>
          <View style={styles.seatsRow}>
            {Array.from({ length: maxSeats }, (_, i) => i + 1).map((n) => (
              <TouchableOpacity
                key={n}
                style={[styles.seatPill, availableSeats === n && styles.seatPillActive]}
                onPress={() => setAvailableSeats(n)}
              >
                <Text style={[styles.seatText, availableSeats === n && styles.seatTextActive]}>{n}</Text>
              </TouchableOpacity>
            ))}
          </View>

          <Text style={styles.label}>Departure Time (optional, e.g. 2026-12-30T10:30)</Text>
          <TextInput
            value={departureTime}
            onChangeText={setDepartureTime}
            placeholder="Leave now if blank"
            placeholderTextColor={COLORS.textFaint}
            style={styles.textInput}
          />

          {calculating && (
            <View style={styles.calcRow}>
              <ActivityIndicator size="small" color={COLORS.brand} />
              <Text style={styles.calcText}>Updating route & stoppages...</Text>
            </View>
          )}

          {stoppages.length > 0 && (
            <View style={styles.stoppagesBox}>
              <View style={styles.stoppagesHeader}>
                <Text style={styles.stoppagesTitle}>
                  Major Stoppages ({distanceKm} km · ~{durationMinutes} min)
                </Text>
                <TouchableOpacity
                  style={styles.addStopBtn}
                  onPress={() => {
                    const next = !addingStop;
                    setAddingStop(next);
                    setActiveField(next ? 'add_stop' : null);
                  }}
                >
                  <Ionicons name={addingStop ? 'close' : 'add'} size={15} color={COLORS.brand} />
                  <Text style={styles.addStopText}>{addingStop ? 'Cancel' : 'Add Stoppage'}</Text>
                </TouchableOpacity>
              </View>

              {addingStop && (
                <View style={{ marginBottom: 12 }}>
                  <LocationSearchInput
                    placeholder="Search stoppage or tap map..."
                    value=""
                    dotColor={COLORS.stopDot}
                    active={activeField === 'add_stop'}
                    onFocus={() => setActiveField('add_stop')}
                    onSelect={(p) => appendStoppage(p)}
                    onPinPress={() => setActiveField('add_stop')}
                    onClear={() => {}}
                  />
                  <Text style={styles.mapHint}>
                    Search a place above or click directly on the map to add it.
                  </Text>
                </View>
              )}

              {stoppages.map((s, idx) => {
                const isFirst = idx === 0;
                const isLast = idx === stoppages.length - 1;
                const isMiddle = !isFirst && !isLast;
                const dotColor = isFirst ? COLORS.pickupDot : isLast ? COLORS.destDot : COLORS.stopDot;

                return (
                  <View key={s.id} style={styles.stoppageRow}>
                    <View style={[styles.dot, { backgroundColor: dotColor }]} />

                    {editingStopId === s.id ? (
                      <View style={styles.editWrap}>
                        <TextInput
                          value={editingLabel}
                          onChangeText={setEditingLabel}
                          style={styles.editInput}
                          autoFocus
                          onSubmitEditing={() => saveStoppageLabel(s.id)}
                        />
                        <TouchableOpacity onPress={() => saveStoppageLabel(s.id)} style={styles.smallBtn}>
                          <Ionicons name="checkmark" size={16} color={COLORS.pickupDot} />
                        </TouchableOpacity>
                      </View>
                    ) : (
                      <Text style={styles.stoppageBullet} numberOfLines={1}>
                        • {s.label}
                      </Text>
                    )}

                    {isMiddle && editingStopId !== s.id && (
                      <View style={styles.stopActions}>
                        <TouchableOpacity
                          onPress={() => moveStoppage(idx, -1)}
                          disabled={idx <= 1}
                          style={styles.smallBtn}
                        >
                          <Ionicons
                            name="arrow-up"
                            size={14}
                            color={idx <= 1 ? COLORS.textFaint : COLORS.textMuted}
                          />
                        </TouchableOpacity>
                        <TouchableOpacity
                          onPress={() => moveStoppage(idx, 1)}
                          disabled={idx >= stoppages.length - 2}
                          style={styles.smallBtn}
                        >
                          <Ionicons
                            name="arrow-down"
                            size={14}
                            color={idx >= stoppages.length - 2 ? COLORS.textFaint : COLORS.textMuted}
                          />
                        </TouchableOpacity>
                        <TouchableOpacity
                          onPress={() => {
                            setEditingStopId(s.id);
                            setEditingLabel(s.label);
                          }}
                          style={styles.smallBtn}
                        >
                          <Ionicons name="pencil" size={13} color={COLORS.textMuted} />
                        </TouchableOpacity>
                        <TouchableOpacity onPress={() => removeStoppage(s.id)} style={styles.smallBtn}>
                          <Ionicons name="close" size={15} color={COLORS.brand} />
                        </TouchableOpacity>
                      </View>
                    )}
                  </View>
                );
              })}
            </View>
          )}
          {isRiderMode && sharedRidePrice > 0 && (
  <View
    style={{
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      backgroundColor: COLORS.brandTint,
      borderColor: COLORS.brand,
      borderWidth: 1.5,
      borderRadius: radius.lg,
      padding: 14,
      marginTop: 14,
    }}
  >
    <View>
      <Text style={{ fontSize: 14.5, fontWeight: '800', color: COLORS.text }}>
        Shared Ride
      </Text>
      <Text style={{ fontSize: 11.5, color: COLORS.textMuted, marginTop: 2 }}>
        Segment-wise fare · {distanceKm} km · ~{durationMinutes} min
      </Text>
    </View>
    <Text style={{ fontSize: 18, fontWeight: '800', color: COLORS.text }}>
      ₹{sharedRidePrice}
    </Text>
  </View>
)}
          <TouchableOpacity
            style={[styles.confirmBtn, (!pickup || !destination || submitting) && styles.confirmBtnDisabled]}
            disabled={!pickup || !destination || submitting}
            onPress={handleConfirm}
          >
            <Text style={styles.confirmText}>
              {submitting ? 'Starting Ride...' : 'Confirm & Start Shared Ride'}
            </Text>
          </TouchableOpacity>
        </View>

        <View style={[styles.mapWrap, isWide && { flex: 1, height: 600 }]}>
          {activeField && (
            <View style={styles.pickBanner} pointerEvents="none">
              <Text style={styles.pickBannerText}>
                Tap the map to set{' '}
                {activeField === 'add_stop' ? 'new stoppage' : activeField}
              </Text>
            </View>
          )}

          {Platform.OS === 'web' ? (
            // @ts-ignore
            <iframe
              title="start-shared-map"
              style={{ border: 0, width: '100%', height: '100%' }}
              srcDoc={`<!DOCTYPE html><html><head>
                <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"/>
                <style>html,body,#map{height:100%;margin:0;}</style>
                </head><body><div id="map"></div>
                <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
                <script>
                  const map = L.map('map').setView([${centerLat}, ${centerLng}], 12);
                  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png').addTo(map);
                  const pin = (c, txt) => L.divIcon({
                    className:'',
                    html:'<div style="width:22px;height:22px;border-radius:11px;background:'+c+';border:2px solid white;color:white;font-size:10px;font-weight:700;display:flex;align-items:center;justify-content:center;box-shadow:0 2px 6px rgba(0,0,0,0.25);">'+txt+'</div>',
                    iconSize:[22,22],
                    iconAnchor:[11,11]
                  });
                  ${webStopMarkers}
                  ${routeCoords.length > 0 ? `L.polyline(${JSON.stringify(routeCoords.map((c) => [c.latitude, c.longitude]))}, {color:'${COLORS.brand}', weight:4}).addTo(map);` : ''}
                  map.on('click', function(e){ window.parent.postMessage({type:'map-click', lat:e.latlng.lat, lng:e.latlng.lng}, '*'); });
                </script></body></html>`}
            />
          ) : MapView ? (
            <MapView
              style={StyleSheet.absoluteFill}
              provider={PROVIDER_GOOGLE}
              initialRegion={{ latitude: centerLat, longitude: centerLng, latitudeDelta: 0.08, longitudeDelta: 0.08 }}
              onPress={(e: any) => handleMapPick(e.nativeEvent.coordinate.latitude, e.nativeEvent.coordinate.longitude)}
            >
              {stoppages.map((s, idx) => {
                const isFirst = idx === 0;
                const isLast = idx === stoppages.length - 1;
                const color = isFirst ? COLORS.pickupDot : isLast ? COLORS.destDot : COLORS.stopDot;
                return (
                  <Marker
                    key={s.id}
                    coordinate={{ latitude: s.latitude, longitude: s.longitude }}
                    title={s.label}
                  >
                    <View style={[styles.pin, { backgroundColor: color }]} />
                  </Marker>
                );
              })}
              {routeCoords.length > 0 && (
                <Polyline coordinates={routeCoords} strokeColor={COLORS.brand} strokeWidth={4} />
              )}
            </MapView>
          ) : (
            <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
              <Text style={{ color: COLORS.textMuted }}>Install react-native-maps</Text>
            </View>
          )}
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: COLORS.bgApp },
  header: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 20, paddingTop: Platform.OS === 'ios' ? 56 : 20 },
  backBtn: { padding: 6 },
  title: { fontSize: 22, fontWeight: '800', color: COLORS.text },
  subtitle: { fontSize: 13, color: COLORS.textMuted },
  content: { padding: 20, gap: 20 },
  contentWide: { flexDirection: 'row', alignItems: 'flex-start' },
  card: { backgroundColor: COLORS.white, borderRadius: radius.xl, padding: 20, borderWidth: 1, borderColor: COLORS.border },
  inputRow: { flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderColor: COLORS.border, borderRadius: radius.md, paddingHorizontal: 10, gap: 8 },
  inputRowActive: { borderColor: COLORS.brand, backgroundColor: COLORS.brandTint },
  dot: { width: 9, height: 9, borderRadius: 5 },
  input: { flex: 1, paddingVertical: 12, fontSize: 14, color: COLORS.text },
  iconBtn: { padding: 4 },
  dropdown: { borderWidth: 1, borderColor: COLORS.border, borderRadius: radius.md, marginTop: 4, backgroundColor: COLORS.white, overflow: 'hidden' },
  suggestionRow: { flexDirection: 'row', alignItems: 'center', padding: 10 },
  suggestionTitle: { fontSize: 13.5, fontWeight: '600', color: COLORS.text },
  suggestionSub: { fontSize: 11, color: COLORS.textMuted },
  label: { fontSize: 12.5, fontWeight: '700', color: COLORS.textMuted, marginTop: 16, marginBottom: 8 },
  seatsRow: { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
  seatPill: { width: 40, height: 40, borderRadius: 10, borderWidth: 1, borderColor: COLORS.border, alignItems: 'center', justifyContent: 'center' },
  seatPillActive: { backgroundColor: COLORS.brand, borderColor: COLORS.brand },
  seatText: { fontWeight: '700', color: COLORS.text },
  seatTextActive: { color: COLORS.white },
  textInput: { borderWidth: 1, borderColor: COLORS.border, borderRadius: radius.md, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14, color: COLORS.text },
  calcRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 14 },
  calcText: { fontSize: 13, color: COLORS.textMuted },
  stoppagesBox: { marginTop: 16, backgroundColor: '#F7F7F9', borderRadius: radius.md, padding: 14 },
  stoppagesHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 },
  stoppagesTitle: { fontSize: 13, fontWeight: '800', color: COLORS.text, flex: 1 },
  addStopBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: COLORS.brandTint, paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.pill },
  addStopText: { fontSize: 12, fontWeight: '700', color: COLORS.brand },
  mapHint: { fontSize: 11.5, color: COLORS.textMuted, marginTop: 6 },
  stoppageRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 5 },
  stoppageBullet: { flex: 1, fontSize: 13, color: COLORS.text },
  stopActions: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  smallBtn: { padding: 4 },
  editWrap: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 6 },
  editInput: { flex: 1, backgroundColor: COLORS.white, borderWidth: 1, borderColor: COLORS.brand, borderRadius: radius.sm, paddingHorizontal: 8, paddingVertical: 4, fontSize: 13, color: COLORS.text },
  confirmBtn: { marginTop: 18, backgroundColor: COLORS.brand, borderRadius: radius.md, paddingVertical: 15, alignItems: 'center' },
  confirmBtnDisabled: { backgroundColor: COLORS.textFaint },
  confirmText: { color: COLORS.white, fontWeight: '700', fontSize: 15 },
  mapWrap: { height: 340, borderRadius: radius.xl, overflow: 'hidden', borderWidth: 1, borderColor: COLORS.border, backgroundColor: '#EEF0F3', position: 'relative' },
  pickBanner: { position: 'absolute', top: 12, left: 12, zIndex: 10, backgroundColor: COLORS.brand, paddingHorizontal: 12, paddingVertical: 6, borderRadius: radius.pill },
  pickBannerText: { color: COLORS.white, fontSize: 12, fontWeight: '700' },
  pin: { width: 16, height: 16, borderRadius: 8, borderWidth: 3, borderColor: '#fff' },
});