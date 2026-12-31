import React, { memo, useMemo } from 'react';
import MapboxGL from '@rnmapbox/maps';
import type { Destination } from '../../types';
import { DEST_PIN_SIZE } from './DestPinImages';

// The selected destination's pin gets a soft white glow behind it, drawn by a native circle layer just under the
// destination photo pins. The pin's own image is left alone: a new image name would remount it and flash the
// placeholder disc (see MapScreen's nativeDestPins).

const GLOW_STYLE: any = {
  circleRadius: DEST_PIN_SIZE / 2 + 7,
  circleColor: '#FFFFFF',
  circleBlur: 0.55,
  circleOpacity: 0.85,
  circlePitchAlignment: 'viewport',
};

export default memo(function SelectedDestHalo({ dest, belowLayerID }: { dest: Destination; belowLayerID: string }) {
  const shape = useMemo(() => ({
    type: 'Feature' as const,
    geometry: { type: 'Point' as const, coordinates: [dest.coordinates.longitude, dest.coordinates.latitude] },
    properties: {},
  }), [dest.id]);

  return (
    <MapboxGL.ShapeSource id="destSelectedHalo" shape={shape}>
      <MapboxGL.CircleLayer id="destSelectedGlow" belowLayerID={belowLayerID} style={GLOW_STYLE} />
    </MapboxGL.ShapeSource>
  );
});
