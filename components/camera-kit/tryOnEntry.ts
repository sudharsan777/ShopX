import type { Ionicons } from '@expo/vector-icons';
import type { ComponentProps } from 'react';

export type LensPreset = {
  title: string;
  lensId?: string;
  initialFacing: 'front' | 'back';
  guidance: string;
  icon?: ComponentProps<typeof Ionicons>['name'];
};

export const lensPresets: Record<string, LensPreset> = {
  shanBracelet: {
    title: 'Shan Bracelet',
    lensId: process.env.EXPO_PUBLIC_CAMERA_KIT_LENS_ID?.trim(),
    initialFacing: 'back',
    guidance: 'Keep your wrist in view',
  },
  merryChristmas: {
    title: 'Merry Christmas',
    lensId: process.env.EXPO_PUBLIC_CAMERA_KIT_MERRY_CHRISTMAS_LENS_ID?.trim(),
    initialFacing: 'front',
    guidance: 'Keep your face in view',
    icon: 'gift-outline',
  },
  christmasCutie: {
    title: 'Christmas Cutie',
    lensId: process.env.EXPO_PUBLIC_CAMERA_KIT_CHRISTMAS_CUTIE_LENS_ID?.trim(),
    initialFacing: 'front',
    guidance: 'Keep your face in view',
    icon: 'sparkles-outline',
  },
};

let entryRequested: LensPreset | null = null;

export function requestSnapTryOn(lens: LensPreset) {
  entryRequested = lens;
}

export function consumeSnapTryOnRequest(): LensPreset | null {
  const requested = entryRequested;
  entryRequested = null;
  return requested;
}
