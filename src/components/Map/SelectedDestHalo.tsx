import React, { memo, useMemo } from 'react';
import MapboxGL from '@rnmapbox/maps';
import type { Destination } from '../../types';
import { DEST_PIN_SIZE } from './DestPinImages';

// The selected destination's pin gets a soft blue halo behind it, drawn by a native circle layer just under the
// destination photo pins. Blue, not the visited green, so a selected pin reads differently from a visited one. The pin's own image is left alone: a new image name would remount it
// and flash the placeholder disc (see MapScreen's nativeDestPins).

const PIN_R = DEST_PIN_SIZE / 2;
const SELECTED_BLUE = '#3B82F6';

const HALO_STYLE: any = {
  circleRadius: PIN_R + 17,
  circleColor: SELECTED_BLUE,
  circleBlur: 0.65,
  circleOpacity: 0.52,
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
      <MapboxGL.CircleLayer id="destSelectedGlow" belowLayerID={belowLayerID} style={HALO_STYLE} />
    </MapboxGL.ShapeSource>
  );
});
