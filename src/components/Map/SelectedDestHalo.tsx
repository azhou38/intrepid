import React, { memo, useEffect, useMemo, useState } from 'react';
import MapboxGL from '@rnmapbox/maps';
import type { Destination } from '../../types';
import { DEST_PIN_SIZE } from './DestPinImages';

// The selected destination's pin gets a soft white glow behind it and a white ring that pulses outward from its edge,
// drawn by native circle layers just under the destination photo pins. The pin's own image is left alone: a new image
// name would remount it and flash the placeholder disc (see MapScreen's nativeDestPins).
//
// The pulse is Mapbox's own style transition: each cycle sets the ring's end state once with a transition (it grows and
// fades on the render thread), then snaps it back with none. Two prop changes a cycle, in this component only, so the
// map screen never re-renders for it.

const PIN_R = DEST_PIN_SIZE / 2;
const PULSE_MS = 1400;   // the ring growing and fading
const REST_MS = 500;     // pause before the next ring

const GLOW_STYLE: any = {
  circleRadius: PIN_R + 7,
  circleColor: '#FFFFFF',
  circleBlur: 0.55,
  circleOpacity: 0.85,
  circlePitchAlignment: 'viewport',
};

const ringStyle = (out: boolean): any => ({
  circleRadius: out ? PIN_R + 22 : PIN_R + 1,
  circleColor: 'rgba(0,0,0,0)',
  circleStrokeColor: '#FFFFFF',
  circleStrokeWidth: out ? 1.5 : 3,
  circleStrokeOpacity: out ? 0 : 0.95,
  circlePitchAlignment: 'viewport',
  circleRadiusTransition: { duration: out ? PULSE_MS : 0, delay: 0 },
  circleStrokeWidthTransition: { duration: out ? PULSE_MS : 0, delay: 0 },
  circleStrokeOpacityTransition: { duration: out ? PULSE_MS : 0, delay: 0 },
});
const RING_IN = ringStyle(false);
const RING_OUT = ringStyle(true);

export default memo(function SelectedDestHalo({ dest, belowLayerID }: { dest: Destination; belowLayerID: string }) {
  const [out, setOut] = useState(false);
  useEffect(() => {
    let t: ReturnType<typeof setTimeout>;
    const cycle = (next: boolean) => {
      setOut(next);
      t = setTimeout(() => cycle(!next), next ? PULSE_MS : REST_MS);
    };
    t = setTimeout(() => cycle(true), REST_MS);
    return () => clearTimeout(t);
  }, [dest.id]);

  const shape = useMemo(() => ({
    type: 'Feature' as const,
    geometry: { type: 'Point' as const, coordinates: [dest.coordinates.longitude, dest.coordinates.latitude] },
    properties: {},
  }), [dest.id]);

  return (
    <MapboxGL.ShapeSource id="destSelectedHalo" shape={shape}>
      <MapboxGL.CircleLayer id="destSelectedGlow" belowLayerID={belowLayerID} style={GLOW_STYLE} />
      <MapboxGL.CircleLayer id="destSelectedRing" aboveLayerID="destSelectedGlow" style={out ? RING_OUT : RING_IN} />
    </MapboxGL.ShapeSource>
  );
});
