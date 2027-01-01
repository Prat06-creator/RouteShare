import { DarkTheme, DefaultTheme, ThemeProvider } from "expo-router/react-navigation";
import { Slot, Stack, usePathname } from 'expo-router';
import { useColorScheme } from 'react-native';
import {SafeAreaProvider} from 'react-native-safe-area-context';
import { useEffect, useRef, useState } from 'react';
import RouteTransitionOverlay from '../components/RouteTransitionOverlay';
import JoinRequestToast from "@/components/JoinRequestToast";
import ChatMessageToast from "@/components/ChatMessageToast";
// import JoinRequestToast from "../components/JoinRequestToast";
import { ActiveRideProvider } from '../components/context/ActiveRideContext';
import { ActiveRideBar } from '../components/Rider/Rides/ActiveRideBar';
export default function RootLayout() {
  const colorScheme = useColorScheme();

  const pathname = usePathname();
  const [transitioning, setTransitioning] = useState(false);
  const firstRender = useRef(true);

  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    setTransitioning(true);
    const t = setTimeout(() => setTransitioning(false), 1300);
    return () => clearTimeout(t);
  }, [pathname]);

  return (
    
      <ThemeProvider value={colorScheme === 'dark' ? DarkTheme : DefaultTheme}>
        <SafeAreaProvider>
          <ActiveRideProvider>
        <Stack screenOptions={{ headerShown: false }}>
          <Stack.Screen name="index" />
          <Stack.Screen name="rider" />
          <Stack.Screen name="driverDashboard" />
          <Stack.Screen name="confirmPage" />
          <Stack.Screen name="chat" />
          <Stack.Screen name="shareRide" />
        </Stack>
        <ActiveRideBar />
        <JoinRequestToast  />
        <ChatMessageToast />
        <RouteTransitionOverlay active={transitioning} />
        </ActiveRideProvider>
        </SafeAreaProvider>
      </ThemeProvider>
    
  );
}
