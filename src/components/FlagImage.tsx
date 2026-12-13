import React from 'react';
import type { StyleProp, ImageStyle } from 'react-native';
import { Image as ExpoImage } from 'expo-image';
import { flagSource } from '../utils/flags';

// A country's flag, from the copy bundled with the app (utils/flags), drawn with expo-image. expo-image keeps it in its
// memory cache once drawn (warmFlags fills that at launch), so a flag appearing in a sheet, row or pill shows in its first
// frame, with no network and none of React Native's four-at-a-time image queue.
export default function FlagImage({ code, style, onLoad }: { code: string; style?: StyleProp<ImageStyle>; onLoad?: () => void }) {
  return <ExpoImage source={flagSource(code)} style={style} contentFit="cover" cachePolicy="memory-disk" onLoad={onLoad} />;
}
