import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import AsyncStorage from '../lib/storage';
import { API_URL } from '../config';
import { getSocket } from '../lib/socket';

export interface ActivePassengerRide {
  ride_type: 'SHARED' | 'SOLO';
  ride_id: number;
  participant_id: number | null;
  rider_id: number;
  passenger_status: string;
  vehicle_status: string;
  ride_code?: string | null;
  passenger_ride_code?: string | null;
  pickup_label: string;
  destination_label: string;
  pickup_lat?: number;
  pickup_lng?: number;
  dest_lat?: number;
  dest_lng?: number;
  fare?: number | string | null;
  driver_id?: number | null;
  driver_name?: string | null;
  vehicle_model?: string | null;
  vehicle_number?: string | null;
  total_seats?: number | null;
}

interface ActiveRideContextValue {
  activeRide: ActivePassengerRide | null;
  loading: boolean;
  refreshActiveRide: () => Promise<void>;
  clearActiveRide: () => void;
}

const ActiveRideContext = createContext<ActiveRideContextValue>({
  activeRide: null,
  loading: false,
  refreshActiveRide: async () => {},
  clearActiveRide: () => {},
});

export function ActiveRideProvider({ children }: { children: React.ReactNode }) {
  const [userId, setUserId] = useState<string | null>(null);
  const [activeRide, setActiveRide] = useState<ActivePassengerRide | null>(null);
  const [loading, setLoading] = useState(true);

  const refreshActiveRide = useCallback(async (uidOverride?: string | null) => {
    const uid = uidOverride ?? userId ?? (await AsyncStorage.getItem('userId'));
    if (!uid) {
      setActiveRide(null);
      setLoading(false);
      return;
    }

    try {
      const res = await fetch(`${API_URL}/rides/active/${uid}`);
      if (res.status === 404) {
        setActiveRide(null);
        await AsyncStorage.removeItem('activeRideSummary');
        return;
      }
      if (!res.ok) return;
      const data = await res.json();
      setActiveRide(data?.activeRide ?? null);
    } catch {
      // Transient backend restart; keep last known state without noisy crash
    } finally {
      setLoading(false);
    }
  }, [userId]);

  const clearActiveRide = useCallback(() => {
    setActiveRide(null);
    AsyncStorage.removeItem('activeRideSummary').catch(() => {});
  }, []);

  useEffect(() => {
    let mounted = true;
    (async () => {
      const uid = await AsyncStorage.getItem('userId');
      if (!mounted) return;
      setUserId(uid);
      await refreshActiveRide(uid);
    })();
    return () => {
      mounted = false;
    };
  }, [refreshActiveRide]);

  // Real-time Socket.IO sync (single authoritative subscription)
  useEffect(() => {
    if (!userId) return;
    const socket = getSocket();

    const joinRoom = () => {
      socket.emit('rider_online', { riderId: userId });
    };
    if (socket.connected) joinRoom();
    else socket.once('connect', joinRoom);

    const handleSharedStatus = (payload: any) => {
      if (String(payload?.riderId) !== String(userId)) return;
      const status = String(payload?.status || '').toUpperCase();
      if (status === 'COMPLETED' || status === 'CANCELLED') {
        clearActiveRide();
      } else {
        refreshActiveRide(userId);
      }
    };

    const handleRideAccepted = () => refreshActiveRide(userId);
    const handleRideStarted = () => refreshActiveRide(userId);
    const handleRideClosed = () => clearActiveRide();

    socket.on('shared_passenger_status_updated', handleSharedStatus);
    socket.on('ride_accepted', handleRideAccepted);
    socket.on('ride_started', handleRideStarted);
    socket.on('ride_completed', handleRideClosed);
    socket.on('ride_cancelled', handleRideClosed);

    return () => {
      socket.off('shared_passenger_status_updated', handleSharedStatus);
      socket.off('ride_accepted', handleRideAccepted);
      socket.off('ride_started', handleRideStarted);
      socket.off('ride_completed', handleRideClosed);
      socket.off('ride_cancelled', handleRideClosed);
    };
  }, [userId, refreshActiveRide, clearActiveRide]);

  return (
    <ActiveRideContext.Provider value={{ activeRide, loading, refreshActiveRide, clearActiveRide }}>
      {children}
    </ActiveRideContext.Provider>
  );
}

export function useActiveRide() {
  return useContext(ActiveRideContext);
}