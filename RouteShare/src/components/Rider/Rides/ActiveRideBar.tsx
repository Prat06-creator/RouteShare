import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet, Platform } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { usePathname, useRouter } from 'expo-router';
import { useActiveRide } from '../../context/ActiveRideContext';

function shortPlace(label?: string | null) {
  if (!label) return '—';
  return label.split(',')[0].trim();
}

function readableStatus(status?: string | null) {
  const s = String(status || '').toUpperCase();
  if (s === 'BOARDED' || s === 'IN_PROGRESS' || s === 'STARTED') return 'In Progress';
  if (s === 'DRIVER_REACHED_PICKUP' || s === 'BOARDING_VERIFICATION_PENDING' || s === 'DRIVER_ARRIVED') {
    return 'At Pickup';
  }
  if (s === 'DRIVER_REACHED_DESTINATION') return 'Arriving';
  return 'Active';
}

export function ActiveRideBar() {
  const { activeRide } = useActiveRide();
  const pathname = usePathname();
  const router = useRouter();

  // Do not show when there is no active ride or when already viewing confirmPage
  if (!activeRide) return null;
  if (pathname?.toLowerCase().includes('confirmpage')) return null;

  const badgeLabel = readableStatus(activeRide.passenger_status);
  const pickupShort = shortPlace(activeRide.pickup_label);
  const destShort = shortPlace(activeRide.destination_label);

  const handleOpenConfirmPage = () => {
    router.push({
      pathname: '/confirmPage',
      params: {
        rideType: activeRide.ride_type,
        requestId: String(activeRide.ride_id),
        rideId: String(activeRide.ride_id),
        driverId: activeRide.driver_id != null ? String(activeRide.driver_id) : '',
        driverName: activeRide.driver_name || 'Driver',
        vehicleModel: activeRide.vehicle_model || '',
        vehicleNumber: activeRide.vehicle_number || '',
        driverSeats: activeRide.total_seats != null ? String(activeRide.total_seats) : '4',
        pickup: activeRide.pickup_label || '',
        destination: activeRide.destination_label || '',
        pickupLat: activeRide.pickup_lat != null ? String(activeRide.pickup_lat) : '',
        pickupLng: activeRide.pickup_lng != null ? String(activeRide.pickup_lng) : '',
        destLat: activeRide.dest_lat != null ? String(activeRide.dest_lat) : '',
        destLng: activeRide.dest_lng != null ? String(activeRide.dest_lng) : '',
        price: activeRide.fare != null ? String(activeRide.fare) : '',
        rideCode: activeRide.passenger_ride_code || activeRide.ride_code || '',
      },
    });
  };

  return (
    <View style={styles.wrapper} pointerEvents="box-none">
      <TouchableOpacity style={styles.bar} activeOpacity={0.9} onPress={handleOpenConfirmPage}>
        <View style={styles.iconBox}>
          <Ionicons name="car" size={20} color="#FF6659" />
        </View>

        <View style={styles.textCol}>
          <View style={styles.titleRow}>
            <Text style={styles.title}>Your ride is active</Text>
            {activeRide.fare != null && (
              <Text style={styles.fare}>· ₹{activeRide.fare}</Text>
            )}
          </View>
          <Text style={styles.subtitle} numberOfLines={1}>
            {activeRide.driver_name || 'Driver'} · {pickupShort} → {destShort}
          </Text>
        </View>

        <View style={styles.badge}>
          <Text style={styles.badgeText}>{badgeLabel}</Text>
        </View>

        <Ionicons name="chevron-forward" size={18} color="#6B7280" style={{ marginLeft: 4 }} />
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    position: Platform.OS === 'web' ? ('fixed' as any) : 'absolute',
    left: 12,
    right: 12,
    bottom: 14,
    zIndex: 999,
    alignItems: 'center',
  },
  bar: {
    width: '100%',
    maxWidth: 680,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderWidth: 1,
    borderColor: '#E7E8EC',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.1,
    shadowRadius: 14,
    elevation: 8,
  },
  iconBox: {
    width: 38,
    height: 38,
    borderRadius: 12,
    backgroundColor: '#FFEDEC',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 12,
  },
  textCol: {
    flex: 1,
    marginRight: 8,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  title: {
    fontSize: 13.5,
    fontWeight: '800',
    color: '#1A1B1F',
  },
  fare: {
    fontSize: 13,
    fontWeight: '700',
    color: '#FF6659',
  },
  subtitle: {
    fontSize: 12,
    color: '#6B7280',
    marginTop: 2,
  },
  badge: {
    backgroundColor: '#E8F9EF',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
  },
  badgeText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#16A34A',
  },
});