import React, { useEffect, useState } from 'react';
import { useIsFocused } from '@react-navigation/native';
import { Redirect, router } from 'expo-router';
import Constants from 'expo-constants';
import { StatusBar } from 'expo-status-bar';

import { useSession } from '@/components/auth/SessionProvider';
import CameraKitView from '@/components/camera-kit/CameraKitView';
import { consumeSnapTryOnRequest, type LensPreset } from '@/components/camera-kit/tryOnEntry';

export default function BraceletTryOn() {
  const focused = useIsFocused();
  const { accessToken, restoring } = useSession();
  const [lens, setLens] = useState<LensPreset | null>();

  useEffect(() => {
    const requested = consumeSnapTryOnRequest();
    setLens(current => current === undefined ? requested : current);
  }, []);

  if (restoring || lens === undefined) return null;
  if (!accessToken) return <Redirect href="/signin" />;
  if (!lens) return <Redirect href="/(tabs)/try-on" />;

  const sampleGroupId: unknown = Constants.expoConfig?.extra?.cameraKitSampleGroupId;

  return <>
    <StatusBar style="light" />
    <CameraKitView
      active={focused}
      lens={lens}
      apiToken={process.env.EXPO_PUBLIC_CAMERA_KIT_API_TOKEN?.trim()}
      lensGroupId={process.env.EXPO_PUBLIC_CAMERA_KIT_LENS_GROUP_ID?.trim()}
      sampleGroupId={__DEV__ && typeof sampleGroupId === 'string' ? sampleGroupId : undefined}
      onClose={() => router.canGoBack() ? router.back() : router.replace('/(tabs)/try-on')}
    />
  </>;
}
