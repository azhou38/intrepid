import React, { memo, useMemo } from 'react';
import MapboxGL from '@rnmapbox/maps';
import type { Destination } from '../../types';
import { DEST_PIN_SIZE } from './DestPinImages';

// The selected destination's pin gets a blue ring hugging its edge (with a thin white outline) and a soft blue halo
// beyond it, drawn by native circle layers just under the destination photo pins. Blue, not the visited green, so a
// selected pin reads differently from a visited one. The pin's own image is left alone: a new image name would remount it
// and flash the placeholder disc (see MapScreen's nativeDestPins).

const PIN_R = DEST_PIN_SIZE / 2;
const SELECTED_BLUE = '#3B82F6';

const HALO_STYLE: any = {
  circleRadius: PIN_R + 16,
  circleColor: SELECTED_BLUE,
  circleBlur: 0.7,
  circleOpacity: 0.45,
  circlePitchAlignment: 'viewport',
};
const RING_STYLE: any = {
  circleRadius: PIN_R + 4,
  circleColor: SELECTED_BLUE,
  circleStrokeColor: '#FFFFFF',
  circleStrokeWidth: 2,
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
      <MapboxGL.CircleLayer id="destSelectedRing" aboveLayerID="destSelectedGlow" style={RING_STYLE} />
    </MapboxGL.ShapeSource>
  );
});
